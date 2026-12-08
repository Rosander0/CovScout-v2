import { z } from "zod";
import {
  RepoRelativePathSchema,
  normalizeRepoRelativePath,
  type UnitsData,
} from "../artifacts/schemas.ts";
import type { IntakeData } from "../stages/intake.ts";

const ModulePathSchema = z.string().superRefine((val, ctx) => {
  if (val === ".") return;
  if (val.includes("\\")) {
    ctx.addIssue({
      code: "custom",
      message: `Module path must use POSIX separators: "${val}"`,
    });
    return;
  }
  try {
    const normalized = normalizeRepoRelativePath(val);
    if (normalized !== val) {
      ctx.addIssue({
        code: "custom",
        message: `Module path is not normalized: "${val}"`,
      });
    }
  } catch (err: unknown) {
    ctx.addIssue({
      code: "custom",
      message: err instanceof Error ? err.message : "Invalid module path",
    });
  }
});

export const CoverageReportEntrySchema = z.object({
  format: z.literal("jacoco-xml"),
  path: RepoRelativePathSchema,
  module: ModulePathSchema,
});

export type CoverageReportEntry = z.infer<typeof CoverageReportEntrySchema>;

export const CoverageRawDataSchema = z
  .object({
    mode: z.enum(["jacoco", "unavailable"]),
    tool: z.object({
      name: z.literal("jacoco"),
      version: z.string().min(1),
    }),
    jdk: z.object({
      versionString: z.string().min(1).nullable(),
    }),
    build: z.object({
      kind: z.enum(["maven", "gradle"]),
      argv: z.array(z.string().min(1)).min(1),
      exitCode: z.number().int().nullable(),
      timedOut: z.boolean(),
      durationMs: z.number().min(0),
      truncated: z.boolean(),
      logPath: z.string().min(1),
      logTail: z.array(z.string()),
    }),
    reports: z.array(CoverageReportEntrySchema),
    execFiles: z.array(RepoRelativePathSchema),
  })
  .superRefine((val, ctx) => {
    if (val.mode === "jacoco" && val.reports.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["reports"],
        message: 'mode "jacoco" requires a non-empty reports array',
      });
    }
    if (val.mode === "unavailable" && val.reports.length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["reports"],
        message: 'mode "unavailable" requires an empty reports array',
      });
    }
  });

export type CoverageRawData = z.infer<typeof CoverageRawDataSchema>;

export interface CoverageAdapterInput {
  readonly workdir: string;
  readonly intake: IntakeData;
  readonly logPath: string;
}

export interface CoverageAdapterOutput {
  readonly status: "ok" | "degraded";
  readonly reasons: string[];
  readonly data: CoverageRawData;
}

export interface CoverageAdapter {
  readonly language: string;
  run(input: CoverageAdapterInput): Promise<CoverageAdapterOutput>;
}

export interface UnitExtractorInput {
  readonly workdir: string;
  readonly intake: IntakeData;
  readonly coverageRaw: CoverageRawData;
}

export interface UnitExtractorOutput {
  readonly status: "ok" | "degraded" | "failed";
  readonly reasons: string[];
  readonly data?: UnitsData;
}

export interface UnitExtractor {
  readonly language: string;
  extract(input: UnitExtractorInput): Promise<UnitExtractorOutput>;
}
