# Memory: what the server holds, and when it gives it back

pi-web runs the agent **in the server process**: a loaded session is a parsed
transcript, an SDK `AgentSession` with its extensions and MCP host, the SSE
backlog of every stream, and the caches that make browsing instant. This fork
runs that process for hours — desktop sidecar, dev server, a phone's tunnel to
the same server — so the question is not "can it be smaller" but "who releases
what, and when". Every rule below came from a measured leak.

## The heap ceiling is a policy, not a flag in a script

`bin/server-flags.js` decides the old-space ceiling and every entry point asks it:

| Entry point | How it applies |
| --- | --- |
| `npm run dev` (`scripts/dev-server.mjs`) | child argv `--max-old-space-size` |
| `scripts/web-dev.mjs`, `scripts/lan-server.mjs` | `NODE_OPTIONS` |
| `bin/pi-web.js` (`next start`) | `NODE_OPTIONS` on re-exec |
| `desktop/server-launcher.cjs` | `v8.setFlagsFromString` (its own worker) |

Defaults: **2048 MB dev, 1536 MB production and desktop**.
`PI_WEB_MAX_OLD_SPACE_SIZE` sets it in MB; `0`, `off`, `none`, `default` leave V8
alone; a ceiling already in `NODE_OPTIONS` wins; absurd values are clamped
(256 MB – 32 GB) and warned about. `scripts/server-flags.test.mjs` and
`scripts/prod-server-flags.test.mjs` pin the policy against every entry point,
so a new launcher that forgets it fails.

The reason it exists: `next dev` forks its server child with
`--max-old-space-size` = half of physical RAM (`next/dist/cli/next-dev.js`). On a
128 GB machine that is a 64 GB licence to grow, and the server grew to an 18.62 GB
peak. `next start` and the sidecar get V8's default (~4 GB), which is why
production never looked as bad as development while being just as unreleased.

A ceiling is a **collection trigger**, not a fix: V8 returns pages to the OS only
when its heap is tight. Measured, with a 1 GB ceiling and a 268 MB live set, the
process gave back **0 MB** of RSS when idle. So the ceiling travels together with
the budgets below: a ceiling far above the live set is a licence to keep pages.

## Metering, so a report names a store

`lib/server-memory.ts` samples the process (`rss`, heap, `heap_size_limit` from
`v8.getHeapStatistics`, peak RSS) and every long-lived store in the order that
answers "where": live wrappers, the read-only `SessionManager` cache, SSE
backlogs, MCP servers, the artifact index, file listings, the calendar prompt
cache, the session scan, composer queues, terminals. It reads `globalThis`
directly — no import cycle, no app-module side effects — and bounds its walks.

- `GET /api/agent/debug?memory=1` answers with it (kept off the debug panel's
  two-second poll; the panel's default snapshot stays small).
- `&pressure=1` runs the valve first, `&gc=1` collects (only with `--expose-gc`).
  The route is local-only, so the knobs are not a remote control.
- The page reports itself: `lib/client-memory.ts` samples the browser heap,
  DOM nodes and loaded messages, sent on the lease renewal the page already makes
  every 30 s (`app/api/agent/[id]/lease/route.ts` coerces it, never trusts it).
- `scripts/memory-bench.mjs` (`npm run memory:bench`) drives the browsing path of
  a running server over the largest sessions on disk and samples the process the
  whole run: peak, retained, **given back**.

`PI_WEB_MEMORY_BUDGET_MB` is the **managed** memory the valve works against — `managedBytes`,
the V8 heap plus the external stores bound to JS (`arrayBuffers` counted once), the only bytes
releasing and `global.gc()` can act on. Not RSS: on macOS RSS carries the read-only library
mappings (the dyld shared cache, resident) and Turbopack's mmap'd module graph, and the valve has
no power over any of it. Measured on a dev server that had released everything it could: RSS
2.9 GB, physical footprint 1.1 GB, **0.52 GB** of heap and external stores — an RSS trigger
printed a pressure line every minute for a 1 MB release. Default **1024** in production,
**2048** in dev (the dev heap ceiling: managed memory past the ceiling is growth *outside* the
heap, the signal the valve exists for). Clamped 256–32768, `0` off. RSS stays in the report
(`rss`, `peakRss`) as the number Activity Monitor agrees with, and never as a trigger.

## A queue nobody measures is a queue nobody can bound

A `ReadableStream` queue is unbounded: `highWaterMark` only makes
`controller.desiredSize` go negative, it never stops `enqueue`. The only thing
standing between a slow client and an infinite queue is code that reads
`desiredSize` — and a stream built without a queuing strategy reports a frame
**count** off a default of 1, so arithmetic that reads like bytes is a frame
count.

Field report: a dev server ran ~10 h and died of `SIGABRT` repeatedly, the last
with a 12 GB malloc region and 9.9 GB of `arrayBuffers`. The heap snapshot of
the next leaking process (14.35 M nodes) held **4,069,908 live
`system / JSArrayBufferData` nodes totalling 5.9 GB, average 1.4 KB**, the
largest of them in **identical pairs**. The app's meter was silent: every bucket
it owns was tiny and `streams.queued` said **0 bytes**, because that bucket only
ever summed the **agent** event streams (`listAgentEventStreams`) — of which
there were **0** at the time. Nothing the valve releases owns those bytes, so it
reported `pressure: None` while managed memory sat at twice the ceiling.

The retention probe then caught a second server growing the same way and named
the site: **`TextEncoder.encode` inside the app-events route's `encode`, 841 MB
live, `ratio = 1.0` — 556,714 frames of 1,511 bytes, every one of them still
reachable** — over 100 open app-events streams, none of them metered. The agent
event stream, the one route with the byte guard, sat at `ratio 0.70` on a tenth
the bytes: the guard works, and the unguarded routes had nothing. After the fix
the same 100 streams report **4.7 MB** in `streams.queued`.

The allocation profile named the allocators (the SSE frame encoder at ~1.4 KB a
frame, `Response.json`'s body, undici's `extractBody` copy). The tool that a
leak of this shape needs is a **retention probe** — wrap the allocators over the
inspector, keep a sampled `WeakRef` per site, sweep and sum what is still alive:
the sampling heap profiler does not see external `ArrayBuffer`s at all (it
sampled 59 MB while `arrayBuffers` grew by 100 MB).

Unbounded, and invisible to the meter:

- six SSE routes (`app-events`, `agent/running`, `background-tasks/events`,
  `background-tasks/running`, `scheduled-tasks/events`, `auth/login`) plus the
  file-watch and Git-watch streams: encode, `enqueue`, nothing watching the
  queue. One `encoder.encode()` per subscriber per frame, so a broadcast to two
  connections is a **pair** of identical `ArrayBuffer`s;
- the file serve in `app/api/files/[...path]/route.ts`: `fs.createReadStream`
  poured into a web stream with no `pause()` and no `pull()`, so a serve copied
  **every chunk** off the fs Buffer into the queue. A client reading slower than
  disk (a phone probing a video) queues the file, and the copy is why the
  largest buffers came in identical pairs.

The rule, in the words of the stream that already had it
(`lib/agent-event-stream.ts`, issue #923): above the high-water mark drop the
frames a later frame repeats; above the backlog limit end the stream, so the
client reconnects and re-snapshots. `lib/sse-backpressure.ts` is that rule once:
`sseQueuingStrategy()` makes `desiredSize` mean bytes, `createSseWriter()`
enqueues only while the connection can take it, and it ends the stream with
`controller.error` — a graceful `close()` is swallowed by the response pipeline
and leaves the socket established (the zombie stream). A frame is `droppable`
only where a later frame repeats it: the app-wide topics carry the current
state, while a file, Git or scheduled notice is followed by nothing, so those
are bounded and never dropped.

The meter is the other half. `streams.queued` summed only the agent streams, so
the page streams now hand their queue to the registry
(`registerPageStream(label, () => writer.queuedBytes())` →
`listPageStreamQueues()`) and the bucket counts every SSE backlog in the
process. A store the valve cannot name is a store it cannot release.

Pinned by `lib/sse-backpressure.test.mjs`: the strategy sizes in UTF-8 bytes, a
droppable frame is dropped above the mark and a non-droppable one is not, the
stream ends at the limit instead of growing past it, the route's publishers are
released once, every SSE route in the app carries the byte guard, and the file
serve pauses its disk read.

## What releases, and when

| Store | Release | Tunable |
| --- | --- | --- |
| Wrapper with no page, no run | idle timeout, default 10 min (dev: 2 min) | `PI_WEB_IDLE_TIMEOUT_MS` |
| Page leaves the session | `POST /api/agent/[id]/release` → grace, default 5 s | `PI_WEB_RELEASE_GRACE_MS` |
| Wrapper the page only read | viewer release, default 10 s | `PI_WEB_VIEWER_RELEASE_MS` |
| Warm unwatched wrappers, summed | byte budget, default 64 MiB of session files | `PI_WEB_IDLE_CAP_BYTES` |
| Read-only view cache | 8 entries / 96 MiB / 32 MiB per file | `SM_CACHE_LIMITS` (tests shrink it) |
| Every cache, under pressure | the valve: each to half | `PI_WEB_MEMORY_BUDGET_MB` |
| MCP host per session | 3 min idle | `PI_WEB_MCP_IDLE_MS` |

Invariants, each of which undoes a regression if dropped:

- **A running session is never evicted.** `isRunning()` (with `inner.isIdle ===
  false`) gates every path; the idle timer re-arms while a session runs, so a
  release shortens the countdown of an idle wrapper and does nothing to a run.
- **Stop's forced deadline is never shortened** (`forceShutdownOnIdle` +
  `forcedIdleTimerArmed`): a release is a page leaving, not permission to reap a
  run Stop cannot unwind.
- **A release with an event stream attached is not a release.** Another tab, a
  phone, an open panel is a reason to stay loaded (`hasEventListeners()`). In the
  runtime process that is not enough: the host's own feed is `{internal:true}`,
  so the wrapper's browser-listener count is always zero there, and a release
  from a *second* web process (the desktop shell and `npm run dev` on one
  checkout) used to arm the idle timer on a conversation the first one was
  streaming. The runtime keeps its own lease clock, renewed by each page's beat,
  and arms the idle timer only once that clock has gone quiet
  (`LEASE_QUIET_MS` in `runtime/host.ts`).
- **The newest session is always kept** by the byte cap, so the session you just
  left is instant; a session you *ran* keeps the long grace, a session you only
  read goes at the viewer release (the read-only view cache makes its reopen a
  map hit).
- **No count cap on warm sessions.** 0.8.1 capped the count at 4 and every switch
  back cold-started a wrapper. Bytes is the axis that measures a 5 MB and a
  135 MB transcript alike (`lib/idle-session-cap.ts`).
- **Every refusal has a code.** The valve's predicate has several clauses and a
  boolean answer, and "not evictable" for every session answers nothing when a
  process has been up for 32 hours. Each clause is an `IdleRetentionReason`
  (`running`, `browser_listener`, `pending_extension_request`, `active_custom_ui`,
  `queued_composer`, `grace`, `no_session_file`, `session_file_gone`,
  `active_liveness_provider`, `forced_shutdown`, `not_alive`, `eligible`), the
  runtime counts them into `status.sessions.retainedBy`, and each session row in
  `npm run runtime:memory` carries its own. `session_file_gone` is the case the
  boolean hid: a session whose transcript file was deleted made `statSync` throw,
  the candidate was `null`, and the parsed transcript was kept for the life of the
  process. It is a candidate at 0 bytes now, and it says so.
- **The valve runs on the runtime's clock, not only on session events.** It used to
  run when a session registered or was unwatched, and the periodic valve the web
  process owned was left with no caller in the split, so a runtime whose sessions
  all went idle at once never swept. `PI_RUNTIME_IDLE_SWEEP_MS` (5 minutes) is the
  beat; `PI_RUNTIME_HEAP_PRESSURE_MB` (off) triggers on measured `heapUsed`, never RSS.
  Each sweep releases a bounded number of oldest eligible idle sessions; the separate
  recovery mark only clears pressure mode when measured `heapUsed` falls below it.
  Session-file byte estimates are never compared with heap bytes. See [runtime.md](runtime.md) (Memory).
- **A live wrapper is never built from slimmed entries.** `lib/session-slim-load.ts`
  is `persist=false` on purpose: pi's `_rewriteFile()` (version migration, session
  replacement) writes the manager's entries over the file, so slimmed entries
  would silently delete payloads from the real transcript.

