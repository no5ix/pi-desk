/**
 * One resource snapshot of this process and of the Pi runtime.
 *
 * This is the dashboard's only source, and it is built from the meters the app **already has**:
 *
 *  - `lib/server-memory.ts` — the web process's V8/libuv counters, the buckets of its long-lived
 *    stores, and its bounded sample ring.
 *  - `lib/agent-event-stream.ts` + `lib/page-stream-registry.ts` — every live SSE connection and
 *    the bytes each is holding for a client that is not reading.
 *  - `lib/sse-backpressure.ts` — the thresholds those streams are metered against.
 *  - `lib/file-watch-registry.ts`, `lib/terminal-manager.ts` — the app's other handles.
 *  - `lib/cache-registry.ts` — the stores the pressure valve is allowed to release.
 *  - `lib/runtime-client.ts` → the runtime's `runtime.memory` method — the **other process**. This
 *    web process's `process.memoryUsage()` contains none of it: the runtime is a separate OS
 *    process holding every loaded transcript, so its numbers come over its own socket, the way
 *    `npm run runtime:memory` reads them.
 *
 * What this module deliberately does **not** do:
 *
 *  - No sampler of its own. `lib/server-memory.ts` samples this process, the runtime samples itself
 *    on its own beat, and the store calls this at most once per interval. A dashboard that polled
 *    `process.memoryUsage()` per component is a second meter of the same process.
 *  - No walk of a transcript, no enumeration of a session list beyond the report the runtime
 *    already produces.
 *  - No per-session memory attribution. The runtime reports a loaded transcript's *file size* as
 *    its byte proxy and says so; process-level memory stays labelled process-level.
 *  - No fabricated zeros. A source that is not collected, or a process that is not answering,
 *    becomes `state: "unavailable"` with `value: null`. A zero is only ever printed for a metric
 *    that is genuinely zero.
 *
 * Every source is read through {@link read}, which reports **what happened** rather than papering
 * over it: a registry that throws is a failed read, and the metric that would have come from it is
 * `unavailable` with the source's own message. The old shape — `read(source, 0)` — turned a broken
 * registry into `measured: 0`, the one reading a dashboard must never print, because "0 watchers" and
 * "nobody counted the watchers" look identical on a card.
 */

import { countAgentEventStreams, listAgentEventStreams } from "../agent-event-stream";
import { listCachePruners, type CachePruner } from "../cache-registry";
import { countFileWatches } from "../file-watch-registry";
import { listPageStreamQueues, listPageStreams } from "../page-stream-registry";
import { getRuntimeStatus, requestRuntimeMemoryReport, requestRuntimeProcessReport } from "../runtime-client";
import { resolveSseBacklogLimitBytes, SSE_HIGH_WATER_MARK_BYTES } from "../sse-backpressure";
import { getServerMemoryReport, type DebugMemoryBucket, type DebugMemoryReport } from "../server-memory";
import { getTerminalStats } from "../terminal-manager";
import type { RuntimeMemoryReport, RuntimeMemorySample } from "../runtime-protocol.ts";
import { classifyPressure } from "./thresholds.ts";
import { ancestryRows, labelAncestryRow, scanProcessTable } from "./process-info.ts";
import { buildProcessTreeSection } from "./process-tree.ts";
import { readSystemMemory, toSystemMemoryMetric, type SystemMemoryReading } from "./system-memory.ts";
import type {
  CachesSection,
  ConnectionsSection,
  Metric,
  ProcessMemory,
  ResourceCacheRow,
  ResourceHistoryPoint,
  ResourceSnapshotResponse,
  RuntimeRetentionRow,
  RuntimeSamplePoint,
  RuntimeSection,
  SystemMemory,
} from "./protocol.ts";

/**
 * One source, read on its own: a store that throws is recorded as a failed read with its error, so
 * the caller can mark the metric `unavailable`. It never hands back a value that stands in for a
 * measurement.
 */
export type ReadResult<T> = { ok: true; value: T } | { ok: false; error: unknown };

function read<T>(source: () => T): ReadResult<T> {
  try {
    return { ok: true, value: source() };
  } catch (error) {
    return { ok: false, error };
  }
}

/** Re-read a value that came from a source that already failed, keeping the failure. */
function mapped<T>(result: ReadResult<T>, project: (value: T) => number): ReadResult<number> {
  return result.ok ? { ok: true, value: project(result.value) } : { ok: false, error: result.error };
}

/** A part of a derived figure whose read failed, narrowed so its error is readable. */
interface FailedPart { source: string; result: { ok: false; error: unknown } }

