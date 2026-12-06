/**
 * The Resource Management Dashboard's wire contract.
 *
 * This module is the vocabulary only — types, names and the bounds that the store and the client
 * both have to agree on. It imports nothing at runtime, so it is loadable by the server bundle and
 * by the browser page alike (the same rule `lib/runtime-protocol.ts` follows).
 *
 * The rule that shapes every type here: **a number is a measurement, an estimate, or it is absent.**
 * The debug panel's history is the reason — a `0` where a metric was never collected reads as
 * "this app is using nothing", which is the one answer worse than none. So every figure is a
 * {@link Metric} carrying its own provenance, and a metric the app cannot name is `null` with
 * `state: "unavailable"`.
 */

/** How often the page asks for a snapshot, and how far apart the store's samples are. */
export const RESOURCE_SAMPLE_INTERVAL_MS = 15_000;
export const RESOURCE_REFRESH_INTERVAL_MS = 15_000;

/**
 * The history's two bounds. A ring bounded by **count and span** both, because each bound alone
 * fails: a count bound at a cadence that can speed up is unbounded in time, and a span bound with
 * no count is unbounded in size. 240 samples at 15 s is an hour of curve at ~40 bytes a point.
 * The client keeps its own copy of the same window so an app restart never leaves a chart drawing
 * a slope across the gap.
 */
export const RESOURCE_HISTORY_MAX_SAMPLES = 240;
export const RESOURCE_HISTORY_MAX_SPAN_MS = 60 * 60 * 1000;

/** A chart's selectable ranges, in ms. The default is the first entry. */
export const RESOURCE_RANGES = [
  { id: "15m", label: "15 min", ms: 15 * 60 * 1000 },
  { id: "1h", label: "1 hour", ms: 60 * 60 * 1000 },
  { id: "6h", label: "6 hours", ms: 6 * 60 * 60 * 1000 },
] as const;
export type ResourceRangeId = (typeof RESOURCE_RANGES)[number]["id"];
export const RESOURCE_DEFAULT_RANGE: ResourceRangeId = "1h";

/**
 * Where a number came from.
 *
 * - `measured` — a counter the process keeps (`process.memoryUsage()`, a registry's size, a
 *   stream's queued bytes).
 * - `estimate` — a proxy the app multiplies to get bytes (a path at 64 B, a string's UTF-8 length).
 *   It is bytes the app can *name*, never bytes the OS has taken back.
 * - `partial` — a walk that stopped at a bound, so the figure is a floor.
 * - `unavailable` — the app does not collect this. `value` is null. It is never a zero.
 */
export type MetricState = "measured" | "estimate" | "partial" | "unavailable";

export type MetricUnit = "bytes" | "count" | "percent" | "ms";

/** One number, with the provenance that makes it readable. */
export interface Metric {
  value: number | null;
  state: MetricState;
  unit: MetricUnit;
  /** The source, in the words the card prints under the number. */
  source: string;
  /** Read this for a `partial`/`estimate` figure: the bound, or the multiplier. */
  note?: string;
  /** When this figure was read (ms epoch), when it differs from the snapshot's `at`. */
  at?: number;
}

/** A process's V8/libuv counters. Kept apart on purpose — see {@link ProcessMemory}. */
export interface ProcessMemory {
  /** Resident set size: the whole process, native mappings included. Not a sum of the rest. */
  rss: Metric;
  /** JavaScript bytes in use. */
  heapUsed: Metric;
  /** V8's reservation, not use. */
  heapTotal: Metric;
  /** Native objects bound to JS. `arrayBuffers` is a subset of this. */
  external: Metric;
  /** The part of `external` Node reports separately. Never add it to `external`. */
  arrayBuffers: Metric;
  /** `heapUsed / heapTotal`, 0-100: the axis a heap-pressure valve can act on. */
  heapUtilization: Metric;
  /** V8's old-space ceiling in force (`bin/server-flags.js`). */
  heapLimit: Metric;
  /** The app's managed-memory budget in MB (`PI_WEB_MEMORY_BUDGET_MB`); 0 means the valve is off. */
  budgetMb: Metric;
  overBudget: boolean;
  /** Peak RSS since the process started. */
  peakRss: Metric;
  /** Samples the in-process sampler has taken. 0 means a page opened before its first tick. */
  samples: Metric;
  gcAvailable: boolean;
  /** Uptime of this process, from its own clock. */
  uptimeMs: Metric;
}

/**
 * The machine, as far as Node can see it.
 *
 * Node exposes no used/total system memory and no OS pressure object. What this app can read is
 * `os.totalmem()` (always) and, on Linux, `/proc/meminfo`'s `MemTotal`/`MemAvailable`. On macOS and
 * Windows `used`, `free` and the percentage are therefore `unavailable`, and the card says so —
 * they are never derived from this process's RSS, which is a process, not a machine.
 */
