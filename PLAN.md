# Supervisor recovery — generic dual-instance Background Tasks

Target branch: wt/plugin-both-side
Recovery base: ba5f0d71ed09651c9552074fbed59f79243e7391
Scope: preserve the existing panel, notifications, and worker bridge while making host API entrypoints host-owned and preserving task state across worker replacement.

Acceptance criteria:
- [x] Generic discovery and logical identity drive host/session ownership; no plugin-name routing special cases.
- [x] Host-owned tools, commands, shortcuts, events, and custom UI use the parent registry with real parent context.
- [x] Worker-owned entrypoints retain the existing routed EventBus bridge.
- [x] Worker replacement, session isolation, stale-owner cleanup, and generic plugin regressions have focused coverage.
- [ ] Real nested Seatbelt invocation remains environmentally blocked; see BLOCKERS.md.

The inherited mission below is historical and superseded by this recovery scope.

---

# Plugin dual-instance architecture — wt/plugin-both-side

Base: `b56c90b90` (branch `wt/plugin-both-side`). Scope: generic discovery/loading of app-bundled and configured extensions in independent host and per-session worker instances; remove plugin-specific path exceptions; preserve Seatbelt and host execution boundaries.

Acceptance criteria:
- [x] Generic SDK discovery includes bundled plugins without plugin-name exceptions.
- [x] Worker and host registrations normalize SDK shapes, retain ownership/metadata, and invoke on the correct side.
- [x] Background Tasks uses ordinary discovery; no hardcoded path/event-bus exception remains in session loading.
- [x] Focused verification (plugin, rpc-manager, subagent unit/provider, Background Tasks, and Seatbelt proof checks pass; typecheck passes; worktree integration is Git-policy blocked; legacy proxy lint baseline remains).
- [x] Source cleanup and final diff review are complete; the additional cleanup commits are pushed.
- [ ] Real Seatbelt invocation verification — blocked by the missing trusted launcher token and nested-sandbox environment (see BLOCKERS.md).

The mission below is inherited history from another branch and is superseded for this task.

---

# (Inherited) MISSION — comprehensive performance, reliability, architecture optimization

