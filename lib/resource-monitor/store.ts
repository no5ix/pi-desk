/**
 * The Resource dashboard's shared sample: one place that reads the meters, one cadence, one
 * bounded history.
 *
 * The dashboard polls every 15 s, and a page can be open in several tabs at once. The three rules
 * that keep that from becoming a resource problem of its own:
 *
 *  1. **One sample per cadence, whatever the number of requests.** {@link getResourceSnapshot}
 *     serves a sample fresher than the cadence from the cache, so five tabs on the page cost one
 *     read of the meters, not five — and the runtime call, the only one that crosses a process
 *     boundary, runs at most once per cadence.
 *  2. **In-flight requests join the sample running.** No request starts a second read of the same
 *     sources.
 *  3. **The history is bounded by count and span both** (`RESOURCE_HISTORY_MAX_SAMPLES`,
 *     `RESOURCE_HISTORY_MAX_SPAN_MS`), and a point is appended only when a sample is taken. It
 *     costs ~40 bytes a point and cannot grow with uptime. It is not persisted: an app restart
 *     empties it, and the chart draws the gap, because a history that survives a restart is a
 *     history that needs a store, a format, and a story about the bytes on the other side of it.
 *
 * Nothing here starts a timer. The web process's numbers come from `lib/server-memory.ts`'s sampler
 * (which the server already starts), the runtime's from the runtime's own sample ring, and this
 * store is read on demand. A dashboard that is never opened costs exactly nothing.
 */

import { getMemoryHistory } from "../server-memory";
import { sampleResources, type ResourceSampleResult } from "./sample.ts";
import { readSystemMemory, type SystemMemoryReading } from "./system-memory.ts";
import {
  RESOURCE_HISTORY_MAX_SAMPLES,
  RESOURCE_HISTORY_MAX_SPAN_MS,
  RESOURCE_SAMPLE_INTERVAL_MS,
  type ResourceHistoryPoint,
  type ResourceHistoryResponse,
  type ResourceSnapshotResponse,
} from "./protocol.ts";

interface MonitorState {
  /** The last complete snapshot, with the time it was taken. */
  snapshot: ResourceSnapshotResponse | null;
  snapshotAt: number;
  /** The runtime's report at the last sample, kept so a history read needs no new call. */
  history: ResourceHistoryPoint[];
  /** Samples dropped by the span bound. The time of the newest one dropped, for the page's note. */
  truncatedBefore: number | null;
  /** The machine reading, refreshed on the sample's cadence (a procfs read, on Linux). */
  system: SystemMemoryReading | null;
  systemAt: number;
  /** A sample in flight: every request joins it. */
  running: Promise<ResourceSampleResult> | null;
}

const STATE_KEY = Symbol.for("pi-web:resource-monitor");

function state(): MonitorState {
  const host = globalThis as typeof globalThis & { [STATE_KEY]?: MonitorState };
  const existing = host[STATE_KEY];
  if (existing) return existing;
  const created: MonitorState = {
    snapshot: null,
    snapshotAt: 0,
    history: [],
    truncatedBefore: null,
    system: null,
    systemAt: 0,
    running: null,
  };
  Object.defineProperty(host, STATE_KEY, { value: created, configurable: true, writable: true });
  return created;
}

/** The machine is read on the sample's cadence, not on every request. */
async function systemReading(now: number): Promise<SystemMemoryReading | null> {
  const current = state();
  if (current.system && now - current.systemAt < RESOURCE_SAMPLE_INTERVAL_MS) return current.system;
  const reading = await readSystemMemory().catch(() => null);
  if (reading) {
    current.system = reading;
    current.systemAt = now;
  }
  return reading;
}

function pushPoint(point: ResourceHistoryPoint, now: number): void {
  const current = state();
  current.history.push(point);
  // Count first, then span: the count is the hard bound, the span is the window's promise.
  while (current.history.length > RESOURCE_HISTORY_MAX_SAMPLES) {
    const dropped = current.history.shift();
    if (dropped) current.truncatedBefore = dropped.at;
  }
  const oldest = current.history[0];
  if (oldest && now - oldest.at > RESOURCE_HISTORY_MAX_SPAN_MS) {
    while (current.history.length > 2 && now - current.history[0].at > RESOURCE_HISTORY_MAX_SPAN_MS) {
      const dropped = current.history.shift();
      if (dropped) current.truncatedBefore = dropped.at;
    }
  }
}

/**
 * Record one point in the ring. Exported as the ring's only door: the sample path calls it with the
 * point it built, and a test can fill the ring to prove the bounds without sampling 240 times.
 */
export function pushResourceHistoryPoint(point: ResourceHistoryPoint, now: number = point.at): void {
  pushPoint(point, now);
}

