import { existsSync, statSync } from "node:fs";
import { z } from "zod";
import {
  CommitCountSchema,
  UnitIdSchema,
  type StageStatus,
  type UnitsData,
} from "../artifacts/schemas.ts";
import { defaultArtifactRegistry } from "../artifacts/store.ts";
import {
  CHURN_MAX_COMMITS,
  CHURN_MAX_MONTHS,
  GIT_CHURN_LOG_TIMEOUT_MS,
  GIT_QUICK_TIMEOUT_MS,
} from "../config/limits.ts";
import { runProcess, type ProcessRunner, type RunResult } from "../process/run.ts";
import type { IntakeData } from "./intake.ts";
import type { StageContext } from "./registry.ts";

const IsoDateTimeSchema = z.iso.datetime({ offset: true });

export const UnitChurnEntrySchema = z.object({
  id: UnitIdSchema,
  commitCount: CommitCountSchema,
});

export type UnitChurnEntry = z.infer<typeof UnitChurnEntrySchema>;

export const ChurnDataSchema = z
  .object({
    window: z.object({
      months: z.number().int().min(1),
      maxCommits: z.number().int().min(1),
      headCommit: z.string().min(1),
      headCommitDate: IsoDateTimeSchema,
      cutoff: IsoDateTimeSchema,
    }),
    history: z.object({
      shallow: z.boolean(),
      commitsInClone: z.number().int().min(0),
      earliestCommitDate: IsoDateTimeSchema.nullable(),
      cappedByCommitLimit: z.boolean(),
      effectiveSince: IsoDateTimeSchema,
    }),
    commitsInWindow: z.number().int().min(0),
    perUnit: z.array(UnitChurnEntrySchema),
  })
  .superRefine((val, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < val.perUnit.length; i++) {
      const id = val.perUnit[i]!.id;
      if (seen.has(id)) {
        ctx.addIssue({
          code: "custom",
          path: ["perUnit", i, "id"],
          message: `Duplicate unit id in churn.perUnit: "${id}"`,
        });
      }
      seen.add(id);
    }
  });

export type ChurnData = z.infer<typeof ChurnDataSchema>;

defaultArtifactRegistry.register("churn", ChurnDataSchema);

const GIT_NON_INTERACTIVE_ENV: NodeJS.ProcessEnv = {
  GIT_TERMINAL_PROMPT: "0",
  GCM_INTERACTIVE: "never",
  GIT_ASKPASS: "",
};

/**
 * Subtracts exact calendar months in UTC, clamping day-of-month to the target
 * month's length (e.g. Aug 31 - 6 months -> Feb 28/29 instead of overflowing).
 */
export function subtractCalendarMonths(date: Date, months: number): Date {
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  const day = date.getUTCDate();

  const totalMonths = year * 12 + month - months;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = ((totalMonths % 12) + 12) % 12;
  const daysInTargetMonth = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const clampedDay = Math.min(day, daysInTargetMonth);

  return new Date(
    Date.UTC(
      targetYear,
      targetMonth,
      clampedDay,
      date.getUTCHours(),
      date.getUTCMinutes(),
      date.getUTCSeconds(),
      date.getUTCMilliseconds(),
    ),
  );
}

export interface ParsedChurnLog {
  commitsInWindow: number;
  fileCounts: Map<string, number>;
}

/**
 * Parses `git -c core.quotepath=off log --no-merges --no-renames --name-status -z --format=format:%x1e%H%x00%cI%x00`.
 * Uses NUL-delimited (-z) output with core.quotepath=off so paths containing spaces,
 * quotes, or non-ASCII UTF-8 characters are preserved verbatim without escaping.
 */
