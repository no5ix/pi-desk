// A persisted, incremental daily aggregation of token usage.
//
// The Tasks page chart answers "input and output per calendar day" for any
// week or month the user navigates to. Building that by reading every session
// transcript on each render is not on: this machine's sessions are 1.1 GB and
// 789 files. So the store keeps, per session file, the byte offset its last
// read stopped at and the day buckets that read produced, and a sweep only
// touches a file whose size or mtime moved.
//
// Two properties make the answer trustworthy:
//
//   - **A record is counted once.** pi appends to a transcript and the store
//     resumes at the byte it stopped at, so a refresh reads the new bytes and
//     nothing else. Repeated sweeps, restarts and reloads add nothing.
//   - **The totals are derived, never stored.** The file holds per-source day
//     buckets and the totals in memory are their sum, rebuilt from the sources
//     at load. A totals map that drifted from its sources cannot exist.
//
// A file whose bytes shrank, whose inode changed, or that is gone is
// reconciled: its contribution is subtracted and it is rescanned (or dropped),
// so a rewritten transcript is a rescan, never a double count.
//
// Coverage is per file: a source scanned to its end is complete for its whole
// life, so a sweep for one month fills in every older day that file holds.
// Files whose last activity predates the requested period are not candidates
// for that period, which is what keeps a first request cheap on a machine with
// a year of history.

import { readdir, stat } from "node:fs/promises";
import { mkdirSync, readFileSync, type Dirent } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { writePrivateFileAtomicSync } from "../atomic-file.ts";
import { registerCachePruner } from "../cache-registry.ts";
import { daysInRange } from "./dates.ts";
import { scanUsageTail, type DayTokens } from "./scan.ts";
import type { DailyUsageResponse } from "../usage-daily-types.ts";

const VERSION = 1;

/** A file untouched since this many ms before the period start is not a candidate. */
const CANDIDATE_SLACK_MS = 24 * 60 * 60 * 1000;

/** A sweep younger than this is reused; navigating between periods is free. */
export const SWEEP_TTL_MS = 15_000;

const MAX_CONCURRENT_SCANS = 8;

/** One session file's share of the aggregation. */
export interface UsageSourceRecord {
  /** Bytes the last read saw. */
  size: number;
  mtimeMs: number;
  /** Inode the last read saw; a replacement at the same path is a rescan. */
  ino: number;
  /** Byte offset to resume from; `size` means the file is fully counted. */
  offset: number;
  /** Day key -> tokens this file contributed. Summing these is the store. */
  days: Record<string, DayTokens>;
}

interface StoreState {
  loaded: boolean;
  /** Absolute transcript path -> its contribution. */
  sources: Map<string, UsageSourceRecord>;
  /** Day key -> the sum over every source. Derived, never persisted. */
  totals: Map<string, DayTokens>;
  /** When the last sweep finished (ms), used by the sweep TTL. */
  sweptAt: number;
  /** The range the last sweep covered, so a wider range re-sweeps sooner. */
  sweptFrom: number;
  sweptTo: number;
  dirty: boolean;
  /** True when the derived totals were taken back (memory pressure) and must be rebuilt from the sources. */
  totalsDirty: boolean;
  sweep: Promise<void> | null;
  /** Transcripts skipped for want of a candidate test, last sweep. */
  lastSkipped: number;
  lastScanned: number;
}

const STATES: Map<string, StoreState> = (() => {
  const key = "pi-web:usage-daily-stores";
  const host = globalThis as typeof globalThis & { [key]?: Map<string, StoreState> };
  host[key] ??= new Map();
  return host[key];
})();

export interface UsageStoreOptions {
  /** Where `pi-web/usage-daily.json` lives. Defaults to pi's agent directory. */
  agentDir?: string;
  /** Where the `.jsonl` transcripts live. Defaults to `<agentDir>/sessions`. */
  sessionsDir?: string;
  /** The aggregation file itself; wins over `agentDir`. */
  storePath?: string;
  /** Injectable clock, for tests. */
  now?: () => number;
  /** Read the transcripts again even when the last sweep is young. */
  force?: boolean;
}

