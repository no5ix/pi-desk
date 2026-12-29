// The contract between the web process and the Pi SDK runtime process.
//
// Pi Desk runs as two operating-system processes. Next.js renders, serves, authorises and
// proxies; the runtime owns every `AgentSession`, every running tool call, every MCP child
// and the session event stream. This file is the whole vocabulary between them: the protocol
// version, the method names, the frames, the error codes and the tuning numbers.
//
// It deliberately imports nothing - no SDK, no Next, no Node builtins - because it is loaded
// by the web bundle, by the runtime process and by the supervisor's plain-Node scripts. A
// dependency here is a dependency of all three.
//
// `RUNTIME_PROTOCOL_VERSION` is the compatibility boundary. A web process that connects to a
// runtime built on another version refuses to run it (the UI says "protocol incompatible")
// rather than discovering a renamed method in a broken conversation.

import type { IdleRetentionReason } from "./idle-session-cap.ts";

/** The request/response protocol this web process and this runtime speak. */
export const RUNTIME_PROTOCOL_VERSION = 2;

;

/** Bumped with the app: a runtime built from a different build is reported, never assumed. */
export const RUNTIME_API_SURFACE = "pi-desk-runtime/2";

// ---------------------------------------------------------------------------
// Tuning
// ---------------------------------------------------------------------------

/** The runtime answers `/health` this often with a comment, so proxies cannot idle the socket. */
export const RUNTIME_STREAM_HEARTBEAT_MS = 15_000;

/** One `/rpc` request. Long operations (a prompt's admission, MCP connect) are their own calls. */
export const RUNTIME_REQUEST_TIMEOUT_MS = 120_000;

/** `/rpc` bodies carry prompt images: 64 MB bounds a request, not a session. */
export const RUNTIME_MAX_REQUEST_BYTES = 64 * 1024 * 1024;

/** A response bigger than this is a bug (a whole transcript in an event), not a feature. */
export const RUNTIME_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

/**
 * The bytes one live event stream may hold for a consumer that is not draining.
 *
 * The runtime's replay window is up to `RUNTIME_REPLAY_MAX_BYTES`; a stream that begins by
 * replaying the whole window to a phone tab that has stopped reading its socket must not park
 * that window in Node's write queue. Past this bound the stream is closed, and the client's
 * `?since=` reconnect replays it - closing is the repair, never a dropped timeline.
 */
export const RUNTIME_STREAM_MAX_PENDING_BYTES = 16 * 1024 * 1024;

/** The web process retries a connect this often, capped, so a stopped runtime costs nothing. */
export const RUNTIME_RECONNECT_MIN_DELAY_MS = 250;
export const RUNTIME_RECONNECT_MAX_DELAY_MS = 5_000;

/** A socket that has not answered a request in this window is treated as dead. */
export const RUNTIME_SOCKET_IDLE_MS = 90_000;

/**
 * The replay buffer. Events are kept in memory by the runtime so a web restart, a browser
 * reload, or a phone backgrounding its tab can be caught up on. It is bounded by both numbers,
 * whichever comes first; past the window a `replay_gap` says so and the client re-snapshots.
 */
export const RUNTIME_REPLAY_MAX_EVENTS = 4_000;
export const RUNTIME_REPLAY_MAX_BYTES = 24 * 1024 * 1024;

/**
 * The ceiling for **one** event kept for replay.
 *
 * The count and the byte budget bound the window together, and neither bounds a single frame: the
 * trim loop used to stop at the last frame, so one 40 MB tool result was "the window", and the
 * byte measure used to cap its estimate at 16 MiB, so the budget under-counted it by 24 MB. A
 * 40 MB event is not worth 4 000 events of history to a reconnecting page, and it is the retention
 * that matters in the process that lives for days. Past this ceiling an event is delivered to every
 * connected subscriber and then dropped from retention, and the next client that asks across it is
 * told there is a gap - the same repair an eviction is.
 *
 * The ceiling is 2 MiB because the byte measure is deliberately conservative: above its sampling
 * window a string is charged the two-byte representation the heap uses, so a frame of 900 KB of
 * ASCII text is measured at 1.8 MB. A ceiling of 1 MiB would put that frame outside retention, and
 * the number in the report would look unrelated to the payload a person can see. 2 MiB keeps a
 * megabyte of ordinary tool output in replay and drops the 40 MB one.
 *
 * `PI_RUNTIME_REPLAY_MAX_FRAME_MB` (MB) overrides; `0` removes the ceiling (the window then has its
 * two nominal bounds and nothing per frame).
 */
