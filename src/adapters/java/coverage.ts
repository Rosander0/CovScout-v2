import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { JACOCO_VERSION, TOOL_PROBE_TIMEOUT_MS } from "../../config/limits.ts";
import { runProcess, type ProcessRunner } from "../../process/run.ts";
import type {
  CoverageAdapter,
  CoverageAdapterInput,
  CoverageAdapterOutput,
  CoverageRawData,
  CoverageReportEntry,
} from "../types.ts";

const SKIP_DIRS = new Set([".git", "node_modules"]);
const MAX_WALK_DEPTH = 20;
const MAX_WALK_ENTRIES = 50_000;
const XML_PROBE_BYTES = 4096;
const LOG_TAIL_LINES = 40;
const LOG_SCAN_MAX_BYTES = 2 * 1024 * 1024;

const GRADLE_EXEC_RE = /^(?:.*\/)?build\/jacoco\/[^/]+\.exec$/;
const GRADLE_XML_RE = /^(?:(.*)\/)?build\/reports\/jacoco\/(?:.*\/)?[^/]+\.xml$/;

const UNSUPPORTED_CLASS_PATTERNS = [
  /Unsupported class file major version\s*\d*/i,
  /Error while instrumenting/i,
  /IllegalArgumentException:\s*Unsupported class file/i,
  /org\.jacoco\.[^:\n]*(?:Incompatible|Unsupported|instrument)/i,
];

export function buildMavenCoverageArgv(
  command: string,
  jacocoVersion: string = JACOCO_VERSION,
): string[] {
  return [
    command,
    "-B",
    "-Dmaven.test.failure.ignore=true",
    `org.jacoco:jacoco-maven-plugin:${jacocoVersion}:prepare-agent`,
    "test",
    `org.jacoco:jacoco-maven-plugin:${jacocoVersion}:report`,
  ];
}

export function buildGradleInitScript(jacocoVersion: string = JACOCO_VERSION): string {
  return [
    "allprojects {",
    "    plugins.withId('java') {",
    "        apply plugin: 'jacoco'",
    "        jacoco {",
    `            toolVersion = '${jacocoVersion}'`,
    "        }",
    "        tasks.withType(JacocoReport).configureEach {",
    "            reports {",
    "                if (xml.metaClass.hasProperty(xml, 'required')) {",
    "                    xml.required = true",
    "                } else {",
    "                    xml.enabled = true",
    "                }",
    "            }",
    "        }",
    "        tasks.withType(Test).configureEach {",
    "            ignoreFailures = true",
    "        }",
    "    }",
    "}",
    "",
  ].join("\n");
}

export function buildGradleCoverageArgv(command: string, initScriptPath: string): string[] {
  return [command, "--no-daemon", "--init-script", initScriptPath, "test", "jacocoTestReport"];
}

