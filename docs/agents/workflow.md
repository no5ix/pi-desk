# Agent workflow and repository operating rules

These rules apply to Pi and other coding agents working in this fork. `AGENTS.md` is the short entry point; this document holds the repeatable workflow.

## Autonomous task execution

Treat the user's request as an assignment to finish, not an invitation to stop after analysis. Make ordinary implementation decisions independently. Do not ask for approval on routine choices, and do not stop because context is low or one subtask is blocked. Checkpoint, compact, resume, and complete independent work while recording the blocker precisely.

For any multi-step task, establish:
- The requested outcome and explicit exclusions.
- The exact base branch/ref and starting commit SHA.
- Acceptance criteria that can be demonstrated.
- Relevant files, tests, runtime behavior, and dependencies.
- A verification plan and a clear definition of done.

Keep `PLAN.md`, `PROGRESS.md`, `DECISIONS.md`, and `BLOCKERS.md` specific to the current branch/task. Do not duplicate unrelated task plans from another branch. Preserve history, but mark inherited, stale, or superseded notes as such. Update progress at meaningful milestones and record evidence, not optimistic status labels.

## Implementation is not verification

Track implementation and verification separately. A feature can be implemented but not verified. Mark an acceptance criterion complete only after the relevant test or direct runtime check passes.