export const RUNTIME_REPLAY_MAX_FRAME_BYTES = 2 * 1024 * 1024;

/** Idempotency: a retried mutating request inside this window gets the first answer back. */
export const RUNTIME_IDEMPOTENCY_RETENTION_MS = 10 * 60_000;
export const RUNTIME_IDEMPOTENCY_MAX_KEYS = 500;

/**
 * The idempotency cache's byte bounds.
 *
 * The key count bounds the entries; these bound what the entries **hold**, which is the axis that
 * made the count a figment: a `session.view` answer for a 47 MB transcript is one key, and the
 * cache's job - answering a retry - never needs a 47 MB answer. An answer over
 * `RUNTIME_IDEMPOTENCY_MAX_VALUE_BYTES` is returned to its caller and not cached; the total is
 * bounded by `RUNTIME_IDEMPOTENCY_MAX_BYTES`, oldest entries first.
 */
export const RUNTIME_IDEMPOTENCY_MAX_BYTES = 16 * 1024 * 1024;
export const RUNTIME_IDEMPOTENCY_MAX_VALUE_BYTES = 512 * 1024;

/**
 * The memory sample ring: one bounded history of "what this process was holding when".
 *
 * One snapshot cannot answer "why is this process 4 GB after 32 hours"; a 2,880-sample ring at a
 * minute is 48 hours of trend, still only a bounded array of counters, and costs a
 * `memoryUsage()` call plus the counters the process already keeps. `PI_RUNTIME_MEMORY_SAMPLE_MS` overrides the beat and
 * `PI_RUNTIME_MEMORY_SAMPLES` the depth; `0` for the interval turns sampling off.
 */
export const RUNTIME_MEMORY_SAMPLE_INTERVAL_MS = 60_000;
export const RUNTIME_MEMORY_MAX_SAMPLES = 2_880;

/**
 * Why the runtime's idle-session valve refuses to release a session. Codes, so a report can count
 * them, defined by the valve itself (`lib/idle-session-cap.ts`) and re-exported as wire vocabulary.
 *
 * A type import is erased: this module imports nothing at runtime, which is the rule that keeps it
 * loadable by the web bundle, the runtime process and the supervisor's plain-Node scripts alike.
 */
export type { IdleRetentionReason };

/** A runtime that has not written its heartbeat file in this window is not alive. */
export const RUNTIME_ENDPOINT_STALE_MS = 60_000;

// ---------------------------------------------------------------------------
// Methods
// ---------------------------------------------------------------------------

/**
 * Every operation the runtime answers. The names map the app's existing behaviour - these are
 * the calls the `/api/agent/*` routes already made in-process, not a new product API.
 */
export const RUNTIME_METHODS = [
  "health",
  "info",
  "status",
  "sessions.list",
  "sessions.running",
  "sessions.hasBusyForCwd",
  "sessions.destroyForCwd",
  "sessions.enforceIdleCap",
  "tasks.snapshots",
  "session.reserve",
  "session.start",
  "session.exists",
  "session.persistFile",
  "session.chatAccess",
  "session.state",
  "session.command",
  "session.setTools",
  "session.setChatUnlock",
  "session.supervisorChanged",
  "session.rename",
  "session.setName",
  "session.appendCustomEntry",
  "session.lease",
  "session.release",
  "session.shutdown",
  "session.queuedMessages",
  "session.subscribe",
  "session.liveRead",
  "session.entries",
  "session.entry",
  "session.manager",
  "session.view",
  "session.autoName",
  "session.hasEntry",
  "session.evict",
  "events.replay",
  "subagent.get",
  "subagent.steer",
  "subagent.abort",
  "subagent.unsettled",
  "subagent.hasUnsettled",
  "backgroundTasks.snapshot",
  "backgroundTasks.detail",
  "backgroundTasks.logs",
  "backgroundTasks.stop",
  "backgroundTasks.stopAll",
  "backgroundTasks.rerun",
  "backgroundTasks.markSeen",
  "backgroundTasks.running",
  // The scheduled-task scheduler lives in this process (the store is shared on disk, the
  // AgentSession a run needs is here, and the runtime outlives every web restart). The web
  // process asks for status and actions; it never runs the schedule while this process can.
  "scheduledTasks.status",
  "scheduledTasks.runNow",
  "scheduledTasks.takeover",
  "scheduledTasks.tick",
  "debug.sessions",
  "debug.starting",
  "debug.lifecycle",
  "runtime.memory",
  "runtime.processes",
  "runtime.shutdown",
] as const;

export type RuntimeMethod = (typeof RUNTIME_METHODS)[number];

