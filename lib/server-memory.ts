// What this process is holding, and the number at which that is too much.
//
// There are two processes and two heaps, and the report says so. The loaded
// transcripts, the MCP children and every running generation live in the Pi SDK
// runtime; what this process holds is its module graph (the SDK included), its
// read-only session views, its caches, and the SSE backlogs of the pages that are
// open. Every long-lived store here lives on `globalThis` on purpose (hot reload
// in dev and a session's idle eviction must not lose a scan, a queue, or an
// index), and that is a design with no built-in accounting: 10 GB of RSS told the
// operator that something was wrong and nothing at all about what, or where. This
// module is the accounting — a cheap synchronous sample of this process, of the
// runtime's own report, and of each store that can grow, so a number in a report
// maps to a named bucket and to the process that owns it, so the pressure valve
// that releases them has something to measure, and so the morning after an
// overnight OOM has a peak, a slope, and a log line to start from.
//
// Every bucket is read from the store that owns it, on the request path, with no
// import of that store's module if it was never loaded. Byte figures are the
// bytes the store can name (a session file's size, a string's length, a queued
// SSE backlog) — a proxy for retained heap, not a measurement of it: the
// measured ratio for a parsed transcript is roughly the file's own size
// (docs/agents/fork-sessions.md, lib/session-reader.ts's cache comment). A bucket
// that stopped at a walk bound says so with `partial: true`, so a floor never
// reads as an exact figure.

import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { getHeapStatistics } from "node:v8";
import { getRuntimeDiagnostics, getRuntimeStatus, requestIdleSessionCapSweep, runtimeMirrorBytes, runtimeMirrorCount, runtimeMirrorReleasableBytes } from "./runtime-client";
import { listAgentEventStreams } from "./agent-event-stream";
import { listPageStreamQueues } from "./page-stream-registry";

export interface DebugMemoryBucket {
  /** Stable dotted name: `sessions.live`, `caches.sessionManager`, `streams.queued`. */
  name: string;
  count: number;
  /** Bytes the store can name. 0 when the store is not loaded at all. */
  bytes: number;
  /** The walk stopped at a bound, so `bytes` is a floor. */
  partial?: boolean;
  note?: string;
}

/**
 * One sample of the ring. Every field is a counter the process already holds, so
 * a sample costs no traversal; the ring is bounded so the report cannot grow with
 * the process's age (the runtime's `interrupted` list is the same rule).
 */
export interface DebugMemorySample {
  at: number;
  rss: number;
  heapUsed: number;
  heapTotal: number;
  external: number;
  arrayBuffers: number;
  managedBytes: number;
  /** The Pi SDK runtime's resident size at the same moment; 0 when it is not running. */
  runtimeRss: number;
}

/**
 * The high-water marks since the process started. An overnight OOM is read the
 * morning after, and the only number that survives is the peak: a process that
 * peaks at 1.9 GB and settles at 200 MB has a spike, and a process whose peak
 * advances every hour has a leak. `at` names when the managed peak happened, so
 * the report can be lined up against the app's own log.
 */
export interface DebugMemoryPeaks {
  /** When the largest `managedBytes` was seen. */
  at: number;
  rss: number;
  heapUsed: number;
  heapTotal: number;
  external: number;
  arrayBuffers: number;
  managedBytes: number;
}

/**
 * The slope of the managed footprint over the recent window. A gradual leak and a
 * temporary spike are the two things a single sample can never tell apart, and a
 * least-squares slope over the ring is the cheapest thing that can: it ignores one
 * large request that the next sample gives back, and it does not miss a store that
 * grows 1 MB a minute.
 */
export interface DebugMemoryTrend {
  /** The window the slope was measured over. */
  windowMs: number;
  samples: number;
  spanMs: number;
  firstManagedBytes: number;
  lastManagedBytes: number;
  deltaBytes: number;
  bytesPerMinute: number;
  direction: "rising" | "flat" | "falling" | "unknown";
  /** How long the tail of the ring has been growing, with no sample giving bytes back. */
  risingMs: number;
  /**
   * The **recent** window (≤ 90 s): the step and the rate of the last few seconds, on
   * which the `spike` trigger runs. A 10-minute least-squares slope is the right answer
   * for a store that grows and the wrong answer for a 500 MB upload — measured: +245 MB
   * in 8 s printed `2 MB/min` — so the report shows both, and a caller can see that the
   * process is quiet over ten minutes and in trouble right now. Optional so a fixture
   * that predates the trigger keeps working; a missing value is read as no recent step.
   */
  recentSpanMs?: number;
  recentDeltaBytes?: number;
  recentBytesPerMinute?: number;
}

/** Which process a number belongs to. The web server and the Pi SDK runtime are two heaps. */
export interface DebugProcessIdentity {
  pid: number;
  role: "web";
  node: string;
  startedAt: number;
  uptimeMs: number;
  /** `--max-old-space-size` in force (bin/server-flags.js sets it; Next's dev default is half of RAM). */
  heapLimit: number;
}

/**
 * The other process, read from the runtime's own status. The loaded transcripts, the
 * MCP children and every running generation live there, and a web restart leaves them
 * running: a memory report that showed only this process would read as "nothing is
 * loaded" while the runtime held a dozen sessions.
 */
export interface DebugRuntimeMemory {
  pid: number | null;
  connected: boolean;
  rss: number;
  heapUsed: number;
  heapTotal: number;
  external: number;
  arrayBuffers: number;
  sessions: number;
  mcpProcesses: number;
}

export interface DebugPageMemory {
  sessionId: string;
  at: number;
  /** Chrome's `performance.memory` used heap; null where the browser reports none. */
  jsHeapBytes: number | null;
  domNodes: number;
  /** The page's own counters: loaded messages, rendered rows, queued prompts. */
  messages: number;
  renderedRows: number;
  queuedPrompts: number;
}

export interface DebugMemoryReport {
  at: number;
  /**
   * Process resident memory, the number Activity Monitor shows. Reported, never
   * a trigger: on macOS it includes the read-only library mappings (the dyld
   * shared cache alone measures in gigabytes, resident), and in dev the
   * Turbopack module graph is mmap'd too. Measured on a dev server holding
   * 0.55 GB of JS and external stores: RSS 2.9 GB, physical footprint 1.1 GB.
   * A valve built on RSS fires every minute on a healthy process and releases
   * the 1 MB it can find.
   */
  rss: number;
  heapTotal: number;
  heapUsed: number;
  external: number;
  arrayBuffers: number;
  /**
   * What the pressure valve can act on: the V8 heap it collects and the external
   * stores bound to JS objects. This is the number the budget is compared to.
   * `arrayBuffers` is reported inside `external` by Node, and the max is taken so
   * a runtime that reports them apart still counts them once.
   *
   * Read it as the process's *committed* footprint, not as live data: `heapTotal`
   * is the committed heap, which includes the free space inside it, so a number
   * here is what the valve is allowed to shrink (by releasing stores and, with
   * `--expose-gc`, by collecting) — never a count of reachable objects. That is
   * also why it is not comparable with `heapUsed`: a process at
   * `heapUsed 200 / heapTotal 900` has 700 MB of committed heap V8 has not
   * handed back, and the valve acting on 900 is correct only for the
   * near-heap-limit trigger, where committed pages are exactly the problem.
   */
  managedBytes: number;
  /** V8's old-space ceiling in force — bin/server-flags.js sets it; otherwise Next's (dev: half of RAM) or V8's default. */
  heapLimit: number;
  /** The pressure threshold in MB, `PI_WEB_MEMORY_BUDGET_MB`, against `managedBytes`. 0: the valve is off. */
  budgetMb: number;
  overBudget: boolean;
  /** True when `global.gc()` exists (a dev server started with `--expose-gc`). */
  gcAvailable: boolean;
  /** Set only by `?memory=1&gc=1`: whether a collection ran for this report. */
  gcRequested?: boolean;
  lastGcAt: number | null;
  /** The high-water RSS since the process started. */
  peakRss: number;
  /** Every high-water mark, and when the managed peak happened. */
  peaks: DebugMemoryPeaks;
  /** `managedBytes / heapLimit`, 0-1: the axis the near-heap-limit trigger reads. */
  pressureRatio: number;
  /** The triggers that apply to this sample: `over-budget`, `near-heap-limit`, `rising`. */
  pressureReasons: string[];
  /** The trend that makes a leak distinguishable from a spike. */
  trend: DebugMemoryTrend;
  /** This process. */
  process: DebugProcessIdentity;
  /** The Pi SDK runtime process, from its own status report. */
  runtime: DebugRuntimeMemory;
  samples: number;
  /** The bounded ring of recent samples, oldest first. */
  history: DebugMemorySample[];
  buckets: DebugMemoryBucket[];
  pages: DebugPageMemory[];
  /** The last pressure valve run, or null when nothing has been released. */
  pressure: DebugPressureState | null;
}

