# The Pi SDK runtime process

The app is two operating-system processes.

```
browser  ──HTTP/SSE──  Next.js (disposable)  ──UDS, token──  Pi SDK runtime (the owner)
                                                    │
                                                    ├─ AgentSession per conversation
                                                    ├─ MCP stdio children
                                                    ├─ extensions (activated here)
                                                    ├─ active tool calls
                                                    ├─ the session file, flushed by the SDK
                                                    └─ the numbering of session news
```

Next.js is a client. It renders, it validates, it streams, and it can be restarted at any moment —
a config change, an HMR restart, a crash — and none of that touches a running agent. The runtime
holds the `AgentSession` instances and everything hanging off them.

Files: `lib/runtime-protocol.ts` (the contract), `lib/runtime-endpoint.ts` (discovery),
`lib/runtime-ipc.ts` (the transport, both sides), `runtime/host.ts` + `runtime/main.ts` +
`runtime/events.ts` (the process), `lib/runtime-client.ts` (the web side), `bin/runtime.mjs`
(the supervisor), `lib/session-manager-access.ts` and `lib/background-tasks/client.ts` (the seams
routes use).

## Running it

```bash
npm run runtime          # start one for this checkout, detached
npm run runtime:status   # state, pid, uptime, sessions, tool calls, MCP children
npm run runtime:stop     # graceful: the runtime records what it was running, then stops
npm run dev:runtime      # foreground, for reading its output while developing
npm run ci:safe          # reinstall this checkout's dependencies without breaking its server or its runtime
```

Every launcher (`npm run dev`, `web`, `start`, `lan`) starts the runtime first and prints its
status. `--no-runtime` starts the web process alone — the UI then says the runtime is not running,
in words, and nothing runs. One runtime per checkout: the endpoint record is keyed by the resolved
project root, so a worktree has its own sessions, its own MCP children, and its own project trust.

The runtime is spawned `detached`. It is not in the web process's process group, so Ctrl-C on the
dev server, an HMR restart, and `next dev` exiting send it no signal. It writes its log to
`<stateDir>/runtime-<key>.log` (a detached process has no terminal; the log is how an operator
reads it, and it rotates at 2 MiB).

## Discovery, and what "not running" means

`lib/runtime-endpoint.ts` owns the layout: `<agentDir>/pi-desk/runtime` (or
`PI_RUNTIME_STATE_DIR`) holds `endpoint-<key>.json` and the logs; sockets live in the shortest
available tmp directory because `sun_path` is 104 bytes and a path that does not fit means no
runtime at all. The record carries the token, the pid, the protocol, the runtime id, and one
transport: a Unix socket, or loopback TCP when a Unix path is impossible (Windows).

The token is required on every request, and the protocol header is checked: a web build that
speaks a protocol the runtime does not is refused with a message naming the pair, not served a
shape it cannot read. Nothing binds a non-loopback address; a LAN-exposed web server does not make
the runtime reachable, and the runtime's own HTTP surface is `/health`, `/info`, `/status`,
`/rpc`, `/stream`, `/shutdown`.

**The socket is keyed by the state directory as well as the project root** (`socketNameFor`:
`r<key>-<tag>.sock`, the tag a hash of the resolved state directory). The rule it replaces - key the
socket by the project root alone - is the one that put two `pi-desk-runtime` processes on one machine:
the endpoint record lives in the state directory, so a checkout with its own `PI_CODING_AGENT_DIR` (a
test run with a scratch agent directory, a second app instance) reads "no endpoint record", concludes
nothing is running, and binds the socket the first runtime is listening on. The first runtime keeps
running with its clients connected to an inode that is no longer bound, and every one of their calls is
answered `unauthorized`. Keying the socket and the record together makes the two namespaces the same
width, and the supervisor's parity check (`bin/runtime.mjs` `runtimeSocketPath` against
`socketPathFor`) is what stops the two sides drifting apart again.

**A socket a live listener answers is never removed.** `cleanStaleSocket` asks the operating system
(`socketHasLiveListener`: a connect to a listener succeeds, a leftover file answers `ECONNREFUSED`)
and not only the record in its own state directory - "my directory has no record of it" is not evidence
that it is dead, it is evidence that it is somebody else's. `socketOccupantReason` says who owns it;
the runtime refuses to bind over a live listener and exits; `bin/runtime.mjs` refuses to spawn over
one, in `start` and in `--foreground`. The supervisor's stale-record cleanup unlinks a socket only when
its record's process is gone *and* nothing answers it.

