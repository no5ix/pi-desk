# Resource Management Dashboard

The page the sidebar's **Resource** row opens — one place to see what this application is holding,
in the process that holds it. It is monitoring and visibility only: it releases nothing, restarts
nothing, and interrupts no agent work.

**Files:** `lib/resource-monitor/{protocol,thresholds,sample,store,system-memory,client-metrics,process-info,process-tree}.ts`,
`app/api/resources/route.ts`, `app/api/resources/history/route.ts`,
`components/resources/{ResourceDashboard,ResourceArchitecture,ResourceCards,ResourceChart,ResourceSidebarRow,ResourceGlyph}.tsx`,
`components/resources/resource-format.ts`, `hooks/useResourceMonitor.ts`,
`lib/server-memory.ts` (the sampler's ring), `lib/runtime-client.ts` (`requestRuntimeMemoryReport`,
`requestRuntimeProcessReport`), `lib/runtime-protocol.ts` (`RuntimeProcessReport`),
`runtime/host.ts` (the `runtime.processes` op), `lib/sandbox/session-executor-registry.mjs`
(`summarize`/`requestStatus`), `bin/child-launcher.mjs` (the `launcher-status` frame),
`bin/session-executor.mjs` (the executor's bounded `status` op),
`lib/editor/diff-editor-registry.ts`, the `Resource Management Dashboard` block in
`app/native-theme.css`, `lib/i18n/locale-plugins.ts`.
**Checks:** `lib/resource-monitor/resource-monitor.test.mjs`,
`lib/resource-monitor/process-tree.test.mjs`,
`components/resources/ResourceDashboard.test.mjs`, `e2e/resources-dashboard.mjs` (the page in
Chromium over the app's real stylesheets, on a fixed snapshot: the unavailable marks, the two RSS
figures kept apart, a chart that breaks on a hole, the band, the phone width, both themes, the
header's Stop switch (it silences the polling and keeps the page and its figures, and Resume samples
at once), the range select measured as a **window, not a sample** (choosing 6 hours issues one
`history?range=6h` and no new snapshot request, the 15 s cadence is unchanged, the 360-point bound
shows up in the section's own note, and a stopped page asks for nothing on a range change), the
unmount that releases the polling and aborts both request slots, and the reserved scrollbar gutter
that keeps the header's rows from stepping sideways when the page grows). The monitoring suite is
the honesty suite: a registry that reads zero is a measured zero, a registry that **throws** is
`unavailable` with the source's own message, a sum with a missing addend is unknown, a history point
carries `null` and never a negative sentinel, and every advertised range is a window the rings can
answer.

## It is the Artifacts page's shape, not a new navigation

`WorkspaceView` (`components/AppShell.tsx`) gained one member: `resources`. The sidebar row is
`ResourceSidebarRow` rendered **directly before** `ArtifactsSidebarRow`, in the same group and with the
same classes (`sidebar-header-row sidebar-scheduled-row` + `is-active`) — no CSS was written for it,
so its size, hover and active ink are the sidebar's. The page is a lazy chunk (like `TasksView` and
`ScheduledView`) rendered over the chat column as an in-canvas `--z-sticky` overlay, `?view=resources`
in the URL, `openWorkspaceView("resources")` to open, and picking a session (`handleSelectSession`)
leaves it. Like `ArtifactsView` it owns **no Close control**: the shared closers clear the `?view=`
the opener wrote, so a reload does not reopen a page the reader left. The header's `Stop` is the
page's polling switch, not a way out of it (see below).

## Three processes, and the numbers are never summed

| Scope | Where it is read | Cadence | Measured or estimated |
| --- | --- | --- | --- |
| Machine | `os.totalmem()`; on Linux `/proc/meminfo` `MemTotal`/`MemAvailable` | the sample's 15 s | measured; **used/free/percent are unavailable on macOS and Windows** |
| Next.js (web) process | `lib/server-memory.ts` → `process.memoryUsage()`, `v8.getHeapStatistics()` | its own sampler, 30 s; the store samples at 15 s | measured |
| Pi runtime process | the runtime's own `runtime.memory` method, over its socket (`requestRuntimeMemoryReport`) | the runtime's own sample ring, 60 s | measured, except `sessions.loadedBytes` (a file-size proxy — estimate) |
| Connections / caches / watchers | `lib/agent-event-stream.ts`, `lib/page-stream-registry.ts`, `lib/sse-backpressure.ts`, `lib/file-watch-registry.ts`, `lib/terminal-manager.ts`, `lib/cache-registry.ts` buckets | per sample | measured counters; bucket bytes are what each store can name (estimate/partial) |
| Editor models, diff widgets | `lib/editor/model-registry.ts`, `lib/editor/diff-editor-registry.ts` — **read in the page**, because Monaco's registry is a browser registry | per beat | measured |
| Process tree (architecture section) | `runtime.processes` (runtime self-counters + the launcher's `launcher-status` + the executors' own `status`), one bounded `ps -axo pid,ppid,pcpu,rss,comm` scan for the web process's ancestry | per sample (15 s), in parallel with the memory report | measured, per source; `ps` CPU is a **lifetime average**, self CPU is a **delta**; an idle executor has no counters at all |

- `heapUsed` ⊂ `heapTotal` ⊂ RSS. Node reports `arrayBuffers` **inside** `external`. The page prints
  each with that note; no code path adds them into a total.
- The web process's `process.memoryUsage()` contains **none** of the runtime's bytes: the runtime is a
  separate OS process and the one holding every loaded transcript. `lib/runtime-client.ts` asks the
  runtime's existing `runtime.memory` method — the mechanism `npm run runtime:memory` already uses —
  and gets `null` when the runtime is not answering, which renders as unavailable, never as zero.
- Memory is measured at process level. The per-session rows are the runtime's retention records:
  a loaded transcript's **file size** (the idle cap's own proxy), explicitly labelled an estimate.
  No per-session heap attribution exists.