export function isValidJacocoXml(filePath: string): boolean {
  let fd: number | undefined;
  try {
    const buf = Buffer.alloc(XML_PROBE_BYTES);
    fd = openSync(filePath, "r");
    const bytesRead = readSync(fd, buf, 0, XML_PROBE_BYTES, 0);
    if (bytesRead <= 0) return false;

    let head = buf.subarray(0, bytesRead).toString("utf8");
    if (head.startsWith("\uFEFF")) {
      head = head.slice(1);
    }

    // Strip leading whitespace, XML declarations, DOCTYPEs, and XML comments.
    let prev = "";
    while (head !== prev) {
      prev = head;
      head = head
        .replace(/^\s+/, "")
        .replace(/^<\?[\s\S]*?\?>/, "")
        .replace(/^<!--[\s\S]*?-->/, "")
        .replace(/^<!DOCTYPE[^>]*>/i, "");
    }

    return /^<report(?=[\s>/])/.test(head);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
}

export interface DiscoveredOutputs {
  reports: CoverageReportEntry[];
  execFiles: string[];
  invalidReports: string[];
}

function matchMavenReportModule(posixRelPath: string): string | null {
  if (posixRelPath === "target/site/jacoco/jacoco.xml") return ".";
  const suffix = "/target/site/jacoco/jacoco.xml";
  if (posixRelPath.endsWith(suffix)) {
    return posixRelPath.slice(0, -suffix.length);
  }
  return null;
}

function matchMavenExec(posixRelPath: string): boolean {
  return posixRelPath === "target/jacoco.exec" || posixRelPath.endsWith("/target/jacoco.exec");
}

function matchGradleReportModule(posixRelPath: string): string | null {
  const m = GRADLE_XML_RE.exec(posixRelPath);
  if (!m) return null;
  return m[1] !== undefined && m[1].length > 0 ? m[1] : ".";
}

export function discoverCoverageOutputs(
  cloneRoot: string,
  kind: "maven" | "gradle",
): DiscoveredOutputs {
  const reports: CoverageReportEntry[] = [];
  const execFiles: string[] = [];
  const invalidReports: string[] = [];
  let visited = 0;

  const walk = (absDir: string, relPrefix: string, depth: number): void => {
    if (depth > MAX_WALK_DEPTH || visited >= MAX_WALK_ENTRIES) return;

    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (visited >= MAX_WALK_ENTRIES) return;
      visited++;

      if (entry.isSymbolicLink()) continue;

      const relPath = relPrefix.length > 0 ? `${relPrefix}/${entry.name}` : entry.name;
      const absPath = join(absDir, entry.name);

      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(absPath, relPath, depth + 1);
        continue;
      }

      if (!entry.isFile()) continue;

      if (kind === "maven") {
        if (matchMavenExec(relPath)) {
          execFiles.push(relPath);
          continue;
        }
        const mod = matchMavenReportModule(relPath);
        if (mod !== null) {
          if (isValidJacocoXml(absPath)) {
            reports.push({ format: "jacoco-xml", path: relPath, module: mod });
          } else {
            invalidReports.push(relPath);
          }
        }
      } else {
        if (GRADLE_EXEC_RE.test(relPath)) {
          execFiles.push(relPath);
          continue;
        }
        const mod = matchGradleReportModule(relPath);
        if (mod !== null) {
          if (isValidJacocoXml(absPath)) {
            reports.push({ format: "jacoco-xml", path: relPath, module: mod });
          } else {
            invalidReports.push(relPath);
          }
        }
      }
    }
  };

  walk(cloneRoot, "", 0);
  reports.sort((a, b) => a.path.localeCompare(b.path));
  execFiles.sort((a, b) => a.localeCompare(b));
  invalidReports.sort((a, b) => a.localeCompare(b));

  return { reports, execFiles, invalidReports };
}

async function detectJdkVersion(run: ProcessRunner): Promise<string | null> {
  try {
    const res = await run("java", ["-version"], { timeoutMs: TOOL_PROBE_TIMEOUT_MS });
    if (res.timedOut || res.exitCode !== 0) return null;
    const combined = `${res.stderr}\n${res.stdout}`;
    const lines = combined
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    const versionLine = lines.find((l) => /version\s+"[^"]+"/i.test(l)) ?? lines[0];
    return versionLine !== undefined && versionLine.length > 0 ? versionLine : null;
  } catch {
    return null;
  }
}