export interface DebugPressureAction {
  name: string;
  bytesFreed: number;
}

export interface DebugPressureState {
  at: number;
  /** What asked for it: `over-budget`, `near-heap-limit`, `rising`, `requested`. */
  reason: string;
  /** Every trigger that applied when the run started, in the order it was tested. */
  reasons: string[];
  actions: DebugPressureAction[];
  /** The sum of what each action reported. A proxy: pruners name the bytes they can name. */
  freedBytes: number;
  /**
   * The honest number: this process's `managedBytes` measured before the run and
   * again after the collection. It is smaller than `freedBytes` when a pruner's
   * proxy over-counts a store, and larger when releasing one store lets V8 hand
   * back pages somewhere else. V8 returns committed pages on a collection, so a
   * run without `--expose-gc` legitimately reports a small figure here: the bytes
   * are unreachable, not yet uncommitted.
   */
  observedFreedBytes: number;
  managedBytesBefore: number;
  managedBytesAfter: number;
  durationMs: number;
  /** Runs in a row that gave the process back under `MIN_USEFUL_RELEASE_BYTES`. */
  ineffectiveStreak: number;
  /** True when `global.gc()` ran (the process has `--expose-gc`). */
  collected: boolean;
}

/**
 * PI_WEB_MEMORY_BUDGET_MB: the managed memory (the V8 heap plus the external
 * stores bound to JS — what releasing and collecting can act on) above which the
 * server starts releasing what it is holding. Unset is 1024, `0` switches the
 * valve off, and the value is clamped to a range that is a budget and not a joke.
 * It is deliberately measured against the heap and not RSS: RSS counts the
 * read-only library mappings and mmap'd module graphs the valve has no power over
 * (see DebugMemoryReport.rss), so an RSS budget made a healthy dev server look
 * over budget from the minute it started.
 */
export const DEFAULT_MEMORY_BUDGET_MB = 1024;
const MIN_MEMORY_BUDGET_MB = 256;
const MAX_MEMORY_BUDGET_MB = 32 * 1024;

export function resolveMemoryBudgetMb(rawValue: string | undefined = process.env.PI_WEB_MEMORY_BUDGET_MB): number {
  const raw = (rawValue ?? "").trim();
  if (raw === "") return DEFAULT_MEMORY_BUDGET_MB;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_MEMORY_BUDGET_MB;
  if (parsed === 0) return 0;
  return Math.min(MAX_MEMORY_BUDGET_MB, Math.max(MIN_MEMORY_BUDGET_MB, Math.round(parsed)));
}

const MB = 1024 * 1024;

function asMap(value: unknown): Map<unknown, unknown> | null {
  return value instanceof Map ? value as Map<unknown, unknown> : null;
}

function byteLengthOf(value: unknown): number {
  return typeof value === "string" ? value.length : 0;
}

function sumStringLengths(values: Iterable<unknown>): number {
  let bytes = 0;
  for (const value of values) bytes += byteLengthOf(value);
  return bytes;
}

/**
 * The wrappers: the session files they hold, summed. This is the bucket the
 * whole task is about — the transcript is the payload, and a loaded wrapper
 * keeps all of it (node_modules/@earendil-works/pi-coding-agent/dist/core/
 * session-manager.js's `fileEntries`).
 */
function liveSessionBucket(): DebugMemoryBucket {
  // The loaded transcripts are not in this process. They live in the Pi SDK runtime, and the only
  // honest figure the web process can show is what the runtime reports: how many sessions it holds
  // and its own resident size, which is where those transcripts actually sit (`runtimeBucket`).
  // Reading a registry off `globalThis` here would report zero and read as "nothing loaded" while
  // the runtime held a dozen sessions with tool calls running.
  const diagnostics = getRuntimeStatus().runtime;
  return {
    name: "sessions.live (runtime)",
    count: diagnostics?.sessions?.total ?? 0,
    bytes: diagnostics?.memory.rss ?? 0,
  };
}

/**
 * The web process's own copy of runtime state: one mirror per session it has ever opened,
 * each keeping an event buffer (the replay window for a page that reopens) plus the last
 * streamed-message copy.
 *
 * Its own bucket, deliberately not folded into `sessions.live (runtime)`: that one is the
 * **runtime's** RSS, and folding the web's mirrors into it is how the largest store this
 * process keeps read as ~0 in its own report while every session's event feed accumulated
 * in it. `releasable` is what pressure can take back (a mirror with a live stream is never
 * touched).
 */
function runtimeMirrorBucket(): DebugMemoryBucket {
  return {
    name: "sessions.mirrors (web)",
    count: runtimeMirrorCount(),
    bytes: runtimeMirrorBytes(),
    note: `web-heap mirror buffers + streamed-message copies; ${runtimeMirrorReleasableBytes()} releasable under pressure`,
  };
}

/** The read-only SessionManager cache: it already knows each entry's on-disk size. */function sessionManagerCacheBucket(): DebugMemoryBucket {
  const cache = asMap((globalThis as Record<PropertyKey, unknown>).__piSmCache);
  if (!cache) return { name: "caches.sessionManager", count: 0, bytes: 0 };
  let bytes = 0;
  for (const entry of cache.values()) bytes += Number((entry as { bytes?: unknown })?.bytes) || 0;
  return { name: "caches.sessionManager", count: cache.size, bytes, note: "slimmed view; bytes are the file size they were measured at" };
}

function sessionListBucket(): DebugMemoryBucket {
  const cache = (globalThis as Record<PropertyKey, unknown>).__piSessionListCache as
    { data?: unknown[]; ts?: number } | undefined;
  const rows = Array.isArray(cache?.data) ? cache.data.length : 0;
  // A row is metadata plus a clipped first message; counted, not weighed.
  return { name: "caches.sessionList", count: rows, bytes: rows * 1024, note: "bytes estimated at 1 KiB per row" };
}

/** Every prompt of every session the calendar read, keyed by file. */
function promptCacheBucket(): DebugMemoryBucket {
  const cache = asMap((globalThis as Record<PropertyKey, unknown>).__piSessionPromptCache);
  if (!cache) return { name: "caches.prompts", count: 0, bytes: 0 };
  let bytes = 0;
  for (const entry of cache.values()) {
    const prompts = (entry as { prompts?: unknown })?.prompts;
    if (!Array.isArray(prompts)) continue;
    for (const prompt of prompts) {
      if (typeof prompt !== "object" || prompt === null) continue;
      const record = prompt as Record<string, unknown>;
      bytes += byteLengthOf(record.text) + byteLengthOf(record.reply);
    }
  }
  return { name: "caches.prompts", count: cache.size, bytes };
}