A record is trusted only while its process is alive, its heartbeat is recent, and its socket exists.
A stale record is removed and named; the app never connects to a leftover socket file, because a
socket path is an inode that can be owned by whatever process created it next.

## Ownership, stated in one test

`lib/runtime-architecture.test.mjs` asserts that the web process cannot reach `lib/rpc-manager.ts`
— walking the real import graph from the app's routes, components, hooks and server hooks. That is
the architecture: if a web module loads that file, the Next.js process holds sessions, restarting
it kills running agents, and two processes own the same session file. Routes that need a session
ask `lib/runtime-client.ts`; a live `SessionManager` read goes through `getLiveSessionView()`
(`session.manager`), an extension's tool list and a chat's policy through `session.chatAccess`, a
title through `session.autoName`, background tasks through `lib/background-tasks/client.ts`.

The same test asserts the runtime *does* reach it — a refactor that deleted the runtime would turn
the first assertion green. And it asserts one registry: `globalThis.__piSessions` exists in exactly
one file.

## The install tree: `npm ci` under a live runtime

A detached runtime outlives the web process on purpose, and it survives a `next dev` restart, a config
change and Ctrl-C. What it cannot survive is an install in its own checkout, and this was measured:
`npm ci` in a checkout whose dev server and runtime were live. Node **closes the fd of a module source
once it has compiled it**, so the running process holds nothing on the files npm deletes — `lsof`
reports zero deleted handles, `/health` (an in-memory answer) keeps saying `ok`, and the first thing
that fails is a *lazy* import resolved by path. The measured error named
`@earendil-works/pi-ai/dist/api/openai-completions.js`, imported from
`…/openai-completions.lazy.js`, whose body is `lazyApi(() => import("./openai-completions.js"))`.

That runtime is worse than a dead one. `ensureRuntime` adopts any runtime that answers `/health` — the
rule that makes pressing `npm run dev` twice safe — so every web restart adopted the same process that
could no longer load its own code, and the client stayed `connected` to it: a healthy socket ends no
stream, so no reconnect ever ran. Force-killing the web server recovered the checkout, because the
*runtime* was the thing that had to die; restarting Next never could.

The fact `/health` cannot fake is the **install fingerprint**: npm's install receipt,
`node_modules/.package-lock.json`, which npm rewrites **with a new inode** at the end of every install.
Measured, and the rule follows the measurement: `npm ci` leaves the `node_modules` directory's own
inode alone, gives the receipt a new inode, and leaves the receipt untouched when a dev server writes
`node_modules/.cache` — the false positive that would stop a runtime for a reason that changed nothing.
The receipt's *mtime* is reported and never compared: a `touch`, a restore, a copy and a clock all move
it.

`lib/runtime-install-stamp.mjs` is the one implementation (plain JavaScript, because the plain-node
supervisor must read it; `lib/runtime-install-stamp.d.mts` is its typed face, and the stamp's shape is
wire vocabulary in `lib/runtime-protocol.ts`). Three things follow from a drift:

- **The runtime reports it.** `/health` and `/status` carry `installStamp` and, once the guard has seen
  the drift, `installDrift` in words an operator can act on. Reads stay open — what this process
  compiled works, and a page has to finish reading the conversation that is ending — while mutating
  methods are refused with `runtime_shutting_down` and `data.installDrift`, because a new session, tool
  call or MCP child is loaded lazily out of a tree that is gone.
