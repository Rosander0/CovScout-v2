import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CommitCountSchema,
  CoverageSchema,
  PackageNameSchema,
  StageStatusSchema,
  TestableUnitSchema,
  UnitsDataSchema,
  makeUnitId,
  parseUnitId,
} from "../../src/artifacts/schemas.ts";

describe("CoverageSchema", () => {
  it("accepts valid measured, unmeasured, and unknown variants", () => {
    assert.equal(
      CoverageSchema.safeParse({ status: "measured", linesCovered: 0, linesTotal: 10, ratio: 0 }).success,
      true,
    );
    assert.equal(
      CoverageSchema.safeParse({ status: "measured", linesCovered: 10, linesTotal: 10, ratio: 1 }).success,
      true,
    );
    assert.equal(
      CoverageSchema.safeParse({ status: "unmeasured", reason: "not in JaCoCo report" }).success,
      true,
    );
    assert.equal(
      CoverageSchema.safeParse({ status: "unknown", reason: "build timed out" }).success,
      true,
    );
  });

  it("rejects out-of-range ratio, linesCovered > linesTotal, empty reason, and null", () => {
    assert.equal(
      CoverageSchema.safeParse({ status: "measured", linesCovered: 1, linesTotal: 2, ratio: -0.01 }).success,
      false,
    );
    assert.equal(
      CoverageSchema.safeParse({ status: "measured", linesCovered: 1, linesTotal: 2, ratio: 1.01 }).success,
      false,
    );
    assert.equal(
      CoverageSchema.safeParse({ status: "measured", linesCovered: 5, linesTotal: 4, ratio: 1 }).success,
      false,
    );
    assert.equal(
      CoverageSchema.safeParse({ status: "unmeasured", reason: "" }).success,
      false,
    );
    assert.equal(
      CoverageSchema.safeParse({ status: "unknown", reason: "" }).success,
      false,
    );
    assert.equal(CoverageSchema.safeParse(null).success, false);
  });
});

describe("StageStatusSchema", () => {
  it("accepts ok with empty reasons and degraded/failed with non-empty reasons", () => {
    assert.equal(StageStatusSchema.safeParse({ status: "ok", reasons: [] }).success, true);
    assert.equal(
      StageStatusSchema.safeParse({ status: "degraded", reasons: ["heuristic fallback"] }).success,
      true,
    );
    assert.equal(
      StageStatusSchema.safeParse({ status: "failed", reasons: ["git clone failed"] }).success,
      true,
    );
  });

  it("rejects degraded or failed with empty reasons", () => {
    const degraded = StageStatusSchema.safeParse({ status: "degraded", reasons: [] });
    assert.equal(degraded.success, false);

    const failed = StageStatusSchema.safeParse({ status: "failed", reasons: [] });
    assert.equal(failed.success, false);

    assert.equal(
      StageStatusSchema.safeParse({ status: "degraded", reasons: [""] }).success,
      false,
    );
  });
});

describe("CommitCountSchema", () => {
  it("accepts 0 and positive integers, rejects -1, null, and floats", () => {
    assert.equal(CommitCountSchema.safeParse(0).success, true);
    assert.equal(CommitCountSchema.safeParse(42).success, true);
    assert.equal(CommitCountSchema.safeParse(-1).success, false);
    assert.equal(CommitCountSchema.safeParse(null).success, false);
    assert.equal(CommitCountSchema.safeParse(1.5).success, false);
  });
});

describe("PackageNameSchema", () => {
  it("accepts non-empty string and null, rejects empty string", () => {
    assert.equal(PackageNameSchema.safeParse("org.example.app").success, true);
    assert.equal(PackageNameSchema.safeParse(null).success, true);
    assert.equal(PackageNameSchema.safeParse("").success, false);
  });
});

