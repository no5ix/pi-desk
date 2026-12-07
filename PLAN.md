# The scheduler outlives the web server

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