## The architecture section: what is actually running

The first section the page opens with is a picture of the **processes** this application forms, not
another meter. `lib/resource-monitor/process-tree.ts` is a pure builder — every I/O read lives in
`sample.ts` — and it is judged by `lib/resource-monitor/process-tree.test.mjs`. The rules:

- **A node is an OS process; a service is not.** The web server, the gateway/web-launcher chain
  (read from one bounded `ps -axo` ancestry scan — Windows has no `ps`, so the chain renders as the
  em-dash with its reason), the Pi runtime, the trusted child launcher, each per-session executor,
  and each tracked task/Git child are boxes with pids. The Git broker, the scheduler, the MCP host,
  the session → executor registry, the SSE registries are **dashed chips inside their host's box**
  with no pid. The Git broker is never its own box.
- **The sandbox is a boundary, not a box.** The executors and the launcher's children render inside
  a dashed zone labelled from the data: macOS strict mode says "macOS Seatbelt — one immutable
  profile per session"; everything else says "no OS sandbox on this platform", with the launcher
  row as the unavailable state and the launcher's own reason. Seatbelt is never claimed on Linux,
  Windows, or a non-strict run.
- **The counters keep their sources apart.** Web/runtime/launcher/ready-executor CPU are
  self-measured `process.cpuUsage()` **deltas**; the launcher's children and the ancestry rows are
  `ps` **lifetime averages**; the sources are printed in the hover title, and the first sample of a
  process answers no rate. A pid `ps` did not answer is an em-dash.
- **Totals are one-family sums.** `tree*` sums the launcher-named `ps` counters (launcher + live
  executors + children); `app*` is web + runtime + tree. A family with a missing addend is
  `unavailable` naming the missing members, never the partial sum. RSS is per-process residents;
  shared pages count once per process, and the note says so.
- **The executor row is a lifecycle row.** The registry's `idle` state — a registered session whose
  executor has not launched — is a row with **no pid and no counters**, labelled that it launches on
  the session's first sandboxed operation. Selecting an executor opens its detail: session, **generation**,
  state, sandbox, uptime, live command/tool counts. The generation is a rotation identity, never a
  bearer; the payload carries no socket paths, no profile paths, no tokens (pinned by a test that
  greps the JSON for those shapes).
- **It costs the page one read per cadence.** The runtime's `runtime.processes` method (bounded:
  100 executors, 200 children) and the single `ps` scan run **in parallel** with the memory report
  inside the store's sample; the component opens no timer, no fetch, no observer. `store.ts` keeps
  the previous `process.cpuUsage()` counters **keyed by pid** so a restarted web process starts a
  fresh delta series, and the history point carries the sample's `appRss`.

