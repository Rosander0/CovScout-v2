import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import {
  makeUnitId,
  type TestableUnit,
  type UnitsData,
} from "../../src/artifacts/schemas.ts";
import {
  defaultArtifactRegistry,
  readArtifact,
  writeArtifact,
} from "../../src/artifacts/store.ts";
import { CHURN_MAX_COMMITS, CHURN_MAX_MONTHS } from "../../src/config/limits.ts";
import { runProcess, type ProcessRunner, type RunResult } from "../../src/process/run.ts";
import {
  ChurnDataSchema,
  parseGitChurnLog,
  runChurnStage,
  subtractCalendarMonths,
  type ChurnData,
} from "../../src/stages/churn.ts";
import type { IntakeData } from "../../src/stages/intake.ts";
import { StageAccessError, createStageContext } from "../../src/stages/registry.ts";

function rmTree(path: string): void {
  rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

async function git(
  cwd: string,
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv; stdin?: string } = {},
): Promise<string> {
  const res = await runProcess("git", ["-C", cwd, ...args], {
    timeoutMs: 30_000,
    env: { GIT_TERMINAL_PROMPT: "0", ...options.env },
    ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
  });
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${String(res.exitCode)}): ${res.stderr}`);
  }
  return res.stdout.trim();
}

async function initRepo(dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true });
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.name", "Test User"]);
  await git(dir, ["config", "user.email", "test@example.com"]);
}

async function commitFiles(
  dir: string,
  files: Record<string, string>,
  message: string,
  isoDate: string,
): Promise<string> {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  await git(dir, ["add", "-A"]);
  await git(dir, ["commit", "-m", message], {
    env: { GIT_AUTHOR_DATE: isoDate, GIT_COMMITTER_DATE: isoDate },
  });
  return git(dir, ["rev-parse", "HEAD"]);
}

function makeUnit(sourceFile: string, qualifiedName: string): TestableUnit {
  const lastDot = qualifiedName.lastIndexOf(".");
  const packageName = lastDot === -1 ? null : qualifiedName.slice(0, lastDot);
  return {
    id: makeUnitId("java", sourceFile, qualifiedName),
    language: "java",
    kind: "class",
    qualifiedName,
    sourceFile,
    packageName,
    coverage: { status: "measured", linesCovered: 0, linesTotal: 5, ratio: 0 },
    nestedClasses: [],
    methods: [
      {
        owner: qualifiedName.replace(/\./g, "/"),
        name: "run",
        descriptor: "()V",
        line: 1,
        coverage: { status: "measured", linesCovered: 0, linesTotal: 5, ratio: 0 },
        stubbable: true,
      },
    ],
    stubEligible: true,
    stubEligibleReason: "1 stubbable uncovered method",
  };
}

function writeIntakeAndUnits(
  workdir: string,
  cloneDir: string,
  units: TestableUnit[],
  options: { unitsStatus?: "ok" | "degraded" | "failed" } = {},
): void {
  writeArtifact<IntakeData>(workdir, "intake", {
    schemaVersion: 1,
    stage: "intake",
    status: "ok",
    reasons: [],
    data: {
      repo: {
        input: cloneDir,
        source: "path",
        localPath: cloneDir,
        headCommit: "abc123",
        commitCount: 1,
      },
      options: { top: 5, buildTimeoutMinutes: 15, history: false },
      language: "java",
      buildSystem: { kind: "maven", tool: "system", command: "mvn.cmd" },
    },
  });

  const unitsStatus = options.unitsStatus ?? (units.length > 0 ? "ok" : "degraded");
  if (unitsStatus === "failed") {
    writeArtifact<UnitsData>(workdir, "units", {
      schemaVersion: 1,
      stage: "units",
      status: "failed",
      reasons: ["units stage failed"],
    });
    return;
  }

  writeArtifact<UnitsData>(workdir, "units", {
    schemaVersion: 1,
    stage: "units",
    status: unitsStatus,
    reasons: unitsStatus === "degraded" ? ["Coverage unavailable; source-scan fallback not implemented"] : [],
    data: {
      units,
      excluded: [],
      stats: {
        classElements: units.length,
        units: units.length,
        folded: 0,
        excluded: 0,
      },
    },
  });
}

function assertPerUnitConservation(units: readonly TestableUnit[], churn: ChurnData): void {
  assert.equal(churn.perUnit.length, units.length);
  const expectedIds = new Set(units.map((u) => u.id));
  const actualIds = new Set(churn.perUnit.map((e) => e.id));
  assert.equal(actualIds.size, churn.perUnit.length, "perUnit must not contain duplicate ids");
  assert.deepEqual(actualIds, expectedIds, "perUnit ids must equal units.json ids");
}

async function createFastImportRepo(
  dir: string,
  commitDates: readonly number[],
  filePath = "src/main/java/org/x/Fast.java",
): Promise<void> {
  await initRepo(dir);
  const lines: string[] = [];
  for (let i = 0; i < commitDates.length; i++) {
    const idx = i + 1;
    const msg = `commit ${idx}`;
    const ts = commitDates[i]!;
    const body = `class Fast { int v = ${idx}; }\n`;
    lines.push("commit refs/heads/main");
    lines.push(`mark :${idx}`);
    lines.push(`committer Test User <test@example.com> ${ts} +0000`);
    lines.push(`data ${Buffer.byteLength(msg, "utf8")}`);
    lines.push(msg);
    if (i > 0) lines.push(`from :${i}`);
    lines.push(`M 100644 inline ${filePath}`);
    lines.push(`data ${Buffer.byteLength(body, "utf8")}`);
    lines.push(body);
  }
  lines.push("done\n");
  await git(dir, ["fast-import", "--quiet"], { stdin: lines.join("\n") });
  await git(dir, ["checkout", "-f", "main"]);
}

async function shallowClone(srcRepo: string, destRepo: string, depth = CHURN_MAX_COMMITS): Promise<void> {
  const res = await runProcess(
    "git",
    ["clone", "--depth", String(depth), "--", pathToFileURL(srcRepo).href, destRepo],
    { timeoutMs: 30_000, env: { GIT_TERMINAL_PROMPT: "0" } },
  );
  if (res.exitCode !== 0) {
    throw new Error(`shallow clone failed: ${res.stderr}`);
  }
}

describe("churn stage — counting, window, regressions #2/#21/#22, merges, renames, shared files", () => {
  it("counts multi-file commits, multi-hunk single commits, shared sourceFiles, untouched 0s, old commits (regression #21), and reproducibility", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "covscout-churn-basic-"));
    const cloneDir = join(workdir, "repo");
    try {
      await initRepo(cloneDir);

      // Commit 1 (2018-01-10): way outside the 6-month window relative to HEAD (2019-06-15).
      await commitFiles(
        cloneDir,
        {
          "src/main/java/org/x/A.java": "class A {\nint x = 1;\nint y = 1;\nint z = 1;\n}\n",
          "src/main/java/org/x/B.java": "class B {}\n",
          "src/main/java/org/x/Untouched.java": "class Untouched {}\n",
        },
        "old commit outside window",
        "2018-01-10T12:00:00Z",
      );

      // Commit 2 (2019-02-01): inside window, touches BOTH A.java and B.java.
      await commitFiles(
        cloneDir,
        {
          "src/main/java/org/x/A.java": "class A {\nint x = 2;\nint y = 1;\nint z = 1;\n}\n",
          "src/main/java/org/x/B.java": "class B { int b = 2; }\n",
        },
        "touch both A and B",
        "2019-02-01T12:00:00Z",
      );

      // Commit 3 (2019-06-15, HEAD): inside window, modifies multiple separated hunks in A.java -> counts ONCE.
      const headSha = await commitFiles(
        cloneDir,
        {
          "src/main/java/org/x/A.java":
            "class A {\nint x = 99;\n// unchanged\n// unchanged\n// unchanged\n// unchanged\n// unchanged\nint z = 99;\n}\n",
        },
        "multi-hunk edit on A",
        "2019-06-15T12:00:00Z",
      );

      const units = [
        makeUnit("src/main/java/org/x/A.java", "org.x.A"),
        makeUnit("src/main/java/org/x/A.java", "org.x.ACompanion"),
        makeUnit("src/main/java/org/x/B.java", "org.x.B"),
        makeUnit("src/main/java/org/x/Untouched.java", "org.x.Untouched"),
      ];
      writeIntakeAndUnits(workdir, cloneDir, units);

      const ctx = createStageContext("churn", workdir, defaultArtifactRegistry);
      const res1 = await runChurnStage(ctx);
      assert.equal(res1.status, "ok");

      const env1 = readArtifact<ChurnData>(workdir, "churn");
      assert.equal(env1.status, "ok");
      assertPerUnitConservation(units, env1.data);

      assert.equal(env1.data.window.months, CHURN_MAX_MONTHS);
      assert.equal(env1.data.window.maxCommits, CHURN_MAX_COMMITS);
      assert.equal(env1.data.window.headCommit, headSha);
      assert.equal(env1.data.window.headCommitDate, "2019-06-15T12:00:00.000Z");
      assert.equal(env1.data.window.cutoff, "2018-12-15T12:00:00.000Z");
      assert.equal(env1.data.commitsInWindow, 2);

      const byId = new Map(env1.data.perUnit.map((e) => [e.id, e.commitCount]));
      // Both units sharing A.java get 2 (commit 2 + multi-hunk commit 3; commit 1 outside window excluded).
      assert.equal(byId.get(units[0]!.id), 2);
      assert.equal(byId.get(units[1]!.id), 2);
      // B.java touched once inside window (commit 2).
      assert.equal(byId.get(units[2]!.id), 1);
      // Regression #2: Untouched.java gets exact integer 0, never null or missing.
      assert.strictEqual(byId.get(units[3]!.id), 0);

      // Reproducibility (regression #21): running twice produces identical artifact.
      const res2 = await runChurnStage(ctx);
      assert.equal(res2.status, "ok");
      const env2 = readArtifact<ChurnData>(workdir, "churn");
      assert.deepEqual(env2, env1);
    } finally {
      rmTree(workdir);
    }
  });

  it("excludes merge commits and counts renames only for the new path", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "covscout-churn-merge-rename-"));
    const cloneDir = join(workdir, "repo");
    try {
      await initRepo(cloneDir);

      // Commit 1: add Old.java and Keep.java.
      await commitFiles(
        cloneDir,
        {
          "src/main/java/org/x/Old.java": "package org.x;\npublic class Old { int a = 1; int b = 2; int c = 3; }\n",
          "src/main/java/org/x/Keep.java": "package org.x;\npublic class Keep { int k = 1; }\n",
        },
        "initial",
        "2022-05-01T12:00:00Z",
      );

      // Create side branch and commit a change to Keep.java.
      await git(cloneDir, ["checkout", "-b", "feature"]);
      await commitFiles(
        cloneDir,
        { "src/main/java/org/x/Keep.java": "package org.x;\npublic class Keep { int k = 2; }\n" },
        "feature edit Keep",
        "2022-05-02T12:00:00Z",
      );

      // Back on main: rename Old.java -> New.java.
      await git(cloneDir, ["checkout", "main"]);
      await git(cloneDir, ["mv", "src/main/java/org/x/Old.java", "src/main/java/org/x/New.java"]);
      await git(cloneDir, ["commit", "-m", "rename Old to New"], {
        env: { GIT_AUTHOR_DATE: "2022-05-03T12:00:00Z", GIT_COMMITTER_DATE: "2022-05-03T12:00:00Z" },
      });

      // Merge feature into main with --no-ff (creates a real merge commit!).
      await git(cloneDir, ["merge", "--no-ff", "feature", "-m", "merge feature"], {
        env: { GIT_AUTHOR_DATE: "2022-05-04T12:00:00Z", GIT_COMMITTER_DATE: "2022-05-04T12:00:00Z" },
      });

      const units = [
        makeUnit("src/main/java/org/x/New.java", "org.x.New"),
        makeUnit("src/main/java/org/x/Old.java", "org.x.Old"),
        makeUnit("src/main/java/org/x/Keep.java", "org.x.Keep"),
      ];
      writeIntakeAndUnits(workdir, cloneDir, units);

      const ctx = createStageContext("churn", workdir, defaultArtifactRegistry);
      const res = await runChurnStage(ctx);
      assert.equal(res.status, "ok");

      const env = readArtifact<ChurnData>(workdir, "churn");
      assert.equal(env.status, "ok");
      assertPerUnitConservation(units, env.data);
      // 3 non-merge commits total (initial, feature edit, rename); merge commit excluded!
      assert.equal(env.data.commitsInWindow, 3);

      const byId = new Map(env.data.perUnit.map((e) => [e.id, e.commitCount]));
      // New.java: ONLY the rename commit (1), NOT the pre-rename commit on Old.java.
      assert.equal(byId.get(units[0]!.id), 1);
      // Old.java: ONLY the initial add commit (1), NOT the deletion in the rename commit.
      assert.equal(byId.get(units[1]!.id), 1);
      // Keep.java: initial + feature edit = 2, NOT the merge commit.
      assert.equal(byId.get(units[2]!.id), 2);
    } finally {
      rmTree(workdir);
    }
  });

  // Regression #22: files with spaces, quote characters, and non-ASCII characters
  it("regression #22: counts files with spaces, quotes, and non-ASCII characters accurately", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "covscout-churn-reg22-"));
    const cloneDir = join(workdir, "repo");
    const specialPath = "src/main/java/org/x/Café 'Quote' File.java";

    try {
      await initRepo(cloneDir);
      await commitFiles(cloneDir, { [specialPath]: "class Cafe { int a = 1; }\n" }, "add special", "2023-03-01T10:00:00Z");
      await commitFiles(cloneDir, { [specialPath]: "class Cafe { int a = 2; }\n" }, "edit special", "2023-03-05T10:00:00Z");

      const units = [makeUnit(specialPath, "org.x.Cafe")];
      writeIntakeAndUnits(workdir, cloneDir, units);

      const ctx = createStageContext("churn", workdir, defaultArtifactRegistry);
      const res = await runChurnStage(ctx);
      assert.equal(res.status, "ok");

      const env = readArtifact<ChurnData>(workdir, "churn");
      assert.equal(env.status, "ok");
      assertPerUnitConservation(units, env.data);
      assert.equal(env.data.perUnit[0]?.commitCount, 2);

      // Also directly verify double-quote (") filenames in NUL-delimited git log output (for POSIX repos).
      const syntheticStdout =
        '\x1eaaa111\x002023-03-05T10:00:00Z\x00\nM\x00src/main/java/org/x/Has "Double" Café.java\x00\x00';
      const parsed = parseGitChurnLog(syntheticStdout, Date.parse("2023-01-01T00:00:00Z"));
      assert.equal(parsed.commitsInWindow, 1);
      assert.equal(parsed.fileCounts.get('src/main/java/org/x/Has "Double" Café.java'), 1);
    } finally {
      rmTree(workdir);
    }
  });
});

describe("churn stage — shallow cap (regression #1), no N+1, failures, zero units, seam, golden, smoke", () => {
  // Regression #1 / cap: 150 in-window shallow (capped=true), 30 full (capped=false), 150 spanning >6mo shallow (capped=false)
  it("regression #1 / cap: sets cappedByCommitLimit and effectiveSince accurately across all 3 shallow/window scenarios", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "covscout-churn-cap-"));
    try {
      const file = "src/main/java/org/x/Fast.java";
      const unit = makeUnit(file, "org.x.Fast");

      // Case 1: 150 commits all within 150 hours (~6 days) -> cloned depth 100 -> cappedByCommitLimit: true, status: ok.
      const src150In = join(tmp, "src-150-in");
      const baseTs = Math.floor(Date.parse("2023-06-01T00:00:00Z") / 1000);
      const dates150In = Array.from({ length: 150 }, (_, i) => baseTs + i * 3600);
      await createFastImportRepo(src150In, dates150In, file);
      const wd1 = join(tmp, "wd1");
      const clone1 = join(wd1, "repo");
      await shallowClone(src150In, clone1, CHURN_MAX_COMMITS);
      writeIntakeAndUnits(wd1, clone1, [unit]);

      const res1 = await runChurnStage(createStageContext("churn", wd1, defaultArtifactRegistry));
      assert.equal(res1.status, "ok");
      const env1 = readArtifact<ChurnData>(wd1, "churn");
      assert.equal(env1.status, "ok");
      assert.equal(env1.data.history.shallow, true);
      assert.equal(env1.data.history.commitsInClone, CHURN_MAX_COMMITS);
      assert.equal(env1.data.history.cappedByCommitLimit, true);
      assert.equal(env1.data.commitsInWindow, CHURN_MAX_COMMITS);
      assert.equal(env1.data.history.effectiveSince, env1.data.history.earliestCommitDate);
      assert.equal(env1.data.perUnit[0]?.commitCount, CHURN_MAX_COMMITS);

      // Case 2: 30 commits all within 30 hours -> cloned depth 100 -> not shallow -> cappedByCommitLimit: false.
      const src30 = join(tmp, "src-30");
      const dates30 = Array.from({ length: 30 }, (_, i) => baseTs + i * 3600);
      await createFastImportRepo(src30, dates30, file);
      const wd2 = join(tmp, "wd2");
      const clone2 = join(wd2, "repo");
      await shallowClone(src30, clone2, CHURN_MAX_COMMITS);
      writeIntakeAndUnits(wd2, clone2, [unit]);

      const res2 = await runChurnStage(createStageContext("churn", wd2, defaultArtifactRegistry));
      assert.equal(res2.status, "ok");
      const env2 = readArtifact<ChurnData>(wd2, "churn");
      assert.equal(env2.status, "ok");
      assert.equal(env2.data.history.shallow, false);
      assert.equal(env2.data.history.commitsInClone, 30);
      assert.equal(env2.data.history.cappedByCommitLimit, false);
      assert.equal(env2.data.commitsInWindow, 30);

      // Case 3: 150 commits spaced 3 days apart (100th-newest is ~300 days before HEAD > 6 months) -> cappedByCommitLimit: false.
      const src150Wide = join(tmp, "src-150-wide");
      const threeDaysSec = 3 * 24 * 3600;
      const dates150Wide = Array.from({ length: 150 }, (_, i) => baseTs + i * threeDaysSec);
      await createFastImportRepo(src150Wide, dates150Wide, file);
      const wd3 = join(tmp, "wd3");
      const clone3 = join(wd3, "repo");
      await shallowClone(src150Wide, clone3, CHURN_MAX_COMMITS);
      writeIntakeAndUnits(wd3, clone3, [unit]);

      const res3 = await runChurnStage(createStageContext("churn", wd3, defaultArtifactRegistry));
      assert.equal(res3.status, "ok");
      const env3 = readArtifact<ChurnData>(wd3, "churn");
      assert.equal(env3.status, "ok");
      assert.equal(env3.data.history.shallow, true);
      assert.equal(env3.data.history.commitsInClone, CHURN_MAX_COMMITS);
      assert.equal(env3.data.history.cappedByCommitLimit, false);
      assert.equal(env3.data.history.effectiveSince, env3.data.window.cutoff);
      assert.ok(env3.data.commitsInWindow < CHURN_MAX_COMMITS);
    } finally {
      rmTree(tmp);
    }
  });

  it("no N+1: 500 units execute the exact same number of git invocations as 5 units", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "covscout-churn-non1-"));
    try {
      const makeCountingRun = (): { run: ProcessRunner; getCount: () => number } => {
        let calls = 0;
        const run: ProcessRunner = async (_cmd, args = []): Promise<RunResult> => {
          calls++;
          const joined = args.join(" ");
          if (joined.includes("--is-shallow-repository")) {
            return { exitCode: 0, signal: null, stdout: "false\n", stderr: "", truncated: false, timedOut: false, durationMs: 1 };
          }
          if (joined.includes("show -s")) {
            return { exitCode: 0, signal: null, stdout: "abc123\n2024-06-01T00:00:00Z\n", stderr: "", truncated: false, timedOut: false, durationMs: 1 };
          }
          if (joined.includes("rev-list --count")) {
            return { exitCode: 0, signal: null, stdout: "1\n", stderr: "", truncated: false, timedOut: false, durationMs: 1 };
          }
          if (joined.includes("--max-parents=0")) {
            return { exitCode: 0, signal: null, stdout: "2024-06-01T00:00:00Z\n", stderr: "", truncated: false, timedOut: false, durationMs: 1 };
          }
          return {
            exitCode: 0,
            signal: null,
            stdout: "\x1eabc123\x002024-06-01T00:00:00Z\x00\nA\x00src/main/java/org/x/U0.java\x00\x00",
            stderr: "",
            truncated: false,
            timedOut: false,
            durationMs: 1,
          };
        };
        return { run, getCount: () => calls };
      };

      const wd5 = join(tmp, "wd5");
      const clone5 = join(wd5, "repo");
      mkdirSync(clone5, { recursive: true });
      const units5 = Array.from({ length: 5 }, (_, i) => makeUnit(`src/main/java/org/x/U${i}.java`, `org.x.U${i}`));
      writeIntakeAndUnits(wd5, clone5, units5);
      const runner5 = makeCountingRun();
      const res5 = await runChurnStage(createStageContext("churn", wd5, defaultArtifactRegistry), { run: runner5.run });
      assert.equal(res5.status, "ok");

      const wd500 = join(tmp, "wd500");
      const clone500 = join(wd500, "repo");
      mkdirSync(clone500, { recursive: true });
      const units500 = Array.from({ length: 500 }, (_, i) => makeUnit(`src/main/java/org/x/U${i}.java`, `org.x.U${i}`));
      writeIntakeAndUnits(wd500, clone500, units500);
      const runner500 = makeCountingRun();
      const res500 = await runChurnStage(createStageContext("churn", wd500, defaultArtifactRegistry), { run: runner500.run });
      assert.equal(res500.status, "ok");

      assert.equal(runner500.getCount(), runner5.getCount());
      const env500 = readArtifact<ChurnData>(wd500, "churn");
      assert.equal(env500.status, "ok");
      assertPerUnitConservation(units500, env500.data);
    } finally {
      rmTree(tmp);
    }
  });

  it("handles all failure cases with status failed and no counts, and zero units with degraded", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "covscout-churn-fail-"));
    try {
      const unit = makeUnit("src/main/java/org/x/A.java", "org.x.A");

      // 1. Missing intake artifact -> failed
      const wdNoIntake = join(tmp, "no-intake");
      const resNoIntake = await runChurnStage(createStageContext("churn", wdNoIntake, defaultArtifactRegistry));
      assert.equal(resNoIntake.status, "failed");
      assert.equal(readArtifact<ChurnData>(wdNoIntake, "churn").data, undefined);

      // 2. Missing units artifact -> failed
      const wdNoUnits = join(tmp, "no-units");
      writeArtifact<IntakeData>(wdNoUnits, "intake", {
        schemaVersion: 1,
        stage: "intake",
        status: "ok",
        reasons: [],
        data: {
          repo: { input: wdNoUnits, source: "path", localPath: join(wdNoUnits, "repo"), headCommit: "a", commitCount: 1 },
          options: { top: 5, buildTimeoutMinutes: 15, history: false },
          language: "java",
          buildSystem: { kind: "maven", tool: "system", command: "mvn.cmd" },
        },
      });
      const resNoUnits = await runChurnStage(createStageContext("churn", wdNoUnits, defaultArtifactRegistry));
      assert.equal(resNoUnits.status, "failed");
      assert.equal(readArtifact<ChurnData>(wdNoUnits, "churn").data, undefined);

      // 3. Missing clone directory -> failed
      const wdNoClone = join(tmp, "no-clone");
      writeIntakeAndUnits(wdNoClone, join(wdNoClone, "missing-repo"), [unit]);
      const resNoClone = await runChurnStage(createStageContext("churn", wdNoClone, defaultArtifactRegistry));
      assert.equal(resNoClone.status, "failed");
      assert.match(resNoClone.reasons[0] ?? "", /clone directory is missing/i);
      assert.equal(readArtifact<ChurnData>(wdNoClone, "churn").data, undefined);

      // 4. Corrupted .git -> failed
      const wdCorrupt = join(tmp, "corrupt-git");
      const cloneCorrupt = join(wdCorrupt, "repo");
      mkdirSync(join(cloneCorrupt, ".git"), { recursive: true });
      writeFileSync(join(cloneCorrupt, ".git", "HEAD"), "not a valid ref\n", "utf8");
      writeIntakeAndUnits(wdCorrupt, cloneCorrupt, [unit]);
      const resCorrupt = await runChurnStage(createStageContext("churn", wdCorrupt, defaultArtifactRegistry));
      assert.equal(resCorrupt.status, "failed");
      assert.equal(readArtifact<ChurnData>(wdCorrupt, "churn").data, undefined);

      // 5. Git non-zero exit, timeout, and truncated output -> each failed with no counts
      for (const mode of ["nonzero", "timeout", "truncated"] as const) {
        const wd = join(tmp, `git-${mode}`);
        const clone = join(wd, "repo");
        mkdirSync(clone, { recursive: true });
        writeIntakeAndUnits(wd, clone, [unit]);

        const fakeRun: ProcessRunner = async (_cmd, args = []): Promise<RunResult> => {
          const joined = args.join(" ");
          if (joined.includes("--name-status")) {
            if (mode === "nonzero") {
              return { exitCode: 128, signal: null, stdout: "", stderr: "fatal: bad object", truncated: false, timedOut: false, durationMs: 2 };
            }
            if (mode === "timeout") {
              return { exitCode: null, signal: "SIGKILL", stdout: "", stderr: "", truncated: false, timedOut: true, durationMs: 120_000 };
            }
            return { exitCode: 0, signal: null, stdout: "partial", stderr: "", truncated: true, timedOut: false, durationMs: 50 };
          }
          if (joined.includes("--is-shallow-repository")) {
            return { exitCode: 0, signal: null, stdout: "false\n", stderr: "", truncated: false, timedOut: false, durationMs: 1 };
          }
          if (joined.includes("show -s")) {
            return { exitCode: 0, signal: null, stdout: "abc123\n2024-06-01T00:00:00Z\n", stderr: "", truncated: false, timedOut: false, durationMs: 1 };
          }
          if (joined.includes("rev-list --count")) {
            return { exitCode: 0, signal: null, stdout: "1\n", stderr: "", truncated: false, timedOut: false, durationMs: 1 };
          }
          return { exitCode: 0, signal: null, stdout: "2024-06-01T00:00:00Z\n", stderr: "", truncated: false, timedOut: false, durationMs: 1 };
        };

        const res = await runChurnStage(createStageContext("churn", wd, defaultArtifactRegistry), { run: fakeRun });
        assert.equal(res.status, "failed", `expected failed for mode=${mode}`);
        assert.equal(readArtifact<ChurnData>(wd, "churn").data, undefined, `no counts on ${mode}`);
        if (mode === "timeout") assert.match(res.reasons[0] ?? "", /timed out/i);
        if (mode === "truncated") assert.match(res.reasons[0] ?? "", /truncated/i);
        if (mode === "nonzero") assert.match(res.reasons[0] ?? "", /bad object/i);
      }

      // 6. Zero units -> degraded with empty perUnit
      const wdZero = join(tmp, "zero-units");
      const cloneZero = join(wdZero, "repo");
      await initRepo(cloneZero);
      await commitFiles(cloneZero, { "README.md": "hi\n" }, "init", "2024-01-01T00:00:00Z");
      writeIntakeAndUnits(wdZero, cloneZero, []);
      const resZero = await runChurnStage(createStageContext("churn", wdZero, defaultArtifactRegistry));
      assert.equal(resZero.status, "degraded");
      assert.match(resZero.reasons[0] ?? "", /zero units/i);
      const envZero = readArtifact<ChurnData>(wdZero, "churn");
      assert.equal(envZero.status, "degraded");
      assert.deepEqual(envZero.data.perUnit, []);
    } finally {
      rmTree(tmp);
    }
  });

  it("enforces access control, schema uniqueness, calendar-month clamping, and zero adapter imports", () => {
    const source = readFileSync(resolve("src", "stages", "churn.ts"), "utf8");
    assert.equal(/adapters\//.test(source), false, "src/stages/churn.ts must not import from src/adapters/");

    const wd = mkdtempSync(join(tmpdir(), "covscout-churn-acl-"));
    try {
      const ctx = createStageContext("churn", wd, defaultArtifactRegistry);
      for (const forbidden of ["coverage-raw", "churn", "rank", "stubs"] as const) {
        assert.throws(() => ctx.read(forbidden), StageAccessError);
      }
    } finally {
      rmTree(wd);
    }

    // Calendar-month clamping (Aug 31 - 6 months -> Feb 29 on leap year 2024, Feb 28 on 2023).
    assert.equal(
      subtractCalendarMonths(new Date("2024-08-31T12:00:00.000Z"), 6).toISOString(),
      "2024-02-29T12:00:00.000Z",
    );
    assert.equal(
      subtractCalendarMonths(new Date("2023-08-31T12:00:00.000Z"), 6).toISOString(),
      "2023-02-28T12:00:00.000Z",
    );

    // Schema rejects duplicate ids and null/negative commitCount.
    const dupId = makeUnitId("java", "src/A.java", "A");
    assert.equal(
      ChurnDataSchema.safeParse({
        window: {
          months: 6,
          maxCommits: 100,
          headCommit: "abc",
          headCommitDate: "2024-06-01T00:00:00.000Z",
          cutoff: "2023-12-01T00:00:00.000Z",
        },
        history: {
          shallow: false,
          commitsInClone: 1,
          earliestCommitDate: "2024-06-01T00:00:00.000Z",
          cappedByCommitLimit: false,
          effectiveSince: "2024-06-01T00:00:00.000Z",
        },
        commitsInWindow: 1,
        perUnit: [
          { id: dupId, commitCount: 1 },
          { id: dupId, commitCount: 1 },
        ],
      }).success,
      false,
    );
  });

  it("golden file: fixture repo + golden-units.json matches golden-expected-churn.json", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "covscout-churn-golden-"));
    const cloneDir = join(workdir, "repo");
    try {
      await initRepo(cloneDir);

      // Commit 1 (outside 6-month window from 2021-10-15)
      await commitFiles(
        cloneDir,
        {
          "src/main/java/org/golden/Alpha.java": "class Alpha {}\nclass AlphaCompanion {}\n",
          "src/main/java/org/golden/Untouched.java": "class Untouched {}\n",
        },
        "golden commit 1",
        "2020-01-10T12:00:00Z",
      );
      // Commit 2 (inside window)
      await commitFiles(
        cloneDir,
        { "src/main/java/org/golden/Alpha.java": "class Alpha { int v = 1; }\nclass AlphaCompanion {}\n" },
        "golden commit 2",
        "2021-06-01T12:00:00Z",
      );
      // Commit 3 (HEAD, inside window)
      const headSha = await commitFiles(
        cloneDir,
        { "src/main/java/org/golden/Alpha.java": "class Alpha { int v = 2; }\nclass AlphaCompanion {}\n" },
        "golden commit 3",
        "2021-10-15T12:00:00Z",
      );

      writeArtifact<IntakeData>(workdir, "intake", {
        schemaVersion: 1,
        stage: "intake",
        status: "ok",
        reasons: [],
        data: {
          repo: { input: cloneDir, source: "path", localPath: cloneDir, headCommit: headSha, commitCount: 3 },
          options: { top: 5, buildTimeoutMinutes: 15, history: false },
          language: "java",
          buildSystem: { kind: "maven", tool: "system", command: "mvn.cmd" },
        },
      });

      const goldenUnitsRaw = readFileSync(resolve("test", "fixtures", "churn", "golden-units.json"), "utf8");
      mkdirSync(join(workdir, "artifacts"), { recursive: true });
      writeFileSync(join(workdir, "artifacts", "units.json"), goldenUnitsRaw, "utf8");

      const expected = JSON.parse(
        readFileSync(resolve("test", "fixtures", "churn", "golden-expected-churn.json"), "utf8").replace(
          "__HEAD_COMMIT__",
          headSha,
        ),
      ) as unknown;

      const ctx = createStageContext("churn", workdir, defaultArtifactRegistry);
      const res = await runChurnStage(ctx);
      assert.equal(res.status, "ok");

      const actual = readArtifact<ChurnData>(workdir, "churn");
      assert.deepEqual(actual, expected);
    } finally {
      rmTree(workdir);
    }
  });

  it("gated smoke test (COVSCOUT_REAL_WORKDIR): runs churn on real workdir and prints summary", async (t) => {
    const realWorkdir = process.env["COVSCOUT_REAL_WORKDIR"];
    if (!realWorkdir) {
      console.log("SKIPPED: real workdir churn smoke test (COVSCOUT_REAL_WORKDIR is not set)");
      t.skip("COVSCOUT_REAL_WORKDIR is not set");
      return;
    }

    const unitsEnv = readArtifact<UnitsData>(realWorkdir, "units");
    assert.notEqual(unitsEnv.status, "failed");
    if (unitsEnv.status === "failed") assert.fail("unreachable");

    const ctx = createStageContext("churn", realWorkdir, defaultArtifactRegistry);
    const res = await runChurnStage(ctx);
    assert.notEqual(res.status, "failed", `churn failed on real workdir: ${JSON.stringify(res.reasons)}`);

    const churnEnv = readArtifact<ChurnData>(realWorkdir, "churn");
    assert.notEqual(churnEnv.status, "failed");
    if (churnEnv.status === "failed") assert.fail("unreachable");

    assertPerUnitConservation(unitsEnv.data.units, churnEnv.data);
    console.log(
      `REAL CHURN STATS: status=${churnEnv.status} commitsInWindow=${churnEnv.data.commitsInWindow} cappedByCommitLimit=${String(churnEnv.data.history.cappedByCommitLimit)}`,
    );
  });
});
