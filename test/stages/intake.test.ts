import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { defaultArtifactRegistry, readArtifact } from "../../src/artifacts/store.ts";
import { EXIT_CODES, runCli } from "../../src/cli.ts";
import { CHURN_MAX_COMMITS } from "../../src/config/limits.ts";
import { runProcess } from "../../src/process/run.ts";
import { IntakeDataSchema, runIntakeStage, type IntakeData } from "../../src/stages/intake.ts";
import { createStageContext, getStageSpec } from "../../src/stages/registry.ts";

function rmTree(path: string): void {
  rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

async function gitOrThrow(cwd: string, args: readonly string[], stdin?: string): Promise<string> {
  const res = await runProcess("git", ["-C", cwd, ...args], stdin !== undefined ? { stdin } : {});
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${String(res.exitCode)}): ${res.stderr}`);
  }
  return res.stdout.trim();
}

async function createGitFixtureRepo(
  files: Record<string, string>,
  commitCount = 1,
): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "covscout-git-fixture-"));
  await gitOrThrow(dir, ["init", "-b", "main"]);

  // Build commits via git fast-import so 150-commit fixtures run in milliseconds.
  const lines: string[] = [];
  const baseTs = 1_700_000_000;

  for (let i = 1; i <= commitCount; i++) {
    const msg = `commit ${i}`;
    lines.push("commit refs/heads/main");
    lines.push(`mark :${i}`);
    lines.push(`committer Test User <test@example.com> ${baseTs + i * 60} +0000`);
    lines.push(`data ${Buffer.byteLength(msg, "utf8")}`);
    lines.push(msg);
    if (i > 1) {
      lines.push(`from :${i - 1}`);
    } else {
      for (const [relPath, content] of Object.entries(files)) {
        const bytes = Buffer.byteLength(content, "utf8");
        lines.push(`M 100644 inline ${relPath}`);
        lines.push(`data ${bytes}`);
        lines.push(content);
      }
    }
    const tick = `tick ${i}\n`;
    lines.push("M 100644 inline HISTORY.txt");
    lines.push(`data ${Buffer.byteLength(tick, "utf8")}`);
    lines.push(tick);
  }
  lines.push("done\n");

  await gitOrThrow(dir, ["fast-import", "--quiet"], lines.join("\n"));
  await gitOrThrow(dir, ["checkout", "-f", "main"]);
  return dir;
}

describe("IntakeDataSchema", () => {
  const validData: IntakeData = {
    repo: {
      input: "C:\\repos\\demo",
      source: "path",
      localPath: resolve("work", "repo"),
      headCommit: "abc1234",
      commitCount: 10,
    },
    options: {
      top: 5,
      buildTimeoutMinutes: 15,
      history: false,
    },
    language: "java",
    buildSystem: {
      kind: "maven",
      tool: "system",
      command: "mvn.cmd",
    },
  };

  it("accepts valid IntakeData and commitCount 0", () => {
    assert.equal(IntakeDataSchema.safeParse(validData).success, true);
    assert.equal(
      IntakeDataSchema.safeParse({
        ...validData,
        repo: { ...validData.repo, commitCount: 0 },
      }).success,
      true,
    );
  });

  it("rejects boundary violations (top 0, timeout 0, non-int timeout, negative commitCount, relative localPath)", () => {
    assert.equal(
      IntakeDataSchema.safeParse({
        ...validData,
        options: { ...validData.options, top: 0 },
      }).success,
      false,
    );
    assert.equal(
      IntakeDataSchema.safeParse({
        ...validData,
        options: { ...validData.options, buildTimeoutMinutes: 0 },
      }).success,
      false,
    );
    assert.equal(
      IntakeDataSchema.safeParse({
        ...validData,
        options: { ...validData.options, buildTimeoutMinutes: 1.5 },
      }).success,
      false,
    );
    assert.equal(
      IntakeDataSchema.safeParse({
        ...validData,
        repo: { ...validData.repo, commitCount: -1 },
      }).success,
      false,
    );
    assert.equal(
      IntakeDataSchema.safeParse({
        ...validData,
        repo: { ...validData.repo, localPath: "relative/repo" },
      }).success,
      false,
    );
  });
});

describe("intake stage", () => {
  // Regression test #1: churn clone depth vs commit cap mismatch
  it("regression #1: enforces CHURN_MAX_COMMITS clone depth on 150-commit local repo and records 30 on 30-commit repo", async () => {
    const repo150 = await createGitFixtureRepo({ "pom.xml": "<project/>" }, 150);
    const repo30 = await createGitFixtureRepo({ "pom.xml": "<project/>" }, 30);
    const workdir150 = mkdtempSync(join(tmpdir(), "covscout-intake-150-"));
    const workdir30 = mkdtempSync(join(tmpdir(), "covscout-intake-30-"));

    try {
      const ctx150 = createStageContext("intake", workdir150, defaultArtifactRegistry, {
        repoInput: repo150,
        options: { top: 5, buildTimeoutMinutes: 15, history: false },
      });
      const res150 = await runIntakeStage(ctx150);
      assert.equal(res150.status, "ok");

      const env150 = readArtifact<IntakeData>(workdir150, "intake");
      assert.equal(env150.status, "ok");
      assert.equal(env150.data.repo.commitCount, CHURN_MAX_COMMITS);

      const actualCount150 = Number.parseInt(
        await gitOrThrow(env150.data.repo.localPath, ["rev-list", "--count", "HEAD"]),
        10,
      );
      assert.equal(actualCount150, CHURN_MAX_COMMITS);
      assert.equal(env150.data.repo.commitCount, actualCount150);
      assert.equal(
        env150.data.repo.headCommit,
        await gitOrThrow(env150.data.repo.localPath, ["rev-parse", "HEAD"]),
      );

      const ctx30 = createStageContext("intake", workdir30, defaultArtifactRegistry, {
        repoInput: repo30,
        options: { top: 5, buildTimeoutMinutes: 15, history: false },
      });
      const res30 = await runIntakeStage(ctx30);
      assert.equal(res30.status, "ok");

      const env30 = readArtifact<IntakeData>(workdir30, "intake");
      assert.equal(env30.status, "ok");
      assert.equal(env30.data.repo.commitCount, 30);
      const actualCount30 = Number.parseInt(
        await gitOrThrow(env30.data.repo.localPath, ["rev-list", "--count", "HEAD"]),
        10,
      );
      assert.equal(actualCount30, 30);
    } finally {
      rmTree(repo150);
      rmTree(repo30);
      rmTree(workdir150);
      rmTree(workdir30);
    }
  });

  it("marks local path with uncommitted changes as degraded and excludes uncommitted changes from clone", async () => {
    const repo = await createGitFixtureRepo({ "pom.xml": "<project>committed</project>" }, 2);
    const workdir = mkdtempSync(join(tmpdir(), "covscout-intake-dirty-"));
    try {
      // Modify a tracked file and add an untracked file without committing.
      writeFileSync(join(repo, "pom.xml"), "<project>uncommitted</project>", "utf8");
      writeFileSync(join(repo, "UNTRACKED.txt"), "should not be cloned", "utf8");

      const ctx = createStageContext("intake", workdir, defaultArtifactRegistry, {
        repoInput: repo,
        options: { top: 5, buildTimeoutMinutes: 15, history: false },
      });
      const res = await runIntakeStage(ctx);
      assert.equal(res.status, "degraded");
      assert.ok(res.reasons.includes("analysis uses committed state only"));

      const env = readArtifact<IntakeData>(workdir, "intake");
      assert.equal(env.status, "degraded");
      assert.ok(env.reasons.includes("analysis uses committed state only"));
      assert.equal(readFileSync(join(env.data.repo.localPath, "pom.xml"), "utf8"), "<project>committed</project>");
      assert.equal(existsSync(join(env.data.repo.localPath, "UNTRACKED.txt")), false);
    } finally {
      rmTree(repo);
      rmTree(workdir);
    }
  });

  it("detects Maven, Gradle (groovy/kts), wrapper vs system, both present, and neither present (ignoring nested modules)", async () => {
    const cases: Array<{
      label: string;
      files: Record<string, string>;
      expectedStatus: "ok" | "degraded" | "failed";
      expectedKind?: "maven" | "gradle";
      expectedTool?: "wrapper" | "system";
      expectedReasonPattern?: RegExp;
    }> = [
      {
        label: "maven system",
        files: { "pom.xml": "<project/>" },
        expectedStatus: "ok",
        expectedKind: "maven",
        expectedTool: "system",
      },
      {
        label: "maven wrapper",
        files: { "pom.xml": "<project/>", mvnw: "#!/bin/sh", "mvnw.cmd": "@echo off" },
        expectedStatus: "ok",
        expectedKind: "maven",
        expectedTool: "wrapper",
      },
      {
        label: "gradle groovy system",
        files: { "build.gradle": "plugins { id 'java' }" },
        expectedStatus: "ok",
        expectedKind: "gradle",
        expectedTool: "system",
      },
      {
        label: "gradle kts wrapper",
        files: { "build.gradle.kts": "plugins { java }", gradlew: "#!/bin/sh", "gradlew.bat": "@echo off" },
        expectedStatus: "ok",
        expectedKind: "gradle",
        expectedTool: "wrapper",
      },
      {
        label: "both maven and gradle",
        files: { "pom.xml": "<project/>", "build.gradle": "plugins { id 'java' }" },
        expectedStatus: "degraded",
        expectedKind: "maven",
        expectedTool: "system",
        expectedReasonPattern: /Maven.*Gradle|both/i,
      },
      {
        label: "neither at root (nested module ignored)",
        files: { "sub/pom.xml": "<project/>" },
        expectedStatus: "failed",
        expectedReasonPattern: /no supported build system at repo root \(v1 supports Maven\/Gradle Java\)/,
      },
    ];

    for (const c of cases) {
      const repo = await createGitFixtureRepo(c.files, 1);
      const workdir = mkdtempSync(join(tmpdir(), "covscout-bs-"));
      try {
        const ctx = createStageContext("intake", workdir, defaultArtifactRegistry, {
          repoInput: repo,
          options: { top: 5, buildTimeoutMinutes: 15, history: false },
        });
        const res = await runIntakeStage(ctx);
        assert.equal(res.status, c.expectedStatus, `case: ${c.label}`);

        const env = readArtifact<IntakeData>(workdir, "intake");
        assert.equal(env.status, c.expectedStatus, `artifact status for ${c.label}`);

        if (c.expectedReasonPattern) {
          assert.ok(
            env.reasons.some((r) => c.expectedReasonPattern!.test(r)),
            `expected reason matching ${String(c.expectedReasonPattern)} for ${c.label}, got ${JSON.stringify(env.reasons)}`,
          );
        }

        if (c.expectedStatus !== "failed") {
          if (env.status === "failed") {
            assert.fail(`expected non-failed artifact for ${c.label}`);
          }
          assert.equal(env.data.buildSystem.kind, c.expectedKind, `kind for ${c.label}`);
          assert.equal(env.data.buildSystem.tool, c.expectedTool, `tool for ${c.label}`);
        } else {
          assert.equal(env.data, undefined, `failed artifact should omit data for ${c.label}`);
        }
      } finally {
        rmTree(repo);
        rmTree(workdir);
      }
    }
  });

  it("fails with clear reasons for nonexistent path and non-git directory", async () => {
    const workdirMissing = mkdtempSync(join(tmpdir(), "covscout-noexist-"));
    const nonGitDir = mkdtempSync(join(tmpdir(), "covscout-nongit-"));
    const workdirNonGit = mkdtempSync(join(tmpdir(), "covscout-nongit-w-"));
    const missingPath = join(tmpdir(), `covscout-does-not-exist-${Date.now()}`);

    try {
      mkdirSync(nonGitDir, { recursive: true });
      writeFileSync(join(nonGitDir, "pom.xml"), "<project/>", "utf8");

      const ctxMissing = createStageContext("intake", workdirMissing, defaultArtifactRegistry, {
        repoInput: missingPath,
        options: { top: 5, buildTimeoutMinutes: 15, history: false },
      });
      const resMissing = await runIntakeStage(ctxMissing);
      assert.equal(resMissing.status, "failed");
      assert.ok(resMissing.reasons.some((r) => /does not exist/i.test(r)));

      const envMissing = readArtifact<IntakeData>(workdirMissing, "intake");
      assert.equal(envMissing.status, "failed");

      const ctxNonGit = createStageContext("intake", workdirNonGit, defaultArtifactRegistry, {
        repoInput: nonGitDir,
        options: { top: 5, buildTimeoutMinutes: 15, history: false },
      });
      const resNonGit = await runIntakeStage(ctxNonGit);
      assert.equal(resNonGit.status, "failed");
      assert.ok(resNonGit.reasons.some((r) => /not a git repository/i.test(r)));

      const envNonGit = readArtifact<IntakeData>(workdirNonGit, "intake");
      assert.equal(envNonGit.status, "failed");
    } finally {
      rmTree(workdirMissing);
      rmTree(nonGitDir);
      rmTree(workdirNonGit);
    }
  });

  // Regression test #4 (failure half): temp clone deleted on failure in full-run mode, never in --stage mode
  it("regression #4 (failure half): deletes <workdir>/repo when a later stage fails and reports failed cleanup", async () => {
    const repo = await createGitFixtureRepo({ "pom.xml": "<project/>" }, 3);
    const workdir = mkdtempSync(join(tmpdir(), "covscout-cleanup-"));
    const workdirFailClean = mkdtempSync(join(tmpdir(), "covscout-cleanup-err-"));

    try {
      const failCoverage = (stage: Parameters<typeof getStageSpec>[0]) =>
        stage === "coverage"
          ? {
              ...getStageSpec(stage),
              run: async () => ({ status: "failed" as const, reasons: ["simulated coverage failure"] }),
            }
          : getStageSpec(stage);

      let stderr = "";
      // Full run: intake succeeds, coverage fails -> clone must be deleted in finally.
      const code = await runCli([repo, "--workdir", workdir], {
        io: { stdout: () => {}, stderr: (s) => { stderr += s; } },
        getStage: failCoverage,
      });

      assert.equal(code, EXIT_CODES.FAILED);
      assert.match(stderr, /coverage/);
      assert.equal(existsSync(join(workdir, "artifacts", "intake.json")), true);
      assert.equal(existsSync(join(workdir, "repo")), false, "clone must be deleted when a later stage fails");

      // Failed cleanup must be reported, never swallowed.
      let errStderr = "";
      const code2 = await runCli([repo, "--workdir", workdirFailClean], {
        io: { stdout: () => {}, stderr: (s) => { errStderr += s; } },
        getStage: failCoverage,
        removeDir: () => {
          throw new Error("EACCES: locked file");
        },
      });
      assert.equal(code2, EXIT_CODES.FAILED);
      assert.match(errStderr, /Cleanup error.*EACCES: locked file/);
    } finally {
      rmTree(repo);
      rmTree(workdir);
      rmTree(workdirFailClean);
    }
  });

  it("runs --stage intake via CLI, writes valid intake.json, keeps <workdir>/repo, and prints it with --dump", async () => {
    const repo = await createGitFixtureRepo({ "pom.xml": "<project/>" }, 4);
    const workdir = mkdtempSync(join(tmpdir(), "covscout-cli-intake-"));

    try {
      const res = await runProcess(process.execPath, [
        "src/cli.ts",
        "--stage",
        "intake",
        "--workdir",
        workdir,
        "--top",
        "7",
        "--build-timeout",
        "20",
        "--history",
        "--dump",
        repo,
      ]);

      assert.equal(res.exitCode, EXIT_CODES.OK, `expected exit 0, stderr: ${res.stderr}`);
      const dumped = JSON.parse(res.stdout) as {
        schemaVersion: number;
        stage: string;
        status: string;
        reasons: string[];
        data: IntakeData;
      };
      assert.equal(dumped.schemaVersion, 1);
      assert.equal(dumped.stage, "intake");
      assert.equal(dumped.status, "ok");
      assert.equal(dumped.data.repo.source, "path");
      assert.equal(dumped.data.repo.commitCount, 4);
      assert.deepEqual(dumped.data.options, {
        top: 7,
        buildTimeoutMinutes: 20,
        history: true,
      });
      assert.equal(dumped.data.language, "java");
      assert.equal(dumped.data.buildSystem.kind, "maven");
      assert.equal(existsSync(join(workdir, "repo")), true, "--stage mode must not delete clone");
    } finally {
      rmTree(repo);
      rmTree(workdir);
    }
  });

  // Regression test #15: intake run twice into the same workdir (existing clone must be refused, never deleted)
  it("regression #15: refuses to run intake twice into the same workdir and leaves existing clone untouched", async () => {
    const repo = await createGitFixtureRepo({ "pom.xml": "<project/>" }, 2);
    const workdir = mkdtempSync(join(tmpdir(), "covscout-reg15-"));

    try {
      const ctx1 = createStageContext("intake", workdir, defaultArtifactRegistry, {
        repoInput: repo,
        options: { top: 5, buildTimeoutMinutes: 15, history: false },
      });
      const res1 = await runIntakeStage(ctx1);
      assert.equal(res1.status, "ok");

      const cloneDir = resolve(workdir, "repo");
      const sentinelPath = join(cloneDir, "sentinel.txt");
      writeFileSync(sentinelPath, "first-clone-content", "utf8");

      const ctx2 = createStageContext("intake", workdir, defaultArtifactRegistry, {
        repoInput: repo,
        options: { top: 5, buildTimeoutMinutes: 15, history: false },
      });
      const res2 = await runIntakeStage(ctx2);
      assert.equal(res2.status, "failed");
      assert.ok(
        res2.reasons.some((r) => r.includes(cloneDir)),
        `expected failure reason to name ${cloneDir}, got ${JSON.stringify(res2.reasons)}`,
      );

      assert.equal(existsSync(sentinelPath), true, "existing clone contents must remain untouched");
      assert.equal(readFileSync(sentinelPath, "utf8"), "first-clone-content");
    } finally {
      rmTree(repo);
      rmTree(workdir);
    }
  });

  // Regression test #16: git hanging on a credential prompt (must fail fast)
  it("regression #16: clone of a URL requiring credentials (HTTP 401) fails fast without hanging", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "covscout-reg16-"));
    const server = createServer((_req, res) => {
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="covscout-test"' });
      res.end("Unauthorized");
    });

    await new Promise<void>((resolveListen) => {
      server.listen(0, "127.0.0.1", () => resolveListen());
    });

    try {
      const { port } = server.address() as AddressInfo;
      const authUrl = `http://127.0.0.1:${port}/private/repo.git`;
      const startMs = Date.now();

      const ctx = createStageContext("intake", workdir, defaultArtifactRegistry, {
        repoInput: authUrl,
        options: { top: 5, buildTimeoutMinutes: 15, history: false },
      });
      const res = await runIntakeStage(ctx);
      const elapsedMs = Date.now() - startMs;

      assert.equal(res.status, "failed");
      assert.ok(elapsedMs < 15_000, `expected fast failure on 401 auth prompt, took ${elapsedMs}ms`);
      assert.ok(
        res.reasons.some((r) => /git clone failed/i.test(r)),
        `expected clear clone failure reason, got ${JSON.stringify(res.reasons)}`,
      );
      const env = readArtifact<IntakeData>(workdir, "intake");
      assert.equal(env.status, "failed");
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      rmTree(workdir);
    }
  });

  // Regression test #17: clone left behind when intake fails after cloning in a full run
  it("regression #17: full run on git repo with no build file exits 2 and deletes <workdir>/repo", async () => {
    const repo = await createGitFixtureRepo({ "README.md": "# no build system here\n" }, 2);
    const workdir = mkdtempSync(join(tmpdir(), "covscout-reg17-"));

    try {
      let stderr = "";
      const code = await runCli([repo, "--workdir", workdir], {
        io: {
          stdout: () => {},
          stderr: (s) => {
            stderr += s;
          },
        },
      });

      assert.equal(code, EXIT_CODES.FAILED);
      assert.match(stderr, /no supported build system/i);
      assert.equal(existsSync(join(workdir, "artifacts", "intake.json")), true);
      assert.equal(
        existsSync(join(workdir, "repo")),
        false,
        "clone created by intake must be deleted when intake fails after cloning in a full run",
      );
    } finally {
      rmTree(repo);
      rmTree(workdir);
    }
  });

  it("safety: pre-existing <workdir>/repo/keep.txt survives a failing full run untouched", async () => {
    const repo = await createGitFixtureRepo({ "pom.xml": "<project/>" }, 2);
    const workdir = mkdtempSync(join(tmpdir(), "covscout-keep-"));
    const existingRepoDir = join(workdir, "repo");
    const keepFile = join(existingRepoDir, "keep.txt");

    try {
      mkdirSync(existingRepoDir, { recursive: true });
      writeFileSync(keepFile, "do not delete me", "utf8");

      let stderr = "";
      const code = await runCli([repo, "--workdir", workdir], {
        io: {
          stdout: () => {},
          stderr: (s) => {
            stderr += s;
          },
        },
      });

      assert.equal(code, EXIT_CODES.FAILED);
      assert.ok(stderr.includes(resolve(existingRepoDir)), `expected path in stderr, got: ${stderr}`);
      assert.equal(existsSync(keepFile), true, "pre-existing <workdir>/repo/keep.txt must survive");
      assert.equal(readFileSync(keepFile, "utf8"), "do not delete me");
    } finally {
      rmTree(repo);
      rmTree(workdir);
    }
  });
});
