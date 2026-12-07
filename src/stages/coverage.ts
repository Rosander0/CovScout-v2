import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { selectCoverageAdapter } from "../adapters/select.ts";
import {
  CoverageRawDataSchema,
  type CoverageAdapter,
  type CoverageRawData,
} from "../adapters/types.ts";
import type { StageStatus } from "../artifacts/schemas.ts";
import { defaultArtifactRegistry } from "../artifacts/store.ts";
import type { IntakeData } from "./intake.ts";
import type { StageContext } from "./registry.ts";

export { CoverageRawDataSchema, type CoverageRawData };

defaultArtifactRegistry.register("coverage-raw", CoverageRawDataSchema);

export interface CoverageStageDeps {
  selectAdapter?: (language: string) => CoverageAdapter;
}

export async function runCoverageStage(
  ctx: StageContext,
  deps: CoverageStageDeps = {},
): Promise<StageStatus> {
  const fail = (reason: string): StageStatus => {
    const reasons = [reason];
    ctx.write<CoverageRawData>("coverage-raw", {
      schemaVersion: 1,
      stage: "coverage",
      status: "failed",
      reasons,
    });
    return { status: "failed", reasons };
  };

  let intakeEnv;
  try {
    intakeEnv = ctx.read<IntakeData>("intake");
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    return fail(`Cannot run coverage: failed to read intake artifact (${detail})`);
  }

  if (intakeEnv.status === "failed") {
    const detail = intakeEnv.reasons.join("; ");
    return fail(`Cannot run coverage: intake stage failed (${detail})`);
  }

  const intake = intakeEnv.data;
  const cloneDir = intake.repo.localPath;
  if (!existsSync(cloneDir) || !statSync(cloneDir).isDirectory()) {
    return fail(`Cannot run coverage: clone directory is missing at "${cloneDir}"`);
  }

  const selectAdapter = deps.selectAdapter ?? selectCoverageAdapter;
  let adapter: CoverageAdapter;
  try {
    adapter = selectAdapter(intake.language);
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    return fail(`Cannot run coverage: ${detail}`);
  }

  const logPath = resolve(ctx.workdir, "logs", "coverage-build.log");
  const out = await adapter.run({
    workdir: ctx.workdir,
    intake,
    logPath,
  });

  ctx.write<CoverageRawData>("coverage-raw", {
    schemaVersion: 1,
    stage: "coverage",
    status: out.status,
    reasons: out.reasons,
    data: out.data,
  });

  return { status: out.status, reasons: out.reasons };
}
