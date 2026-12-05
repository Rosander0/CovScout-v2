import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { z } from "zod";
import { ArtifactRegistry } from "../src/artifacts/store.ts";
import { EXIT_CODES, parseCliArgs, runCli } from "../src/cli.ts";
import { runProcess } from "../src/process/run.ts";
import { getStageSpec } from "../src/stages/registry.ts";

function createCapturedIO() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: (s: string) => {
        stdout += s;
      },
      stderr: (s: string) => {
        stderr += s;
      },
    },
    getStdout: () => stdout,
    getStderr: () => stderr,
  };
}

describe("CLI argument parsing and execution", () => {
  it("accepts flags in any position around <repo>", () => {
    const expected = {
      repo: "https://example.com/repo.git",
      top: 3,
      buildTimeoutMinutes: 20,
      history: true,
      dump: false,
    };

    assert.deepEqual(
      parseCliArgs(["https://example.com/repo.git", "--top", "3", "--build-timeout", "20", "--history"]),
      expected,
    );
    assert.deepEqual(
      parseCliArgs(["--history", "--top", "3", "https://example.com/repo.git", "--build-timeout=20"]),
      expected,
    );
    assert.deepEqual(
      parseCliArgs(["--build-timeout", "20", "--history", "--top=3", "https://example.com/repo.git"]),
      expected,
    );
  });

  it("exits 64 on every bad-usage case", async () => {
    const badCases: string[][] = [
      [],
      ["repo1", "repo2"],
      ["repo1", "--unknown"],
      ["--stage", "nonexistent", "--workdir", "w"],
      ["--stage", "rank"],
      ["--dump", "repo1"],
      ["repo1", "--top", "0"],
      ["repo1", "--top", "-2"],
      ["repo1", "--top", "1.5"],
      ["repo1", "--top", "abc"],
      ["repo1", "--top"],
      ["repo1", "--build-timeout", "0"],
      ["repo1", "--build-timeout", "-5"],
      ["repo1", "--build-timeout", "nope"],
      ["repo1", "--build-timeout"],
      ["repo1", "--history=true"],
      ["--stage", "rank", "--workdir", "w", "--dump=true"],
      ["--stage", "--workdir", "w"],
      ["--stage", "rank", "--workdir"],
    ];

    for (const argv of badCases) {
      const cap = createCapturedIO();
      const code = await runCli(argv, { io: cap.io });
      assert.equal(code, EXIT_CODES.USAGE, `expected exit 64 for argv=${JSON.stringify(argv)}`);
      assert.ok(cap.getStderr().length > 0, `expected usage error message for argv=${JSON.stringify(argv)}`);
    }
  });

  it("exits 2 with a clear message when running --stage on a stub stage via node src/cli.ts", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "covscout-cli-"));
    try {
      const res = await runProcess(process.execPath, [
        "src/cli.ts",
        "--stage",
        "coverage",
        "--workdir",
        workdir,
      ]);

      assert.equal(res.exitCode, EXIT_CODES.FAILED);
      assert.match(res.stderr, /not implemented/i);
      assert.match(res.stderr, /coverage/);
    } finally {
      rmSync(workdir, { recursive: true, force: true });
    }
  });

  it("rejects --stage intake without <repo> with exit 64 and accepts --stage coverage without <repo>", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "covscout-stage-repo-"));
    try {
      const capIntake = createCapturedIO();
      const intakeCode = await runCli(["--stage", "intake", "--workdir", workdir], {
        io: capIntake.io,
      });
      assert.equal(intakeCode, EXIT_CODES.USAGE);
      assert.match(capIntake.getStderr(), /<repo>/);

      const parsedCoverage = parseCliArgs(["--stage", "coverage", "--workdir", workdir]);
      assert.equal(parsedCoverage.stage, "coverage");
      assert.equal(parsedCoverage.repo, undefined);

      let reachedStage = false;
      const capCov = createCapturedIO();
      const covCode = await runCli(["--stage", "coverage", "--workdir", workdir], {
        io: capCov.io,
        getStage: (stage) => ({
          ...getStageSpec(stage),
          run: async (ctx) => {
            reachedStage = true;
            return getStageSpec(stage).run(ctx);
          },
        }),
      });
      assert.equal(reachedStage, true);
      assert.equal(covCode, EXIT_CODES.FAILED);
      assert.match(capCov.getStderr(), /not implemented/i);
    } finally {
      rmSync(workdir, { recursive: true, force: true });
    }
  });

  it("supports --stage with --dump and exits 0 on ok, 1 on degraded", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "covscout-dump-"));
    try {
      const registry = new ArtifactRegistry();
      registry.register("intake", z.object({ repo: z.string() }));

      const capOk = createCapturedIO();
      const okCode = await runCli(["demo-repo", "--workdir", workdir, "--dump", "--stage", "intake"], {
        io: capOk.io,
        registry,
        getStage: (stage) => ({
          ...getStageSpec(stage),
          run: async (ctx) => {
            ctx.write("intake", {
              schemaVersion: 1,
              stage: "intake",
              status: "ok",
              reasons: [],
              data: { repo: "demo" },
            });
            return { status: "ok", reasons: [] };
          },
        }),
      });

      assert.equal(okCode, EXIT_CODES.OK);
      const dumped = JSON.parse(capOk.getStdout()) as { schemaVersion: number; data: { repo: string } };
      assert.equal(dumped.schemaVersion, 1);
      assert.equal(dumped.data.repo, "demo");

      const capDeg = createCapturedIO();
      const degCode = await runCli(["demo-repo", "--stage", "intake", "--workdir", workdir], {
        io: capDeg.io,
        registry,
        getStage: (stage) => ({
          ...getStageSpec(stage),
          run: async () => ({ status: "degraded", reasons: ["partial data"] }),
        }),
      });
      assert.equal(degCode, EXIT_CODES.DEGRADED);
      assert.match(capDeg.getStderr(), /partial data/);
    } finally {
      rmSync(workdir, { recursive: true, force: true });
    }
  });
});
