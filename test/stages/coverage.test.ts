import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import {
  buildGradleCoverageArgv,
  buildGradleInitScript,
  buildMavenCoverageArgv,
  createJavaCoverageAdapter,
} from "../../src/adapters/java/coverage.ts";
import type { CoverageAdapter, CoverageRawData } from "../../src/adapters/types.ts";
import { defaultArtifactRegistry, readArtifact, writeArtifact } from "../../src/artifacts/store.ts";
import { JACOCO_VERSION } from "../../src/config/limits.ts";
import type { ProcessRunner, RunOptions, RunResult } from "../../src/process/run.ts";
import { CoverageRawDataSchema, runCoverageStage } from "../../src/stages/coverage.ts";
import type { IntakeData } from "../../src/stages/intake.ts";
import { createStageContext } from "../../src/stages/registry.ts";

function rmTree(path: string): void {
  rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

interface RecordedCall {
  command: string;
  args: readonly string[];
  options: RunOptions;
}

function makeFakeResult(overrides: Partial<RunResult> = {}): RunResult {
  return {
    exitCode: 0,
    signal: null,
    stdout: "",
    stderr: "",
    truncated: false,
    timedOut: false,
    durationMs: 12,
    ...overrides,
  };
}

function writeIntakeFixture(
  workdir: string,
  cloneDir: string,
  overrides: Partial<{
    kind: "maven" | "gradle";
    tool: "wrapper" | "system";
    command: string;
    buildTimeoutMinutes: number;
  }> = {},
): IntakeData {
  const kind = overrides.kind ?? "maven";
  const tool = overrides.tool ?? "system";
  const command = overrides.command ?? (kind === "maven" ? "mvn.cmd" : "gradle.bat");
  const buildTimeoutMinutes = overrides.buildTimeoutMinutes ?? 15;

  const data: IntakeData = {
    repo: {
      input: cloneDir,
      source: "path",
      localPath: cloneDir,
      headCommit: "deadbeef",
      commitCount: 1,
    },
    options: {
      top: 5,
      buildTimeoutMinutes,
      history: false,
    },
    language: "java",
    buildSystem: { kind, tool, command },
  };

  writeArtifact<IntakeData>(workdir, "intake", {
    schemaVersion: 1,
    stage: "intake",
    status: "ok",
    reasons: [],
    data,
  });

  return data;
}

const SAMPLE_JACOCO_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<!DOCTYPE report PUBLIC "-//JACOCO//DTD Report 1.1//EN" "report.dtd">\n<report name="demo"><package name="com/example"/></report>\n';

describe("CoverageRawDataSchema invariants", () => {
  const baseData: CoverageRawData = {
    mode: "jacoco",
    tool: { name: "jacoco", version: JACOCO_VERSION },
    jdk: { versionString: 'java version "26.0.2" 2026-07-21' },
    build: {
      kind: "maven",
      argv: buildMavenCoverageArgv("mvn.cmd"),
      exitCode: 0,
      timedOut: false,
      durationMs: 100,
      truncated: false,
      logPath: resolve("logs", "coverage-build.log"),
      logTail: ["[INFO] BUILD SUCCESS"],
    },
    reports: [{ format: "jacoco-xml", path: "target/site/jacoco/jacoco.xml", module: "." }],
    execFiles: ["target/jacoco.exec"],
  };

  it("enforces mode/reports invariant in both directions", () => {
    assert.equal(CoverageRawDataSchema.safeParse(baseData).success, true);
    assert.equal(
      CoverageRawDataSchema.safeParse({ ...baseData, mode: "unavailable", reports: [], execFiles: [] }).success,
      true,
    );

    // mode "jacoco" with empty reports -> invalid
    const jacocoEmpty = CoverageRawDataSchema.safeParse({ ...baseData, mode: "jacoco", reports: [] });
    assert.equal(jacocoEmpty.success, false);

    // mode "unavailable" with non-empty reports -> invalid
    const unavailableWithReport = CoverageRawDataSchema.safeParse({
      ...baseData,
      mode: "unavailable",
    });
    assert.equal(unavailableWithReport.success, false);
  });
});

describe("Java coverage command builders", () => {
  it("builds exact Maven argv for wrapper and system commands using JACOCO_VERSION without -ntp", () => {
    const sysArgv = buildMavenCoverageArgv("mvn.cmd");
    assert.deepEqual(sysArgv, [
      "mvn.cmd",
      "-B",
      "-Dmaven.test.failure.ignore=true",
      `org.jacoco:jacoco-maven-plugin:${JACOCO_VERSION}:prepare-agent`,
      "test",
      `org.jacoco:jacoco-maven-plugin:${JACOCO_VERSION}:report`,
    ]);
    assert.equal(sysArgv.includes("-ntp"), false);

    const wrapperCmd = resolve("work", "repo", "mvnw.cmd");
    const wrapperArgv = buildMavenCoverageArgv(wrapperCmd);
    assert.deepEqual(wrapperArgv, [
      wrapperCmd,
      "-B",
      "-Dmaven.test.failure.ignore=true",
      `org.jacoco:jacoco-maven-plugin:${JACOCO_VERSION}:prepare-agent`,
      "test",
      `org.jacoco:jacoco-maven-plugin:${JACOCO_VERSION}:report`,
    ]);
  });

  it("builds exact Gradle argv and init script with pinned JACOCO_VERSION and XML enabled outside clone", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "covscout-gradle-unit-"));
    const cloneDir = join(workdir, "repo");
    mkdirSync(cloneDir, { recursive: true });

    try {
      const intake = writeIntakeFixture(workdir, cloneDir, {
        kind: "gradle",
        tool: "wrapper",
        command: resolve(cloneDir, "gradlew.bat"),
      });

      const calls: RecordedCall[] = [];
      const fakeRun: ProcessRunner = async (command, args = [], options = {}) => {
        calls.push({ command, args, options });
        if (command === "java") {
          return makeFakeResult({ stderr: 'openjdk version "21.0.5" 2024-10-15\n' });
        }
        const xmlPath = join(cloneDir, "build", "reports", "jacoco", "test", "jacocoTestReport.xml");
        const execPath = join(cloneDir, "build", "jacoco", "test.exec");
        mkdirSync(dirname(xmlPath), { recursive: true });
        mkdirSync(dirname(execPath), { recursive: true });
        writeFileSync(xmlPath, SAMPLE_JACOCO_XML, "utf8");
        writeFileSync(execPath, "exec-bytes", "utf8");
        return makeFakeResult({ exitCode: 0, stdout: "BUILD SUCCESSFUL\n" });
      };

      const ctx = createStageContext("coverage", workdir, defaultArtifactRegistry);
      const status = await runCoverageStage(ctx, {
        selectAdapter: () => createJavaCoverageAdapter(fakeRun),
      });

      assert.equal(status.status, "ok");
      const buildCall = calls.find((c) => c.command === intake.buildSystem.command);
      assert.ok(buildCall, "expected gradle command to be invoked");

      const expectedInit = resolve(workdir, "jacoco-init.gradle");
      assert.deepEqual(
        [buildCall.command, ...buildCall.args],
        buildGradleCoverageArgv(intake.buildSystem.command, expectedInit),
      );
      assert.equal(buildCall.args.includes("--no-daemon"), true);
      assert.equal(existsSync(expectedInit), true, "init script must be written under <workdir>/");
      assert.equal(
        expectedInit.startsWith(resolve(cloneDir)),
        false,
        "init script must be written outside the clone",
      );

      const script = readFileSync(expectedInit, "utf8");
      assert.equal(script, buildGradleInitScript(JACOCO_VERSION));
      assert.ok(script.includes(JACOCO_VERSION));
      assert.ok(script.includes("apply plugin: 'jacoco'"));
      assert.ok(script.includes("xml.required"));

      const env = readArtifact<CoverageRawData>(workdir, "coverage-raw");
      assert.equal(env.status, "ok");
      assert.equal(env.data.mode, "jacoco");
      assert.deepEqual(env.data.reports, [
        {
          format: "jacoco-xml",
          path: "build/reports/jacoco/test/jacocoTestReport.xml",
          module: ".",
        },
      ]);
      assert.deepEqual(env.data.execFiles, ["build/jacoco/test.exec"]);
    } finally {
      rmTree(workdir);
    }
  });
});