/**
 * Methods that change state, so they need an idempotency key. `session.command` is the big one:
 * a prompt whose response is lost in a disconnect must not be sent twice.
 */
export const RUNTIME_MUTATING_METHODS: readonly RuntimeMethod[] = [
  "session.reserve",
  "session.start",
  "session.command",
  "session.setTools",
  "session.setChatUnlock",
  "session.supervisorChanged",
  "session.rename",
  "session.setName",
  "session.appendCustomEntry",
  "session.shutdown",
  "session.evict",
  "subagent.steer",
  "subagent.abort",
  "backgroundTasks.stop",
  "backgroundTasks.stopAll",
  "backgroundTasks.rerun",
  "scheduledTasks.runNow",
  "scheduledTasks.takeover",
  "sessions.destroyForCwd",
  "runtime.shutdown",
];

export function isRuntimeMethod(value: unknown): value is RuntimeMethod {
  return typeof value === "string" && (RUNTIME_METHODS as readonly string[]).includes(value);
}

export function isMutatingMethod(method: RuntimeMethod): boolean {
  return RUNTIME_MUTATING_METHODS.includes(method);
}

// ---------------------------------------------------------------------------
// Frames
// ---------------------------------------------------------------------------

/** One request. `key` is the idempotency key; only mutating methods use it. */
export interface RuntimeRequest {
  method: RuntimeMethod;
  params?: unknown;
  /** Client-generated, stable across retries of the same logical operation. */
  key?: string;
  /** The client's protocol version: the runtime refuses a client it cannot serve. */
  protocol: number;
}

export type RuntimeErrorCode =
  /** The runtime refused the frame itself. */
  | "bad_request"
  | "unknown_method"
  | "protocol_mismatch"
  | "unauthorized"
  | "payload_too_large"
  /** The session the call names is not one the runtime holds. */
  | "session_not_found"
  /** The web process is not connected, is reconnecting, or the runtime went away mid-call. */
  | "runtime_unavailable"
  | "runtime_disconnecting"
  | "runtime_shutting_down"
  /** The call was cancelled by the caller (a browser navigated away). */
  | "cancelled"
  | "timeout"
  | "internal";

export interface RuntimeErrorInfo {
  code: RuntimeErrorCode;
  message: string;
  /** Carried through so a route can answer the way it always did (a missing cwd, a rejected prompt). */
  data?: Record<string, unknown>;
}

export interface RuntimeResponse<T = unknown> {
  ok: boolean;
  value?: T;
  error?: RuntimeErrorInfo;
  protocol: number;
  runtimeId: string;
  /** The server's sequence position when it answered: a client that replays starts here. */
  seq: number;
}

/** The leaf entry the runtime's session ended on, so the web stream can name a finished message. */
export interface RuntimeLeafEntry {
  id: string;
  type: string;
  role?: string;
}

/**
 * One runtime event. `seq` is monotonic across the runtime's whole life (every session, every
 * kind of event), which is what makes replay after a disconnect a single ordered stream.
 */
export interface RuntimeEventFrame {
  seq: number;
  runtimeId: string;
  sessionId: string;
  type: RuntimeEventType;
  at: number;
  payload: unknown;
}

/**
 * The kinds of news the runtime publishes. One list, because the web mirror is an exhaustive
 * switch over it: a kind the runtime sends that the client does not know is a page that never
 * hears about something, and a kind the client handles that the runtime never sends is dead code
 * that reads as a working feature.
 */
export const RUNTIME_EVENT_TYPES = [
  /** An SDK session event, forwarded whole (its own `type` is inside `payload`). */
  "session_event",
  /** The set of running session ids changed. */
  "running_changed",
  /** The session list changed (create, rename, delete, a run's first message). */
  "sessions_changed",
  /** A session was created, destroyed, or its identity changed. */
  "session_lifecycle",
  /** Background-task counts changed. */
  "background_tasks_changed",
  /**
   * The extension's registry changed (one coalesced frame per 100 ms: counts and a revision, an
   * invalidation and not data), or a bridge joined and left. The task card re-reads its snapshot on
   * this; the payload is the extension's own change frame.
   */
  "background_tasks_registry",
  /**
   * A scheduled-task event (`ScheduledTaskEvent` in `lib/scheduled-tasks/types.ts`) from the
   * scheduler this process owns: a run started, a run ended, a slot was skipped, the lease moved.
   * The web bridge forwards it into the page's Scheduled stream, so the badge, the run history and
   * the Send Later waiting card read the runtime's scheduler as their own.
   */
  "scheduled_task_event",
  /** The replay window no longer reaches the sequence the client asked for. */
  "replay_gap",
  /** The runtime is shutting down; the client should stop and say so. */
  "runtime_shutdown",
] as const;