function readLogTailAndScanText(
  logPath: string,
  fallbackText: string,
): { logTail: string[]; scanText: string } {
  let text = fallbackText;
  if (existsSync(logPath)) {
    try {
      const size = statSync(logPath).size;
      if (size <= LOG_SCAN_MAX_BYTES) {
        text = readFileSync(logPath, "utf8");
      } else {
        // Read head + tail when log exceeds scan cap so both early and late errors are caught.
        const half = Math.floor(LOG_SCAN_MAX_BYTES / 2);
        const fd = openSync(logPath, "r");
        try {
          const headBuf = Buffer.alloc(half);
          const tailBuf = Buffer.alloc(half);
          const headRead = readSync(fd, headBuf, 0, half, 0);
          const tailRead = readSync(fd, tailBuf, 0, half, size - half);
          text =
            headBuf.subarray(0, headRead).toString("utf8") +
            "\n" +
            tailBuf.subarray(0, tailRead).toString("utf8");
        } finally {
          closeSync(fd);
        }
      }
    } catch {
      // Keep fallbackText if log cannot be read.
    }
  }

  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  while (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  const logTail = lines.slice(-LOG_TAIL_LINES);
  return { logTail, scanText: normalized };
}

function hasUnsupportedClassError(text: string): boolean {
  return UNSUPPORTED_CLASS_PATTERNS.some((re) => re.test(text));
}

export function createJavaCoverageAdapter(run: ProcessRunner = runProcess): CoverageAdapter {
  return {
    language: "java",
    async run(input: CoverageAdapterInput): Promise<CoverageAdapterOutput> {
      const { workdir, intake, logPath } = input;
      const cloneRoot = intake.repo.localPath;
      const { kind, command } = intake.buildSystem;
      const timeoutMs = intake.options.buildTimeoutMinutes * 60_000;

      mkdirSync(dirname(logPath), { recursive: true });

      const jdkVersion = await detectJdkVersion(run);

      let argv: string[];
      if (kind === "maven") {
        argv = buildMavenCoverageArgv(command, JACOCO_VERSION);
      } else {
        mkdirSync(workdir, { recursive: true });
        const initScriptPath = resolve(workdir, "jacoco-init.gradle");
        writeFileSync(initScriptPath, buildGradleInitScript(JACOCO_VERSION), "utf8");
        argv = buildGradleCoverageArgv(command, initScriptPath);
      }

      const [spawnCmd, ...spawnArgs] = argv;
      let buildExitCode: number | null = null;
      let buildTimedOut = false;
      let buildDurationMs = 0;
      let buildTruncated = false;
      let combinedOutput = "";
      let spawnErrorMessage: string | undefined;

      const startMs = Date.now();
      try {
        const res = await run(spawnCmd!, spawnArgs, {
          cwd: cloneRoot,
          timeoutMs,
          logFile: logPath,
        });
        buildExitCode = res.exitCode;
        buildTimedOut = res.timedOut;
        buildDurationMs = res.durationMs;
        buildTruncated = res.truncated;
        combinedOutput = `${res.stdout}${res.stderr}`;
      } catch (err: unknown) {
        buildDurationMs = Date.now() - startMs;
        spawnErrorMessage = err instanceof Error ? err.message : String(err);
        combinedOutput = `Failed to spawn build command: ${spawnErrorMessage}\n`;
      }

      // Ensure logPath always exists (e.g. when a test injects a fake runner that doesn't write logFile).
      if (!existsSync(logPath)) {
        writeFileSync(logPath, combinedOutput, "utf8");
      }

      const { logTail, scanText } = readLogTailAndScanText(logPath, combinedOutput);
      const unsupportedClass = hasUnsupportedClassError(scanText);

      const discovered = buildTimedOut
        ? { reports: [] as CoverageReportEntry[], execFiles: [] as string[], invalidReports: [] as string[] }
        : discoverCoverageOutputs(cloneRoot, kind);

      const reasons: string[] = [];

      if (spawnErrorMessage !== undefined) {
        reasons.push(`Build command failed to start: ${spawnErrorMessage}`);
      } else if (buildTimedOut) {
        reasons.push(
          `Build timed out after ${intake.options.buildTimeoutMinutes} minute(s) (${timeoutMs}ms)`,
        );
      } else if (buildExitCode !== 0) {
        reasons.push(`Build failed with exit code ${String(buildExitCode)} (see ${logPath})`);
      }

      if (unsupportedClass) {
        const jdkLabel = jdkVersion ?? "unknown JDK";
        reasons.push(
          `JaCoCo ${JACOCO_VERSION} encountered an unsupported class file version or instrumentation error under JDK (${jdkLabel})`,
        );
      }

      for (const badPath of discovered.invalidReports) {
        reasons.push(`Ignored invalid JaCoCo XML report at "${badPath}" (empty or missing <report> root element)`);
      }

      if (!buildTimedOut && spawnErrorMessage === undefined && buildExitCode === 0 && discovered.reports.length === 0) {
        reasons.push(
          `Build succeeded (exit 0) but produced no JaCoCo XML report (${discovered.execFiles.length} exec file(s) found). A pom.xml or build file overriding the test JVM argLine can prevent the JaCoCo agent from attaching.`,
        );
      }

      if (buildTruncated) {
        reasons.push(`Build output exceeded capture limit and was truncated; full output is in ${logPath}`);
      }

      const mode = discovered.reports.length > 0 ? "jacoco" : "unavailable";
      const status =
        buildExitCode === 0 && !buildTimedOut && discovered.reports.length > 0 && reasons.length === 0
          ? "ok"
          : "degraded";

      const data: CoverageRawData = {
        mode,
        tool: {
          name: "jacoco",
          version: JACOCO_VERSION,
        },
        jdk: {
          versionString: jdkVersion,
        },
        build: {
          kind,
          argv,
          exitCode: buildExitCode,
          timedOut: buildTimedOut,
          durationMs: buildDurationMs,
          truncated: buildTruncated,
          logPath,
          logTail,
        },
        reports: discovered.reports,
        execFiles: discovered.execFiles,
      };

      return { status, reasons, data };
    },
  };
}