export interface SystemMemory {
  total: Metric;
  used: Metric;
  free: Metric;
  percentUsed: Metric;
  /** How this section was read, printed as the card's footnote. */
  source: string;
}

/** Connections and their queues — the app's other long-lived bytes. */
export interface ConnectionsSection {
  /** Live SSE connections of every kind (agent events, app-events, file/Git watch, terminal). */
  sseConnections: Metric;
  agentEventStreams: Metric;
  pageStreams: Metric & { kinds?: Record<string, number> };
  /** Bytes sitting in SSE queues awaiting a slow client. Measured: each writer meters its queue. */
  sseQueuedBytes: Metric;
  /** The queue high-water mark a stream is warned at, from `lib/sse-backpressure.ts`. */
  sseHighWaterMarkBytes: Metric;
  /** The backlog at which a stream is closed; the app's own limit, from the same module. */
  sseBacklogLimitBytes: Metric;
  /** Streams over the high-water mark (approaching the close). */
  streamsNearThreshold: Metric;
  /** Streams over the backlog limit — the ones the app closes to protect the process. */
  streamsOverBacklogLimit: Metric;
  /** Streams that dropped a droppable frame at least once. */
  streamsDroppingFrames: Metric;
  /** Frames no client read in time, across every agent event stream. */
  droppedEvents: Metric;
  fileWatchers: Metric;
  terminals: Metric & { listeners?: number; detached?: number; exited?: number };
}

/** The editor's models and the file watchers, as the page that owns them reports them. */
export interface EditorsSection {
  /** Filled on the client from `lib/editor/model-registry.ts` (the registry is a browser registry). */
  documents: Metric;
  active: Metric;
  inactive: Metric;
  parked: Metric;
  closed: Metric;
  monacoModels: Metric;
  parkedBytes: Metric;
  maxParkedBytes: Metric;
  releasedParked: Metric;
  /** Live Monaco `IStandaloneDiffEditor` widgets; each owns a base and a modified model. */
  diffEditors: Metric;
  /** Bytes of model text the dashboard's own page is holding — the tab record's, not the OS's. */
  parkedProtectedBytes: Metric;
}

/** The caches the app registers, with the pressure valve's last run. */
export interface CachesSection {
  caches: ResourceCacheRow[];
  /** Sum of the rows' bytes. An estimate in general (a registry names bytes it can count). */
  totalBytes: Metric;
  /** Registered pruners — the stores the valve is allowed to release. */
  pruners: Metric;
  pressure: {
    /** When the valve last ran, null when it never has. */
    at: number | null;
    reason: string | null;
    actions: { name: string; bytesFreed: number }[];
    freedBytes: number;
    collected: boolean;
  } | null;
}

export interface ResourceCacheRow {
  name: string;
  count: number | null;
  bytes: Metric;
  note?: string;
  /** True when this store registered a pruner, so the valve can release it. */
  prunable: boolean;
  /** The store reports bytes it walked to a bound, so the figure is a floor. */
  partial?: boolean;
}

/** The runtime process: its own pid, its own counters, its own history. */
export interface RuntimeSection {
  /** The runtime's connection state from this process's view (`lib/runtime-client.ts`). */
  state: string;
  /** null when the runtime is not answering — every metric below is then unavailable. */
  pid: number | null;
  uptimeMs: Metric | null;
  process: {
    rss: Metric | null;
    heapUsed: Metric | null;
    heapTotal: Metric | null;
    external: Metric | null;
    arrayBuffers: Metric | null;
    heapUtilization: Metric | null;
  } | null;
  sessions: {
    total: Metric | null;
    loaded: Metric | null;
    running: Metric | null;
    idle: Metric | null;
    evictable: Metric | null;
    /** Sessions loaded to be read, never prompted through. */
    viewerOnly: Metric | null;
    /** Bytes of session files the loaded transcripts hold (the idle cap's own proxy). */
    loadedBytes: Metric | null;
    /** Why the valve keeps each loaded session, counted by reason. Empty when unmeasured. */
    retainedBy: Record<string, number>;
  } | null;
  resources: {
    streams: Metric | null;
    pendingRpc: Metric | null;
    toolCalls: Metric | null;
    mcpProcesses: Metric | null;
    eventListeners: Metric | null;
    watchedSessions: Metric | null;
    backgroundTaskFeeds: Metric | null;
    subagentRuns: Metric | null;
  } | null;
  /** The runtime's replay window: events and bytes it retains for a reconnect. */
  replay: {
    events: Metric | null;
    bytes: Metric | null;
    dropped: Metric | null;
    maxBytes: Metric | null;
  } | null;
  idempotency: {
    entries: Metric | null;
    bytes: Metric | null;
    maxBytes: Metric | null;
  } | null;
  /** The runtime's own idle valve and heap-pressure policy. */
  valve: {
    idleTimeoutMs: number;
    capBytes: number;
    lastSweepAt: number | null;
    lastSweepReleased: number;
    totalReleased: number;
    pressureEnabled: boolean;
    pressureHighWaterBytes: number;
    pressureActive: boolean;
    pressureReleased: number;
  } | null;
  /** The runtime's sample ring, as the report answered it (bounded by the request). */
  sampleIntervalMs: number;
  sampleCount: number;
  samples: RuntimeSamplePoint[];
  /** The rows the report carried, largest transcript first (bounded by the request's `limit`). */
  retentionRows: RuntimeRetentionRow[];
  /** Sessions the rows cover, which can exceed `retentionRows.length` when the report was cut. */
  retentionCovered: number;
  /** When this section was read; `null` when the runtime is not answering. */
  at: number | null;
  /** Why the runtime's numbers are missing, in the words the card prints. */
  unavailableReason?: string;
}

