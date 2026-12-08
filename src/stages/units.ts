import { existsSync, statSync } from "node:fs";
import { selectUnitExtractor } from "../adapters/select.ts";
import type { CoverageRawData, UnitExtractor } from "../adapters/types.ts";
import { UnitsDataSchema, type StageStatus, type UnitsData } from "../artifacts/schemas.ts";
import { defaultArtifactRegistry } from "../artifacts/store.ts";
import type { IntakeData } from "./intake.ts";
import type { StageContext } from "./registry.ts";

export { UnitsDataSchema, type UnitsData };

defaultArtifactRegistry.register("units", UnitsDataSchema);

export interface UnitsStageDeps {
  selectExtractor?: (language: string) => UnitExtractor;
}

export async function runUnitsStage(
  ctx: StageContext,
  deps: UnitsStageDeps = {},
): Promise<StageStatus> {
  const fail = (reasons: string[]): StageStatus => {
    const normalized = reasons.length > 0 ? reasons : ["Units stage failed"];
    ctx.write<UnitsData>("units", {
      schemaVersion: 1,
      stage: "units",
      status: "failed",
      reasons: normalized,
    });
    return { status: "failed", reasons: normalized };
  };

  let intakeEnv;
  try {
    intakeEnv = ctx.read<IntakeData>("intake");
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    return fail([`Cannot run units: failed to read intake artifact (${detail})`]);
  }

  if (intakeEnv.status === "failed") {
    return fail([`Cannot run units: intake stage failed (${intakeEnv.reasons.join("; ")})`]);
  }

  let coverageEnv;
  try {
    coverageEnv = ctx.read<CoverageRawData>("coverage-raw");
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    return fail([`Cannot run units: failed to read coverage-raw artifact (${detail})`]);
  }

  if (coverageEnv.status === "failed") {
    return fail([`Cannot run units: coverage stage failed (${coverageEnv.reasons.join("; ")})`]);
  }

  const intake = intakeEnv.data;
  const coverageRaw = coverageEnv.data;

  if (coverageRaw.mode === "unavailable") {
    const covDetail =
      coverageEnv.reasons.length > 0
        ? coverageEnv.reasons.join("; ")
        : "coverage tool produced no usable data";
    const reasons = [`Coverage unavailable (${covDetail}); source-scan fallback not implemented`];
    const emptyData: UnitsData = {
      units: [],
      excluded: [],
      stats: {
        classElements: 0,
        units: 0,
        folded: 0,
        excluded: 0,
      },
    };
    ctx.write<UnitsData>("units", {
      schemaVersion: 1,
      stage: "units",
      status: "degraded",
      reasons,
      data: emptyData,
    });
    return { status: "degraded", reasons };
  }

  const cloneDir = intake.repo.localPath;
  if (!existsSync(cloneDir) || !statSync(cloneDir).isDirectory()) {
    return fail([`Cannot run units: clone directory is missing at "${cloneDir}"`]);
  }

  const selectExtractor = deps.selectExtractor ?? selectUnitExtractor;
  let extractor: UnitExtractor;
  try {
    extractor = selectExtractor(intake.language);
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    return fail([`Cannot run units: ${detail}`]);
  }

  try {
    const out = await extractor.extract({
      workdir: ctx.workdir,
      intake,
      coverageRaw,
    });

    if (out.status === "failed" || out.data === undefined) {
      return fail(out.reasons);
    }

    ctx.write<UnitsData>("units", {
      schemaVersion: 1,
      stage: "units",
      status: out.status,
      reasons: out.reasons,
      data: out.data,
    });
    return { status: out.status, reasons: out.reasons };
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    return fail([`Unexpected error during unit extraction: ${detail}`]);
  }
}
