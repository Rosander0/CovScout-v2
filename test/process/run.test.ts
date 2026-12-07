import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runProcess } from "../../src/process/run.ts";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ESRCH") {
      return false;
    }
    return true;
  }
}

async function waitUntilDead(pid: number, maxWaitMs: number): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !isPidAlive(pid);
}

describe("runProcess", () => {
  it("captures stdout, stderr, and exitCode 0 for a normal process", async () => {
    const res = await runProcess(process.execPath, [
      "-e",
      "process.stdout.write('hello out'); process.stderr.write('hello err');",
    ]);

    assert.equal(res.exitCode, 0);
    assert.equal(res.signal, null);
    assert.equal(res.timedOut, false);
    assert.equal(res.stdout, "hello out");
    assert.equal(res.stderr, "hello err");
    assert.ok(res.durationMs >= 0);
  });

  it("reports non-zero exit codes without throwing", async () => {
    const res = await runProcess(process.execPath, ["-e", "process.exit(42);"]);

    assert.equal(res.exitCode, 42);
    assert.equal(res.timedOut, false);
  });

  it("passes stdin to the child process", async () => {
    const res = await runProcess(
      process.execPath,
      ["-e", "let d=''; process.stdin.on('data', c => d+=c); process.stdin.on('end', () => process.stdout.write(d.toUpperCase()));"],
      { stdin: "covscout" },
    );

    assert.equal(res.exitCode, 0);
    assert.equal(res.stdout, "COVSCOUT");
    assert.equal(res.truncated, false);
  });

  it("passes custom env variables through to the child process", async () => {
    const res = await runProcess(
      process.execPath,
      ["-e", "process.stdout.write(process.env.COVSCOUT_TEST_VAR ?? 'missing');"],
      { env: { COVSCOUT_TEST_VAR: "passed-through" } },
    );

    assert.equal(res.exitCode, 0);
    assert.equal(res.stdout, "passed-through");
    assert.equal(res.truncated, false);
  });

  it("caps output per stream, sets truncated: true, and keeps the tail without throwing", async () => {
    // Emit 200 bytes across multiple chunks with a 32-byte cap on stdout.
    const resOut = await runProcess(
      process.execPath,
      [
        "-e",
        "for (let i = 0; i < 10; i++) process.stdout.write(String(i).repeat(20)); process.stdout.write('TAIL_END_MARKER!');",
      ],
      { maxOutputBytes: 32 },
    );

    assert.equal(resOut.exitCode, 0);
    assert.equal(resOut.truncated, true);
    assert.equal(Buffer.byteLength(resOut.stdout, "utf8"), 32);
    assert.equal(resOut.stdout, "9999999999999999TAIL_END_MARKER!");

    // Emit over-cap output on stderr in a single write.
    const resErr = await runProcess(
      process.execPath,
      ["-e", "process.stderr.write('A'.repeat(100) + 'ERR_TAIL');"],
      { maxOutputBytes: 16 },
    );

    assert.equal(resErr.exitCode, 0);
    assert.equal(resErr.truncated, true);
    assert.equal(resErr.stderr, "AAAAAAAAERR_TAIL");

    // Output exactly at the cap is not marked truncated.
    const resExact = await runProcess(
      process.execPath,
      ["-e", "process.stdout.write('0123456789abcdef');"],
      { maxOutputBytes: 16 },
    );
    assert.equal(resExact.exitCode, 0);
    assert.equal(resExact.truncated, false);
    assert.equal(resExact.stdout, "0123456789abcdef");
  });

  it("streams full output to logFile even when captured output exceeds maxOutputBytes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "covscout-logfile-"));
    const logPath = join(dir, "logs", "build.log");
    try {
      const res = await runProcess(
        process.execPath,
        [
          "-e",
          "process.stdout.write('HEAD_START_' + 'X'.repeat(200) + '_TAIL_END'); process.stderr.write('ERR_LINE');",
        ],
        { maxOutputBytes: 32, logFile: logPath },
      );

      assert.equal(res.exitCode, 0);
      assert.equal(res.truncated, true);
      assert.equal(Buffer.byteLength(res.stdout, "utf8"), 32);
      assert.ok(res.stdout.endsWith("_TAIL_END"));

      const fullLog = readFileSync(logPath, "utf8");
      assert.ok(fullLog.includes("HEAD_START_"), "logFile must preserve the full head beyond cap");
      assert.ok(fullLog.includes("X".repeat(200)), "logFile must preserve the middle beyond cap");
      assert.ok(fullLog.includes("_TAIL_END"), "logFile must preserve the tail");
      assert.ok(fullLog.includes("ERR_LINE"), "logFile must capture stderr as well");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects on non-existent command and invalid timeoutMs", async () => {
    await assert.rejects(
      runProcess("covscout-definitely-missing-binary-xyz"),
      (err: unknown) => err instanceof Error && "code" in err && err.code === "ENOENT",
    );

    await assert.rejects(
      runProcess(process.execPath, ["-v"], { timeoutMs: 0 }),
      RangeError,
    );
  });

  it("kills a real long-running process on timeout", async () => {
    const res = await runProcess(
      process.execPath,
      ["-e", "setTimeout(() => {}, 30000);"],
      { timeoutMs: 300 },
    );

    assert.equal(res.timedOut, true);
    assert.ok(res.durationMs < 5000, `expected fast timeout kill, took ${res.durationMs}ms`);
  });

  it(
    "spawns .cmd wrapper with spaces in path and args on Windows",
    { skip: process.platform !== "win32" },
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "covscout cmd "));
      try {
        const scriptPath = join(dir, "echo args.cmd");
        writeFileSync(scriptPath, "@echo off\r\necho ARG1=%~1\r\necho ARG2=%~2\r\n", "utf8");

        const res = await runProcess(scriptPath, ["hello world", "plain"]);
        assert.equal(res.exitCode, 0);
        assert.equal(res.timedOut, false);
        assert.match(res.stdout, /ARG1=hello world/);
        assert.match(res.stdout, /ARG2=plain/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // Regression test #12: timeout killing only the shell wrapper on Windows
  it("regression #12: timeout kills whole process tree, not only the shell wrapper", async () => {
    const dir = mkdtempSync(join(tmpdir(), "covscout-tree-"));
    const pidFile = join(dir, "grandchild.pid");
    const grandchildScript = join(dir, "grandchild.mjs");
    writeFileSync(
      grandchildScript,
      [
        'import { writeFileSync } from "node:fs";',
        "writeFileSync(process.argv[2], String(process.pid), 'utf8');",
        "setTimeout(() => {}, 30000);",
      ].join("\n"),
      "utf8",
    );

    let grandchildPid: number | undefined;
    try {
      let wrapperPath: string;
      let wrapperArgs: string[];

      if (process.platform === "win32") {
        wrapperPath = join(dir, "wrapper.cmd");
        writeFileSync(
          wrapperPath,
          `@echo off\r\n"${process.execPath}" "${grandchildScript}" "%~1"\r\n`,
          "utf8",
        );
        wrapperArgs = [pidFile];
      } else {
        wrapperPath = "/bin/sh";
        wrapperArgs = ["-c", `"${process.execPath}" "${grandchildScript}" "$1"`, "_", pidFile];
      }

      const res = await runProcess(wrapperPath, wrapperArgs, { timeoutMs: 1200 });

      assert.equal(res.timedOut, true);
      assert.ok(res.durationMs < 5000, `expected tree kill well before 30s, took ${res.durationMs}ms`);

      const rawPid = readFileSync(pidFile, "utf8").trim();
      grandchildPid = Number.parseInt(rawPid, 10);
      assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0, `expected valid grandchild PID, got "${rawPid}"`);

      const dead = await waitUntilDead(grandchildPid, 1000);
      assert.equal(dead, true, `grandchild process ${grandchildPid} survived wrapper timeout`);
    } finally {
      if (grandchildPid !== undefined && isPidAlive(grandchildPid)) {
        try {
          process.kill(grandchildPid, "SIGKILL");
        } catch {
          // already gone
        }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
