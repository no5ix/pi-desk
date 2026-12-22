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
 * The store's ring: 15 s samples kept for six hours. Bounded by **count and span** both, because
 * each bound alone fails: a count bound at a cadence that can speed up is unbounded in time, and a
 * span bound with no count is unbounded in size.
 *
 * 1,440 points of a dozen numbers is ~220 KB in the web process, fixed — it cannot grow with
 * uptime, and a point is appended only when a sample is taken. Six hours is the widest range the
 * page offers, so the ring reaches exactly as far as a chart can ask. It is not persisted: an app
 * restart empties it and the chart draws the gap, because a history that survives a restart is a
 * history that needs a store, a format, and a story about the bytes on the other side of it.
 */
export const RESOURCE_HISTORY_MAX_SAMPLES = 1_440;
export const RESOURCE_HISTORY_MAX_SPAN_MS = 6 * 60 * 60 * 1000;

/**
 * The most points **one response** carries, and so the most the page keeps: 360, which is one a
 * minute over the widest range. The ring is 15 s resolution; a window wider than that is served by
 * uniform bucketed downsampling (the newest sample of each bucket wins, and a bucket with no sample
 * is absent, which the chart draws as a gap). That is what keeps a 6-hour chart 360 points and a
 * few dozen KB of JSON instead of 1,440 points re-sent to every open tab every 15 s.
 */
export const RESOURCE_HISTORY_MAX_POINTS = 360;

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
  /** The extras are the same read as `terminals.count`; null when that read threw. */
  terminals: Metric & { listeners?: number | null; detached?: number | null; exited?: number | null };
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
  /** True when the pruner registry threw, so no row's `prunable` is known (the card says so). */
  prunersUnknown?: boolean;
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

/**
 * One point in the dashboard's history.
 *
 * A source that did not answer is `null`, never zero and never a negative sentinel: `null` is the
 * gap the chart breaks at, `0` is a measurement that says "nothing", and `-1` is a magic number
 * every reader has to memorise. A field is nullable where its source can be missing while the
 * sample itself is real (the web meter threw, the runtime was silent, the platform reports no
 * machine memory); a whole series object is null where that process was not read at all.
 */
