# AGENTS.md — covscout v2 (rebuild) — spec revision 2.1

This file is the spec and the rulebook. Read it fully before every task. If a task conflicts with this file, stop and flag the conflict. Do not resolve it silently.

Revision 2.1 adds: output-capture limits and mandatory timeouts (section 8), test-source exclusion (5.3), workdir/clone ownership rules (section 4), the `--stage` repo rule (section 7), a pinned JaCoCo version (section 3), new regression tests (section 9), and Task 2.1 (section 11).

## 1. What covscout is

A Node.js CLI that analyzes a Git repository and finds the highest-value test coverage gaps: low coverage combined with high git churn, not raw coverage alone. It writes a Markdown report and draft test stubs for the top-ranked gaps.

v1 supports **Java only** (Maven/Gradle, JaCoCo, JUnit 5). The design leaves seams for other languages (section 6) but **nothing else is implemented in v1**.

This is a rebuild. The previous implementation is reference only. Its tests are ported as characterization tests (section 9).

## 2. Stack (frozen)

- Node.js, TypeScript with `strict: true`. TypeScript runs directly via Node type stripping during development. A compiled `dist/` build for a published `bin` is a later task. Do not add it unprompted.
- `zod` for runtime validation of every artifact at read and write.
- Node's built-in test runner.
- Minimal dependencies. Adding any dependency requires flagging it in the task report with a reason.
- Development machine (informational, never hardcode it): Windows 11, JDK 26, Maven 3.9.9. Target repos may use any JDK. The tool must not assume the target's JDK equals the dev machine's.

## 3. Hard bounds (carried over, non-negotiable)

- Default stub cap: **N = 5** (`--top <n>` overrides).
- Generated tests are **JUnit 5 only**. Only style conventions (naming, assertion style, indentation) adapt to the target repo.
- Every generated stub contains the literal marker: `// TODO(covscout): verify expected behavior`
- Churn is bounded to **100 commits / 6 months**. The clone depth must be consistent with the commit cap.
- Ranking formula (intentionally inspectable, do not change without being told): `score = (1 - lineCoverage) × ln(1 + commitCount)`
- Default build timeout: **15 minutes**, overridable with `--build-timeout <minutes>`.
- `--history` appends to `HISTORY.md`, capped at **20 entries**.
- On Windows, `mvn.cmd` / `gradlew.bat` need a shell wrapper to spawn. Timeouts must kill the **whole process tree** (`taskkill /pid <pid> /t /f`), not only the wrapper.
- **Single source of truth for constants** in `src/config/`: `CHURN_MAX_COMMITS`, `CHURN_MAX_MONTHS`, `DEFAULT_TOP`, `DEFAULT_BUILD_TIMEOUT_MINUTES`, `JACOCO_VERSION`, and the process limits in section 8. No other file may hardcode these values. The CLI and every stage import them.
- **JaCoCo version is pinned** in one constant, `JACOCO_VERSION`. Current value: `0.8.15` (the first release that officially supports Java 26). The pinned version must support the class-file version of the target project's JDK. If JaCoCo fails with an unsupported class-file error, report it as a clear degraded or unknown reason that names the JDK and the JaCoCo version. Never produce a silent empty report.
- The temp clone is deleted on success **and** on failure, but only if this run created it (section 4). A failed cleanup is reported, never swallowed.

## 4. Architecture: artifacts, not a chain

The pipeline has 7 stages. Each stage:

1. Reads **only** the artifacts it declares in the table below.
2. Writes **exactly one** artifact (plus files it owns, such as stubs).
3. Never modifies another stage's artifact.
4. Can be run alone: `covscout --stage <name> --workdir <dir>`.

Artifacts live in `<workdir>/artifacts/`. Every artifact is JSON, validated by its zod schema on write and on read. A schema failure stops the run with the artifact name and the failing field. Reading an artifact that does not exist fails with an error naming the artifact and the workdir.

| # | Stage | Reads | Writes |
|---|-------|-------|--------|
| 1 | `intake` | CLI args | `intake.json` |
| 2 | `coverage` | `intake` | `coverage-raw.json` |
| 3 | `units` | `intake`, `coverage-raw` | `units.json` |
| 4 | `churn` | `intake`, `units` | `churn.json` |
| 5 | `rank` | `units`, `churn` | `rank.json` |
| 6 | `stubs` | `intake`, `units`, `rank` | `stubs.json` + stub files |
| 7 | `report` | `intake`, `coverage-raw`, `units`, `churn`, `rank`, `stubs` | `REPORT.md`, `HISTORY.md` (if `--history`) |

Rules:
- A stage that reads an artifact it did not declare is a bug.
- Duplicating a field across artifacts is allowed, but each field has exactly **one owner**. Other stages read it from the owner and never re-derive it.
- Each stage reports its own status in its artifact: `ok`, `degraded` (with reasons) or `failed` (with reason). Downstream stages must handle `degraded` explicitly.

### Workdir and clone ownership