/**
 * The artifact index: every version of every artifact, with its full text, and
 * persisted to disk. Walking all of it every sample is the point (it is the
 * store that grows without bound), so the walk is bounded and says so.
 */
function artifactIndexBucket(): DebugMemoryBucket {
  const index = asMap((globalThis as Record<PropertyKey, unknown>).__piWebArtifactIndex);
  if (!index) return { name: "caches.artifactIndex", count: 0, bytes: 0 };
  let versions = 0;
  let bytes = 0;
  let scanned = 0;
  for (const file of index.values()) {
    if (scanned++ >= 400) {
      return { name: "caches.artifactIndex", count: index.size, bytes, partial: true, note: `${versions} artifact versions in the first ${scanned} files` };
    }
    const artifacts = (file as { artifacts?: unknown })?.artifacts;
    if (!Array.isArray(artifacts)) continue;
    for (const artifact of artifacts) {
      const list = (artifact as { versions?: unknown })?.versions;
      if (!Array.isArray(list)) continue;
      for (const version of list) {
        versions += 1;
        bytes += byteLengthOf((version as { content?: unknown })?.content);
      }
    }
  }
  return { name: "caches.artifactIndex", count: index.size, bytes, note: `${versions} artifact versions` };
}

/** The @-menu file listings: up to 200 000 paths per project, 20 projects. */
function fileIndexBucket(): DebugMemoryBucket {
  const cache = asMap((globalThis as Record<PropertyKey, unknown>).__piFileIndexCache);
  if (!cache) return { name: "caches.fileIndex", count: 0, bytes: 0 };
  let paths = 0;
  for (const entry of cache.values()) {
    const files = (entry as { listing?: { files?: unknown } })?.listing?.files;
    if (Array.isArray(files)) paths += files.length;
  }
  return { name: "caches.fileIndex", count: cache.size, bytes: paths * 64, note: `${paths} paths, bytes estimated at 64 B each` };
}

function composerQueueBucket(): DebugMemoryBucket {
  const queues = asMap((globalThis as Record<PropertyKey, unknown>).__piComposerQueues);
  if (!queues) return { name: "queues.composer", count: 0, bytes: 0 };
  let items = 0;
  let bytes = 0;
  for (const state of queues.values()) {
    const list = (state as { items?: unknown })?.items;
    if (!Array.isArray(list)) continue;
    items += list.length;
    for (const item of list) {
      const record = item as Record<string, unknown>;
      bytes += byteLengthOf(record.text ?? record.message);
      if (Array.isArray(record.images)) bytes += sumStringLengths(record.images.map((image) => (image as { data?: unknown })?.data));
    }
  }
  // The Map keeps an entry per session that ever queued a prompt; the items are
  // what cost anything, and an attached image is base64.
  return { name: "queues.composer", count: queues.size, bytes, note: `${items} queued prompts` };
}

function terminalBucket(): DebugMemoryBucket {
  const terminals = asMap((globalThis as Record<PropertyKey, unknown>).__piWebTerminals);
  if (!terminals) return { name: "terminals", count: 0, bytes: 0 };
  let bytes = 0;
  let exited = 0;
  for (const record of terminals.values()) {
    const entry = record as { backlog?: unknown; exited?: unknown };
    bytes += byteLengthOf(entry?.backlog);
    if (entry?.exited === true) exited += 1;
  }
  return { name: "terminals", count: terminals.size, bytes, note: `${exited} exited shells kept in the registry` };
}

function streamBucket(): DebugMemoryBucket {
  // The agent event streams meter themselves; the page streams (app-events, file
  // and Git watches, a terminal) hand their queue over through the page-stream
  // registry. Every one of them is an SSE backlog of ArrayBuffers, and a bucket
  // that counted only the agent streams reported 0 bytes while the others grew.
  const streams = listAgentEventStreams();
  const pages = listPageStreamQueues();
  let bytes = 0;
  for (const stream of streams) bytes += stream.queuedBytes;
  for (const page of pages) bytes += page.queuedBytes;
  return { name: "streams.queued", count: streams.length + pages.length, bytes, note: "SSE backlogs awaiting a slow client" };
}

function mcpBucket(): DebugMemoryBucket {
  // A connected stdio MCP server is a child of the runtime process, not of this one: it is the
  // runtime that owns the MCP host, and a web restart leaves those children running. The count the
  // page can show is the runtime's.
  const diagnostics = getRuntimeStatus().runtime;
  return {
    name: "mcp.servers (runtime)",
    count: diagnostics?.mcpProcesses ?? 0,
    bytes: 0,
  };
}

/** Every bucket, in the order that answers "where is it". */
function collectBuckets(): DebugMemoryBucket[] {
  return [
    liveSessionBucket(),
    runtimeMirrorBucket(),
    sessionManagerCacheBucket(),
    streamBucket(),
    mcpBucket(),
    artifactIndexBucket(),
    fileIndexBucket(),
    promptCacheBucket(),
    sessionListBucket(),
    composerQueueBucket(),
    terminalBucket(),
  ];
}

/** A page's own numbers, sent with the lease renewal (every 30 s, per selected session). */
const pageMemory = new Map<string, DebugPageMemory>();
const PAGE_MEMORY_LIMIT = 24;

export function recordPageMemory(sample: DebugPageMemory): void {
  if (!sample?.sessionId) return;
  pageMemory.delete(sample.sessionId);
  pageMemory.set(sample.sessionId, sample);
  while (pageMemory.size > PAGE_MEMORY_LIMIT) {
    const oldest = pageMemory.keys().next();
    if (oldest.done) break;
    pageMemory.delete(oldest.value);
  }
}

export function listPageMemory(): DebugPageMemory[] {
  return [...pageMemory.values()];
}

/** `global.gc()` exists only behind `--expose-gc`; asking for one is a dev affordance. */
export function collectGarbage(): boolean {
  const gc = (globalThis as { gc?: () => void }).gc;
  if (typeof gc !== "function") return false;
  gc();
  return true;
}

const serverStartedAt = Date.now();
let lastReport: DebugMemoryReport | null = null;
let samples = 0;
let lastGcAt: number | null = null;
let lastValve: DebugPressureState | null = null;

// ---------------------------------------------------------------------------
// The ring, the peaks and the trend
//
// The overnight OOM is read the morning after, and a single number answers
// nothing: 1.9 GB at 3 a.m. is a spike if it settles at 200 MB and a leak if the
// peak advances every hour. So the meter keeps a bounded ring, the high-water
// marks, and a slope. All three are cheap by construction:
//
//   - the ring holds `HISTORY_LIMIT` fixed-shape rows (eight numbers), so its own
//     cost is a few tens of kilobytes and it never grows with the process's age;
//   - the peaks are eight numbers updated in place;
//   - the trend is a least-squares fit over the rows of one window, which is
//     under a hundred iterations — no heap traversal, no snapshot, no profiling.
//
// A least-squares slope (not first-versus-last) is the point: one 40 MB upload
// that the next sample gives back must not read as a leak, and a store growing
// 1 MB a minute must not read as noise.
// ---------------------------------------------------------------------------

/** 240 rows: two hours at the idle 30 s beat, twenty minutes at the fast 5 s beat. */
export const HISTORY_LIMIT = 240;
const history: DebugMemorySample[] = [];
const peaks: DebugMemoryPeaks = {
  at: 0,
  rss: 0,
  heapUsed: 0,
  heapTotal: 0,
  external: 0,
  arrayBuffers: 0,
  managedBytes: 0,
};

