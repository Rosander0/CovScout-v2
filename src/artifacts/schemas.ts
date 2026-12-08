import { z } from "zod";

export const STAGE_NAMES = [
  "intake",
  "coverage",
  "units",
  "churn",
  "rank",
  "stubs",
  "report",
] as const;

export type StageName = (typeof STAGE_NAMES)[number];
export const StageNameSchema = z.enum(STAGE_NAMES);

export const ARTIFACT_NAMES = [
  "intake",
  "coverage-raw",
  "units",
  "churn",
  "rank",
  "stubs",
] as const;

export type ArtifactName = (typeof ARTIFACT_NAMES)[number];
export const ArtifactNameSchema = z.enum(ARTIFACT_NAMES);

export const StageStatusValueSchema = z.enum(["ok", "degraded", "failed"]);
export type StageStatusValue = z.infer<typeof StageStatusValueSchema>;

export const StageStatusSchema = z
  .object({
    status: StageStatusValueSchema,
    reasons: z.array(z.string().min(1)),
  })
  .superRefine((val, ctx) => {
    if ((val.status === "degraded" || val.status === "failed") && val.reasons.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["reasons"],
        message: `reasons must be non-empty when status is "${val.status}"`,
      });
    }
  });

export type StageStatus = z.infer<typeof StageStatusSchema>;

const MeasuredCoverageSchema = z
  .object({
    status: z.literal("measured"),
    linesCovered: z.number().int().min(0),
    linesTotal: z.number().int().min(0),
    ratio: z.number().min(0).max(1),
  })
  .superRefine((val, ctx) => {
    if (val.linesCovered > val.linesTotal) {
      ctx.addIssue({
        code: "custom",
        path: ["linesCovered"],
        message: "linesCovered cannot exceed linesTotal",
      });
    }
  });

const UnmeasuredCoverageSchema = z.object({
  status: z.literal("unmeasured"),
  reason: z.string().min(1),
});

const UnknownCoverageSchema = z.object({
  status: z.literal("unknown"),
  reason: z.string().min(1),
});

export const CoverageSchema = z.discriminatedUnion("status", [
  MeasuredCoverageSchema,
  UnmeasuredCoverageSchema,
  UnknownCoverageSchema,
]);

export type Coverage = z.infer<typeof CoverageSchema>;

export const CommitCountSchema = z.number().int().min(0);
export type CommitCount = z.infer<typeof CommitCountSchema>;

export const PackageNameSchema = z.string().min(1).nullable();
export type PackageName = z.infer<typeof PackageNameSchema>;

const WINDOWS_ABS_RE = /^[a-zA-Z]:[\\/]/;

export function normalizeRepoRelativePath(rawPath: string): string {
  if (rawPath.length === 0) {
    throw new Error("Repo-relative path must not be empty");
  }
  if (rawPath.startsWith("/") || rawPath.startsWith("\\") || WINDOWS_ABS_RE.test(rawPath)) {
    throw new Error(`Repo-relative path must not be absolute: "${rawPath}"`);
  }

  const posix = rawPath.replace(/\\/g, "/");
  const segments = posix.split("/");

  for (const seg of segments) {
    if (seg === "..") {
      throw new Error(`Repo-relative path must not contain "..": "${rawPath}"`);
    }
  }

  const cleaned = segments.filter((seg) => seg.length > 0 && seg !== ".").join("/");
  if (cleaned.length === 0) {
    throw new Error(`Repo-relative path resolves to empty: "${rawPath}"`);
  }
  return cleaned;
}

export interface ParsedUnitId {
  language: string;
  repoRelativePath: string;
  qualifiedName: string;
}

export function makeUnitId(
  language: string,
  repoRelativePath: string,
  qualifiedName: string,
): string {
  if (language.length === 0 || language.includes(":") || language.includes("#")) {
    throw new Error(`Invalid language for unit.id: "${language}"`);
  }
  if (qualifiedName.length === 0 || qualifiedName.includes("#")) {
    throw new Error(`Invalid qualifiedName for unit.id: "${qualifiedName}"`);
  }
  const normalizedPath = normalizeRepoRelativePath(repoRelativePath);
  if (normalizedPath.includes("#")) {
    throw new Error(`Repo-relative path must not contain "#": "${repoRelativePath}"`);
  }
  return `${language}:${normalizedPath}#${qualifiedName}`;
}

export function parseUnitId(id: string): ParsedUnitId {
  const colonIdx = id.indexOf(":");
  const hashIdx = id.indexOf("#");

  if (colonIdx <= 0 || hashIdx <= colonIdx + 1 || hashIdx === id.length - 1) {
    throw new Error(`Invalid unit.id format: "${id}"`);
  }

  const language = id.slice(0, colonIdx);
  const rawPath = id.slice(colonIdx + 1, hashIdx);
  const qualifiedName = id.slice(hashIdx + 1);

  if (rawPath.includes("\\")) {
    throw new Error(`unit.id path must use POSIX separators: "${id}"`);
  }
  if (qualifiedName.includes("#")) {
    throw new Error(`Invalid qualifiedName in unit.id: "${id}"`);
  }

  const repoRelativePath = normalizeRepoRelativePath(rawPath);
  if (repoRelativePath !== rawPath) {
    throw new Error(`unit.id path is not normalized: "${id}"`);
  }

  return { language, repoRelativePath, qualifiedName };
}