export function usageDailyStorePath(agentDir = getAgentDir()): string {
  return join(agentDir, "pi-web", "usage-daily.json");
}

function resolveStorePath(options: UsageStoreOptions): string {
  return options.storePath ?? usageDailyStorePath(options.agentDir ?? getAgentDir());
}

function resolveSessionsDir(options: UsageStoreOptions): string {
  return options.sessionsDir ?? join(options.agentDir ?? getAgentDir(), "sessions");
}

function emptyState(): StoreState {
  return {
    loaded: false,
    sources: new Map(),
    totals: new Map(),
    sweptAt: 0,
    sweptFrom: 0,
    sweptTo: 0,
    dirty: false,
    totalsDirty: false,
    sweep: null,
    lastSkipped: 0,
    lastScanned: 0,
  };
}

function getState(storePath: string): StoreState {
  let state = STATES.get(storePath);
  if (!state) {
    state = emptyState();
    STATES.set(storePath, state);
  }
  return state;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseDayTokens(value: unknown): DayTokens | null {
  if (!isRecord(value)) return null;
  const input = value.input;
  const output = value.output;
  if (typeof input !== "number" || !Number.isFinite(input) || input < 0) return null;
  if (typeof output !== "number" || !Number.isFinite(output) || output < 0) return null;
  return { input, output };
}

function parseSource(value: unknown): Omit<UsageSourceRecord, "ino"> | null {
  if (!isRecord(value)) return null;
  const { size, mtimeMs, offset, days } = value;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) return null;
  if (typeof mtimeMs !== "number" || !Number.isFinite(mtimeMs)) return null;
  if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) return null;
  if (offset > size) return null;
  if (!isRecord(days)) return null;
  const parsed: Record<string, DayTokens> = {};
  for (const [key, raw] of Object.entries(days)) {
    const tokens = parseDayTokens(raw);
    if (tokens) parsed[key] = tokens;
  }
  return { size, mtimeMs, offset, days: parsed };
}

function addToTotals(state: StoreState, days: Record<string, DayTokens>, sign: 1 | -1): void {
  for (const [key, tokens] of Object.entries(days)) {
    const day = state.totals.get(key) ?? { input: 0, output: 0 };
    day.input += sign * tokens.input;
    day.output += sign * tokens.output;
    if (day.input <= 0 && day.output <= 0) state.totals.delete(key);
    else state.totals.set(key, day);
  }
}

/**
 * Read the persisted store. A missing, unreadable, or version-mismatched file
 * is a cold rebuild, never an error the chart shows: the sources are all
 * derivable from the transcripts.
 */
function loadStore(state: StoreState, storePath: string): void {
  if (state.loaded) return;
  state.loaded = true;
  state.sources.clear();
  state.totals.clear();
  let raw: string;
  try {
    raw = readFileSync(storePath, "utf8");
  } catch {
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }
  if (!isRecord(parsed) || parsed.version !== VERSION || !isRecord(parsed.sources)) {
    // A store this version cannot read is thrown away and rebuilt from source.
    state.sweptAt = 0;
    state.totalsDirty = true;
    return;
  }
  for (const [path, value] of Object.entries(parsed.sources)) {
    const source = parseSource(value);
    if (!source) continue;
    const rawIno = (value as Record<string, unknown>).ino;
    const record: UsageSourceRecord = { ...source, ino: typeof rawIno === "number" && Number.isSafeInteger(rawIno) ? rawIno : -1 };
    state.sources.set(path, record);
    addToTotals(state, record.days, 1);
  }
  // The file's own `sweptAt` is deliberately not honoured: the first read after a
  // start sweeps, so a transcript written while the app was down is folded in
  // before the chart answers anything. The chart's numbers come from the
  // transcripts, never from a timestamp in a cache.
}

const persistQueued = new Set<string>();