export type RuntimeEventType = (typeof RUNTIME_EVENT_TYPES)[number];

/**
 * The event a web session proxy delivers when the runtime's replay window no longer reaches it.
 *
 * A browser stream that closes on this is the repair: the page re-snapshots from the routes, which
 * is honest, instead of appending a timeline with a hole in it. It is an event and not an exception
 * because the stream's contract is events, and its cleanup path is the one that releases the
 * session's listener and idle lease.
 */
export const RUNTIME_REPLAY_GAP_EVENT = "pi_web_runtime_replay_gap";

export interface RuntimeSessionSnapshot {
  sessionId: string;
  sessionFile: string | null;
  cwd: string;
  alive: boolean;
  running: boolean;
  awaitingInput: boolean;
  isStreaming: boolean;
  /** The streaming message at subscribe time: the snapshot the live stream continues from. */
  streamingMessage?: unknown;
  leaf?: RuntimeLeafEntry | null;
  /** Extension dialogs the session still holds, so a reconnecting page restores its dialog. */
  pendingExtensionUiIds?: string[];
}

export interface RuntimeStatus {
  runtimeId: string;
  pid: number;
  /** The install tree this process booted from, and the drift it has seen. */
  installStamp?: RuntimeInstallStamp;
  installDrift?: string;
  /** The runtime's own executable start, so a supervisor can prove it did not restart. */
  startedAt: number;
  uptimeMs: number;
  protocol: number;
  version: string;
  apiSurface: string;
  nodeVersion: string;
  cwd: string;
  agentDir: string;
  health: "ok" | "degraded" | "shutting-down";
  sessions: {
    total: number;
    alive: number;
    running: number;
    awaitingInput: number;
    /** Loaded and idle: nobody watching, nothing running. The pool the idle valve can drain. */
    idle?: number;
    /** Idle sessions the byte cap may release right now (past the grace, no reason to stay). */
    evictable?: number;
    /** Idle sessions kept, by reason. A report that counts reasons is how retention gets read. */
    retainedBy?: Partial<Record<IdleRetentionReason, number>>;
  };
  toolCalls: number;
  mcpProcesses: number;
  connections: { streams: number; rpc: number };
  /**
   * The session lifecycle limits the runtime applies. The memory valve and the debug panel read
   * these here rather than importing the constants from the session module: the process that holds
   * the sessions is the process whose limits mean anything, and the web process must not load that
   * module at all.
   */
  limits: { sessionIdleTimeoutMs: number; idleCapBytes: number };
  lastHeartbeatAt: number;
  reconnects: number;
  seq: number;
  replay: {
    oldestSeq: number;
    events: number;
    bytes: number;
    /** Events delivered but never retained, because one event was over the per-event ceiling. */
    unretained?: number;
    /** Estimated bytes kept out of the process by that ceiling. */
    unretainedBytes?: number;
    maxBytes?: number;
    maxEvents?: number;
    maxFrameBytes?: number;
  };
  memory: {
    rss: number;
    heapUsed: number;
    heapTotal: number;
    external: number;
    arrayBuffers: number;
    /** `heapUsed / heapTotal`, 0-100: the axis a memory-pressure policy may act on, unlike RSS. */
    heapUtilization?: number;
  };
  interrupted: RuntimeInterruptedSession[];
  /**
   * How many interrupted runs the report does **not** carry, newest-first.
   *
   * `interrupted` is bounded: the status poll and the debug snapshot both serialize it, and a list
   * that only ever grows is a report that gets larger with the process's age. The count says when
   * the list is a sample of a bigger fact rather than the whole of it.
   */
  interruptedTruncated?: number;
}

/**
 * One memory sample: the counters the runtime keeps anyway, stamped.
 *
 * Every field is a counter the process already holds (`process.memoryUsage()` and the sizes of
 * structures it owns), so a sample costs no traversal. The ring is bounded and the report reads it
 * for a trend, which is the only way a 32-hour process can be diagnosed at all.
 */
export interface RuntimeMemorySample {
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
  pendingRpc: number;
  replayEvents: number;
  replayBytes: number;
  idempotencyEntries: number;
  idempotencyBytes: number;
}

/**
 * One loaded session's retention record: why this transcript is in the heap, and how big it is.
 *
 * Nothing here reads a transcript. The size is the session file's size on disk (the byte proxy the
 * idle cap already spends), the counts are the wrapper's own counters, and the session id is the id
 * the app already uses - no prompt text, no paths beyond the project root, no entry content.
 */