export const UnitIdSchema = z.string().superRefine((val, ctx) => {
  try {
    parseUnitId(val);
  } catch (err: unknown) {
    ctx.addIssue({
      code: "custom",
      message: err instanceof Error ? err.message : "Invalid unit.id",
    });
  }
});

export const RepoRelativePathSchema = z.string().superRefine((val, ctx) => {
  try {
    if (val.includes("\\")) {
      ctx.addIssue({
        code: "custom",
        message: `Path must use POSIX separators: "${val}"`,
      });
      return;
    }
    const normalized = normalizeRepoRelativePath(val);
    if (normalized !== val) {
      ctx.addIssue({
        code: "custom",
        message: `Path is not normalized: "${val}"`,
      });
    }
  } catch (err: unknown) {
    ctx.addIssue({
      code: "custom",
      message: err instanceof Error ? err.message : "Invalid repo-relative path",
    });
  }
});

export const NOT_STUBBABLE_REASONS = [
  "constructor",
  "static initializer",
  "lambda or synthetic",
  "declared in nested class",
  "partially covered",
  "fully covered",
  "no line data",
] as const;

export const NotStubbableReasonSchema = z.enum(NOT_STUBBABLE_REASONS);
export type NotStubbableReason = z.infer<typeof NotStubbableReasonSchema>;

export const UnitMethodSchema = z
  .object({
    owner: z.string().min(1),
    name: z.string().min(1),
    descriptor: z.string().min(1),
    line: z.number().int().min(0).optional(),
    coverage: CoverageSchema,
    stubbable: z.boolean(),
    notStubbableReason: NotStubbableReasonSchema.optional(),
  })
  .superRefine((val, ctx) => {
    if (!val.stubbable && val.notStubbableReason === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["notStubbableReason"],
        message: "notStubbableReason is required when stubbable is false",
      });
    }
    if (val.stubbable && val.notStubbableReason !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["notStubbableReason"],
        message: "notStubbableReason must be omitted when stubbable is true",
      });
    }
  });

export type UnitMethod = z.infer<typeof UnitMethodSchema>;

export const TestableUnitSchema = z.object({
  id: UnitIdSchema,
  language: z.literal("java"),
  kind: z.enum(["class", "function", "module"]),
  qualifiedName: z.string().min(1),
  sourceFile: RepoRelativePathSchema,
  packageName: PackageNameSchema,
  coverage: CoverageSchema,
  nestedClasses: z.array(z.string().min(1)),
  methods: z.array(UnitMethodSchema),
  stubEligible: z.boolean(),
  stubEligibleReason: z.string().min(1),
});

export type TestableUnit = z.infer<typeof TestableUnitSchema>;

export const ExcludedClassSchema = z.object({
  className: z.string().min(1),
  reason: z.string().min(1),
});

export type ExcludedClass = z.infer<typeof ExcludedClassSchema>;

export const UnitsStatsSchema = z.object({
  classElements: z.number().int().min(0),
  units: z.number().int().min(0),
  folded: z.number().int().min(0),
  excluded: z.number().int().min(0),
});

export type UnitsStats = z.infer<typeof UnitsStatsSchema>;

export const UnitsDataSchema = z
  .object({
    units: z.array(TestableUnitSchema),
    excluded: z.array(ExcludedClassSchema),
    stats: UnitsStatsSchema,
  })
  .superRefine((val, ctx) => {
    if (val.stats.units !== val.units.length) {
      ctx.addIssue({
        code: "custom",
        path: ["stats", "units"],
        message: `stats.units (${val.stats.units}) must equal units.length (${val.units.length})`,
      });
    }
    if (val.stats.excluded !== val.excluded.length) {
      ctx.addIssue({
        code: "custom",
        path: ["stats", "excluded"],
        message: `stats.excluded (${val.stats.excluded}) must equal excluded.length (${val.excluded.length})`,
      });
    }
    const foldedTotal = val.units.reduce((sum, u) => sum + u.nestedClasses.length, 0);
    if (val.stats.folded !== foldedTotal) {
      ctx.addIssue({
        code: "custom",
        path: ["stats", "folded"],
        message: `stats.folded (${val.stats.folded}) must equal total nestedClasses (${foldedTotal})`,
      });
    }
    if (val.stats.units + val.stats.folded + val.stats.excluded !== val.stats.classElements) {
      ctx.addIssue({
        code: "custom",
        path: ["stats", "classElements"],
        message: `Conservation violated: units (${val.stats.units}) + folded (${val.stats.folded}) + excluded (${val.stats.excluded}) !== classElements (${val.stats.classElements})`,
      });
    }
  });

export type UnitsData = z.infer<typeof UnitsDataSchema>;
