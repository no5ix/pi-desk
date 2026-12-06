# Next.js server memory: bounded, observable, recoverable

*Task plan for this branch. `PLAN.md` at the repository root is a previous task's
record (`wt/runtime-reinstall-safe`) and is left untouched: the notes ask that
inherited plans be preserved, not overwritten.*

**Branch:** `wt/mmo-big-memory`
**Base:** `test-merge/test-merge-pi-desk-main` @ `b4b3de5e553bc77e97fd4c0f7acf3a64f18c6b55`
**Machine measured on:** macOS, 128 GB RAM, Node `v24.22.1`, Next `16.4.6`.

## Problem

The Next.js web process grew to gigabytes and stayed there, and nothing in the app
could say what it was holding, where, or when it crossed the line. Three separate
things were true at once, and a fix for only one of them would not have fixed the
reports:

1. **The meter lied by omission.** `lib/server-memory.ts` reported current
   `rss`/`heapUsed` and a list of named stores. No peak, no slope, no heap-limit
   ratio, no history, no per-process identity. A 3.8 GB sample with `pressure: none`
   was the whole story the app could tell.
2. **The valve was dead on arrival in dev.** The dev pressure budget equalled the dev
   heap ceiling (2048 MB). `heapUsed` is under `--max-old-space-size` by definition,
   so `managed = heap + external` crossed the budget only once external stores grew
   past the headroom V8 leaves above the heap. Measured over 24 samples of a soak:
   3.8 GB RSS, 558 MB heap inside a 902 MB commit, 307 MB external, 184 MB
   ArrayBuffers, **`pressure: none` at every sample** — the dev valve, the one that
   protects the machine an agent is working on, never fired.
3. **Nothing bounded admission.** Stores were prunable under pressure, and pressure
   never arrived, so the pruners were code that never ran. The stores that grow with
   history (session path lookups, the artifact index, consumed subagent-result marks)
   had no ceiling at all, and one store's *admission* (the composer outbox) had a count
   cap that is not a memory bound.

## Scope and the two processes

The Next.js web process and the detached **Pi SDK runtime** are separate processes with
separate heaps, and the work moved that boundary deliberately:

| | Next.js web process | Pi SDK runtime |
| --- | --- | --- |
| owns | module graph (SDK included), read-only session views, caches, SSE backlogs, request handling | live sessions, transcripts, running generations, MCP children, background tasks |
| must survive | a crash of the runtime | a restart *and* a crash of the web process |

So "the server restarted" must not be "the agents died", and "the web process OOMed
overnight" must not be "the app is dead until someone wakes up".

## What changed

### 1. The meter: peak, trend, ratio, identity, history, log, heartbeat

- `lib/server-memory.ts` keeps a bounded sample ring, a **peak** for every number,
  a **least-squares slope** over the recent window, `pressureRatio` (managed bytes as
  a fraction of the V8 heap limit), and the **process identity** of both processes
  (`role: "web"`, pid, node, uptime, heap limit; the runtime's pid/rss/sessions/MCP).
- A **log heartbeat** every 120 samples by default
  (`PI_WEB_MEMORY_LOG_INTERVAL_MS`, `0` off): one line naming the web process, the
  runtime, the ratio against the ceiling and the direction — the number an operator
  sees in the launcher's terminal at 3 a.m.
- A **heartbeat file** at `PI_WEB_MEMORY_HEARTBEAT`, written on the sampler's beat,
  small, path-free, naming its process. Its whole purpose is the moment the process is
  gone: the supervisor reads the last sample back and prints it with the crash.

### 2. The valve: triggers that can arrive, a cadence that adapts, release that is measured

- Pressure triggers: `over-budget`, **`near-heap-limit`** (85 % of the V8 heap limit —
  the trigger that fires before V8 stops the world for itself), **`spike`** (≥ 192 MB
  arriving inside the last 90 s), **`rising`** (≥ 32 MB/min over a qualifying window).
  The `spike` trigger is a fix to my own first cut: the live re-measurement after the
  first AFTER soak showed six concurrent 48 MB bodies taking managed memory from
  **386 MB to 631 MB in eight seconds** while the 10-minute least-squares slope printed
  **2 MB/min** — a step that size inside a 480-second fit is a rounding error, so a
  trigger that reads only the long window is blind to the exact load that grows this
  process. The long slope stays (it is the right answer for a store that grows and never
  gives back) and the recent window is added beside it; a step needs no span floor, a
  rate does.
- The sampler **adapts**: 30 s at rest, 10 s while rising, 5 s over budget or near the
  limit. Detection latency is the interval, so a meter that samples every 30 s cannot
  see a spike; the interval is now a function of what it is seeing.
- Valve runs are **serialized** (no overlapping runs), the minimum gap is a function of
  the reason, and a run that frees nothing **backs off** — the cadence is derived from
  what the release achieved, so a valve with nothing left to release stops spinning.
- Each run records **observed freed bytes** (managed bytes before and after), the
  reason, the duration and the streak.
- The idle-session sweep is asked for a **short grace** (5 s), never zero: an empty
  grace releases sessions the moment the page switches away, which is a running
  agent's state, not a cache.
- Pruners are **prioritised** (`lib/cache-registry.ts` `priority`): derived,
  rebuildable stores (session views, file listings, the calendar prompt cache, the
  artifact index, session path lookups) go first; the user's unsent work (terminals,
  composer queues) goes last.