- **The runtime retires itself**, on the second consecutive sighting (five seconds apart, so an
  install's legitimate remove-then-write window cannot kill running sessions). It goes through its own
  stop path: runs journalled, listener closed by its owner, endpoint record removed. Nothing outside
  ever unlinks a socket a live listener answers, and that rule is untouched.
- **The supervisor replaces it.** `ensureRuntime` compares the runtime's stamped tree with the tree on
  disk. Match → adopt, as always, and a runtime reporting **no** stamp is *unknown*, never stale:
  refusing to adopt an older build's runtime would wedge a healthy checkout. Drift → ask that runtime
  to retire (`/shutdown`), wait for its address to be free, start a fresh one, and report
  `replacedInstallTree`. It never signals a runtime, never unlinks its socket, and refuses rather than
  binding over a live listener.

The install side is `npm run ci:safe` (`scripts/reinstall-deps.mjs`), because plain `npm ci` in a live
checkout is what arranged the outage — and because that command fails on its own terms too: npm tears
the tree down with parallel workers and `rmdir`s each directory, so anything that re-creates an entry in
a directory it just emptied (a live server, a second npm, an MCP `npm exec`, a watcher) produces
`ENOTEMPTY: directory not empty, rmdir node_modules/<pkg>` — which is why the same command succeeds
when a human repeats it six seconds later. `ci:safe` takes a per-checkout lock, stops this checkout's
runtime through its own graceful stop, **refuses** to install under a dev server serving that checkout
(`lsof` answers which processes have the directory as their cwd; `--stop-server` says stop it), parks
`node_modules` with one atomic `rename` so npm never tears a live tree down in place, installs, retries
once on `ENOTEMPTY`, and sweeps the parked trees where a busy directory cannot fail the install.

## The shape of an answer: JSON, and flat where depth is the data

Every runtime answer passes through `wireSafe()` (`lib/runtime-protocol.ts`) before the transport
serializes it: functions become absent, `bigint` becomes its text, a `Date` its ISO string, an
`Error` a plain `{ name, message, … }`, `undefined` drops out of objects. That is all it is for. It
**has no depth cap and never had a reason for one**, and its cycle test is the current path, not a
set of everything it has seen. Both rules came out of the same outage, in which opening any live
session answered HTTP 500 with "Cannot read properties of undefined (reading 'length')":

- A session tree is a chain as long as the session — `SessionManager.getTree()` nests one node per
  entry. A depth cap of 12 replaced a deep node's `children` with the string `"[max depth]"`, and
  `projectTreeForResponse` iterated that string's characters and read `"s".length` as a node.
- `getEntries()` and `getTree()` hand out the **same** entry objects. A value reached twice is a
  shared reference; a global visited set marked the second arrival, so every tree node's `entry`
  became the text `"[circular]"`.

Depth that is the data is flattened, not sanitized away: `session.manager` answers `tree` as a flat
list of `{ id, parentId, children: <ids>, label? }`, and the client rebuilds the nested nodes the
routes already read. `lib/session-tree-wire.ts` owns both halves (flatten, rebuild, pre-order, and
the SDK's own root rule: a first entry, a self-parented entry, an orphan), because the two directions
of one format must not drift. Pre-order is load-bearing: `getTree()` has sorted each node's children
by timestamp, and the rebuild attaches them in list order.

Why flat rather than a bigger cap: `JSON.stringify` recurses, and a 5000-level chain overflows the
stack while the runtime serializes the answer — measured. Flat, the payload is shallow at any session
length, and each entry is serialized once (a nested tree sent every entry twice: once in `entries`,
once inside its node). `session.liveRead` carries no tree at all; its callers read entries, leaf and
path, and the tree has its own method and its own format.

Size is the transport's problem and it names itself: a response over `RUNTIME_MAX_RESPONSE_BYTES` is
answered `payload_too_large`, which is news, not a mangled session.

Files: `lib/runtime-protocol.ts` (`wireSafe`), `lib/session-tree-wire.ts`, `runtime/host.ts`
(`session.manager`, `session.liveRead`), `lib/runtime-client.ts` (`getLiveSessionView`).
Tests: `lib/runtime-endpoint.test.mjs` (the sanitizer: a deep chain intact, a shared reference twice,
a real cycle marked), `lib/session-tree-wire.test.mjs` (flatten/rebuild, and the host's answer through
the JSON round trip into `projectTreeForResponse`).

## Events, sequences, and the replay gap

The runtime numbers every frame it publishes. A browser's SSE stream is fed from that numbering,
and the runtime keeps a bounded replay window (`RUNTIME_REPLAY_MAX_EVENTS` / `_MAX_BYTES`).

- A client reconnects asking for the sequence it last applied and gets the frames after it.
- A client asking from before the window gets a `replay_gap` frame naming what it missed.
- The web client raises `RUNTIME_REPLAY_GAP_EVENT` to its session listeners, and
  `lib/agent-event-stream.ts` **closes the browser's stream** so the page re-snapshots from the
  authoritative routes.

A page is never handed a timeline with holes in it and no notice of the holes. A page that
reconnects to a runtime that kept its events sees no interruption at all.

## Connection states, in the UI

`lib/runtime-client.ts` models one connection: `connecting`, `connected`, `reconnecting`,
`disconnected`, `unavailable`, `incompatible`. It keeps one global `/stream` per web process,
mirrors the session list, the running ids, the awaiting-input ids, the completion-suppression marks,
the subagent marks and the background-task counts, and re-snapshots them after every reconnect.
`hooks/useRuntimeStatus.ts` and `components/TopbarRuntimeStatus.tsx` put the state in the title row,
over the app's one shared `app-events` stream (`lib/app-events/topics.ts` — a runtime chip opens no
connection of its own; the browser's pool is the scarce resource).

The states mean different things, and the words say so:

- **Connecting / Reconnecting** — the app is coming back to a runtime that is *still working*. The
  agent, its tool calls and its MCP children are alive in the other process.
- **Disconnected** — the connection dropped and has not come back; the run is unaffected.
- **Not running** — nothing is running, and the message names the command that starts it.
- **Incompatible** — a runtime speaking a protocol this web build does not, with the restart
  command.

A browser disconnect never aborts an agent. The event stream's cancel path releases the session's
idle timer (`session.release`) and counts the stream out; the run continues.

**A refusal is not an outage, and it is not retryable.** `unauthorized` means the record and the
socket do not agree - the address belongs to a runtime this record's token does not open. The client
closes the transport, drops the state to `disconnected` with the socket path in the message, and the
next request re-reads the record (a runtime that stopped publishes its replacement's, which is the
self-heal). What it must not do is keep the state `connected`: `connectRuntime` short-circuits while
the state is `connected`, so a wedged transport means every route answers 500 forever - which is what
the sidebar's "Could not load conversations", the task card's `Request failed (500)` and the composer's
`HTTP 500` all were, over two healthy runtimes.

Routes answer a runtime outage through `lib/runtime-http.ts`: the runtime's `code` and its sentence in
the body, and a status that means *the server side is not ready* (503, and 504 for a timeout). A route
that catches is also a route that keeps the rejection inside the request: a runtime call that reaches
Next uncaught is logged as `unhandledRejection` and answers a bare 500, and the composer printed
`HTTP 500` while the runtime's own instruction sat in the response body - so `useAgentSession` reads
the body, not the status. `/api/sessions` goes further and degrades: the disk scan is the conversation
list and the runtime only adds the live state to it, so an outage answers that list with
`runtimeAvailable: false` and the reason, and the sidebar keeps its projects. The Tasks page answers
`{ tasks: [], error }` with 503, and `groupTasks` refuses to render a payload that is not a list - one
route answered `{ tasks: <Promise> }` (`JSON.stringify` of a promise is `{}`) and `snapshots.map` took
the page down.

## Idempotency

A mutating call (`RUNTIME_MUTATING_METHODS`: a prompt, a steer, an abort, a start, a shutdown, a
task action) carries a client-generated key. The runtime caches an answered key's result for
`RUNTIME_IDEMPOTENCY_RETENTION_MS`, so a prompt the web process sent, lost its reply to a dropped
connection, and is retrying does not run twice. `bin/runtime.mjs` locks a start with the same
rule: a start whose child died without publishing an endpoint leaves a record that says so, and a
second start refuses to spawn a parallel runtime over it.

## What a restart does and does not survive

- Web restart: sessions, running tool calls, MCP children, extensions, event sequences survive.
- Runtime restart: sessions are flushed and closed, MCP children stop. The runtime writes
  `runtime-state.json` naming why it stopped and which runs were active; `interrupted` in
  `status` carries them, and the UI names them. A run in flight at a hard kill cannot be resumed
  and is reported as interrupted, not silently dropped.
- A runtime that dies is *not* auto-restarted by the web process, on purpose: restarting it would
  destroy the sessions of everyone using the app, so the app says the runtime stopped and gives the
  command. The supervisor adopts a live runtime instead of starting a second one.
- An install in the checkout (`npm ci`) **is** a restart of the runtime, and the one restart that is
  forced: the dependencies it loads lazily are gone. It reports the drift, retires itself, and the
  supervisor starts a runtime built from the tree that is on disk — see
  [the install tree](#the-install-tree-npm-ci-under-a-live-runtime).

## Development switches

`PI_RUNTIME_STATE_DIR`, `PI_RUNTIME_SOCKET_DIR`, `PI_RUNTIME_INSTANCE_KEY`, `PI_RUNTIME_TRANSPORT`
(`unix`/`tcp`), `PI_RUNTIME_PORT_MIN`/`PI_RUNTIME_PORT_MAX`, `PI_RUNTIME_CWD`,
`PI_RUNTIME_PROJECT_ROOT`, `PI_RUNTIME_LOG`, `PI_RUNTIME_NO_REEXEC`.
`PI_RUNTIME_INSTALL_GUARD_MS` / `PI_RUNTIME_INSTALL_GUARD_CONFIRMATIONS` set the install tree's clock
(five seconds, two sightings by default): the guard has to be slower than an install's
remove-then-write window, and a test that watches a runtime retire should not have to wait ten seconds.

A launcher honours these from its own environment, which is a trap and not a bug: the Pi desktop app's
shell exports `PI_RUNTIME_CWD`, `PI_RUNTIME_PROJECT_ROOT`, `PI_RUNTIME_LOG` and
`PI_RUNTIME_ENDPOINT_FILE` for the checkout it launched from, and `scripts/dev-server.mjs` passes
`process.env.PI_RUNTIME_CWD ?? pkgDir` to `ensureRuntime`. Measured: `npm run dev` in a **worktree**, from
that shell, printed `Pi SDK runtime: adopted the runtime already running for this checkout (pid 46736,
unix) · log …/runtime-502048e39f862bd0.log` — a record of the **main** checkout. So the launcher's own line
is the thing to read: it names the adopted pid and the log path, and that is the runtime the app is talking
to. Unset the four variables (or use a normal terminal) to work on a checkout's own runtime.

## Tests

`lib/runtime-endpoint.test.mjs` (discovery, staleness, the layout the supervisor and the client
must compute identically - the endpoint path **and the socket path** - the launcher rules, and that
`cleanStaleSocket` leaves a socket a live listener answers alone, proved against a real Unix socket),
`runtime/runtime-ownership.test.mjs` (the outage with real processes: two checkouts of one project root
in two state directories stay two runtimes, each record opening only its own runtime; and a record that
names a socket it cannot open, which leaves the client `disconnected` with the socket named; and the
install tree — a real runtime, its receipt replaced under it, reports the drift on `/health`, retires
itself and removes its own record, and `ensureRuntime` starts a replacement stamped with the tree that
is on disk), `lib/runtime-install-stamp.test.mjs` (the fingerprint and the drift rule, including the two
measured facts: `npm ci` replaces the receipt's inode, and a `node_modules/.cache` write is not drift;
and the guard's confirm-then-stop), `runtime/runtime-install-guard.test.mjs` (the host's gate: reads
answered, mutating calls refused by name, `/health` and `/status` telling the truth), and
`scripts/reinstall-deps.test.mjs` (the lock, the refusals, the park, the `ENOTEMPTY` retry, the sweep —
the install itself is injected, so the suite reaches no network),
`lib/runtime-architecture.test.mjs` (ownership, the
one registry, local-only, no abort on disconnect, the UI states), `runtime/events.test.mjs`
(the numbering, the window, the gap), `runtime/process.test.mjs` (a real runtime process: health,
info, RPC, auth, protocol refusal, idempotency, replay, and the shutdown record). The modules the
web process loads are strip-types-safe, and the architecture test says so — a type form `node
--experimental-strip-types` cannot erase breaks the suite in a way that reads as a test bug.

The live process test earned its keep. Seven defects survived the type-checker and the static
architecture test, and each one made the runtime unusable — every one is a shape a mock cannot
catch, because a mock answers:

- `runtime/start.mjs` imported `main.ts` without calling `main()`. The runtime exited cleanly in
  half a second, wrote no endpoint record, and every launcher reported "not running" for a process
  that had never done anything.
- `RuntimeTransport.postRaw` set `Content-Length` and never called `req.end(body)`: every POST hung
  until the client's own timeout, so a running runtime looked dead.
- `getRaw` never ended its GET, so `/info` hung the same way.
- `health()` asked `POST /health`; the runtime answers `GET /health`.
- The one-shot request timeout was applied to `/stream`, so a working event stream was destroyed by
  its own client.
- `events.replay` spread the frame **array** into an object, so a replay answered `{ window }` with
  no `frames` key at all — an empty replay had no list to read.
- The event log called an empty window a gap and never counted evictions, so a genuine gap went
  unreported while a fresh runtime reported one.

`runtime/events.test.mjs` pins the last of those at the log itself: sequence, filtering, the bounded
window, and `replay_gap` only when frames were **dropped**.

## Testing the split without a process per suite

`runtime/host-harness.mjs` runs the runtime's **host in the test process** and installs it as the
answer to the web client's requests:

```js
const runtime = await withRuntimeHost(t, { agentDir });   // t.after() stops it
```

The seam it installs is `setRuntimeRequestHandlerForTests` in `lib/runtime-client.ts`, and the
handler lives on `globalThis` under a named key because the suites load modules through their own
loader: a module-level variable would belong to one copy of the file while the code under test holds
another. (The session registry is a global for the same reason.) Nothing in the app sets it; the
transport is production's only path.

Why this shape: after the split, a suite that seeds `globalThis.__piSessions` and expects the web
process to report those sessions is asserting a behaviour that no longer exists. The host harness
keeps the assertions about the **contract** - what the web process asks and what it does with the
answer - and runs the runtime's real dispatch to answer, in one process, at suite speed.
`runtime/process.test.mjs` remains the proof that the same code runs as a separate process.

The suites that drove sessions in process now install the harness: `lib/debug-snapshot.test.mjs`,
`lib/server-memory.test.mjs`, `lib/session-entry-read.test.mjs`. `withRuntime()` in
`runtime/process.test.mjs` is the same idea with a real child process, for suites that need one.

Three behaviours the migration made explicit, because the tests were the place they showed up:

- **A session that cannot answer one question is answered "no", not as an error.** `status`,
  `health`, `session.exists` and the session-info poll ask each session's state separately
  (`sessionStateFlag` in `lib/rpc-manager.ts`, `alive`/`flag` in `runtime/host.ts`), and
  `getRpcSessionInfos()` reports the sessions it could not describe (`getLastSessionInfoSkips()`)
  instead of throwing. These polls back the runtime's status, the running feed, the memory valve and
  the debug panel at once: one session whose SDK object throws - a version skew, a broken extension,
  a session mid-teardown - must not blackhole all of them.
- **The memory buckets name the process their numbers come from**: `sessions.live (runtime)` and
  `mcp.servers (runtime)`. The web process does not hold the transcripts or the MCP children, so a
  figure taken from its own registry is a number invented for sessions it does not have.
  `lib/server-memory.test.mjs` asserts a registry seeded in the web process moves nothing.
- **An entry read is asked, not inferred.** `readSessionEntryById` asks the runtime for its live
  entry (`session.entry`), takes the session's path from the runtime (`session.exists`) and falls
  back to the file. The live read is the only source for an entry the file has not flushed (#1812),
  and "the runtime holds this session" is a question to the runtime, not a guess from a cache.

## Known gaps, stated plainly

The app's integration tests that drive sessions in process (`jiti.import(".../lib/rpc-manager.ts")`
— 57 files) predate the split. They need a runtime in the harness; `runtime/process.test.mjs`'s
`withRuntime()` is that harness and is factored for reuse. Until they are moved, those suites
describe the in-process core (which the runtime still uses unchanged) and not the routes.

A live session read answers the session's **whole entries array** (`session.manager`,
`session.entries`), so a session's size is the payload's bulk on every page load of a live session.
Measured on this machine: opening a 4646-entry / 48 MB session took the web process down. The flat
tree removed the tree's duplicate of every entry; what is left is the entries themselves. A live read
wants the windowed, paginated shape the file path already has, and the transport's cap wants to be a
page's size, not a session's.
