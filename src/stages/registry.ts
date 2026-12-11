import {
  type ArtifactName,
  type StageName,
  type StageStatus,
} from "../artifacts/schemas.ts";
import {
  defaultArtifactRegistry,
  readArtifact,
  writeArtifact,
  type ArtifactEnvelope,
  type ArtifactRegistry,
} from "../artifacts/store.ts";
import { runChurnStage } from "./churn.ts";
import { runCoverageStage } from "./coverage.ts";
import { runIntakeStage } from "./intake.ts";
import { runUnitsStage } from "./units.ts";

export interface StageSpec {
  readonly name: StageName;
  readonly reads: readonly ArtifactName[];
  readonly writesArtifact: ArtifactName | null;
  readonly writesDescription: readonly string[];
  run: (ctx: StageContext) => Promise<StageStatus>;
}

export class StageAccessError extends Error {
  readonly stage: StageName;
  readonly artifactName: ArtifactName;

  constructor(stage: StageName, artifactName: ArtifactName, action: "read" | "write", allowed: readonly string[]) {
    const allowedText = allowed.length > 0 ? allowed.join(", ") : "none";
    super(`Stage "${stage}" is not allowed to ${action} undeclared artifact "${artifactName}" (declared: ${allowedText})`);
    this.name = "StageAccessError";
    this.stage = stage;
    this.artifactName = artifactName;
  }
}

export interface StageOptions {
  readonly top: number;
  readonly buildTimeoutMinutes: number;
  readonly history: boolean;
}

export interface StageContextInput {
  readonly repoInput?: string;
  readonly options?: StageOptions;
}

export interface StageContext {
  readonly stage: StageName;
  readonly workdir: string;
  readonly repoInput?: string;
  readonly options?: StageOptions;
  read<T = unknown>(artifactName: ArtifactName): ArtifactEnvelope<T>;
  write<T>(artifactName: ArtifactName, envelope: ArtifactEnvelope<T>): ArtifactEnvelope<T>;
}

function makeStubRunner(stage: StageName): (ctx: StageContext) => Promise<StageStatus> {
  return async () => ({
    status: "failed",
    reasons: [`Stage "${stage}" is not implemented`],
  });
}

export const STAGE_REGISTRY: Readonly<Record<StageName, StageSpec>> = {
  intake: {
    name: "intake",
    reads: [],
    writesArtifact: "intake",
    writesDescription: ["intake.json"],
    run: runIntakeStage,
  },
  coverage: {
    name: "coverage",
    reads: ["intake"],
    writesArtifact: "coverage-raw",
    writesDescription: ["coverage-raw.json"],
    run: runCoverageStage,
  },
  units: {
    name: "units",
    reads: ["intake", "coverage-raw"],
    writesArtifact: "units",
    writesDescription: ["units.json"],
    run: runUnitsStage,
  },
  churn: {
    name: "churn",
    reads: ["intake", "units"],
    writesArtifact: "churn",
    writesDescription: ["churn.json"],
    run: runChurnStage,
  },
  rank: {
    name: "rank",
    reads: ["units", "churn"],
    writesArtifact: "rank",
    writesDescription: ["rank.json"],
    run: makeStubRunner("rank"),
  },
  stubs: {
    name: "stubs",
    reads: ["intake", "units", "rank"],
    writesArtifact: "stubs",
    writesDescription: ["stubs.json", "stub files"],
    run: makeStubRunner("stubs"),
  },
  report: {
    name: "report",
    reads: ["intake", "coverage-raw", "units", "churn", "rank", "stubs"],
    writesArtifact: null,
    writesDescription: ["REPORT.md", "HISTORY.md (if --history)"],
    run: makeStubRunner("report"),
  },
};

export function getStageSpec(stage: StageName): StageSpec {
  return STAGE_REGISTRY[stage];
}

export function createStageContext(
  stage: StageName,
  workdir: string,
  registry: ArtifactRegistry = defaultArtifactRegistry,
  input?: StageContextInput,
): StageContext {
  const spec = getStageSpec(stage);

  const ctx: StageContext = {
    stage,
    workdir,
    ...(input?.repoInput !== undefined ? { repoInput: input.repoInput } : {}),
    ...(input?.options !== undefined ? { options: input.options } : {}),
    read<T = unknown>(artifactName: ArtifactName): ArtifactEnvelope<T> {
      if (!spec.reads.includes(artifactName)) {
        throw new StageAccessError(stage, artifactName, "read", spec.reads);
      }
      return readArtifact<T>(workdir, artifactName, registry);
    },
    write<T>(artifactName: ArtifactName, envelope: ArtifactEnvelope<T>): ArtifactEnvelope<T> {
      if (spec.writesArtifact !== artifactName) {
        const allowed = spec.writesArtifact ? [spec.writesArtifact] : [];
        throw new StageAccessError(stage, artifactName, "write", allowed);
      }
      return writeArtifact<T>(workdir, artifactName, envelope, registry);
    },
  };
  return ctx;
}
