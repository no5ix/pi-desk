# Merge Verification Policy

The goal is to preserve regression protection while keeping routine local work fast. Verification must be proportional to the actual change risk, not the size of the repository or the number of files in the diff. This policy governs local/agent-assisted work; CI remains an independent gate.

## Choose the lowest sufficient verification level

### Level 0 — Trivial

Use for text, labels, icons, CSS, spacing, and isolated visual/presentation changes that do not alter behavior.

1. Review the diff for correctness and unintended changes.
2. Perform a focused visual/manual check when the rendered result matters.
3. Do not run unit tests, repository-wide lint, typecheck, or the full suite by default.
4. If the change unexpectedly affects behavior or executable code, reclassify it.

### Level 1 — Routine

Use for isolated bug fixes, one component, one helper, a narrow behavior change, or a small change with a clear dependency surface.

1. Run the directly relevant test file(s) or the smallest meaningful test selection.
2. Include directly affected callers only when the change can affect them.
3. Run typecheck or lint only when the changed code makes those checks useful or project/CI policy explicitly requires them.
4. Do not run the full unit suite or a fresh target-baseline suite.

### Level 2 — Significant

Use when a feature spans multiple related modules, shared state, or an API boundary, but does not change a foundational runtime, persistence contract, security boundary, dependency graph, or broad application lifecycle.

1. Run focused tests covering each affected area and relevant callers.
2. Run relevant typecheck and lint checks.
3. Run integration/E2E checks for the specific user-visible or cross-module behavior when practical.
4. A full unit suite is **not automatic** at this level. Run it only when the actual change has broad regression potential that focused coverage cannot reasonably address; record the concrete reason.

### Level 3 — High risk

Use for architecture changes, shared runtime/session lifecycle, persistence or schema changes, authentication/security boundaries, dependency/SDK upgrades, broad cross-cutting refactors, or large integrations whose behavior cannot be adequately covered by focused tests.

1. Prefer an existing trustworthy CI result or matching baseline report.
2. Run the full unit suite once against the final tree when the local environment can execute it reliably.
3. Run only the integration/E2E/build checks relevant to the changed surface.
4. Compare failures against a matching baseline and classify them.
5. If local execution is too slow or resource-intensive, use CI for the comprehensive run rather than repeatedly consuming local time.

A task touching multiple files or modules is not automatically Level 2 or Level 3. A large repository does not raise the level of a small task. When uncertain, choose the lowest level that still provides meaningful coverage and explain the risk-based decision briefly.

## Fast test selection

- Inspect the diff, changed behavior, direct imports/callers, and nearby tests.
- Select the smallest test files or test-name patterns that exercise the changed behavior.
- Expand the selection only when affected dependencies, uncovered edge cases, or test failures justify it.
- Prefer direct Node test-runner invocation for focused files, for example:

      node --experimental-strip-types --test lib/example.test.mjs

- Keep `npm test` as the full repository unit suite; do not use it as the default command for every task.
- Do not run repository-wide lint/typecheck for changes that cannot affect the corresponding source or types.
- Never delete, weaken, or skip relevant tests just to reduce elapsed time.

## Timeouts, hangs, and retries

- Use a short, explicit execution budget for focused checks (normally up to 5 minutes); use the runner/orchestrator's timeout facility rather than assuming a platform-specific shell utility exists.
- For a full local suite, use a bounded budget appropriate to the machine (normally 20 minutes). A timeout is a diagnostic result, not permission to immediately launch a longer duplicate run.
- When a test command times out or produces no useful output, inspect its exit status, process state, captured output, reporter configuration, and last completed test before taking further action.
- Do not infer that piping through `tail` necessarily caused buffering or an empty log; verify the actual command and process behavior.
- Never automatically rerun the same full suite with a longer timeout. Retry only after identifying a concrete invocation, environment, or transient failure and recording why the retry is likely to add information.
- Do not run baseline and merged full suites concurrently on a constrained machine.

## Baseline evidence and reuse

A baseline report is reusable only when all of these match:

- Exact target commit SHA.
- Node.js version.
- Dependency lockfile hash (`package-lock.json`).
- Exact test command and relevant test configuration.
- Relevant environment/platform assumptions.

Record at least:

    target_sha:
    node_version:
    lockfile_sha256:
    test_command:
    platform:
    result: pass | fail
    report_location:
    completed_at:

Use the newest trustworthy matching result. If the target branch advances, the lockfile changes, the runtime/test command changes, or the environment is materially different, invalidate the cached result.

Do not rerun a baseline merely to reproduce documented failures. A fresh full baseline is justified only for a high-risk comparison when no matching evidence exists, the baseline is stale, or independent reproduction is necessary to classify a suspected regression. Routine tasks do not need a baseline run.

## Failure classification

When a baseline comparison is warranted:

- **New regression:** baseline passed, merged result failed.
- **Pre-existing failure:** baseline and merged result fail in the same test with materially equivalent errors/context.
- **Fixed failure:** baseline failed, merged result passed.
- **Environment/flaky failure:** failure is not reproducible or depends on platform/timing.
- **Infrastructure failure:** runner, dependency installation, network, or resource failure prevented a valid test result.

Do not treat a matching test name alone as definitive proof that a failure is pre-existing; compare the assertion/error and relevant execution context.

## Execution efficiency

- Run independent lint, typecheck, and focused test commands concurrently only when CPU/memory/disk capacity permits.
- Do not run duplicate suites or baseline and merged full suites concurrently on the same constrained machine.
- Do not run the same suite twice for the same commit and environment without a documented reason.
- Start with the narrowest meaningful test selection, then expand based on the actual change surface and failures.
- Keep CI as an independent verification gate. Local test selection does not authorize bypassing required CI checks.
- A CI failure must be reported honestly; local focused checks do not turn a failed required CI check into a pass.

## Task documentation overhead

- Do not create `PLAN.md`, `PROGRESS.md`, `DECISIONS.md`, or `BLOCKERS.md` for a routine task that can be completed in one focused implementation pass.
- Use those files for genuinely multi-stage work, broad integrations, cross-cutting refactors, or tasks with multiple independent deliverables/blockers.
- For small tasks, keep acceptance criteria and verification notes in the task/conversation and finish without ceremonial progress updates.

## Merge completion report

For merges and Level 3 work, report:

- Source and target commit SHAs.
- Selected level and why.
- Focused/full checks actually executed and their results.
- Baseline evidence reused, or why a fresh baseline was necessary.
- New regressions separately from pre-existing failures.
- Checks not run and the reason.

For routine tasks, provide a concise summary of changes and relevant checks. Never report a check as passing unless it actually ran and passed.
