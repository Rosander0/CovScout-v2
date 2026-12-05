import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { CommitCountSchema, type StageStatus } from "../artifacts/schemas.ts";
import { defaultArtifactRegistry } from "../artifacts/store.ts";
import {
  CHURN_MAX_COMMITS,
  DEFAULT_BUILD_TIMEOUT_MINUTES,
  DEFAULT_TOP,
  GIT_CLONE_TIMEOUT_MS,
  GIT_QUICK_TIMEOUT_MS,
} from "../config/limits.ts";
import { runProcess, type RunResult } from "../process/run.ts";
import type { StageContext } from "./registry.ts";

export const BuildSystemSchema = z.object({
  kind: z.enum(["maven", "gradle"]),
  tool: z.enum(["wrapper", "system"]),
  command: z.string().min(1),
});

export type BuildSystem = z.infer<typeof BuildSystemSchema>;

export const IntakeDataSchema = z.object({
  repo: z.object({
    input: z.string().min(1),
    source: z.enum(["url", "path"]),
    localPath: z.string().min(1).refine((p) => isAbsolute(p), {
      message: "localPath must be an absolute path",
    }),
    headCommit: z.string().min(1),
    commitCount: CommitCountSchema,
  }),
  options: z.object({
    top: z.number().int().min(1),
    buildTimeoutMinutes: z.number().int().min(1),
    history: z.boolean(),
  }),
  language: z.literal("java"),
  buildSystem: BuildSystemSchema,
});

export type IntakeData = z.infer<typeof IntakeDataSchema>;

defaultArtifactRegistry.register("intake", IntakeDataSchema);

const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const SCP_GIT_URL_RE = /^[^/\\]+@[^/\\:]+:.+/;

export function classifyRepoSource(input: string): "url" | "path" {
  if (URL_SCHEME_RE.test(input) || SCP_GIT_URL_RE.test(input)) {
    return "url";
  }
  return "path";
}

function sameCanonicalPath(a: string, b: string): boolean {
  const realA = realpathSync(a);
  const realB = realpathSync(b);
  return process.platform === "win32"
    ? realA.toLowerCase() === realB.toLowerCase()
    : realA === realB;
}

export interface BuildSystemDetectionResult {
  buildSystem?: BuildSystem;
  degradedReason?: string;
  failureReason?: string;
}

export function detectBuildSystem(
  repoRoot: string,
  platform: NodeJS.Platform = process.platform,
): BuildSystemDetectionResult {
  const hasMaven = existsSync(join(repoRoot, "pom.xml"));
  const hasGradle =
    existsSync(join(repoRoot, "build.gradle")) ||
    existsSync(join(repoRoot, "build.gradle.kts"));

  if (!hasMaven && !hasGradle) {
    return {
      failureReason: "no supported build system at repo root (v1 supports Maven/Gradle Java)",
    };
  }

  const isWin = platform === "win32";

  if (hasMaven) {
    const hasWinWrapper = existsSync(join(repoRoot, "mvnw.cmd"));
    const hasPosixWrapper = existsSync(join(repoRoot, "mvnw"));
    let buildSystem: BuildSystem;

    if (isWin && hasWinWrapper) {
      buildSystem = { kind: "maven", tool: "wrapper", command: resolve(repoRoot, "mvnw.cmd") };
    } else if (!isWin && hasPosixWrapper) {
      buildSystem = { kind: "maven", tool: "wrapper", command: resolve(repoRoot, "mvnw") };
    } else if (hasWinWrapper) {
      buildSystem = { kind: "maven", tool: "wrapper", command: resolve(repoRoot, "mvnw.cmd") };
    } else if (hasPosixWrapper) {
      buildSystem = { kind: "maven", tool: "wrapper", command: resolve(repoRoot, "mvnw") };
    } else {
      buildSystem = { kind: "maven", tool: "system", command: isWin ? "mvn.cmd" : "mvn" };
    }

    if (hasGradle) {
      return {
        buildSystem,
        degradedReason:
          "both Maven (pom.xml) and Gradle (build.gradle/build.gradle.kts) found at repo root; defaulting to Maven",
      };
    }
    return { buildSystem };
  }

  const hasWinWrapper = existsSync(join(repoRoot, "gradlew.bat"));
  const hasPosixWrapper = existsSync(join(repoRoot, "gradlew"));
  let buildSystem: BuildSystem;

  if (isWin && hasWinWrapper) {
    buildSystem = { kind: "gradle", tool: "wrapper", command: resolve(repoRoot, "gradlew.bat") };
  } else if (!isWin && hasPosixWrapper) {
    buildSystem = { kind: "gradle", tool: "wrapper", command: resolve(repoRoot, "gradlew") };
  } else if (hasWinWrapper) {
    buildSystem = { kind: "gradle", tool: "wrapper", command: resolve(repoRoot, "gradlew.bat") };
  } else if (hasPosixWrapper) {
    buildSystem = { kind: "gradle", tool: "wrapper", command: resolve(repoRoot, "gradlew") };
  } else {
    buildSystem = { kind: "gradle", tool: "system", command: isWin ? "gradle.bat" : "gradle" };
  }

  return { buildSystem };
}