function isFailedPart(part: { source: string; result: ReadResult<unknown> }): part is FailedPart {
  return part.result.ok === false;
}

/** The reason a failed read prints under the metric, in the words the card shows. */
function failureReason(error: unknown): string {
  return `the source threw: ${error instanceof Error ? error.message : String(error)}`;
}

function countMetric(result: ReadResult<number>, source: string, note?: string): Metric {
  return result.ok
    ? measured(result.value, source, "count", note)
    : unavailable(source, "count", failureReason(result.error));
}

/**
 * A figure derived from several reads. Every part has to answer: a sum with a missing addend is an
 * unknown total, not the partial sum, so it reads as `unavailable` and names the parts that failed.
 */
function sumMetric(
  parts: { source: string; result: ReadResult<number> }[],
  source: string,
  unit: Metric["unit"],
  note?: string,
): Metric {
  const failed = parts.filter(isFailedPart);
  if (failed.length > 0) {
    return unavailable(source, unit, `${failed.map((part) => `${part.source} ${failureReason(part.result.error)}`).join("; ")}`);
  }
  let total = 0;
  for (const part of parts) {
    if (part.result.ok) total += part.result.value;
  }
  return measured(total, source, unit, note);
}

/** The metric a derived figure becomes when the reads it is built from did not all answer. */
function unavailableFrom(
  parts: { source: string; result: ReadResult<unknown> }[],
  source: string,
  unit: Metric["unit"],
  what: string,
): Metric {
  const failed = parts.filter(isFailedPart);
  return unavailable(source, unit, `${failed.map((part) => `${part.source} ${failureReason(part.result.error)}`).join("; ")}: ${what} is unknown`);
}

function measured(value: number, source: string, unit: Metric["unit"] = "bytes", note?: string): Metric {
  return { value, state: "measured", unit, source, ...(note ? { note } : {}) };
}

function unavailable(source: string, unit: Metric["unit"], note: string): Metric {
  return { value: null, state: "unavailable", unit, source, note };
}

function estimate(value: number, source: string, note: string): Metric {
  return { value, state: "estimate", unit: "bytes", source, note };
}

/** The runtime answers null for a process that is not there; a null becomes an unavailable Metric. */
function runtimeMetric(value: number | null | undefined, source: string, unit: Metric["unit"] = "bytes", note?: string): Metric {
  return typeof value === "number" && Number.isFinite(value)
    ? measured(value, source, unit, note)
    : unavailable(source, unit, "the Pi runtime is not answering");
}

// ---------------------------------------------------------------------------
// The web process
// ---------------------------------------------------------------------------

/**
 * The web process's memory, from the report `lib/server-memory.ts` already builds.
 *
 * The five counters stay apart, because they are not a sum: `heapUsed` is inside `heapTotal`,
 * `arrayBuffers` is inside `external` (Node reports it twice on purpose), and `rss` is the whole
 * resident process — including the read-only library mappings and, in dev, the mmap'd module graph
 * that no release path can hand back. Only `managedBytes` (heapTotal + max(external, arrayBuffers))
 * is a figure the app's valve can act on, and the note says so.
 *
 * `report: null` (the meter threw) yields **no numbers at all**: every field is unavailable. A
 * dashboard that printed zeros for a meter that failed is a dashboard that says "this app is using
 * nothing", which is the one answer worse than none.
 */