export function parseGitChurnLog(rawStdout: string, cutoffMs: number): ParsedChurnLog {
  const fileCounts = new Map<string, number>();
  const seenCommits = new Set<string>();

  if (rawStdout.length === 0) {
    return { commitsInWindow: 0, fileCounts };
  }

  const records = rawStdout.split("\x1e");
  for (const record of records) {
    if (record.length === 0) continue;

    const parts = record.split("\0");
    const hash = parts[0]?.trim() ?? "";
    const dateStr = parts[1]?.trim() ?? "";
    if (hash.length === 0 || dateStr.length === 0) continue;

    const commitMs = Date.parse(dateStr);
    if (Number.isNaN(commitMs) || commitMs < cutoffMs) continue;
    if (seenCommits.has(hash)) continue;
    seenCommits.add(hash);

    const touchedInCommit = new Set<string>();
    let i = 2;
    while (i < parts.length) {
      const rawStatus = (parts[i] ?? "").replace(/^(?:\r?\n)+/, "");
      if (rawStatus.length === 0) {
        i++;
        continue;
      }
      const filePath = parts[i + 1];
      if (filePath === undefined) break;
      i += 2;

      // With --no-renames, a rename appears as D <old> + A <new>. Skip deletions so
      // renames count only for the new path and never for the old path.
      if (rawStatus === "D") continue;
      if (filePath.length > 0) {
        touchedInCommit.add(filePath);
      }
    }

    for (const filePath of touchedInCommit) {
      fileCounts.set(filePath, (fileCounts.get(filePath) ?? 0) + 1);
    }
  }

  return { commitsInWindow: seenCommits.size, fileCounts };
}

export interface ChurnStageDeps {
  run?: ProcessRunner;
}

function parseIsoOrNull(raw: string): Date | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const ms = Date.parse(trimmed);
  if (Number.isNaN(ms)) return null;
  return new Date(ms);
}