describe("unit.id helpers", () => {
  it("round-trips through makeUnitId and parseUnitId", () => {
    const id = makeUnitId("java", "src/main/java/org/x/Foo.java", "org.x.Foo");
    assert.equal(id, "java:src/main/java/org/x/Foo.java#org.x.Foo");

    const parsed = parseUnitId(id);
    assert.deepEqual(parsed, {
      language: "java",
      repoRelativePath: "src/main/java/org/x/Foo.java",
      qualifiedName: "org.x.Foo",
    });
  });

  it("gives nested class Foo$Inner an id distinct from Foo in the same file", () => {
    const outerId = makeUnitId("java", "src/main/java/org/x/Foo.java", "org.x.Foo");
    const innerId = makeUnitId("java", "src/main/java/org/x/Foo.java", "org.x.Foo$Inner");

    assert.notEqual(outerId, innerId);
    assert.equal(innerId, "java:src/main/java/org/x/Foo.java#org.x.Foo$Inner");
    assert.equal(parseUnitId(innerId).qualifiedName, "org.x.Foo$Inner");
  });

  it("normalizes Windows backslashes to POSIX separators", () => {
    const id = makeUnitId("java", "src\\main\\java\\org\\x\\Foo.java", "org.x.Foo");
    assert.equal(id, "java:src/main/java/org/x/Foo.java#org.x.Foo");
    assert.equal(parseUnitId(id).repoRelativePath, "src/main/java/org/x/Foo.java");
  });

  it("rejects absolute paths and .. traversal", () => {
    assert.throws(() => makeUnitId("java", "/src/main/java/Foo.java", "Foo"));
    assert.throws(() => makeUnitId("java", "C:\\repo\\src\\Foo.java", "Foo"));
    assert.throws(() => makeUnitId("java", "C:/repo/src/Foo.java", "Foo"));
    assert.throws(() => makeUnitId("java", "\\\\server\\share\\Foo.java", "Foo"));
    assert.throws(() => makeUnitId("java", "../Foo.java", "Foo"));
    assert.throws(() => makeUnitId("java", "src/../Foo.java", "Foo"));
    assert.throws(() => parseUnitId("java:/abs/Foo.java#Foo"));
    assert.throws(() => parseUnitId("java:src/../Foo.java#Foo"));
    assert.throws(() => parseUnitId("java:src\\Foo.java#Foo"));
  });
});

describe("TestableUnitSchema", () => {
  const baseUnit = {
    id: makeUnitId("java", "src/main/java/org/x/Foo.java", "org.x.Foo"),
    language: "java" as const,
    kind: "class" as const,
    qualifiedName: "org.x.Foo",
    sourceFile: "src/main/java/org/x/Foo.java",
    packageName: "org.x",
    coverage: { status: "measured" as const, linesCovered: 2, linesTotal: 10, ratio: 0.2 },
    nestedClasses: ["org/x/Foo$Bar"],
    methods: [
      {
        owner: "org/x/Foo",
        name: "doWork",
        descriptor: "()V",
        line: 10,
        coverage: { status: "measured" as const, linesCovered: 0, linesTotal: 8, ratio: 0 },
        stubbable: true,
      },
      {
        owner: "org/x/Foo",
        name: "helper",
        descriptor: "(I)I",
        line: 25,
        coverage: { status: "measured" as const, linesCovered: 2, linesTotal: 2, ratio: 1 },
        stubbable: false,
        notStubbableReason: "fully covered" as const,
      },
    ],
    stubEligible: true,
    stubEligibleReason: "1 stubbable uncovered method",
  };

  it("accepts a valid TestableUnit including null packageName (default package)", () => {
    assert.equal(TestableUnitSchema.safeParse(baseUnit).success, true);
    assert.equal(
      TestableUnitSchema.safeParse({ ...baseUnit, packageName: null }).success,
      true,
    );
  });

  it("rejects empty packageName, invalid nested coverage, and invalid notStubbableReason", () => {
    assert.equal(
      TestableUnitSchema.safeParse({ ...baseUnit, packageName: "" }).success,
      false,
    );
    assert.equal(
      TestableUnitSchema.safeParse({
        ...baseUnit,
        coverage: { status: "measured", linesCovered: 1, linesTotal: 2, ratio: 2.0 },
      }).success,
      false,
    );
    assert.equal(
      TestableUnitSchema.safeParse({
        ...baseUnit,
        methods: [{ ...baseUnit.methods[1]!, notStubbableReason: "made up reason" }],
      }).success,
      false,
    );
  });

  it("enforces UnitsDataSchema conservation invariant", () => {
    assert.equal(
      UnitsDataSchema.safeParse({
        units: [baseUnit],
        excluded: [{ className: "org/x/Missing", reason: "source file not found" }],
        stats: { classElements: 3, units: 1, folded: 1, excluded: 1 },
      }).success,
      true,
    );

    // Violates units + folded + excluded == classElements
    assert.equal(
      UnitsDataSchema.safeParse({
        units: [baseUnit],
        excluded: [],
        stats: { classElements: 99, units: 1, folded: 1, excluded: 0 },
      }).success,
      false,
    );
  });
});