/**
 * A snapshot, fresh by the cadence. `force` samples now (a page's first open wants a number this
 * second, not one the last sampler left).
 *
 * The sample's own failure is not a 500: the meters are read through `read()` in sample.ts, so the
 * worst answer is a snapshot whose sections are `unavailable`, which is the page's healthy state for
 * a runtime that is not running.
 */
export async function getResourceSnapshot(options: { force?: boolean; now?: number } = {}): Promise<ResourceSnapshotResponse> {
  const current = state();
  const now = options.now ?? Date.now();
  if (!options.force && current.snapshot && now - current.snapshotAt < RESOURCE_SAMPLE_INTERVAL_MS) {
    return current.snapshot;
  }
  if (current.running) {
    const running = current.running;
    const result = await running;
    return result.snapshot;
  }
  const system = await systemReading(now);
  const run = sampleResources(now, {
    // An hour of the runtime's own ring at its own beat, and a dozen rows for the section that
    // names which sessions are holding the runtime's heap.
    runtimeSamples: RESOURCE_HISTORY_MAX_SAMPLES,
    retentionLimit: 12,
    system,
  });
  current.running = run;
  try {
    const result = await run;
    current.snapshot = result.snapshot;
    current.snapshotAt = result.snapshot.at;
    pushPoint(result.point, result.snapshot.at);
    return result.snapshot;
  } finally {
    if (current.running === run) current.running = null;
  }
}

/** The last snapshot without sampling: a cheap read for a caller that only wants what is known. */
export function getCachedResourceSnapshot(): ResourceSnapshotResponse | null {
  return state().snapshot;
}

/**
 * The history, oldest first: the web process's ring (the server-memory sampler, up to an hour)
 * merged with the dashboard's own points, which are the only source for the runtime, SSE and
 * system series.
 *
 * The merge is by timestamp because the two rings tick on different beats: the web sampler runs at
 * `MEMORY_SAMPLE_INTERVAL_MS` (30 s) and the dashboard samples at 15 s. A chart point is the
 * dashboard's point; the web series is filled from the server ring at the nearest sample at or
 * before it, and a web-only stretch (the page closed, the sampler kept running) still draws.
 */
export function getResourceHistory(options: { limit?: number; sinceAt?: number } = {}): ResourceHistoryResponse {
  const current = state();
  const now = Date.now();
  const limit = Math.max(0, Math.min(options.limit ?? RESOURCE_HISTORY_MAX_SAMPLES, RESOURCE_HISTORY_MAX_SAMPLES));
  const floor = options.sinceAt ?? now - RESOURCE_HISTORY_MAX_SPAN_MS;
  // Keyed by timestamp: the dashboard's own point for the same instant wins, because it carries
  // the runtime, SSE and system series the sampler's ring cannot know.
  const byTime = new Map<number, ResourceHistoryPoint>();
  for (const point of getMemoryHistory(RESOURCE_HISTORY_MAX_SAMPLES)) {
    if (point.at < floor) continue;
    byTime.set(point.at, {
      at: point.at,
      web: { rss: point.rss, heapUsed: point.heapUsed, heapTotal: point.heapTotal, external: point.external },
      runtime: null,
      system: null,
      sseQueuedBytes: 0,
      sseConnections: 0,
    });
  }
  for (const point of current.history) {
    if (point.at < floor) continue;
    const existing = byTime.get(point.at);
    byTime.set(point.at, { ...point, web: point.web ?? existing?.web ?? null });
  }
  const merged = [...byTime.values()].sort((a, b) => a.at - b.at);
  return {
    at: now,
    intervalMs: RESOURCE_SAMPLE_INTERVAL_MS,
    maxSamples: RESOURCE_HISTORY_MAX_SAMPLES,
    maxSpanMs: RESOURCE_HISTORY_MAX_SPAN_MS,
    pid: process.pid,
    startedAt: now - Math.round(process.uptime() * 1000),
    points: merged.slice(Math.max(0, merged.length - limit)),
    truncatedBefore: current.truncatedBefore,
  };
}

/** A test's reset: history and cache emptied, no timer to stop (there is none). */
export function resetResourceMonitor(): void {
  const current = state();
  current.snapshot = null;
  current.snapshotAt = 0;
  current.history = [];
  current.truncatedBefore = null;
  current.system = null;
  current.systemAt = 0;
  current.running = null;
}

/** The store's live bounds, for the page's footnote and the test. */
export function getResourceMonitorLimits(): { intervalMs: number; maxSamples: number; maxSpanMs: number; points: number } {
  const current = state();
  return {
    intervalMs: RESOURCE_SAMPLE_INTERVAL_MS,
    maxSamples: RESOURCE_HISTORY_MAX_SAMPLES,
    maxSpanMs: RESOURCE_HISTORY_MAX_SPAN_MS,
    points: current.history.length,
  };
}
