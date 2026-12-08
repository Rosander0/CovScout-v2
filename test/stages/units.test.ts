import assert from "node:assert/strict";
import {
  copyFileSync,
  createWriteStream,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { parseJacocoXmlFile } from "../../src/adapters/java/units.ts";
import type { CoverageRawData, UnitExtractor } from "../../src/adapters/types.ts";
import {
  NOT_STUBBABLE_REASONS,
  makeUnitId,
  type UnitsData,
} from "../../src/artifacts/schemas.ts";
import { defaultArtifactRegistry, readArtifact, writeArtifact } from "../../src/artifacts/store.ts";
import { JACOCO_VERSION } from "../../src/config/limits.ts";
import type { IntakeData } from "../../src/stages/intake.ts";
import { createStageContext } from "../../src/stages/registry.ts";
import { runUnitsStage } from "../../src/stages/units.ts";

function rmTree(path: string): void {
  rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

function writeFileTree(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
}

function writeIntakeAndCoverage(
  workdir: string,
  cloneDir: string,
  reports: Array<{ path: string; module: string }>,
  options: {
    coverageMode?: "jacoco" | "unavailable";
    coverageStatus?: "ok" | "degraded" | "failed";
    coverageReasons?: string[];
  } = {},
): void {
  const mode = options.coverageMode ?? (reports.length > 0 ? "jacoco" : "unavailable");
  const coverageStatus = options.coverageStatus ?? (mode === "jacoco" ? "ok" : "degraded");
  const coverageReasons =
    options.coverageReasons ??
    (coverageStatus === "ok" ? [] : ["Build failed with exit code 1"]);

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

  if (coverageStatus === "failed") {
    writeArtifact<CoverageRawData>(workdir, "coverage-raw", {
      schemaVersion: 1,
      stage: "coverage",
      status: "failed",
      reasons: coverageReasons,
    });
    return;
  }

  writeArtifact<CoverageRawData>(workdir, "coverage-raw", {
    schemaVersion: 1,
    stage: "coverage",
    status: coverageStatus,
    reasons: coverageReasons,
    data: {
      mode,
      tool: { name: "jacoco", version: JACOCO_VERSION },
      jdk: { versionString: 'java version "26.0.2"' },
      build: {
        kind: "maven",
        argv: ["mvn.cmd", "test"],
        exitCode: mode === "jacoco" ? 0 : 1,
        timedOut: false,
        durationMs: 100,
        truncated: false,
        logPath: resolve(workdir, "logs", "coverage-build.log"),
        logTail: [],
      },
      reports: reports.map((r) => ({ format: "jacoco-xml" as const, path: r.path, module: r.module })),
      execFiles: [],
    },
  });
}

function assertConservation(data: UnitsData): void {
  assert.equal(data.stats.units, data.units.length);
  assert.equal(data.stats.excluded, data.excluded.length);
  const folded = data.units.reduce((sum, u) => sum + u.nestedClasses.length, 0);
  assert.equal(data.stats.folded, folded);
  assert.equal(
    data.stats.units + data.stats.folded + data.stats.excluded,
    data.stats.classElements,
  );
}

describe("units stage — parsing, folding, stubbability, and regressions", () => {
  // Regressions #11, #19, #20 + anonymous class + entity decoding + overloads + Stack unmeasured + aggregation + all 7 notStubbableReasons
  it("regressions #11, #19, #20: parses trimmed TheAlgorithms fixture with DOCTYPE, folding, overloads, Stack, aggregation, and all notStubbableReasons", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "covscout-units-alg-"));
    const cloneDir = join(workdir, "repo");
    try {
      const fixtureXml = readFileSync(
        resolve("test", "fixtures", "jacoco", "thealgorithms-trimmed.xml"),
        "utf8",
      );
      writeFileTree(cloneDir, {
        "target/site/jacoco/jacoco.xml": fixtureXml,
        "src/main/java/com/thealgorithms/datastructures/graphs/ConnectedComponent.java": "class ConnectedComponent {} class Graph {}",
        "src/main/java/com/thealgorithms/conversions/RomanToInteger.java": "class RomanToInteger {}",
        "src/main/java/com/thealgorithms/datastructures/stacks/Stack.java": "interface Stack {}",
      });
      writeIntakeAndCoverage(workdir, cloneDir, [
        { path: "target/site/jacoco/jacoco.xml", module: "." },
      ]);

      const ctx = createStageContext("units", workdir, defaultArtifactRegistry);
      const res = await runUnitsStage(ctx);
      assert.equal(res.status, "ok");
      assert.deepEqual(res.reasons, []);

      const env = readArtifact<UnitsData>(workdir, "units");
      assert.equal(env.status, "ok");
      assertConservation(env.data);
      assert.equal(env.data.stats.classElements, 7);
      assert.equal(env.data.stats.units, 4);
      assert.equal(env.data.stats.folded, 3);
      assert.equal(env.data.stats.excluded, 0);

      // Regression #11: no nested class appears as its own unit.
      assert.equal(
        env.data.units.some((u) => u.qualifiedName.includes("$")),
        false,
        "nested classes must never appear as units",
      );

      // Regression #19: Graph and ConnectedComponent share ConnectedComponent.java with distinct ids.
      const cc = env.data.units.find(
        (u) => u.qualifiedName === "com.thealgorithms.datastructures.graphs.ConnectedComponent",
      );
      const graph = env.data.units.find(
        (u) => u.qualifiedName === "com.thealgorithms.datastructures.graphs.Graph",
      );
      assert.ok(cc);
      assert.ok(graph);
      assert.notEqual(cc.id, graph.id);
      assert.equal(cc.sourceFile, graph.sourceFile);
      assert.equal(
        cc.sourceFile,
        "src/main/java/com/thealgorithms/datastructures/graphs/ConnectedComponent.java",
      );
      assert.deepEqual(graph.nestedClasses, [
        "com/thealgorithms/datastructures/graphs/Graph$Edge",
        "com/thealgorithms/datastructures/graphs/Graph$Node",
      ]);

      // Aggregation: Graph outer was 4/4 (1.0), Graph$Edge had 0/4, Graph$Node had 2/2 -> total 6/10 = 0.6 < 1.
      assert.equal(graph.coverage.status, "measured");
      assert.equal(graph.coverage.linesCovered, 6);
      assert.equal(graph.coverage.linesTotal, 10);
      assert.ok(graph.coverage.ratio < 1);
      assert.equal(graph.coverage.ratio, 0.6);

      // Entity decoding of <init> + overloads of `run` distinguished by descriptor.
      const ccInit = cc.methods.find((m) => m.name === "<init>");
      assert.ok(ccInit, "expected &lt;init&gt; to be decoded to <init>");
      assert.equal(ccInit.stubbable, false);
      assert.equal(ccInit.notStubbableReason, "constructor");

      const runVoid = cc.methods.find((m) => m.name === "run" && m.descriptor === "()V");
      const runInt = cc.methods.find((m) => m.name === "run" && m.descriptor === "(I)V");
      assert.ok(runVoid);
      assert.ok(runInt);
      assert.equal(runVoid.stubbable, true);
      assert.equal(runVoid.notStubbableReason, undefined);
      assert.equal(runInt.stubbable, false);
      assert.equal(runInt.notStubbableReason, "partially covered");

      // Anonymous class RomanToInteger$1 folds into RomanToInteger, reducing ratio from 5/5 to 5/10 = 0.5.
      const roman = env.data.units.find(
        (u) => u.qualifiedName === "com.thealgorithms.conversions.RomanToInteger",
      );
      assert.ok(roman);
      assert.deepEqual(roman.nestedClasses, ["com/thealgorithms/conversions/RomanToInteger$1"]);
      assert.equal(roman.coverage.status, "measured");
      assert.equal(roman.coverage.linesCovered, 5);
      assert.equal(roman.coverage.linesTotal, 10);
      assert.equal(roman.coverage.ratio, 0.5);

      // Verify all 7 notStubbableReason values are produced accurately across the fixture.
      const observedReasons = new Set(
        env.data.units
          .flatMap((u) => u.methods)
          .map((m) => m.notStubbableReason)
          .filter((r): r is NonNullable<typeof r> => r !== undefined),
      );
      for (const expectedReason of NOT_STUBBABLE_REASONS) {
        assert.ok(
          observedReasons.has(expectedReason),
          `expected notStubbableReason "${expectedReason}" in observed set ${JSON.stringify([...observedReasons])}`,
        );
      }
      // Specifically verify access$000 and lambda$parse$0 both classify as "lambda or synthetic".
      assert.equal(
        roman.methods.find((m) => m.name === "lambda$parse$0")?.notStubbableReason,
        "lambda or synthetic",
      );
      assert.equal(
        roman.methods.find((m) => m.name === "access$000")?.notStubbableReason,
        "lambda or synthetic",
      );
      assert.equal(
        roman.methods.find((m) => m.name === "<clinit>")?.notStubbableReason,
        "static initializer",
      );
      assert.equal(
        roman.methods.find((m) => m.name === "noLinesMethod")?.notStubbableReason,
        "no line data",
      );
      assert.equal(
        roman.methods.find((m) => m.owner === "com/thealgorithms/conversions/RomanToInteger$1")
          ?.notStubbableReason,
        "declared in nested class",
      );

      // Stack (no methods, no LINE counter): unmeasured no_executable_code, stubEligible false, still in units.
      const stack = env.data.units.find(
        (u) => u.qualifiedName === "com.thealgorithms.datastructures.stacks.Stack",
      );
      assert.ok(stack);
      assert.deepEqual(stack.coverage, { status: "unmeasured", reason: "no_executable_code" });
      assert.equal(stack.stubEligible, false);
      assert.deepEqual(stack.methods, []);
    } finally {
      rmTree(workdir);
    }
  });
});

