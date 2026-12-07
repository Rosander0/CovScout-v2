import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync, type WriteStream } from "node:fs";
import { dirname } from "node:path";
import { PROCESS_OUTPUT_MAX_BYTES } from "../config/limits.ts";

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  stdin?: string;
  maxOutputBytes?: number;
  logFile?: string;
}

export type ProcessRunner = (
  command: string,
  args?: readonly string[],
  options?: RunOptions,
) => Promise<RunResult>;

export interface RunResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  durationMs: number;
}

class TailBuffer {
  private readonly maxBytes: number;
  private chunks: Buffer[] = [];
  private totalBytes = 0;
  truncated = false;

  constructor(maxBytes: number) {
    this.maxBytes = maxBytes;
  }

  append(chunk: Buffer): void {
    if (chunk.length === 0) return;

    if (chunk.length >= this.maxBytes) {
      if (this.totalBytes > 0 || chunk.length > this.maxBytes) {
        this.truncated = true;
      }
      this.chunks = [chunk.subarray(chunk.length - this.maxBytes)];
      this.totalBytes = this.maxBytes;
      return;
    }

    this.chunks.push(chunk);
    this.totalBytes += chunk.length;

    if (this.totalBytes > this.maxBytes) {
      this.truncated = true;
      let excess = this.totalBytes - this.maxBytes;
      let headIdx = 0;
      while (headIdx < this.chunks.length && excess > 0) {
        const first = this.chunks[headIdx]!;
        if (first.length <= excess) {
          excess -= first.length;
          headIdx++;
        } else {
          this.chunks[headIdx] = first.subarray(excess);
          excess = 0;
        }
      }
      if (headIdx > 0) {
        this.chunks = this.chunks.slice(headIdx);
      }
      this.totalBytes = this.maxBytes;
    }
  }

  toString(): string {
    return Buffer.concat(this.chunks, this.totalBytes).toString("utf8");
  }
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
  const { cwd, env, timeoutMs, stdin, maxOutputBytes = PROCESS_OUTPUT_MAX_BYTES, logFile } = options;

  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
    return Promise.reject(new RangeError(`timeoutMs must be a positive finite number, got ${String(timeoutMs)}`));
  }
  if (!Number.isInteger(maxOutputBytes) || maxOutputBytes < 1) {
    return Promise.reject(
      new RangeError(`maxOutputBytes must be a positive integer, got ${String(maxOutputBytes)}`),
    );
  }

  let logStream: WriteStream | undefined;
  if (logFile !== undefined) {
    try {
      mkdirSync(dirname(logFile), { recursive: true });
      logStream = createWriteStream(logFile, { flags: "w" });
    } catch (err: unknown) {
      return Promise.reject(err);
    }
  }

  const startMs = Date.now();
  const isWinBatch = process.platform === "win32" && WIN_BATCH_RE.test(command);
  const mergedEnv = env !== undefined ? { ...process.env, ...env } : process.env;

  const spawnCmd = isWinBatch ? (mergedEnv["ComSpec"] ?? process.env["ComSpec"] ?? "cmd.exe") : command;
  const spawnArgs = isWinBatch
    ? ["/d", "/s", "/c", buildWindowsCmdLine(command, args)]
    : [...args];

  return new Promise<RunResult>((resolve, reject) => {
    let logStreamClosed = false;
    let logStreamError: Error | undefined;

    if (logStream !== undefined) {
      logStream.on("error", (err: Error) => {
        logStreamError = err;
        logStreamClosed = true;
      });
      logStream.on("close", () => {
        logStreamClosed = true;
      });
    }

    const finalizeLogStream = (done: () => void): void => {
      if (logStream === undefined || logStreamClosed) {
        done();
        return;
      }
      logStream.end(() => {
        done();
      });
    };

    const child = spawn(spawnCmd, spawnArgs, {
      cwd,
      env: mergedEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: isWinBatch,
      detached: process.platform !== "win32",
    });

    const stdoutBuf = new TailBuffer(maxOutputBytes);
    const stderrBuf = new TailBuffer(maxOutputBytes);
    let timedOut = false;
    let settled = false;

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBuf.append(chunk);
      if (logStream !== undefined && !logStreamClosed) {
        logStream.write(chunk);
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderrBuf.append(chunk);
      if (logStream !== undefined && !logStreamClosed) {
        logStream.write(chunk);
      }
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
      finalizeLogStream(() => reject(err));
    });

    child.on("close", (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      finalizeLogStream(() => {
        if (logStreamError !== undefined) {
          reject(logStreamError);
          return;
        }
        resolve({
          exitCode,
          signal,
          stdout: stdoutBuf.toString(),
          stderr: stderrBuf.toString(),
          truncated: stdoutBuf.truncated || stderrBuf.truncated,
          timedOut,
          durationMs: Date.now() - startMs,
        });
      });
    });

    if (stdin !== undefined) {
      child.stdin.end(stdin);
    } else {
      child.stdin.end();
    }
  });
}
