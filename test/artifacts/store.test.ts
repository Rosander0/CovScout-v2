import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { z } from "zod";
import { CommitCountSchema, CoverageSchema } from "../../src/artifacts/schemas.ts";
import {
  ArtifactRegistry,
  ArtifactValidationError,
  artifactFilePath,
  artifactsDir,
  readArtifact,
  writeArtifact,
} from "../../src/artifacts/store.ts";

describe("artifact store", () => {
  it("writes and reads back a validated artifact round-trip", () => {
    const workdir = mkdtempSync(join(tmpdir(), "covscout-art-"));
    try {
      const registry = new ArtifactRegistry();
      const ChurnDataSchema = z.object({
        counts: z.record(z.string(), CommitCountSchema),
      });
      registry.register("churn", ChurnDataSchema);

      const written = writeArtifact(
        workdir,
        "churn",
        {
          schemaVersion: 1,
          stage: "churn",
          status: "ok",
          reasons: [],
          data: { counts: { "java:src/Foo.java#Foo": 0 } },
        },
        registry,
      );

      const loaded = readArtifact<z.infer<typeof ChurnDataSchema>>(workdir, "churn", registry);
      assert.deepEqual(loaded, written);
      assert.equal(loaded.data.counts["java:src/Foo.java#Foo"], 0);
    } finally {
      rmSync(workdir, { recursive: true, force: true });
    }
  });

  it("throws ArtifactValidationError naming artifact and field on corrupted JSON or schema mismatch", () => {
    const workdir = mkdtempSync(join(tmpdir(), "covscout-corrupt-"));
    try {
      const registry = new ArtifactRegistry();
      registry.register("units", z.object({ coverage: CoverageSchema }));

      mkdirSync(artifactsDir(workdir), { recursive: true });

      // Corrupted JSON
      writeFileSync(artifactFilePath(workdir, "units"), "{not valid json", "utf8");
      assert.throws(
        () => readArtifact(workdir, "units", registry),
        (err: unknown) => {
          assert.ok(err instanceof ArtifactValidationError);
          assert.match(err.message, /units\.json/);
          assert.match(err.message, /<root>/);
          return true;
        },
      );

      // Valid JSON but invalid field value (ratio > 1) and empty reasons on degraded
      writeFileSync(
        artifactFilePath(workdir, "units"),
        JSON.stringify({
          schemaVersion: 1,
          stage: "units",
          status: "degraded",
          reasons: [],
          data: {
            coverage: { status: "measured", linesCovered: 1, linesTotal: 2, ratio: 1.5 },
          },
        }),
        "utf8",
      );

      assert.throws(
        () => readArtifact(workdir, "units", registry),
        (err: unknown) => {
          assert.ok(err instanceof ArtifactValidationError);
          assert.match(err.message, /units\.json/);
          assert.match(err.message, /data\.coverage\.ratio/);
          assert.match(err.message, /reasons/);
          return true;
        },
      );
    } finally {
      rmSync(workdir, { recursive: true, force: true });
    }
  });

  it("leaves no partial or temp file behind when write validation fails", () => {
    const workdir = mkdtempSync(join(tmpdir(), "covscout-atomic-"));
    try {
      const registry = new ArtifactRegistry();
      registry.register("churn", z.object({ commitCount: CommitCountSchema }));

      assert.throws(
        () =>
          writeArtifact(
            workdir,
            "churn",
            {
              schemaVersion: 1,
              stage: "churn",
              status: "ok",
              reasons: [],
              data: { commitCount: -1 },
            },
            registry,
          ),
        (err: unknown) => {
          assert.ok(err instanceof ArtifactValidationError);
          assert.match(err.message, /churn\.json/);
          assert.match(err.message, /data\.commitCount/);
          return true;
        },
      );

      assert.equal(existsSync(artifactFilePath(workdir, "churn")), false);
      if (existsSync(artifactsDir(workdir))) {
        assert.deepEqual(readdirSync(artifactsDir(workdir)), []);
      }
    } finally {
      rmSync(workdir, { recursive: true, force: true });
    }
  });
});