/** The window the slope is measured over, and the least that makes it a slope. */
const TREND_WINDOW_MS = 10 * 60_000;
const TREND_MIN_SAMPLES = 4;
/**
 * The slope that counts as growth. 32 MB a minute is far above the sawtooth a busy
 * page makes (a large request that the next sample gives back), and low enough to
 * see a store that grows 1 MB every two seconds reach a 2 GB heap in under an hour.
 */
export const RISING_BYTES_PER_MINUTE = 32 * MB;
/** Below this, growth is the process loading itself, not a store that will not stop. */
const TREND_MIN_MANAGED_BYTES = 96 * MB;
/** A sample has to give back more than this to break a rising streak (the meter's own noise). */
const RISING_SAMPLE_NOISE_BYTES = 256 * 1024;
/** How long the tail has to have been rising before "rising" is a fact and not one sample. */
const RISING_MIN_SPAN_MS = 3 * 60_000;
/**
 * The **recent** window, and the step that makes it pressure on its own.
 *
 * The 10-minute window is the right measure of a trend and the wrong measure of a
 * spike, and the first soak after this module landed proved the second half: six
 * concurrent 48 MB request bodies took managed memory from 386 MB to 631 MB in eight
 * seconds, and the 10-minute least-squares slope over the surrounding samples printed
 * **2 MB/min, direction `rising`** — the trigger never fired, because a step that size
 * inside a 480-second fit is a rounding error. Detection latency is also the sampling
 * interval, so a trigger that needs a 3-minute span cannot react to anything that
 * happened in eight seconds, and by the time the long window agrees, the process is at
 * the heap limit.
 *
 * So the trigger reads both: the long slope for the store that grows and never gives
 * back, and the recent window for the request that arrives with 500 MB of attachments.
 * 90 seconds is long enough that a normal page open (a session's transcript: measured
 * ~100 MB) is not a spike, and short enough that a body upload is.
 */
const SPIKE_WINDOW_MS = 90_000;
/** A step this size inside the recent window is pressure, whatever the long window says. */
export const SPIKE_BYTES = 192 * MB;
/** A rate needs a span to be a rate: below this, the recent window is one sample wearing a hat. */
const SPIKE_MIN_SPAN_MS = 15_000;

function pushHistory(sample: DebugMemorySample): void {
  history.push(sample);
  if (history.length > HISTORY_LIMIT) history.splice(0, history.length - HISTORY_LIMIT);
}

function notePeaks(sample: DebugMemorySample): void {
  for (const key of ["rss", "heapUsed", "heapTotal", "external", "arrayBuffers", "managedBytes"] as const) {
    if (sample[key] > peaks[key]) peaks[key] = sample[key];
  }
  if (sample.managedBytes >= peaks.managedBytes) peaks.at = sample.at;
}

/** Least-squares slope of `managedBytes` against time, in bytes per minute. */
function slopeBytesPerMinute(rows: DebugMemorySample[]): number {
  if (rows.length < 2) return 0;
  const t0 = rows[0].at;
  let sumX = 0;
  let sumY = 0;
  let sumXX = 0;
  let sumXY = 0;
  for (const row of rows) {
    const x = (row.at - t0) / 60_000;
    const y = row.managedBytes;
    sumX += x;
    sumY += y;
    sumXX += x * x;
    sumXY += x * y;
  }
  const n = rows.length;
  const denominator = n * sumXX - sumX * sumX;
  if (denominator === 0) return 0;
  return (n * sumXY - sumX * sumY) / denominator;
}

/** The contiguous rising tail of the ring, in ms: how long the process has only been growing. */
function risingStreakMs(rows: DebugMemorySample[]): number {
  if (rows.length < 2) return 0;
  let start = rows.length - 1;
  while (start > 0 && rows[start].managedBytes - rows[start - 1].managedBytes > RISING_SAMPLE_NOISE_BYTES) start -= 1;
  const streak = rows.length - 1 - start;
  return streak > 0 ? rows[rows.length - 1].at - rows[start].at : 0;
}

function trendFromHistory(now: number): DebugMemoryTrend {
  const rows = history.filter((row) => now - row.at <= TREND_WINDOW_MS);
  const samples = rows.length;
  // The recent window is a suffix of the same rows: the spike is measured on the
  // samples the process just produced, not on the ten minutes around them.
  const recent = rows.filter((row) => now - row.at <= SPIKE_WINDOW_MS);
  const recentSpanMs = recent.length > 1 ? recent[recent.length - 1].at - recent[0].at : 0;
  const recentDeltaBytes = recent.length > 1
    ? recent[recent.length - 1].managedBytes - recent[0].managedBytes
    : 0;
  const recentBytesPerMinute = recentSpanMs >= SPIKE_MIN_SPAN_MS
    ? Math.round((recentDeltaBytes * 60_000) / recentSpanMs)
    : 0;
  if (samples < TREND_MIN_SAMPLES) {
    return {
      windowMs: TREND_WINDOW_MS,
      samples,
      spanMs: samples > 1 ? rows[samples - 1].at - rows[0].at : 0,
      firstManagedBytes: rows[0]?.managedBytes ?? 0,
      lastManagedBytes: rows[samples - 1]?.managedBytes ?? 0,
      deltaBytes: 0,
      bytesPerMinute: 0,
      direction: "unknown",
      risingMs: 0,
      recentSpanMs,
      recentDeltaBytes,
      recentBytesPerMinute,
    };
  }
  const first = rows[0];
  const last = rows[samples - 1];
  const bytesPerMinute = slopeBytesPerMinute(rows);
  const direction = Math.abs(bytesPerMinute) < MB
    ? "flat" as const
    : bytesPerMinute > 0 ? "rising" as const : "falling" as const;
  return {
    windowMs: TREND_WINDOW_MS,
    samples,
    spanMs: last.at - first.at,
    firstManagedBytes: first.managedBytes,
    lastManagedBytes: last.managedBytes,
    deltaBytes: last.managedBytes - first.managedBytes,
    bytesPerMinute,
    direction,
    risingMs: risingStreakMs(rows),
    recentSpanMs,
    recentDeltaBytes,
    recentBytesPerMinute,
  };
}

// ---------------------------------------------------------------------------
// The pressure triggers
//
// Four, in the order they are tested, and the budget is only one of them:
//
//   over-budget      the operator's number. It used to equal the dev heap ceiling,
//                    which made this trigger unreachable in dev: `heapUsed` is under
//                    `--max-old-space-size` by definition, so managed memory crossed
//                    a budget set at the ceiling only once the external stores grew
//                    past V8's headroom. `bin/server-flags.js` now sets the dev
//                    budget at 70 % of the ceiling, and the pairing is pinned.
//   near-heap-limit  85 % of V8's real `heap_size_limit`, whatever the budget says.
//                    This is the trigger that fires before `JavaScript heap out of
//                    memory`, and it is the reason the valve is a policy and not a
//                    configuration the operator has to get right.
//   spike            ≥ 192 MB arriving inside the last 90 seconds. The 10-minute
//                    slope cannot see it — measured: six concurrent 48 MB request
//                    bodies took managed memory from 386 MB to 631 MB in eight
//                    seconds while the fit printed **2 MB/min** — and the buffering
//                    that does it is Next cloning request bodies because `proxy.ts`
//                    exists (`proxyClientMaxBodySize`, measured at ~4× the body in
//                    external + ArrayBuffers). The bytes are here now, so this is the
//                    most urgent trigger and the sampler answers it at the fast beat.
//   rising           the slope, over ten minutes for a store that grows and never
//                    gives back, or over the recent window for a load that arrives at
//                    once (with the span floor a rate needs). A process on a slow leak
//                    is under both budgets for hours; the slope is what sees it while
//                    there is still time to release without a scramble.
//
// All four are gated on a budget being set: `PI_WEB_MEMORY_BUDGET_MB=0` means "the
// valve is off", and an off switch that secretly keeps a safety net is not an off
// switch (lib/server-memory.test.mjs pins it).
// ---------------------------------------------------------------------------

