import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  StageNameSchema,
  StageStatusValueSchema,
  type ArtifactName,
  type StageName,
} from "./schemas.ts";

export type ArtifactEnvelope<T = unknown> =
  | {
      schemaVersion: 1;
      stage: StageName;
      status: "ok" | "degraded";
      reasons: string[];
      data: T;
    }
  | {
      schemaVersion: 1;
      stage: StageName;
      status: "failed";
      reasons: string[];
      data?: T;
    };

export interface ValidationIssue {
  path: string;
  message: string;
}

export class ArtifactValidationError extends Error {
  readonly artifactName: ArtifactName;
  readonly issues: readonly ValidationIssue[];

  constructor(artifactName: ArtifactName, issues: readonly ValidationIssue[]) {
    const details = issues.map((i) => `${i.path}: ${i.message}`).join("; ");
    super(`Artifact "${artifactName}.json" failed validation: ${details}`);
    this.name = "ArtifactValidationError";
    this.artifactName = artifactName;
    this.issues = issues;
  }
}

export function createEnvelopeSchema<T extends z.ZodType>(dataSchema: T) {
  return z
    .object({
      schemaVersion: z.literal(1),
      stage: StageNameSchema,
      status: StageStatusValueSchema,
      reasons: z.array(z.string().min(1)),
      data: dataSchema.optional(),
    })
    .superRefine((val, ctx) => {
      if ((val.status === "degraded" || val.status === "failed") && val.reasons.length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["reasons"],
          message: `reasons must be non-empty when status is "${val.status}"`,
        });
      }
      if (val.status !== "failed" && val.data === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["data"],
          message: `data is required when status is "${val.status}"`,
        });
      }
    });
}

function formatZodIssues(error: z.ZodError): ValidationIssue[] {
  return error.issues.map((issue) => ({
    path: issue.path.length > 0 ? issue.path.map(String).join(".") : "<root>",
    message: issue.message,
  }));
}

export class ArtifactRegistry {
  private readonly schemas = new Map<ArtifactName, z.ZodType>();

  register<T extends z.ZodType>(artifactName: ArtifactName, dataSchema: T): void {
    this.schemas.set(artifactName, dataSchema);
  }

  getDataSchema(artifactName: ArtifactName): z.ZodType {
    const schema = this.schemas.get(artifactName);
    if (!schema) {
      throw new Error(`No schema registered for artifact "${artifactName}"`);
    }
    return schema;
  }

  has(artifactName: ArtifactName): boolean {
    return this.schemas.has(artifactName);
  }
}

export const defaultArtifactRegistry = new ArtifactRegistry();

export function artifactsDir(workdir: string): string {
  return join(workdir, "artifacts");
}

export function artifactFilePath(workdir: string, artifactName: ArtifactName): string {
  return join(artifactsDir(workdir), `${artifactName}.json`);
}

export function writeArtifact<T>(
  workdir: string,
  artifactName: ArtifactName,
  envelope: ArtifactEnvelope<T>,
  registry: ArtifactRegistry = defaultArtifactRegistry,
): ArtifactEnvelope<T> {
  const dataSchema = registry.getDataSchema(artifactName);
  const fullSchema = createEnvelopeSchema(dataSchema);

  // Validate BEFORE touching disk so invalid data never leaves a partial file.
  const result = fullSchema.safeParse(envelope);
  if (!result.success) {
    throw new ArtifactValidationError(artifactName, formatZodIssues(result.error));
  }

  const dir = artifactsDir(workdir);
  mkdirSync(dir, { recursive: true });

  const targetPath = artifactFilePath(workdir, artifactName);
  const tmpPath = join(
    dir,
    `.${artifactName}.json.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );

  const payload = `${JSON.stringify(result.data, null, 2)}\n`;
  try {
    writeFileSync(tmpPath, payload, "utf8");
    renameSync(tmpPath, targetPath);
  } catch (err: unknown) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort cleanup of temp file.
    }
    throw err;
  }

  return result.data as ArtifactEnvelope<T>;
}

export function readArtifact<T = unknown>(
  workdir: string,
  artifactName: ArtifactName,
  registry: ArtifactRegistry = defaultArtifactRegistry,
): ArtifactEnvelope<T> {
  const dataSchema = registry.getDataSchema(artifactName);
  const fullSchema = createEnvelopeSchema(dataSchema);
  const filePath = artifactFilePath(workdir, artifactName);

  const rawText = readFileSync(filePath, "utf8");

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Invalid JSON";
    throw new ArtifactValidationError(artifactName, [{ path: "<root>", message: `Invalid JSON: ${msg}` }]);
  }

  const result = fullSchema.safeParse(parsedJson);
  if (!result.success) {
    throw new ArtifactValidationError(artifactName, formatZodIssues(result.error));
  }

  return result.data as ArtifactEnvelope<T>;
}
