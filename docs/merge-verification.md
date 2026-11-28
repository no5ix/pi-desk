# Merge Verification Policy

The goal is to preserve regression protection without paying for redundant full-suite runs on every branch merge. This policy governs local/agent-assisted merges; CI remains an independent required gate.

## Choose a verification level

### Level 1 — Routine

Use for isolated fixes and changes with a narrow dependency surface.
1. Review the source-to-target diff and conflict resolution.
2. Run tests directly covering changed behavior and any directly affected callers.
3. Run typecheck or lint when the changed files or project policy require them.
4. Do not run a full target-baseline suite or full unit suite by default.

### Level 2 — Significant

Use when changes cross multiple modules but do not alter shared runtime, persistence, dependency resolution, public APIs, or broad application behavior.
1. Run focused tests for each affected area.
2. Run lint and typecheck.
3. Run the full unit suite once against the final merged tree.
4. Run relevant integration tests.

### Level 3 — High risk

Use for broad integrations, dependency/SDK upgrades, shared runtime or session lifecycle changes, persistence/schema changes, security-sensitive changes, and large cross-cutting refactors.
1. Establish the target baseline from an existing CI run or a recorded local report whenever possible.
2. Run the full unit suite once against the final merged tree.
3. Run relevant integration/E2E/build checks based on the changed surface.
4. Compare failures against the target baseline and classify each failure.

For a large merge, a full baseline run may be justified when no trustworthy baseline exists. It is not an automatic prerequisite for every merge.

## Baseline evidence and reuse

A baseline report is reusable only when all of these match:
- Exact target commit SHA.
- Node.js version.
- Dependency lockfile hash (package-lock.json).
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

Do not rerun a baseline merely to reproduce already documented failures. Rerun it when no matching evidence exists, when the baseline has become stale, or when independent reproduction is needed to distinguish a regression from a pre-existing failure.

## Failure classification

Compare the final merged result with the matching target baseline:
- **New regression:** baseline passed, merged result failed.
- **Pre-existing failure:** baseline and merged result fail in the same test.
- **Fixed failure:** baseline failed, merged result passed.
- **Environment/flaky failure:** failure is not reproducible or depends on platform/timing.
- **Infrastructure failure:** runner, dependency installation, network, or resource failure prevented a valid test result.

Do not treat a matching test name alone as definitive proof that a failure is pre-existing; compare the assertion/error and relevant execution context.

## Execution efficiency

- Run independent lint, typecheck, and focused test commands concurrently only when CPU/memory/disk capacity permits.
- Do not launch baseline and merged full suites concurrently on the same constrained machine.
- Do not run the same suite twice for the same commit and environment without a documented reason.
- Start with the narrowest meaningful test selection, then expand based on the actual change surface and failures.
- Keep CI as an independent verification gate. Local test selection does not authorize bypassing required CI checks.
- Never delete, weaken, or skip relevant tests just to reduce elapsed time.

## Merge completion report

Report:
- Source and target commit SHAs.
- Selected level and why.
- Focused/full checks actually executed and their results.
- Baseline evidence reused, or why a fresh baseline was necessary.
- New regressions separately from pre-existing failures.
- Checks not run and the reason.

Never report a check as passing unless it actually ran and passed.