export interface ResourceHistoryPoint {
  at: number;
  /** The web (Next.js) process; null for a sample where the memory meter did not answer. */
  web: {
    rss: number | null;
    heapUsed: number | null;
    heapTotal: number | null;
    external: number | null;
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
  /** Bytes queued in SSE streams at the sample; null when a stream registry did not answer. */
  sseQueuedBytes: number | null;
  /** Live SSE connections at the sample; null when one of their registries did not answer. */
  sseConnections: number | null;
  /**
   * The application total RSS at the sample (web + runtime + sandbox tree, per
   * the `processes` section's accounting); null when the sample carried no tree
   * — a chart gap, never a zero. Not charted by default; kept so the total has
   * a trend without a second series the page does not draw.
   */
  appRss: number | null;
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

/**
 * What `GET /api/resources` answers.
 *
 * `processes` is the architecture section: the OS processes this app runs
 * (web, gateway chain, Pi runtime, the trusted child launcher, per-session
 * executors, launcher children) as a flat, ppid-linked list, the logical
 * services that live *inside* those processes (never drawn as processes), and
 * the accounting totals with their method stated. A node's CPU/memory is
 * measured, delta-derived, `ps`-derived, or `unavailable` — never invented, and
 * the tree is `null` when the runtime is not answering at all.
 */
export interface ResourceSnapshotResponse {
  at: number;
  /** This web process's pid/uptime — the dashboard compares it across refreshes and calls a jump
   * a **restart**, which is what makes a chart draw a gap instead of a slope. */
  server: { pid: number; startedAt: number; nodeVersion: string; uptimeMs: number };
  system: SystemMemory;
  web: ProcessMemory;
  runtime: RuntimeSection;
  processes: ProcessTreeSection | null;
  connections: ConnectionsSection;
  caches: CachesSection;
  pressure: PressureState;
  /** Metrics the page reads itself because they live in the browser (editor models). */
  client: { editors: boolean };
}

// ---------------------------------------------------------------------------
// The process tree (`processes`) — the architecture section's data model
// ---------------------------------------------------------------------------

/**
 * What a node is, in one word the page translates. OS processes own the
 * `web | web-launcher | gateway | runtime | launcher | executor | task | ...`
 * roles; the page's diagram uses `services` for everything that is *not* a
 * process, so a logical service can never be rendered as a PID.
 */
export type ProcessRole =
  | "web"
  | "web-launcher"
  | "gateway"
  | "parent"
  | "runtime"
  | "launcher"
  | "executor"
  | "task"
  | "session-task"
  | "git-command"
  | "git-transport"
  | "git-worktree"
  | "unknown";

/**
 * The lifecycle the page renders. `idle` means the registry has a session's
 * record and no process (an executor launches lazily, on its first sandboxed
 * operation); `launching` and `starting` are the transitional states; `stopped`
 * is a generation that ended (retired by a policy change, released, dead) and
 * whose cleanup belongs to *its own* generation; `unavailable` is the honest
 * "the source that names this process did not answer".
 */
export type ProcessStatus =
  | "running"
  | "starting"
  | "launching"
  | "stopping"
  | "stopped"
  | "idle"
  | "unavailable";

/** Which OS boundary the process runs under. Seatbelt is macOS-only — the field never claims it elsewhere. */
export type SandboxScope = "host" | "seatbelt-worker" | "seatbelt-session" | "seatbelt-task" | "none" | "unknown";

/**
 * One process. `pid`/`ppid` are real pids when the source answered, `null`
 * when it did not — the page prints an em-dash and never invents a number.
 * `source` names where the counters came from, so a `ps` lifetime average is
 * never read as a live rate.
 */
export interface ProcessNode {
  key: string;
  role: ProcessRole;
  pid: number | null;
  ppid: number | null;
  status: ProcessStatus;
  sandbox: SandboxScope;
  /** The worker session an executor (or a session-scoped task child) belongs to. */
  sessionId: string | null;
  /** The rotation identity of an executor generation; not a bearer, never a path. */
  generation: string | null;
  /** Percent of one core. Delta-derived (self-measured) or `ps` lifetime average — see `source`. */
  cpu: Metric;
  rss: Metric;
  heapUsed: Metric | null;
  uptimeMs: Metric | null;
  /** Live work counts for an executor (commands/tools running, operations in flight). Null fields are not counted. */
  work: { bashRuns: number | null; toolRuns: number | null; pending: number | null };
  /** The executable `ps` names for the pid, when it answered (e.g. the node binary). */
  comm: string | null;
  startedAt: number | null;
  /** Source id the page translates: `self` | `runtime-report` | `executor` | `launcher+ps` | `ps` | `unavailable`. */
  source: string;
  note: string | null;
}

/**
 * A logical service that lives *inside* a process: the Git broker inside the
 * launcher, the scheduler inside the runtime, the SSE registries inside the web
 * process. It has a host, a count where one is real, and never a pid.
 */
export interface ProcessService {
  /** The `ProcessNode.key` of the process that hosts it. */
  host: string;
  key: string;
  /** Real live count where the app has one (MCP servers, loaded sessions); null when it does not. */
  count: Metric | null;
}

/**
 * The accounting, kept in comparable families:
 *
 * - `web*` is this process's self-measured pair; `runtime*` is the runtime's
 *   self-measured pair (its own socket, its own counters).
 * - `tree*` is the **launcher's sandbox tree** — the launcher, the executors
 *   and their tracked children — summed from one source family (`ps` counters
 *   for the pids the launcher names).
 * - `app*` is the application total: web + runtime + tree. RSS is a sum of
 *   per-process residents; shared pages are counted once per process (the
 *   note says so). CPU percents are each process's share of one core, summed.
 *
 * A family with a missing addend is `unavailable` (the sum of a partial tree is
 * unknown), never the partial sum — the same rule every other total on this
 * page follows.
 */
export interface ProcessTreeTotals {
  webCpu: Metric;
  webRss: Metric;
  runtimeCpu: Metric;
  runtimeRss: Metric;
  treeCpu: Metric;
  treeRss: Metric;
  appCpu: Metric;
  appRss: Metric;
}

export interface ProcessTreeSection {
  at: number;
  /** `process.platform` of the runtime, which is the process the launcher supervises. */
  platform: string;
  /** True when the per-session sandbox executor architecture is live (macOS strict mode). */
  strict: boolean;
  /** Nodes in discovery order; the page links the tree by `ppid`. */
  nodes: ProcessNode[];
  services: ProcessService[];
  totals: ProcessTreeTotals;
  launcherAvailable: boolean;
  launcherUnavailableReason: string | null;
  /** Why `ps`-derived ancestry rows are missing (e.g. Windows has no `ps`). */
  processInfoUnavailable: string | null;
  executorCount: number;
  childCount: number;
  /** True when the launcher's rows were cut at a bound, so the totals are a floor. */
  truncated: boolean;
}

/** What `GET /api/resources/history` answers. */
export interface ResourceHistoryResponse {
  at: number;
  /** The cadence the store samples at. Wider than `resolutionMs` only when nothing was sampled. */
  intervalMs: number;
  /** The bound on this response's point count (`RESOURCE_HISTORY_MAX_POINTS`). */
  maxSamples: number;
  /** The store's span bound — how far the ring reaches at all. */
  maxSpanMs: number;
  pid: number;
  startedAt: number;
  points: ResourceHistoryPoint[];
  /** The range the request asked for, echoed for the chart's own label. */
  range?: ResourceRangeId;
  /** The window the request asked for, in ms. */
  windowMs: number;
  /** The per-point step of the returned points: the cadence, widened by downsampling. */
  resolutionMs: number;
  /** The oldest sample this response carries (null when it carries none) — where the history begins. */
  oldestAt: number | null;
  /** Samples the store dropped for its bounds, so the page can say "history began at". */
  truncatedBefore: number | null;
}