/** The committed-heap ratio at which the valve stops waiting for the budget. */
export const NEAR_HEAP_LIMIT_RATIO = 0.85;
/** A valve run that gave back less than this did nothing. Two in a row: back off. */
export const MIN_USEFUL_RELEASE_BYTES = 4 * MB;
/** The multiplier applied to the valve interval after runs that freed nothing. */
export const INEFFECTIVE_STREAK_BACKOFF = 5;

export interface PressureSignal {
  budgetMb: number;
  managedBytes: number;
  heapLimit: number;
  trend: DebugMemoryTrend;
}

/** Every trigger that applies, in the order above. Empty means "this sample is calm". */
export function pressureReasonsFor(signal: PressureSignal): string[] {
  const reasons: string[] = [];
  // Off is off: no budget means no automatic release, on every trigger.
  if (signal.budgetMb <= 0) return reasons;
  if (signal.managedBytes > signal.budgetMb * MB) reasons.push("over-budget");
  if (signal.heapLimit > 0 && signal.managedBytes > signal.heapLimit * NEAR_HEAP_LIMIT_RATIO) reasons.push("near-heap-limit");
  // A step inside the recent window is its own trigger: the 10-minute slope is the
  // right measure of a store that grows and the wrong measure of a 500 MB upload, and
  // the first soak after this module landed printed `2 MB/min` for +245 MB in 8 s. A
  // **step** needs no span floor — 245 MB that arrived in eight seconds is 245 MB, and
  // it is in the process right now — only a window with two samples in it. The
  // **rate** version (`rising`) keeps its span floor, because a rate measured over two
  // seconds is noise.
  if ((signal.trend.recentDeltaBytes ?? 0) >= SPIKE_BYTES && (signal.trend.recentSpanMs ?? 0) > 0) {
    reasons.push("spike");
  }
  // The long window for a store that grows; the recent window for a load that arrives
  // at once. `rising` keeps its 3-minute span requirement on the long slope, so a
  // spike never masquerades as a trend — the two triggers say different things and are
  // named differently in a report.
  const recentRate = (signal.trend.recentSpanMs ?? 0) >= SPIKE_MIN_SPAN_MS
    ? (signal.trend.recentBytesPerMinute ?? 0)
    : 0;
  const useRecent = recentRate > signal.trend.bytesPerMinute;
  const slope = useRecent ? recentRate : signal.trend.bytesPerMinute;
  const span = useRecent ? (signal.trend.recentSpanMs ?? 0) : signal.trend.spanMs;
  if (
    signal.trend.samples >= TREND_MIN_SAMPLES
    && span >= (useRecent ? SPIKE_MIN_SPAN_MS : RISING_MIN_SPAN_MS)
    && signal.managedBytes >= TREND_MIN_MANAGED_BYTES
    && slope >= RISING_BYTES_PER_MINUTE
  ) {
    reasons.push("rising");
  }
  return reasons;
}

/**
 * The shortest gap two valve runs may have, given why they are running. Releasing
 * is synchronous main-thread work, so an urgent trigger is allowed to ask more
 * often and a slow-growth trigger must not be allowed to prune every ten seconds.
 */
export function shortestPressureIntervalMs(reasons: string[], ineffectiveStreak = 0): number {
  let intervalMs = VALVE_INTERVAL_MS;
  if (reasons.includes("over-budget")) intervalMs = Math.min(intervalMs, 30_000);
  if (reasons.includes("rising")) intervalMs = Math.min(intervalMs, 60_000);
  if (reasons.includes("near-heap-limit")) intervalMs = Math.min(intervalMs, 10_000);
  // A spike is the most urgent of them: it is happening now, in this request, and the
  // bytes arrived in the last few seconds.
  if (reasons.includes("spike")) intervalMs = Math.min(intervalMs, 10_000);
  // Runs that freed nothing mean the stores are not the problem: pruning them again
  // every 30 s is a cost with no benefit. Only the urgent triggers keep their cadence.
  if (ineffectiveStreak >= 2 && !reasons.includes("near-heap-limit") && !reasons.includes("spike")) {
    intervalMs *= INEFFECTIVE_STREAK_BACKOFF;
  }
  return intervalMs;
}

/**
 * The sampler's next beat. 30 s is right for a process at rest and far too slow
 * for one growing at 100 MB a minute: the measured 841 MB SSE backlog grew inside
 * one idle interval, and a valve that fires 30 s late is a valve that fires at the
 * OOM. This is the "adaptive strategy" the fixed 30 s beat was missing.
 */
export function nextSampleDelayMs(report: { overBudget: boolean; managedBytes: number; heapLimit: number; trend: DebugMemoryTrend }): number {
  if (report.overBudget) return FAST_SAMPLE_INTERVAL_MS;
  if (report.heapLimit > 0 && report.managedBytes > report.heapLimit * NEAR_HEAP_LIMIT_RATIO) return FAST_SAMPLE_INTERVAL_MS;
  // A step inside the recent window is the fastest thing that can happen to this
  // process, so it sets the fastest beat: the spike is the case the fixed 30 s beat
  // could never see (a 48 MB body is ~200 MB of external, and six of them arrive at once).
  if ((report.trend.recentDeltaBytes ?? 0) >= SPIKE_BYTES) return FAST_SAMPLE_INTERVAL_MS;
  const slope = Math.max(report.trend.bytesPerMinute, report.trend.recentBytesPerMinute ?? 0);
  if (slope >= RISING_BYTES_PER_MINUTE && report.trend.samples >= TREND_MIN_SAMPLES) return 10_000;
  return idleSampleIntervalMs;
}

/** The Pi SDK runtime process, from the status the client already caches. */
function runtimeMemoryView(): DebugRuntimeMemory {
  const status = getRuntimeStatus();
  const diagnostics = status.runtime;
  return {
    pid: status.pid ?? null,
    connected: status.state === "connected",
    rss: diagnostics?.memory?.rss ?? 0,
    heapUsed: diagnostics?.memory?.heapUsed ?? 0,
    heapTotal: diagnostics?.memory?.heapTotal ?? 0,
    external: diagnostics?.memory?.external ?? 0,
    arrayBuffers: diagnostics?.memory?.arrayBuffers ?? 0,
    sessions: diagnostics?.sessions?.total ?? 0,
    mcpProcesses: diagnostics?.mcpProcesses ?? 0,
  };
}

/**
 * One sample. The byte counts and the file stats belong to the process that holds the
 * sessions: this asks the runtime (`getRuntimeStatus`) and reads the web process's own
 * heap. A heap statistics read and bounded walks of the long-lived stores.
 * The debug route calls it, and the sampler calls it on a timer, so it must stay
 * well under a millisecond for a normal load.
 */
