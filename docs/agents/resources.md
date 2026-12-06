# Resource Management Dashboard

The page the sidebar's **Resource** row opens — one place to see what this application is holding,
in the process that holds it. It is monitoring and visibility only: it releases nothing, restarts
nothing, and interrupts no agent work.

**Files:** `lib/resource-monitor/{protocol,thresholds,sample,store,system-memory,client-metrics}.ts`,
`app/api/resources/route.ts`, `app/api/resources/history/route.ts`,
`components/resources/{ResourceDashboard,ResourceCards,ResourceChart,ResourceSidebarRow,ResourceGlyph}.tsx`,
`components/resources/resource-format.ts`, `hooks/useResourceMonitor.ts`,
`lib/server-memory.ts` (the sampler's ring), `lib/runtime-client.ts` (`requestRuntimeMemoryReport`),
`lib/editor/diff-editor-registry.ts`, the `Resource Management Dashboard` block in
`app/native-theme.css`, `lib/i18n/locale-plugins.ts`.
**Checks:** `lib/resource-monitor/resource-monitor.test.mjs`,
`components/resources/ResourceDashboard.test.mjs`, `e2e/resources-dashboard.mjs` (the page in
Chromium over the app's real stylesheets, on a fixed snapshot: the unavailable marks, the two RSS
figures kept apart, a chart that breaks on a hole, the band, the phone width, both themes, and the
polling stopping on Close).

## It is the Artifacts page's shape, not a new navigation

`WorkspaceView` (`components/AppShell.tsx`) gained one member: `resources`. The sidebar row is
`ResourceSidebarRow` rendered **directly after** `ArtifactsSidebarRow`, in the same group and with the
same classes (`sidebar-header-row sidebar-scheduled-row` + `is-active`) — no CSS was written for it,
so its size, hover and active ink are the sidebar's. The page is a lazy chunk (like `TasksView` and
`ScheduledView`) rendered over the chat column as an in-canvas `--z-sticky` overlay, `?view=resources`
in the URL, `openWorkspaceView("resources")` to open, and picking a session (`handleSelectSession`)
leaves it. Its Close clears the `?view=` the opener wrote, so a reload does not reopen a page the
reader left.

## Three processes, and the numbers are never summed

| Scope | Where it is read | Cadence | Measured or estimated |
| --- | --- | --- | --- |
| Machine | `os.totalmem()`; on Linux `/proc/meminfo` `MemTotal`/`MemAvailable` | the sample's 15 s | measured; **used/free/percent are unavailable on macOS and Windows** |
| Next.js (web) process | `lib/server-memory.ts` → `process.memoryUsage()`, `v8.getHeapStatistics()` | its own sampler, 30 s; the store samples at 15 s | measured |
| Pi runtime process | the runtime's own `runtime.memory` method, over its socket (`requestRuntimeMemoryReport`) | the runtime's own sample ring, 60 s | measured, except `sessions.loadedBytes` (a file-size proxy — estimate) |
| Connections / caches / watchers | `lib/agent-event-stream.ts`, `lib/page-stream-registry.ts`, `lib/sse-backpressure.ts`, `lib/file-watch-registry.ts`, `lib/terminal-manager.ts`, `lib/cache-registry.ts` buckets | per sample | measured counters; bucket bytes are what each store can name (estimate/partial) |
| Editor models, diff widgets | `lib/editor/model-registry.ts`, `lib/editor/diff-editor-registry.ts` — **read in the page**, because Monaco's registry is a browser registry | per beat | measured |

- `heapUsed` ⊂ `heapTotal` ⊂ RSS. Node reports `arrayBuffers` **inside** `external`. The page prints
  each with that note; no code path adds them into a total.
- The web process's `process.memoryUsage()` contains **none** of the runtime's bytes: the runtime is a
  separate OS process and the one holding every loaded transcript. `lib/runtime-client.ts` asks the
  runtime's existing `runtime.memory` method — the mechanism `npm run runtime:memory` already uses —
  and gets `null` when the runtime is not answering, which renders as unavailable, never as zero.
- Memory is measured at process level. The per-session rows are the runtime's retention records:
  a loaded transcript's **file size** (the idle cap's own proxy), explicitly labelled an estimate.
  No per-session heap attribution exists.