Branch `wt/optimization-whole-project` · base `ccefe38e9742af4323af0b397c3ef6a8604a748c` · Node v24.22.1, Darwin arm64, npm 11.19.1.
Baseline references (main checkout's long-lived processes, sampled at mission start): pi-desk-runtime 549 MB RSS, next-server 571 MB RSS.

## Scope and acceptance criteria (five workstreams)

- [ ] **P0 Supervisor/Evaluator/Coordinator** — full lifecycle audit; state ownership documented; confirmed races/state-leaks fixed at root cause; systematic event-sequence regression tests added and passing; no known reproducible critical lifecycle defect.
- [ ] **P0 Task Progress panel** — data flow audited (single authoritative plan owner); completion/disconnect states correct; expand/collapse jitter root cause identified and fixed (single smooth animation, updates never restart it); render isolation improved; unit + e2e regression tests pass.
- [ ] **P0 Streaming performance & memory** — streamed tokens update only the streaming surface (measured, not asserted); no unbounded server/client caches in touched paths; SSE queue bounds verified; runtime stays independent of web/browser lifecycle; focused memory-lifecycle tests pass.
- [ ] **P1 Editor & filesystem** — autosave cannot write stale content over newer (sequence/etag guard verified by tests); Monaco/model lifecycle bounded; watcher storms and refetch duplication reduced; focused tests pass.
- [ ] **P1 Architecture & diagnostics** — ownership map documented in docs; lightweight opt-in diagnostics exposed (server/runtime RSS, active sessions, stream queue depth, event rate) without new dependencies.

## Rules of engagement
Targeted tests only — never the full suite (AGENTS §3). No new heavyweight frameworks. Runtime independence and persisted-session compatibility preserved. Commits are per-workstream, pushed to `origin wt/optimization-whole-project`.

## Inherited documents
Everything below in this PLAN/PROGRESS/BLOCKERS/DECISIONS file is **inherited history from other branches/tasks** (scheduler-in-runtime, runtime-reinstall-safe, merge tasks). Preserved for history; superseded by the mission above.

---

# (Inherited) The scheduler outlives the web server

Branch: `test-merge/test-merge-pi-desk-main` · base `1408e5f81afa8ed41c71c632a3cfd4f5730ea454`

## Goal

Scheduled tasks and the composer's **Send Later** prompts fire when the **Next server is down**, and
the machine comes back with a running scheduler after a **reboot**.

Today `startScheduler()` runs only in `instrumentation-node.ts`, so the schedule, the lease and the
runner die with the web process (`lib/scheduled-tasks/index.ts`, `docs/agents/scheduled-tasks.md:26`:
"the schedule, the lease and the run index stay here"). The Pi SDK runtime is the process that
survives a web restart, and it is the process that owns the `AgentSession` a run needs.

## Design

The **runtime owns the scheduler**; the web process becomes a client of it, exactly the shape
`lib/background-tasks/client.ts` already uses for the extension's registry.

```
runtime: Scheduler + lease + runner (in-process startRpcSession) + announcer
   │  publishes every ScheduledTaskEvent as a `scheduled_task_event` frame
   ▼
web:     reads the store from disk (unchanged), asks the runtime for runNow/takeover/status,
         bridges runtime frames into emitScheduledTaskEvent (SSE, badge, run index unchanged)
fallback:web runs the scheduler itself while the runtime cannot own it (no runtime, older runtime)
```

Rules that keep it safe:

- The lease (`~/.pi/agent/scheduled-tasks/scheduler.lock`, pid + heartbeat) serialises every owner.
  Two processes never run the same slot. The web's fallback releases the lease the moment the
  runtime takes over, and re-acquires it when the runtime is gone.
- No protocol-version bump: the methods are additive, and an older runtime answers `unknown_method`,
  which the web reads as "this runtime cannot own the schedule" and degrades to the web scheduler
  with a sentence naming `npm run dev:stop`. `RUNTIME_PROTOCOL_VERSION` is a hard incompatibility
  boundary and must stay reserved for real breaks.
- The runtime never binds over a live listener and never stops (AGENTS §7); the reboot service is a
  user-installed launcher, never a supervisor that kills a runtime.

## Acceptance criteria

1. A `Once` task (Send Later) with a moment that passes while **no web server is running** fires, and
   the prompt lands in the targeted conversation. *(verified by a focused runtime test that starts
   the scheduler with a fake session and no web client)*
2. A cron task fires on its slot with zero connected web clients; catch-up/overlap/auto-pause
   behaviour is unchanged (`lib/scheduled-tasks/catch-up.test.mjs`, `scheduler.test.mjs` green).
3. The web page keeps working: list, create, edit, delete, run now, takeover, the badge, the run
   history, the Send Later pending card — all answered from the runtime-owned scheduler.
4. When no runtime can own the schedule (absent, older build, `PI_SCHEDULER_OWNER=web`), the web
   process owns it and the page says who owns it.
5. A finished/failed run announces on push + ntfy + macOS **from the runtime**, with no browser open,
   and no channel announces the same run twice (run record stamp + `announced` on the event).
6. A reboot leaves a launcher that brings the runtime back (`npm run runtime:service install`),
   and uninstalling removes only what it wrote.
7. Typecheck and lint clean for the touched files; focused tests green; the fork sentinels
   (`components/fork-extractions.test.mjs`, `lib/tailscale-serve.test.mjs`) stay green.

## Status (implementation / verification)

Implemented. Focused tests, `tsc` and scoped ESLint pass (AGENTS §3: the full suite is never run by an
agent; CI is the whole-tree gate).

| # | Criterion | Verified by |
|---|---|---|
| 1 | `Once` / Send Later fires with no web server | `runtime/scheduled-boot.test.mjs` - a real `bin/runtime.mjs` process, provider env scrubbed, no Next anywhere: the lease names the child pid, the `once` slot fired, a settled run record exists, the task's slot is claimed. |
| 2 | cron slot, catch-up, overlap, auto-pause unchanged | the scheduler class is untouched; `runtime/scheduled-service.test.mjs` (the runtime owns the lease; a foreign owner with a live pid refuses takeover; stop releases it), `lib/scheduled-tasks/scheduler.test.mjs`. |
| 3 | the page keeps working | `runtime/scheduled-service.test.mjs` asserts the frame sequence (`scheduler_owner`, `run_started`, `run_finished`, `task_changed`); `lib/scheduled-tasks/runtime-bridge.test.mjs` asserts the re-emit and the routed actions. No component learned about the move. |
| 4 | web fallback with the reason named | `lib/scheduled-tasks/ownership.test.mjs`, `lib/scheduled-tasks/runtime-bridge.test.mjs`, the page's owner sentence and reason. |
| 5 | one headless announcement per run | `lib/scheduled-tasks/announce.test.mjs` - the claim is exclusive, is taken and marked **before** the frame is published, the channel sentence is the audit, and the switch silences every channel. |
| 6 | reboot service, clean uninstall | `scripts/runtime-service.test.mjs` (10) - the launchd label is what `launchctl print` resolves, the entry adopts a live runtime and exits, the marker gates uninstall, and no kill / unlink / socket / `runtime.shutdown` appears in the scripts. |
| 7 | typecheck, lint, fork sentinels | `tsc --noEmit` exit 0; ESLint over the touched files exit 0; `components/fork-extractions.test.mjs` (the boot carries the bridge, never `startScheduler()`) and `lib/tailscale-serve.test.mjs` pass. |

Not run, on purpose: the full suite, `next build`, and the browser e2e suite (no app was started for
this task, so the page's rendering is verified by code inspection and unit assertions only).

## Phases

- **P1 runtime owns it** — protocol methods + `scheduled_task_event`; `lib/scheduled-tasks/in-process.ts`
  (in-process `RunnerDeps`); `lib/scheduled-tasks/service-runtime.ts` (start/stop/status/runNow/takeover);
  `runtime/host.ts` dispatch + publish; `runtime/main.ts` start after readiness, stop on shutdown;
  `lib/runtime-client.ts` wrappers; `lib/scheduled-tasks/runtime-bridge.ts` (frames → bus, ownership,
  web fallback); routes + `hooks/useScheduledTasks.ts` + `ScheduledView.tsx` owner sentence.
- **P2 headless announcement** — `lib/scheduled-tasks/announce.ts` (push/ntfy/macOS, one stamp per run),
  `ScheduledRun.notifiedAt`, `announced` on `run_finished`/`run_started`, browser hook skips announced runs.
- **P3 reboot survival** — `scripts/lib/runtime-service.mjs` + `bin/runtime-service.mjs`
  (launchd / systemd user unit / Task Scheduler), `npm run runtime:service …`, entry that adopts a live
  runtime instead of spawning a second one.
- **Docs** — `docs/agents/scheduled-tasks.md`, `docs/adr/0007-scheduled-tasks.md`, AGENTS file map.

## Verification (focused only, AGENTS §3)

`node --experimental-strip-types --test` over: `lib/scheduled-tasks/*.test.mjs` (the touched files),
`runtime/scheduled-service.test.mjs`, `runtime/runtime-ownership.test.mjs`,
`lib/runtime-protocol*.test.mjs`, `lib/scheduled-tasks/announce.test.mjs`,
`lib/scheduled-tasks/ownership.test.mjs`, `scripts/runtime-service.test.mjs`,
`components/fork-extractions.test.mjs`, `lib/tailscale-serve.test.mjs`, plus `tsc --noEmit` and
`eslint` on the touched files. No full suite, ever.