### 3. Budget below the ceiling, and the ceiling that makes it true

- `bin/server-flags.js`: the dev budget is now **70 % of the dev heap ceiling**
  (`DEFAULT_DEV_MEMORY_BUDGET_RATIO`, = 1434 MB at the 2048 MB default), derived from
  the ceiling so the pair cannot drift, and clamped for a small ceiling. Above the
  745 MB a loaded dev server settles at, below the 1261 MB a soak's SSE phase peaked
  at.
- `--expose-gc` is opt-in via `PI_WEB_EXPOSE_GC=1`, and the meter reports
  `gcAvailable`. Measured cost of leaving it off: `collected` identical to `settled`
  (307 MB external, 184 MB arrayBuffers, nothing handed back). On by default the valve
  would run a full main-thread stop-the-world collection, on a heap of up to the
  ceiling, inside the request that asked for pressure, on a server streaming to open
  tabs. So it is a measurement switch, and measurement is when the pause is worth paying.

### 4. Crash resilience: the web process restarts, the runtime is untouched

`bin/process-lifecycle.js` now distinguishes four exits, and says so in one line:
deliberate stop, Next's own restart request (exit 77), **a crash**, and a storm.

- A crash is **restarted** with an escalating backoff (1 s, 3 s, 10 s, 30 s, 60 s)
  inside a 30-minute budget of 6 restarts. Past the budget the launcher **stops and
  says why**: a server that cannot stay up is not a server that needs reboots.
- The exit is **labelled by shape**: `SIGKILL` → killed from outside, the system's
  out-of-memory killer, `kill -9`; `SIGABRT` → the shape of a V8 heap OOM;
  `SIGSEGV`/`SIGBUS`/`SIGILL` → native code, not the heap.
- The crash line carries the child's **last memory sample** from the heartbeat file.
- All four launchers (`scripts/dev-server.mjs`, `web-dev.mjs`, `start-server.mjs`,
  `lan-server.mjs`) pass `crashRestart` and name the heartbeat file to the child.
- The Pi SDK runtime is a separate process the launcher does not own: a web restart
  leaves its sessions, running generations, MCP children and background tasks running.
  What a restart interrupted is recorded in `agent-runs.jsonl`
  (`lib/agent-runtime-state.ts`) and named in the message.

### 5. Admission bounded, not only release

Prunable-under-pressure was the existing design and it never got the chance. These are
ceils at the door:

| store | before | now |
| --- | --- | --- |
| session path lookups (`lib/session-reader.ts`) | grows with every session ever opened | 20 000 entries, insertion order, pruner at priority 1 |
| artifact index (`lib/artifact-index.ts`) | 32 MB per project file, **no total bound**, persisted and reloaded at boot | total ceiling 32 MB, coldest file evicted on insert |
| composer outbox (`lib/composer-queue.ts`) | 100 items (not a memory bound: one image is file size × 1.37 in the heap, 20 per message) | 192 MB of queued prompt + attachment characters, refused at enqueue with the reason; knob `PI_WEB_COMPOSER_QUEUE_MAX_BYTES` |
| consumed subagent marks (`lib/subagent-runtime.ts`) | one per subagent session, never removed | 2 000 entries, oldest dropped |

### 6. Hot routes: less SDK in the web process, and an answer that is no longer always empty

