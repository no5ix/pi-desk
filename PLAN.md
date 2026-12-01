# The pi-desk runtime is a daemon: `npm ci` never stops it

Branch: `wt/runtime-reinstall-safe` · Base: `cf7450eef0fb41f81a7ecec01e6f139b4a9d79b4` (`fix(runtime): an install retires the runtime that outlived it…`, clean tree)

## The three requests (the user's words, from live transcripts)

1. The runtime must keep running until **the user** kills or stops it: `npm ci` and any other command
   must not affect it, because they run `npm ci` constantly and need the runtime to serve their agents.
2. Replace `npm run ci:safe -- --keep-runtime` with `npm run ci:safe -- --stop-runtime` and implement
   the related code.
3. `npm run ci:safe` must not stop/kill the runtime by default.

Measured evidence behind it, from the user's own log `~/.pi/agent/pi-desk/runtime/runtime-81fab0e75307a9ca.log`:
- `npm run ci:safe --keep-runtime` → npm 11 swallowed the flag (`npm warn Unknown cli config`), the script
  ran flag-less, and the script stopped the runtime. Reproduced in `/tmp/npm-arg-probe` on npm 11.19.1:
  `npm run probe --keep-runtime` → `argv: []`; `npm run probe -- --keep-runtime` → `argv: ["--keep-runtime"]`.