- `intake` clones into `<workdir>/repo`.
- **If `<workdir>/repo` already exists, intake fails** with a reason that names the path. It never deletes, overwrites or reuses pre-existing content.
- Cleanup deletes the clone **only if the current run created it**. A clone that predates the run is never deleted.
- In the full-run path, if the clone was created and **any** stage fails (including `intake` itself failing after the clone step, for example no supported build system), the clone is removed in a `finally` block. A failed deletion is reported.
- In `--stage` mode nothing is deleted.
- Success-path cleanup is handled in Task 9.

## 5. Data model

### 5.1 `unit.id`

Assigned **once**, by the `units` stage, and opaque afterward. Format:

`java:<repo-relative POSIX path>#<qualified name>`

Examples: `java:src/main/java/org/x/Foo.java#org.x.Foo`, `java:src/main/java/org/x/Foo.java#org.x.Foo$Inner`

- Nested and inner classes are separate units with `$` in the qualified name. One file may hold many units, so **never join on file path alone**.
- Paths are normalized to POSIX separators and are relative to the repo root.
- After the `units` stage, no stage parses, compares or builds paths, names or package strings to match units. They join on `id` only.

### 5.2 Coverage is a tri-state, never null

```
Coverage =
  | { status: "measured",   linesCovered, linesTotal, ratio }   // from real tool output
  | { status: "unmeasured", reason }                            // tool ran OK, but this unit has no data
  | { status: "unknown",    reason }                            // coverage run failed/timed out/heuristic-only
```

- `ratio` is computed once, in the `units` stage.
- Rank must **never** let `unmeasured` or `unknown` outrank a `measured` low-coverage unit.
- The report must show unmeasured/unknown units in their **own clearly visible section**. They must not be harder to see or decipher than measured ones.

### 5.3 `TestableUnit` (owned by `units`)

```
TestableUnit {
  id, language: "java", kind: "class" | "function" | "module",
  qualifiedName, sourceFile, packageName: string | null (null = default package; "" is invalid),
  coverage: Coverage,
  methods: [{ name, coverage: Coverage, stubbable: boolean, notStubbableReason? }],
  stubEligible: boolean,        // computed ONCE here; at least one stubbable method
  stubEligibleReason: string
}
```

- `packageName` is parsed once from the coverage report or source and is **never re-derived** later. Stub generation uses this value.
- A method is `stubbable` only if its coverage is `measured` and confirmed zero. Partially covered methods are not stubbable.
- `kind` is `"class"` for all Java units in v1. The field exists so other languages can use other kinds.
- **Only production sources become units.** Anything under the test source sets (for Maven and Gradle: `src/test/`, and by convention `src/integrationTest/` and similar) is excluded. Excluded files are counted in the `units` artifact's `reasons`, so exclusion is visible.

### 5.4 Churn

- `commitCount` is an integer ≥ 0. A real count of 0 stays 0 and is never null.
- Churn is unavailable only if git failed. Then the artifact status is `degraded`/`failed` with a reason, and rank handles it explicitly.
- `churn.json` is keyed by `unit.id`. The file path is read from `units.json`.

### 5.5 Rank

- Rank consumes `stubEligible` and never recomputes it.
- Ranks candidates by score descending. If a stub-ineligible unit would be selected, the next stub-eligible unit replaces it. If the pool cannot fill topN, fall back to ineligible ones. Display order must always match score order.
- Rank prints a NOTE explaining any replacement or fallback.
- Selection uses unit identity (`id`), never the file path.

## 6. Language adapter seams

Exactly three things are language-specific. Everything else is language-blind.

1. **Coverage generation**: build, run tests with coverage, produce raw output, report confidence.
2. **Unit extraction**: raw coverage plus source into `TestableUnit[]`.
3. **Stub rendering**: `TestableUnit` plus repo style into stub file content.

v1 rules:
- One hardcoded Java adapter. **No plugin loader, no registry, no adapter-selection config.**
- Shared stages (`churn`, `rank`, `report`, runner) may not import from the Java adapter.
- A fake adapter in the tests must be able to drive `units → churn → rank → report` end to end. If it cannot, the seam is leaking and the task is not done.

## 7. CLI

```
covscout <repo-url-or-path> [--top <n>] [--build-timeout <minutes>] [--history]
         [--stage <name>] [--workdir <dir>] [--dump]
```

- Flags work in any argument position.
- `<repo>` is **required** for the full run and for `--stage intake`. For any other `--stage`, it is optional, because the repo is read from the workdir's `intake.json`.
- `--workdir` is **required** with `--stage`.
- `--stage <name>` runs one stage from existing artifacts. `--dump` prints that stage's artifact.
- Exit codes: `0` ok, `1` degraded result produced, `2` failed, `64` bad usage.

## 8. Process execution

All spawning of external processes (git, mvn, gradle) goes through **one module**: `src/process/run.ts`.