function queuePersist(state: StoreState, storePath: string): void {
  if (!state.dirty) return;
  state.dirty = false;
  if (persistQueued.has(storePath)) return;
  persistQueued.add(storePath);
  queueMicrotask(() => {
    persistQueued.delete(storePath);
    const sources: Record<string, UsageSourceRecord> = {};
    for (const [path, record] of state.sources) sources[path] = record;
    try {
      mkdirSync(join(storePath, ".."), { recursive: true });
      writePrivateFileAtomicSync(storePath, JSON.stringify({ version: VERSION, sweptAt: state.sweptAt, sources }));
    } catch {
      // Persistence is best-effort: the in-memory store keeps answering, and the
      // next start rebuilds whatever is missing from the transcripts.
    }
  });
}

/** Every `.jsonl` transcript under the sessions root, project dirs included. */
export async function enumerateUsageSessions(sessionsDir: string): Promise<string[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(sessionsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const dirs = entries.filter((entry) => entry.isDirectory() || entry.isSymbolicLink());
  const files: string[] = [];
  for (const dir of dirs) {
    const dirPath = join(sessionsDir, dir.name);
    try {
      for (const name of await readdir(dirPath)) if (name.endsWith(".jsonl")) files.push(join(dirPath, name));
    } catch {
      // An unreadable project dir is absent, the same semantics the session scanner uses.
    }
  }
  return files;
}

async function runPool(files: string[], worker: (filePath: string) => Promise<void>): Promise<void> {
  let next = 0;
  const inFlight = new Set<Promise<void>>();
  while (next < files.length || inFlight.size > 0) {
    while (next < files.length && inFlight.size < MAX_CONCURRENT_SCANS) {
      const filePath = files[next++];
      const task = worker(filePath).finally(() => inFlight.delete(task));
      inFlight.add(task);
    }
    if (inFlight.size > 0) await Promise.race(inFlight);
  }
}

function resetSource(state: StoreState, path: string): UsageSourceRecord {
  const previous = state.sources.get(path);
  if (previous) addToTotals(state, previous.days, -1);
  const fresh: UsageSourceRecord = { size: 0, mtimeMs: 0, ino: -1, offset: 0, days: {} };
  state.sources.set(path, fresh);
  return fresh;
}

function mergeSourceDays(state: StoreState, record: UsageSourceRecord, days: Map<string, DayTokens>): void {
  for (const [key, tokens] of days) {
    const current = record.days[key] ?? { input: 0, output: 0 };
    current.input += tokens.input;
    current.output += tokens.output;
    record.days[key] = current;
  }
  addToTotals(state, Object.fromEntries(days), 1);
}

/**
 * Fold in whatever the transcripts gained.
 *
 * Only files whose size or mtime moved are read, and a file read before is read
 * from its stored byte offset, so the steady-state cost of a sweep is one
 * `stat` per transcript and nothing else. A file the store has never seen is a
 * candidate only while its lifetime can overlap the period: written before it
 * ended, and (where the filesystem records birthtime) created no later than it.
 * That is what keeps a first request for a month in 2022 from reading every
 * transcript written since.
 */
async function sweep(state: StoreState, storePath: string, sessionsDir: string, from: number, to: number, now: number): Promise<void> {
  const files = await enumerateUsageSessions(sessionsDir);
  const present = new Set(files);
  for (const path of [...state.sources.keys()]) {
    if (!present.has(path)) {
      // Deleted transcript: subtract its contribution so the totals stay the sum.
      const gone = state.sources.get(path);
      if (gone) addToTotals(state, gone.days, -1);
      state.sources.delete(path);
      state.dirty = true;
    }
  }
  const floor = from - CANDIDATE_SLACK_MS;
  let scanned = 0;
  let skipped = 0;
  await runPool(files, async (filePath) => {
    const info = await stat(filePath).catch(() => null);
    if (!info) return;
    const known = state.sources.get(filePath);
    const unchanged = known && known.size === info.size && known.mtimeMs === info.mtimeMs && known.ino === info.ino && known.offset >= info.size;
    if (unchanged) return;
    // A transcript last written before the period began, or created after it
    // ended, holds no usage in it. Birthtime is 0 on a filesystem that does not
    // record it, and 0 never exceeds a period bound, so an unknown birthtime is
    // simply not a reason to skip.
    if (!known && (info.mtimeMs < floor || info.birthtimeMs > to + CANDIDATE_SLACK_MS)) {
      skipped += 1;
      return;
    }
    let record = known;
    if (!record) record = { size: 0, mtimeMs: 0, ino: info.ino, offset: 0, days: {} };
    state.sources.set(filePath, record);
    if (record.ino !== -1 && info.ino !== record.ino) record = resetSource(state, filePath);
    if (info.size < record.offset) {
      // Truncated or rewritten: the bytes already counted are not the bytes on
      // disk any more, so the file's whole contribution starts over.
      record = resetSource(state, filePath);
    }
    const scan = await scanUsageTail(filePath, record.offset).catch(() => null);
    if (!scan) return;
    scanned += 1;
    record.size = info.size;
    record.mtimeMs = info.mtimeMs;
    record.ino = info.ino;
    record.offset = scan.offset;
    if (scan.days.size > 0) {
      mergeSourceDays(state, record, scan.days);
      state.dirty = true;
    }
  });
  state.sweptAt = now;
  state.sweptFrom = from;
  state.sweptTo = to;
  state.lastScanned = scanned;
  state.lastSkipped = skipped;
  queuePersist(state, storePath);
}

/**
 * Rebuild the derived totals from the sources the pruner kept. The totals are
 * a sum of the sources, never independent data, so rebuilding is exact and
 * bounded by what is already in memory. Called at every read: without it the
 * memory valve's drop would leave the chart answering "no tokens used" for a
 * period the transcripts plainly filled.
 */
function rebuildTotalsFromSources(state: StoreState): void {
  if (!state.totalsDirty) return;
  state.totalsDirty = false;
  state.totals.clear();
  for (const record of state.sources.values()) addToTotals(state, record.days, 1);
}

/**
 * Bring the aggregation up to date for [from, to) when it is stale.
 *
 * A sweep younger than `SWEEP_TTL_MS` that already covered the period is
 * reused, and concurrent callers share one in-flight sweep, so rapid
 * navigation over weeks costs no re-reads.
 */
export async function refreshDailyUsage(
  from: number,
  to: number,
  options: UsageStoreOptions & { force?: boolean } = {},
): Promise<void> {
  const storePath = resolveStorePath(options);
  const sessionsDir = resolveSessionsDir(options);
  const now = options.now?.() ?? Date.now();
  const state = getState(storePath);
  loadStore(state, storePath);
  rebuildTotalsFromSources(state);
  if (state.sweep) return state.sweep;
  const covered = state.sweptAt > 0 && now - state.sweptAt < SWEEP_TTL_MS && state.sweptFrom <= from && state.sweptTo >= to;
  if (covered && !options.force) return;
  const run = sweep(state, storePath, sessionsDir, from, to, now).finally(() => {
    if (state.sweep === run) state.sweep = null;
  });
  state.sweep = run;
  await run;
}

/** Read the aggregation without sweeping: the answer a warm query takes. */
export function readDailyUsage(from: number, to: number, options: UsageStoreOptions = {}): DailyUsageResponse {
  const storePath = resolveStorePath(options);
  const state = getState(storePath);
  loadStore(state, storePath);
  rebuildTotalsFromSources(state);
  const days = daysInRange(from, to).map((day) => {
    const tokens = state.totals.get(day.key);
    return { key: day.key, at: day.at, input: tokens?.input ?? 0, output: tokens?.output ?? 0 };
  });
  const totals = { input: 0, output: 0, total: 0 };
  let max = 0;
  let peakKey: string | null = null;
  for (const day of days) {
    totals.input += day.input;
    totals.output += day.output;
    const total = day.input + day.output;
    if (total > max) {
      max = total;
      peakKey = day.key;
    }
  }
  totals.total = totals.input + totals.output;
  return { from, to, days, totals, max, peakKey, generatedAt: options.now?.() ?? Date.now() };
}

/**
 * Daily input/output totals for every local day in [from, to), zeros included.
 * Sweeps the transcripts first, coalesced and TTL-gated.
 */
export async function getDailyUsage(from: number, to: number, options: UsageStoreOptions = {}): Promise<DailyUsageResponse> {
  await refreshDailyUsage(from, to, options);
  return readDailyUsage(from, to, options);
}

/**
 * Throw the aggregation away and rebuild it from the transcripts. The repair
 * path: a version bump, a store that does not add up, a hand-edited file.
 */
export async function rebuildDailyUsage(from: number, to: number, options: UsageStoreOptions = {}): Promise<DailyUsageResponse> {
  const storePath = resolveStorePath(options);
  const sessionsDir = resolveSessionsDir(options);
  const now = options.now?.() ?? Date.now();
  const state = getState(storePath);
  if (state.sweep) await state.sweep.catch(() => undefined);
  state.sources.clear();
  state.totals.clear();
  state.sweptAt = 0;
  state.sweptFrom = 0;
  state.sweptTo = 0;
  state.dirty = true;
  state.totalsDirty = false;
  // Set by hand: a rebuild ignores the file it is replacing and reads the
  // transcripts, which are the source of truth. The whole range is swept, so the
  // store comes back complete for every period, not only the asked one.
  state.loaded = true;
  await sweep(state, storePath, sessionsDir, 0, Number.MAX_SAFE_INTEGER, now);
  return readDailyUsage(from, to, options);
}

/**
 * Drop the in-memory store for one path, keeping the file on disk. The next
 * read loads from the file, which is what a restart does: this is how
 * "survives a reload, and does not count anything twice" is tested.
 */
export function forgetDailyUsageStore(options: UsageStoreOptions = {}): void {
  STATES.delete(resolveStorePath(options));
}

// --- memory pressure (lib/server-memory.ts) --------------------------------
// The sources are the store: dropping them would mean re-reading transcripts to
// answer an old month, which is the cost this whole module exists to avoid. The
// `totals` map is derived, so the valve can take it back at no cost at all.

/** Bytes of day buckets the store holds, counted over the source records. */
export function dailyUsageStoreBytes(options: UsageStoreOptions = {}): number {
  const state = getState(resolveStorePath(options));
  let bytes = 0;
  for (const record of state.sources.values()) bytes += Object.keys(record.days).length * 32 + 48;
  for (const day of state.totals.values()) bytes += 32 + (day.input > 0 ? 8 : 0) + (day.output > 0 ? 8 : 0);
  return bytes;
}

/**
 * Give bytes back by dropping the derived totals map, oldest day first. The
 * next read rebuilds it from the sources, which are kept — and it does:
 * `totalsDirty` is what makes that promise true. Dropping the totals without
 * marking them rebuildable is how the chart came to answer "no tokens used in
 * this period" for a period the transcripts plainly filled, for as long as the
 * process lived: the sweep skips a transcript whose bytes did not move, so
 * nothing would ever have added the dropped days back.
 */
export function shrinkDailyUsageStore(targetBytes: number, options: UsageStoreOptions = {}): number {
  const state = getState(resolveStorePath(options));
  const before = dailyUsageStoreBytes(options);
  let total = before;
  while (total > Math.max(0, targetBytes) && state.totals.size > 0) {
    const oldest = state.totals.keys().next().value;
    if (oldest === undefined) break;
    state.totals.delete(oldest);
    total -= 48;
    state.totalsDirty = true;
  }
  return Math.max(0, before - total);
}

registerCachePruner({
  name: "daily usage aggregation",
  // Aggregated from the session files and persisted: a released day is re-read.
  priority: 2,
  bytes: () => dailyUsageStoreBytes(),
  prune: (targetBytes) => shrinkDailyUsageStore(targetBytes),
});

/** What the last sweep did, for the debug meter and tests. */
export function dailyUsageStats(options: UsageStoreOptions = {}): {
  sources: number;
  scannedFiles: number;
  skippedFiles: number;
  sweptAt: number;
  complete: number;
} {
  const state = getState(resolveStorePath(options));
  let complete = 0;
  for (const record of state.sources.values()) if (record.offset >= record.size) complete += 1;
  return {
    sources: state.sources.size,
    scannedFiles: state.lastScanned,
    skippedFiles: state.lastSkipped,
    sweptAt: state.sweptAt,
    complete,
  };
}