export function webProcessMemory(report: DebugMemoryReport | null, at: number): ProcessMemory {
  const source = "process.memoryUsage() · this web process";
  if (!report) {
    const missing = (unit: Metric["unit"], note = "the memory meter threw in this process"): Metric =>
      unavailable(source, unit, note);
    return {
      rss: missing("bytes"),
      heapUsed: missing("bytes"),
      heapTotal: missing("bytes"),
      external: missing("bytes"),
      arrayBuffers: missing("bytes"),
      heapUtilization: missing("percent"),
      heapLimit: missing("bytes", "v8.getHeapStatistics() did not answer"),
      budgetMb: missing("count", "PI_WEB_MEMORY_BUDGET_MB did not answer"),
      overBudget: false,
      peakRss: missing("bytes"),
      samples: missing("count"),
      gcAvailable: false,
      uptimeMs: measured(Math.round(process.uptime() * 1000), "process.uptime()", "ms"),
    };
  }
  return {
    rss: { ...measured(report.rss, source, "bytes", "resident process; includes native mappings"), at: report.at },
    heapUsed: { ...measured(report.heapUsed, source), at: report.at },
    heapTotal: { ...measured(report.heapTotal, source, "bytes", "V8's reservation, not use"), at: report.at },
    external: { ...measured(report.external, source, "bytes", "native objects bound to JS; includes arrayBuffers"), at: report.at },
    arrayBuffers: { ...measured(report.arrayBuffers, source, "bytes", "a subset of external; never added to it"), at: report.at },
    heapUtilization: {
      ...measured(report.heapTotal > 0 ? Math.round((report.heapUsed / report.heapTotal) * 100) : 0, source, "percent"),
      at: report.at,
    },
    heapLimit: { ...measured(report.heapLimit, "v8.getHeapStatistics().heap_size_limit"), at: report.at },
    budgetMb: report.budgetMb > 0
      ? measured(report.budgetMb, "PI_WEB_MEMORY_BUDGET_MB", "count", "the managed-memory budget in MB that the pressure valve runs on")
      : unavailable("PI_WEB_MEMORY_BUDGET_MB", "bytes", "the valve is off (budget 0)"),
    overBudget: report.overBudget,
    peakRss: { ...measured(report.peakRss, source), at: report.at },
    samples: report.samples > 0
      ? { ...measured(report.samples, "lib/server-memory.ts sampler", "count"), at: report.at }
      : unavailable("lib/server-memory.ts sampler", "count", "the sampler has not ticked in this process yet"),
    gcAvailable: report.gcAvailable,
    uptimeMs: measured(Math.round(process.uptime() * 1000), "process.uptime()", "ms", `sampled at ${new Date(report.at ?? at).toISOString()}`),
  };
}

// ---------------------------------------------------------------------------
// Connections and buffers
// ---------------------------------------------------------------------------

/**
 * The registries this section reads, as a seam. Defaults are the app's own registries; a caller (a
 * test) can hand in one that throws, which is the case this section is judged on: the metrics that
 * registry feeds become `unavailable`, and the sections it does not feed stay measured.
 */
export interface ConnectionSources {
  agentStreams: () => readonly { queuedBytes: number; droppedEvents: number }[];
  agentStreamCount: () => number;
  pageStreams: () => readonly { kind: string }[];
  pageStreamQueues: () => readonly { queuedBytes: number }[];
  fileWatches: () => number;
  terminalStats: (now: number) => { count: number; listeners: number; detached: number; exited: number };
  backlogLimit: () => number;
}

const CONNECTION_SOURCES: ConnectionSources = {
  agentStreams: listAgentEventStreams,
  agentStreamCount: countAgentEventStreams,
  pageStreams: listPageStreams,
  pageStreamQueues: listPageStreamQueues,
  fileWatches: countFileWatches,
  terminalStats: getTerminalStats,
  backlogLimit: resolveSseBacklogLimitBytes,
};

