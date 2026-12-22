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
 *     `RESOURCE_HISTORY_MAX_SPAN_MS`), and a point is appended only when a sample is taken. 15 s
 *     samples kept for six hours is 1,440 points and ~220 KB, and it cannot grow with uptime. A
 *     **response** is bounded separately (`RESOURCE_HISTORY_MAX_POINTS` = 360): a window wider than
 *     the cadence is downsampled to one point a bucket, so a 6-hour chart costs the page a few dozen
 *     KB and never the whole ring. The history is not persisted: an app restart empties it, and the
 *     chart draws the gap, because a history that survives a restart is a history that needs a
 *     store, a format, and a story about the bytes on the other side of it.
 *
 * Nothing here starts a timer. The web process's numbers come from `lib/server-memory.ts`'s sampler
 * (which the server already starts), the runtime's from the runtime's own sample ring, and this
 * store is read on demand. A dashboard that is never opened costs exactly nothing.
 */

import { getMemoryHistory, MEMORY_SAMPLE_INTERVAL_MS } from "../server-memory";
import { sampleResources, type ResourceSampleResult } from "./sample.ts";
import { readSystemMemory, type SystemMemoryReading } from "./system-memory.ts";
import {
  RESOURCE_HISTORY_MAX_POINTS,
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
  /**
   * The last sample's cumulative `process.cpuUsage()` counters. The web CPU
   * percent is the delta between two samples, so the store keeps the previous
   * pair; the web process's pid is part of the key, because a restarted web
   * process starts a fresh counter series and the pair from the old process
   * must never pair with a sample from the new one.
   */
  webCpu: { pid: number; at: number; user: number; system: number } | null;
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
    webCpu: null,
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
  // The web CPU delta baseline belongs to one web process: after a restart the
  // cumulative counters start over, so a pair from the old process is not fed
  // to the new one — the first sample of a new process answers null CPU.
  const cpuBaseline = current.webCpu && current.webCpu.pid === process.pid
    ? { at: current.webCpu.at, user: current.webCpu.user, system: current.webCpu.system }
    : null;
  const run = sampleResources(now, {
    // The retention rows name which sessions hold the runtime's heap. The runtime's **own** sample
    // ring is not asked for: this store keeps the dashboard's history, and the page charts that, so
    // shipping the runtime's 48-hour ring inside every snapshot would put a few hundred KB of
    // duplicate history on the wire every 15 s for a card that only prints the ring's size.
    runtimeSamples: 0,
    retentionLimit: 12,
    system,
    webCpu: cpuBaseline,
  });
  current.running = run;
  try {
    const result = await run;
    current.snapshot = result.snapshot;
    current.snapshotAt = result.snapshot.at;
    current.webCpu = { pid: process.pid, at: result.webCpuSample.at, user: result.webCpuSample.user, system: result.webCpuSample.system };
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
 * Keep at most `limit` points, spread evenly over the window: equal-width buckets, and the newest
 * sample of each bucket wins. A bucket with no sample stays absent — downsampling never fills a hole,
 * so the chart still breaks where the data is missing — and the newest point of the window always
 * survives, so a live chart never ends on a sample from an earlier bucket.
 *
 * Two rings are merged into one series, and they are not equals. The dashboard's own points carry the
 * runtime, machine and SSE series; the web sampler's points carry the web counters and nothing else.
 * If the newest sample in a bucket won outright, the 30 s sampler (twice the dashboard's cadence)
 * would take most buckets of a six-hour window and blank the runtime series, so a bucket prefers the
 * dashboard's point and takes the web figure from the sampler's point when the dashboard's was
 * missing. One point per bucket, every series as full as the two rings together can make it.
 *
 * Exported as the rule's own door, the way `pushResourceHistoryPoint` is the ring's: the two rings are
 * filled by two different processes' beats, so a test that wants a sample in one ring and not the
 * other asks this rule directly instead of sampling the meters for six hours.
 */
export function downsampleResourceHistory(points: ResourceHistoryPoint[], limit: number, ownTimes: Set<number>): ResourceHistoryPoint[] {
  if (points.length <= limit) return points;
  const first = points[0].at;
  const last = points[points.length - 1].at;
  const step = Math.max(1, (last - first) / limit);
  const own: (ResourceHistoryPoint | undefined)[] = new Array(limit).fill(undefined);
  const webOnly: (ResourceHistoryPoint | undefined)[] = new Array(limit).fill(undefined);
  for (const point of points) {
    const index = Math.min(limit - 1, Math.floor((point.at - first) / step));
    if (ownTimes.has(point.at)) own[index] = point;
    else webOnly[index] = point;
  }
  const out: ResourceHistoryPoint[] = [];
  for (let index = 0; index < limit; index += 1) {
    const primary = own[index];
    const secondary = webOnly[index];
    if (primary && secondary) out.push({ ...secondary, ...primary, web: primary.web ?? secondary.web });
    else if (primary) out.push(primary);
    else if (secondary) out.push(secondary);
  }
  return out;
}

/**
 * The history, oldest first: the web process's ring (the server-memory sampler, six hours at 30 s)
 * merged with the dashboard's own points, which are the only source for the runtime, SSE and
 * system series.
 *
 * The merge is by timestamp because the two rings tick on different beats: the web sampler runs at
 * `MEMORY_SAMPLE_INTERVAL_MS` (30 s) and the dashboard samples at 15 s. A chart point is the
 * dashboard's point; the web series is filled from the server ring at the same instant, and a
 * web-only stretch (the page closed, the sampler kept running) still draws.
 *
 * A **window** is what the caller asks for (`windowMs`, `limit`), and the response never carries
 * more than `RESOURCE_HISTORY_MAX_POINTS`: a range wider than the cadence is served by bucketed
 * downsampling, and the sampler's ring is read with the same bound so a 15-minute chart never copies
 * 720 samples out of it. `windowMs`, `resolutionMs` and `oldestAt` are what the page prints as
 * "history began at …", so a range that reaches back further than the data says so out loud.
 */
export function getResourceHistory(options: { limit?: number; sinceAt?: number; windowMs?: number } = {}): ResourceHistoryResponse {
  const current = state();
  const now = Date.now();
  const windowMs = Math.max(
    RESOURCE_SAMPLE_INTERVAL_MS,
    Math.min(options.windowMs ?? RESOURCE_HISTORY_MAX_SPAN_MS, RESOURCE_HISTORY_MAX_SPAN_MS),
  );
  const maxPoints = Math.max(2, Math.min(options.limit ?? RESOURCE_HISTORY_MAX_POINTS, RESOURCE_HISTORY_MAX_POINTS));
  const floor = options.sinceAt ?? now - windowMs;
  // The sampler's ring is read with the bound the window needs, not the ring's whole depth.
  const webLimit = Math.min(RESOURCE_HISTORY_MAX_SAMPLES, Math.ceil(windowMs / MEMORY_SAMPLE_INTERVAL_MS) + 1);
  // Keyed by timestamp: the dashboard's own point for the same instant wins, because it carries
  // the runtime, SSE and system series the sampler's ring cannot know.
  const byTime = new Map<number, ResourceHistoryPoint>();
  for (const point of getMemoryHistory(webLimit)) {
    if (point.at < floor) continue;
    byTime.set(point.at, {
      at: point.at,
      web: { rss: point.rss, heapUsed: point.heapUsed, heapTotal: point.heapTotal, external: point.external },
      // The sampler knows nothing about these series: null is "not sampled here", not "zero".
      runtime: null,
      system: null,
      sseQueuedBytes: null,
      sseConnections: null,
      appRss: null,
    });
  }
  for (const point of current.history) {
    if (point.at < floor) continue;
    const existing = byTime.get(point.at);
    byTime.set(point.at, { ...point, web: point.web ?? existing?.web ?? null });
  }
  const merged = [...byTime.values()].sort((a, b) => a.at - b.at);
  // The timestamps the dashboard sampled itself, so downsampling knows which points carry the
  // runtime, machine and SSE series and which carry only the web counters.
  const ownTimes = new Set<number>(current.history.map((point) => point.at));
  const points = downsampleResourceHistory(merged, maxPoints, ownTimes);
  const span = points.length > 1 ? points[points.length - 1].at - points[0].at : 0;
  return {
    at: now,
    intervalMs: RESOURCE_SAMPLE_INTERVAL_MS,
    maxSamples: RESOURCE_HISTORY_MAX_POINTS,
    maxSpanMs: RESOURCE_HISTORY_MAX_SPAN_MS,
    pid: process.pid,
    startedAt: now - Math.round(process.uptime() * 1000),
    points,
    windowMs,
    resolutionMs: points.length > 1
      ? Math.max(RESOURCE_SAMPLE_INTERVAL_MS, Math.round(span / (points.length - 1)))
      : RESOURCE_SAMPLE_INTERVAL_MS,
    oldestAt: points[0]?.at ?? null,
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
  current.webCpu = null;
  current.running = null;
}

/** The store's live bounds, for the page's footnote and the test. */
export function getResourceMonitorLimits(): { intervalMs: number; maxSamples: number; maxPoints: number; maxSpanMs: number; points: number } {
  const current = state();
  return {
    intervalMs: RESOURCE_SAMPLE_INTERVAL_MS,
    maxSamples: RESOURCE_HISTORY_MAX_SAMPLES,
    maxPoints: RESOURCE_HISTORY_MAX_POINTS,
    maxSpanMs: RESOURCE_HISTORY_MAX_SPAN_MS,
    points: current.history.length,
  };
}