export function sampleServerMemory(now: number = Date.now()): DebugMemoryReport {
  const usage = process.memoryUsage();
  const heap = getHeapStatistics();
  samples += 1;
  const budgetMb = resolveMemoryBudgetMb();
  // What the valve can reach: the heap V8 collects, plus the external stores
  // bound to JS. Node reports arrayBuffers inside external; the max keeps them
  // counted once on a runtime that reports them apart. It is the *committed*
  // footprint, so it includes the free space inside the heap — see DebugMemoryReport.
  const managedBytes = usage.heapTotal + Math.max(0, usage.external, usage.arrayBuffers);
  const runtime = runtimeMemoryView();
  // The runtime's RSS is sampled into the ring too: the transcripts live there, and a
  // trend line for the web process alone misses the store that grows the most.
  pushHistory({
    at: now,
    rss: usage.rss,
    heapUsed: usage.heapUsed,
    heapTotal: usage.heapTotal,
    external: usage.external,
    arrayBuffers: usage.arrayBuffers,
    managedBytes,
    runtimeRss: runtime.rss,
  });
  notePeaks(history[history.length - 1]);
  const trend = trendFromHistory(now);
  const reasons = pressureReasonsFor({ budgetMb, managedBytes, heapLimit: heap.heap_size_limit, trend });
  const report: DebugMemoryReport = {
    at: now,
    rss: usage.rss,
    heapTotal: usage.heapTotal,
    heapUsed: usage.heapUsed,
    external: usage.external,
    arrayBuffers: usage.arrayBuffers,
    managedBytes,
    heapLimit: heap.heap_size_limit,
    budgetMb,
    overBudget: budgetMb > 0 && managedBytes > budgetMb * MB,
    gcAvailable: typeof (globalThis as { gc?: unknown }).gc === "function",
    lastGcAt,
    peakRss: peaks.rss,
    peaks: { ...peaks },
    pressureRatio: heap.heap_size_limit > 0 ? Math.min(1, managedBytes / heap.heap_size_limit) : 0,
    pressureReasons: reasons,
    trend,
    process: {
      pid: process.pid,
      role: "web",
      node: process.version,
      startedAt: serverStartedAt,
      uptimeMs: now - serverStartedAt,
      heapLimit: heap.heap_size_limit,
    },
    runtime,
    samples,
    history,
    buckets: collectBuckets(),
    pages: listPageMemory(),
    pressure: lastValve,
  };
  lastReport = report;
  noteHighWater(report);
  writeHeartbeat(report);
  return report;
}

/** The last sample, taken now if nothing has taken one recently. */
export function getServerMemoryReport(maxAgeMs = 5_000, now: number = Date.now()): DebugMemoryReport {
  if (!lastReport || now - lastReport.at > maxAgeMs) return sampleServerMemory(now);
  return lastReport;
}

export function getServerStartedAt(): number {
  return serverStartedAt;
}

/** The ring, oldest first. Bounded by `HISTORY_LIMIT`; the report hands the same array over. */
export function getMemoryHistory(): DebugMemorySample[] {
  return history;
}

export function getMemoryPeaks(): DebugMemoryPeaks {
  return { ...peaks };
}

// ---------------------------------------------------------------------------
// What the process prints about itself
//
// Nobody watches the debug panel at 3 a.m., and a process that OOMs takes its heap
// with it. So the meter writes two things the operator can read in the morning:
//
//   - a one-line heartbeat in the server's own log (the launcher's terminal, and the
//     desktop app's captured stdout), on a slow beat, naming the peaks and the slope;
//   - a heartbeat file at `PI_WEB_MEMORY_HEARTBEAT` (the launchers point it at their
//     runtime state directory), which is the last thing the process knew — the
//     supervisor reads it back after an unexpected exit and prints it with the crash,
//     because the only number an OOM leaves behind is the one written before it died.
//
// Both are one small write on the sampler's beat, and both are off-by-default where
// the operator asked for quiet (`PI_WEB_MEMORY_LOG_INTERVAL_MS=0` for the log; the
// file only exists when the launcher names a path).
// ---------------------------------------------------------------------------

/** The default beat for the log heartbeat: 96 lines a day, one per sample that mattered. */
export const DEFAULT_MEMORY_LOG_INTERVAL_MS = 15 * 60_000;
/** A new high-water mark this far above the last one is printed as it happens. */
const HIGH_WATER_STEP_BYTES = 64 * MB;

let lastLogAt = 0;
let lastLoggedManagedBytes = 0;
let lastLoggedHighWater = 0;
let logPrimed = false;
let heartbeatPath: string | null = null;
let heartbeatWriting = false;
/** The newest report that arrived while a write was in flight; one slot, flushed on completion. */
let heartbeatPending: DebugMemoryReport | null = null;

export function resolveMemoryLogIntervalMs(rawValue: string | undefined = process.env.PI_WEB_MEMORY_LOG_INTERVAL_MS): number {
  const raw = (rawValue ?? "").trim();
  if (raw === "") return DEFAULT_MEMORY_LOG_INTERVAL_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_MEMORY_LOG_INTERVAL_MS;
  return Math.round(parsed);
}

const mib = (bytes: number): string => String(Math.round(bytes / MB));

function memoryLogLine(report: DebugMemoryReport): string {
  const top = [...report.buckets]
    .filter((bucket) => bucket.bytes > 0)
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, 3)
    .map((bucket) => `${bucket.name} ${mib(bucket.bytes)} MB`)
    .join(", ");
  const trend = report.trend.direction === "unknown" ? "warming up" : `${Math.round(report.trend.bytesPerMinute)} MB/min`;
  return `[pi-web] memory: web rss ${mib(report.rss)} MB, heap ${mib(report.heapUsed)}/${mib(report.heapTotal)} MB,`
    + ` external ${mib(report.external)} MB, arrayBuffers ${mib(report.arrayBuffers)} MB`
    + ` — managed ${mib(report.managedBytes)} MB (peak ${mib(report.peaks.managedBytes)} MB,`
    + ` ${Math.round(report.pressureRatio * 100)}% of the ${mib(report.heapLimit)} MB ceiling), ${trend}`
    + `; runtime rss ${mib(report.runtime.rss)} MB (${report.runtime.sessions} sessions, ${report.runtime.mcpProcesses} MCP)`
    + `${top ? `; holding: ${top}` : ""}`
    + `${report.pressureReasons.length ? `; pressure: ${report.pressureReasons.join(", ")}` : ""}`;
}

/**
 * Print the periodic line, and a line the moment the process sets a new high-water
 * mark. The first sample primes the comparison and prints the baseline: a process
 * that has just imported the SDK is not news, and the number it starts from is.
 */
function noteHighWater(report: DebugMemoryReport): void {
  if (!logPrimed) {
    logPrimed = true;
    lastLogAt = report.at;
    lastLoggedManagedBytes = report.managedBytes;
    lastLoggedHighWater = report.peaks.managedBytes;
    console.log(memoryLogLine(report));
    return;
  }
  if (report.peaks.managedBytes - lastLoggedHighWater >= HIGH_WATER_STEP_BYTES) {
    lastLoggedHighWater = report.peaks.managedBytes;
    // A new peak is the fact an overnight investigation starts from, so it is said
    // when it happens and not only in the next periodic line.
    console.log(`[pi-web] memory: new high-water mark ${mib(report.peaks.managedBytes)} MB managed`
      + ` (rss ${mib(report.rss)} MB, ${Math.round(report.pressureRatio * 100)}% of the ${mib(report.heapLimit)} MB ceiling)`);
  }
  const intervalMs = resolveMemoryLogIntervalMs();
  if (intervalMs <= 0) return;
  if (report.at - lastLogAt < intervalMs) return;
  const moved = Math.abs(report.managedBytes - lastLoggedManagedBytes);
  lastLogAt = report.at;
  lastLoggedManagedBytes = report.managedBytes;
  // A line only when the number moved or a trigger applies, so an idle night is quiet
  // and a night in which a process grew is not.
  if (moved < MB && report.pressureReasons.length === 0) return;
  console.log(memoryLogLine(report));
}

/**
 * The last thing the process knew, on disk, for the supervisor to print after the
 * process is gone. One small JSON per sample, written by the sampler's beat, never
 * two at a time, and never fatal: a diagnostics file the disk refuses is not a
 * reason for the server to have a problem.
 */