export function connectionsSection(now: number = Date.now(), overrides: Partial<ConnectionSources> = {}): ConnectionsSection {
  const sources: ConnectionSources = { ...CONNECTION_SOURCES, ...overrides };
  const agentStreams = read(sources.agentStreams);
  const agentCount = read(sources.agentStreamCount);
  const pageStreams = read(sources.pageStreams);
  const pageQueues = read(sources.pageStreamQueues);
  const fileWatches = read(sources.fileWatches);
  const terminals = read(() => sources.terminalStats(now));
  const backlogLimit = read(sources.backlogLimit);
  const source = "lib/agent-event-stream.ts · lib/page-stream-registry.ts";

  const queues: number[] = [];
  if (agentStreams.ok) for (const stream of agentStreams.value) queues.push(stream.queuedBytes);
  if (pageQueues.ok) for (const page of pageQueues.value) queues.push(page.queuedBytes);
  const queuesKnown = agentStreams.ok && pageQueues.ok;

  const kinds: Record<string, number> = {};
  if (pageStreams.ok) {
    for (const stream of pageStreams.value) kinds[stream.kind] = (kinds[stream.kind] ?? 0) + 1;
  }

  const highWaterMark = SSE_HIGH_WATER_MARK_BYTES;
  const backlogLimitBytes = backlogLimit.ok ? backlogLimit.value : resolveSseBacklogLimitBytes();
  const nearThreshold = queues.filter((bytes) => bytes > highWaterMark).length;
  const overBacklogLimit = queues.filter((bytes) => bytes > backlogLimitBytes).length;
  const agentDropped = mapped(agentStreams, (streams) => streams.reduce((total, stream) => total + stream.droppedEvents, 0));
  const droppingStreams = mapped(agentStreams, (streams) => streams.filter((stream) => stream.droppedEvents > 0).length);

  // Every connection of the browser's HTTP/1.1 pool, counted the way the debug panel counts it: agent
  // event streams, terminal / file-watch / app-events / git page streams. A part that did not answer
  // makes the total unknown, so the card prints the em-dash, not the partial sum.
  const sseTotal = sumMetric([
    { source: "lib/agent-event-stream.ts", result: agentCount },
    { source: "lib/terminal-manager.ts", result: mapped(terminals, (stats) => stats.listeners) },
    { source: "lib/file-watch-registry.ts", result: fileWatches },
    { source: "lib/page-stream-registry.ts", result: mapped(pageStreams, (streams) => streams.filter((stream) => stream.kind === "app-events").length) },
    { source: "lib/page-stream-registry.ts", result: mapped(pageStreams, (streams) => streams.filter((stream) => stream.kind === "git").length) },
  ], source, "count", "agent event streams, page streams, file watches and terminal listeners");

  return {
    sseConnections: sseTotal,
    agentEventStreams: countMetric(agentCount, "lib/agent-event-stream.ts"),
    pageStreams: pageStreams.ok
      ? { ...measured(pageStreams.value.length, "lib/page-stream-registry.ts", "count"), kinds }
      : { ...unavailable("lib/page-stream-registry.ts", "count", failureReason(pageStreams.error)), kinds },
    sseQueuedBytes: queuesKnown
      ? measured(queues.reduce((total, bytes) => total + bytes, 0), source, "bytes", "bytes each live stream is holding for a client that is not reading")
      : unavailableFrom([
        { source: "lib/agent-event-stream.ts", result: agentStreams },
        { source: "lib/page-stream-registry.ts", result: pageQueues },
      ], source, "bytes", "the bytes the streams hold"),
    sseHighWaterMarkBytes: measured(highWaterMark, "lib/sse-backpressure.ts · SSE_HIGH_WATER_MARK_BYTES"),
    sseBacklogLimitBytes: backlogLimit.ok
      ? measured(backlogLimit.value, "lib/sse-backpressure.ts · resolveSseBacklogLimitBytes()", "bytes", "past this the app closes the stream")
      : unavailable("lib/sse-backpressure.ts · resolveSseBacklogLimitBytes()", "bytes", failureReason(backlogLimit.error)),
    streamsNearThreshold: queuesKnown
      ? measured(nearThreshold, source, "count")
      : unavailableFrom([
        { source: "lib/agent-event-stream.ts", result: agentStreams },
        { source: "lib/page-stream-registry.ts", result: pageQueues },
      ], source, "count", "the streams over the high-water mark"),
    streamsOverBacklogLimit: queuesKnown
      ? measured(overBacklogLimit, source, "count", "streams the app closes to protect the process")
      : unavailableFrom([
        { source: "lib/agent-event-stream.ts", result: agentStreams },
        { source: "lib/page-stream-registry.ts", result: pageQueues },
      ], source, "count", "the streams over the backlog limit"),
    streamsDroppingFrames: countMetric(droppingStreams, source, "streams that dropped a frame at least once"),
    droppedEvents: countMetric(agentDropped, "lib/agent-event-stream.ts", "frames no client read in time"),
    fileWatchers: countMetric(fileWatches, "lib/file-watch-registry.ts", "open watch streams; the paths each watches are not counted by that registry"),
    terminals: terminals.ok
      ? {
        ...measured(terminals.value.count, "lib/terminal-manager.ts", "count"),
        listeners: terminals.value.listeners,
        detached: terminals.value.detached,
        exited: terminals.value.exited,
      }
      : {
        ...unavailable("lib/terminal-manager.ts", "count", failureReason(terminals.error)),
        listeners: null,
        detached: null,
        exited: null,
      },
  };
}

// ---------------------------------------------------------------------------
// Caches
// ---------------------------------------------------------------------------

/**
 * The stores, from the debug meter's buckets, marked with whether the valve may release them.
 *
 * The byte figures are what each store can *name* — a session file's size, a string's length, a
 * queued SSE backlog — which is a proxy for retained heap and is labelled `estimate`/`partial`
 * accordingly. It is never presented as memory the operating system has taken back: releasing a
 * store makes the bytes unreachable, and V8 returns pages to the OS only when its heap is tight.
 */
