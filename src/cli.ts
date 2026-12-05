import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  STAGE_NAMES,
  StageNameSchema,
  type StageName,
} from "./artifacts/schemas.ts";
import {
  defaultArtifactRegistry,
  readArtifact,
  type ArtifactRegistry,
} from "./artifacts/store.ts";
import {
  createStageContext,
  getStageSpec,
  type StageSpec,
} from "./stages/registry.ts";

export const EXIT_CODES = {
  OK: 0,
  DEGRADED: 1,
  FAILED: 2,
  USAGE: 64,
} as const;

export type ExitCode = (typeof EXIT_CODES)[keyof typeof EXIT_CODES];

export interface ParsedCliArgs {
  repo?: string;
  top: number;
  buildTimeoutMinutes: number;
  history: boolean;
  stage?: StageName;
  workdir?: string;
  dump: boolean;
}

export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

function parsePositiveInt(flag: string, raw: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new CliUsageError(`Invalid value for ${flag}: "${raw}" (expected a positive integer)`);
  }
  const n = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new CliUsageError(`Invalid value for ${flag}: "${raw}" (expected an integer >= 1)`);
  }
  return n;
}

function parsePositiveNumber(flag: string, raw: string): number {
  if (raw.trim().length === 0) {
    throw new CliUsageError(`Invalid value for ${flag}: "${raw}" (expected a positive number)`);
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw new CliUsageError(`Invalid value for ${flag}: "${raw}" (expected a positive number)`);
  }
  return n;
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  let repo: string | undefined;
  let top = 5;
  let buildTimeoutMinutes = 15;
  let history = false;
  let stage: StageName | undefined;
  let workdir: string | undefined;
  let dump = false;

  const takeValue = (flag: string, inlineVal: string | undefined, idx: number): { value: string; nextIdx: number } => {
    if (inlineVal !== undefined) {
      if (inlineVal.length === 0) {
        throw new CliUsageError(`Missing value for ${flag}`);
      }
      return { value: inlineVal, nextIdx: idx };
    }
    const next = argv[idx + 1];
    if (next === undefined || next.length === 0 || next.startsWith("-")) {
      throw new CliUsageError(`Missing value for ${flag}`);
    }
    return { value: next, nextIdx: idx + 1 };
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === undefined) continue;

    if (token.startsWith("-")) {
      const eqIdx = token.indexOf("=");
      const flag = eqIdx === -1 ? token : token.slice(0, eqIdx);
      const inlineVal = eqIdx === -1 ? undefined : token.slice(eqIdx + 1);

      switch (flag) {
        case "--top": {
          const { value, nextIdx } = takeValue(flag, inlineVal, i);
          top = parsePositiveInt(flag, value);
          i = nextIdx;
          break;
        }
        case "--build-timeout": {
          const { value, nextIdx } = takeValue(flag, inlineVal, i);
          buildTimeoutMinutes = parsePositiveNumber(flag, value);
          i = nextIdx;
          break;
        }
        case "--history": {
          if (inlineVal !== undefined) {
            throw new CliUsageError(`Flag ${flag} does not accept a value`);
          }
          history = true;
          break;
        }
        case "--dump": {
          if (inlineVal !== undefined) {
            throw new CliUsageError(`Flag ${flag} does not accept a value`);
          }
          dump = true;
          break;
        }
        case "--stage": {
          const { value, nextIdx } = takeValue(flag, inlineVal, i);
          const parsedStage = StageNameSchema.safeParse(value);
          if (!parsedStage.success) {
            throw new CliUsageError(
              `Unknown stage "${value}". Valid stages: ${STAGE_NAMES.join(", ")}`,
            );
          }
          stage = parsedStage.data;
          i = nextIdx;
          break;
        }
        case "--workdir": {
          const { value, nextIdx } = takeValue(flag, inlineVal, i);
          workdir = value;
          i = nextIdx;
          break;
        }
        default:
          throw new CliUsageError(`Unknown flag: ${flag}`);
      }
    } else {
      if (repo !== undefined) {
        throw new CliUsageError(`Unexpected extra positional argument: "${token}"`);
      }
      if (token.trim().length === 0) {
        throw new CliUsageError("Repository argument must not be empty");
      }
      repo = token;
    }
  }

  if (stage !== undefined) {
    if (workdir === undefined) {
      throw new CliUsageError("--workdir <dir> is required when using --stage <name>");
    }
  } else {
    if (dump) {
      throw new CliUsageError("--dump requires --stage <name>");
    }
    if (repo === undefined) {
      throw new CliUsageError("Missing required <repo-url-or-path> argument");
    }
  }

  const parsed: ParsedCliArgs = {
    top,
    buildTimeoutMinutes,
    history,
    dump,
  };
  if (repo !== undefined) parsed.repo = repo;
  if (stage !== undefined) parsed.stage = stage;
  if (workdir !== undefined) parsed.workdir = workdir;
  return parsed;
}

export interface CliIO {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

export interface RunCliDeps {
  io?: CliIO;
  registry?: ArtifactRegistry;
  getStage?: (stage: StageName) => StageSpec;
}

const defaultIO: CliIO = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};

export async function runCli(argv: readonly string[], deps: RunCliDeps = {}): Promise<ExitCode> {
  const io = deps.io ?? defaultIO;
  const registry = deps.registry ?? defaultArtifactRegistry;
  const resolveStage = deps.getStage ?? getStageSpec;

  let args: ParsedCliArgs;
  try {
    args = parseCliArgs(argv);
  } catch (err: unknown) {
    if (err instanceof CliUsageError) {
      io.stderr(`Usage error: ${err.message}\n`);
      return EXIT_CODES.USAGE;
    }
    throw err;
  }

  if (args.stage !== undefined) {
    const workdir = args.workdir!;
    const spec = resolveStage(args.stage);
    const ctx = createStageContext(args.stage, workdir, registry);

    try {
      const result = await spec.run(ctx);
      if (result.status === "failed") {
        io.stderr(`Stage "${args.stage}" failed: ${result.reasons.join("; ")}\n`);
        return EXIT_CODES.FAILED;
      }

      if (args.dump) {
        if (spec.writesArtifact === null) {
          io.stderr(`Stage "${args.stage}" does not produce a JSON artifact to dump\n`);
          return EXIT_CODES.FAILED;
        }
        const artifact = readArtifact(workdir, spec.writesArtifact, registry);
        io.stdout(`${JSON.stringify(artifact, null, 2)}\n`);
      }

      if (result.status === "degraded") {
        io.stderr(`Stage "${args.stage}" degraded: ${result.reasons.join("; ")}\n`);
        return EXIT_CODES.DEGRADED;
      }

      return EXIT_CODES.OK;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      io.stderr(`Stage "${args.stage}" failed: ${msg}\n`);
      return EXIT_CODES.FAILED;
    }
  }

  // Full pipeline execution starts in later tasks; delegate to intake stub for now.
  const intakeSpec = resolveStage("intake");
  const workdir = args.workdir ?? process.cwd();
  const ctx = createStageContext("intake", workdir, registry);
  const result = await intakeSpec.run(ctx);
  if (result.status === "failed") {
    io.stderr(`Pipeline failed: ${result.reasons.join("; ")}\n`);
    return EXIT_CODES.FAILED;
  }
  return result.status === "degraded" ? EXIT_CODES.DEGRADED : EXIT_CODES.OK;
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);

if (isMain) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`Fatal error: ${msg}\n`);
      process.exitCode = EXIT_CODES.FAILED;
    });
}