const GIT_NON_INTERACTIVE_ENV: NodeJS.ProcessEnv = {
  GIT_TERMINAL_PROMPT: "0",
  // On Windows, Git Credential Manager ignores GIT_TERMINAL_PROMPT unless GCM_INTERACTIVE=never.
  GCM_INTERACTIVE: "never",
  GIT_ASKPASS: "",
};

function runGit(args: readonly string[], timeoutMs: number): Promise<RunResult> {
  return runProcess("git", args, { timeoutMs, env: GIT_NON_INTERACTIVE_ENV });
}

export async function runIntakeStage(ctx: StageContext): Promise<StageStatus> {
  const fail = (reason: string): StageStatus => {
    const reasons = [reason];
    ctx.write<IntakeData>("intake", {
      schemaVersion: 1,
      stage: "intake",
      status: "failed",
      reasons,
    });
    return { status: "failed", reasons };
  };

  const repoInput = ctx.repoInput;
  if (repoInput === undefined || repoInput.trim().length === 0) {
    return fail("Missing required repository input (<repo-url-or-path>)");
  }

  const options = {
    top: ctx.options?.top ?? DEFAULT_TOP,
    buildTimeoutMinutes: ctx.options?.buildTimeoutMinutes ?? DEFAULT_BUILD_TIMEOUT_MINUTES,
    history: ctx.options?.history ?? false,
  };

  try {
    const gitVersion = await runGit(["--version"], GIT_QUICK_TIMEOUT_MS);
    if (gitVersion.timedOut) {
      return fail(`git --version timed out after ${GIT_QUICK_TIMEOUT_MS}ms`);
    }
    if (gitVersion.exitCode !== 0) {
      const detail = gitVersion.stderr.trim() || `exit code ${String(gitVersion.exitCode)}`;
      return fail(`git is not available: ${detail}`);
    }
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    return fail(`git is not available: ${detail}`);
  }

  const clonePath = resolve(ctx.workdir, "repo");
  if (existsSync(clonePath)) {
    return fail(`Clone destination already exists and will not be overwritten: "${clonePath}"`);
  }

  const source = classifyRepoSource(repoInput);
  const degradedReasons: string[] = [];
  let cloneSource = repoInput;

  if (source === "path") {
    const resolvedInput = resolve(repoInput);
    if (!existsSync(resolvedInput)) {
      return fail(`Repository path does not exist: "${repoInput}"`);
    }
    if (!statSync(resolvedInput).isDirectory()) {
      return fail(`Repository path is not a directory: "${repoInput}"`);
    }

    const bareCheck = await runGit(["-C", resolvedInput, "rev-parse", "--is-bare-repository"], GIT_QUICK_TIMEOUT_MS);
    if (bareCheck.timedOut) {
      return fail(`git rev-parse timed out after ${GIT_QUICK_TIMEOUT_MS}ms`);
    }
    if (bareCheck.exitCode !== 0) {
      return fail(`Directory is not a git repository: "${repoInput}"`);
    }

    const isBare = bareCheck.stdout.trim() === "true";
    if (!isBare) {
      const topLevelRes = await runGit(["-C", resolvedInput, "rev-parse", "--show-toplevel"], GIT_QUICK_TIMEOUT_MS);
      if (topLevelRes.timedOut) {
        return fail(`git rev-parse --show-toplevel timed out after ${GIT_QUICK_TIMEOUT_MS}ms`);
      }
      if (
        topLevelRes.exitCode !== 0 ||
        topLevelRes.stdout.trim().length === 0 ||
        !sameCanonicalPath(topLevelRes.stdout.trim(), resolvedInput)
      ) {
        return fail(`Directory is not a git repository: "${repoInput}"`);
      }

      const statusRes = await runGit(["-C", resolvedInput, "status", "--porcelain"], GIT_QUICK_TIMEOUT_MS);
      if (statusRes.timedOut) {
        return fail(`git status timed out after ${GIT_QUICK_TIMEOUT_MS}ms`);
      }
      if (statusRes.truncated) {
        degradedReasons.push("git status output was truncated");
      }
      if (statusRes.exitCode === 0 && statusRes.stdout.trim().length > 0) {
        degradedReasons.push("analysis uses committed state only");
      }
    }

    // Use file:// URL so git honors --depth on local clones.
    cloneSource = pathToFileURL(resolvedInput).href;
  }

  mkdirSync(ctx.workdir, { recursive: true });

  const cloneRes = await runGit(
    ["clone", "--depth", String(CHURN_MAX_COMMITS), "--", cloneSource, clonePath],
    GIT_CLONE_TIMEOUT_MS,
  );
  if (cloneRes.timedOut) {
    return fail(`git clone timed out after ${GIT_CLONE_TIMEOUT_MS}ms`);
  }
  if (cloneRes.exitCode !== 0) {
    const detail = cloneRes.stderr.trim() || `exit code ${String(cloneRes.exitCode)}`;
    return fail(`git clone failed: ${detail}`);
  }
  if (cloneRes.truncated) {
    degradedReasons.push("git clone output was truncated");
  }

  const headRes = await runGit(["-C", clonePath, "rev-parse", "HEAD"], GIT_QUICK_TIMEOUT_MS);
  if (headRes.timedOut) {
    return fail(`git rev-parse HEAD timed out after ${GIT_QUICK_TIMEOUT_MS}ms`);
  }
  const headCommit = headRes.stdout.trim();
  if (headRes.exitCode !== 0 || headCommit.length === 0) {
    const detail = headRes.stderr.trim() || "repository has no HEAD commit";
    return fail(`Failed to resolve HEAD commit in clone: ${detail}`);
  }

  const countRes = await runGit(["-C", clonePath, "rev-list", "--count", "HEAD"], GIT_QUICK_TIMEOUT_MS);
  if (countRes.timedOut) {
    return fail(`git rev-list --count HEAD timed out after ${GIT_QUICK_TIMEOUT_MS}ms`);
  }
  const commitCount = Number.parseInt(countRes.stdout.trim(), 10);
  if (countRes.exitCode !== 0 || !Number.isInteger(commitCount) || commitCount < 0) {
    const detail = countRes.stderr.trim() || `unexpected output "${countRes.stdout.trim()}"`;
    return fail(`Failed to count commits in clone: ${detail}`);
  }

  const detection = detectBuildSystem(clonePath);
  if (detection.failureReason !== undefined || detection.buildSystem === undefined) {
    return fail(
      detection.failureReason ?? "no supported build system at repo root (v1 supports Maven/Gradle Java)",
    );
  }
  if (detection.degradedReason !== undefined) {
    degradedReasons.push(detection.degradedReason);
  }

  const status = degradedReasons.length > 0 ? "degraded" : "ok";
  const data: IntakeData = {
    repo: {
      input: repoInput,
      source,
      localPath: clonePath,
      headCommit,
      commitCount,
    },
    options,
    language: "java",
    buildSystem: detection.buildSystem,
  };

  ctx.write<IntakeData>("intake", {
    schemaVersion: 1,
    stage: "intake",
    status,
    reasons: degradedReasons,
    data,
  });

  return { status, reasons: degradedReasons };
}