export async function runChurnStage(
  ctx: StageContext,
  deps: ChurnStageDeps = {},
): Promise<StageStatus> {
  const run = deps.run ?? runProcess;

  const fail = (reason: string): StageStatus => {
    const reasons = [reason];
    ctx.write<ChurnData>("churn", {
      schemaVersion: 1,
      stage: "churn",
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
    return fail(`Cannot run churn: failed to read intake artifact (${detail})`);
  }
  if (intakeEnv.status === "failed") {
    return fail(`Cannot run churn: intake stage failed (${intakeEnv.reasons.join("; ")})`);
  }

  let unitsEnv;
  try {
    unitsEnv = ctx.read<UnitsData>("units");
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    return fail(`Cannot run churn: failed to read units artifact (${detail})`);
  }
  if (unitsEnv.status === "failed") {
    return fail(`Cannot run churn: units stage failed (${unitsEnv.reasons.join("; ")})`);
  }

  const cloneDir = intakeEnv.data.repo.localPath;
  if (!existsSync(cloneDir) || !statSync(cloneDir).isDirectory()) {
    return fail(`Cannot run churn: clone directory is missing at "${cloneDir}"`);
  }

  const runGit = async (
    label: string,
    args: readonly string[],
    timeoutMs: number,
  ): Promise<{ ok: true; res: RunResult } | { ok: false; reason: string }> => {
    let res: RunResult;
    try {
      res = await run("git", ["-C", cloneDir, ...args], {
        timeoutMs,
        env: GIT_NON_INTERACTIVE_ENV,
      });
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err);
      return { ok: false, reason: `git ${label} failed to start: ${detail}` };
    }

    if (res.timedOut) {
      return { ok: false, reason: `git ${label} timed out after ${timeoutMs}ms` };
    }
    if (res.truncated) {
      return { ok: false, reason: `git ${label} output was truncated; partial churn counts refused` };
    }
    if (res.exitCode !== 0) {
      const detail = res.stderr.trim() || `exit code ${String(res.exitCode)}`;
      return { ok: false, reason: `git ${label} failed: ${detail}` };
    }
    return { ok: true, res };
  };

  const shallowCall = await runGit(
    "rev-parse --is-shallow-repository",
    ["rev-parse", "--is-shallow-repository"],
    GIT_QUICK_TIMEOUT_MS,
  );
  if (!shallowCall.ok) return fail(shallowCall.reason);
  const shallow = shallowCall.res.stdout.trim() === "true";

  const headCall = await runGit(
    "show HEAD",
    ["show", "-s", "--format=%H%n%cI", "HEAD"],
    GIT_QUICK_TIMEOUT_MS,
  );
  if (!headCall.ok) return fail(headCall.reason);
  const headLines = headCall.res.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const headCommit = headLines[0] ?? "";
  const headDateObj = parseIsoOrNull(headLines[1] ?? "");
  if (headCommit.length === 0 || headDateObj === null) {
    return fail(`git show HEAD returned unparseable commit metadata: "${headCall.res.stdout.trim()}"`);
  }

  const countCall = await runGit(
    "rev-list --count HEAD",
    ["rev-list", "--count", "HEAD"],
    GIT_QUICK_TIMEOUT_MS,
  );
  if (!countCall.ok) return fail(countCall.reason);
  const commitsInClone = Number.parseInt(countCall.res.stdout.trim(), 10);
  if (!Number.isInteger(commitsInClone) || commitsInClone < 0) {
    return fail(`git rev-list --count HEAD returned invalid count: "${countCall.res.stdout.trim()}"`);
  }

  const rootsCall = await runGit(
    "log --max-parents=0",
    ["log", "--max-parents=0", "--format=%cI", "HEAD"],
    GIT_QUICK_TIMEOUT_MS,
  );
  if (!rootsCall.ok) return fail(rootsCall.reason);
  let earliestDateObj: Date | null = null;
  for (const line of rootsCall.res.stdout.split(/\r?\n/)) {
    const d = parseIsoOrNull(line);
    if (d !== null && (earliestDateObj === null || d.getTime() < earliestDateObj.getTime())) {
      earliestDateObj = d;
    }
  }

  const headCommitDate = headDateObj.toISOString();
  const cutoffDateObj = subtractCalendarMonths(headDateObj, CHURN_MAX_MONTHS);
  const cutoff = cutoffDateObj.toISOString();
  const earliestCommitDate = earliestDateObj !== null ? earliestDateObj.toISOString() : null;

  const cappedByCommitLimit =
    shallow && earliestDateObj !== null && earliestDateObj.getTime() > cutoffDateObj.getTime();
  const effectiveSince =
    earliestDateObj !== null && earliestDateObj.getTime() > cutoffDateObj.getTime()
      ? earliestDateObj.toISOString()
      : cutoff;

  // Single git pass over the window for all files (O(1) git invocations regardless of unit count).
  const logCall = await runGit(
    "log churn window",
    [
      "-c",
      "core.quotepath=off",
      "log",
      "--no-merges",
      "--no-renames",
      "--name-status",
      "-z",
      `--since=${cutoff}`,
      `--max-count=${CHURN_MAX_COMMITS}`,
      "--format=format:%x1e%H%x00%cI%x00",
      "HEAD",
    ],
    GIT_CHURN_LOG_TIMEOUT_MS,
  );
  if (!logCall.ok) return fail(logCall.reason);

  const { commitsInWindow, fileCounts } = parseGitChurnLog(
    logCall.res.stdout,
    cutoffDateObj.getTime(),
  );

  const units = unitsEnv.data.units;
  const perUnit = units.map((unit) => ({
    id: unit.id,
    commitCount: fileCounts.get(unit.sourceFile) ?? 0,
  }));

  const data: ChurnData = {
    window: {
      months: CHURN_MAX_MONTHS,
      maxCommits: CHURN_MAX_COMMITS,
      headCommit,
      headCommitDate,
      cutoff,
    },
    history: {
      shallow,
      commitsInClone,
      earliestCommitDate,
      cappedByCommitLimit,
      effectiveSince,
    },
    commitsInWindow,
    perUnit,
  };

  if (units.length === 0) {
    const reasons = ["units.json contains zero units; perUnit churn list is empty"];
    ctx.write<ChurnData>("churn", {
      schemaVersion: 1,
      stage: "churn",
      status: "degraded",
      reasons,
      data,
    });
    return { status: "degraded", reasons };
  }

  ctx.write<ChurnData>("churn", {
    schemaVersion: 1,
    stage: "churn",
    status: "ok",
    reasons: [],
    data,
  });

  return { status: "ok", reasons: [] };
}