- Handles Windows `.cmd`/`.bat` spawning, timeout, whole-tree kill, stdout/stderr capture and exit codes.
- Must have tests that spawn a **real** long-running process and verify the timeout and tree kill. Fake runners are allowed in other tests, but they never replace these.
- No other module calls `child_process` directly.
- **Every call passes an explicit timeout.** No external process may run unbounded. Limits live in `src/config/` (section 3). Defaults: quick git commands 60 seconds, clone 10 minutes, builds use `--build-timeout`.
- **Git never prompts.** Every git invocation sets `GIT_TERMINAL_PROMPT=0` (and the runner supports passing environment variables). A repository that needs credentials must fail fast with a clear reason, not hang.
- **Captured output is capped** per stream (default 10 MB, a constant in `src/config/`). Beyond the cap, keep the tail, mark the result `truncated: true`, and never throw or run out of memory. Build commands must stream full output to a log file in the workdir, so large builds are inspectable.
- Any truncation or timeout surfaces in the owning stage's artifact status as `degraded` (or `failed` if the stage cannot continue), with a reason.
- Positional arguments that come from user input are passed after `--` where the tool supports it, so user input can never be parsed as an option.

## 9. Testing rules

- Each stage has **golden-file tests**: a fixture input artifact → expected output artifact.
- Tests for a stage need no network and no real clone of a remote. Local fixture git repos created with real `git init` are fine.
- **Characterization tests**: the previous implementation had 85 passing tests. Port their intent as v2 tests. Each ported test records the old test name in a comment. If one cannot be ported, list it and say why in the task report.
- **Regression tests, one per known past bug**, each named for the bug:
  1. churn clone depth vs commit cap mismatch
  2. `commitCount` 0 collapsing to null
  3. path-join mismatch between coverage and churn
  4. temp clone not deleted on success or failure
  5. unmeasured coverage outranking confirmed low coverage
  6. stub generation using a re-derived wrong package name
  7. stub filename collisions
  8. history "stubs written" count wrong
  9. top-ranked class yielding zero stubs
  10. fallback selection displayed out of score order
  11. multiple classes per file causing over-selection (e.g. `Foo` and `Foo$Inner`)
  12. timeout killing only the shell wrapper on Windows
  13. the same class stubbed many times on large repos
  14. `main()` / CLI flag parsing having no tests
  15. intake run twice into the same workdir (existing clone must be refused, never deleted)
  16. git hanging on a credential prompt (must fail fast)
  17. clone left behind when intake fails after cloning in a full run
  18. test-source classes appearing as coverage gaps
- All tests green before a task is reported complete.

## 10. Process rules for the agent

1. **Respect scope literally.** Do only what the task says. If something adjacent looks wrong, report it and do not fix it.
2. **Show real command output**, not descriptions of it. Paste the actual test run and the actual stage output.
3. **Name dropped behavior before deleting it.** If a change removes any behavior, list it first and wait for confirmation.
4. **A failure that repeats across 3 or more inputs is a tool or environment signal.** Stop and report it. Do not special-case around it.
5. **No silent fallbacks.** Any fallback, default or degraded mode must be visible in the artifact status and the report.
6. **No untyped passing.** No `any`, no unvalidated JSON, no null that means "missing".
7. **One stage per task.** Do not start a later stage until the earlier stage's tests are green and reported.
8. **Do not edit files outside the task's listed scope.** If the task seems to need that, flag it.
9. **Every task report contains**: files changed, tests added, real test output, every config or dependency change (including unrequested ones), deviations from this spec, and open questions. "Deviations: None" is only acceptable if it is true.
10. **Never delete anything you did not create in this run.**

## 11. Build order

- **Task 0** (done): project skeleton, tsconfig, zod, test runner, `src/process/run.ts` with real-process tests.
- **Task 1** (done): artifact framework, stage registry with access control, CLI skeleton, shared types.
- **Task 2** (built): `intake` stage.
- **Task 2.1**: intake hardening. Refuse an existing `<workdir>/repo`; explicit timeouts and `GIT_TERMINAL_PROMPT=0` on every git call (extend `runProcess` minimally to accept `env` if it does not); `--` before user-supplied positionals; defaults imported from `src/config/`; full-run cleanup also when intake fails after cloning, only for a clone this run created; output-cap support in `runProcess`.
- **Task 3**: `coverage` stage (Java adapter: Maven/Gradle, JaCoCo at the pinned version, heuristic fallback).
- **Task 4**: `units` stage (Java adapter: parsing, `unit.id`, tri-state, `stubEligible`, test-source exclusion).
- **Task 5**: `churn` stage.
- **Task 6**: `rank` stage.
- **Task 7**: `stubs` stage (Java adapter, JUnit 5 rendering).
- **Task 8**: `report` stage, `--history`.
- **Task 9**: end-to-end run on a small real repo, success-path cleanup, plus the fake-adapter seam test.

Only after Task 9 is green does a second language get planned.

## 12. Out of scope for v1

Other languages, plugin loading, a web UI, auto-opening PRs, network services, nested-module build detection, and any non-JUnit-5 test framework.
