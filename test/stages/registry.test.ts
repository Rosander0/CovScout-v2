import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { z } from "zod";
import { STAGE_NAMES } from "../../src/artifacts/schemas.ts";
import { ArtifactRegistry, writeArtifact } from "../../src/artifacts/store.ts";
import {
  STAGE_REGISTRY,
  StageAccessError,
  createStageContext,
} from "../../src/stages/registry.ts";

describe("stage registry and access control", () => {
  it("declares all 7 stages with exact section 4 reads and writes", () => {
    assert.deepEqual(Object.keys(STAGE_REGISTRY), [...STAGE_NAMES]);
    assert.deepEqual(STAGE_REGISTRY.intake.reads, []);
    assert.deepEqual(STAGE_REGISTRY.coverage.reads, ["intake"]);
    assert.deepEqual(STAGE_REGISTRY.units.reads, ["intake", "coverage-raw"]);
    assert.deepEqual(STAGE_REGISTRY.churn.reads, ["intake", "units"]);
    assert.deepEqual(STAGE_REGISTRY.rank.reads, ["units", "churn"]);
    assert.deepEqual(STAGE_REGISTRY.stubs.reads, ["intake", "units", "rank"]);
    assert.deepEqual(STAGE_REGISTRY.report.reads, [
      "intake",
      "coverage-raw",
      "units",
      "churn",
      "rank",
      "stubs",
    ]);
  });

  it("blocks stages from reading undeclared artifacts and allows declared reads", () => {
    const workdir = mkdtempSync(join(tmpdir(), "covscout-acl-"));
    try {
      const registry = new ArtifactRegistry();
      const DummySchema = z.object({ ok: z.boolean() });
      registry.register("intake", DummySchema);
      registry.register("coverage-raw", DummySchema);
      registry.register("units", DummySchema);
      registry.register("churn", DummySchema);

      writeArtifact(
        workdir,
        "intake",
        { schemaVersion: 1, stage: "intake", status: "ok", reasons: [], data: { ok: true } },
        registry,
      );
      writeArtifact(
        workdir,
        "coverage-raw",
        { schemaVersion: 1, stage: "coverage", status: "ok", reasons: [], data: { ok: true } },
        registry,
      );
      writeArtifact(
        workdir,
        "units",
        { schemaVersion: 1, stage: "units", status: "ok", reasons: [], data: { ok: true } },
        registry,
      );

      // Stage 1: rank may read units/churn, must NOT read intake
      const rankCtx = createStageContext("rank", workdir, registry);
      assert.equal(rankCtx.read<{ ok: boolean }>("units").data.ok, true);
      assert.throws(
        () => rankCtx.read("intake"),
        (err: unknown) => {
          assert.ok(err instanceof StageAccessError);
          assert.match(err.message, /rank/);
          assert.match(err.message, /intake/);
          return true;
        },
      );

      // Stage 2: churn may read intake/units, must NOT read coverage-raw
      const churnCtx = createStageContext("churn", workdir, registry);
      assert.equal(churnCtx.read<{ ok: boolean }>("intake").data.ok, true);
      assert.throws(
        () => churnCtx.read("coverage-raw"),
        (err: unknown) => {
          assert.ok(err instanceof StageAccessError);
          assert.match(err.message, /churn/);
          assert.match(err.message, /coverage-raw/);
          return true;
        },
      );
    } finally {
      rmSync(workdir, { recursive: true, force: true });
    }
  });

  it("stubs every stage to fail with 'not implemented'", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "covscout-stubs-"));
    try {
      for (const stage of STAGE_NAMES) {
        const ctx = createStageContext(stage, workdir);
        const res = await STAGE_REGISTRY[stage].run(ctx);
        assert.equal(res.status, "failed");
        assert.ok(res.reasons.some((r) => /not implemented/i.test(r)));
      }
    } finally {
      rmSync(workdir, { recursive: true, force: true });
    }
  });
});