## A cache that cannot name its bytes cannot be released

`lib/cache-registry.ts` is the contract: a pruner is `{ name, bytes(),
prune(targetBytes) }`, registered by the module that owns the store
(session views, calendar prompts, artifact index, composer queues, terminals,
file listings). `applyMemoryPressure()` runs the stores in order — sessions
first (a read from disk is the refetch), then each cache to half of what it
holds, then `global.gc()` if the process has it — at most once a minute, from
the sampler when managed memory is over budget, or on request.

Halving is deliberate: emptying the artifact index forces a rescan of every
session file on the next Artifacts page, and emptying the listings forces a
`git ls-files` per project. `lib/cache-registry.test.mjs` fails when a store the
debug meter names has no pruner, so a new cache is noticed at the moment it is
added.

A pruner drops **whole entries, coldest first**, and never a running resource:
the terminal pruner removes exited shells and trims a live shell's scrollback, it
does not kill a shell a person is typing into.

## The live append path is the same projection history uses (Phase 5)

A run's bytes arrive twice: once streamed, once read back from the session file.
Before Phase 5 the streamed copy was the heavy one — the transcript's own
reasoning text, its screenshots, its 2 MB tool logs — appended straight into the
page's message array, where it stayed for the rest of the tab's life. History had
already solved this (`deferThinking`, `deferMedia`): the entry's content is
projected to a preview plus a URL, and the card that wants the rest fetches it.
`lib/deferred-message-content.ts` is that projection with a session id and an
entry id attached, and both paths call it.

One floor covers both paths (`DEFER_MIN_THINKING_CHARS`, and the live path's
`LIVE_DEFER_MIN_THINKING_CHARS` is the same number): a thinking block is deferred
only when the preview really cuts it. The preview is the block's first line capped
at 240 characters (`getThinkingPreview`), so a block under the floor is carried
whole by the preview already — deferring it shrank a payload that does not shrink,
took text the reader can already see away from the card, and put it behind a request
that can fail. The everyday symptom was a thinking card printing **"Thinking content
unavailable"** in red under reasoning that was complete on the screen. Long
reasoning, which the preview genuinely cuts, is what the entry route is for
(`lib/deferred-message-content.test.mjs`, `lib/session-reader.test.mjs`).

A row whose `entryIds` slot is `""` asks for nothing and says nothing, which is what
the bullet below has always promised: the muted line is the news of a read that
failed, and a row with no entry to name has no read to fail.

The entry id is the whole problem, and the reason the mechanism is where it is:

- The stream gates `message_end` for **one microtask**. That is when the SDK has
  appended the entry, so `leafEntry()` (lib/rpc-manager.ts, id/type/role only —
  never the entry's content) names the entry the message became. Events that
  arrive in the meantime are gated too, so the producer's order survives; the
  flush releases the append and the events behind it together.
- A leaf that has not moved, an entry of another type, a message whose role is
  not the leaf's, a session that exposes no `leafEntry`, a stream opened with
  `?liveDefer=off`: in every one of those the message goes through **whole, with
  every byte**. A projection with no fetchable pointer is data loss with a
  spinner, so the rule is that deferral requires an entry id, and the code has
  one path that has one.
- `entryIds[i]` is the session entry of `messages[i]`. The reducer queues the ids
  the stream names (`pendingEntryIdsRef`) and one effect keeps the two arrays the
  same length, filling a slot with `""` when no id is known — an empty slot is
  the card's signal to show the inline content it was given.
- The route takes a session **and** an entry, so the session id is the other half of
  the address and must come from the same window as the entry: `historySessionId` in
  `hooks/useAgentSession.ts` is set wherever a history window is installed (the load, a
  page of older history, the view-cache fast path, a new session's real id, a recreated
  wrapper, the identity reset) and `components/ChatWindow.tsx` hands it to the rows.
  The shell's own id is a third thing, moved on its own schedule: the shell keeps
  ChatWindow mounted across a session switch so the composer does not flash, so for a
  render the prop names the session being opened while the rows on screen are the ones
  being left — and the newest reply's thinking card opens by rule. Asked of the wrong
  file, the entry the row names does not exist: four 404s down the ladder, a console
  warning, and a card calling complete reasoning unavailable for an entry that exists.
  `hooks/useAgentSession.history-owner.test.mjs` pins the pairing.

Retrieval is the routes the collapsed cards already call:
`/api/sessions/[id]/entries/[entryId]/thinking?blockIndex=N`,
`…/tool-result-image?blockIndex=N` (it answers a `toolResult` **or** a `user`
message: attachments are user entries), and the new
`…/tool-result-content?blockIndex=N` for a tool result the payload budget cut.

A collapsed card that fetches is a promise the page can lose, in one window. A session
the server holds open answers from the wrapper's in-memory `SessionManager`
(`readSessionEntryById`), and a brand-new session's file exists only once pi flushes
it — so a card the stream painted a moment ago can name an entry that the file does not
carry yet, and the route answers 404. The card used to print `HTTP 404`, which is the
app quoting its own plumbing where the reader asked for reasoning. So
`components/MessageView.tsx` treats a 404 as its own kind of news: the read goes down a
short ladder of retries (`THINKING_RETRY_DELAYS_MS` — the flush of a session being
written is not one fixed 400 ms), and a card that never gets its text keeps the
**preview the block already carries** with one muted line saying the rest is not there
(`i18n.thinkingUnavailable`, in the three languages). No card ever wears a status code,
for a 404 or a 500: a number from the plumbing is what the reader sees where an answer
should be, and an empty box under "unavailable" is a dead end they can only re-click.
The address of the failed read (`sessionId`, `entryId`, `blockIndex`) goes to
the console with the attempt count and the reason as a sentence
(`describeThinkingReadError`): the desktop webview serialises an Error object as
`[object Error]`, and a report that says `error: '[object Error]'` separates "this entry
is not in that file" from "the server is down" by nothing. The same rule covers a
reasoning-only reply: its reasoning **is** the answer, so `ReasoningAnswerBlock` asks for
the deferred text the moment the row is on screen — a report cut to its first 240
characters used to read as a complete one. `e2e/thinking-deferred-404.mjs` drives the
fixture's stub of the entry route in all three shapes (404-then-200, 404 forever, 500
forever) and pins the ladder, the preview, the words, and the absence of any code.
The same shape lives beside it — `…/tool-result-image` and `…/tool-result-content` are
read the same way and still surface their status; the thinking card is the one measured.

### A live row's entry id is its address, and one surplus id shifts the whole run

The address above is only as good as the pairing: `entryIds[i]` is the entry row `i`
became, and the same id carries the row's Fork, its "Branch in new chat", its tool
result's full text and its deferred reasoning. The stream names an id per appended
message (`flushAppends` in `lib/agent-event-stream.ts`, which can only learn the leaf
one microtask after the SDK appends — the runtime computes `leafAfter` for the same
reason), and the page hands those ids to rows in queue order.

The pairing breaks in its one non-append case: the delivered copy of the prompt the
composer put on screen optimistically **replaces** the last row, so that row's slot in
`entryIds` already exists (the alignment effect gave one over when the bubble
rendered). Sending the id into the queue there left an id with no row of its own, and
the next live append took it — every live row from there is addressed by its
neighbour's entry. A thinking card asking for a **user** entry is a 404 the route
answers correctly, so the reader saw the preview plus "Thinking content unavailable"
under a complete reply of a session that was still running, and Fork/Branch on those
rows branched at the wrong entry.

The rule is therefore: **an id for a row that is already the list's last row goes into
the tail slot (`replaceTrailingEntryId`); only an id for a row the page is about to
append is queued.** `hooks/useAgentSession.live-entry-ids.test.mjs` drives the real
handler, the real queue, the real tail-slot rule and the real alignment effect through
a whole run (optimistic bubble, delivery that replaces it, the answer, a tool result,
a steering message, an evicted row) and pins that no row inherits its neighbour's id.


## A tool update is the growth, not the snapshot (Phase 7)

A long shell command is the same string, re-sent, growing: at 20 updates a second
the stream is mostly bytes the page already had. `lib/tool-update-delta.ts`
encodes each update against **this connection's** baseline (a second browser
joining mid-call gets a whole frame), and the modes are the shapes a growing tool
card actually has: `textAppend`, `contentAppend`, `callsAppend` (codemode's call
list), `detailsReplace`. Unchanged `details` are omitted; a frame the delta
cannot describe goes out whole.

The rules that keep a hole from becoming a wrong card:

- `rev`/`base` are checked on both sides. A delta whose `rev` is not the next one,
  whose `base` the client does not have, or for a call the client never saw, is
  **refused**: the card keeps the frame it has (`applyToolUpdateDelta` → `ok:
  false`) rather than splicing text it cannot place.
- A delta dropped under backpressure invalidates that call's baseline
  (`onDrop`), so the next update is whole. `tool_execution_end` and `agent_end`
  invalidate too: a long run of short calls must not leave one baseline per call.
  A new stream is a new encoder, and the client clears its reconstructions on
  `connected` and `agent_end`.
- Both sides are bounded LRU maps (`TOOL_UPDATE_BASELINE_CAP`,
  `TOOL_UPDATE_STATE_CAP`).

Deltas are **opt-in per connection** (`?toolUpdates=delta`); a client that did not
ask gets the snapshots it can render alone, which is what keeps an old tab and a
relay shell working.

## Every event has a budget, and says when it hit it (Phase 7)

`lib/event-payload-limit.ts` gives one serialized event 1 MiB
(`PI_WEB_MAX_EVENT_PAYLOAD_BYTES`, clamped to ≥ 64 KiB; `0`/`off` disables). The
cut is structural — the tree is walked, the biggest cuttable site goes first, and
the JSON is re-measured — never a slice of a JSON string, because a frame that
cannot be parsed is a frame the page drops.

