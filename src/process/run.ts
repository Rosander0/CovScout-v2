import { spawn } from "node:child_process";

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  stdin?: string;
}

export interface RunResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

const WIN_BATCH_RE = /\.(cmd|bat)$/i;
const WIN_NEEDS_QUOTE_RE = /[\s&|<>()^"!]/;

function quoteWindowsArg(arg: string): string {
  if (arg.length === 0) return '""';
  if (!WIN_NEEDS_QUOTE_RE.test(arg)) return arg;
  // Double backslashes immediately preceding a quote, then escape the quote.
  const escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1");
  return `"${escaped}"`;
}

function buildWindowsCmdLine(command: string, args: readonly string[]): string {
  const parts = [quoteWindowsArg(command), ...args.map(quoteWindowsArg)];
  // Outer quotes are stripped by `cmd.exe /d /s /c`, preserving inner quotes.
  return `"${parts.join(" ")}"`;
}

function killProcessTree(pid: number, fallbackKill: () => void): void {
  if (process.platform === "win32") {
    const killer = spawn("taskkill", ["/pid", String(pid), "/t", "/f"], {
      stdio: "ignore",
      windowsHide: true,
    });
    killer.on("error", () => {
      fallbackKill();
    });
    return;
  }

  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    fallbackKill();
  }
}

export function runProcess(
  command: string,
  args: readonly string[] = [],
  options: RunOptions = {},
): Promise<RunResult> {
  const { cwd, env, timeoutMs, stdin } = options;

  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
    return Promise.reject(new RangeError(`timeoutMs must be a positive finite number, got ${String(timeoutMs)}`));
  }

  const startMs = Date.now();
  const isWinBatch = process.platform === "win32" && WIN_BATCH_RE.test(command);

  const spawnCmd = isWinBatch ? (process.env["ComSpec"] ?? "cmd.exe") : command;
  const spawnArgs = isWinBatch
    ? ["/d", "/s", "/c", buildWindowsCmdLine(command, args)]
    : [...args];

  return new Promise<RunResult>((resolve, reject) => {
    const child = spawn(spawnCmd, spawnArgs, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: isWinBatch,
      detached: process.platform !== "win32",
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let timedOut = false;
    let settled = false;

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });

    let timer: NodeJS.Timeout | undefined;
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        timedOut = true;
        if (child.pid !== undefined) {
          killProcessTree(child.pid, () => {
            child.kill("SIGKILL");
          });
        } else {
          child.kill("SIGKILL");
        }
      }, timeoutMs);
    }

    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };

    child.on("error", (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.on("close", (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        exitCode,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
        durationMs: Date.now() - startMs,
      });
    });

    if (stdin !== undefined) {
      child.stdin.end(stdin);
    } else {
      child.stdin.end();
    }
  });
}