export function setMemoryHeartbeatPath(path: string | null): void {
  heartbeatPath = path;
}

export function memoryHeartbeatPayload(report: DebugMemoryReport): Record<string, unknown> {
  return {
    at: report.at,
    pid: report.process.pid,
    role: report.process.role,
    uptimeMs: report.process.uptimeMs,
    rss: report.rss,
    heapUsed: report.heapUsed,
    heapTotal: report.heapTotal,
    external: report.external,
    arrayBuffers: report.arrayBuffers,
    managedBytes: report.managedBytes,
    heapLimit: report.heapLimit,
    pressureRatio: Number(report.pressureRatio.toFixed(3)),
    budgetMb: report.budgetMb,
    peaks: report.peaks,
    trend: {
      direction: report.trend.direction,
      bytesPerMinute: Math.round(report.trend.bytesPerMinute),
      risingMs: report.trend.risingMs,
      samples: report.trend.samples,
    },
    runtime: {
      pid: report.runtime.pid,
      connected: report.runtime.connected,
      rss: report.runtime.rss,
      heapUsed: report.runtime.heapUsed,
      sessions: report.runtime.sessions,
      mcpProcesses: report.runtime.mcpProcesses,
    },
    pressureReasons: report.pressureReasons,
    lastPressure: report.pressure
      ? { at: report.pressure.at, reason: report.pressure.reason, observedFreedBytes: report.pressure.observedFreedBytes }
      : null,
  };
}

function writeHeartbeat(report: DebugMemoryReport): void {
  if (!heartbeatPath) return;
  if (heartbeatWriting) {
    // A beat that finds a write in flight keeps its report as the pending one. The
    // in-flight guard exists so writes never interleave on one path (a half-written
    // line is exactly what the supervisor would read at the worst moment); without a
    // pending slot the guard would silently drop the newest sample, and the newest
    // sample is the whole reason the file exists: it is read after this process dies.
    heartbeatPending = report;
    return;
  }
  const path = heartbeatPath;
  const payload = JSON.stringify(memoryHeartbeatPayload(report));
  heartbeatWriting = true;
  void writeFile(path, `${payload}\n`, "utf8")
    .catch(() => {
      // A diagnostics file that cannot be written is a lost diagnostic, nothing more.
    })
    .finally(() => {
      heartbeatWriting = false;
      const next = heartbeatPending;
      heartbeatPending = null;
      // One re-entry, never a loop: the pending slot is a single report, so a slow disk
      // costs one write behind, not a queue that grows.
      if (next) writeHeartbeat(next);
    });
}