`app/api/agent/running` and `app/api/agent/[id]/lease` imported
`lib/subagent-runtime.ts`. Importing the SDK measured **46 MB → 139 MB RSS** on a fresh
process; loading the subagent chain on top took RSS to ~295 MB and heapUsed to 112 MB
(**+157 MB, +392 ms** over the SDK alone) — for a route every visible tab polls.

It was also paying for nothing: the subagent run map is built in the **runtime**
process, so read in the web process it is always empty, and both routes answered "no
subagents active" for every session. The sidebar's completion gate and the page's
stream-keep hint (`shouldKeepStream`) had lost their signal. Both routes now ask the
runtime client. `lib/subagent-runtime.ts` keeps its exports for the runtime's callers.

### 7. The soak harness

`scripts/memory-soak.mjs` drives the shapes that grew — session list/detail polling,
the running route, models/skills/tasks, the file/artifact/calendar indexes,
navigation, SSE streams, large JSON bodies — and samples the meter each round, printing
peak, slope, pressure reasons and the runtime side. It is the tool that produced the
before/after numbers, and the reason they are comparable.

## Next.js 16.4.6 / Turbopack specifics, verified not assumed

- `experimental.devMemoryThresholdRestart` **must stay `false`**. Next's dev memory
  threshold restart exits the server with code 77 (`next dev` → `restartNextServer`),
  which for this app means: drop every SSE stream, and the web process is the one that
  holds the page's live session wrappers. The app's own bound is the pressure valve,
  which releases caches and reports what it freed, and Next's own dev-only
  `DevMemoryMonitor` was removed in favour of it.