export interface RuntimeSamplePoint {
  at: number;
  rss: number;
  heapUsed: number;
  heapTotal: number;
  external: number;
  arrayBuffers: number;
  sessions: number;
  loaded: number;
  running: number;
  listeners: number;
  streams: number;
  replayBytes: number;
}

export interface RuntimeRetentionRow {
  sessionLabel: string;
  state: string;
  viewer: boolean;
  bytes: number;
  listeners: number;
  retentionReason: string;
  idleForMs: number;
  eligibleForIdleEviction: boolean;
}

/** One point in the dashboard's history. A source that did not answer is null, never zero. */
export interface ResourceHistoryPoint {
  at: number;
  /** The web (Next.js) process; null for a sample where the memory meter did not answer. */
  web: {
    rss: number;
    heapUsed: number;
    heapTotal: number;
    external: number;
  } | null;
  /** The Pi runtime process, null for the samples where it was not answering. */
  runtime: {
    rss: number | null;
    heapUsed: number | null;
  } | null;
  /** Machine memory, null where the platform reports none. */
  system: {
    used: number | null;
    free: number | null;
    total: number;
    percentUsed: number | null;
  } | null;
  /** Bytes queued in SSE streams at the sample. */
  sseQueuedBytes: number;
  /** Live SSE connections at the sample. */
  sseConnections: number;
}

/** The pressure a snapshot carries, classified in one place (see thresholds.ts). */
export type PressureLevel = "normal" | "elevated" | "critical";

export interface PressureReason {
  /** What is high, in the words the banner prints. */
  label: string;
  level: PressureLevel;
  /** The metric that tripped, for the row that highlights. */
  metric: string;
  detail: string;
}

export interface PressureState {
  level: PressureLevel;
  reasons: PressureReason[];
  /** The thresholds in force, so the page never states a band the monitor does not use. */
  thresholds: {
    webBudgetMb: number;
    webHeapUtilizationWarn: number;
    webHeapUtilizationCritical: number;
    systemPercentWarn: number;
    systemPercentCritical: number;
    sseHighWaterMarkBytes: number;
    sseBacklogLimitBytes: number;
    runtimePressureEnabled: boolean;
    runtimePressureHighWaterBytes: number;
    runtimePressureActive: boolean;
  };
}

/** What `GET /api/resources` answers. */
export interface ResourceSnapshotResponse {
  at: number;
  /** This web process's pid/uptime — the dashboard compares it across refreshes and calls a jump
   * a **restart**, which is what makes a chart draw a gap instead of a slope. */
  server: { pid: number; startedAt: number; nodeVersion: string; uptimeMs: number };
  system: SystemMemory;
  web: ProcessMemory;
  runtime: RuntimeSection;
  connections: ConnectionsSection;
  caches: CachesSection;
  pressure: PressureState;
  /** Metrics the page reads itself because they live in the browser (editor models). */
  client: { editors: boolean };
}

/** What `GET /api/resources/history` answers. */
export interface ResourceHistoryResponse {
  at: number;
  intervalMs: number;
  maxSamples: number;
  maxSpanMs: number;
  pid: number;
  startedAt: number;
  points: ResourceHistoryPoint[];
  /** The range the request asked for, echoed for the chart's own label. */
  range?: ResourceRangeId;
  /** Samples the store dropped for its span bound, so the page can say "history began at". */
  truncatedBefore: number | null;
}
