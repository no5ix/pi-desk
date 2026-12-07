# Scheduled tasks fire in the Pi SDK runtime, not in the web server

ADR 0007 put the scheduler in the local server process. That was right when the server was the
thing that outlived a window, and it stopped being right when the app grew a second, longer-lived
process: the Pi SDK runtime. The web server restarts for every code change, every dependency
install and every `Ctrl-C`; the runtime survives all of them on purpose, and it is the process that
runs the conversations a scheduled task starts. So a task, and a `Send Later` prompt (which is a
`Once` task with a target session), did not fire while the page was closed — the user's report was
"scheduled tasks and Send Later stop when next-server closes".

**The runtime owns the clock.** `runtime/main.ts` starts the scheduler after the endpoint record is
published and name-checked, and stops it first on shutdown, releasing the lease. The scheduler class
(`lib/scheduled-tasks/scheduler.ts`) is process-agnostic and unchanged in its rules: the lease, the
slot claim, catch-up, overlap, the two-at-a-time limit and the run records all keep ADR 0007's
meaning. What moved is the process that ticks it and the seam that starts the session: in the
runtime the runner starts sessions in its own process (`lib/scheduled-tasks/in-process.ts`), which
is where `startRpcSession()` already lives.

**The web process is a client, and a fallback.** `lib/scheduled-tasks/ownership.ts` is the single
rule both processes read; `PI_SCHEDULER_OWNER=runtime|web|auto` and the existing
`PI_WEB_DISABLE_SCHEDULER=1` are the switches. The web process asks the runtime
`scheduledTasks.status`; a runtime that owns the schedule stops the web clock, and a runtime that is
absent, older (it answers `unknown_method`), switched off, or explicitly demoted starts the web
clock. The old shape — the web process ticking unconditionally — is the second scheduler, so it is
gated by that rule and nothing else. The lease is the backstop: exactly one process may fire a slot,
and the slot claim in the task record is the second.

**Events cross the boundary as frames, and the page does not know.** The runtime publishes
`scheduled_task_event` (and `sessions_changed`, because a run that opened a session changed the list
the web process caches). `lib/scheduled-tasks/runtime-bridge.ts` forwards them into the scheduler
event bus the routes and the pages already subscribe to. No route, hook, component, calendar or run
row was rewritten, and the protocol change is additive: an older runtime that has no scheduler
methods answers `unknown_method`, and the web process takes the clock rather than breaking the page.

**The notice moves with the clock.** A scheduled run was announced by the browser
(`hooks/useScheduledRunNotifications.ts`), which is exactly the thing that is not there at 03:00 with
the server closed. The scheduler's own process announces a finished run on the channels that need no
page — web push, ntfy, the Mac's Notification Center — in the machine's language
(`lib/scheduled-tasks/announce.ts`), and claims the run first with an exclusive marker
(`store.claimRunNotice`), so one run is announced once across processes and across a restart. The
event is then published with `announced: true`, and an open page that receives a marked event shows
nothing and plays no tone. The run record's `notifiedAt` is the record's copy of the same fact.

**Reboot survival is a user-installed service, not a hidden daemon.** `npm run runtime:service
install` writes one LaunchAgent, systemd user unit, or Task Scheduler entry per checkout (labelled
with the runtime's own instance key) whose job is `scripts/runtime-service-entry.mjs`: if a runtime
is live, adopt it and exit; if not, start one as this process's child and exit with it, so the
service manager's restart policy applies. It never kills, never unlinks a socket, never deletes an
endpoint record, never binds over a live listener, and never starts a web server. Uninstall removes
only the file that carries this tool's marker.

**Why not the alternatives.** A browser scheduler cannot fire when the browser is closed, which is
the property the feature exists to have. A second scheduler in the web process, kept in sync with the
runtime's, is a duplicate clock and a lease war on every restart. Launchd/systemd as the *only*
scheduler is worse still: the schedule would stop when the user runs the app from a terminal, and the
tasks would run in a process with no runtime to open a session in. Making the runtime the owner keeps
one clock, in the process that already owns the sessions, with the web process demoted to a client
that can still fire tasks when no runtime exists.

**Unchanged.** ADR 0007's rules about what a run may do (pinned read-only default,
`acknowledgeUnattendedWrites`, the read-only MCP policy), how missed slots are caught up, how runs are
kept out of the project tree, and what deleting a task does. The `Send Later` target-session rules,
including the prompt not entering the transcript before the run fires, are unchanged.

Files: `lib/scheduled-tasks/{ownership,in-process,service-runtime,runtime-bridge,announce}.ts`,
`lib/scheduled-tasks/{store,types,scheduler,runner}.ts`, `lib/runtime-protocol.ts`,
`runtime/{main,host}.ts`, `instrumentation-node.ts`, `app/api/scheduled-tasks/**`,
`lib/app-events/topics.ts`, `lib/web-push.ts`, `hooks/useScheduled{Tasks,RunNotifications}.ts`,
`scripts/{runtime-service-entry.mjs,lib/runtime-service.mjs}`, `bin/runtime-service.mjs`.