export function cachesSection(
  buckets: DebugMemoryBucket[],
  pressure: DebugMemoryReport["pressure"],
  sources: { pruners?: () => CachePruner[]; meterCollected?: boolean } = {},
): CachesSection {
  const pruners = read(sources.pruners ?? listCachePruners);
  const prunable = pruners.ok ? new Set(pruners.value.map((pruner) => pruner.name)) : null;
  const rows: ResourceCacheRow[] = buckets.map((bucket) => {
    const notes = bucket.note ?? "";
    const estimated = /estimat/i.test(notes);
    const bytes: Metric = bucket.partial
      ? { value: bucket.bytes, state: "partial", unit: "bytes", source: "lib/server-memory.ts bucket", note: notes || "the walk stopped at a bound; this is a floor" }
      : estimated
        ? estimate(bucket.bytes, "lib/server-memory.ts bucket", notes)
        : measured(bucket.bytes, "lib/server-memory.ts bucket", "bytes", notes || undefined);
    return {
      name: bucket.name,
      count: bucket.count,
      bytes,
      // A registry that threw answers nothing: the row is not marked prunable, and the section says
      // the pruner list is unknown, so the card never claims a store the valve may not release.
      prunable: prunable ? prunable.has(bucket.name) : false,
      ...(bucket.partial ? { partial: true } : {}),
      ...(notes ? { note: notes } : {}),
    };
  });
  let total = 0;
  let estimated = false;
  for (const row of rows) {
    total += row.bytes.value ?? 0;
    if (row.bytes.state !== "measured") estimated = true;
  }
  // The buckets come from the memory meter. When that meter threw there is nothing to sum, and a
  // sum of an empty list is a zero that reads as "this app caches nothing".
  const meterCollected = sources.meterCollected ?? true;
  return {
    caches: rows,
    totalBytes: !meterCollected
      ? unavailable("lib/server-memory.ts buckets", "bytes", "the memory meter did not answer, so there are no buckets to sum")
      : estimated
        ? estimate(total, "sum of the rows", "a mix of measured and estimated rows: bytes the app can name, not memory returned to the OS")
        : measured(total, "sum of the rows"),
    pruners: pruners.ok
      ? measured(pruners.value.length, "lib/cache-registry.ts", "count", "stores the pressure valve may release")
      : unavailable("lib/cache-registry.ts", "count", failureReason(pruners.error)),
    ...(pruners.ok ? {} : { prunersUnknown: true }),
    pressure: pressure
      ? {
        at: pressure.at,
        reason: pressure.reason,
        actions: pressure.actions,
        freedBytes: pressure.freedBytes,
        collected: pressure.collected,
      }
      : null,
  };
}

// ---------------------------------------------------------------------------
// The runtime process
// ---------------------------------------------------------------------------

function runtimeSamplePoint(sample: RuntimeMemorySample): RuntimeSamplePoint {
  return {
    at: sample.at,
    rss: sample.rss,
    heapUsed: sample.heapUsed,
    heapTotal: sample.heapTotal,
    external: sample.external,
    arrayBuffers: sample.arrayBuffers,
    sessions: sample.sessions,
    loaded: sample.loaded,
    running: sample.running,
    listeners: sample.listeners,
    streams: sample.streams,
    replayBytes: sample.replayBytes,
  };
}

function runtimeRetentionRow(row: RuntimeMemoryReport["retention"]["sessions"][number]): RuntimeRetentionRow {
  return {
    sessionLabel: row.sessionLabel,
    state: row.state,
    viewer: row.viewer,
    bytes: row.bytes,
    listeners: row.listeners,
    retentionReason: row.retentionReason,
    idleForMs: row.idleForMs,
    eligibleForIdleEviction: row.eligibleForIdleEviction,
  };
}

/**
 * The runtime section. `report: null` means the runtime is not answering: every metric becomes
 * unavailable and `state` names the connection this process sees, so the page says "the runtime is
 * not answering" and never draws a process at zero bytes.
 */
