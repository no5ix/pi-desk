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
 * Every source is read through {@link read}: a store that throws reads as its fallback, so one
 * broken meter never fails the page — the rule `lib/debug-snapshot.ts` runs.
 */

import { countAgentEventStreams, listAgentEventStreams } from "../agent-event-stream";
import { listCachePruners } from "../cache-registry";
import { countFileWatches } from "../file-watch-registry";
import { listPageStreamQueues, listPageStreams } from "../page-stream-registry";
import { getRuntimeStatus, requestRuntimeMemoryReport } from "../runtime-client";
import { resolveSseBacklogLimitBytes, SSE_HIGH_WATER_MARK_BYTES } from "../sse-backpressure";
import { getServerMemoryReport, type DebugMemoryBucket, type DebugMemoryReport } from "../server-memory";
import { getTerminalStats } from "../terminal-manager";
import type { RuntimeMemoryReport, RuntimeMemorySample } from "../runtime-protocol.ts";
import { classifyPressure } from "./thresholds.ts";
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

/** Each source on its own: one that throws reads as its fallback, never as a failed request. */
function read<T>(source: () => T, fallback: T): T {
  try {
    return source();
  } catch {
    return fallback;
  }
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

export function connectionsSection(now: number): ConnectionsSection {
  const agentStreams = read(() => listAgentEventStreams(), []);
  const agentTotal = read(() => countAgentEventStreams(), agentStreams.length);
  const pageStreams = read(() => listPageStreams(), []);
  const pageQueues = read(() => listPageStreamQueues(), []);
  const fileWatches = read(() => countFileWatches(), 0);
  const terminals = read(
    () => getTerminalStats(now),
    { count: 0, listeners: 0, detached: 0, exited: 0, nextCleanupAt: null },
  );
  const source = "lib/agent-event-stream.ts · lib/page-stream-registry.ts";

  const queues: number[] = [];
  for (const stream of agentStreams) queues.push(stream.queuedBytes);
  for (const page of pageQueues) queues.push(page.queuedBytes);
  const queued = queues.reduce((total, bytes) => total + bytes, 0);

  const kinds: Record<string, number> = {};
  for (const stream of pageStreams) kinds[stream.kind] = (kinds[stream.kind] ?? 0) + 1;

  const highWaterMark = SSE_HIGH_WATER_MARK_BYTES;
  const backlogLimit = resolveSseBacklogLimitBytes();
  const nearThreshold = queues.filter((bytes) => bytes > highWaterMark).length;
  const overBacklogLimit = queues.filter((bytes) => bytes > backlogLimit).length;
  let droppedEvents = 0;
  for (const stream of agentStreams) droppedEvents += stream.droppedEvents;

  // Every connection of the browser's HTTP/1.1 pool, counted the way the debug panel counts it:
  // agent event streams, terminal / file-watch / app-events / git page streams.
  const sseTotal = agentTotal + terminals.listeners + fileWatches
    + (kinds["app-events"] ?? 0) + (kinds.git ?? 0);

  return {
    sseConnections: measured(sseTotal, source, "count"),
    agentEventStreams: measured(agentTotal, "lib/agent-event-stream.ts", "count"),
    pageStreams: { ...measured(pageStreams.length, "lib/page-stream-registry.ts", "count"), kinds },
    sseQueuedBytes: measured(queued, source, "bytes", "bytes each live stream is holding for a client that is not reading"),
    sseHighWaterMarkBytes: measured(highWaterMark, "lib/sse-backpressure.ts · SSE_HIGH_WATER_MARK_BYTES"),
    sseBacklogLimitBytes: measured(backlogLimit, "lib/sse-backpressure.ts · resolveSseBacklogLimitBytes()", "bytes", "past this the app closes the stream"),
    streamsNearThreshold: measured(nearThreshold, source, "count"),
    streamsOverBacklogLimit: measured(overBacklogLimit, source, "count", "streams the app closes to protect the process"),
    streamsDroppingFrames: measured(agentStreams.filter((stream) => stream.droppedEvents > 0).length, source, "count"),
    droppedEvents: measured(droppedEvents, "lib/agent-event-stream.ts", "count", "frames no client read in time"),
    fileWatchers: measured(fileWatches, "lib/file-watch-registry.ts", "count", "open watch streams; the paths each watches are not counted by that registry"),
    terminals: {
      ...measured(terminals.count, "lib/terminal-manager.ts", "count"),
      listeners: terminals.listeners,
      detached: terminals.detached,
      exited: terminals.exited,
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
export function cachesSection(buckets: DebugMemoryBucket[], pressure: DebugMemoryReport["pressure"]): CachesSection {
  const pruners = read(() => listCachePruners(), []);
  const prunable = new Set(pruners.map((pruner) => pruner.name));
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
      prunable: prunable.has(bucket.name),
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
  return {
    caches: rows,
    totalBytes: estimated
      ? estimate(total, "sum of the rows", "a mix of measured and estimated rows: bytes the app can name, not memory returned to the OS")
      : measured(total, "sum of the rows"),
    pruners: measured(pruners.length, "lib/cache-registry.ts", "count", "stores the pressure valve may release"),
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
  const state = read(() => getRuntimeStatus().state, "unknown");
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
}

export interface ResourceSampleResult {
  snapshot: ResourceSnapshotResponse;
  /** The history point for this sample, so the store never re-reads a source to record it. */
  point: ResourceHistoryPoint;
  /** The runtime's report, for a caller that wants the ring itself. */
  runtimeReport: RuntimeMemoryReport | null;
}

const SYSTEM_UNAVAILABLE = {
  total: unavailable("os.totalmem()", "bytes", "unavailable"),
  used: unavailable("os.totalmem()", "bytes", "unavailable"),
  free: unavailable("os.totalmem()", "bytes", "unavailable"),
  percentUsed: unavailable("os.totalmem()", "percent", "unavailable"),
  source: "unavailable",
} satisfies SystemMemory;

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
  const report = read(() => getServerMemoryReport(5_000, now), null);
  const systemReading = options.system === undefined
    ? await readSystemMemory().catch(() => null)
    : options.system;
  const system = systemReading ? toSystemMemoryMetric(systemReading) : SYSTEM_UNAVAILABLE;
  const connections = connectionsSection(now);
  const runtimeReport = await requestRuntimeMemoryReport({
    limit: options.retentionLimit ?? 12,
    samples: options.runtimeSamples ?? 0,
  });
  const runtime = buildRuntimeSection(runtimeReport);
  const web = webProcessMemory(report, now);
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
      nearThreshold: connections.streamsNearThreshold.value ?? 0,
      overBacklogLimit: connections.streamsOverBacklogLimit.value ?? 0,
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
    connections,
    caches: cachesSection(report?.buckets ?? [], report?.pressure ?? null),
    pressure,
    // The editor models are a *browser* registry (Monaco lives in the page), so the page reads them
    // itself. The server has no model to count, and shipping a zero from here would be a fake.
    client: { editors: true },
  };

  const point: ResourceHistoryPoint = {
    at: now,
    web: report
      ? { rss: report.rss, heapUsed: report.heapUsed, heapTotal: report.heapTotal, external: report.external }
      // A sample with no meter records the point (the chart needs the beat) with the web series
      // absent, which the client draws as a gap. `null` in the runtime field is exactly that.
      : { rss: -1, heapUsed: -1, heapTotal: -1, external: -1 },
    runtime: runtimeReport
      ? { rss: runtimeReport.process.rss, heapUsed: runtimeReport.process.heapUsed }
      : null,
    system: systemReading
      ? {
        used: systemReading.usedBytes,
        free: systemReading.availableBytes,
        total: systemReading.totalBytes,
        percentUsed: system.percentUsed.value,
      }
      : null,
    sseQueuedBytes: connections.sseQueuedBytes.value ?? 0,
    sseConnections: connections.sseConnections.value ?? 0,
  };

  return { snapshot, point, runtimeReport };
}
