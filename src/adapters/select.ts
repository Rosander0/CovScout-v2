import type { ProcessRunner } from "../process/run.ts";
import { createJavaCoverageAdapter } from "./java/coverage.ts";
import type { CoverageAdapter } from "./types.ts";

export function selectCoverageAdapter(
  language: string,
  run?: ProcessRunner,
): CoverageAdapter {
  if (language === "java") {
    return createJavaCoverageAdapter(run);
  }
  throw new Error(`Unsupported language for coverage stage: "${language}"`);
}