- `ESSENTIAL_KEYS` are never cut: `type`, `toolCallId`, `role`, `entryId`,
  `isError`, `timestamp`, `usage`, `rev`, `mode`, a url, a path. A card must stay
  addressable and answerable.
- A long string keeps as much of its head as the budget allows (not a fixed 4 KB)
  and says what fell off; a long array keeps its leading `PAYLOAD_KEEP_ITEMS`
  items and counts the tail; a base64 image becomes a counted note.
- The event carries `payloadTruncated` — chars, items, images, the fields cut, and
  `contentUrl` when the session entry holds the full text. **A shortened value must
  never render as if it were complete**: `ToolCallBlock` shows the notice and
  offers the entry's real text.

## The loaded window slides; a collapsed card gives its content back (Phase 6)

Two rules, both about what a tab keeps when nobody is looking at it.

**The window.** `MAX_LOADED_MESSAGES` used to be a wall: at 600 rows the
"load earlier" sentinel went quiet, so the page a person could read was 600 rows
and the rest of the session was unreachable — and the rendered window followed the
loaded count, so a session's transcript became React state, DOM, highlighted code.
Now the window slides (`trimLoadedWindow` in lib/chat-lazy-load.ts): eviction is
from the **head** only, because the rendered window is the tail, so the rows the
reader stands on, the rows they are reading and the streaming tail are never
touched; the cap is the live window plus `LOADED_WINDOW_SLACK`, so a trim can
never cut a row that is on screen; rows named by `keepEntryIds` (a search target,
an anchor the viewport is attached to) are protected and eviction stops in front
of them. `hasEarlierAfterPrepend` follows the server, not the cap.

The policy reports two facts and the client publishes the second. `oldestEntryId` is
the **fetch watermark** — the oldest entry the page has ever asked for — and
`keptOldestEntryId` is the oldest row the window **holds** after eviction. The cursor
the reader's row fetches from is the retained row, because `?before=X` answers the
ancestors strictly before X: publish the watermark and every row between it and the kept
head is skipped for good, while the server answers `hasMore: false` at the true start of
the branch. Measured on a 1266-entry session (4.1 MB) whose `?wholeTurns=1` pages come
back **347 / 411 / 311 / 192** rows wide against a 600-row cap: the page holding the
first prompt arrived and was evicted whole — eviction is from the head, and after a
prepend the head *is* the page that just arrived — so the earliest turns with their
thinking blocks and tool calls never displayed, the process cards counted only the rows
that stayed, and every later ask jitters and answers nothing. "Switching to another
session and back shows them" is the same rule: the switch restores the view-cache
snapshot and a per-session `visibleCount` that has grown, so the cap is above a page and
the pages accumulate. `lib/chat-lazy-load.test.mjs` pins the walk both ways. The
rendered side is clamped by `MAX_NAVIGATED_LOADED_MESSAGES` in `ChatWindow` (both
where the window follows the loaded count and where a search jump sizes it), so
the two halves cannot ratchet each other.

**A page lands in the window that renders it.** `loadContext` takes
`onLanded(rows, pageBytes)`, called in the same batch as the prepend, and `ChatWindow`
grows the rendered window by `landedRowsToRender(rows, pageBytes)`: an ordinary page
whole, a page over the byte budget only the rows that fit (the byte trim's floor is the
rendered window, so rendering a 60 MB page whole would silence that budget). Growing the
window in a later commit is the bug — the retention effect runs on the prepend alone.
Two facts close the loop at the ceiling. `planOlderAsk` answers **done** when the window
is at `MAX_NAVIGATED_LOADED_MESSAGES` with nothing hidden above it (a page that lands
there is the page the trim cancels; past the ceiling, older rows belong to a navigation,
not to scrolling forever), and `canRenderOlderSentinel` refuses to draw the row in that
state. And the row compares the cursor it asked from with the cursor the window
publishes *after* the settle: equal means the page's rows did not stay, which is a settle
with no progress and spends `OLDER_PAGE_NO_PROGRESS_AUTO_ASKS`, so the row stops asking on
its own instead of refetching one page per cooldown. A click is a force ask and still
goes through.

**The window has a second axis: bytes.** A row count bounds rows, not payload, and the
session files say the two are not proportional. Measured over 604 real session files
(164,986 messages, 831 MB of payload), the newest-600 window is **1.5 MB** at the median,
**4.7 MB** at p90 and **21 MB** at p99, and across the 72 files where the 600-row cap
binds, a message costs 10.7 KB to 40.9 KB — 3.8×. What carries the bytes is base64:
**59.7 %** of all message bytes on disk are image blocks (median 113 KB, max 4.56 MB
each), and the three sessions whose 600-row window is over 20 MB are 92–98 % images,
while text is intrinsically bounded — the biggest single toolResult of text on the
machine is 105 KB and no message on disk is over 500 KB of it. A 588-message session of
screenshots therefore sits **under** the row cap and puts 23 MB of base64 in React
state, in the DOM, and through every re-render: the row count cannot see it at all.

`trimLoadedWindowByBytes` is the same sliding window measured in payload, with the same
floors — never below the rendered window plus `LOADED_WINDOW_SLACK`, eviction stops in
front of a protected row, and the published cursor is the retained head (the watermark is
kept beside it, never fetched from) — over
`LOADED_WINDOW_MAX_BYTES` (6 MB: the count cap's own p90 with room, chosen because a 5 MB
budget reproduces today's window on 66 of the 72 cap-binding files and a 20 MB budget
would fire on 3 of 604) and `LOADED_WINDOW_NAVIGATED_MAX_BYTES` (12 MB) while a
navigation is in flight, so the rows a search jump loaded are not evicted on arrival and
the jump does not become a fetch loop. Estimates come from `createPayloadEstimator`, a
`WeakMap` keyed by message identity — 599 of a window's rows are stable objects, so
re-measuring the window on every streamed event is 600 map lookups (measured 0.015 ms per
event) — and the walk is capped at `PAYLOAD_ESTIMATE_NODE_BUDGET` nodes, because a
streamed tool argument grows and walking it whole per event is quadratic in the message.
When the row floor binds, the trim says so (`over: true`) rather than emptying the page
the reader is looking at.

**Collapsed content.** A card's fetched payload — a reasoning block, the full
output behind "view full output", the text behind a payload cut — is a thing the
page can refetch. Collapsing the card hands it back once it is over
`RELEASE_ON_COLLAPSE_CHARS` (`shouldReleaseOnCollapse`), and the caches that make
re-expanding cheap are bounded by **bytes** and entries, not entries alone
(`RetainedTextCache` in lib/content-retention.ts, registered with
`registerContentCache` so `announceContentPressure()` can empty them when the
meter asks). A plain `Map` of thinking strings is the regression this replaces.

## The row that loads older history is a decision, a right, and a cursor

The report this section exists for: **in some completed sessions, scrolling up many times
loads nothing, and switching to another session and back makes it load again.** That last
clause is the diagnosis. ChatWindow stays mounted across a session switch and resets its
per-conversation viewport state during render (`if (lazyLoadSessionKey !== appliedLazyLoadSessionKey)`).
Every state that can make the row inert is in that reset, so a switch was the only escape.

Three separate things had to be true for the row to work, and each was owned by a
different hand-written copy of the same decision:

- **The decision.** `planOlderAsk` in `lib/history-page-control.ts` answers what an ask can
  reach: reveal the rows this tab holds above the rendered window, fetch the server's next
  page from the watermark, or say there is nothing. The reveal is decided first — a sentinel
  over loaded rows must reveal them, and when the server has nothing older that is the only
  answer — but only while revealing *can do something*: at `MAX_NAVIGATED_LOADED_MESSAGES`
  `growVisibleCount` returns the same number, React bails out, `startIndex` is never
  recomputed, and a reveal that returns early there made every ask (scroll and click alike)
  mutate nothing while the older page sat on the server. The reveal latch's `at` was recorded
  and never compared, so its cooldown did not exist. `OLDER_PAGE_NO_PROGRESS_AUTO_ASKS`
  bounds the re-arm: a session whose server answer is empty is not a loop to hammer.
- **The right.** Paging is owned by a request (`createOlderPageLock`), not by a boolean. The
  boolean was cleared in a `finally` that runs only when the request settles, the request was
  a bare `fetch` in `loadContext` with no deadline, the busy check sat **before** the click's
  `force` bypass, and the only reset was the switch block. A page queued behind the
  conversation's long-lived SSE streams over HTTP/1.1's handful of connections never settles:
  the row froze on "loading…" and every ask returned from the busy check for the rest of the
  open conversation. `loadContext` is now `fetchWithRetry` + `readJsonWithDeadline` (headers
  **and** body — the headers-then-silence case is the starved pool), the ask hands it an
  `AbortController` that the switch and the unmount fire, `release` is by token so a
  straggler settlement cannot free a right it does not own, and a reader's click takes the
  row from a hold older than `OLDER_PAGE_LOCK_STALE_MS`. All four asks — the sentinel, the
  scroll-restore walk, the search jump and `ConversationFind` — share that one right, each
  released in a `finally`.