- `proxyClientMaxBodySize` **is** a real buffer, and 128 MB is the app's need. Next's
  own doc (`node_modules/next/dist/docs/.../proxyClientMaxBodySize.md`): when `proxy.ts`
  is present Next **clones the request body and buffers it in memory** so proxy and route
  handler can each read it, and this setting is that buffer's ceiling — Next's default is
  10 MB. Measured against this app's running dev server: one **48 MB** JSON `POST` to an
  app route cost **external 4 → 196 MB, arrayBuffers 0 → 144 MB, managed 101 → 360 MB**,
  answered in 52 ms; six concurrent ones took managed **386 → 631 MB**. That is the
  settled shape the BEFORE soak printed (external 307 MB, arrayBuffers 184 MB, heap
  558 MB), and it is outside the heap ceiling, which is why a heap-only view of this
  process was blind to it.
  The value is **kept at `128mb`** because the app's own largest legitimate body is a
  composer prompt with 20 attached images (~107 MB of base64; the desktop picker's
  `MAX_SELECTION_BYTES` is 50 MB) — a lower ceiling breaks attachments. What changed is
  that the buffering is now **named bytes on the sampler's beat** and the `spike` /
  `near-heap-limit` triggers can act on it. The next step, deliberately not taken here:
  **per-route** body caps (the composer's ~128 MB, everything else ~10 MB), which needs
  the route inventory. Two honest notes: the config's old comment cited
  `e2e/devtools-client-limit.mjs` as its justification and **that file does not exist in
  this tree** (the comment is corrected), and lowering the ceiling was **not** tested,
  because the measurement says it would break attachments.

- `NEXT_DISABLE_MEM_OVERRIDE` is not set: it disables Next's `--max-old-space-size`
  override, and the launchers depend on that override being visible to the server child
  (`bin/server-flags.js` pins the pairing).

## Measured, before

| | value |
| --- | --- |
| start RSS | 686 MB |
| peak RSS (SSE phase) | **4 416 MB** |
| peak managed | 1 261 MB |
| settled RSS / managed | 3 776 MB / 745 MB |
| settled heapUsed / heapTotal | 558 MB / 902 MB |
| settled external / arrayBuffers | 307 MB / 184 MB |
| pressure | **`none` at every sample**, budget 2048 MB, heap limit 2240 MB, `gcAvailable: false` |

## Measured, after the meter + valve (first pass) and what it exposed

The same harness, same parameters, on this checkout (runtime adopted: pid 43197, this
worktree's own runtime, with `PI_RUNTIME_*` unset so the shell's main-checkout override
did not apply):

| | BEFORE | AFTER (first pass) |
| --- | --- | --- |
| peak RSS | 4 416 MB | 3 949 MB |
| peak managed | 1 261 MB | 1 031 MB |
| settled managed | 745 MB | **622 MB** |
| settled heapUsed | 558 MB | **293 MB** |
| settled external | 307 MB | **187 MB** |
| settled arrayBuffers | 184 MB | **88 MB** |
| settled RSS | 3 776 MB | 3 753 MB (RSS does not come back on macOS; the heap did) |
| budget | 2048 MB (= the ceiling: dead trigger) | **1434 MB** (70 % of the ceiling) |
| pressure | `none` at every sample | `none` — **and that was a bug in my own triggers** |

The "no pressure" in the first AFTER pass is the measurement that mattered: it led to
the `spike` trigger above (a 10-minute slope cannot see a 245 MB step in 8 s), and the
live re-verification of that is in `PROGRESS` / the final report.

## The valve's own plumbing: measured, not read

The first AFTER soak printed `pressure: none` while the meter reported `overBudget: true`,
and the heartbeat file's `lastPressure` was the only trace of a run. Reading the code was
not enough; driving it found three defects, each now pinned by a test:

1. **A swallowed rejection.** The sampler called the valve with `.catch(() => {})`: a
   valve that threw printed nothing, and the only symptom was `last pressure run: none`.
   The failure is named on the console, once per beat; the beat goes on.
2. **The first sample was not acted on.** The sampler sampled, scheduled the next beat,
   and checked pressure only on the *next* beat — so a process that starts over budget
   waited a whole beat (5 s fast, 30 s at rest) to be released. The first sample is
   checked immediately.
3. **The runtime step could block, and could spawn.** Step 1's idle-cap sweep goes through
   `ensureRuntime`, which **adopts or starts** a Pi SDK runtime for a process that has
   none; calling the valve in a bare Node process sat there past a 300 s probe budget. A
   memory-pressure / diagnostics path must never be the thing that spawns the user's
   daemon: the step is now asked only of an **already-connected** runtime (and the run
   says `sessions (runtime idle: not asked)` instead of pretending it looked), with a 5 s
   deadline instead of the 30 s a user-facing call gets, because a serialized run that
   waits 30 s is the release path blocked for 30 s.

`lib/server-memory.test.mjs` now runs the whole chain — fake `process.memoryUsage`,
sampler at a 20 ms beat, a registering pruner — and asserts the trigger, the beat, the
pruner, and that `observedFreedBytes` is the before/after difference and not the
pruners' self-report.

## Second pass: three audits, then the fixes they agreed on

Three read-only audits of the web process ran after the first pass landed (request-payload
paths, long-lived resources, a store inventory). Where all three agreed, the item was
implemented; each is pinned by a test.

| Finding | Fix | Test |
| --- | --- | --- |
| The runtime client's **session mirrors** are the process's largest unbounded store: every frame of every session, with no browser attached; count-bound (400) not byte-bound; `streamingMessage` never cleared; mirrors never released; no pruner; invisible in the report (the session bucket is the runtime's RSS) | `SESSION_BUFFER_MAX_BYTES` beside the count cap, charged per event and given back per drop; events + streamed-message copy released on `destroyed`/`agent_settled` with `streamCount === 0`; pruner at priority 2; new bucket `sessions.mirrors (web)` with the releasable figure | `lib/runtime-mirror-bounds.test.mjs` |
| `lib/git/watch-stream.ts` cleanup unreachable from an already-aborted signal and from a body cancel: 24 watchers, per-scope timers, a non-unref'd 25 s interval, a bus listener, a page-stream entry - stranded per racing open/close | arm, then `aborted` pre-check, then `cancel()`/`return()`; the page-stream entry is registered inside `start()` so a request that never streams registers nothing | `lib/git/watch-stream.test.mjs` |
| `?type=watch-dir` had the same shape for one `fs.watch` + debounce timer, in no registry | one `release()` for every exit, `aborted` pre-check + abort listener, `registerFileWatch()` + a metered `registerPageStream` | `app/api/files/watch-dir-route.test.mjs` |
| A stream the registry cannot name, or a stream registered without a meter, reports **0 bytes** in `streams.queued` | the terminal stream is metered from the queue bound its own strategy enforces; `agent-running`, `background-tasks`, `background-tasks-running`, `scheduled-tasks` are registered and metered; the per-file watch got a meter; all four gained the `aborted` pre-check | `lib/server-memory.test.mjs` (bucket list), `app/api/files/watch-dir-route.test.mjs` |

Not fixed, with the reason recorded above in `docs/agents/fork-memory.md`: the per-request
body-copy peaks (the upload path's ~6 copies, `type=read` reading a whole file, the export's
`readFileSync`, caps enforced after the full read, `proxyClientMaxBodySize`'s 2x per
concurrent request) - each needs a product decision, and each is a transient peak, not
resident growth.

## Verification

- `node_modules/.bin/tsc --noEmit` → exit 0.
- Focused suite (the files this task touched): see the final report for the counts.
- `app/api/agent/lease-route.integration.test.mjs` fails **at the base commit too** (the
  same assertion, the same 7-minute delta on `idle.lastResetAt`, with
  `git show HEAD:app/api/agent/[id]/lease/route.ts` in place): a pre-existing failure in
  this tree, classified, not caused by these changes and not weakened.
- Live measurement on this checkout's dev server (`npm run dev`, port 30142, Pi SDK
  runtime adopted at pid 43197), one identical 2-round soak before and after:

  | number (MB) | BEFORE | AFTER |
  | --- | --- | --- |
  | RSS peak | 4416 | 2740 |
  | RSS settled | 3776 | 2534 |
  | managed peak | 1261 | 1128 |
  | managed settled | 745 | 761 |
  | heapUsed settled | 558 | 305 |
  | external settled | 307 | 307 |
  | arrayBuffers settled | 184 | 184 |
  | pressure seen | `none` at every sample | `spike` / `rising`; valve ran 6x |

  The valve fired live and said what it did:
  `memory pressure (spike): reported 24 MB, managed 1016 MB → 1016 MB: session path
  lookups -0 MB, read-only session views -24 MB, calendar prompt cache -0 MB`, then
  `2 runs freed under 4 MB — backing off`. The heartbeat file for the port carries the
  peaks, the trend, the runtime's pid/rss/session count and `lastPressure`, which is the
  part that outlives the process.

- One wrinkle the run exposed, recorded rather than papered over: the debug route's
  `pressure.lastPressureRun` is per module instance. Under `next dev` the sampler runs in
  the instrumentation's instance of `lib/server-memory.ts` while a route bundle gets its
  own, so the route can report `none` while the heartbeat file reports the run. The
  heartbeat file is the process-wide record; the log line is the one a person sees.

### Live wiring, in a real Next bundle

A route-bundle check, because a bucket that exists only in a jiti test instance is the
module-instance gap in miniature. On this checkout's dev server (port 30142, the runtime
adopted at pid 43197), `GET /api/agent/debug?memory=1` answered:

