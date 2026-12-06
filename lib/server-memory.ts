// What this process is holding, and the number at which that is too much.
//
// The server keeps a loaded session's full transcript in the heap, and every
// long-lived store in it lives on `globalThis` on purpose (hot reload in dev and
// a session's idle eviction must not lose a scan, a queue, or an index). That is
// a design with no built-in accounting: 10 GB of RSS told the operator that
// something was wrong and nothing at all about what. This module is the
// accounting — a cheap synchronous sample of the process and of each store that
// can grow, so a number in a report maps to a named bucket, and so the pressure
// valve that releases them has something to measure.
//
// Every bucket is read from the store that owns it, on the request path, with no
// import of that store's module if it was never loaded. Byte figures are the
// bytes the store can name (a session file's size, a string's length, a queued
// SSE backlog) — a proxy for retained heap, not a measurement of it: the
// measured ratio for a parsed transcript is roughly the file's own size
// (docs/agents/fork-sessions.md, lib/session-reader.ts's cache comment). A bucket
// that stopped at a walk bound says so with `partial: true`, so a floor never
// reads as an exact figure.

import { getHeapStatistics } from "node:v8";
import { getRuntimeDiagnostics, getRuntimeStatus, requestIdleSessionCapSweep } from "./runtime-client";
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
  samples: number;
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
  /** What asked for it: `over-budget`, `requested`. */
  reason: string;
  actions: DebugPressureAction[];
  freedBytes: number;
  /** True when `global.gc()` ran (the process has `--expose-gc`). */
  collected: boolean;
}

/**
 * One memory tick of this process, in the compact shape a chart draws from.
 *
 * The five fields are the five V8/libuv counters `process.memoryUsage()` names, and
 * they are kept apart on purpose: `heapUsed` is what JavaScript is holding, `heapTotal`
 * is what V8 reserved for it, `external` is native objects bound to JS, `arrayBuffers`
 * is the part of `external` Node also reports separately, and `rss` is the whole
 * resident process — the library mappings and the mmap'd module graph included. Adding
 * them produces a number that is the sum of nothing, and RSS is the one number this
 * process cannot act on (see {@link DebugMemoryReport.rss}).
 */