## A metric is measured, estimated, partial, or absent

`Metric` (`lib/resource-monitor/protocol.ts`) carries `state` with every value, and
`components/resources/ResourceCards.tsx` renders `measured` as a number, `estimate` as `≈ n`,
`partial` as `≥ n`, and `unavailable` as an em-dash with its reason in the tooltip. `value: null` is
the only shape an uncollected metric has, and `formatMetric` turns it into `—`. **A zero is printed
only for a metric that is genuinely zero.** Two shapes the browser check caught and the unit tests
now pin:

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
- **System used/free on macOS** — no Node binding, and spawning `vm_stat` from a dashboard poll is
  the expensive instrumentation this page must not add.

## Pressure is classified in one file

`lib/resource-monitor/thresholds.ts` owns every band, and the cards only render the level it
returns — a threshold in a component is a threshold the monitoring layer does not know about. Its
bands are the app's existing triggers, by name: `PI_WEB_MEMORY_BUDGET_MB` against managed memory
(over it is **critical**, because the valve is already releasing; 80 % of it is elevated),
`SSE_HIGH_WATER_MARK_BYTES` and `resolveSseBacklogLimitBytes()` (past the backlog limit the app is
**closing** streams), the runtime's `PI_RUNTIME_HEAP_PRESSURE` water mark and `pressureActive`, and
the runtime's replay/idempotency bounds at 90 %. Only two bands are this app's own declaration: the
machine's 80 %/92 % (no OS pressure object is readable from Node) and `WEB_APPROACH_RATIO`.
The banner prints the reason and the metric, so the page says **which** resource tripped.

The page has no controls that act on the process: no release, no restart, no session eviction.

## History, and what it costs

- **One sample per cadence, whatever the number of tabs.** `lib/resource-monitor/store.ts` serves a
  snapshot fresher than 15 s from its cache and joins an in-flight sample, so five tabs on the page
  cost one read of the meters, and the runtime's report crosses the process boundary at most once per
  interval. `?fresh=1` forces a sample.
- **The history is bounded by count and span both** (`RESOURCE_HISTORY_MAX_SAMPLES` = 240,
  `RESOURCE_HISTORY_MAX_SPAN_MS` = 1 h; the client keeps the same window). ~40 bytes a point, so a
  page left open for a week costs the same as a page opened for a minute. It is in-memory by
  design: a restart empties it, `server.startedAt`/`pid` are in every response, and the chart **draws
  the gap** (`historyPid !== server.pid`) instead of joining two processes with a slope.
- **The charts are markup.** The app ships no chart library, so `ResourceChart` is an SVG polyline
  with its labels in HTML over the plot: no instance to dispose, no `ResizeObserver`, no canvas
  buffer. A series with a hole ends the path there.
- **The page owns its polling.** `hooks/useResourceMonitor.ts` runs one interval, skips a beat while
  one is in flight, asks for nothing while the tab is hidden, samples on the tab becoming visible,
  and on unmount clears the interval, drops the `visibilitychange` listener and aborts the request.
  A failed beat keeps the last snapshot and moves the label to *stale*.
- The dashboard starts **no** timer of its own in the server: the web numbers come from
  `lib/server-memory.ts`'s existing sampler and the runtime's own ring. A dashboard never opened
  costs nothing.

## Reading the page

- `Overview` — four cards, four scopes, never summed.
- `Memory over time` — the web process's RSS / heap used / external, and the runtime's RSS against
  the machine's used bytes (where the platform reports them), as separate series.
- `Runtime and sessions` — the runtime's counters, its idle valve, its retention reasons and rows.
  Memory above them is labelled process-level.
- `Connections and buffers` — live SSE, buffered bytes, streams past the high-water mark, streams
  over the backlog limit (the app is closing them), dropped frames, the runtime's replay window.
- `Editors and file resources` — the page's own model registry: documents, parked words against their
  budget, disposals owed, live diff widgets, watch streams.
- `Caches and memory management` — the stores, their bytes with their provenance, which of them the
  valve may release, and the valve's last run. **Bytes named here are never bytes the OS took back**:
  releasing a store makes bytes unreachable, and V8 returns pages only when its heap is tight.
