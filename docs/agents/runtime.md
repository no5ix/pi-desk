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
npm run runtime:memory   # where its bytes are: sessions, replay, caches, limits, trend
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

The Next.js server has a log of its own beside it: `<stateDir>/next-<key>.log`. Every launcher
(`scripts/dev-server.mjs`, `start-server.mjs`, `web-dev.mjs`, `lan-server.mjs`) tees the child's
stdout and stderr — every byte goes to the launcher's own stdout/stderr **and** into the file
(`bin/server-log.js`) — so `npm start` in Terminal.app still prints every error it printed,
`npm run dev | tee log` still receives them, and the gateway a `--bg` runtime started has a file
that names the server's lines instead of burying them in `runtime-<key>.log` beside memory lines.
The tee is the only shape: handing the log's fd to the child is the cheaper answer and it is
wrong, because the launcher's stdout is what a reader, a pipe, the gateway's log and the launcher
tests read (measured with the fd shape: the port-launch fixture's fake Next went silent and its
`NEXT_ARGV` assertion failed). Colours follow the reader — `FORCE_COLOR` is set for the child only
when the launcher's stdout is a terminal, so a piped file stays plain text. The bound is the
runtime log's (`LOG_MAX_BYTES` / `LOG_KEEP_BYTES`, passed by the launcher), and the tee rotates
**through the fd** (truncate, marker, tail it has written): the stream buffers, so a disk-size
check lags the bytes and never fires at a low bound. `PI_WEB_NEXT_LOG=<path>` moves the file,
`PI_WEB_NEXT_LOG=off` declines it and the child keeps the inherited stdio of before;
`npm run runtime:status` prints `next log …`, and every launcher's banner names the file it wrote.
The packaged desktop app is a separate story: its shell writes `server.log` and `desktop.log`
under the OS app log directory (`src-tauri/src/lib.rs`, opened by the "Open log directory"
command), not here.

`bin/server-log.test.mjs` pins the keying, the env switches, the plan (tee, never the fd), the
rotation through the fd, the status line, and that every launcher source carries the tee.

### Who stops it: an agent's teardown

The detachment that lets the runtime survive a web restart is also why an agent leaves one running.
An agent runs a launcher, verifies behavior in the app, kills the dev server, and calls the task
finished — while the runtime, detached in no process group and logging to a file, keeps holding its
sessions, its MCP children, and this checkout's endpoint. One runtime per task, accumulating.

The rule follows the launcher's own line, which is the only statement of who owns the process:

- `Pi SDK runtime: started (pid …)` — the launcher created it for this command, so the author of that
  command (the agent, the developer, the CI job) owns its teardown: `npm run runtime:stop`.
- `Pi SDK runtime: adopted the runtime already running for this checkout (pid …)` — it is somebody's
  daemon already: the user's, or another launcher's. It is **not** the newcomer's to stop. The
  launchers, `npm run ci:safe`, and the install guard deliberately never stop an adopted runtime, and
  an agent that stops one ends the agent sessions of everyone using the app.

Stopping the runtime is `npm run runtime:stop` / `node bin/runtime.mjs stop`, run in the
checkout that owns the runtime: `stop` reads this checkout's endpoint record, probes it, and posts
`/shutdown` over its socket with its token, so the runtime flushes and closes its sessions, stops its
MCP children, writes `runtime-state.json`, and removes its own record. `npm run runtime:status` then
prints `Pi SDK runtime: not running (…)`, and that is the verification an agent puts in its report.
`npm run dev:stop` (`node bin/runtime.mjs dev-stop`) stops the Next.js server first and the runtime
second: the launcher records its `next` child's pid in `dev-server-<key>.json` beside the endpoint
record (rewritten on every restart, cleared on exit), and `dev-stop` signals the launcher, whose
supervised shutdown reaches the server `next dev` forks. Only when the launcher is already gone is
the recorded child signalled directly, and a pid whose command line does not name the launcher is
refused, never signalled.

### The launcher's own shutdown: Next's process tree, and the start-up window

`bin/process-lifecycle.js` is the whole supervision policy for the **Next.js** child, and it is the
half that keeps the runtime rule honest. Two shapes it pins:

- **The child is a group.** `spawnOwnedChildProcess()` starts Next in a process group of its own
  (POSIX), because `next dev` forks the real server as a child of its own: a signal to the spawned
  CLI process alone leaves that server running and holding the port, which is the shape behind
  "the dev server is still on 30141 after I stopped it". A group is signalled only when the child
  leads it and, on Linux, only when `/proc` confirms the group belongs to a process that predates
  the check (a PID is reused, and a group kill aimed at a reused PID reaches a stranger's
  processes). Where that cannot be verified, the single process is signalled and the group is not.
  The **runtime is never in reach**: it is spawned `detached` in a session of its own, so no
  launcher's group kill, and no group at all, names it.
- **Stopping is a ladder.** The signal the operator sent is forwarded, the child gets its grace
  window, and a child that is gone is never chased. The launcher exits once — from the child's
  exit, or from the ladder's release when the child never arrives — and a user-requested shutdown
  prints nothing.