export interface RuntimeSessionRetention {
  sessionId: string;
  /** Redacted form of the id: enough to correlate rows across reports, not to open the session. */
  sessionLabel: string;
  cwd: string;
  /** Loaded for how long (ms), from the runtime's own clock. */
  loadedForMs: number;
  /** Last command, listener, or lease. */
  lastActivityMsAgo: number;
  /** Last time a viewer was watching, for a session that was only ever viewed. */
  lastViewerMsAgo: number | null;
  state: "running" | "idle" | "awaiting-input" | "destroying";
  /** True when no prompt ever ran through it: a session opened to be read, not used. */
  viewer: boolean;
  /** Session-file bytes on disk: the cap's proxy for the heap a loaded transcript holds. */
  bytes: number;
  entries: number | null;
  listeners: number;
  internalListeners: number;
  pendingExtensionRequests: number;
  activeCustomUis: number;
  queuedComposer: number;
  hasActiveTools: boolean;
  eligibleForIdleEviction: boolean;
  /** The exact reason the valve keeps it, when it does. */
  retentionReason: IdleRetentionReason;
  /** How long it has been unwatched, for a session the grace period is holding. */
  idleForMs: number;
}

/** What the runtime's memory report says. Cheap to answer, and it says where the bytes are. */
export interface RuntimeMemoryReport {
  runtimeId: string;
  pid: number;
  startedAt: number;
  uptimeMs: number;
  at: number;
  nodeVersion: string;
  process: {
    rss: number;
    heapUsed: number;
    heapTotal: number;
    heapTotalBytesNote?: string;
    external: number;
    arrayBuffers: number;
    /** `heapUsed / heapTotal` 0-100. High RSS with a low value is allocator pages, not sessions. */
    heapUtilization: number;
    /** V8 was started with `--expose-gc`: the one case a manual collection is possible. */
    gcAvailable: boolean;
  };
  sessions: {
    total: number;
    loaded: number;
    running: number;
    idle: number;
    evictable: number;
    viewerOnly: number;
    retainedBy: Partial<Record<IdleRetentionReason, number>>;
    /** Bytes of session files the loaded wrappers hold, summed. */
    loadedBytes: number;
  };
  retention: {
    /** The rows that carry the most bytes, largest first, capped by `limit`. */
    sessions: RuntimeSessionRetention[];
    /** Total loaded sessions the report covered, which may exceed the rows shown. */
    covered: number;
    limit: number;
  };
  resources: {
    streams: number;
    pendingRpc: number;
    toolCalls: number;
    mcpProcesses: number;
    mcpConnections: number;
    eventListeners: number;
    watchedSessions: number;
    backgroundTaskFeeds: number;
    subagentRuns: number;
    composerQueues: number;
    startLocks: number;
    diskProbeCache: number;
  };
  replay: {
    events: number;
    bytes: number;
    oldestSeq: number;
    newestSeq: number;
    published: number;
    dropped: number;
    unretained: number;
    unretainedBytes: number;
    maxEvents: number;
    maxBytes: number;
    maxFrameBytes: number;
  };
  idempotency: {
    entries: number;
    bytes: number;
    inFlight: number;
    hits: number;
    joins: number;
    cached: number;
    oversizedSkipped: number;
    expired: number;
    evicted: number;
    retentionMs: number;
    maxKeys: number;
    maxBytes: number;
    maxValueBytes: number;
  };
  /** The idle valve, as this process last ran it. */
  idleValve: {
    idleTimeoutMs: number;
    capBytes: number;
    sweepIntervalMs: number;
    lastSweepAt: number | null;
    lastSweepReleased: number;
    totalReleased: number;
    pressureEnabled: boolean;
    pressureHighWaterBytes: number;
    pressureRecoverBytes: number;
    pressureActive: boolean;
    pressureReleased: number;
  };
  limits: {
    sessionIdleTimeoutMs: number;
    idleCapBytes: number;
    /**
     * The bounds, in the numbers the process applies, so a report and a configuration cannot drift
     * apart: a row that says the cache holds 15 MB is only meaningful next to the cache's real cap,
     * and `runtime/runtime-idempotency.test.mjs` fails when the two disagree.
     */
    replay: { maxBytes: number; maxEvents: number; maxFrameBytes: number };
    idempotency: { maxKeys: number; maxBytes: number; maxValueBytes: number; retentionMs: number };
    env: Record<string, string>;
  };
  samples: {
    intervalMs: number;
    maxSamples: number;
    count: number;
    oldestAt: number | null;
    newestAt: number | null;
    latest: RuntimeMemorySample | null;
    /** The same sample `maxSamples` back, or the oldest: the trend's other end. */
    baseline: RuntimeMemorySample | null;
    delta: {
      rss: number;
      heapUsed: number;
      external: number;
      arrayBuffers: number;
      sessions: number;
      replayBytes: number;
      idempotencyBytes: number;
      overMs: number;
    } | null;
    series: RuntimeMemorySample[];
  };
  /** The categories, biggest first, in bytes: the answer to "where is it" in one list. */
  largest: Array<{ category: string; bytes: number; note: string }>;
}