The lifecycle (creation → connection → execution → rotation → cleanup, with the generation-owned
endpoint as the reason cleanup cannot unlink a replacement's socket) and the isolation model
(per-session immutable profile, sessions as separate OS processes, host-as-coordinator-not-boundary,
macOS-only) are rendered as compact rows in the same section, in the app's words.

## A metric is measured, estimated, partial, or absent

`Metric` (`lib/resource-monitor/protocol.ts`) carries `state` with every value, and
`components/resources/ResourceCards.tsx` renders `measured` as a number, `estimate` as `≈ n`,
`partial` as `≥ n`, and `unavailable` as an em-dash with its reason in the tooltip. `value: null` is
the only shape an uncollected metric has, and `formatMetric` turns it into `—`. **A zero is printed
only for a metric that is genuinely zero.** Two shapes the browser check caught and the unit tests
now pin:

- **A source that throws is a failed read, not a zero.** Every source in `sample.ts` is read through
  `read()`, which returns `ReadResult<T>` (`{ ok, value }` / `{ ok, error }`), and the metric built
  from it is `unavailable` carrying `the source threw: <message>` and the source's own file. The
  shape this replaced — `read(source, 0)` — made a registry that exploded print "0 watchers", "0
  streams", "0 bytes queued": the misleading nil in a measurement's clothing. A **derived** figure is
  stricter than its parts: `sumMetric` and `unavailableFrom` refuse to add a missing addend, so the
  total SSE connection count and the queued-bytes total go unknown when one registry feeding them
  fails, while the sections those registries do not feed stay measured (one broken meter never greys
  out the page). `cachesSection` marks no row prunable and sets `prunersUnknown` when the pruner
  registry throws, and the caches card says the pruner list is unknown. `lib/resource-monitor/
  thresholds.ts` takes `nearThreshold`/`overBacklogLimit` as `number | null`: an unknown count raises
  no band, because "the monitor cannot see the streams" is not news about pressure.
- **A history point is nulls, never sentinels.** `web` / `runtime` / `system` are null (whole series
  absent) and `sseQueuedBytes` / `sseConnections` are null when their read failed; a real zero stays
  `0`. `ResourceChart` breaks the path on a non-number, so the reader sees the hole.
- the state chip is a translated word (`resources.state.*`), never the protocol enum painted into
  the UI, and the unavailable figure is one exported `UNAVAILABLE_MARK`, so the cards, the rows and
  the chart cannot disagree about what "not measured" looks like;

- the state chip is a translated word (`resources.state.*`), never the protocol enum painted into
  the UI, and the unavailable figure is one exported `UNAVAILABLE_MARK`, so the cards, the rows and
  the chart cannot disagree about what "not measured" looks like;
- a figure the app keeps in **megabytes** (`PI_WEB_MEMORY_BUDGET_MB`) is formatted as megabytes.
  Running it through the byte formatter printed a 1024 MB budget as `1.0 KB` — a figure a million
  times wrong, on the one row that names what the pressure valve acts on.

Uncollected today, and the smallest change that would expose each:

- **Watched paths** — `lib/file-watch-registry.ts` counts open watch *streams*, not the paths each
  opens. The smallest fix is to count the paths a stream registers when it opens a watcher.
- **Monaco diff model count** — Monaco's registry cannot say which of its text models belong to a diff
  widget. `lib/editor/diff-editor-registry.ts` counts the **live diff widgets** (a triple of counters,
  never a reference: a registry that holds a widget keeps it and its two models alive), and each
  widget is documented as owning a base and a modified model.
- **System used/free on macOS** — investigated and declined, and `lib/resource-monitor/system-memory.ts`
  keeps the reasoning. Node's only system-memory call is `os.freemem()`, and it is the **free-page
  count**: measured on a 128 GB Apple Silicon machine under load it answered **450 MB**, so
  `total − freemem` prints 99-100 % used and the 92 % band fires on every Mac, forever. A metric that
  manufactures an alarm is worse than the em-dash, so it is not imported (pinned by a test that greps
  the import list). `vm_stat`/`sysctl`/`memory_pressure` need a child process per read and print
  localised labels; an N-API binding (`host_statistics64`) is the right mechanism and means a compiled
  add-on per platform, for three numbers on a card. So macOS stays total-only with the reason printed.

## Pressure is classified in one file

`lib/resource-monitor/thresholds.ts` owns every band, and the cards only render the level it
returns — a threshold in a component is a threshold the monitoring layer does not know about. Its
bands are the app's existing triggers, by name: `PI_WEB_MEMORY_BUDGET_MB` against managed memory
(over it is **critical**, because the valve is already releasing; 80 % of it is elevated),
`SSE_HIGH_WATER_MARK_BYTES` and `resolveSseBacklogLimitBytes()` (past the backlog limit the app is
**closing** streams), the runtime's `PI_RUNTIME_HEAP_PRESSURE_MB` water mark — a **byte** figure that
is **off** by default — and `pressureActive`, and the runtime's replay/idempotency bounds at 90 %.
Only three bands are this app's own declaration: the machine's 80 %/92 % (no OS pressure object is
readable from Node), `WEB_APPROACH_RATIO`, and `RUNTIME_HEAP_PRESSURE_RATIO` (0.72 of a process's
committed heap, used when no byte budget names a trigger). **A reason raised at a declared band says
so in its own detail, beside the policy's real state.** The banner once read "the runtime's
heap-pressure policy acts at 72 % of V8's limit" while the policy was off and the ratio was
`heapUsed / heapTotal`, not V8's limit: the reader was told the app acts at that mark and waited for
an action that is never coming. The banner prints the reason and the metric, so the page says
**which** resource tripped.

The page has no controls that act on the process: no release, no restart, no session eviction.

## History, and what it costs

- **One sample per cadence, whatever the number of tabs.** `lib/resource-monitor/store.ts` serves a
  snapshot fresher than 15 s from its cache and joins an in-flight sample, so five tabs on the page
  cost one read of the meters, and the runtime's report crosses the process boundary at most once per
  interval. `?fresh=1` forces a sample.
- **The history is bounded by count and span both** (`RESOURCE_HISTORY_MAX_SAMPLES` = 1,440 at the
  15 s cadence, `RESOURCE_HISTORY_MAX_SPAN_MS` = 6 h — the widest range the page offers, so an
  advertised range is a supported range). That is ~220 KB in the web process, fixed, and the web
  series' own sampler ring reaches the same six hours (`MEMORY_HISTORY_LIMIT` = 720 at 30 s, ~72 KB);
  no sampler runs faster for it.
- **A response is bounded separately from the ring** (`RESOURCE_HISTORY_MAX_POINTS` = 360, one point a
  minute over the widest window). A window wider than the cadence is answered by
  `downsample()` in the store: equal-width buckets, the newest sample of each wins, a bucket with no
  sample is **absent** (downsampling never fills a hole), and the newest point always survives. The
  page keeps the same 360-point bound, so switching to six hours costs the chart its drawing, never a
  copy of the ring — and the runtime's own 48-hour ring is never shipped in a snapshot
  (`runtimeSamples: 0`: the page charts the store's history, and the card prints only the ring's size).
- **A range is a window, never a sample.** `hooks/useResourceMonitor.ts` splits the two duties: `beat`
  fetches the snapshot and reads no range, `loadHistory` fetches the window through a `rangeRef`, and
  the polling effect depends on the two stable callbacks and on no range — so switching a range
  recreates no timer, aborts no beat, and makes the server sample nothing. The newest ask wins
  (`historyAskRef` + the abort of the replaced range), each kind of request has its own one-at-a-time
  slot, and the teardown aborts both. While the reader has stopped the page, a range change asks for
  nothing: it redraws from the samples the page holds. The section's footnote prints what the window
  actually contains (`windowMs` / `resolutionMs` / `oldestAt`), so a six-hour axis never implies six
  hours that were never sampled.
- The history is in-memory by design: a restart empties it, `server.startedAt`/`pid` are in every
  response, and the chart **draws the gap** (`historyPid !== server.pid`) instead of joining two
  processes with a slope.
- **The charts are markup.** The app ships no chart library, so `ResourceChart` is an SVG polyline
  with its labels in HTML over the plot: no instance to dispose, no `ResizeObserver`, no canvas
  buffer. A series with a hole ends the path there.
- **The page owns its polling, and the reader owns the switch.** `hooks/useResourceMonitor.ts` runs
  one interval, skips a beat while one is in flight, asks for nothing while the tab is hidden, samples
  on the tab becoming visible, and on unmount clears the interval, drops the `visibilitychange`
  listener and aborts the request. A failed beat keeps the last snapshot and marks the reading *stale*:
  the header's stamp reads stale (with the beat's own reason as its tooltip), and the scope line under
  the header says the monitor stopped answering and the figures below are the last good sample.
  The header's **Stop / Resume** control (`aria-pressed`, the pressed plate) is the reader's hand on
  that timer: stopped, the tick and the visible-tab sample return without asking, an in-flight beat is
  aborted, and the last snapshot stays on screen with the stamp reading *paused* and the switch wearing
  the word *Resume* — stopping the meters never closes the page, which is what the reader who reaches
  for the button wants. Starting it again samples at once.
  "Sample now" is explicit and samples even while stopped. `pausedRef` (not a captured render value)
  is what the tick reads. The click **answers**: a forced beat sets `refreshing`, and the button is
  disabled with a spinning glyph and the word *Sampling…* until it settles (the beat the page asked
  for is the only thing that sets it, so a 15 s tick never spins by itself). A sample that lands
  inside the chart's current bucket changes no plotted point and no sample count, so without that
  state the reader's hand on the meters looks like a click into nothing — the report was "I click
  Sample and nothing happens".