Use this sequence:
1. Inspect current behavior and relevant tests before editing.
2. Establish a baseline when practical, using the base commit or CI evidence.
3. Implement the smallest coherent change.
4. Add or update regression tests for the behavior and edge cases.
5. Run focused tests, then the relevant type/lint/integration/build/E2E checks. Never run the full test suite at any level: CI is the whole-tree gate, and this project needs no local whole-tree run (`docs/merge-verification.md`).
6. Compare failures against the baseline. Do not attribute an existing failure to the new branch, and do not hide a new regression as a baseline failure.
7. Review the full diff and repeat relevant checks after fixes.
8. Stop every process this task started: the web server, then the Pi SDK runtime it started — never
   one it adopted ([Started processes are part of the task](#started-processes-are-part-of-the-task)).
9. Record commands, exact outcomes, and any unverified criteria.

A test that could not run is not a passing test. If the environment blocks one check, try an alternative and state the remaining uncertainty. Never delete or weaken an assertion merely to obtain a green run.

**Pre-existing failures are fixed, not reported.** A baseline classification explains a failure; it does not excuse one. Every pre-existing failure an agent meets on the checks it runs is fixed before the task is reported done: verify it reproduces on the base state, fix it in the task commit when it sits on the task surface and in its own commit when it does not, and name it in the final report. A check that cannot run at all is recorded with its exact command and exit evidence; a failure that can run is never left standing for the next agent.

## Blocked work must not stop execution

When a command, tool, dependency, test, or implementation path fails:
- Capture the exact error and the step that failed.
- Try a different safe method or implementation.
- Complete all work that does not depend on the blocker.
- Keep the unresolved item in `BLOCKERS.md`, including what was attempted and what would unblock it.
- Ask the user only when an actual product decision, credential, permission, or other external action is indispensable.

A blocked verification step does not prevent documentation, independent implementation, code review, or other tests from being completed.

## Subagent selection

Use the built-in profiles for distinct roles:
- `explore`: read-only repository inspection and evidence gathering.
- `plan`: read-only architecture and implementation planning.
- `general-purpose`: focused implementation or investigation.
- `background-task`: long-running shell work that should continue independently while the parent agent proceeds.

The `background-task` profile is intentionally constrained: it uses the parent model, medium thinking, at most 15 turns, no inherited parent context, no skills/extensions, and only `read`, `bash`, `grep`, `find`, and `ls`. It cannot edit or write project files. Use it for build/test/benchmark/watch processes and other shell jobs, not for implementation. The host may keep a process alive after the parent turn finishes, but prompt wording does not guarantee survival across a server crash, application quit, or machine restart; verify the actual task status and exit code.

Delegate bounded work with clear inputs, outputs, acceptance criteria, and file ownership. Avoid multiple agents editing the same files concurrently. The parent remains responsible for integrating results, running verification, reviewing the diff, and reporting completion.

## Code navigation with CodeGraph

The agent environment ships the CodeGraph CLI (`codegraph`, on PATH) and the `codegraph_*` tools (the `@vndv/pi-codegraph` plugin, the plugin list in `README.md`). **Every agent builds the index for the checkout it works in and looks code up through that index** — this is part of step 1 of the implementation sequence ("inspect current behavior and relevant tests before editing"):

1. **Build the index before the first code search.** Ask `codegraph status` (tool) or `codegraph status` for the checkout: no `.codegraph/` directory means run `codegraph init` there, which creates it and builds the initial index. The directory is gitignored — never commit it. After a branch switch, a merge, or bulk edits, refresh with `codegraph sync` (incremental) or `codegraph index` (full rebuild) before trusting results. An unindexed checkout is a build step, not a reason to fall back to grep.
2. **Look code up through the index** before grep/read:
   - Architecture and "how does this area work": `codegraph_explore` — source for several related symbols, grouped by file.
   - "Where is X": `codegraph_search` by symbol name, then `codegraph_node` for one known symbol with its callers and callees trail.
   - Call flow and change radius: `codegraph_callers` (who calls this) and `codegraph_callees` (what it calls); `codegraph_impact` for the radius a change reaches. Read the impact before editing a shared symbol, and use the named call sites to pick the focused tests the change must cover.
   - Project layout: `codegraph_files`. Index health: `codegraph_status`.
3. `grep`/`read` are the last tool, for literal text (log strings, config keys, doc prose, generated code) and non-code files, and for the literal constants and generated names symbol search can miss — with a fresh index, not as the default navigation. CodeGraph ranking includes file recency, not semantic relevance, and it describes the code, not its behavior: read the source it names before relying on it, and keep tests and direct runtime checks as the verification. A CodeGraph answer is never proof of runtime behavior.

## Pi SDK and extension compatibility

Do not upgrade Pi packages merely because a newer version exists. Inspect the upstream GitHub commits, release notes, changelog, and relevant source changes; identify the concrete bug or capability the upgrade addresses. Check every installed `@earendil-works/*` package and the SDK's directly related packages as a compatible set.

This repository pins Pi packages exactly. Preserve the exact-version policy and existing `overrides` that bind `pi-background-tasks` to this app's Pi packages. Verify the installed tree with `npm run check:deps`, then run the focused integration tests for AgentSession lifecycle, compaction, streaming/events, background tasks, abort behavior, and extension APIs. An upgrade is the Level 3 case whose whole-tree run belongs to CI: never run the full test suite locally to cover it — read CI's result for the upgrade commit, and say what stays unverified when CI has not produced it. Treat the Pi CLI/TUI behavior and public SDK contracts as the compatibility reference; do not invent fork-only extension API options to paper over UI differences.

At the current base commit, the Pi package family is pinned to 1.8.0. This is a baseline fact, not a permanent target: future upgrades must be justified by inspected changes and tests, not by this document's version number. The 1.8.0 move is recorded here because it changed two APIs pi-desk builds on: `SessionManager.open(path)` without a `sessionDir` now sends a new session to the cwd's default directory (the sidebar's Fork names the source's folder; sessions.md), and a session file can name a folder pi has not created yet (`persistChildSession()` makes it; subagents.md). `getShellConfig()`'s Windows `commandTransport: "env"` change is not on pi-desk's path - no launcher, runtime or tool spawns the shell from it.

## Worktree-aware development

Each linked Git worktree is a separate checkout and may run its own development server. Every launcher (`npm run dev`, `npm run web`, `npm start`, the LAN scripts, the published `pi-web`) resolves one port sequentially: it tries 30141 and walks up to the first free port, so the checkout that started first keeps 30141 and the next takes 30142. A checkout with no `npm ci` yet stops with one line that names the fix; a port the developer named (`-p`, `-port`, `--port`, `PI_WEB_PORT`) is used as asked and an occupied one fails loudly.

Port precedence:
1. CLI `--port` / `-p`.
2. `PI_WEB_PORT` (recommended explicit override).
3. `PORT` (compatibility fallback).
4. Automatic worktree-aware allocation.

Use the port printed by the launcher. Do not assume every worktree uses 30141. E2E harnesses may intentionally request an ephemeral port because they start an isolated server and should not contend with a developer's long-running server.

## Started processes are part of the task

**A task that started a process is not finished until that process is stopped.** An agent that verifies behavior in a running app routinely leaves three things behind, because they do not die together:

```
the agent's shell / bg_run task
  └─ the web process (`next dev`, `next start`)        ← dies with the task's own kill
        └─ (nothing)                                   ← the runtime is NOT in this process group
<stateDir>/runtime-<key>.log  +  runtime process        ← detached: survives every one of them
```

Every launcher starts the web process and makes sure one runtime exists for the checkout, spawning it `detached`. A detached runtime receives no signal from Ctrl-C, a `next dev` exit, an HMR restart, a Next config restart, `next build`, a killed background task, or a closed shell. Nothing in the app stops it on purpose: the runtime owns the live `AgentSession` instances, MCP children, and extensions, and it is designed to outlive the web process. That design is what makes an agent's cleanup an explicit act rather than a side effect of stopping the server.

End the task in this order:

1. Stop the server this task started: `bg_kill` for a `bg_run` task, SIGTERM for a shell the task launched. Confirm the port is free with `lsof -nP -iTCP:<port> -sTCP:LISTEN`.
2. Read the launcher's own line, because it names the runtime the task owns — the launcher prints exactly one of:
   - `Pi SDK runtime: started (pid …)` — this task created it, so this task stops it.
   - `Pi SDK runtime: adopted the runtime already running for this checkout (pid …)` — it belongs to the user (or to another checkout's owner). Do not stop it: it serves the conversations the user has open, and the launchers, `npm run ci:safe`, and the runtime's own install guard all deliberately leave it alive.
3. Stop the runtime the task started: `npm run runtime:stop` (`npm run dev:stop` is the same command; `node bin/runtime.mjs stop` is the tool beneath both). It asks that checkout's runtime over its own socket with its token, so sessions are flushed and closed and MCP children stop, in the runtime's own words, and it removes its own record.
4. Verify, and put the outcome in the report: `npm run runtime:status` prints `Pi SDK runtime: not running (…)` for a stopped checkout, and names the pid, sessions, and MCP children for one still running. The report says what was stopped and what was deliberately left running, with the reason.

What is never cleanup: `pkill`/`killall` by name, `rm` of an endpoint record, `unlink` of a socket, a kill of a pid found by scanning. Only the supervisor stops a runtime, only its own checkout's, and a socket a live listener answers is never removed — deleting an address strands the clients connected to a working runtime and can put two runtimes on one machine (`docs/agents/runtime.md`).

Teardown is not reserved for a finished task. Blocked work must not stop execution, and it must not leave processes running either: when a task stops early, on a blocker, on context pressure, or on a hand-off, stop the server and the runtime this task started first, then report the blocker. A stopped task that left a server bound to a port and a runtime holding sessions has cost the user machine-wide cleanup, and the next checkout's launcher starts on the next port while the leak keeps running.

The E2E harness is not an exception to reading your own process list, but it is not the leak either: `node e2e/run.mjs` spawns its own isolated `next dev`/`next start` and SIGTERMs it in its own `finally`, and it starts no runtime. A long E2E run in a `bg_run` task still needs that task stopped when the harness is done.

## Fork maintenance and upstream intake

This repository is a fork of `agegr/pi-web`, with fork-specific product decisions, file moves, security boundaries, and UI. Do not routinely merge or rebase upstream. The user selects the PRs/commits to backport, or explicitly requests a review of candidates.

For each selected change:
- Inspect the entire PR/commit and its dependencies, not only its title.
- Backport only the selected behavior and the minimum required dependencies.
- Preserve fork-specific behavior and rejected upstream product decisions.
- Check `scripts/fork-ownership.json`, `components/fork-extractions.test.mjs`, the relevant `docs/agents/fork-*.md`, and the existing merge history before touching fork-owned areas.
- Run the relevant fork-specific tests and review the complete diff after the backport.
- Record the source PR/commit, adopted scope, declined scope, and compatibility decisions.

A clean merge or passing upstream CI is not proof of a correct fork integration. Never delete a fork regression assertion just to make a merge pass.

## Commit, push, and final report

Commit only verified, task-owned changes. Never stage unrelated files or force-push a branch you did not create. Push the requested branch and verify its remote head.

Before the final report, stop every process this task started — the web server, then the Pi SDK runtime it started, never one it adopted — and state the outcome in the report ([Started processes are part of the task](#started-processes-are-part-of-the-task)).

The final report must distinguish verified results, implemented-but-unverified work, baseline failures, and unresolved blockers. For every commit, include the complete subject, full SHA, timestamp with timezone, and every changed file, reading those values from Git. State explicitly if anything remains uncommitted or was not pushed.