/**
 * A run the runtime knows was interrupted (its process ended, its session was destroyed while
 * running). Reported, never repaired: an interrupted tool call is never shown as completed.
 */
export interface RuntimeInterruptedSession {
  sessionId: string;
  sessionFile: string | null;
  cwd: string;
  reason: "runtime_shutdown" | "runtime_gone" | "session_destroyed";
  at: number;
  /** The last phase the runtime saw, verbatim. */
  phase: string | null;
}

// ---------------------------------------------------------------------------
// The process report (`runtime.processes`) - the Resource dashboard's process tree
// ---------------------------------------------------------------------------

/**
 * One executor row: the registry's identity and liveness, merged with the
 * launcher's pid bookkeeping and, when the executor was ready, its own counters.
 *
 * Nothing here is a token, a socket path, a profile path, a temp dir, a command
 * line, or transcript content. The session id is the id the app already puts in
 * its URLs; the generation is a rotation identity (the same one embedded in the
 * generation-owned endpoint name), never a bearer.
 *
 * A null in `pid`/`cpuPct`/`rss`/`heapUsed`/`uptimeMs` means that source was not
 * there to answer - the executor is idle (no process launched yet), is mid-
 * launch, is dead, or `ps` refused the pid. The web layer renders a null as the
 * unavailable state; it never renders a zero.
 */
export interface RuntimeProcessExecutor {
  sessionId: string;
  /** Registry state: idle (registered, no process) | launching | ready | dead | released. */
  state: string;
  hasLease: boolean;
  hasRpc: boolean;
  /** Operations in flight over the registry's RPC connection. */
  pending: number;
  generation: string | null;
  pid: number | null;
  ppid: number | null;
  startedAt: number | null;
  /** Percent of one core. Executor self-delta when ready, else the `ps` lifetime average. */
  cpuPct: number | null;
  /** True when `cpuPct`/`rss` are the executor's own counters, false when they are `ps`-derived. */
  selfReported: boolean;
  rss: number | null;
  heapUsed: number | null;
  uptimeMs: number | null;
  bashRuns: number | null;
  toolRuns: number | null;
  /** The executable `ps` names for the pid (e.g. the node binary); null when `ps` did not answer. */
  comm: string | null;
}

/** One task/Git/transport child the trusted launcher tracks, with `ps` counters for its pid. */
export interface RuntimeProcessChild {
  pid: number;
  ppid: number | null;
  /** executor-supervisor bookkeeping: task | session-task | git-command | git-transport | git-worktree. */
  role: string;
  sessionId: string | null;
  startedAt: number | null;
  cpuPct: number | null;
  rss: number | null;
  comm: string | null;
}

/**
 * What `runtime.processes` answers: the runtime's own counters (a self-measured
 * CPU delta over the runtime's clock between consecutive reports - the first
 * answer's `cpuPct` is null), the trusted child launcher's status when it runs
 * (macOS strict mode only), and the per-session executor rows.
 *
 * `launcher` is null with a reason whenever the launcher is not running: the
 * per-session sandbox executor architecture is macOS-only and starts only when
 * the per-session policy is strict (Settings -> Permissions), so on Linux,
 * Windows, and policy-off macOS runs this report carries the runtime row alone
 * and the page renders the rest as the unavailable state. `strict` is that
 * per-session liveness flag; the runtime process itself is never sandboxed.
 */
export interface RuntimeProcessReport {
  at: number;
  platform: string;
  /** True when the per-session sandbox architecture is live for this process. */
  strict: boolean;
  runtime: {
    pid: number;
    ppid: number;
    startedAt: number;
    uptimeMs: number;
    cpuPct: number | null;
    rss: number;
    heapUsed: number;
  };
  launcher: {
    pid: number;
    ppid: number | null;
    workerPid: number;
    workerAlive: boolean;
    uptimeMs: number;
    cpuPct: number | null;
    rss: number;
    heapUsed: number;
    taskChildren: RuntimeProcessChild[];
  } | null;
  launcherUnavailableReason: string | null;
  executors: RuntimeProcessExecutor[];
}