describe("units stage — source resolution, multi-module, default package, and exclusions", () => {
  // Includes Regression #18: test-source classes excluded
  it("resolves standard, non-standard, default package, multi-module, Windows separators, and excludes ambiguous, not-found, test-only, and orphans", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "covscout-units-res-"));
    const cloneDir = join(workdir, "repo");
    try {
      const modAXml =
        '<?xml version="1.0" encoding="UTF-8"?>' +
        '<!DOCTYPE report PUBLIC "-//JACOCO//DTD Report 1.1//EN" "does-not-exist.dtd">' +
        '<report name="mod-a">' +
        '<package name="">' +
        '<class name="DefaultPkg" sourcefilename="DefaultPkg.java">' +
        '<method name="go" desc="()V" line="3"><counter type="LINE" missed="2" covered="0"/></method>' +
        '<counter type="LINE" missed="2" covered="0"/></class>' +
        "</package>" +
        '<package name="org/demo">' +
        // 1. Standard layout
        '<class name="org/demo/Standard" sourcefilename="Standard.java"><counter type="LINE" missed="1" covered="1"/></class>' +
        // 2. Non-standard layout via bounded search (with Windows backslash in sourcefilename to test POSIX normalization)
        '<class name="org/demo/Custom" sourcefilename="Custom.java"><counter type="LINE" missed="1" covered="1"/></class>' +
        // 3. Ambiguous (two production candidates)
        '<class name="org/demo/Ambig" sourcefilename="Ambig.java"><counter type="LINE" missed="1" covered="1"/></class>' +
        // 4. Not found (exists only in mod-b, must NOT leak across modules)
        '<class name="org/demo/OtherModOnly" sourcefilename="OtherModOnly.java"><counter type="LINE" missed="1" covered="1"/></class>' +
        // 5. Exists ONLY under src/test (Regression #18)
        '<class name="org/demo/TestOnlyHelper" sourcefilename="TestOnlyHelper.java"><counter type="LINE" missed="1" covered="1"/></class>' +
        // 6. Orphan nested class (no top-level class in report)
        '<class name="org/demo/Ghost$Inner" sourcefilename="Ghost.java"><counter type="LINE" missed="1" covered="0"/></class>' +
        "</package>" +
        "</report>";

      const modBXml =
        '<?xml version="1.0" encoding="UTF-8"?>' +
        '<report name="mod-b">' +
        '<package name="org/demo">' +
        '<class name="org/demo/OtherModOnly" sourcefilename="OtherModOnly.java"><counter type="LINE" missed="0" covered="3"/></class>' +
        "</package>" +
        "</report>";

      writeFileTree(cloneDir, {
        "mod-a/target/site/jacoco/jacoco.xml": modAXml,
        "mod-b/target/site/jacoco/jacoco.xml": modBXml,
        "mod-a/src/main/java/DefaultPkg.java": "class DefaultPkg {}",
        "mod-a/src/main/java/org/demo/Standard.java": "package org.demo; class Standard {}",
        "mod-a/custom-src/org/demo/Custom.java": "package org.demo; class Custom {}",
        "mod-a/dir1/org/demo/Ambig.java": "package org.demo; class Ambig {}",
        "mod-a/dir2/org/demo/Ambig.java": "package org.demo; class Ambig {}",
        "mod-a/src/test/java/org/demo/TestOnlyHelper.java": "package org.demo; class TestOnlyHelper {}",
        "mod-a/src/integrationTest/java/org/demo/TestOnlyHelper.java": "package org.demo; class TestOnlyHelper {}",
        "mod-b/src/main/java/org/demo/OtherModOnly.java": "package org.demo; class OtherModOnly {}",
      });

      writeIntakeAndCoverage(workdir, cloneDir, [
        { path: "mod-a/target/site/jacoco/jacoco.xml", module: "mod-a" },
        { path: "mod-b/target/site/jacoco/jacoco.xml", module: "mod-b" },
      ]);

      const ctx = createStageContext("units", workdir, defaultArtifactRegistry);
      const res = await runUnitsStage(ctx);
      assert.equal(res.status, "degraded");
      assert.ok(res.reasons.some((r) => /Excluded \d+ class element\(s\): source file not found/.test(r)));
      assert.ok(res.reasons.some((r) => /Excluded 1 class element\(s\): ambiguous source file/.test(r)));
      assert.ok(res.reasons.some((r) => /Excluded 1 class element\(s\): orphan nested class/.test(r)));

      const env = readArtifact<UnitsData>(workdir, "units");
      assert.equal(env.status, "degraded");
      assertConservation(env.data);
      assert.equal(env.data.stats.classElements, 8);
      assert.equal(env.data.stats.units, 4);
      assert.equal(env.data.stats.folded, 0);
      assert.equal(env.data.stats.excluded, 4);

      // Default package -> packageName: null
      const defPkg = env.data.units.find((u) => u.qualifiedName === "DefaultPkg");
      assert.ok(defPkg);
      assert.equal(defPkg.packageName, null);
      assert.equal(defPkg.id, makeUnitId("java", "mod-a\\src\\main\\java\\DefaultPkg.java", "DefaultPkg"));
      assert.equal(defPkg.id.includes("\\"), false);

      // Standard & custom layouts resolved inside mod-a; OtherModOnly resolved inside mod-b only.
      const custom = env.data.units.find((u) => u.qualifiedName === "org.demo.Custom");
      assert.ok(custom);
      assert.equal(custom.sourceFile, "mod-a/custom-src/org/demo/Custom.java");

      const otherMod = env.data.units.find((u) => u.qualifiedName === "org.demo.OtherModOnly");
      assert.ok(otherMod);
      assert.equal(otherMod.sourceFile, "mod-b/src/main/java/org/demo/OtherModOnly.java");

      // Excluded checks: Ambig (listing candidates), mod-a's OtherModOnly (not found), TestOnlyHelper (test-only -> excluded), Ghost$Inner (orphan).
      const ambigEx = env.data.excluded.find((e) => e.className === "org/demo/Ambig");
      assert.ok(ambigEx);
      assert.match(ambigEx.reason, /ambiguous source file/);
      assert.ok(ambigEx.reason.includes("mod-a/dir1/org/demo/Ambig.java"));
      assert.ok(ambigEx.reason.includes("mod-a/dir2/org/demo/Ambig.java"));

      assert.ok(env.data.excluded.some((e) => e.className === "org/demo/TestOnlyHelper"));
      assert.ok(env.data.excluded.some((e) => e.className === "org/demo/OtherModOnly"));
      assert.ok(env.data.excluded.some((e) => e.className === "org/demo/Ghost$Inner" && /orphan nested class/.test(e.reason)));
    } finally {
      rmTree(workdir);
    }
  });
});