- With the flag honoured, the runtime's own install guard retired it ~10 s later (`install drift
  confirmed 2 of 2 times`, `stopping: … is gone`) — **with six agent runs active** at the shutdown
  (`shutting down (runtime.shutdown request); 6 run(s) were active: …`).
- The receipt is `434098 bytes` at every boot in that log, a **new inode each time**: `npm ci` from an
  unchanged lockfile replaces the file and changes nothing.

## Acceptance criteria

1. **Nothing that touches the install tree ends the runtime**: not `scripts/reinstall-deps.mjs`, not
   `ensureRuntime`, not the runtime's own install guard. Only the user (`dev:stop`, `runtime:stop`,
   `restart`, `runtime.shutdown`, `SIGINT`/`SIGTERM`) and a crash end it. → *verified: 5/5
   `runtime/runtime-ownership.test.mjs`, real processes.*
2. Drift is a **report**: `/health`, `/info`, `/status` say `degraded` + the sentence naming
   `npm run dev:stop`; reads **and** mutating calls keep being served. `runtime_shutting_down` is
   reserved for a shutdown. → *verified: `runtime/runtime-install-guard.test.mjs` 4/4.*
3. `npm ci` from an unchanged lockfile is not news: the stamp carries the receipt's **sha256 bytes**, so
   an identical rewrite re-baselines, logs `… staying`, and leaves `/health` clean. → *verified in both
   suites.*
4. `npm run ci:safe` default = **leave the runtime running**; `--stop-runtime` is the opt-in; `--keep-runtime`
   is accepted as a no-op; flags are also read from npm's `npm_config_*` record; the run prints its
   resolved options. → *verified: `scripts/reinstall-deps.test.mjs` 17/17.*
5. No regression in the ownership/socket rules, the park/`ENOTEMPTY` install, the launchers, typecheck.
   → *verified: focused set (see PROGRESS below).*

## Out of scope (recorded, not silently skipped)

- The UI has no consumer of `installDrift` (verified: no `installDrift` in `app/`, `components/`,
  `hooks/`), so no panel shows the sentence yet. A Settings/Debug surface for "the runtime is serving an
  older tree; restart it" is a follow-up.
- Node's strip-only mode: `npm test` (`node --experimental-strip-types`) cannot load any suite that
  imports a file with a TS **parameter property** (`lib/runtime-client.ts`, `lib/shell-words.ts`,
  `lib/mcp-host.ts`, `lib/git/**`, … — 20 sites). Verified identical at HEAD. `runtime/runtime-ownership.test.mjs`
  therefore does not run in the repo's own suite on Node 24; this task verified it with
  `--experimental-transform-types` added. One-line fix (`--experimental-transform-types` in `test`) is a
  separate change; it changes every suite's runtime, so it is not folded into a runtime-behaviour branch.

---

# Superseded — the earlier task on this branch (implemented, committed, pushed)

Branch: `wt/runtime-reinstall-safe` · Base: `92c2ebb5631e96348661500279fef411b90511b2` (main checkout HEAD, clean tree)

## The two reports

1. `npm ci` fails with `ENOTEMPTY: directory not empty, rmdir node_modules/typebox`, and succeeds when repeated seconds later.
2. After `npm ci` while the dev server ran, restarting `next-server` (or Ctrl-C, `npm ci`, `npm run dev`) never reconnects to `pi-desk-runtime` again. Force-killing `next-server` alone always reconnects fine.

## The causes (measured, not assumed)

- `npm ci` deletes `node_modules` and re-creates it. A **live Node process keeps no open fd on a `.js` module it has already loaded** (Node closes the source fd after compiling), so `lsof` on the runtime showed **0 deleted handles** and the damage is invisible: it surfaces only when the process *lazily* loads something it has not loaded yet, resolved by path. `@earendil-works/pi-ai/dist/api/openai-completions.lazy.js` is exactly `lazyApi(() => import("./openai-completions.js"))`, and the runtime errors the user saw name that path.
- `ensureRuntime` (`bin/runtime.mjs`) adopts any runtime whose `/health` answers, and *"a runtime that answers is never replaced"*. `/health` (`runtime/host.ts`) is an in-memory snapshot that touches no disk, so a runtime whose dependencies were deleted answers `ok` forever: a **healthy-answering zombie**. The web client stays `connected` to it (no stream end, so no reconnect), and every real call throws. `npm run dev` re-adopts the same zombie; the recorded supervisor pid is gone (PPID 1), so nothing replaces it.
- `npm ci`'s own failure is a teardown race: npm removes directories with parallel workers and `rmdir`s them; anything that re-creates an entry in a directory it just emptied (a live server in the same checkout, a second npm, `npm exec` from an MCP server) makes `rmdir` fail with `ENOTEMPTY`. Nothing is wrong afterwards, which is why a retry succeeds.
- Measured facts that shape the fix: `npm ci` keeps the **same `node_modules` inode** (only mtime moves), and it rewrites `node_modules/.package-lock.json` with a **new inode** (`89509267 → 89510665`). Adding `node_modules/.cache` leaves that receipt untouched, so the receipt is a reliable install fingerprint with no dev-server false positive.

## Acceptance criteria

1. `npm run ci:safe` installs from the lockfile in any state of the checkout — no live dev server, no live runtime, no concurrent install — and does not fail with `ENOTEMPTY`; it works with no `node_modules` present, and never deletes a tree a process is still using.
2. A runtime detects that its own install tree was replaced, stops taking mutating work with a named reason, and shuts itself down gracefully (closing its listener and removing its record) — so the web client's reconnect path (`lib/runtime-client.ts`: record re-read + `runtimeId` verify) reaches a *working* runtime.
3. `ensureRuntime` never adopts a runtime whose install fingerprint no longer matches the checkout's: it asks that runtime to stop, then starts a fresh one. It still never unlinks, and never binds over, a socket a live listener answers.
4. The launcher and `check:deps` sentences tell the truth: reinstalling means `npm run ci:safe`, which stops this checkout's dev server and runtime first.
5. Focused tests pin 1-4, and no runtime is ever wedged by a missing/old record (no `installStamp` = unknown = adopt).

## Files

- `lib/runtime-install-stamp.mjs` + `.d.mts` — the fingerprint, the drift rule, the guard timer (one implementation, shared by the plain-node supervisor and the TypeScript runtime).
- `runtime/main.ts`, `runtime/host.ts` — stamp at boot, reported in `/health` + `/info`, drift gate, self-shutdown.
- `lib/runtime-protocol.ts` — optional record/health fields (additive; old records stay valid).
- `bin/runtime.mjs` — refuse to adopt a drifted runtime, replace it gracefully, report it in `status`.
- `scripts/reinstall-deps.mjs` + `package.json` `ci:safe` — lock, stop, park, install, sweep.
- `bin/next-launch.js`, `scripts/check-installed-deps.mjs` — the advice lines.
- `lib/runtime-install-stamp.test.mjs`, `runtime/runtime-install-guard.test.mjs`, `runtime/runtime-ownership.test.mjs`, `scripts/reinstall-deps.test.mjs`.
- `docs/agents/runtime.md`, `AGENTS.md`.

## Verification (focused only — the full suite is never run by an agent)

`node --experimental-strip-types --test lib/runtime-install-stamp.test.mjs runtime/runtime-install-guard.test.mjs runtime/runtime-ownership.test.mjs scripts/reinstall-deps.test.mjs` + `tsc --noEmit` + lint on changed files, then the real scenario in this checkout: run the runtime, `npm run ci:safe`, `npm run dev`, and prove the runtime pid changed and `/health` reports a matching stamp.

## Progress

- Implemented: the fingerprint + guard (`lib/runtime-install-stamp.mjs`), the host gate, the runtime self-retire, the supervisor's replacement of a drifted runtime, `npm run ci:safe`, the advice lines, the docs and the AGENTS.md rules.
- `lib/runtime-install-stamp.test.mjs` 12/12 pass; `runtime/runtime-install-guard.test.mjs` 4/4 pass; `scripts/reinstall-deps.test.mjs` 12/12 pass.
- `npm run ci:safe` ran for real in this worktree (no `node_modules` → clean install, 841 packages, exit 0).
- `runtime/runtime-ownership.test.mjs` **4/4 pass** (exit 0) under `--experimental-transform-types`, the two
  new ones being: a real runtime whose receipt is replaced reports the drift on `/health`, retires itself and
  frees its address; and `ensureRuntime` replaces it so the record the client reads is a working runtime.
  Recorded baseline: this file **fails to load at HEAD** on Node 24 under `--experimental-strip-types`
  (`lib/runtime-client.ts:92` parameter property, `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`) — verified in the main
  checkout at `92c2ebb5`; CI pins Node 22.19.0, where it loads. The new test files run under both flags.
- `tsc --noEmit` clean (empty output, exit 0); ESLint clean on every changed file.
- **The reported scenario, end to end in a real checkout** (`/tmp/verify-ci-scenario.sh`, clean env): a runtime
  started (pid 12945, key `81fab0e75307a9ca`, record and `/health` carrying `installStamp.ino 89675435`), then
  **plain `npm ci` with that runtime live → exit 0**; the runtime then logged
  `install drift confirmed 2 of 2 times: node_modules/.package-lock.json is gone … so it stops.` and
  `stopped (the install tree was replaced under this runtime).`, removing its endpoint record (`no endpoint
  record: the address is free`); `npm run dev` then printed `Pi SDK runtime: started (pid 13299, unix) · log
  …/runtime-81fab0e75307a9ca.log` (a fresh runtime for this checkout, not an adoption), `GET / → HTTP 200`,
  `/api/agent/running` and `/api/sessions` answered, and `runtime:status` reported `running (unix)` pid 13299.
- A side finding, documented in `AGENTS.md` and the runtime doc: the Pi desktop app's shell exports
  `PI_RUNTIME_CWD`/`PI_RUNTIME_PROJECT_ROOT`/`PI_RUNTIME_LOG`/`PI_RUNTIME_ENDPOINT_FILE` for the main checkout,
  and `scripts/dev-server.mjs` honours `PI_RUNTIME_CWD`, so a dev server launched from that shell in a worktree
  adopts the **main** checkout's runtime (measured: `adopted … (pid 46736) · log …/runtime-502048e39f862bd0.log`).
  The first run of the scenario hit this; the clean-env run above is the measurement.

---

# Inherited: Pi SDK Runtime Architecture — implemented (the task this one follows)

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

Run against the final tree of this pass (Node 24.22.1, `--experimental-strip-types` for the suites,
the launcher's own flags for the runtime process):

- Runtime suite — **35/35 pass**: `runtime/process.test.mjs` (a real runtime process over its
  endpoint: health, info, RPC, token and protocol rules, idempotency, event stream, replay, the stop
  record), `runtime/events.test.mjs`, `lib/runtime-endpoint.test.mjs`,
  `lib/runtime-architecture.test.mjs`, `lib/runtime-protocol.test.mjs`, `lib/app-events/bus.test.mjs`.
- The 19 targeted suites that drive sessions and routes — **175/175 pass**: `agent-event-stream`,
  `agent-event-stream-phases`, `agent-event-connection`, `session-reader`, `session-entry-read`,
  `session-file-diff`, `session-rename`, `session-transcript-notices`, `session-auto-name`,
  `chat-access`, `subagent-runtime`, `subagent-completion`, `subagent-report-runs`,
  `task-completion`, `debug-snapshot`, `server-memory`, `memory-forced-stop`, `worktree`,
  `cwd-validate`. The three that used to seed the in-process registry
  (`debug-snapshot`, `server-memory`, `session-entry-read`) now run the runtime's host in-process
  through `runtime/host-harness.mjs` and assert the contract; see
  [docs/agents/runtime.md](docs/agents/runtime.md).
- `tsc --noEmit -p tsconfig.json` — 0 errors. ESLint over the touched files — 0 warnings.
- A runtime started with the launcher's exact command line binds its Unix socket, answers
  `/health`, and on `SIGTERM` removes the endpoint record and leaves `runtime-state.json` with the
  reason.

The live process test is what found the seven startup and wire defects listed in
[docs/agents/runtime.md](docs/agents/runtime.md); the type-checker and the static architecture test
passed with every one of them in place.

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

---

# Fix: a stolen runtime socket wedges the app (task of 2026-12-01)

This section is this task; the record above is the runtime split's own plan (inherited, kept as
history). Branch `wt/errors-when-running`, base `9e1393cc`.

## Evidence on the machine

- Two `pi-desk-runtime` processes alive: pid `99759` (14:57, from `/Users/lynx/Documents/github/pi-desk`,
  endpoint + log in `~/.pi/agent/pi-desk/runtime`) and pid `33104` (15:30, from the
  `wt-optmz1-pi-sdk-rt-independent` checkout, endpoint + log in its `test-results/scratch/agent/pi-desk/runtime`).
- **Both endpoint records name the same socket** `/tmp/pi-desk/501/r502048e39f862bd0.sock` (the key of
  `/Users/lynx/Documents/github/pi-desk`), and the file belongs to the newer process: `/status` with
  the main record's token answers `401`, with the wt-optmz1 token `200`. The older runtime is alive,
  heartbeating, and has no reachable address.
- The web process that had connected to `99759` keeps a `connected` transport to the stolen socket, so
  every call answers `code: "unauthorized"` (non-transient, thrown):
  - `/api/background-tasks` throws raw → HTTP 500 + `unhandledRejection` (pic 1).
  - `/api/sessions` catch-all 500 → sidebar "Could not load conversations", `Projects (0)` (pic 2).
  - `/api/agent/new` 500, and `hooks/useAgentSession.ts:1240` throws `HTTP 500`, dropping the body's
    words (error 3).
- Independent of that: `/api/agent/tasks` answers `{ tasks: <Promise> }` — `getRpcTaskSnapshots()` is
  `async` and unawaited, `JSON.stringify(promise)` is `{}` → `snapshots.map is not a function` in
  `groupTasks` (error 1 tail, error 2). `/api/agent/[id]/lease` has the same shape for `subagentsActive`.

## Root causes

1. **Two namespaces, one rule.** The endpoint record lives in the state directory (per
   `PI_CODING_AGENT_DIR` / `PI_RUNTIME_STATE_DIR`); the socket lives in `/tmp/pi-desk/<uid>` named by
   the project-root key only. Two checkouts with different state directories share a socket path and
   cannot see each other's record, so the supervisor concludes "nothing is running", spawns a runtime,
   and `cleanStaleSocket` unlinks a socket a live process owns.
2. **A live socket can be stolen.** `cleanStaleSocket` consulted only its own state dir's record, and a
   bind failure was never reported.
3. **A token mismatch wedges the client.** `unauthorized` is non-transient and `connectRuntime()`
   short-circuits while the state is `connected`, so the web process never re-verifies.
4. **Runtime outages reach the browser as bare 500s**, and one route answers a Promise.

## Acceptance criteria

- **AC1** Two checkouts with different state dirs never compute the same socket path; a supervisor whose
  socket is answered by a live listener refuses to spawn and says so.
- **AC2** `cleanStaleSocket` never unlinks a socket a live listener answers (proved against a real
  `net` server); a bind failure names itself in the runtime log and the process exits.
- **AC3** An `unauthorized` answer closes the transport, forces a re-handshake that re-reads the record,
  and leaves an honest state and message.
- **AC4** `/api/background-tasks`, `/api/agent/tasks`, `/api/agent/new` answer a runtime outage with a
  status and the runtime's words — no raw 500, no `unhandledRejection`.
- **AC5** The Tasks page never throws: the route awaits, helpers and the view accept a missing answer.
- **AC6** A new session's failure says why (the server's message, not `HTTP 500`).
- **AC7** `/api/sessions` serves the on-disk list when the runtime is unreachable, with the runtime's
  news in the payload.
- **AC8** `tsc --noEmit` and the focused suites pass; `docs/agents/runtime.md` records the socket rule.
- **AC9** The machine is left with one runtime per checkout and the app answers.

## Steps

1. `lib/runtime-endpoint.ts`: socket name carries the state-dir tag; `socketHasLiveListener`,
   `socketOccupantReason`; `cleanStaleSocket` refuses to steal.
2. `runtime/main.ts`: refuse an occupied socket; report a bind failure.
3. `bin/runtime.mjs`: `runtimeSocketPath` parity with the lib; report a foreign listener in
   `ensureRuntime` / `runtimeStatus`; the stale-record stop never unlinks a live socket.
4. `lib/runtime-client.ts`: `unauthorized` handling (AC3).
5. `lib/runtime-http.ts` + routes (AC4, AC7) + the missing awaits.
6. `components/tasks/*` guards (AC5), `hooks/useAgentSession.ts` body message (AC6).
7. Tests: endpoint (socket namespace, the live-socket probe), tasks route, background-tasks route,
   tasks helpers, the route mapping.
8. Docs, then the live repair (AC9).

Out of scope: the live-session pagination gap at the end of `docs/agents/runtime.md`, the 57 in-process
session suites, and anything the runtime owns.

## Verification (2026-12-01)

| AC | Status | Evidence |
| --- | --- | --- |
| AC1 socket namespace | implemented + tested | `lib/runtime-endpoint.test.mjs` "two state directories never share a socket path"; the supervisor/lib parity now compares the **socket path** too |
| AC2 never steal a live socket | implemented + tested | `lib/runtime-endpoint.test.mjs` "a socket a live process is listening on is never removed", against a real `net` listener on a Unix socket |
| AC3 client does not wedge | implemented | `runtime/runtime-ownership.test.mjs` (real runtime, foreign record with a wrong token: `connectRuntime` answers `unauthorized`, the state is not `connected`, the message names the socket). **Suite not executed** - the real-process suites were skipped on request |
| AC4 routes answer the outage | implemented + tested | `lib/runtime-http.test.mjs` (the status/code mapping, `null` for a route's own error), `app/api/agent/tasks/route.test.mjs` (503 + `tasks: []` + the sentence) |
| AC5 Tasks page survives | implemented + tested | `components/tasks/tasks-helpers.test.mjs` "a payload that is not a list is a failed read"; the route test pins the list |
| AC6 composer says why | implemented | `hooks/useAgentSession.ts` reads the body on `ensure_session` and on the session load. No suite (client-side message) |
| AC7 sessions degrade | implemented | `app/api/sessions/route.ts` answers the disk list with `runtimeAvailable: false`. Live check on the running main-checkout server: `GET /api/sessions?summary=1` → 200 / 433 KB after the runtime was replaced |
| AC8 static checks | **passing** | `tsc --noEmit` → exit 0 (first run; re-run on the final tree in progress), `eslint` on the changed files, 63 focused tests green: `lib/runtime-endpoint.test.mjs`, `lib/runtime-http.test.mjs`, `app/api/agent/tasks/route.test.mjs`, `components/tasks/tasks-helpers.test.mjs`, `components/tasks/calendar-helpers.test.mjs`, `lib/runtime-architecture.test.mjs` |
| AC9 the machine | **done** | killed the stranded `99759` and the socket-stealing `33104` (both `sessions: 0`), started a fresh runtime for `/Users/lynx/Documents/github/pi-desk` (`pid 32159`, key `502048e39f862bd0`); the running dev server reconnected by itself: `GET /api/agent/debug` → `runtime.state: "connected"`, `runtimeId: rt-mx4i3zsi-f1e99b162790`. `GET /api/agent/tasks` on that (unfixed) server answered `{"tasks":{}}` - the unawaited-promise shape, reproduced live |

**Not run, on request:** `runtime/runtime-ownership.test.mjs`, `runtime/process.test.mjs`,
`runtime/events.test.mjs`, `app/api/background-tasks/**`, the `useAgentSession` hook suites and
`components/fork-extractions.test.mjs` (the task was killed mid-run). The `runtime/*` suites spawn real
runtime processes, so AC3's end-to-end proof and the `bin/runtime.mjs` socket-parity path are
unexecuted; the same rules are pinned by the endpoint suite, which does run.

---

# Follow-up on this branch: an install must not interrupt a running agent

Inherited from the task above (same branch, same area). The first pass stopped `npm ci` from killing the
daemon. The user then measured what it left behind: `npm run dev`, one prompt, five subagents, Ctrl-C,
`npm run ci:safe` twice, `npm run dev` — the main agent and **one** subagent were still running, and the
other four subagent runs had died with

```
Error: Cannot find module '/Users/…/node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js'
imported from /Users/…/node_modules/@earendil-works/pi-ai/dist/api/openai-completions.lazy.js
```

**The park was the hole.** A live Node process holds no fd on a module it has already compiled, and it
resolves a later `import()` against `node_modules/<pkg>` **by path**. Park `node_modules` first and that
path does not exist for the whole install — every lazy load in the window fails, and it fails with a
path that exists again the moment npm finishes. "The runtime keeps running" was true and not enough: the
runs inside it were dying.

## Acceptance

1. `npm run ci:safe` (the default) never empties `node_modules` while the install runs: `npm ci` builds
   the tree in a staging copy of the source (`node_modules.staging-<stamp>`, a sibling so `rename` is
   cheap) and it is landed by two renames.
2. A lazy import in a live process resolves through `node_modules/<pkg>` for the whole install, measured
   on the user's exact module path across a real install — not argued from the code.
3. A staging install that fails leaves this checkout's `node_modules` exactly as it was (nothing was
   moved) and names the staging copy; a swap that cannot land puts the previous tree back.
4. `--in-place` keeps the old park-then-install shape for a machine without room for a second tree
   (`node_modules` is ~1 GB here), and keeps its `ENOTEMPTY` retry and its sweep.
5. The runtime is left running by default, as before; the fingerprint still classifies the landed tree
   (`severity: "none"` when the lockfile did not change).
6. Focused suites green; `docs/agents/runtime.md` and `AGENTS.md` describe the staged shape.