describe("coverage stage preconditions, classifications, and seam", () => {
  it("fails without spawning any process when intake is missing, failed, or clone directory is missing", async () => {
    const cases = ["missing-intake", "failed-intake", "missing-clone"] as const;

    for (const kind of cases) {
      const workdir = mkdtempSync(join(tmpdir(), `covscout-cov-${kind}-`));
      try {
        if (kind === "failed-intake") {
          writeArtifact<IntakeData>(workdir, "intake", {
            schemaVersion: 1,
            stage: "intake",
            status: "failed",
            reasons: ["no supported build system"],
          });
        } else if (kind === "missing-clone") {
          writeIntakeFixture(workdir, join(workdir, "nonexistent-repo"));
        }

        let spawned = 0;
        const fakeRun: ProcessRunner = async () => {
          spawned++;
          return makeFakeResult();
        };

        const ctx = createStageContext("coverage", workdir, defaultArtifactRegistry);
        const res = await runCoverageStage(ctx, {
          selectAdapter: () => createJavaCoverageAdapter(fakeRun),
        });

        assert.equal(res.status, "failed", `case: ${kind}`);
        assert.ok(res.reasons.length > 0, `expected failure reason for ${kind}`);
        assert.equal(spawned, 0, `no process should be spawned for ${kind}`);

        const env = readArtifact<CoverageRawData>(workdir, "coverage-raw");
        assert.equal(env.status, "failed");
        assert.equal(env.data, undefined);
      } finally {
        rmTree(workdir);
      }
    }
  });

  it("classifies non-zero exit (with 40-line logTail), timeout (using intake timeout), no-data argLine, truncation, and unsupported class file", async () => {
    // 1. Non-zero exit with >40 log lines -> degraded + 40-line logTail
    {
      const workdir = mkdtempSync(join(tmpdir(), "covscout-cov-nonzero-"));
      const cloneDir = join(workdir, "repo");
      mkdirSync(cloneDir, { recursive: true });
      try {
        writeIntakeFixture(workdir, cloneDir);
        const lines = Array.from({ length: 60 }, (_, i) => `log line ${i + 1}`).join("\n") + "\n";
        const fakeRun: ProcessRunner = async (cmd) => {
          if (cmd === "java") return makeFakeResult({ stderr: 'java version "26.0.2"\n' });
          return makeFakeResult({ exitCode: 1, stderr: lines });
        };

        const ctx = createStageContext("coverage", workdir, defaultArtifactRegistry);
        const res = await runCoverageStage(ctx, {
          selectAdapter: () => createJavaCoverageAdapter(fakeRun),
        });
        assert.equal(res.status, "degraded");
        assert.ok(res.reasons.some((r) => /exit code 1/i.test(r)));

        const env = readArtifact<CoverageRawData>(workdir, "coverage-raw");
        assert.equal(env.status, "degraded");
        assert.equal(env.data.mode, "unavailable");
        assert.equal(env.data.build.logTail.length, 40);
        assert.equal(env.data.build.logTail[0], "log line 21");
        assert.equal(env.data.build.logTail[39], "log line 60");
        assert.equal(env.data.build.logPath, resolve(workdir, "logs", "coverage-build.log"));
        assert.equal(existsSync(env.data.build.logPath), true);
        assert.equal(existsSync(join(cloneDir, "coverage-build.log")), false);
      } finally {
        rmTree(workdir);
      }
    }

    // 2. Timeout derives ms from intake.options.buildTimeoutMinutes (not hardcoded)
    {
      const workdir = mkdtempSync(join(tmpdir(), "covscout-cov-timeout-"));
      const cloneDir = join(workdir, "repo");
      mkdirSync(cloneDir, { recursive: true });
      try {
        writeIntakeFixture(workdir, cloneDir, { buildTimeoutMinutes: 7 });
        let observedTimeoutMs: number | undefined;
        const fakeRun: ProcessRunner = async (cmd, _args, opts) => {
          if (cmd === "java") return makeFakeResult({ stderr: 'java version "21.0.1"\n' });
          observedTimeoutMs = opts?.timeoutMs;
          return makeFakeResult({ exitCode: null, timedOut: true, durationMs: 420_000 });
        };

        const ctx = createStageContext("coverage", workdir, defaultArtifactRegistry);
        const res = await runCoverageStage(ctx, {
          selectAdapter: () => createJavaCoverageAdapter(fakeRun),
        });
        assert.equal(observedTimeoutMs, 7 * 60_000);
        assert.equal(res.status, "degraded");
        assert.ok(res.reasons.some((r) => /timed out/i.test(r)));

        const env = readArtifact<CoverageRawData>(workdir, "coverage-raw");
        assert.equal(env.status, "degraded");
        assert.equal(env.data.mode, "unavailable");
        assert.equal(env.data.build.timedOut, true);
      } finally {
        rmTree(workdir);
      }
    }

    // 3. Build succeeded (exit 0) but produced no exec/XML -> degraded with argLine reason
    {
      const workdir = mkdtempSync(join(tmpdir(), "covscout-cov-nodata-"));
      const cloneDir = join(workdir, "repo");
      mkdirSync(cloneDir, { recursive: true });
      try {
        writeIntakeFixture(workdir, cloneDir);
        const fakeRun: ProcessRunner = async (cmd) => {
          if (cmd === "java") return makeFakeResult({ stderr: 'java version "21.0.1"\n' });
          return makeFakeResult({ exitCode: 0, stdout: "[INFO] BUILD SUCCESS\n" });
        };

        const ctx = createStageContext("coverage", workdir, defaultArtifactRegistry);
        const res = await runCoverageStage(ctx, {
          selectAdapter: () => createJavaCoverageAdapter(fakeRun),
        });
        assert.equal(res.status, "degraded");
        assert.ok(res.reasons.some((r) => /argLine/i.test(r)));

        const env = readArtifact<CoverageRawData>(workdir, "coverage-raw");
        assert.equal(env.status, "degraded");
        assert.equal(env.data.mode, "unavailable");
        assert.deepEqual(env.data.reports, []);
      } finally {
        rmTree(workdir);
      }
    }

    // 4. Output truncated -> degraded even when report exists
    {
      const workdir = mkdtempSync(join(tmpdir(), "covscout-cov-trunc-"));
      const cloneDir = join(workdir, "repo");
      mkdirSync(cloneDir, { recursive: true });
      try {
        writeIntakeFixture(workdir, cloneDir);
        const fakeRun: ProcessRunner = async (cmd) => {
          if (cmd === "java") return makeFakeResult({ stderr: 'java version "21.0.1"\n' });
          const xmlPath = join(cloneDir, "target", "site", "jacoco", "jacoco.xml");
          mkdirSync(dirname(xmlPath), { recursive: true });
          writeFileSync(xmlPath, SAMPLE_JACOCO_XML, "utf8");
          return makeFakeResult({ exitCode: 0, truncated: true, stdout: "tail..." });
        };

        const ctx = createStageContext("coverage", workdir, defaultArtifactRegistry);
        const res = await runCoverageStage(ctx, {
          selectAdapter: () => createJavaCoverageAdapter(fakeRun),
        });
        assert.equal(res.status, "degraded");
        assert.ok(res.reasons.some((r) => /truncated/i.test(r)));

        const env = readArtifact<CoverageRawData>(workdir, "coverage-raw");
        assert.equal(env.status, "degraded");
        assert.equal(env.data.mode, "jacoco");
        assert.equal(env.data.build.truncated, true);
      } finally {
        rmTree(workdir);
      }
    }

    // 5. Unsupported class file major version -> degraded naming both JDK version and JACOCO_VERSION
    {
      const workdir = mkdtempSync(join(tmpdir(), "covscout-cov-classver-"));
      const cloneDir = join(workdir, "repo");
      mkdirSync(cloneDir, { recursive: true });
      try {
        writeIntakeFixture(workdir, cloneDir);
        const jdkLine = 'java version "27.0.1" 2027-01-19';
        const fakeRun: ProcessRunner = async (cmd) => {
          if (cmd === "java") return makeFakeResult({ stderr: `${jdkLine}\n` });
          return makeFakeResult({
            exitCode: 1,
            stderr: "java.lang.IllegalArgumentException: Unsupported class file major version 71\n",
          });
        };

        const ctx = createStageContext("coverage", workdir, defaultArtifactRegistry);
        const res = await runCoverageStage(ctx, {
          selectAdapter: () => createJavaCoverageAdapter(fakeRun),
        });
        assert.equal(res.status, "degraded");
        assert.ok(
          res.reasons.some((r) => r.includes(jdkLine) && r.includes(JACOCO_VERSION)),
          `expected reason naming both JDK "${jdkLine}" and JaCoCo "${JACOCO_VERSION}", got ${JSON.stringify(res.reasons)}`,
        );
      } finally {
        rmTree(workdir);
      }
    }
  });

  it("discovers multi-module XML/exec outputs, skips .git/node_modules, and rejects invalid XML", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "covscout-cov-walk-"));
    const cloneDir = join(workdir, "repo");
    mkdirSync(cloneDir, { recursive: true });
    try {
      writeIntakeFixture(workdir, cloneDir);
      const fakeRun: ProcessRunner = async (cmd) => {
        if (cmd === "java") return makeFakeResult({ stderr: 'java version "26.0.2"\n' });
        const write = (rel: string, content: string) => {
          const p = join(cloneDir, rel);
          mkdirSync(dirname(p), { recursive: true });
          writeFileSync(p, content, "utf8");
        };
        write("target/jacoco.exec", "exec");
        write("target/site/jacoco/jacoco.xml", SAMPLE_JACOCO_XML);
        write("sub/mod-a/target/jacoco.exec", "exec");
        write("sub/mod-a/target/site/jacoco/jacoco.xml", SAMPLE_JACOCO_XML);
        write(".git/target/site/jacoco/jacoco.xml", SAMPLE_JACOCO_XML);
        write("node_modules/pkg/target/site/jacoco/jacoco.xml", SAMPLE_JACOCO_XML);
        write("bad-mod/target/site/jacoco/jacoco.xml", "<html>not jacoco</html>");
        return makeFakeResult({ exitCode: 0, stdout: "ok" });
      };

      const ctx = createStageContext("coverage", workdir, defaultArtifactRegistry);
      const res = await runCoverageStage(ctx, {
        selectAdapter: () => createJavaCoverageAdapter(fakeRun),
      });
      // Degraded because bad-mod XML was invalid and ignored.
      assert.equal(res.status, "degraded");
      assert.ok(res.reasons.some((r) => /bad-mod\/target\/site\/jacoco\/jacoco\.xml/.test(r)));

      const env = readArtifact<CoverageRawData>(workdir, "coverage-raw");
      assert.equal(env.status, "degraded");
      assert.equal(env.data.mode, "jacoco");
      assert.deepEqual(env.data.reports, [
        { format: "jacoco-xml", path: "sub/mod-a/target/site/jacoco/jacoco.xml", module: "sub/mod-a" },
        { format: "jacoco-xml", path: "target/site/jacoco/jacoco.xml", module: "." },
      ]);
      assert.deepEqual(env.data.execFiles, ["sub/mod-a/target/jacoco.exec", "target/jacoco.exec"]);
    } finally {
      rmTree(workdir);
    }
  });

  it("static check: src/stages/coverage.ts does not import from src/adapters/java/", () => {
    const source = readFileSync(resolve("src", "stages", "coverage.ts"), "utf8");
    assert.equal(/adapters\/java/.test(source), false, "src/stages/coverage.ts must not import from src/adapters/java/");
  });

  it("seam proof: a fake CoverageAdapter drives the coverage stage and produces a valid artifact", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "covscout-cov-seam-"));
    const cloneDir = join(workdir, "repo");
    mkdirSync(cloneDir, { recursive: true });
    try {
      writeIntakeFixture(workdir, cloneDir);
      let seenLogPath = "";

      const fakeAdapter: CoverageAdapter = {
        language: "java",
        async run(input) {
          seenLogPath = input.logPath;
          return {
            status: "ok",
            reasons: [],
            data: {
              mode: "jacoco",
              tool: { name: "jacoco", version: JACOCO_VERSION },
              jdk: { versionString: "fake-jdk 1" },
              build: {
                kind: "maven",
                argv: ["fake-mvn", "test"],
                exitCode: 0,
                timedOut: false,
                durationMs: 5,
                truncated: false,
                logPath: input.logPath,
                logTail: ["fake ok"],
              },
              reports: [{ format: "jacoco-xml", path: "target/site/jacoco/jacoco.xml", module: "." }],
              execFiles: ["target/jacoco.exec"],
            },
          };
        },
      };

      const ctx = createStageContext("coverage", workdir, defaultArtifactRegistry);
      const res = await runCoverageStage(ctx, { selectAdapter: () => fakeAdapter });
      assert.equal(res.status, "ok");
      assert.equal(seenLogPath, resolve(workdir, "logs", "coverage-build.log"));

      const env = readArtifact<CoverageRawData>(workdir, "coverage-raw");
      assert.equal(env.status, "ok");
      assert.equal(env.data.mode, "jacoco");
      assert.equal(env.data.jdk.versionString, "fake-jdk 1");
    } finally {
      rmTree(workdir);
    }
  });
});