export function buildRuntimeSection(report: RuntimeMemoryReport | null): RuntimeSection {
  // The connection state is a label, not a measurement: a read that throws is "unknown", which the
  // section already renders as "the runtime is not answering".
  const stateRead = read(() => getRuntimeStatus().state);
  const state = stateRead.ok ? stateRead.value : "unknown";
  const source = "runtime.memory · the runtime's own socket";
  if (!report) {
    return {
      state,
      pid: null,
      uptimeMs: null,
      process: { rss: null, heapUsed: null, heapTotal: null, external: null, arrayBuffers: null, heapUtilization: null },
      sessions: {
        total: null, loaded: null, running: null, idle: null,
        evictable: null, viewerOnly: null, loadedBytes: null, retainedBy: {},
      },
      resources: {
        streams: null, pendingRpc: null, toolCalls: null, mcpProcesses: null,
        eventListeners: null, watchedSessions: null, backgroundTaskFeeds: null, subagentRuns: null,
      },
      replay: { events: null, bytes: null, dropped: null, maxBytes: null },
      idempotency: { entries: null, bytes: null, maxBytes: null },
      valve: null,
      sampleIntervalMs: 0,
      sampleCount: 0,
      samples: [],
      retentionRows: [],
      retentionCovered: 0,
      at: null,
      unavailableReason: state === "connected"
        ? "the runtime is connected but did not answer its memory report"
        : "the Pi runtime is not answering",
    };
  }
  return {
    state,
    pid: report.pid,
    uptimeMs: measured(report.uptimeMs, source, "ms", "the runtime process, not this one"),
    process: {
      rss: runtimeMetric(report.process.rss, source),
      heapUsed: runtimeMetric(report.process.heapUsed, source),
      heapTotal: runtimeMetric(report.process.heapTotal, source),
      external: runtimeMetric(report.process.external, source),
      arrayBuffers: runtimeMetric(report.process.arrayBuffers, source),
      heapUtilization: runtimeMetric(report.process.heapUtilization, source, "percent"),
    },
    sessions: {
      total: runtimeMetric(report.sessions.total, source, "count"),
      loaded: runtimeMetric(report.sessions.loaded, source, "count"),
      running: runtimeMetric(report.sessions.running, source, "count"),
      idle: runtimeMetric(report.sessions.idle, source, "count"),
      evictable: runtimeMetric(report.sessions.evictable, source, "count"),
      viewerOnly: runtimeMetric(report.sessions.viewerOnly, source, "count"),
      // The runtime's own proxy: the loaded session files' bytes on disk. It is the number the idle
      // cap spends, and it stays an estimate because a file's size is not the heap a parsed
      // transcript occupies. Memory is measured at process level only; nothing here attributes
      // bytes to one session.
      loadedBytes: estimate(
        report.sessions.loadedBytes,
        source,
        "loaded session files' bytes on disk — the idle cap's proxy, not a heap measurement; process memory is not attributed per session",
      ),
      retainedBy: report.sessions.retainedBy ?? {},
    },
    resources: {
      streams: runtimeMetric(report.resources.streams, source, "count"),
      pendingRpc: runtimeMetric(report.resources.pendingRpc, source, "count"),
      toolCalls: runtimeMetric(report.resources.toolCalls, source, "count", "tools running in the runtime right now"),
      mcpProcesses: runtimeMetric(report.resources.mcpProcesses, source, "count", "child processes of the runtime, not of this web process"),
      eventListeners: runtimeMetric(report.resources.eventListeners, source, "count"),
      watchedSessions: runtimeMetric(report.resources.watchedSessions, source, "count"),
      backgroundTaskFeeds: runtimeMetric(report.resources.backgroundTaskFeeds, source, "count"),
      subagentRuns: runtimeMetric(report.resources.subagentRuns, source, "count"),
    },
    replay: {
      events: runtimeMetric(report.replay.events, source, "count"),
      bytes: runtimeMetric(report.replay.bytes, source),
      dropped: runtimeMetric(report.replay.dropped, source, "count"),
      maxBytes: runtimeMetric(report.replay.maxBytes, source),
    },
    idempotency: {
      entries: runtimeMetric(report.idempotency.entries, source, "count"),
      bytes: runtimeMetric(report.idempotency.bytes, source),
      maxBytes: runtimeMetric(report.idempotency.maxBytes, source),
    },
    valve: {
      idleTimeoutMs: report.idleValve.idleTimeoutMs,
      capBytes: report.idleValve.capBytes,
      lastSweepAt: report.idleValve.lastSweepAt,
      lastSweepReleased: report.idleValve.lastSweepReleased,
      totalReleased: report.idleValve.totalReleased,
      pressureEnabled: report.idleValve.pressureEnabled,
      pressureHighWaterBytes: report.idleValve.pressureHighWaterBytes,
      pressureActive: report.idleValve.pressureActive,
      pressureReleased: report.idleValve.pressureReleased,
    },
    sampleIntervalMs: report.samples.intervalMs,
    sampleCount: report.samples.count,
    samples: report.samples.series.map(runtimeSamplePoint),
    retentionRows: report.retention.sessions.map(runtimeRetentionRow),
    retentionCovered: report.retention.covered,
    at: report.at,
  };
}

// ---------------------------------------------------------------------------
// The snapshot
// ---------------------------------------------------------------------------

export interface ResourceSampleOptions {
  /** Retention rows to carry (the runtime bounds this to 200). */
  retentionLimit?: number;
  /** The runtime's sample ring to carry; the store asks for an hour, a plain read asks for none. */
  runtimeSamples?: number;
  /** A reading from the caller's cache, so the machine is read on the sample's cadence, not per request. */
  system?: SystemMemoryReading | null;
  /**
   * The previous sample's cumulative `process.cpuUsage()` (the store keeps it).
   * The web CPU percent is a **delta** between two samples — a process has no
   * rate to report from one reading — so the first sample of a process answers
   * null, and the store feeds the next sample the number it needs.
   */
  webCpu?: { at: number; user: number; system: number } | null;
}