export interface MemorySample {
  at: number;
  rss: number;
  heapUsed: number;
  heapTotal: number;
  external: number;
  arrayBuffers: number;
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

/** The read-only SessionManager cache: it already knows each entry's on-disk size. */
function sessionManagerCacheBucket(): DebugMemoryBucket {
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
let peakRss = 0;
let samples = 0;
let lastGcAt: number | null = null;
let lastValve: DebugPressureState | null = null;
/** The shortest gap between two valve runs — releasing is main-thread work. */
const VALVE_INTERVAL_MS = 60_000;

/**
 * One sample. The byte counts and the file stats belong to the process that holds the
 * sessions: this asks the runtime (`getRuntimeDiagnostics`) and reads the web process's own
 * heap. A few (one per loaded
 * session), a heap statistics read, and bounded walks of the long-lived stores.
 * The debug route calls it, and the sampler calls it on a timer, so it must stay
 * well under a millisecond for a normal load.
 */
export function sampleServerMemory(now: number = Date.now()): DebugMemoryReport {
  const usage = process.memoryUsage();
  const heap = getHeapStatistics();
  peakRss = Math.max(peakRss, usage.rss);
  samples += 1;
  recordMemorySample(now, usage);
  const budgetMb = resolveMemoryBudgetMb();
  // What the valve can reach: the heap V8 collects, plus the external stores
  // bound to JS. Node reports arrayBuffers inside external; the max keeps them
  // counted once on a runtime that reports them apart.
  const managedBytes = usage.heapTotal + Math.max(0, usage.external, usage.arrayBuffers);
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
    peakRss,
    samples,
    buckets: collectBuckets(),
    pages: listPageMemory(),
    pressure: lastValve,
  };
  lastReport = report;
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

const SAMPLER_INTERVAL_MS = 30_000;
let samplerTimer: ReturnType<typeof setInterval> | null = null;

/**
 * The cadence the sampler runs at, and the size of its ring — both exported for the
 * Resource dashboard, which draws its Next.js charts from this history rather than
 * running a sampler of its own. One process, one sample, one page or none: a second
 * sampler in the app would re-read the same counters the first one already read, and
 * a page that polled faster than this would only multiply the reads.
 */
export const MEMORY_SAMPLE_INTERVAL_MS = SAMPLER_INTERVAL_MS;

/**
 * Samples kept, oldest first. 720 at 30 s is **six hours** of history, which is the widest window
 * the Resource dashboard's charts offer, and ~100 bytes each — 72 KB, fixed. The history is a ring,
 * so it cannot grow with uptime, which is the failure mode every "keep some history for the chart"
 * feature has. Widening it is what makes a 6-hour web series real rather than a one-hour curve
 * stretched over an axis labelled six hours; no second sampler is involved, because the beat is
 * unchanged. A restart empties it: the history is in-memory on purpose (see the Resource dashboard's
 * note on `generation`).
 */
export const MEMORY_HISTORY_LIMIT = 720;
const memoryHistory: MemorySample[] = [];

function recordMemorySample(at: number, usage: NodeJS.MemoryUsage): void {
  memoryHistory.push({
    at,
    rss: usage.rss,
    heapUsed: usage.heapUsed,
    heapTotal: usage.heapTotal,
    external: usage.external,
    arrayBuffers: usage.arrayBuffers,
  });
  while (memoryHistory.length > MEMORY_HISTORY_LIMIT) memoryHistory.shift();
}

/**
 * This process's memory history, oldest first, as copies (a caller cannot write into
 * the sampler's ring). Empty until the first sample lands: `startServerMemorySampler`
 * takes one at once, and a page that opens in a process where it never ran gets a
 * fresh sample from the Resource route's own read.
 */
export function getMemoryHistory(limit = MEMORY_HISTORY_LIMIT): MemorySample[] {
  const max = Math.max(0, Math.min(Math.trunc(limit), MEMORY_HISTORY_LIMIT));
  return memoryHistory.slice(Math.max(0, memoryHistory.length - max)).map((sample) => ({ ...sample }));
}

/**
 * Keep the process metered for as long as the process lives. Unref'd, so a
 * sampler never holds the server open, and idempotent, so a hot reload does not
 * stack timers.
 */
export function startServerMemorySampler(intervalMs: number = SAMPLER_INTERVAL_MS): void {
  if (samplerTimer) return;
  samplerTimer = setInterval(() => {
    try {
      const report = sampleServerMemory();
      // Over the managed-memory budget, release what can be released (at most once a minute).
      if (report.overBudget) void maybeApplyPressure(report.at)?.catch(() => {});
    } catch {
      // Reading the process must never be the reason the server has a problem.
    }
  }, intervalMs);
  samplerTimer.unref?.();
  sampleServerMemory();
}

export function stopServerMemorySampler(): void {
  if (samplerTimer) clearInterval(samplerTimer);
  samplerTimer = null;
}

/** The ring emptied — a restart's history is gone, and a test starts from nothing. */
export function clearMemoryHistory(): void {
  memoryHistory.length = 0;
}

export function noteGarbageCollection(at: number = Date.now()): void {
  lastGcAt = at;
}

// --- the pressure valve ----------------------------------------------------
// A release path with no trigger is a code path nobody measures: sessions leave
// on a ten-minute timer, caches never leave at all, and V8 returns pages only
// when its heap is tight. So the valve is a trigger with an order:
//
//   1. the loaded transcripts — the idle byte cap, run at half its budget with
//      no grace, which is the largest store and the one the next read refetches;
//   2. every cache that registered a pruner (lib/cache-registry.ts), halved,
//      coldest entry first;
//   3. V8's garbage collector, when the process was started with `--expose-gc`.
//
// Order matters as much as the steps: collecting before the stores are released
// frees nothing, because every byte is still reachable.
//
// It fires when the process is over PI_WEB_MEMORY_BUDGET_MB of managed memory
// (the heap and the external stores, not RSS), at most once a minute, and on
// request (the debug route's `pressure=1`, the bench). It is
// synchronous work on the main thread — a Map drop and, in dev, a full GC — so
// the interval is the cost control, and the report keeps the last run's actions
// so a drop in the numbers is explainable.

const valve = {
  running: null as Promise<DebugPressureState> | null,
  lastAt: 0,
};

function halve(bytes: number): number {
  return Math.floor(bytes / 2);
}

async function runValve(reason: string, now: number): Promise<DebugPressureState> {
  const actions: DebugPressureAction[] = [];
  let freedBytes = 0;

  // 1. Loaded transcripts the person is not looking at. They live in the Pi SDK runtime, so the
  // valve asks that process to run its own cap and reads the memory it reports. The web process
  // cannot release what it does not hold, and importing the session module here to try would put a
  // second session registry in this process - the exact thing the split exists to prevent.
  try {
    const before = await getRuntimeDiagnostics();
    const cap = before?.limits?.idleCapBytes ?? 0;
    const sweep = await requestIdleSessionCapSweep(cap > 0 ? { maxBytes: halve(cap), graceMs: 0 } : {});
    const after = await getRuntimeDiagnostics();
    const released = sweep?.released?.length ?? 0;
    const freed = before && after && before.memory.rss > after.memory.rss ? before.memory.rss - after.memory.rss : 0;
    if (released > 0 || freed > 0) {
      actions.push({ name: `sessions (runtime released ${released})`, bytesFreed: freed });
      freedBytes += freed;
    }
  } catch (error) {
    console.warn(`[pi-web] memory pressure: the session cap did not run: ${error instanceof Error ? error.message : error}`);
  }

  // 2. The caches, each to half of what it holds.
  const { listCachePruners } = await import("./cache-registry");
  for (const pruner of listCachePruners()) {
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
  const state: DebugPressureState = { at: now, reason, actions, freedBytes, collected };
  lastValve = state;
  valve.lastAt = now;
  const summary = actions.map((action) => `${action.name} -${Math.round(action.bytesFreed / MB)} MB`).join(", ");
  console.log(
    `[pi-web] memory pressure (${reason}): released ${Math.round(freedBytes / MB)} MB` +
    `${summary ? `: ${summary}` : " — nothing was holding"}` +
    `${collected ? ", garbage collected" : ""}`,
  );
  return state;
}

/**
 * Release what can be released. One run at a time; a second call while one is
 * running joins it.
 */
export function applyMemoryPressure(reason = "requested", now: number = Date.now()): Promise<DebugPressureState> {
  if (valve.running) return valve.running;
  const run = runValve(reason, now).finally(() => {
    if (valve.running === run) valve.running = null;
  });
  valve.running = run;
  return run;
}

/** The sampler's trigger: over the managed-memory budget, and not more than once a minute. */
export function maybeApplyPressure(now: number = Date.now()): Promise<DebugPressureState> | null {
  const report = sampleServerMemory(now);
  if (!report.overBudget) return null;
  if (now - valve.lastAt < VALVE_INTERVAL_MS) return null;
  return applyMemoryPressure("over-budget", now);
}

/** The last valve run, for a report that explains a drop. */
export function getLastPressureState(): DebugPressureState | null {
  return lastValve;
}