- **The cursor, and the arm.** A row is drawn only when some ask can reach something
  (`canRenderOlderSentinel`): rows above the window, or a page with a watermark to fetch it
  with. The sliding window used to write `hasEarlierMessages = true` **unconditionally** after
  an eviction (`useAgentSession.ts`) — the only writer that can resurrect a server
  `hasMore: false`, which is the real end of the branch — with a cursor guarded by
  `if (trimmed.oldestEntryId)`, and `entryIds[0]` is the empty string for the slots the live
  append path pads. That pair round-trips through the view cache, and a `revisionUnchanged`
  freshness read deliberately keeps the cached window, so it was never repaired: the dead row
  came back on every visit. The pair is now written together (`cachedHistoryFlags`, and the
  eviction's `setHasEarlierMessages(Boolean(nextCursor ?? …))`).

**A settle is an arm.** The observer fires on a *crossing* and the 80 ms re-check is keyed to
the row's own inputs, so a page that is discarded as stale, times out, 4xx/5xxs, or comes back
empty changes no dep of any trigger: the reader parked at the top never produces a crossing,
and every later scroll-up met silence. `olderSettleSeq` is bumped by every settle and is a dep
of both triggers. The repo's own e2e used to tolerate exactly this ("whether a second page also
chains in on its own is timing-dependent, so loop"); that tolerance is how it shipped.

**Two staleness counters, not one.** An older page (`before` set) prepends; a read without it
replaces the window. They shared `contextLoadIdRef`, so a leaf switch, a view refresh, or the
scroll-restore walk's own next iteration made a valid in-flight page stale and dropped its
rows — and a dropped page writes no state, so nothing re-asked. Pages have `contextPageIdRef`,
and both are judged with the session generation, so an A → B → A page cannot write into the
second visit.

Pinned by `lib/history-page-control.test.mjs` (the decision, the right, the outcome, the
affordance), `lib/fetch-timeout.test.mjs` (a body that goes quiet answers at the deadline, and
leaves no unhandled rejection), `components/ChatWindow.scroll-anchor.test.mjs` (the wiring of
all four asks, the fall-through, the arm in both trigger deps),
`components/useAgentSession-session-isolation.test.mjs` (the split counters, the paired history
flags) and `hooks/useAgentSession.test.mjs` (the cursor is the watermark, never `entryIds[0]`).

## Measuring the live path (Phase 8)

`npm run memory:bench` is the server. `node scripts/memory-bench.mjs --wire` is
the live path: it runs a synthetic tool-heavy run (growing shell logs, a
screenshot per call, a long reasoning block per reply, an oversized log every
tenth call) through the app's own modules and prints the same run under `full`
(the path the phases replaced), `phases`, and `phases-64k` (the budget floor).
Wire MB, p50/p95/max frame bytes, delta/deferred/capped counts, and the bytes of
page state and of the loaded window. Reference run (120 calls): 132 MB → 51 MB on
the wire (max frame 3.37 MB → 1.02 MB, 64 KB at the floor), and 100 MB of page
state → 34 MB. Columns are bytes, not heap: process RSS and heap are the server
bench's subject. `--json` for a diff between branches.

## A preview card costs a process, a diagram costs a render: mounted for the reader, not for the transcript

A ```html or ```svg preview is a sandboxed iframe, and `HTML_PREVIEW_SANDBOX` keeps
`allow-same-origin` out on purpose — the frame is an opaque origin, and a browser
puts an opaque origin in a renderer process of its own. A React preview is heavier
still: its document inlines `public/preview-runtime/` (React, Sucrase, Tailwind,
670 KB) because a sandboxed frame cannot fetch from the app's own origin. A
```mermaid fence is the same shape of cost in another currency: a render through
mermaid's temporary document inside `document.body`, an SVG whose labels are
`foreignObject` trees, and the SVG string kept in the row's state.

Measured on a conversation of 30 ```html fences (`node e2e/workspace-memory.mjs
--fixture=30`, a synthetic session of exactly N fences so the frame count is a fact
and not one transcript's accident): **25 frames mounted at once**, and all 25 **still
mounted** after the reader walked to the far end of the transcript and back. Chromium
says it best as its `Documents` metric: **26 live documents** for that page, and 26 of
them retained when the reader came back. Each page is 400 bytes of source. The browser's
process tree grew from 663 MB to 770 MB over the same page with no frames — ~4 MB per
frame there — and the rule below moved that same step to 682 MB, i.e. ~1.65 MB per frame
saved in headless Chromium, where every frame shares the page's process: the floor of the
cost, not the ceiling. On the same fixture after the rule, with the band measured against
the scroller: **6 frames in the band, 7 documents retained** after the walk, and the
browser tree at that step 719.6 → 661.3 MB. `lib/client-memory.ts` reports none of it,
because those bytes are not in the page's heap.
`components/artifacts/ArtifactThumbnail.tsx` had already drawn the conclusion for the
Artifacts page — "a frame per row is a whole document to parse, lay out and paint" —
and shipped images instead. In the transcript the frame *is* the feature, so the answer
is where the reader is standing.

- `hooks/useNearViewport.ts` answers "in the band around the viewport" (**800 px** above
  and below). It starts closed — open on the first paint is the eager cost the hook exists
  to remove, and the observer reports the initial position the moment it is attached — and
  it answers with the band, not the viewport, so the frame is built before the reader's
  scrollbar reaches it and is given back once the reader is many screens away. It is per
  card, decided by the browser: no registry, no timer, and nothing that could close a
  frame belonging to another conversation.
- **The width is measured, in `e2e/near-viewport-band.mjs`** (30 cards of 420 px, a 900 px
  viewport, a 20 ms/step fling and a 90 ms/step drag, real sandboxed iframe documents, the
  hook itself under test): frames mounted at rest top/middle/end were 3/5/3 at 400 px,
  4/6/4 at 600 px, 4/6/4 at 800 px and 5/8/5 at 1200 px, peaking at 5, 6, 7 and 9 of 30.
  Readiness — the frame built by the time the card entered the viewport — was 27/30 at
  every width on the fling, and 18/24 only at 400 px on the drag. No width produced an
  animation-frame gap over 32 ms. So readiness is flat from 600 px up while the cost grows
  with the width, and at ~4 MB per opaque-origin frame the 1200 px band was holding ~12 MB
  of renderer for previews two screens away. 800 px and not 600 px for the one thing a
  stable-height fixture cannot measure: real rows grow after they paint (a code block
  highlights, an image decodes, a tool card expands), so a card can arrive with less
  warning than a fixture's box gives.
- **The answer belongs to an element, not to the hook.** `useNearViewport` keeps
  `{ element, near }` as one piece of state: a *new* node the ref is handed starts at
  `near: false`, and a stale observer report for a node the hook no longer holds is
  dropped. The old shape (`near` as its own state) let a message row that re-keyed onto a
  new element — a tool card that became a result, a list reorder — inherit the previous
  element's answer, and with the start value false the page showed an empty preview box
  for a card that was never observed. `ref(null)` (an unmount) clears the held element and
  keeps the answer, so re-attaching the same node keeps its frame. Pinned by
  `hooks/useNearViewport.test.mjs`.
- **The band needs a `root`, and this is the part that was wrong first.** A scroller
  clips: an element 1000 px above the chat is clipped to nothing, and a `rootMargin`
  around the *window* cannot reach it. Measured, a window-rooted 1200 px band mounted
  **2 cards of a 15-card transcript** — the viewport, wearing a margin. `chatScrollRoot`
  hands the observer the transcript's own `.chat-scroll-container` (the chat's scrollport,
  the same element its scroll anchoring and its e2e probes measure), and the margin then
  means 1200 px of transcript in each direction. A preview with no chat around it — a
  panel's markdown preview — gets `null` and the window answers.
- A diagram follows the same rule from `components/MermaidBlock.tsx`:
  `diagramWanted = previewVisible && (near || zoomOpen)`, and off the band the render
  state is set to `null`, which drops the SVG string and the SVG's DOM with it.
  Measured with `node e2e/workspace-memory.mjs --fixture=16 --mermaid=all --sessions=1
  --cycles=0 --pages=0 --scroll=0`, the same command on both trees: in-document elements
  **7,187 → 4,137** on the open page and **7,187 → 3,832** when the reader is back at the
  newest end; Chromium's node count at the peak of the walk **49,793 → 24,879** and
  **8,832 → 5,268** collected; and its `Documents` metric — the number of live DOM
  documents the page holds — **707 → 212** on the open page. That is ~2,560 nodes per
  diagram, most of them detached and reachable, and the render's documents are left
  behind the same way; the band bounds the drawn diagrams, the render count, and the
  documents the render leaves. The zoom dialog keeps its diagram: a diagram the reader
  opened is in front of them, and releasing it under the dialog would empty the dialog.
  Drawing a diagram on the way back changes the column's height by design, and the chat's
  own anchoring absorbs that — unlike a frame, whose box is held exactly (below).
  `components/MermaidBlock.test.mjs` pins the wiring.
- `shouldMountPreviewFrame` (lib/html-preview.ts) is the rule: a preview the reader
  asked for, and never while the reply streams. The growing page is drawn by
  `StreamingPreviewFrame`, a separate element; re-mounting a running frame on every
  chunk re-runs the page's scripts.
- The box keeps the height the page last reported (`clampHtmlPreviewHeight`, and
  `HTML_PREVIEW_LOADING_HEIGHT` while a document is being built), so releasing a frame
  moves the column by nothing. `e2e/preview-frame-lifecycle.mjs` requires the
  scroller's `scrollHeight` and the top card's position to be **identical** across a
  release, because the chat's scroll anchor (`pickScrollAnchor`, `applyScrollAnchor`)
  is measured against them — a box that changes size on the way out is a jumped
  viewport.
- Off the band the document is not built at all, so a React preview's 670 KB inlined
  runtime is never assembled for a frame nobody can see.
- **A release is pixel-exact; a first mount is not, and that is the honest boundary.**
  Releasing a frame leaves the box at the height the page last reported, so a release
  moves nothing (asserted). A page mounting for the first time grows its box from the
  320 px placeholder to the height the page reports, the column grows with it, and the
  band's membership moves with the column: measured, a jump to the newest end kept
  mounting frames for a few seconds as each page reported its size. That is the
  transcript finding the height it needs, not a leak — it is bounded by the band, and it
  is why the e2e measures the reader's toggle on the exact card it pressed and the totals
  as inequalities. A fixed placeholder height would stop the growth and cut pages the
  reader is reading, which is the worse trade.

## A document outlives the widget that showed it: Monaco models, and the directory cache

**The model is the document, and the document is the tab.** A Monaco model is created
with `monaco.editor.createModel(value, language, uri)` and lands in a **global** registry;
`editor.dispose()` disposes only a model the editor made for itself (`_ownsModel`, set when
`create()` is given `value`/`language` and not a model, cleared when a model is handed in),
so a document model a widget swapped in is a model nobody ever takes back. Measured on
this branch before the fix: 32 documents opened and closed left **34 models**, 32 tabs open
left **66**, and the count did not move when every tab was closed. Each one is a parsed
text buffer, its tokenization, its undo stack and its view-model, for a document the reader
closed an hour ago.

`lib/editor/model-registry.ts` owns them, keyed by the **document** and not by its path:
`documentKey ?? filePath`, the tab id the shell passes, because a temp tab and a
browser-picked tab have no path and keying them by `Uri.file("")` gave every pathless tab
one shared model. The rules:

- **an editor holds a reference, it does not own the model.** `acquireEditorModel` on
  attach, `releaseEditorModel` on the widget's teardown and on a document switch. A model
  at `refs > 0` is never disposed, so two editors on one document are refcounted, and a
  close that arrives while an editor is live marks the entry `closed` and defers the
  disposal to that editor's release.
- **the tab list is what closes a document.** `AppShell` calls
  `closeEditorDocumentsNotIn(new Set(fileTabs.map(t => t.id)))` on the tab record, because
  the close paths are many (close, close-others, close-to-right, close-a-group, a workspace
  reset, a temp tab becoming a file) and a close added to each of them is a close that one
  day will not be there.
- **inactive models are bounded, by LRU, and parking keeps the words.**
  `MAX_INACTIVE_MODELS = 24`: past that, the least-recently-*shown* model at `refs === 0` is
  disposed and parked as `{ text, language }`. The reader keeps the buffer and the language
  of every tab and pays the tokenize again; what is lost is the parked document's **undo
  history**, which is the trade the bound buys and the probe says out loud. The LRU clock is
  a monotonic counter, not `Date.now()` — a fast tab switch happens inside one millisecond
  and a clock that ties evicts the document that was just shown.
- **the parked words have their own budget, and a duplicate is never parked at all.**
  The count bound bounds Monaco documents, and says nothing about the text the parking lot
  keeps for the documents whose models were given back: 24 parked copies of a 2 MB generated
  file is 48 MB the page shows nowhere. So `MAX_PARKED_BYTES = 8 MB` bounds the words,
  `entry.parkedBytes` and `registry.parkedBytes` account them (2 bytes per character, a
  deliberate over-estimate against V8's one-byte Latin-1 strings), and
  `enforceParkedBudget()` hands copies back least-recently-shown first. The rule that makes
  that safe is `reportEditorDocumentText(key, { dirty, shellHoldsText, diskBacked })`, which
  `AppShell` answers for every editor tab from the tab record: `tab.draft` **is** the
  document's unsaved buffer, and a tab with a path the disk can read back owns its clean
  words. A document whose latest text lives in the tab record or on disk is therefore parked
  as a name and a language (`duplicateParks` counts those parks), which is the ordinary case
  — a day of reading files costs **zero** parked text, measured by
  `e2e/editor-model-lifecycle.mjs` — and a report that a document went clean frees its
  parked bytes at once, so saving a file is what makes it free. Everything the shell has not
  accounted for (a scratch buffer with no path, a document no shell reported, an entry opened
  before the report) is an **original**: its words are kept, and the budget's overflow is
  published as `parkedProtectedBytes` rather than paid for with the reader's work. A report
  for a key the registry does not hold is kept in `registry.reported` (bounded,
  `MAX_REPORTED_SOURCES`) and adopted by the entry when it is born, because a tab is reported
  long before its editor ever mounts — dropping that report would put a copy of every
  ordinary file back in the parking lot. Reopening a document parked **with** words takes
  them (they are the newest the reader left); one parked **without** them takes the caller's
  `source.value`, which is the shell's fresh answer — the newest copy, never an old snapshot.
  `lib/editor/model-registry.test.mjs` pins all of it, including that the budget is never met
  by emptying a document whose words are the only copy.
- **the editor is born on its temporary model, on purpose.** Handing the registry's model
  to `monaco.editor.create({ model })` looks strictly better (no copy of the file made and
  thrown away in the first paint) and it **breaks the document's chosen indentation**:
  a model created outside an editor is born from the model service's shared configuration,
  the service re-applies its detection default to it, and `lib/editor/settings/apply.ts`
  replies to that only when a settings *layer* decides the file's indentation — a document
  menu's claim is not a layer, so nothing writes the choice back. Measured by
  `e2e/editor-document.mjs`: a file whose menu chose "Spaces: 4" indented with **2**. The
  temporary model is Monaco's to dispose (`_postDetachModelCleanup`), so it was never the
  leak; the probe asserts the split: no document model disposed by a widget's teardown,
  every temporary disposed by Monaco, none left on the page.

**The directory listing cache has a bound of the same shape.** `lib/file-listing-cache.ts`
was a `Map` with a TTL and nothing else: entries past their expiry stayed in the map, and
an unbounded walk of a large tree was an unbounded cache. It is now a TTL **and** an LRU
with `MAX_CACHED_DIRECTORIES = 300` — listings in this repository measure ~11.2 KB parsed
on average, so the bound is a ~3.3 MB ceiling and not a guess — with a 1 s expired sweep,
`touch()` on a read and on a publish, and `stats().{expired, evicted}` so the number is
reportable. Eviction is **not** invalidation: the revision/generation counters that carry a
tree's freshness are untouched by a trim, in-flight requests all answer (an evicted entry
does not cancel its read), a forced refresh still forces, and the prefetch concurrency limit
is unchanged. `lib/file-listing-cache.test.mjs` pins the capacity, the LRU order, the
expired sweep, the in-flight case, and that a long exploration leaves the size flat.

**A directory is not a unit of memory, so the cache counts bytes beside the count.**
`MAX_CACHED_LISTING_BYTES = 4 MB` and `estimateListingBytes(entries)` — a structural walk
(names × 2, ~96 B per entry object, slots, a 25 000-node cap that makes the estimate a
floor and survives a cycle), taken once per publish, never in a render. `take()` and `put()`
are the only ways an entry moves, so the accounting is right on replacement (a forced
refresh of a folder that grew counts the new listing, not the sum of both), invalidation,
expiry, eviction and `clear()`. `prune()` drops the expired listings first and then the
least recently needed **until both bounds are satisfied**, at every publish. One folder
bigger than the whole budget is **returned to the caller and not kept** (`stats().oversized`
counts the refusal): the reader sees their `dist/`, the cache declines to become the page's
memory, and a second visit asks again — an oversized folder is not cached, not poisoned.
Prefetches go through the same publish path, so a prefetch of fat folders evicts the folders
this tab needed least, exactly like a reader walking the tree. `size()` reports
`{cached, inflight, max, cachedBytes, maxBytes}`; the probe reads it from
`__piFileListingCache`.

**What was measured and deliberately not changed: the Git panel.** Its keep-mounted views
were read end to end. The default panel (log list, changed files, branch tree, one commit
diff) is **hundreds of KB**, not tens of megabytes: the commit log is virtualised and paints
**0 rows** while hidden, and the retained data is the commit records (~1-5 KB each), the
branch/tag rows (1-3 KB), the changed-file rows (2-4 KB) and the last open diff's DOM
(~3-10 KB per line, the largest single item). The wins available there are a virtualised
branch/tag tree, a cap on retained commit records, and not rendering a hidden commit diff's
lines while keeping its patch string — each one a feature-shaped change to a view the
reader uses, for a few megabytes on the biggest repositories. This branch leaves them
alone; the numbers are here so the next person does not re-measure them.

The second pass over the panel (2026-07, the parked-text/cache round) confirmed the half
that the first pass could not see, and it is the half that made lazy-mounting unnecessary:
**a hidden Git view runs no work at all.** Every read is gated on `GitPanelActiveContext`
(`useGitQuery` with `enabled: active`, `useGitEvents` with `enabled: active`), so a hidden
panel fetches nothing, subscribes to nothing that a visible one does not, and keeps nothing
warm — the 30 s auto-refresh, the events stream, the repository list and the deferred
project list all stop. The file-history view is the **same** virtualized log list over
`getLog({ maxCount ≤ 500, file })`, so it costs no rows while hidden either, and its scroll
offset is remembered per target (`rememberLogScroll`) precisely so a view that unmounts
comes back where the reader left it. The remaining cost of a hidden panel is the DOM the
first pass measured. Lazy-mounting those bodies was therefore **not** implemented: the
state worth keeping (filters, selected branch, selected commit, expanded folders) lives in
the panel root and in module memory, and unmounting a body the panel can rebuild buys
hundreds of kilobytes of DOM in exchange for the reveal/locate effects that the panel's
comments say only work on a visible pane. `e2e/workspace-memory.mjs` steps 13a-c sample the
panel opened, the log read, and the panel hidden, so the DOM cost of keeping it mounted is
a row in the probe rather than a rumour.

**The conversation's retention policy was verified, not redesigned.** The loaded window
trims by count (`trimLoadedWindow`) and then by payload (`trimLoadedWindowByBytes`) in one
effect in `hooks/useAgentSession.ts`, and the two rules use the same floors: the rendered
window plus slack, the protected rows (an anchor the viewport is re-attaching to, a search
target) as the eviction's stop line, and the fetch watermark, so the byte budget can neither
empty the page the reader stands on nor make "load earlier" re-ask a page it already has.
The payload estimator is memoized per message object (`createMessageBytesEstimator`, a
`WeakMap`), so streaming does not re-walk a 600-row window's contents — the per-effect cost
is 600 map lookups and a sum. Deferred content releases on collapse
(`shouldReleaseOnCollapse`), the caches answer to the page's own pressure
(`registerContentCache` / `announceContentPressure`), a failed thinking read deletes its key
so the next expand asks again, and a successful one re-accounts its bytes at 2 bytes per
character, the figure every other budget in the chat uses (counting characters claimed half
of what the cache held). The thinking cache is deliberately global and bounded (100 entries,
4 MB, pressure-cleared): a session switch costs a refetch, and the bound is what keeps the
previous conversation's reasoning from growing without limit. `lib/content-retention.test.mjs`
is the retention layer's own unit test (entries, bytes, replacement counted once, an entry
bigger than the budget not kept, LRU on read, the pressure report's numbers).

## Measuring the page: what was ruled out, with numbers

`node e2e/workspace-memory.mjs` drives the browsing workflow — open four of the
largest sessions on disk, load earlier pages, switch between them in cycles, walk a
preview-heavy transcript, open the Artifacts page, idle, repeat — and samples
Chromium's own `Performance.getMetrics` (heap, DOM nodes, live listeners, **`Documents`
— live DOM documents, which is the metric that makes a preview-heavy transcript legible:
a ```html fence is a document, and a diagram's render leaves them behind**), the
in-page counts (mounted rows, frames, editors, terminals) and the browser's process
tree RSS. `--json` writes a file for a before/after diff. Read the *per repeated
cycle* line and the number after `HeapProfiler.collectGarbage`: a heap that grows and
then flattens is the engine reusing its arena; a heap that climbs by a similar step
every cycle, with nodes and listeners climbing with it, is retained state.

Ruled out on this tree, with the measurements — the work is done, and a rule that
quietly regrows any of these is the regression to watch for.

| Suspect | Measured | Verdict |
| --- | --- | --- |
| "A long conversation mounts every message" | a 3915-message session renders **9 rows**; after three older pages, **69**; the loaded window slides and the rendered window is clamped (`MAX_NAVIGATED_LOADED_MESSAGES`) | virtualising the transcript buys nothing: there is nothing to virtualise |
| "Switching sessions retains the last one" | 4 heavy sessions, 2 switch cycles: 96.4 → 69.2 MB, **42.4 MB** after a collect; 30.2 MB on a blank new session | flat, and given back |
| "Subscriptions pile up" | listeners 954 → 1114 across cycles; 1031-1172 after each collect | stable; the pre-collect excess is garbage DOM, not live handlers |
| "Streaming updates grow the page" | `node scripts/memory-bench.mjs --wire --calls 120`: wire 131.8 → 50.9 MB, page state 99.5 → 33.3 MB, 280 window rows handed back | Phases 5-8 are on this branch; the live path is not the remaining cost |
| "The Artifacts page keeps its thumbnails" | opened and scrolled: 81.4 MB / 8346 nodes, **33.0 MB / 3486** after a collect | transient |
| "Monaco models accumulate" | the row used to read "clean; nothing to change" — it was measured on the *editor* count and the settings registry, and it was wrong about the models: 32 documents opened and closed left **34 models** in Monaco's registry, 32 tabs open left **66**, and all of them were still there after every tab was closed (`node e2e/editor-model-lifecycle.mjs --open=32 --cycle=8 --measure-only`). The fix is `lib/editor/model-registry.ts`; the same probe after it reads **0** models after the marathon, **25** with 32 tabs open and one on screen (1 active, 24 inactive, 8 parked) and **0** once every document is closed, and the page's heap at the all-closed step 20.52 → 18.19 MB | real: the leak was the per-document models, and a document model is now a counted, bounded thing (see below) |
| "Closed terminals keep their scrollback" | 0 `.xterm` in this workflow; the server's pruner trims a live shell's scrollback | not reached here; xterm's 8000-line buffer per `components/TerminalPanel.tsx` is the thing to measure if terminals become the report |

## Files

`bin/server-flags.js`, `scripts/dev-server.mjs`, `scripts/web-dev.mjs`,
`scripts/lan-server.mjs`, `bin/pi-web.js`, `desktop/server-launcher.cjs`,
`next.config.ts`, `lib/server-memory.ts`, `lib/client-memory.ts`,
`lib/sse-backpressure.ts`, `lib/page-stream-registry.ts`,
`lib/cache-registry.ts`, `lib/idle-session-cap.ts`, `lib/rpc-manager.ts`
(`everPrompted`, `releaseIdleTimer`, `idleCapCandidate`, `enforceIdleSessionCap`),
`lib/session-reader.ts` (`SM_CACHE_LIMITS`, `shrinkSessionManagerCache`),
`lib/session-prompts.ts`, `lib/artifact-index.ts`, `lib/composer-queue.ts`,
`lib/terminal-manager.ts`, `app/api/file-index/route.ts`,
`app/api/agent/debug/route.ts`, `app/api/agent/[id]/lease/route.ts`,
`app/api/agent/[id]/release/route.ts`, `hooks/useAgentSession.ts`,
`instrumentation-node.ts`, `scripts/memory-bench.mjs`,
`lib/deferred-message-content.ts`, `lib/tool-update-delta.ts`,
`lib/event-payload-limit.ts`, `lib/content-retention.ts`, `lib/chat-lazy-load.ts`,
`lib/agent-event-stream.ts` (the gated append, the delta encoder, the budget),
`lib/rpc-manager.ts` (`leafEntry`), `lib/session-reader.ts` (the history
projection), `app/api/agent/[id]/events/route.ts` (the query switches),
`app/api/sessions/[id]/entries/[entryId]/{thinking,tool-result-image,tool-result-content}/route.ts`,
`components/MessageView.tsx` (the fetch on expand, the release on collapse, the
truncation notice), `components/ChatWindow.tsx` (the window's size),
`hooks/useAgentSession.ts` (the pairing, the reconstruction, the trim).
Tests: `scripts/server-flags.test.mjs`, `scripts/prod-server-flags.test.mjs`,
`lib/server-memory.test.mjs`, `lib/cache-registry.test.mjs`,
`lib/idle-session-cap.test.mjs`, `lib/rpc-manager-idle-timeout.test.mjs`,
`app/api/agent/release-route.integration.test.mjs`,
`app/api/agent/debug-route.integration.test.mjs`, `lib/next-config.test.mjs`,
`lib/deferred-message-content.test.mjs`, `lib/tool-update-delta.test.mjs`,
`lib/event-payload-limit.test.mjs`, `lib/agent-event-stream-phases.test.mjs`
(the wire: deferral, order, deltas, the budget), `lib/chat-lazy-load.test.mjs`,
`lib/sse-backpressure.test.mjs` (the byte strategy, the drop, the close, every
route's guard)
(the sliding window, the cursor, the protected row),
`components/memory-live-path.test.mjs` (the client half no unit test can reach),
`hooks/useAgentSession.history-owner.test.mjs` (the window names the session its rows
read from), `components/thinking-read-failure.test.mjs` (a failed read says why, in words).

The page side has its own harnesses: `e2e/workspace-memory.mjs` (the browsing
workflow, the browser's own metrics, `--fixture=N` for a controlled count of preview
fences, `e2e/memory-fixture.mjs` writes that session), `e2e/preview-frame-lifecycle.mjs`
(the frame is mounted, given back, and nothing moves), `hooks/useNearViewport.test.mjs`
(the band, the start value, the disconnect), `lib/html-preview.test.mjs`
(`shouldMountPreviewFrame` and the sandbox invariant), `components/MermaidBlock.test.mjs`
(where the diagram rule lives). Files of that rule:
`hooks/useNearViewport.ts` (the band, `chatScrollRoot`), `components/HtmlPreviewBlock.tsx`,
`components/MermaidBlock.tsx`, `lib/html-preview.ts`,
`components/StreamingPreviewFrame.tsx`, `components/MarkdownBody.tsx`,
`components/ArtifactCard.tsx`.

The document-model rule: `lib/editor/model-registry.ts` (the refcount, the close, the LRU
park, `editorModelStats`), `components/CodeEditor.tsx` (acquire on attach, release on
teardown and on a document switch, the temporary model it is born on),
`components/AppShell.tsx` (`closeEditorDocumentsNotIn` on the tab record).
Tests: `lib/editor/model-registry.test.mjs` (refcount, close-under-a-live-editor, the LRU
bound and the park, the tab-list sweep), `e2e/editor-model-lifecycle.mjs` (real Monaco:
one model per document, no temporary left behind, the buffer and the undo stack across a
switch, the exact model a close disposes, the bound at 32 tabs, `--measure-only` for a
baseline run). The directory cache: `lib/file-listing-cache.ts`
(`MAX_CACHED_DIRECTORIES`, `PRUNE_INTERVAL_MS`, `touch`, `stats`, `size`) with
`lib/file-listing-cache.test.mjs`. The payload budget: `lib/chat-lazy-load.ts`
(`LOADED_WINDOW_MAX_BYTES`, `LOADED_WINDOW_NAVIGATED_MAX_BYTES`,
`PAYLOAD_ESTIMATE_NODE_BUDGET`, `estimateMessageBytes`, `createPayloadEstimator`,
`loadedWindowByteCap`, `trimLoadedWindowByBytes`), wired in `hooks/useAgentSession.ts`
(the trim runs the row cap, then the byte budget, on the same floors).
`e2e/near-viewport-band.mjs` is the band-width sweep the 800 px is taken from.

Re-swept on this machine during the byte-budget round (24 preview cards, 24 steps at
90 ms, `--margins=400,600,800,1200`): readiness is **identical** across the four bands
(21 of 24 cards ready before arrival, the same three late), while the cost climbs —
peak frames 5 / 6 / 7 / **9**, DOM nodes 494 / 506 / 506 / **518**, lateness 3 ms at the
three narrower bands and **5 ms** at 1200 px, heap flat at 13-14 MB. So 1200 px buys no
readiness and pays in frames, and **the default stays 800 px**. The one number that moved
against the older sweep is 400 px, which measured as ready-before-arrival equal here rather
than degraded: the readiness penalty of a narrow band shows on a conversation whose cards
are heavier than this fixture's, so the band is kept wide for the transcripts the fixture
does not model, and the frames a wide band mounts are the cost the sweep does show.

The older-history row: `lib/history-page-control.ts` (`planOlderAsk`, `createOlderPageLock`,
`OLDER_PAGE_LOCK_STALE_MS`, `OLDER_PAGE_NO_PROGRESS_AUTO_ASKS`, `olderPageOutcome`,
`canRenderOlderSentinel`), `lib/fetch-timeout.ts` (`PANEL_READ_TIMEOUT_MS`,
`readJsonWithDeadline`), the asks and both triggers in `components/ChatWindow.tsx`
(`loadOlderPage`, `olderSettleSeq`, the render-phase switch block, the sentinel's
`canRenderOlderSentinel` gate), and in `hooks/useAgentSession.ts` the bounded
`loadContext`, `contextPageIdRef`, `cachedHistoryFlags` and the eviction's paired
`setHasEarlierMessages`.

## The runtime's own memory: the report, the reasons, the bounds

The processes are separate and so is the measuring. The web process's meter
(`lib/server-memory.ts`) counts the sessions *this* process holds, and in the
split that is nothing: the sessions live in `pi-desk-runtime`. The runtime's
diagnostic is its own — `npm run runtime:memory`, answered by the runtime over
its authenticated socket (`runtime.memory`), and carried by
`npm run runtime:status -- --json`. It reports RSS/heap/external, the largest
categories, the sessions with the reason each is loaded, the resources, the
replay and cache bounds with what they did, the valve's record, the limits with
the environment resolved, and a bounded ring of samples the process took on its
own beat. It never reads a transcript: sessions are ids, cwds, counters and one
`stat` of their file. A diagnostic that walks the entries is a diagnostic that
becomes the largest allocation in the process being diagnosed.

The rules behind it, each of which is a defect that was live:

- **A wrapper's destroy hooks are a list.** They were one slot, and the runtime
  host's release overwrote the registry's — every session the process ever
  opened stayed in `__piSessions` after it closed, dead, holding its parsed
  transcript, for the life of the process. `reapDestroyedRpcSessions()` is the
  second line: it recognises a *disposed* wrapper by the wrapper
  (`disposeSettledAt`), needs no hook to have fired, and runs on the sampler's
  beat. It never touches a *closing* wrapper: that one still owns its session and
  its extensions may be appending to the JSONL.
- **Retention answers with a code, not a boolean.** `IdleRetentionReason`
  (`running`, `browser_listener`, `pending_extension_request`, `active_custom_ui`,
  `queued_composer`, `grace`, `no_session_file`, `session_file_gone`,
  `active_liveness_provider`, `forced_shutdown`, `not_alive`, `eligible`), counted
  into `status.sessions.retainedBy` and carried per row in the report.
  `session_file_gone` is the case the boolean hid: a deleted transcript made
  `statSync` throw, the candidate was `null`, and the parsed session was kept
  forever.
- **A byte bound is a number of bytes, measured without allocating a copy of the
  thing.** `lib/byte-estimate.ts` walks the payload (UTF-8-aware, V8-aware,
  cycle-safe, node-budgeted). Its tests record two defects of the first version:
  scaling the sampling window's own length ratio, which squared the input (a 40 MB
  string answered as 859 GB, so every large frame went over the ceiling), and
  scaling container charges that were already complete (120 MB answered for a 20 MB
  array). The rule: a value's cost is **linear in the value**; only an unfinished
  walk may scale.
- **No maximum RSS is promised.** RSS carries allocator pages and native memory
  that no session release hands back; the bounds are retention bounds, and a policy
  keyed on RSS destroys warm work in a process that had room. The heap-pressure
  policy is off by default, acts on the heap, releases only genuinely idle
  sessions, oldest first, bounded per sweep.

Files: `lib/byte-estimate.ts`, `lib/runtime-memory-settings.mjs`,
`runtime/events.ts` (`maxFrameBytes`, `unretained`, the gap accounting),
`runtime/host.ts` (`memoryReport`, `startSampler`, `runIdleSweep`,
`applyHeapPressure`, `rememberIdempotency`, `expireIdempotency`, `noteLease`),
`lib/rpc-manager.ts` (`onDestroyCallbacks`, `fireDestroyCallbacks`,
`disposeSettledAt`, `reapDestroyedRpcSessions`, `idleRetentionInfo`,
`retentionFacts`, `getSessionRetentionRecords`, `getRetentionSummary`,
`getRuntimeRetentionCounters`, `getIdleValveStats`,
`releaseIdleSessionsUnderPressure`, `pruneStartBookkeeping`),
`lib/idle-session-cap.ts` (`IdleRetentionReason`, `selectIdleSessionsUnderPressure`),
`bin/runtime.mjs` (`memory`, and `status -- --json`),
`lib/runtime-protocol.ts` (`RUNTIME_REPLAY_MAX_FRAME_BYTES`,
`RUNTIME_IDEMPOTENCY_MAX_BYTES`, `RUNTIME_IDEMPOTENCY_MAX_VALUE_BYTES`,
`RUNTIME_MEMORY_SAMPLE_INTERVAL_MS`, `RUNTIME_MEMORY_MAX_SAMPLES`,
`RuntimeMemoryReport`, the `runtime.memory` method).
Tests: `lib/byte-estimate.test.mjs`, `lib/runtime-memory-settings.test.mjs`,
`runtime/runtime-memory.test.mjs` (a real runtime over its socket: shape,
authentication, privacy, limits that agree with the process),
`runtime/replay-pressure.test.mjs` (20 000 and 200 000 frames inside the bounds),
`runtime/runtime-idempotency.test.mjs` (the cache in a real host), and the
ceiling/reason cases in `runtime/events.test.mjs` and `lib/idle-session-cap.test.mjs`.

## Audited this round, deliberately not fixed (the next round starts here)

Two read-only audits (the chat's retention policy, and the Git panel's hidden
retention) ended in the same place: **the policies that exist are correct and
bounded**, and what is left is a short list of wiring gaps and unbounded
collections, each with a minimal fix. They are recorded here with the evidence,
not implemented, because each one is a behaviour change to a view the reader
uses and this round's budget went to the byte budgets above.

1. **The page's memory-pressure release is never triggered.**
   `announceContentPressure()` (`lib/content-retention.ts`) has no caller in the
   browser, and `CONTENT_PRESSURE_EVENT` has no listener — the sampler in
   `hooks/useAgentSession.ts` only *reports* `jsHeapBytes` on the lease renewal,
   and the valve that reacts (`applyMemoryPressure`, `lib/server-memory.ts`) runs
   in the server process and cannot touch the page heap. So the caches that
   already answer to pressure never hear about it: ~4 MB of thinking plus every
   open card's fetched text (the module's own figure: a dozen 2 MB logs = 24 MB)
   stays for the tab's life. Fix: compare the sampled `jsHeapBytes` to a named
   budget at the sample site, call `announceContentPressure()`, and have
   `MessageView`'s deferred cards subscribe and `release()`.
2. **The byte pass overwrites the fetch watermark the count pass wrote.**
   `trimLoadedWindowByBytes` runs on the *count-trimmed* list, so its
   `fetchedOldestEntryId` is the head after the count eviction, and
   `setHistoryCursor(byBytes.oldestEntryId)` writes that newer value over the
   correct one. When both passes evict in one run — exactly the image-heavy
   sessions the byte budget exists for — the sentinel stays alive and every
   "load earlier" re-asks the page the count pass just dropped. Fix: write the
   cursor once per pass pair (keep the count pass's value; pass the pre-pass
   `entryIds[0]` in as the watermark).
3. **The eviction floors are counted in messages; the rendered window is in
   grouped rows.** A turn's tool calls fold into one rendered node
   (`components/ChatWindow.tsx`), so `floor = visibleCount + slack` in messages
   can evict rows inside the rendered tail. Fix: report the message index of the
   first rendered row as the floor input.
4. **Two unbounded collections:** `lib/draft-store.ts`'s in-memory `drafts` Map
   (the 50-key/20 000-char and 10-key/8 MB caps are the *persisted* copies only,
   and each abandoned New Session composer leaves a key with its base64 images),
   and `lib/tool-call-expansion.ts`'s `expandedToolCalls` Set (`clearExpandedToolCalls`
   has no app caller). Fix: LRU both, with the bounds the persisted copies already use.
5. **The view cache's bytes are JSON characters, not heap** (`JSON.stringify(...).length`
   in `lib/session-view-cache.ts`): a CJK transcript costs ~2× the accounted size.
   Same lesson as the three caches this round fixed — a JS string is UTF-16.
6. **The Git panel's cost is not the hidden panel** (0 SSE, 0 watchers, 0 timers,
   ≈9 painted log rows while hidden); it is one open **split** diff, which paints
   every patch row (a 2 MiB patch is 20-40 k lines, ~7 nodes each). Cheapest fix in
   the file: render `<DiffView>` only when `useGitActive()` is true while keeping
   `patch`/`files` in state (`components/git/log/CommitDetail.tsx`) — a *render*
   gate, never a state reset, and `useGitActive()` goes with the other hooks at the
   top (the file's early-return rule, `components/git/hook-order.test.mjs`).
   Second: virtualize the branch/tag tree (the only unbounded list,
   `BranchSidebar.tsx`'s three `.map()`s, 98 rows ≈ 1.1-1.4 k nodes) preserving
   `data-branch-row-key` measurement for reveal/centre. Third: cap retained commit
   records at a page window (~800) while keeping `snapshot`/`hasMore` — matters only
   on a repository where someone `Locate`s across 1 000 commits.
7. **Stale Git state that survives a repository switch** (small, worth the symmetry):
   `LogPanel`'s `commits/lanes/snapshot` keep the previous repository's 200-1 000
   records until the view is shown and the new read lands; `CommitDetail` keeps the
   last commit's `files`/`patch` (≤ 2 MiB) after `commit` goes null;
   `GitPanel.fileFilter` and `serverProjects` are not in the `cwd` reset.

## The web process's own bound: a peak, a slope, a ratio, and a valve that can arrive

The runtime has its own memory story (above). This is the **Next.js web process's**,
and it had the same three failures at once: the meter could not say what was held, the
valve could not arrive, and nothing bounded admission. A soak on this checkout measured
a dev server at **3 776 MB settled RSS** (peak **4 416 MB**) with
`pressure: { active: false, reasons: [] }` at **every one of 24 samples** — the app
knew it was holding 745 MB of named stores and had no rule that acted on it.

**1. The meter says what the process is holding, and when it stopped being a surprise.**
`lib/server-memory.ts` keeps a bounded sample ring, a **peak** per number, a
least-squares **slope** over the recent window (`trend.bytesPerMinute`,
`risingMs`, `direction`), `pressureRatio` (managed bytes over the **V8 heap limit**, not
over RSS), the **process identity** of both processes, and per-store bytes with a named
pruner behind every store that can grow. Two ways out, because nobody watches the debug
panel at 3 a.m.: a one-line **log heartbeat** every 120 samples
(`PI_WEB_MEMORY_LOG_INTERVAL_MS`, `0` off) printed by the process itself, and a
**heartbeat file** at `PI_WEB_MEMORY_HEARTBEAT` written on the sampler's beat. The file
exists for the moment the process is *gone*: a heap OOM takes the heap with it, and the
debug route is answered by the process that died, so the supervisor reads the last
sample back and prints it with the crash.

**2. The valve has triggers that can arrive, a cadence that adapts, and a release that
is measured.** Pressure is `over-budget` **or** `near-heap-limit` (85 % of the heap
limit — the trigger that fires before V8 stops the world for itself) **or** `spike`
(≥ 192 MB arriving inside the last 90 s) **or** `rising` (≥ 32 MB/min over a
qualifying window). `spike` is a fix to this module's first cut: the live re-measure-
ment showed six concurrent 48 MB bodies taking managed memory from 386 MB to 631 MB in
**eight seconds** while the 10-minute least-squares slope printed **2 MB/min**, so a
trigger that reads the long window alone is blind to the load that actually grows this
process. A step needs no span floor; a rate does; `rising` keeps its 3-minute span so a
spike never masquerades as a trend. The sampler adapts: 30 s at rest, 10 s while
rising, 5 s over budget or near the limit — **detection latency is the interval**, so a
meter that samples every 30 s cannot see a spike. Runs are serialized, the minimum gap
is a function of the reason, a run that frees nothing **backs off**, and every run
records **observed freed bytes** (managed bytes before and after). The idle-session
sweep is asked for a **short grace (5 s), never zero**: an empty grace releases a
session the moment the page switches away, and that is a running agent's state, not a
cache. Active sessions are never evicted and no agent is ever killed — the runtime is
not the launcher's child.

**2b. The valve's own plumbing, found by measuring it instead of reading it.** Three
defects survived the first implementation and each is now pinned:

- **A swallowed rejection.** The sampler called the valve with `.catch(() => {})`, so a
  valve that threw printed nothing and the soak's `last pressure run: none` was the only
  trace. The failure is now named on the console, once per beat, and the beat goes on.
- **The first sample was not acted on.** The sampler sampled, scheduled the next beat, and
  only checked pressure on the *next* beat — so a process that starts over budget (a big
  workspace, a restored panel, a machine that was never idle) waited a whole beat, 5 s at
  the fast interval and 30 s at rest, to have its stores released. The first sample is
  checked immediately now.
- **The runtime step could block, and could spawn.** Step 1 asks the runtime for its idle
  cap sweep, and that call goes through `ensureRuntime` — which will **adopt or start** a
  Pi SDK runtime for a process that has none. Measured: calling the valve in a bare Node
  process sat in that path past a 300 s probe budget. A memory-pressure path, a
  diagnostics path and a test process must never be the thing that spawns the user's
  daemon, so the step is asked only of a runtime this process is **already connected to**
  (and the run's actions say `sessions (runtime idle: not asked)` rather than pretending
  it looked and found nothing), with a 5 s deadline instead of the 30 s a user-facing call
  gets — a serialized run that waits 30 s is the release path blocked for 30 s.

`lib/server-memory.test.mjs` runs this chain end to end (a fake `process.memoryUsage`,
the sampler started at a 20 ms beat, a registering pruner): the trigger, the beat, the
pruner, and the before/after pair that `observedFreedBytes` is computed from.

Two facts to keep when touching this module, both from the soak that followed. The valve's
own plumbing had three defects that only driving it found (a swallowed rejection, a first
sample never acted on, and a runtime step that goes through `ensureRuntime` and so can
adopt **or start** the Pi SDK runtime from a pressure path — it is now asked only of an
already-connected runtime, with a short deadline); `PLAN-memory-bounds.md` records each
with the measurement. And under `next dev` the sampler runs in the instrumentation's
instance of this module while a route bundle gets its own, so
`GET /api/agent/debug`'s `pressure.lastPressureRun` can read `none` while the heartbeat
file and the log line read `spike`: the heartbeat file is the process-wide record, the
route's figure is per instance, and the pressure reasons and the buckets are read live and
carry no such gap.

**2c. The stores the report could not see, and the streams that leaked.** Three read-only
audits of this process (payload paths, long-lived resources, store inventory) were run
after the valve landed, and the three that agreed on the biggest items agreed on these:

- **The runtime client's session mirrors are the web process's own largest unbounded
  store.** The web process subscribes to the runtime's whole event feed and pushes every
  frame of every session into that session's mirror - with **no browser attached**, so
  scheduled tasks, subagents and background runs fill it overnight. It was bounded by a
  **count** (400 events), and these are full agent events: one 2 MB tool result parks 2 MB
  per session, per session the process ever opened. `streamingMessage` was never cleared,
  mirrors were never released, no pruner was registered, and the meter's only session
  bucket was `sessions.live (runtime)` - the *runtime's* RSS - so this process's report
  read ~0 for it. It now has a byte bound beside the count bound (charged as events
  arrive, never a walk), releases its events on a destroyed session with no stream
  attached and on a settled run with no stream attached, is a registered pruner
  (priority 2: the runtime re-sends what a page needs on the next subscribe), and has a
  bucket of its own, `sessions.mirrors (web)`, with the releasable figure in its note.
  **The shell is never deleted** - the gap contract in `ensureMirror` needs a mirror that
  reports a drop, so a reopen re-snapshots instead of replaying a timeline with a hole.
- **A stream the registry cannot name reports 0 bytes, and a stream with no meter is the
  same.** The rule this repo already states is that a store the meter cannot name is a
  store the valve cannot release; four per-page feeds (`agent-running`,
  `background-tasks`, `background-tasks-running`, `scheduled-tasks`) were not in
  `page-stream-registry` at all, the terminal's stream was registered without a meter, and
  `?type=watch-dir` was in neither registry. All are metered now, and the per-tab,
  per-terminal stream is the one that multiplies (`N` tabs x `N` terminals x a 256 KB queue).
- **Two streams whose cleanup was unreachable.** `lib/git/watch-stream.ts` reached
  `cleanup()` from the writer's close and the request's `abort` event only. A
  `start()` on a signal that is **already** aborted fires no event, so it armed up to 24
  `fs.watch` slots, a debounce timer per scope, a listener on the Git bus and a **25 s
  keep-alive interval that is not unref'd**, and registered a listener that can never
  fire; a consumer that cancels the body never fires `abort` either. Every git-panel
  open/close that raced a disconnect stranded all of it, forever. `?type=watch-dir` in the
  files route had the same shape for one `fs.watch` and its debounce timer. Both now
  carry the app's three-part rule - arm, `aborted` pre-check, `cancel()` - and the four
  feeds above gained the pre-check too. Pinned by `lib/git/watch-stream.test.mjs` and
  `app/api/files/watch-dir-route.test.mjs`, measured against the registries the leak
  lands in (watch count, page-stream entries, bus listeners).

Audited, deliberately **not** fixed, with the reason: the payload audits' ranked list of
per-request body copies (the upload path's ~6 simultaneous copies, `type=read` reading a
whole file, the export's `readFileSync`, caps enforced after the body is read in full,
`proxyClientMaxBodySize` costing **2x per concurrent request** because
`next-server` clones every non-GET body for `proxy.ts`, which never reads it). Each is
real and each needs a product decision (a smaller upload cap, a paged file read with the
viewer's `nextOffset`, a per-route body cap, moving bulk upload off the proxy matcher) -
they are per-request peaks, not resident growth, and the resident stores above are what
an idle process accumulates overnight. `PLAN-memory-bounds.md` keeps the inventory.

**3. The budget must sit where the trigger can reach it.** The dev budget equalled the
dev heap ceiling (2048 MB). `heapUsed` is under `--max-old-space-size` **by
definition**, so `managed = heap + external` crossed the budget only once the external
stores grew past the headroom V8 leaves above the heap — measured: 558 MB heap in a
902 MB commit, 307 MB external, 184 MB ArrayBuffers, over budget by 0 MB. The dev valve,
the one that protects the machine an agent is working on, **never fired**. The dev
default is now **70 % of the ceiling** (`DEFAULT_DEV_MEMORY_BUDGET_RATIO` → 1434 MB at
2048), derived from the ceiling so the pair cannot drift, clamped for a small ceiling,
and never above it. Above the 745 MB a loaded dev server settles at, below the 1261 MB
the soak's SSE phase peaked at. `--expose-gc` stays opt-in (`PI_WEB_EXPOSE_GC=1`) and
the meter reports `gcAvailable`: with it off, `collected` printed identical to
`settled` (307 MB external, 184 MB arrayBuffers, nothing handed back) — on by default
the valve would run a full main-thread stop-the-world collection, on a heap of up to the
ceiling, inside the request that asked for pressure, on a server streaming to open tabs.

**4. Pruning is prioritised, and admission is bounded.** `lib/cache-registry.ts` gained
`priority`: derived, rebuildable stores go first (session views 1, session path lookups
1, file listings / calendar prompt cache / artifact index / daily usage 2), the user's
unsent work last (terminals 5, composer queues 5). Prunable-under-pressure was the
existing design and pressure never arrived, so the load-bearing change is the **ceiling
at the door**: session path lookups (20 000 entries — the pair grew with every session
ever opened, and a 4 GB web process held 68-77 MB of it), the artifact index (32 MB
**total** — the per-file cap was 32 MB and the store is persisted and reloaded at boot),
consumed subagent marks (2 000 — one per subagent session, never removed), and the
composer outbox (**192 MB** of queued prompt + attachment characters, refused at
enqueue with the reason; the 100-item cap is not a memory bound: one image is the file's
size × 1.37 in the heap and 20 ride on one message).

**5. A crash restarts the web process and leaves the runtime alone.**
`bin/process-lifecycle.js` distinguishes four exits and labels a crash by shape:
`SIGKILL` → killed from outside / the system's out-of-memory killer / `kill -9`;
`SIGABRT` → the shape of a V8 heap OOM; `SIGSEGV`/`SIGBUS`/`SIGILL` → native code, not
the heap. A crash is restarted with an escalating backoff (1 s, 3 s, 10 s, 30 s, 60 s)
inside a 30-minute budget of 6, and past the budget the launcher **stops and says why**
— a server that cannot stay up is not a server that needs reboots. The crash line
carries the child's last memory sample. All four launchers pass `crashRestart` and name
the heartbeat file to the child. An overnight OOM is a UI that comes back in seconds,
not an app that stays dead until someone wakes up: the sessions, running generations,
MCP children and background tasks live in the detached Pi SDK runtime, which a web
restart does not touch, and what the restart interrupted is in `agent-runs.jsonl`
(`lib/agent-runtime-state.ts`), named in the message.

**6. Two polled routes were paying 157 MB for an answer that is always empty.**
`app/api/agent/running` and `app/api/agent/[id]/lease` imported
`lib/subagent-runtime.ts`. Importing the SDK measured **46 MB → 139 MB RSS** on a fresh
process; the subagent chain on top took RSS to ~295 MB and heapUsed to 112 MB
(**+157 MB, +392 ms** over the SDK alone) because it drags in the SDK's AgentSession
factory, the profile resolver, the prompt planner, the skills binding and the input
loader. And the run map is built in the **runtime** process, so read in the web process
it is always empty: both routes answered "no subagents active" for every session, which
silently switched off the sidebar's completion gate and the page's stream-keep hint
(`shouldKeepStream` in `lib/agent-event-connection.ts`). Both ask the runtime client
now; `lib/subagent-runtime.ts` keeps its exports for the runtime's own callers. Pinned
by `app/api/agent/hot-routes-imports.test.mjs`.

**7. `proxyClientMaxBodySize` is a real buffer, and 128 MB is the app's need, not a
typo.** Next's own doc: when `proxy.ts` is present Next **clones the request body and
buffers it in memory** so proxy and route handler can each read it, and
`proxyClientMaxBodySize` is that buffer's ceiling (Next's default 10 MB). Measured
against this app's dev server: a **48 MB** JSON `POST` to an app route costs
**external 4 → 196 MB, arrayBuffers 0 → 144 MB, managed 101 → 360 MB**, answered in
52 ms, and 4 concurrent bodies of that size is ~800 MB of external — which is exactly
the settled shape the BEFORE soak printed (external 307 MB, arrayBuffers 184 MB, heap
558 MB). The number is **kept at 128 MB** because the app's own largest legitimate body
is a composer prompt with 20 attached images (~107 MB base64; the desktop picker's
`MAX_SELECTION_BYTES` is 50 MB) — a lower ceiling breaks attachments. What is fixed is
visibility and reaction: the buffering now shows up as named bytes on the sampler's
beat, and `near-heap-limit` / `rising` can act on it. A per-route body cap (the
composer's ~128 MB, everything else ~10 MB) is the follow-up that would reduce the
ceiling; it needs the route inventory, and the old comment's justification
(`e2e/devtools-client-limit.mjs`) does not exist in this tree.

**8. Next 16.4.6 / Turbopack specifics, verified not assumed.**
`experimental.devMemoryThresholdRestart` stays **`false`** (the launcher prints
`⨯ devMemoryThresholdRestart`): Next's dev memory-threshold restart exits the server
with code 77, which drops every SSE stream, and the web process is the one holding the
page's live session wrappers; the app's bound is the valve, which reports what it freed
(Next's own dev-only `DevMemoryMonitor` was removed in favour of it). `turbopackGc` is
on. `NEXT_DISABLE_MEM_OVERRIDE` is **not** set — it disables Next's
`--max-old-space-size` override, and `bin/server-flags.js` depends on that override
reaching the server child. `next dev` runs the server in-process, so the heap ceiling
the launcher sets **is** the web process's ceiling.

Measure with `node scripts/memory-soak.mjs --base-url http://127.0.0.1:<port>
--rounds 2 --detail 12 --sse 6 --body-mb 24 --body-concurrency 4 --label <name>`: it
drives the shapes that grew (session polling, session detail, the running route,
models/skills/tasks, the file/artifact/calendar indexes, navigation, SSE streams, large
JSON bodies), samples the meter per round, and prints peak, slope, pressure reasons and
the runtime side. Start the server with `PI_WEB_EXPOSE_GC=1` when the `collected` figure matters:
without it `gcAvailable: false` is printed and `collected` equals `settled`. Note for a worktree: this shell exports `PI_RUNTIME_*` for the **main**
checkout, so unset those four variables before measuring a checkout's own runtime, and
read the launcher's `adopted` / `started` line.

Files: `lib/server-memory.ts`, `lib/cache-registry.ts`, `lib/runtime-client.ts`, `bin/server-flags.js`,
`bin/process-lifecycle.js`, `bin/memory-heartbeat.js`, `lib/session-reader.ts`
(the path caches), `lib/artifact-index.ts`, `lib/composer-queue.ts`,
`lib/subagent-runtime.ts`, `lib/session-prompts.ts`, `lib/terminal-manager.ts`,
`lib/usage-daily/store.ts`, `app/api/file-index/route.ts`,
`app/api/agent/running/route.ts`, `app/api/agent/[id]/lease/route.ts`,
`scripts/memory-soak.mjs`, `scripts/{dev-server,web-dev,start-server,lan-server}.mjs`,
`lib/server-memory.test.mjs`, `lib/memory-heartbeat.test.mjs`,
`app/api/agent/hot-routes-imports.test.mjs`, `scripts/server-flags.test.mjs`,
`lib/composer-queue.test.mjs`, `next.config.ts`.

### Audited this round, deliberately not fixed

- **Per-route request body caps.** The proxy buffers up to 128 MB per concurrent
  request because the composer needs ~107 MB; every other route needs ~10 MB. The cap
  belongs at the route, with the inventory, not in the global setting.
- **`__piGitWatchers`** (`lib/git/watchers.ts`) has no ceiling — it is bounded by open
  pages, and a watcher holds a file-descriptor, so it is worth a bound when a report
  names it.
- **`__piUsageDailyStore`** (16 MB) and the file-listing index's TTL: bounded already.
- **The web process's floor is the SDK.** ~140 MB of the web process is the imported Pi
  SDK, and routes reach it on purpose. The measured lever is not to load less, it is to
  not load the *session-creation* chain into routes that only read a map.