export interface ResourceSampleResult {
  snapshot: ResourceSnapshotResponse;
  /** The history point for this sample, so the store never re-reads a source to record it. */
  point: ResourceHistoryPoint;
  /** The runtime's report, for a caller that wants the ring itself. */
  runtimeReport: RuntimeMemoryReport | null;
  /** This sample's cumulative CPU counters, for the next sample's web CPU delta. */
  webCpuSample: { at: number; user: number; system: number };
}

const SYSTEM_UNAVAILABLE_SOURCE = "os.totalmem()";

/** The machine section for a read that failed: every figure null, with the read's own reason. */
function unavailableSystem(error: unknown): SystemMemory {
  const note = failureReason(error);
  const missing = (unit: Metric["unit"]): Metric => ({ value: null, state: "unavailable", unit, source: SYSTEM_UNAVAILABLE_SOURCE, note });
  return {
    total: missing("bytes"),
    used: missing("bytes"),
    free: missing("bytes"),
    percentUsed: missing("percent"),
    source: `${SYSTEM_UNAVAILABLE_SOURCE} · ${note}`,
  };
}

/** One machine read, reported as a result: a platform with no source is a value, a throw is a failure. */
async function systemReadingResult(): Promise<ReadResult<SystemMemoryReading>> {
  try {
    return { ok: true, value: await readSystemMemory() };
  } catch (error) {
    return { ok: false, error };
  }
}

export interface HistoryPointInput {
  at: number;
  /** The web process's meter; null when it threw, in which case the web series is a gap. */
  report: DebugMemoryReport | null;
  runtimeReport: RuntimeMemoryReport | null;
  /** The machine reading, null where the read failed. */
  system: SystemMemoryReading | null;
  connections: ConnectionsSection;
  /** The application total RSS from the sample's process tree; null when the tree was not read. */
  appRss?: number | null;
}

/**
 * The history point for one sample, built from the readings the snapshot already has — so the store
 * never asks a source twice, and nothing here invents a number for a source that did not answer.
 *
 * The shape is the chart's: `null` is a gap, `0` is a measurement. A meter that threw leaves the
 * web series null (the beat is still recorded, because the runtime and machine series are real), and
 * a derived SSE figure whose registries threw is null, not the sum of the registries that answered.
 */
export function buildHistoryPoint(input: HistoryPointInput): ResourceHistoryPoint {
  const { at, report, runtimeReport, system, connections } = input;
  return {
    at,
    web: report
      ? { rss: report.rss, heapUsed: report.heapUsed, heapTotal: report.heapTotal, external: report.external }
      : null,
    runtime: runtimeReport
      ? { rss: runtimeReport.process.rss, heapUsed: runtimeReport.process.heapUsed }
      : null,
    system: system
      ? {
        used: system.usedBytes,
        free: system.availableBytes,
        total: system.totalBytes,
        // The percentage is thresholds' arithmetic, so it is read from the metric the same reading
        // produced rather than computed a second time here.
        percentUsed: toSystemMemoryMetric(system).percentUsed.value,
      }
      : null,
    sseQueuedBytes: connections.sseQueuedBytes.value,
    sseConnections: connections.sseConnections.value,
    appRss: input.appRss ?? null,
  };
}

/**
 * Build one snapshot. The only async part is the runtime (its report comes over its own socket);
 * the web process, the streams, the caches and the machine are read synchronously, and the machine
 * only on Linux, from a small procfs file the caller may already have cached.
 *
 * Returns the {@link ResourceHistoryPoint} for the same sample, so the store records history
 * without asking any source twice.
 */