// ---------------------------------------------------------------------------
// Endpoint discovery
// ---------------------------------------------------------------------------

/** How a client reaches a runtime. A Unix socket is the default: it is local by construction. */
export type RuntimeTransportKind = "unix" | "tcp";

/**
 * The install tree a process booted from, so its supervisor can prove the tree is still the same one.
 *
 * A detached runtime is built to outlive a `next dev` restart, and it cannot outlive `npm ci` in its
 * own checkout: the dependencies it loads lazily are gone, while `/health` - which touches no disk -
 * keeps answering. The fingerprint is npm's install receipt, `node_modules/.package-lock.json`, which
 * npm rewrites with a new inode at the end of every install; the `node_modules` directory's own inode
 * does *not* move across `npm ci`, and the receipt's mtime moves for reasons that change nothing, so
 * neither is compared. `lib/runtime-install-stamp.mjs` is the one implementation of reading it.
 */
/**
 * options passed to **bin/runtime.mjs** (the launcher script), and forwarded to
 * **runtime/start.mjs** as `bootstrapRuntime(options)`.
 *
 * This is plain data: the web process hands it to `node bin/runtime.mjs` as a JSON
 * argument (the `pi.runtime.start` method), and the process resolves real paths itself.
 */
export interface RuntimeLaunchOptions {
  port: number;
  host: string;
  token: string;
  endpoint: string;
  logFile: string;
  stateFile?: string | undefined;
  retainState?: boolean | undefined;
  /** Fingerprint of the install tree this process boots from (see `RuntimeInstallStamp`). */
  installStamp?: RuntimeInstallStamp | undefined;
}

export interface RuntimeInstallStamp {
  cwd: string;
  receiptPath: string;
  /** False when the receipt is gone: the tree was removed, or was never installed. */
  present: boolean;
  ino: number;
  size: number;
  /** Reported, never compared. */
  mtimeMs: number;
  /**
   * sha256 of the receipt's bytes: the content fact. `npm ci` from an unchanged lockfile moves the
   * inode and keeps the bytes, and the bytes are what tells "the tree was rewritten" from "the tree
   * changed". Empty when the receipt is gone or unreadable, which compares as *unknown*.
   */
  hash: string;
  appVersion: string;
}

/**
 * The record written to `runtime/endpoint-<key>.json` (mode 0600) and read by the web process.
 * It names a specific running process: `runtimeId` and `pid` are how a client proves it reconnected
 * to the same runtime it knew, and how a stale file left by a dead process is recognised.
 */
export interface RuntimeEndpointRecord {
  version: 1;
  protocol: number;
  runtimeId: string;
  pid: number;
  /** The instance key: the project root this runtime belongs to. */
  key: string;
  cwd: string;
  transport: RuntimeTransportKind;
  /**
   * Both address families are written on every record, so a reader never has to know which
   * transport was chosen to parse the file. The one that does not apply is written as null.
   */
  socketPath?: string | null;
  host?: string | null;
  port?: number | null;
  /** The shared secret every request must carry. The file is 0600; the socket is 0600. */
  token: string;
  startedAt: number;
  /** Refreshed on every heartbeat, so a stale file is detectable without a connect. */
  heartbeatAt: number;
  appVersion: string;
  nodeVersion: string;
  logPath: string;
  /**
   * The install tree this runtime booted from, so a supervisor can prove the tree is still there.
   *
   * Optional on purpose, and an absent stamp means *unknown*, never *stale*: a runtime started by an
   * older build writes no stamp, and refusing to adopt it would wedge a checkout that is working.
   */
  installStamp?: RuntimeInstallStamp;
}

export interface RuntimeHealth {
  ok: boolean;
  runtimeId: string;
  protocol: number;
  pid: number;
  uptimeMs: number;
  version: string;
  seq: number;
  sessions: number;
  running: number;
  /** The install tree this process booted from, and the drift it has seen (see `RuntimeInstallStamp`). */
  installStamp?: RuntimeInstallStamp;
  /**
   * Set when an install changed the tree under this process. The runtime **keeps running** and keeps
   * serving the tree it booted from; the sentence names how the user moves it to the new tree. This
   * is not a shutdown and never refuses a call - only `shutting-down` does that.
   */
  installDrift?: string;
}

// ---------------------------------------------------------------------------
// Small helpers shared by both sides
// ---------------------------------------------------------------------------

export function runtimeError(code: RuntimeErrorCode, message: string, data?: Record<string, unknown>): RuntimeErrorInfo {
  return data ? { code, message, data } : { code, message };
}