- **The header's rows never step sideways.** The page opens short (the header over a *reading the
  meters* line) and is long the moment the first sample lands, so a bar that takes layout space used
  to arrive by itself, steal 8px from every row, and slide the header's controls left under the
  reader's eyes. `.res-view` therefore ships `overflow-y: scroll` — the bar holds its space from the
  first render, so a page that grows keeps the width it had, and the sheet's transparent track with
  no thumb while the content fits paints nothing. `scrollbar-gutter: stable` is **not** the answer
  here and the page no longer uses it: the desktop app's WebKit (measured on macOS 27 / WebKit 26)
  answers `CSS.supports("scrollbar-gutter", "stable")` with `true`, so an `@supports not` fallback —
  the Git panel's padding pattern — never fires there, and it reserves nothing for a bar the sheet
  styles with `::-webkit-scrollbar` (a legacy bar, which takes the content's space: the content box
  went 1182px → 1174px at a 1230px window when the content grew). Padding cannot fix it either: it is
  added to the box while the bar is taken from it, so the box moves by the bar's width whenever the
  bar appears. `.res-header-status` is the page's control block, never a box its own content sizes:
  it is a **left-anchored column** of two `.res-header-row`s — the range over the window, and the two
  controls under it — so every row's left edge belongs to the page's padding box. The old right-aligned
  row was the regression: a right-anchored group's left edge is `right − content width`, so every label
  that changes length ("Sample now" ↔ "Sampling…", "Stop" ↔ "Resume", the range's own word) slid the
  controls beside it. The header carries **no title of its own** (the top bar and the sidebar's row
  already name the page, and a third copy of the same words is one too many); the region keeps its
  `aria-label`, so the page is still named. The one box of the header that *is* right-anchored is the
  reading's **stamp** in the **upper-right corner** — `.res-header .res-chip`, scoped to the header so
  the cards' chips stay content-sized: `flex: 0 0 auto` at the tallest control's height, so a long label
  cannot squeeze its own time off the end, its words grow **leftward** from the page's right edge, and
  the left-anchored control rows beside it cannot move; under 900px `margin-left: auto` keeps it on the
  corner when the boxes stack. The stamp is the reading's **age** — the polling's word (`reading` /
  `live` / `stale` / `paused`) beside the moment of the last beat — and it is the one figure the
  reader's own clock cannot supply: a backgrounded tab stops polling, so this tab's numbers can be twenty
  minutes old while another tab of the same page is live, and a monitor that stopped answering keeps its
  last good snapshot on screen as figures that look alive. Two tokens on `.res-header` are its geometry:
  `--res-header-control-height` (the tallest control's box, which every row is matched to, so the
  28px buttons sit on the 32px select's centreline) and `--res-header-button-width`, which is the
  **Sample button's measured width**: `ResourceDashboard` observes that button and publishes its border
  box on the header, because a content-sized button's width (glyph + gap + label + padding) is not
  computable in CSS, and the sheet's `7rem` is only the paint before the measure lands. The range control
  is `calc(var(--res-header-button-width) * 2)` — **exactly twice the button**, and never the width of
  the line (the shared `.app-select-trigger` is `width: 100%` because everywhere else it is a form field
  filling its row; in a flex header row that made the select the whole leftover line and pushed the two
  control rows apart). The measure is published for the **resting label only**: while the button reads
  "Sampling…" it is narrower, and a control that changed width on every click is jitter, so that measure
  is dropped and the label returning republishes the number it had.
- The dashboard starts **no** timer of its own in the server: the web numbers come from
  `lib/server-memory.ts`'s existing sampler and the runtime's own ring. A dashboard never opened
  costs nothing.

## Reading the page

- `Overview` — four cards, four scopes, never summed.
- `Memory over time` — the web process's RSS / heap used / external, and the runtime's RSS against
  the machine's used bytes (where the platform reports them), as separate series. Under the charts a
  footnote states the range's own coverage — how far back the samples go and what step they are at —
  so a window the store cannot fill says so instead of drawing a full axis over an empty ring.
- `Runtime and sessions` — the runtime's counters, its idle valve, its retention reasons and rows.
  Memory above them is labelled process-level.
- `Connections and buffers` — live SSE, buffered bytes, streams past the high-water mark, streams
  over the backlog limit (the app is closing them), dropped frames, the runtime's replay window.
- `Editors and file resources` — the page's own model registry: documents, parked words against their
  budget, disposals owed, live diff widgets, watch streams.
- `Caches and memory management` — the stores, their bytes with their provenance, which of them the
  valve may release, and the valve's last run. **Bytes named here are never bytes the OS took back**:
  releasing a store makes bytes unreachable, and V8 returns pages only when its heap is tight.