export async function sampleResources(
  now: number = Date.now(),
  options: ResourceSampleOptions = {},
): Promise<ResourceSampleResult> {
  const meter = read(() => getServerMemoryReport(5_000, now));
  const report = meter.ok ? meter.value : null;
  const systemResult: ReadResult<SystemMemoryReading> = options.system === undefined
    ? await systemReadingResult()
    : options.system === null
      ? { ok: false, error: new Error("the machine read on this cadence failed") }
      : { ok: true, value: options.system };
  const systemReading = systemResult.ok ? systemResult.value : null;
  const system = systemResult.ok ? toSystemMemoryMetric(systemResult.value) : unavailableSystem(systemResult.error);
  const connections = connectionsSection(now);
  // The two runtime reads and the one ancestry scan run side by side, on the
  // sample's cadence: the memory report, the process-tree report (its own
  // bounded, read-only method), and the single `ps -ax` scan that names this
  // process's parent chain. No per-component polling and no repeated scans:
  // the store samples at most once per cadence, whatever the number of tabs.
  const [runtimeReport, processReport, psRows] = await Promise.all([
    requestRuntimeMemoryReport({
      limit: options.retentionLimit ?? 12,
      samples: options.runtimeSamples ?? 0,
    }),
    requestRuntimeProcessReport(),
    scanProcessTable(),
  ]);
  const runtime = buildRuntimeSection(runtimeReport);
  const web = webProcessMemory(report, now);
  const cpuCounters = process.cpuUsage();
  const webCpuPct = options.webCpu && now > options.webCpu.at
    ? Math.round((((cpuCounters.user - options.webCpu.user) + (cpuCounters.system - options.webCpu.system)) / ((now - options.webCpu.at) * 10)) * 10) / 10
    : null;
  const processes = buildProcessTreeSection({
    at: now,
    platform: process.platform,
    web: {
      pid: process.pid,
      ppid: process.ppid,
      uptimeMs: Math.round(process.uptime() * 1000),
      rss: report?.rss ?? null,
      heapUsed: report?.heapUsed ?? null,
      cpuPct: webCpuPct,
    },
    ancestry: psRows
      ? ancestryRows(psRows, process.pid).map((row) => ({ ...row, label: labelAncestryRow(row) }))
      : null,
    ancestryUnavailableReason: psRows === null
      ? (process.platform === "win32" ? "resources.ancestry.windows" : "resources.ancestry.failed")
      : null,
    processReport,
    counters: {
      sseConnections: connections.sseConnections.value,
      fileWatchers: connections.fileWatchers.value,
      terminals: connections.terminals.value,
      loadedSessions: runtimeReport?.sessions.loaded ?? null,
      mcpProcesses: runtimeReport?.resources.mcpProcesses ?? null,
      backgroundTaskFeeds: runtimeReport?.resources.backgroundTaskFeeds ?? null,
    },
  });
  const pressure = classifyPressure({
    web: {
      budgetMb: report?.budgetMb ?? 0,
      managedBytes: report?.managedBytes ?? 0,
      heapLimit: report?.heapLimit ?? 0,
      heapUsed: report?.heapUsed ?? 0,
      overBudget: report?.overBudget ?? false,
    },
    system: { percentUsed: system.percentUsed.value },
    sse: {
      highWaterMarkBytes: connections.sseHighWaterMarkBytes.value ?? SSE_HIGH_WATER_MARK_BYTES,
      backlogLimitBytes: connections.sseBacklogLimitBytes.value ?? resolveSseBacklogLimitBytes(),
      // A registry that threw is not "0 streams near the threshold": null means unknown, and the
      // classifier raises no band for a figure it cannot name.
      nearThreshold: connections.streamsNearThreshold.value,
      overBacklogLimit: connections.streamsOverBacklogLimit.value,
    },
    runtime: runtimeReport
      ? {
        pressureEnabled: runtimeReport.idleValve.pressureEnabled,
        pressureHighWaterBytes: runtimeReport.idleValve.pressureHighWaterBytes,
        pressureActive: runtimeReport.idleValve.pressureActive,
        heapUsed: runtimeReport.process.heapUsed,
        heapUtilization: runtimeReport.process.heapUtilization,
        replayBytes: runtimeReport.replay.bytes,
        replayMaxBytes: runtimeReport.replay.maxBytes,
        idempotencyBytes: runtimeReport.idempotency.bytes,
        idempotencyMaxBytes: runtimeReport.idempotency.maxBytes,
      }
      : null,
  });

  const snapshot: ResourceSnapshotResponse = {
    at: now,
    server: {
      pid: process.pid,
      startedAt: now - Math.round(process.uptime() * 1000),
      nodeVersion: process.version,
      uptimeMs: Math.round(process.uptime() * 1000),
    },
    system,
    web,
    runtime,
    processes,
    connections,
    caches: cachesSection(report?.buckets ?? [], report?.pressure ?? null, { meterCollected: meter.ok }),
    pressure,
    // The editor models are a *browser* registry (Monaco lives in the page), so the page reads them
    // itself. The server has no model to count, and shipping a zero from here would be a fake.
    client: { editors: true },
  };

  const point: ResourceHistoryPoint = buildHistoryPoint({
    at: now,
    report,
    runtimeReport,
    system: systemReading,
    connections,
    appRss: processes.totals.appRss.value,
  });

  return { snapshot, point, runtimeReport, webCpuSample: { at: now, user: cpuCounters.user, system: cpuCounters.system } };
}
