import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { CoverageRawData } from "../../src/adapters/types.ts";
import { defaultArtifactRegistry, readArtifact } from "../../src/artifacts/store.ts";
import { TOOL_PROBE_TIMEOUT_MS } from "../../src/config/limits.ts";
import { runProcess } from "../../src/process/run.ts";
import { runCoverageStage } from "../../src/stages/coverage.ts";
import { runIntakeStage, type IntakeData } from "../../src/stages/intake.ts";
import { createStageContext } from "../../src/stages/registry.ts";

const INTEGRATION_ENABLED = process.env["COVSCOUT_INTEGRATION"] === "1";

function rmTree(path: string): void {
  rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

async function isToolInstalled(command: string, args: readonly string[]): Promise<boolean> {
  try {
    const res = await runProcess(command, args, { timeoutMs: TOOL_PROBE_TIMEOUT_MS });
    return !res.timedOut && res.exitCode === 0;
  } catch {
    return false;
  }
}

function skipExplicitly(t: TestContext, label: string, reason: string): void {
  console.log(`SKIPPED: ${label} (${reason})`);
  t.skip(reason);
}

async function createGitRepo(files: Record<string, string>): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "covscout-cov-int-repo-"));
  for (const [relPath, content] of Object.entries(files)) {
    const abs = join(dir, relPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  const git = async (args: readonly string[]) => {
    const res = await runProcess("git", ["-C", dir, ...args], {
      timeoutMs: TOOL_PROBE_TIMEOUT_MS,
      env: { GIT_TERMINAL_PROMPT: "0" },
    });
    if (res.exitCode !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
    }
  };
  await git(["init", "-b", "main"]);
  await git(["config", "user.email", "test@example.com"]);
  await git(["config", "user.name", "Test User"]);
  await git(["add", "-A"]);
  await git(["commit", "-m", "initial fixture"]);
  return dir;
}

const CALCULATOR_JAVA = `package com.example;

public class Calculator {
    public int add(int a, int b) {
        return a + b;
    }

    public int subtract(int a, int b) {
        return a - b;
    }
}
`;

const CALCULATOR_TEST_JAVA = `package com.example;

import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.assertEquals;

class CalculatorTest {
    @Test
    void addsTwoNumbers() {
        assertEquals(5, new Calculator().add(2, 3));
    }
}
`;

function makeMavenPom(extraSurefireConfig = ""): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 http://maven.apache.org/xsd/maven-4.0.0.xsd">
  <modelVersion>4.0.0</modelVersion>
  <groupId>com.example</groupId>
  <artifactId>covscout-fixture</artifactId>
  <version>1.0.0</version>
  <properties>
    <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
  </properties>
  <dependencies>
    <dependency>
      <groupId>org.junit.jupiter</groupId>
      <artifactId>junit-jupiter</artifactId>
      <version>5.11.4</version>
      <scope>test</scope>
    </dependency>
  </dependencies>
  <build>
    <plugins>
      <plugin>
        <groupId>org.apache.maven.plugins</groupId>
        <artifactId>maven-compiler-plugin</artifactId>
        <version>3.14.1</version>
      </plugin>
      <plugin>
        <groupId>org.apache.maven.plugins</groupId>
        <artifactId>maven-surefire-plugin</artifactId>
        <version>3.5.3</version>
        ${extraSurefireConfig}
      </plugin>
    </plugins>
  </build>
</project>
`;
}

describe("coverage stage integration (COVSCOUT_INTEGRATION=1)", () => {
  it("Maven fixture: intake -> coverage produces ok artifact with XML containing fixture class", async (t) => {
    const label = "Maven coverage integration";
    if (!INTEGRATION_ENABLED) {
      skipExplicitly(t, label, "COVSCOUT_INTEGRATION is not set to 1");
      return;
    }
    const mvnCmd = process.platform === "win32" ? "mvn.cmd" : "mvn";
    if (!(await isToolInstalled(mvnCmd, ["-version"]))) {
      skipExplicitly(t, label, `${mvnCmd} is not installed`);
      return;
    }

    const repo = await createGitRepo({
      "pom.xml": makeMavenPom(),
      "src/main/java/com/example/Calculator.java": CALCULATOR_JAVA,
      "src/test/java/com/example/CalculatorTest.java": CALCULATOR_TEST_JAVA,
    });
    const workdir = mkdtempSync(join(tmpdir(), "covscout-int-mvn-"));

    try {
      const intakeCtx = createStageContext("intake", workdir, defaultArtifactRegistry, {
        repoInput: repo,
        options: { top: 5, buildTimeoutMinutes: 5, history: false },
      });
      const intakeRes = await runIntakeStage(intakeCtx);
      assert.equal(intakeRes.status, "ok");

      const covCtx = createStageContext("coverage", workdir, defaultArtifactRegistry);
      const covRes = await runCoverageStage(covCtx);
      assert.equal(covRes.status, "ok", `expected ok coverage, got reasons=${JSON.stringify(covRes.reasons)}`);

      const intakeEnv = readArtifact<IntakeData>(workdir, "intake");
      assert.equal(intakeEnv.status, "ok");

      const covEnv = readArtifact<CoverageRawData>(workdir, "coverage-raw");
      assert.equal(covEnv.status, "ok");
      assert.equal(covEnv.data.mode, "jacoco");
      assert.ok(covEnv.data.reports.length >= 1);

      const firstReport = covEnv.data.reports[0]!;
      const xmlAbsPath = join(intakeEnv.data.repo.localPath, firstReport.path);
      assert.equal(existsSync(xmlAbsPath), true, `expected JaCoCo XML at ${xmlAbsPath}`);
      const xmlContent = readFileSync(xmlAbsPath, "utf8");
      assert.ok(xmlContent.includes("com/example/Calculator"), "XML report must contain fixture class name");
    } finally {
      rmTree(repo);
      rmTree(workdir);
    }
  });

  it("Maven fixture with surefire argLine overriding @{argLine}: degraded with argLine reason", async (t) => {
    const label = "Maven surefire argLine override integration";
    if (!INTEGRATION_ENABLED) {
      skipExplicitly(t, label, "COVSCOUT_INTEGRATION is not set to 1");
      return;
    }
    const mvnCmd = process.platform === "win32" ? "mvn.cmd" : "mvn";
    if (!(await isToolInstalled(mvnCmd, ["-version"]))) {
      skipExplicitly(t, label, `${mvnCmd} is not installed`);
      return;
    }

    const repo = await createGitRepo({
      "pom.xml": makeMavenPom("<configuration><argLine>-Xmx128m</argLine></configuration>"),
      "src/main/java/com/example/Calculator.java": CALCULATOR_JAVA,
      "src/test/java/com/example/CalculatorTest.java": CALCULATOR_TEST_JAVA,
    });
    const workdir = mkdtempSync(join(tmpdir(), "covscout-int-argline-"));

    try {
      const intakeCtx = createStageContext("intake", workdir, defaultArtifactRegistry, {
        repoInput: repo,
        options: { top: 5, buildTimeoutMinutes: 5, history: false },
      });
      const intakeRes = await runIntakeStage(intakeCtx);
      assert.equal(intakeRes.status, "ok");

      const covCtx = createStageContext("coverage", workdir, defaultArtifactRegistry);
      const covRes = await runCoverageStage(covCtx);
      assert.equal(covRes.status, "degraded");
      assert.ok(
        covRes.reasons.some((r) => /argLine/i.test(r)),
        `expected argLine reason, got ${JSON.stringify(covRes.reasons)}`,
      );

      const covEnv = readArtifact<CoverageRawData>(workdir, "coverage-raw");
      assert.equal(covEnv.status, "degraded");
      assert.equal(covEnv.data.mode, "unavailable");
    } finally {
      rmTree(repo);
      rmTree(workdir);
    }
  });

  it("Gradle fixture: intake -> coverage produces ok artifact (skipped if gradle not installed)", async (t) => {
    const label = "Gradle coverage integration";
    if (!INTEGRATION_ENABLED) {
      skipExplicitly(t, label, "COVSCOUT_INTEGRATION is not set to 1");
      return;
    }
    const gradleCmd = process.platform === "win32" ? "gradle.bat" : "gradle";
    if (!(await isToolInstalled(gradleCmd, ["--version"]))) {
      skipExplicitly(t, label, `${gradleCmd} is not installed`);
      return;
    }

    const repo = await createGitRepo({
      "settings.gradle": "rootProject.name = 'covscout-gradle-fixture'\n",
      "build.gradle": [
        "plugins { id 'java' }",
        "repositories { mavenCentral() }",
        "dependencies { testImplementation 'org.junit.jupiter:junit-jupiter:5.11.4' }",
        "test { useJUnitPlatform() }",
        "",
      ].join("\n"),
      "src/main/java/com/example/Calculator.java": CALCULATOR_JAVA,
      "src/test/java/com/example/CalculatorTest.java": CALCULATOR_TEST_JAVA,
    });
    const workdir = mkdtempSync(join(tmpdir(), "covscout-int-gradle-"));

    try {
      const intakeCtx = createStageContext("intake", workdir, defaultArtifactRegistry, {
        repoInput: repo,
        options: { top: 5, buildTimeoutMinutes: 5, history: false },
      });
      const intakeRes = await runIntakeStage(intakeCtx);
      assert.equal(intakeRes.status, "ok");

      const covCtx = createStageContext("coverage", workdir, defaultArtifactRegistry);
      const covRes = await runCoverageStage(covCtx);
      assert.equal(covRes.status, "ok");

      const covEnv = readArtifact<CoverageRawData>(workdir, "coverage-raw");
      assert.equal(covEnv.status, "ok");
      assert.equal(covEnv.data.mode, "jacoco");
      assert.ok(covEnv.data.reports.length >= 1);
    } finally {
      rmTree(repo);
      rmTree(workdir);
    }
  });
});