- **The start-up window has a gate.** A launcher starts the runtime before it has a child to
  supervise, and a signal in that window used to be taken by Node's default handler: the launcher
  died and left behind what the start-up had produced. `createTerminationSignalGate()` records the
  signal, runs the launcher's own cleanup, and exits with the conventional status. That cleanup is
  the §7 rule in code: `dev-server.mjs` and `scripts/start-server.mjs` stop a runtime **only** when
  this launcher started it (`adopted !== true`), through `stopRuntime()` over its own socket, and
  print that an adopted runtime keeps running because it is the user's daemon. A launcher never
  signals a runtime process.

`lib/process-lifecycle-termination.test.mjs` measures this on real process trees (a child that
ignores `SIGTERM`, a child that forks a grandchild, a non-detached child whose group *is* the
launcher's), and `lib/process-lifecycle.test.mjs` / `lib/process-lifecycle-restart.test.mjs` keep
the exit taxonomy and the restart budget.

Nothing else is a stop. `pkill`/`killall` cannot tell this checkout's runtime from another checkout's;
a hard kill skips the shutdown sequence and leaves a record a later probe must prove stale; removing
an endpoint record or unlinking a socket takes the address away from a live runtime and strands every
client connected to it. `stopRuntime` asks a runtime that answers, and `cleanStaleSocket` unlinks a
socket only when its owner is gone *and* nothing answers it — the supervisor is the only tool with
that authority, and it is scoped to one checkout ([Ownership, stated in one test](#ownership-stated-in-one-test),
[the install tree](#the-install-tree-npm-ci-under-a-live-runtime)).

Where this belongs in the task is `docs/agents/workflow.md`: teardown is a step of the verification
sequence, before the final report, and it applies to blocked work exactly as it applies to finished
work.

## What ends the process: a client that hung up is not a crash

The runtime's `uncaughtException` handler exits, because a bug in the process that owns every
`AgentSession` is the reason to stop and let the supervisor restart it. It is not a general "any
error" valve, and one TCP peer used to be able to end every session in the process:

```
[runtime] FATAL Error: read ECONNRESET
    at TCP.onStreamRead (node:internal/stream_base_commons:221:20)
[pi-web] the Pi SDK runtime (pid 21016) is gone; stopping the Next.js server it started.
```

`runtime/crash-policy.ts` is the rule. A connection-level fault - a `code` of `ECONNRESET`,
`ECONNABORTED`, `EPIPE`, `ENOTSOCK` or `ERR_STREAM_*`, or Node's bare `read ECONNRESET` /
`write EPIPE` / `socket hang up` message when a wrapper dropped the code - is logged, counted and
survived: a peer hanging up says nothing about the health of the sessions this process serves, exactly
as a late promise rejection says nothing (which is what the `unhandledRejection` handler has always
said). One line per code per fifteen seconds, with the suppressed count in it, so a storm of
HMR reconnects cannot bury `PI_RUNTIME_LOG`. Everything else - a `TypeError`, an assertion, a
`Cannot find module` - stays fatal, writes `crash-<runtimeId>.log`, exits 1. `ECONNREFUSED` and
`EAI_AGAIN` are deliberately **not** tolerated: they name a missing error handler in our own code, and
a classifier that absorbs them hides the bug it should be reporting.

The load-bearing half is at the sockets, not at the gate. **Node's HTTP server stops answering
socket errors the moment it hands the connection to the `upgrade` handler** - a websocket becomes
this process's raw `net.Socket`, detached - and `runtime/gateway.ts` proxied websockets by piping one
raw socket into another with no `error` handler on either. The fault arrives from either end of that
pair: the read side (`read ECONNRESET at TCP.onStreamRead`) and the write side (`write EPIPE at
afterWriteDispatched`, a pipe's data handler writing into a socket whose peer is gone - the second
outage reported here, whose launcher line said `pid 1` because the runtime was already gone and the
launcher had been reparented to init). One guard per socket owns both directions, and measured, a pair
with only one side guarded simply dies on the other. `guardSocket` and `pipeUpgradePair` are
the fix, and `guardSocket` is the pattern for any socket this process takes over: name the side that
hung up in the log, destroy the socket, never re-emit. The gate is the last line, for the sockets
this process cannot guard at the source (a proxy tunnel from `https-proxy-agent`, an SDK's keep-alive
socket, an MCP child's pipe), and a tolerated-fault count that climbs is the report of a socket with
no owner: the gate is evidence about a missing guard, never a licence to leave one out.

The blast radius is why this is not cosmetic: the gateway lives in the runtime process, and both
launchers watch that process's stdin pipe (`bin/parent-death-watch.js`), so one browser tab closing
took the runtime **and** the Next.js server down with it. Tests: `runtime/gateway-socket-resets.test.mjs`
(a real gateway child in front of a fake Next that answers upgrades, streams, and takes uploads: a
reset mid-handshake, mid-stream, mid-upload and mid-tunnel; a 12-socket storm in which every tunnel
closes exactly once and `activeRequests` returns to 0; an unowned listener's socket absorbed by the
crash policy - and, with both defences neutered, the same suite reproduces the reported
`FATAL Error: read ECONNRESET` and exits 1), `runtime/crash-policy.test.mjs` (the class boundaries,
the storm window, and the fatal path kept intact).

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

**The rule, first: the runtime is the user's daemon, and no install, no web restart and no guard stops
it.** It is ended by the user (`npm run dev:stop`, `node bin/runtime.mjs stop`, `runtime.shutdown`,
`SIGINT`/`SIGTERM`) and by its own crash. The user runs `npm ci` many times a day and needs their
agents served through it, so this section is about *reporting* a tree that moved, never about killing
the process that is serving them.

The measured hazard is real, and the fingerprint exists to see it. Node **closes the fd of a module
source once it has compiled it**, so after `npm ci` a running process holds nothing on the files npm
deleted — `lsof` reports zero deleted handles, `/health` (an in-memory answer) keeps saying `ok`, and
the first visible failure is a *lazy* import resolved by path. The measured error named
`@earendil-works/pi-ai/dist/api/openai-completions.js`, imported from
`…/openai-completions.lazy.js`, whose body is `lazyApi(() => import("./openai-completions.js"))`.

What the first answer to that hazard cost is also measured. The runtime used to retire itself on the
second drift sighting, and the user's `npm ci` habit turned that into an outage: their own log shows
the runtime stopping, restarting, and stopping again, while **six agent runs were active** — over
rewrites that changed nothing (the receipt was `434098 bytes` at every boot, a new inode each time).
`--keep-runtime` could not work, because the script's flag and the runtime's guard were two different
killers. The fingerprint's job is therefore to tell the two rewrites apart.

The fact `/health` cannot fake is the **install fingerprint**: npm's install receipt,
`node_modules/.package-lock.json`, plus its **bytes** (sha256), its inode, its size, and the app
version. Measured, and the rule follows the measurement: `npm ci` leaves the `node_modules` directory's
own inode alone, gives the receipt a new inode, and leaves the receipt untouched when a dev server
writes `node_modules/.cache` — the false positive. The receipt's *mtime* is reported and never
compared: a `touch`, a restore, a copy and a clock all move it. The receipt's `packages` map carries
every installed package's version, resolved target and `integrity`, so **equal bytes means npm resolved
and wrote the identical set** — and the native payload `bin/prepare-terminal.js` stages in `postinstall`
is derived from that set, so equal bytes cover it too. That is what makes "identical" a claim the
runtime is entitled to make about the code it loads lazily.

`lib/runtime-install-stamp.mjs` is the one implementation (plain JavaScript, because the plain-node
supervisor must read it; `lib/runtime-install-stamp.d.mts` is its typed face, and the stamp's shape is
wire vocabulary in `lib/runtime-protocol.ts`). Its verdict carries a `severity`, and every consumer actson the severity:

- `none` — **an identical rewrite.** `npm ci` from an unchanged lockfile moves the inode and keeps the
  bytes. The guard re-baselines the stamp, logs `install tree rewritten with identical content:
  staying`, and says nothing to the UI. This is the common case, and it is not news.
- `transient` — the receipt is gone/appearing: the install's own remove-then-write window. Reported
  only if it outlasts `INSTALL_GUARD_TRANSIENT_MS`, and reported as a sentence, never as an action.
- `changed` — the receipt's bytes moved, or the app version moved. `/health` and `/status` say
  `degraded` and carry `installDrift` in words that name the user's own command (`npm run dev:stop`).
  **Nothing is gated and nothing exits**: every call this process can serve from the tree it booted
  from — reads *and* prompts, tool calls and MCP children — keeps being served. `runtime_shutting_down`
  belongs to a shutdown, and an install is not one.

**The supervisor never replaces a live runtime.** `ensureRuntime` probes `/health`, adopts what answers,
and attaches the drift sentence to the adoption (`{ adopted: true, installDrift }`) plus a line in the
runtime log (`runtime adopted with a moved install tree`). A runtime reporting **no** stamp is
*unknown*, never stale. Moving the daemon to a new tree is a user command, and it is the only way:
`npm run runtime:stop`, `npm run dev:stop`, `restart`, or the install's own `--stop-runtime`.
`runtimeLaunchLine` (`bin/runtime.mjs`) is the shared launcher sentence, so all four launchers
(`dev`, `web`, `start`, `lan`) say the same thing and none can forget the drift.

The install side is `npm run ci:safe` (`scripts/reinstall-deps.mjs`), because plain `npm ci` in a live
checkout is what arranged the hazard — and because that command fails on its own terms too: npm tears
the tree down with parallel workers and `rmdir`s each directory, so anything that re-creates an entry in
a directory it just emptied (a live server, a second npm, an MCP `npm exec`, a watcher) produces
`ENOTEMPTY: directory not empty, rmdir node_modules/<pkg>` — which is why the same command succeeds
when a human repeats it six seconds later. `ci:safe`:

- takes a per-checkout install lock;
- **leaves the runtime running** (the default). `--stop-runtime` asks for the app's graceful stop so the
  next start boots from the new tree. `--keep-runtime` is accepted and is a no-op — old muscle memory
  must never again mean "stop my daemon";
- refuses to install under a dev server serving that checkout (`lsof` answers which processes have the
  directory as their cwd; `--stop-server` says stop it);
- **builds the new tree in a staging copy** (`node_modules.staging-<stamp>`, a sibling of
  `node_modules` so the `rename` that lands it is cheap) and runs `npm ci` **there**, then lands it: one
  `rename` moves the old tree to `node_modules.trash-<stamp>` and the next moves the new one into
  `node_modules`. The install never runs inside the tree a live process is resolving through. This is
  the fix for the outage the park left behind, measured with a real run: `npm run dev`, one prompt, five
  subagents, `npm run ci:safe` twice — four subagent runs died on `Cannot find module
  …/pi-ai/dist/api/openai-completions.js`, a path the park had removed for the length of the install,
  because a live Node process holds no fd on a module it has already compiled and resolves its next
  `import()` against `node_modules/<pkg>` **by path**. The staging copy carries the source (36 MB here,
  under a second; `node_modules`, `.git`, `.next*` and the parked/staging siblings are skipped) because
  `postinstall` runs `node bin/prepare-terminal.js`, which resolves `node-pty` relative to itself. A
  staging install that fails leaves this checkout's `node_modules` exactly as it was — nothing was moved
  — and names the staging copy so the user can read it;
- `--in-place` runs the old shape (park `node_modules`, then `npm ci` here, retried once on `ENOTEMPTY`),
  for a machine without room for a second tree. The parked name is the prefix and nothing more: an
  earlier shape produced `node_modules.node_modules.trash-…`, and because `rmSync … force: true` shrugs
  at a path that does not exist, sweeping a *bare name* from `listParked` silently "succeeded" — a tree
  left by an interrupted run stayed in the checkout forever;
- sweeps the parked trees, where a busy directory cannot fail the install.

**Flags go after `--`.** npm 11 parses a flag written without the separator as its own config: the
user's transcript shows `npm warn Unknown cli config "--keep-runtime"` above a banner of
`node scripts/reinstall-deps.mjs` with nothing after it — the script ran flag-less, and the flag that
meant "keep" produced a stop. So `npm run ci:safe -- --stop-runtime`. As a backstop the flags are also
read from npm's record of a swallowed flag (`npm_config_stop_runtime`, `npm_config_stop_server`,
`npm_config_no_sweep`, `npm_config_cwd`, `npm_config_in_place`), `--force` is argv-only because npm owns
`force`, and the run's first line prints the resolved options — including the install shape — so a lost
flag is visible in the output.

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
and the runtime keeps a bounded replay window (`RUNTIME_REPLAY_MAX_EVENTS` / `_MAX_BYTES` /
`_MAX_FRAME_BYTES`).

- A client reconnects asking for the sequence it last applied and gets the frames after it.
- A client asking from before the window gets a `replay_gap` frame naming what it missed.
- The web client raises `RUNTIME_REPLAY_GAP_EVENT` to its session listeners, and
  `lib/agent-event-stream.ts` **closes the browser's stream** so the page re-snapshots from the
  authoritative routes.

A page is never handed a timeline with holes in it and no notice of the holes. A page that
reconnects to a runtime that kept its events sees no interruption at all.

**The window has three bounds, because two of them bound the wrong thing.** The count bounds the
history and the byte budget bounds the retention; neither bounds **one event**, and the trim loop
used to stop at the last frame, so a 40 MB tool result was "the window": the byte budget was
under-counted by the same size, and every event of history a reconnecting page might have wanted
was gone. `RUNTIME_REPLAY_MAX_FRAME_BYTES` is the bound that does not depend on the window's size:
past the ceiling an event is **delivered to every connected subscriber and not retained**, and the
next client that asks across it is told there is a gap - the same repair an eviction is. Delivery
and retention are separate decisions on purpose: a connected page is not the client the retention
bound is protecting, and a page that is behind an event the window refused must not be told it is
current (`hasGap` counts an unretained sequence, and the gap frame's payload names `evicted` and
`unretained` separately, so a reader can tell a limit that was hit from a payload that was too big).

The byte measure behind all three is `lib/byte-estimate.ts`: it walks a payload with a node budget
and never allocates the thing it measures (`JSON.stringify` per frame built a second copy of every
forwarded message, tens of MB per large tool result, on the one event loop running every agent). It
is UTF-8-aware, so a CJK transcript is not counted at a third of what it costs, and V8-aware, so a
two-byte string is counted at two bytes per character. Above its sampling window it is deliberately
conservative - plain ASCII is charged the wide representation - because one CJK character in a
40 MB tail makes the whole string two-byte on the heap, and a bound that under-counts is a bound
that lies. `lib/byte-estimate.test.mjs` pins all of that, including the two shapes the first
version got wrong (a scaled length that squared the input: a 40 MB string answered as 859 GB; and
scaling container charges that were already complete: 120 MB answered for a 20 MB payload).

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
connection, and is retrying does not run twice. A key whose call is **still running** is not a
second call: the duplicate joins the first execution's promise. `bin/runtime.mjs` locks a start
with the same rule: a start whose child died without publishing an endpoint leaves a record that
says so, and a second start refuses to spawn a parallel runtime over it.

The cache is bounded in **bytes** as well as keys, and each bound is reported: `maxKeys`,
`maxBytes`, `maxValueBytes`. Counting keys was the only bound, and every value is a complete
`wireSafe` answer - a `session.command` snapshot carries the composer queue, and the composer
queue carries base64 images - so 500 keys was tens of megabytes of the long-lived heap, bought
for ten minutes of duplicate-request protection, and it was invisible. An answer over
`maxValueBytes` is returned and **not** cached (the retry that needs it is a small-command retry;
a 40 MB answer's duplicate is a re-read, not a re-run), the total is capped oldest-first, and an
expired entry is dropped on sight **and on the sampler's beat** - a cache that pruned itself only
when a *new* key arrived kept every answer of a busy hour in a process that had gone quiet.

## Memory: the report, the bounds, and what RSS means

`npm run runtime:memory` asks the running runtime where its bytes are. It is answered by the runtime
itself (`runtime.memory`) over its own authenticated socket, so it is local by construction: the
token is in the endpoint record, the socket is 0600, and no route serves it. `npm run runtime:status
-- --json` carries the same report. `--json` prints it verbatim, which is the file to diff against
tomorrow.

It reports, in this order: RSS / heap / external + array buffers; the largest categories; the
sessions with the reason each one is loaded; the streams, RPC calls, tool calls, MCP processes,
listeners, task feeds and composer queues; the replay window (kept, published, trimmed, oversized
and unretained); the idempotency cache (keys, bytes, replays answered, answers refused for size);
the idle valve's own record (last sweep, released totals, the pressure policy's state); the limits
with the environment resolved; and the trend, from a bounded ring of samples the process took on its
own beat. The rows are capped (`--limit`, default 20 on the CLI, 40 in the report) largest-first and
the report says how many it covered.

What it never carries: prompt text, transcript entries, tool output, thinking, credentials,
environment secrets. Sessions are described by ids, cwds, counters and one `stat` of their file -
the byte proxy the idle cap already spends. `runtime/runtime-memory.test.mjs` asserts that, and
asserts the report's limits are the limits the process applies, so a report and a configuration
cannot drift apart. A diagnostic that walks a transcript is a diagnostic that becomes the largest
allocation in the process being diagnosed, and this one is not allowed to be that.

**RSS is reported and explained, and it is not the target.** RSS is the axis that lies about
sessions: it carries allocator pages and native memory that no session release hands back, so a
large resident set with a modest heap is not a session leak, and a policy keyed on RSS would destroy
warm work in a process that had room. The heap is the axis a session release moves. **No maximum RSS
is promised by this code**: the bounds are retention bounds (bytes kept per session, per event, per
cached answer, per sample), and `--max-old-space-size` belongs to `bin/server-flags.js`, not here.

The four settings, all of them retention bounds, all of them reported in `limits.env`:

| Variable | Default | Bounds |
|---|---|---|
| `PI_RUNTIME_REPLAY_MAX_FRAME_MB` | 2 | One retained event. Past it, delivered and not retained, and the next client across it is told there is a gap. Clamped into the window's own byte budget; `0` removes it. |
| `PI_RUNTIME_MEMORY_SAMPLE_MS` / `PI_RUNTIME_MEMORY_SAMPLES` | 60 000 / 2 880 | The trend's beat and depth (48 hours by default). Each sample is a handful of numbers the process already keeps; `0` turns sampling off. |
| `PI_RUNTIME_IDLE_SWEEP_MS` | 300 000 | The runtime's own clock for the idle byte cap. `0` leaves only the event hooks. |
| `PI_RUNTIME_IDEMPOTENCY_MAX_MB` / `_MAX_VALUE_MB` / `_MAX_KEYS` | 16 / 0.5 / 500 | The answer cache, in bytes, in the size of one answer, and in keys. `0` for the value bound means no per-answer ceiling. |
| `PI_RUNTIME_HEAP_PRESSURE_MB` (with `_RECOVER_MB`, `_GRACE_MS`, `_MAX_EVICT`) | **off** | Trigger on measured `heapUsed`; release at most `_MAX_EVICT` eligible idle sessions per sweep, oldest first. The recovery mark only clears pressure mode when measured `heapUsed` falls below it. Session-file bytes are never compared with heap bytes. Off by default because releasing a session costs a cold reopen. Never keyed on RSS. |

### The 4 GB runtime, and what it was

A `pi-desk-runtime` at ~4 GB after ~32 hours was not a heap-limit problem, and it is not solved by
a restart, a bigger ceiling, or a watchdog. The cause was one slot:

`AgentSessionWrapper.onDestroy()` kept **one** callback. `registerRpcWrapper` used it to remove the
wrapper from `globalThis.__piSessions` when it closed. The Pi SDK runtime's `RuntimeHost.watch()`
registers its own release (the event-feed unsubscribe) a moment later, from the registration
listener - and in the runtime process that replaced the registry's hook. Every session the process
ever opened stayed in the registry after it closed: dead, unreferenced by any page, holding its
parsed transcript, its extensions, its widget lines and its MCP host reference, for the whole life
of the process. Both memory valves looked away, correctly by their own rules: the idle byte cap
refuses a wrapper that is not alive, and the idle timer is disarmed at destroy. The web process
could not help - the sessions are not in its process, and its valve measures its own heap.

The hooks are a list now (`onDestroy` pushes; `fireDestroyCallbacks` runs them in registration
order, each isolated from the others' failures). `reapDestroyedRpcSessions()` is the second line:
a sweep that recognises a disposed wrapper **by the wrapper** (`disposeSettledAt`, set when the SDK
session finishes disposing), needs no hook to have fired, and is safe to run at any time - it runs
on the sampler's beat. It reaps *disposed* wrappers, never *closing* ones: a closing wrapper still
owns its session, its extensions may be appending to the JSONL, and a replacement that opens the
file mid-append branches away from that tail. `lib/idle-session-cap.test.mjs` pins the list
semantics, the reaper, and the difference between the two states.

Then the second question, which the old code could not answer at all: **why is this session
loaded?** The idle valve's predicate has several clauses and a boolean return, so the answer was
"not evictable" for every session, every time. Each clause now has a code (`IdleRetentionReason`:
`running`, `browser_listener`, `pending_extension_request`, `active_custom_ui`, `queued_composer`,
`grace`, `no_session_file`, `session_file_gone`, `active_liveness_provider`, `forced_shutdown`,
`not_alive`, `eligible`), the report counts them (`sessions.retainedBy`), and each session row
carries its own. A code is a thing you can act on: `browser_listener` means a page is open, and
`pending_extension_request` means a dialog nobody answered. One case was invisible and unbounded:
a session whose transcript file was deleted behind it. `statSync` threw, the candidate was `null`,
and the parsed transcript was kept forever; it is now a candidate at 0 bytes under its own code.

The runtime also keeps the clock now (`PI_RUNTIME_IDLE_SWEEP_MS`): the byte cap used to run only on
session events, and the periodic valve the web process used to own was left with no caller in the
split, so a runtime whose sessions all went idle at once never swept.

### The costs that are bounded, and the ones that are not

Bounded, and reported: the replay window (count, bytes, per-event ceiling, gap accounting), the
idempotency cache (keys, bytes, per-answer ceiling, expiry on the beat), the sample ring (count),
the memory report (rows, samples), the interrupted-run list (newest 200, with the truncated count
named), the per-session gated event queue (dropped when the session's stream is released), the
start bookkeeping maps (`pruneStartBookkeeping`, on the beat and in the start's `finally`).

Not bounded, and stated here so nobody has to rediscover them:

- **A read of a big transcript parses the whole transcript.** `session.view` and `session.manager`
  go through a live wrapper, and opening a 50 MB session materialises its entry set in the runtime.
  The response is windowed; the wrapper is not, and it is released by the viewer timer, the idle
  timeout, or the byte cap. This is the single largest per-session cost in the process, and the
  report shows it as `bytes` with `viewer: true` and the reason `grace`/`browser_listener`.
  The clean shape is a read that never cold-starts a wrapper.
- **A session the page holds is held by the page.** Lease renewals keep a conversation warm on
  purpose; that is what makes returning to it instant. The runtime's release rule counts *leases*,
  not one web process's stream count, so a second server on the same runtime cannot arm the idle
  timer on a conversation the first one is streaming.
- **Composer queues are global by session id** (`__piComposerQueues`) and hold prompt text plus
  base64 images. They outlive a wrapper on purpose (a queue is restored when the session reopens),
  and they are counted - `queuedComposer` in the report, `queued_composer` as a retention reason.
- **MCP children are released best-effort.** `disposeMcpHost()` is bookkeeping; the runtime's stop
  races every session shutdown against a deadline and exits when the deadline passes. An MCP server
  whose process ignores the shutdown can outlive a runtime stop, and nothing in the repo sends it a
  signal. It is visible as `resources.mcpProcesses` staying above zero after sessions are gone.
- **The endpoint and supervisor records are edited read-modify-write without a lock.**
  `lockPathFor()` exists and has no caller; concurrent launchers for different checkouts interleave
  in `supervisor.json`, whose fields are reporting only (every liveness decision re-reads the
  endpoint record and probes the socket). The runtime's boot-time duplicate check is a probe-then-
  spawn race that the socket bind and the post-publish name-check resolve.

## What a restart does and does not survive

- Web restart: sessions, running tool calls, MCP children, extensions, event sequences survive.
- Runtime restart: sessions are flushed and closed, MCP children stop. The runtime writes
  `runtime-state.json` naming why it stopped and which runs were active; `interrupted` in
  `status` carries them, and the UI names them. A run in flight at a hard kill cannot be resumed
  and is reported as interrupted, not silently dropped.
- A runtime that dies is *not* auto-restarted by the web process, on purpose: restarting it would
  destroy the sessions of everyone using the app, so the app says the runtime stopped and gives the
  command. The supervisor adopts a live runtime instead of starting a second one.
- An install in the checkout (`npm ci`) is **not** a restart of the runtime, and nothing forces one.
  The tree the runtime boots from is never swapped under it: an install that rewrote the same content
  changes nothing at all, and an install that really changed the tree is reported (`degraded`, plus the
  sentence naming `npm run dev:stop`) while the daemon keeps serving the agents that are running.
  Moving it is the user's command, and `npm run ci:safe -- --stop-runtime` is the install that asks
  first — see [the install tree](#the-install-tree-npm-ci-under-a-live-runtime).

## Development switches

`PI_RUNTIME_STATE_DIR`, `PI_RUNTIME_SOCKET_DIR`, `PI_RUNTIME_TRANSPORT`
(`unix`/`tcp`), `PI_RUNTIME_PORT` (a fixed TCP bind port; the default is 0, "ask the kernel"),
`PI_RUNTIME_CWD`, `PI_RUNTIME_PROJECT_ROOT`, `PI_RUNTIME_LOG`, and the memory settings in the table
above (`PI_RUNTIME_REPLAY_MAX_FRAME_MB`, `PI_RUNTIME_MEMORY_SAMPLE_MS`, `PI_RUNTIME_MEMORY_SAMPLES`,
`PI_RUNTIME_IDLE_SWEEP_MS`, `PI_RUNTIME_IDEMPOTENCY_MAX_MB`, `PI_RUNTIME_IDEMPOTENCY_MAX_VALUE_MB`,
`PI_RUNTIME_IDEMPOTENCY_MAX_KEYS`, `PI_RUNTIME_HEAP_PRESSURE_MB`, `PI_RUNTIME_HEAP_RECOVER_MB`,
`PI_RUNTIME_HEAP_PRESSURE_GRACE_MS`, `PI_RUNTIME_HEAP_PRESSURE_MAX_EVICT`).
`PI_RUNTIME_INSTALL_GUARD_MS` / `PI_RUNTIME_INSTALL_GUARD_CONFIRMATIONS` / `PI_RUNTIME_INSTALL_GUARD_TRANSIENT_MS`
set the install tree's clock (five seconds, two sightings, three minutes of tolerated absence by
default): the guard has to be slower than an install's remove-then-write window, and a test that watches
a drift report happen should not have to wait ten seconds. The guard **only reports** - these numbers
change how fast the app learns, never whether a runtime survives.

`PI_RUNTIME_INSTANCE_KEY` is read on **both** sides, and the two sides must agree: it replaces the
project root as the key of the endpoint record, the socket name and the supervisor's entry
(`lib/runtime-endpoint.ts`). Set it for the runtime process alone and the runtime publishes a record
nobody looks for - the supervisor polls `endpoint-<key for the cwd>.json`, times out after 45 seconds
and says "no endpoint record", while the log five lines up says Ready. That asymmetry is the shape of
a "the runtime starts and the app cannot find it" bug, so a launcher that sets it sets it for the
child and the parent in the same environment, and a developer who sets it in a shell exports it to
both.

Three names that used to be listed here are **not read by any production code**: `PI_RUNTIME_PORT_MIN`,
`PI_RUNTIME_PORT_MAX` and `PI_RUNTIME_NO_REEXEC`. There is no port range the runtime consults - it
binds the address the endpoint record names, `PI_RUNTIME_PORT` or 0 - and there is no re-exec switch.
`runtime/process.test.mjs` sets `PI_RUNTIME_PORT_MAX` in the child's environment; it is inert, and
removing it from that harness was measured to change which port the TCP branch lands on, so the name
stays set there and the doc is the place the truth is stated. A switch that is documented and not
read is a switch a person sets and then debugs by.

The gateway that fronts this process for the tailnet has its own switches:
`PI_WEB_DISABLE_GATEWAY=1` keeps the runtime from binding it at all; `PI_WEB_GATEWAY_PORT` moves it
off 30141 for a test on an ephemeral port (`startRemoteGateway` returns the bound port and prints it
in its "listening on" line, and only 30141 is registered with Tailscale Serve); `PI_WEB_GATEWAY_NEXT_PORT`
(30142) is the loopback port it proxies to and starts on demand; `PI_WEB_GATEWAY_IDLE_TIMEOUT_MS` is
the idle grace that stops Next.js again (three minutes, `0` = never); `PI_WEB_GATEWAY_ACTIVITY_TIMEOUT_MS`
is the ceiling on how long an owned Next.js stays up with no request **starting or completing**, open
streams included (thirty minutes, `0` = never). None of them ends a runtime;
the gateway is a listener inside it, and its sockets are guarded - see
[what ends the process](#what-ends-the-process-a-client-that-hung-up-is-not-a-crash).

**The gateway's sleep rule is keyed on requests, not on connections, and it refuses twice.**
The grace elapses only while **no request is in flight**, and the app keeps its event streams open
for the whole life of a page: app-events, an agent stream, a file-watch stream and the running-tasks
stream are four requests that never finish. A page that is open and silent is therefore counted as
activity forever and the three-minute grace never runs (measured on a live gateway: `activeRequests: 4`,
a browser on six idle connections, its Next.js 35 minutes past the grace - the report "I disconnected
for five minutes and the Next.js server is still running"). The activity ceiling is the rule that
answers it: a page that is *used* starts and completes requests, a page that is only open does not.
The two refusals, both of them reported rather than silently inert:

- **The gateway never stops a Next.js it did not start** (AGENTS §7). When a listener is already on
  the Next port - a terminal's `npm run dev`, a server left by an older generation - the gateway
  *attaches*: it proxies, logs one line naming the server it cannot stop, and the status answers
  `next: "running (not started by this gateway)"`, `nextOwned: false`, `idle.state: "not-owned"`.
  Before that the promise sat inert with no trace at all: `next: "running"`, `activeRequests: 0`,
  forever - which is the other half of the report above, and the half a developer hits by testing
  `--bg` with a dev server already running in a terminal.
- **A run in progress is waited out.** Stopping the web process never ends an agent run (every
  AgentSession lives in the runtime), but it does cut the page's streams, and a reader watching a
  long run has done nothing wrong. The rule defers while the runtime reports `running > 0`
  (`idle.state: "waiting-for-run"`, re-armed each minute, bounded at 30 minutes so a session that
  never settles cannot mean forever), and a health read that throws counts as busy.

The rule is re-evaluated on a five-second beat, so a stream whose `close` never lands (a phone that
roamed, a tab the OS froze) can no longer leave the clock unarmed and the server awake forever; and
stopping the owned launcher releases every request proxied to it, because a body truncated by a FIN
mid-chunk is announced by `close`, never by `end` or `error` (measured: `activeRequests: 1` parked on
a stream with no server behind it). `/__gateway/status` answers the whole decision - `next`,
`nextOwned`, `activeRequests`, `idleTimeoutMs`, `activityTimeoutMs`, `idle.{state,idleMs,stopInMs}` -
so "why is the server up?" is one request, not a debugger. Tests:
`runtime/gateway-idle-stop.test.mjs` (a real gateway child in front of a stub launcher that signs its
own death: the grace stops its own server, an open event stream buys no immunity, an attached server
is never stopped and says so, a run defers) and `runtime/gateway-socket-resets.test.mjs` (the sockets).

A launcher honours these from its own environment, which is a trap and not a bug: the Pi desktop app's
shell exports `PI_RUNTIME_CWD`, `PI_RUNTIME_PROJECT_ROOT`, `PI_RUNTIME_LOG` and
`PI_RUNTIME_ENDPOINT_FILE` for the checkout it launched from, and `scripts/dev-server.mjs` passes
`process.env.PI_RUNTIME_CWD ?? pkgDir` to `ensureRuntime`. Measured: `npm run dev` in a **worktree**, from
that shell, printed `Pi SDK runtime: adopted the runtime already running for this checkout (pid 46736,
unix) · log …/runtime-502048e39f862bd0.log` — a record of the **main** checkout. So the launcher's own line
is the thing to read: it names the adopted pid and the log path, and that is the runtime the app is talking
to. Unset the four variables (or use a normal terminal) to work on a checkout's own runtime.

## Tests

`runtime/replay-pressure.test.mjs` (the window under a long run: twenty thousand frames of the sizes
a run actually produces, a quarter of them over the per-event ceiling, and the assertions are the
bounds themselves - bytes, count, `published == retained + trimmed + refused`, a live subscriber
delivered every frame while the window refused some of them, a cursor behind a refused event answered
as a gap and a cursor in front of it not, and the same bounds at 200 frames and at 200 000),
`runtime/runtime-idempotency.test.mjs` (the answer cache in a real host, driven through the dispatch a
prompt goes through: keys bounded and the overflow counted, a retry answered with the first answer and
counted as a hit, an unkeyed request adding no entry, expiry on a clock rather than on the arrival of a
new key, and the limits in the report equal to the limits the process applies),
`lib/runtime-endpoint.test.mjs` (discovery, staleness, the layout the supervisor and the client
must compute identically - the endpoint path **and the socket path** - the launcher rules, and that
`cleanStaleSocket` leaves a socket a live listener answers alone, proved against a real Unix socket),
`runtime/runtime-ownership.test.mjs` (the outage with real processes: two checkouts of one project root
in two state directories stay two runtimes, each record opening only its own runtime; a record that
names a socket it cannot open, which leaves the client `disconnected` with the socket named; and the
install tree with a real runtime - its receipt replaced under it, it reports the drift on `/health` and
`/status` and **keeps running**, record and address intact, and the user's stop is the only thing that
ends it; an identical rewrite leaves `/health` clean and logs "staying"; and `ensureRuntime` adopts the
runtime whose tree moved, with the drift on the report and on `runtimeLaunchLine`, and starts nothing
second), `lib/runtime-install-stamp.test.mjs` (the fingerprint and the drift rule, with the measured
facts: `npm ci` replaces the receipt's inode; the bytes say whether the tree moved - an unchanged
lockfile is `severity: "none"`; a `node_modules/.cache` write is not drift; the mtime is never compared;
and the guard, which reports a confirmed change once per tree, adopts an identical rewrite and stays
armed, and has no power to end a process), `runtime/runtime-memory.test.mjs` (the memory report, asked of a **real** runtime over its own
socket: `runtime.memory` is in the contract and answered; the process block, the session block, the
replay, cache, valve and sample blocks all answer with counters; the limits in the report are the
limits the process applies, in the same numbers; the sample ring is filled by the process's own beat
and one sample is a handful of numbers; the rows are capped and carry ids, cwds and counters and
**no conversation content** - no `messages`, `prompt`, `content`, `summary`, `thinking`,
`toolCallId`, no credential-shaped string; an untokened request is refused; the idle sweep answers
and is recorded), and
`scripts/reinstall-deps.test.mjs` (the lock, the refusals, the staged install and the two renames that
land it with no install between them, a staging failure that leaves this checkout's `node_modules`
untouched, a swap that cannot land and puts the previous tree back, the source the lifecycle scripts
need and the trees the copy skips, the parked name and the sweep of a previous run's tree, the
`--in-place` `ENOTEMPTY` retry, the runtime left running by default, `--stop-runtime` asked once by name,
and npm's swallowed flags read from `npm_config_*` — the install itself is injected, so the suite reaches
no network),
`lib/runtime-architecture.test.mjs` (ownership, the
one registry, local-only, no abort on disconnect, the UI states), `runtime/events.test.mjs`
(the numbering, the window, the gap), `runtime/process.test.mjs` (a real runtime process: health,
info, RPC, auth, protocol refusal, idempotency, replay, and the shutdown record),
`runtime/gateway-socket-resets.test.mjs` (the gateway's raw sockets in a real child process: a client
reset at every point of a proxied connection, a reset storm, the tunnel's **write** direction - a
Next-side reset while the client keeps streaming - and the crash policy taking a fault from
a socket no guard owns), and `runtime/crash-policy.test.mjs` (which faults the daemon survives and
which still exit it, and the storm window that keeps the log readable). The modules the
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
