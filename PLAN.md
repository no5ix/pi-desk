# Pi SDK Runtime Architecture — implemented

Branch `wt/pi-sdk-rt-independent`, base after the checkpoint merge `7451e0f1`.
Behaviour, files, commands and the honest gaps are in [docs/agents/runtime.md](docs/agents/runtime.md).
This file records the decisions and the verification.

## What was built

Next.js and the Pi SDK runtime are separate operating-system processes. The runtime owns
`AgentSession` instances, MCP stdio children, activated extensions, active tool calls, session
lifecycle and the numbering of session news. Next.js is a client: it can restart for HMR, a config
change, a crash, or a deploy, and running agents are untouched.

- Contract: `lib/runtime-protocol.ts` (one protocol version, the method list, mutating methods,
  event frames, timeouts, idempotency, endpoint record).
- Discovery: `lib/runtime-endpoint.ts` (one runtime per resolved project root; token; pid;
  heartbeat; stale-record and stale-socket rules; Unix socket with a loopback TCP fallback).
- Transport, both sides: `lib/runtime-ipc.ts` (`/health`, `/info`, `/status`, `/rpc`, `/stream`,
  `/shutdown`; token + protocol checks; SSE with sequence ids).
- The process: `runtime/main.ts` (bind, publish the endpoint, heartbeat, adopt-or-fail, graceful
  stop, crash record, log rotation), `runtime/host.ts` (the methods; it is the only caller of
  `lib/rpc-manager.ts`), `runtime/events.ts` (the numbering, the bounded replay window, the gap).
- The web side: `lib/runtime-client.ts` (the connection state machine, one global stream, the
  mirrored session/running/awaiting/suppression/subagent/background maps, idempotency keys, the
  `RuntimeSessionProxy` that satisfies `AgentEventStreamSession`, the live-manager view).
- Seams routes use: `lib/session-manager-access.ts`, `lib/background-tasks/client.ts`,
  `lib/session-entry-read.ts`.
- Supervisor: `bin/runtime.mjs` (`start`/`stop`/`status`/`restart`; adopts a live runtime; a start
  lock so a dead child cannot leave two runtimes; per-checkout log). Every launcher starts it and
  says in one line how to run without it.
- UI: `hooks/useRuntimeStatus.ts`, `components/TopbarRuntimeStatus.tsx`, the `runtime` topic on the
  app's one shared `app-events` stream, `.runtime-chip` in `app/native-theme.css`.

## Decisions

- **Adopt, never kill.** A start that finds a live runtime takes it over. Only `runtime.mjs stop`
  stops one, and it shuts sessions down in order.
- **Detached by default.** The runtime is not in the web process's process group: Ctrl-C, an HMR
  restart, and dev exits send it no signal.
- **No auto-restart of a runtime by the web process.** Restarting it destroys everyone's sessions;
  the app names the state and gives the command. A crashed runtime's record says so.
- **A live `SessionManager` is read from the runtime.** A live session's `getEntries()` carries
  entries the file does not, and its leaf is where the user navigated; a live read that disappears
  answers 404 rather than falling back to a stale file.
- **Chat policy, titles, extension tool lists, background-task registries are runtime answers**,
  because the extension host and the model runtime live there.
- **A gap is loud.** `replay_gap` closes the browser's stream so the page re-snapshots. A partial
  timeline is never presented as a complete conversation.
- **The runtime is local-only and token-authenticated**, on a Unix socket; loopback TCP only when
  the socket path cannot exist. A LAN-exposed web server does not expose it.
- **The runtime loads TypeScript with Node's own transform** (`--experimental-transform-types` +
  `runtime/resolve-hook.mjs`), so it starts with no build step, and the modules the web process
  loads stay strip-types-safe.

## Verification

- `node_modules/.bin/tsc --noEmit -p tsconfig.json` — **0 errors**.
- New runtime suite, passing: `lib/runtime-endpoint.test.mjs` (12 tests: layout, keys, socket-path
  limit, staleness, the contract, the supervisor/client path agreement, the launcher rules),
  `lib/runtime-architecture.test.mjs` (the web process cannot reach `lib/rpc-manager.ts` — a real
  import-graph walk from app/components/hooks/instrumentation; one registry; the runtime does reach
  it; local-only + token + protocol; no abort on browser disconnect; the UI states; strip-safety),
  `runtime/events.test.mjs` (numbering, filters, bounded window, gap), `runtime/process.test.mjs`
  (a real runtime process over its endpoint).
- Targeted suites passing after the migration: `lib/agent-event-stream.test.mjs`,
  `lib/agent-event-stream-phases.test.mjs`, `lib/agent-event-connection.test.mjs`,
  `lib/app-events/bus.test.mjs` (updated: the `runtime` topic is on the shared stream),
  `lib/session-reader`, `session-entry-read`, `session-file-diff`, `session-rename`,
  `session-transcript-notices`, `session-auto-name`, `chat-access`, `subagent-runtime`,
  `subagent-completion`, `subagent-report-runs`, `task-completion`, `debug-snapshot`,
  `server-memory`, `memory-forced-stop`, `worktree`, `cwd-validate` — 16 files, 0 failures.

## Not done in this pass

- **The app's in-process integration tests.** 57 test files drive the routes with
  `jiti.import(".../lib/rpc-manager.ts")`, i.e. sessions in the test process. They predate the
  split. They need a runtime in the harness — `runtime/process.test.mjs`'s `withRuntime()` is that
  harness. They were not weakened, and they are not green for the routes.
- Runtime crash injection (SIGKILL during a tool call) and the UI's interrupted-run notice are
  implemented in the runtime's record and `status.interrupted`, and tested only at the
  endpoint/record level, not end-to-end in a browser.
- The debug panel's extension-liveness column reads the web process's own registrations, so it is
  empty while extensions are activated in the runtime; the panel's runtime section carries the
  runtime's own numbers.