describe("units stage — status rules, golden file, seam, 30MB synthetic, and gated smoke", () => {
  it("handles coverage-raw mode 'unavailable', zero-class report, missing artifacts, and malformed XML cleanly", async () => {
    // 1. coverage-raw mode "unavailable" -> degraded, units: [], reason includes coverage reason + fallback note
    {
      const workdir = mkdtempSync(join(tmpdir(), "covscout-units-unavail-"));
      const cloneDir = join(workdir, "repo");
      mkdirSync(cloneDir, { recursive: true });
      try {
        writeIntakeAndCoverage(workdir, cloneDir, [], {
          coverageMode: "unavailable",
          coverageStatus: "degraded",
          coverageReasons: ["Build timed out after 15 minute(s)"],
        });

        const ctx = createStageContext("units", workdir, defaultArtifactRegistry);
        const res = await runUnitsStage(ctx);
        assert.equal(res.status, "degraded");
        assert.ok(
          res.reasons.some(
            (r) =>
              r.includes("Build timed out after 15 minute(s)") &&
              r.includes("source-scan fallback not implemented"),
          ),
          `unexpected reasons: ${JSON.stringify(res.reasons)}`,
        );

        const env = readArtifact<UnitsData>(workdir, "units");
        assert.equal(env.status, "degraded");
        assert.deepEqual(env.data.units, []);
        assertConservation(env.data);
      } finally {
        rmTree(workdir);
      }
    }

    // 2. Parsed report with zero classes -> degraded
    {
      const workdir = mkdtempSync(join(tmpdir(), "covscout-units-zero-"));
      const cloneDir = join(workdir, "repo");
      try {
        writeFileTree(cloneDir, {
          "target/site/jacoco/jacoco.xml":
            '<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE report PUBLIC "-//JACOCO//DTD Report 1.1//EN" "report.dtd"><report name="Empty"/>',
        });
        writeIntakeAndCoverage(workdir, cloneDir, [
          { path: "target/site/jacoco/jacoco.xml", module: "." },
        ]);

        const ctx = createStageContext("units", workdir, defaultArtifactRegistry);
        const res = await runUnitsStage(ctx);
        assert.equal(res.status, "degraded");
        assert.ok(res.reasons.some((r) => /zero classes/i.test(r)));

        const env = readArtifact<UnitsData>(workdir, "units");
        assert.equal(env.status, "degraded");
        assertConservation(env.data);
      } finally {
        rmTree(workdir);
      }
    }

    // 3. Missing coverage-raw artifact -> failed (never throws)
    {
      const workdir = mkdtempSync(join(tmpdir(), "covscout-units-missing-cov-"));
      const cloneDir = join(workdir, "repo");
      mkdirSync(cloneDir, { recursive: true });
      try {
        writeArtifact<IntakeData>(workdir, "intake", {
          schemaVersion: 1,
          stage: "intake",
          status: "ok",
          reasons: [],
          data: {
            repo: { input: cloneDir, source: "path", localPath: cloneDir, headCommit: "abc", commitCount: 1 },
            options: { top: 5, buildTimeoutMinutes: 15, history: false },
            language: "java",
            buildSystem: { kind: "maven", tool: "system", command: "mvn.cmd" },
          },
        });

        const ctx = createStageContext("units", workdir, defaultArtifactRegistry);
        const res = await runUnitsStage(ctx);
        assert.equal(res.status, "failed");
        assert.ok(res.reasons.some((r) => /coverage-raw/i.test(r)));

        const env = readArtifact<UnitsData>(workdir, "units");
        assert.equal(env.status, "failed");
        assert.equal(env.data, undefined);
      } finally {
        rmTree(workdir);
      }
    }

    // 4. Malformed XML -> failed naming file and line/column position, never throws unhandled
    {
      const workdir = mkdtempSync(join(tmpdir(), "covscout-units-badxml-"));
      const cloneDir = join(workdir, "repo");
      try {
        writeFileTree(cloneDir, {
          "target/site/jacoco/jacoco.xml":
            '<?xml version="1.0"?><report name="broken"><package name="a"><class name="a/B"></package></report>',
        });
        writeIntakeAndCoverage(workdir, cloneDir, [
          { path: "target/site/jacoco/jacoco.xml", module: "." },
        ]);

        const ctx = createStageContext("units", workdir, defaultArtifactRegistry);
        const res = await runUnitsStage(ctx);
        assert.equal(res.status, "failed");
        assert.ok(
          res.reasons.some(
            (r) =>
              r.includes("target/site/jacoco/jacoco.xml") &&
              /line \d+, column \d+/i.test(r),
          ),
          `expected file and position in failure reason, got ${JSON.stringify(res.reasons)}`,
        );

        const env = readArtifact<UnitsData>(workdir, "units");
        assert.equal(env.status, "failed");
      } finally {
        rmTree(workdir);
      }
    }
  });

  it("golden file: trimmed fixture matches expected units.json verbatim", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "covscout-units-golden-"));
    const cloneDir = join(workdir, "repo");
    try {
      const goldenXml = readFileSync(
        resolve("test", "fixtures", "jacoco", "golden-jacoco.xml"),
        "utf8",
      );
      const expected = JSON.parse(
        readFileSync(
          resolve("test", "fixtures", "jacoco", "golden-expected-units.json"),
          "utf8",
        ),
      ) as unknown;

      writeFileTree(cloneDir, {
        "target/site/jacoco/jacoco.xml": goldenXml,
        "src/main/java/com/thealgorithms/datastructures/graphs/ConnectedComponent.java": "class ConnectedComponent {} class Graph {}",
        "src/main/java/com/thealgorithms/datastructures/stacks/Stack.java": "interface Stack {}",
      });
      writeIntakeAndCoverage(workdir, cloneDir, [
        { path: "target/site/jacoco/jacoco.xml", module: "." },
      ]);

      const ctx = createStageContext("units", workdir, defaultArtifactRegistry);
      const res = await runUnitsStage(ctx);
      assert.equal(res.status, "ok");

      const actual = readArtifact<UnitsData>(workdir, "units");
      assert.deepEqual(actual, expected);
      assert.equal(actual.status, "ok");
      assertConservation(actual.data);
    } finally {
      rmTree(workdir);
    }
  });

  it("seam: static check that src/stages/units.ts does not import from src/adapters/java/ and fake extractor drives stage", async () => {
    const source = readFileSync(resolve("src", "stages", "units.ts"), "utf8");
    assert.equal(
      /adapters\/java/.test(source),
      false,
      "src/stages/units.ts must not import from src/adapters/java/",
    );

    const workdir = mkdtempSync(join(tmpdir(), "covscout-units-seam-"));
    const cloneDir = join(workdir, "repo");
    mkdirSync(cloneDir, { recursive: true });
    try {
      writeIntakeAndCoverage(workdir, cloneDir, [
        { path: "target/site/jacoco/jacoco.xml", module: "." },
      ]);

      const fakeExtractor: UnitExtractor = {
        language: "java",
        async extract() {
          return {
            status: "ok",
            reasons: [],
            data: {
              units: [
                {
                  id: makeUnitId("java", "src/main/java/org/fake/Fake.java", "org.fake.Fake"),
                  language: "java",
                  kind: "class",
                  qualifiedName: "org.fake.Fake",
                  sourceFile: "src/main/java/org/fake/Fake.java",
                  packageName: "org.fake",
                  coverage: { status: "measured", linesCovered: 0, linesTotal: 5, ratio: 0 },
                  nestedClasses: [],
                  methods: [
                    {
                      owner: "org/fake/Fake",
                      name: "run",
                      descriptor: "()V",
                      line: 1,
                      coverage: { status: "measured", linesCovered: 0, linesTotal: 5, ratio: 0 },
                      stubbable: true,
                    },
                  ],
                  stubEligible: true,
                  stubEligibleReason: "1 stubbable uncovered method",
                },
              ],
              excluded: [],
              stats: { classElements: 1, units: 1, folded: 0, excluded: 0 },
            },
          };
        },
      };

      const ctx = createStageContext("units", workdir, defaultArtifactRegistry);
      const res = await runUnitsStage(ctx, { selectExtractor: () => fakeExtractor });
      assert.equal(res.status, "ok");

      const env = readArtifact<UnitsData>(workdir, "units");
      assert.equal(env.status, "ok");
      assert.equal(env.data.units.length, 1);
      assert.equal(env.data.units[0]?.qualifiedName, "org.fake.Fake");
    } finally {
      rmTree(workdir);
    }
  });

  it("streams a generated synthetic JaCoCo XML report of at least 30 MB without error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "covscout-units-30mb-"));
    const xmlPath = join(dir, "huge-jacoco.xml");

    try {
      const targetBytes = 31 * 1024 * 1024;
      const lineBlock = '<line nr="10" mi="0" ci="5" mb="0" cb="0"/>'.repeat(250); // ~10.7 KB per block
      const stream = createWriteStream(xmlPath, { encoding: "utf8" });

      const writeChunk = (s: string): Promise<void> =>
        new Promise((resolveWrite, rejectWrite) => {
          if (stream.write(s)) {
            resolveWrite();
            return;
          }
          const onDrain = (): void => {
            stream.off("error", onError);
            resolveWrite();
          };
          const onError = (err: Error): void => {
            stream.off("drain", onDrain);
            rejectWrite(err);
          };
          stream.once("drain", onDrain);
          stream.once("error", onError);
        });

      await writeChunk(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><!DOCTYPE report PUBLIC "-//JACOCO//DTD Report 1.1//EN" "report.dtd"><report name="HugeSynthetic"><package name="com/big">',
      );
      await writeChunk(
        '<class name="com/big/First" sourcefilename="First.java"><method name="a" desc="()V" line="1"><counter type="LINE" missed="2" covered="0"/></method><counter type="LINE" missed="2" covered="0"/></class>',
      );
      await writeChunk('<sourcefile name="First.java">');

      let written = 0;
      while (written < targetBytes) {
        await writeChunk(lineBlock);
        written += Buffer.byteLength(lineBlock, "utf8");
      }

      await writeChunk("</sourcefile>");
      await writeChunk(
        '<class name="com/big/Last" sourcefilename="Last.java"><method name="z" desc="()V" line="1"><counter type="LINE" missed="0" covered="3"/></method><counter type="LINE" missed="0" covered="3"/></class>',
      );
      await writeChunk("</package></report>");

      await new Promise<void>((resolveEnd, rejectEnd) => {
        stream.end(() => resolveEnd());
        stream.once("error", rejectEnd);
      });

      const fileSize = statSync(xmlPath).size;
      assert.ok(fileSize >= 30 * 1024 * 1024, `expected >= 30 MB report, got ${fileSize} bytes`);

      const parsed = await parseJacocoXmlFile(xmlPath, "huge-jacoco.xml");
      assert.equal(parsed.classes.length, 2);
      assert.equal(parsed.classes[0]?.name, "com/big/First");
      assert.equal(parsed.classes[1]?.name, "com/big/Last");
    } finally {
      rmTree(dir);
    }
  });

  it("gated smoke test (COVSCOUT_REAL_REPORT): parses full real report with classElements === 1056 and conservation", async (t) => {
    const realReportPath = process.env["COVSCOUT_REAL_REPORT"];
    if (!realReportPath) {
      console.log("SKIPPED: real JaCoCo report smoke test (COVSCOUT_REAL_REPORT is not set)");
      t.skip("COVSCOUT_REAL_REPORT is not set");
      return;
    }

    const workdir = mkdtempSync(join(tmpdir(), "covscout-units-real-"));
    const cloneDir = join(workdir, "repo");
    const reportRel = "target/site/jacoco/jacoco.xml";
    const reportAbs = join(cloneDir, reportRel);

    try {
      mkdirSync(dirname(reportAbs), { recursive: true });
      copyFileSync(realReportPath, reportAbs);
      writeIntakeAndCoverage(workdir, cloneDir, [{ path: reportRel, module: "." }]);

      const ctx = createStageContext("units", workdir, defaultArtifactRegistry);
      const res = await runUnitsStage(ctx);
      assert.notEqual(res.status, "failed", `real report failed: ${JSON.stringify(res.reasons)}`);

      const env = readArtifact<UnitsData>(workdir, "units");
      assert.notEqual(env.status, "failed");
      if (env.status === "failed") assert.fail("unreachable");

      assert.equal(env.data.stats.classElements, 1056);
      assertConservation(env.data);
      console.log(
        `REAL REPORT STATS: classElements=${env.data.stats.classElements} units=${env.data.stats.units} folded=${env.data.stats.folded} excluded=${env.data.stats.excluded}`,
      );
    } finally {
      rmTree(workdir);
    }
  });
});