/**
 * Turn an arbitrary value into JSON the wire can carry: no functions, no cycles, no undefined.
 *
 * The walk is iterative, and the cycle test is the current path, not a set of everything seen.
 * Both are load-bearing for the answers the runtime actually gives:
 *
 *  - A session tree is a chain as long as the session - `SessionManager.getTree()` nests one node
 *    per entry - so a depth cap is not a safety margin, it is a slow truncation of every real
 *    session. `session.manager` answers the tree, and a capped walk had replaced a deep node's
 *    `children` with the string `"[max depth]"`; the route then read `"s".length` as a node, and
 *    opening a live session died with "Cannot read properties of undefined (reading 'length')".
 *    The payload is already bounded where it is real: the transport answers a too-large response
 *    as `payload_too_large` (RUNTIME_MAX_RESPONSE_BYTES), so a cap here protects nothing the
 *    transport does not protect better, and it protects legitimate data instead.
 *  - `getEntries()` and `getTree()` return the *same* entry objects: a value reached twice is a
 *    shared reference, not a cycle. A set of everything seen turned the second arrival - every
 *    tree node's entry, in every session - into the text `"[circular]"`. Only a node that is its
 *    own ancestor is a cycle, so only that one is replaced.
 *
 * A cycle still stops the walk: the marker names it where the value would otherwise be infinite.
 */
export function wireSafe<T>(value: T): T {
  type Task =
    | { kind: "clean"; value: unknown; put: (cleaned: unknown) => void }
    | { kind: "leave"; node: object };
  // Counts, not a set: the same object can be a parent, leave, and be entered again as a sibling.
  const onPath = new Map<object, number>();
  let result: unknown = undefined;
  const stack: Task[] = [{ kind: "clean", value, put: (cleaned) => { result = cleaned; } }];

  while (stack.length > 0) {
    const task = stack.pop()!;
    if (task.kind === "leave") {
      const depth = (onPath.get(task.node) ?? 1) - 1;
      if (depth > 0) onPath.set(task.node, depth);
      else onPath.delete(task.node);
      continue;
    }

    const input = task.value;
    if (input === null) {
      task.put(null);
      continue;
    }
    if (typeof input === "function") {
      task.put(undefined);
      continue;
    }
    if (typeof input !== "object") {
      if (typeof input === "bigint") task.put(input.toString());
      else if (typeof input === "number" && !Number.isFinite(input)) task.put(null);
      else task.put(input);
      continue;
    }
    if (onPath.has(input)) {
      task.put("[circular]");
      continue;
    }
    if (input instanceof Date) {
      task.put(input.toISOString());
      continue;
    }

    onPath.set(input, (onPath.get(input) ?? 0) + 1);
    stack.push({ kind: "leave", node: input });

    if (Array.isArray(input)) {
      const out: unknown[] = new Array(input.length);
      task.put(out);
      for (let i = input.length - 1; i >= 0; i--) {
        const index = i;
        stack.push({ kind: "clean", value: input[index], put: (cleaned) => { out[index] = cleaned ?? null; } });
      }
      continue;
    }

    // An Error keeps its name and message as fields: a bare `{}` would answer "the call failed"
    // and say nothing about why.
    const out: Record<string, unknown> = input instanceof Error
      ? { name: input.name, message: input.message }
      : {};
    task.put(out);
    const pairs = Object.entries(input as Record<string, unknown>);
    // Reverse, so the keys land in the order the source has them.
    for (let i = pairs.length - 1; i >= 0; i--) {
      const [key, entryValue] = pairs[i];
      stack.push({ kind: "clean", value: entryValue, put: (cleaned) => { if (cleaned !== undefined) out[key] = cleaned; } });
    }
  }

  return result as T;
}

export function isRuntimeEventFrame(value: unknown): value is RuntimeEventFrame {
  if (typeof value !== "object" || value === null) return false;
  const frame = value as Partial<RuntimeEventFrame>;
  return typeof frame.seq === "number"
    && typeof frame.runtimeId === "string"
    && typeof frame.sessionId === "string"
    && typeof frame.type === "string";
}

/** Parse one SSE frame body into an event frame, tolerating the comment and heartbeat lines. */
export function parseRuntimeEventFrame(data: string): RuntimeEventFrame | null {
  if (!data || data.startsWith(":")) return null;
  try {
    const parsed = JSON.parse(data) as unknown;
    return isRuntimeEventFrame(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** The SSE text of one frame: `id:` carries the sequence, so a browser's `Last-Event-ID` works. */
export function encodeRuntimeEventFrame(frame: RuntimeEventFrame): string {
  return `id: ${frame.seq}\ndata: ${JSON.stringify(frame)}\n\n`;
}