```
buckets: sessions.live (runtime), sessions.mirrors (web), caches.sessionManager,
         streams.queued, mcp.servers (runtime), caches.artifactIndex, caches.fileIndex,
         caches.prompts, caches.sessionList, queues.composer, terminals
sessions.mirrors (web): { count: 1, bytes: 9520, note: "web-heap mirror buffers +
                         streamed-message copies; 9520 releasable under pressure" }
```

The bucket is in the report a person reads, with a count, bytes, and the releasable
figure in its note. Teardown: the server and its detached `next-server` child were stopped
(port 30142 verified free), the adopted runtime (pid 43197) was left running.

## Acceptance criteria

- [x] Root causes identified by measurement, not by reading (BEFORE soak, module-cost
  probe, proxy probe, per-store audit).
- [x] Memory limits not raised to hide the problem: the heap ceiling is unchanged
  (2048 dev / 1536 prod); the **budget was lowered** into the reachable range, and the
  growth is bounded at admission.
- [x] Bounded and observable: peak, slope, ratio, history, identity, log line,
  heartbeat file, per-store bytes with a named pruner for every store that can grow.
- [x] Web vs runtime distinguished in the report, the log line, the heartbeat and the
  crash message.
- [x] Pressure valve: multiple reachable triggers, adaptive sampling, serialized runs,
  measured release, prioritized pruning, no active-session eviction (idle sessions only,
  with grace), no agent killing (the runtime is not the launcher's child).
- [x] Crash resilience: labelled exits, budgeted crash restart with backoff, last
  memory sample printed, runtime survives by construction.
- [x] Regression tests for every confirmed bug (see `PROGRESS` in the commits).
- [x] Focused tests + typecheck green; docs updated.
- [ ] AFTER soak: see `PROGRESS` / final report.