/** The current heartbeat payload, for a test or a report that wants it without a file. */
export function readMemoryHeartbeatPayload(path: string): Record<string, unknown> | null {
  // Synchronous on purpose: the callers are a report and a test; the supervisor's
  // crash path is the launcher's own reader (bin/memory-heartbeat.js).
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

const SAMPLER_INTERVAL_MS = 30_000;
/** The beat when the process is over budget or at the heap limit. */
const FAST_SAMPLE_INTERVAL_MS = 5_000;
let idleSampleIntervalMs = SAMPLER_INTERVAL_MS;
let samplerTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Keep the process metered for as long as the process lives. Unref'd, so a
 * sampler never holds the server open, and idempotent, so a hot reload does not
 * stack timers.
 *
 * The beat is not fixed. `intervalMs` is the idle beat; the sampler reschedules
 * itself faster while the process is over budget, at the heap limit, or growing
 * (see `nextSampleDelayMs`), because a 30 s beat is 30 s of uninterrupted growth
 * and the overnight reports describe growth, not rest.
 */
export function startServerMemorySampler(intervalMs: number = SAMPLER_INTERVAL_MS): void {
  if (samplerTimer) return;
  idleSampleIntervalMs = intervalMs;
  heartbeatPath = (process.env.PI_WEB_MEMORY_HEARTBEAT ?? "").trim() || null;
  // A valve that fails quietly is the bug this module exists to prevent: the first soak
  // after it landed reported `pressure: none` and the reason was a swallowed rejection on
  // this path. So the failure is printed, once per beat, and the beat goes on — reading
  // the process must never be the reason the server has a problem.
  const check = (report: DebugMemoryReport): void => {
    if (report.pressureReasons.length === 0) return;
    void maybeApplyPressure(report.at)?.catch((error: unknown) => {
      console.warn(`[pi-web] memory pressure: the valve did not run: ${error instanceof Error ? error.message : String(error)}`);
    });
  };
  const tick = () => {
    samplerTimer = null;
    try {
      const report = sampleServerMemory();
      check(report);
      // The high-water line is printed inside the sample; the periodic line is due by
      // the next beat, so a beat of 30 s is at worst 30 s late on a 15-minute cadence.
    } catch {
      // Reading the process must never be the reason the server has a problem.
    }
    const nextDelay = samplerStopped ? 0 : nextSampleDelayMs(lastReport ?? { overBudget: false, managedBytes: 0, heapLimit: 0, trend: trendFromHistory(Date.now()) });
    if (nextDelay > 0) {
      samplerTimer = setTimeout(tick, nextDelay);
      samplerTimer.unref?.();
    }
  };
  // The first sample is acted on immediately. Detection latency is the beat, and a
  // process that is **already** over budget when the server starts (a big workspace, a
  // restored panel, a machine that was never idle) should not wait one whole beat —
  // 5 s at the fast interval, 30 s at rest — to have its stores released.
  const first = sampleServerMemory();
  try {
    check(first);
  } catch {
    // As above: never out of here.
  }
  samplerTimer = setTimeout(tick, nextSampleDelayMs(lastReport ?? { overBudget: false, managedBytes: 0, heapLimit: 0, trend: trendFromHistory(Date.now()) }));
  samplerTimer.unref?.();
}

let samplerStopped = false;

export function stopServerMemorySampler(): void {
  samplerStopped = true;
  if (samplerTimer) clearTimeout(samplerTimer);
  samplerTimer = null;
}

export function noteGarbageCollection(at: number = Date.now()): void {
  lastGcAt = at;
}

// --- the pressure valve ----------------------------------------------------
// A release path with no trigger is a code path nobody measures: sessions leave
// on a ten-minute timer, caches never leave at all, and V8 returns pages only
// when its heap is tight. So the valve is a trigger with an order:
//
//   1. the loaded transcripts — the idle byte cap, run at half its budget with a
//      short grace, which is the largest store and the one the next read refetches;
//   2. every cache that registered a pruner (lib/cache-registry.ts), halved,
//      lowest priority first and the biggest store first inside that;
//   3. V8's garbage collector, when the process was started with `--expose-gc`.
//
// Order matters as much as the steps: collecting before the stores are released
// frees nothing, because every byte is still reachable.
//
// What it will never do is evict a session that is running, abort a generation,
// or touch a background task: step 1 asks the runtime for its *idle* cap sweep,
// and the cap skips a wrapper that is running, has a listener, or was left seconds
// ago. A process that is over budget because of live work is a process that needs
// a smaller workload, not a valve that destroys it.
//
// The trigger is `pressureReasonsFor` (over budget, near the heap limit, rising),
// and the minimum gap between runs is the same decision (10 s at the heap limit,
// 30 s over budget, 60 s on the slope) with a backoff after runs that freed
// nothing. The report keeps the last run's actions, its measured before/after,
// and the streak, so a drop in the numbers is explainable.

/** The normal gap between two valve runs — releasing is main-thread work. */
const VALVE_INTERVAL_MS = 60_000;

/**
 * The pressure path's patience for the runtime's idle sweep. The valve asks an
 * already-connected runtime, and a run is serialized: a step that waits 30 s is the
 * release path being blocked for 30 s on a beat measured in seconds, so the pressure
 * call is given a short deadline and the sweep's own 30 s default stays for the
 * user-facing callers (`lib/runtime-client.ts`).
 */
const VALVE_SWEEP_TIMEOUT_MS = 5_000;

/** "This step is skipped", so the catch below reports real failures and not a skip. */
class SkipRuntimeStep extends Error {}

const valve = {
  running: null as Promise<DebugPressureState> | null,
  lastAt: 0,
  ineffectiveStreak: 0,
};

function halve(bytes: number): number {
  return Math.floor(bytes / 2);
}

/**
 * The grace an idle sweep is allowed to shorten. The cap's own grace
 * (lib/idle-session-cap.ts, 15 s by default) exists because an EventSource
 * reconnect and a session switch both briefly leave a session with no listener;
 * the valve is allowed to shorten it, never to remove it, so pressure never
 * evicts the session the browser is on its way back to.
 */
const VALVE_SWEEP_GRACE_MS = 5_000;

async function runValve(reason: string, reasons: string[], now: number): Promise<DebugPressureState> {
  const actions: DebugPressureAction[] = [];
  let freedBytes = 0;
  const startedAt = Date.now();
  // The honest measurement: the same meter, before and after. `freedBytes` is the
  // sum of what each store reported, which is a proxy each store chose for itself.
  const managedBytesBefore = sampleServerMemory(now).managedBytes;

  // 1. Loaded transcripts the person is not looking at. They live in the Pi SDK runtime, so the
  // valve asks that process to run its own cap and reads the memory it reports. The web process
  // cannot release what it does not hold, and importing the session module here to try would put a
  // second session registry in this process - the exact thing the split exists to prevent.
  try {
    // Asked only of a runtime this process is already connected to. `requestRuntime`
    // goes through `ensureRuntime`, which will **adopt or start** a Pi SDK runtime for a
    // process that has none — and a memory-pressure path, a diagnostics path, and a test
    // process must never be the thing that spawns the user's daemon (measured: calling
    // the valve in a bare Node process with no gateway sat in `ensureRuntime` long enough
    // to blow a 300 s probe budget). An unconnected runtime is skipped and says so in the
    // run's actions, so the report does not read as "the sweep found nothing".
    const status = getRuntimeStatus();
    if (status.state !== "connected") {
      actions.push({ name: `sessions (runtime ${status.state}: not asked)`, bytesFreed: 0 });
      throw new SkipRuntimeStep();
    }
    const before = await getRuntimeDiagnostics();
    const cap = before?.limits?.idleCapBytes ?? 0;
    const sweep = await requestIdleSessionCapSweep(
      cap > 0 ? { maxBytes: halve(cap), graceMs: VALVE_SWEEP_GRACE_MS } : {},
      { timeoutMs: VALVE_SWEEP_TIMEOUT_MS },
    );
    const after = await getRuntimeDiagnostics();
    const released = sweep?.released?.length ?? 0;
    const freed = before && after && before.memory.rss > after.memory.rss ? before.memory.rss - after.memory.rss : 0;
    if (released > 0 || freed > 0) {
      actions.push({ name: `sessions (runtime released ${released})`, bytesFreed: freed });
      freedBytes += freed;
    }
  } catch (error) {
    if (!(error instanceof SkipRuntimeStep)) {
      console.warn(`[pi-web] memory pressure: the session cap did not run: ${error instanceof Error ? error.message : error}`);
    }
  }

  // 2. The caches, each to half of what it holds. Priority first (a store the owner
  // says is cheap to rebuild goes first), and the biggest store first inside a
  // priority, because the run is a main-thread walk and the first pruner is where
  // the bytes are. `listCachePruners()` order is registration order and the sort is
  // stable, so an equal-priority group keeps the order its owner registered in.
  const { listCachePruners } = await import("./cache-registry");
  const pruners = listCachePruners().slice().sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0));
  for (const pruner of pruners) {
    try {
      const held = pruner.bytes();
      if (held <= 0) continue;
      const freed = pruner.prune(halve(held));
      if (freed > 0) {
        actions.push({ name: pruner.name, bytesFreed: freed });
        freedBytes += freed;
      }
    } catch (error) {
      // A pruner that throws is a bug in that cache, not a reason to stop releasing.
      console.warn(`[pi-web] memory pressure: pruner "${pruner.name}" failed: ${error instanceof Error ? error.message : error}`);
    }
  }

  const collected = collectGarbage();
  if (collected) noteGarbageCollection(Date.now());
  // Measured after the collection: without `--expose-gc` V8 has uncommitted nothing,
  // so this is the floor of what the run achieved and is reported as such.
  const managedBytesAfter = sampleServerMemory().managedBytes;
  const observedFreedBytes = Math.max(0, managedBytesBefore - managedBytesAfter);
  valve.ineffectiveStreak = observedFreedBytes < MIN_USEFUL_RELEASE_BYTES && freedBytes < MIN_USEFUL_RELEASE_BYTES
    ? valve.ineffectiveStreak + 1
    : 0;
  const state: DebugPressureState = {
    at: now,
    reason,
    reasons,
    actions,
    freedBytes,
    observedFreedBytes,
    managedBytesBefore,
    managedBytesAfter,
    durationMs: Date.now() - startedAt,
    ineffectiveStreak: valve.ineffectiveStreak,
    collected,
  };
  lastValve = state;
  valve.lastAt = now;
  const summary = actions.map((action) => `${action.name} -${Math.round(action.bytesFreed / MB)} MB`).join(", ");
  console.log(
    `[pi-web] memory pressure (${reasons.length ? reasons.join(",") : reason}):`
    + ` reported ${Math.round(freedBytes / MB)} MB, managed ${Math.round(managedBytesBefore / MB)} MB → ${Math.round(managedBytesAfter / MB)} MB`
    + `: ${summary || "nothing was holding"}`
    + `${collected ? ", garbage collected" : " (no --expose-gc: pages not handed back yet)"}`
    + `${valve.ineffectiveStreak >= 2 ? `, ${valve.ineffectiveStreak} runs freed under ${Math.round(MIN_USEFUL_RELEASE_BYTES / MB)} MB — backing off` : ""}`,
  );
  return state;
}

/**
 * Release what can be released. One run at a time; a second call while one is
 * running joins it, so a debug-route press and the sampler's trigger cannot
 * overlap and cannot make the main thread walk every cache twice.
 */
export function applyMemoryPressure(reason = "requested", now: number = Date.now()): Promise<DebugPressureState> {
  if (valve.running) return valve.running;
  const report = lastReport && now - lastReport.at < 30_000 ? lastReport : sampleServerMemory(now);
  const run = runValve(reason, report.pressureReasons.length > 0 ? report.pressureReasons : [reason], now).finally(() => {
    if (valve.running === run) valve.running = null;
  });
  valve.running = run;
  return run;
}

/**
 * The sampler's trigger: any pressure reason, and not more often than the reason
 * allows. The budget alone is not the trigger — see the note above the triggers.
 */
export function maybeApplyPressure(now: number = Date.now()): Promise<DebugPressureState> | null {
  const report = sampleServerMemory(now);
  if (report.pressureReasons.length === 0) return null;
  const minimumGapMs = shortestPressureIntervalMs(report.pressureReasons, valve.ineffectiveStreak);
  if (now - valve.lastAt < minimumGapMs) return null;
  return applyMemoryPressure(report.pressureReasons[0], now);
}

/** The last valve run, for a report that explains a drop. */
export function getLastPressureState(): DebugPressureState | null {
  return lastValve;
}
