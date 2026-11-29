/**
 * What the app spent its time on, in the browser's own clock.
 *
 * The panels this app opens are waited on by several things at once — a fetch, a
 * Monaco chunk, a directory listing, a git read — and a report of "opening a file
 * is slow" cannot say which. A profiler says it in a session that has to be run
 * by hand, and the numbers do not survive a reload.
 *
 * So the app keeps a small ring of named phases: a name, the milliseconds, and a
 * few words of context. `__piPerf.recent()` answers the last marks and
 * `__piPerf.summary()` the per-name count, total, mean and worst, which is what
 * a before-and-after measurement needs. The probe in the Debug panel reads the
 * same object; nothing is printed, logged, sent, or kept beyond the ring.
 *
 * The recorder is cheap by construction: a `performance.now()` pair, an object
 * push, and an eviction when the ring is full. It is on in production for that
 * reason, and it records no content — a mark names a phase and its size, never a
 * file's text, a path outside the workspace, or a session's prompt.
 */

export interface PerfMark {
  /** The phase, in the app's words: `file.open.content`, `editor.monaco.load`. */
  name: string;
  /** Milliseconds the phase took. */
  ms: number;
  /** When it finished (epoch ms), oldest first in the ring. */
  at: number;
  /** A few words of context: a byte count, a language, a cache state. Never content. */
  meta?: Record<string, string | number | boolean>;
}

export interface PerfSummaryEntry {
  count: number;
  totalMs: number;
  meanMs: number;
  maxMs: number;
  lastMs: number;
}

export interface PerfRecorder {
  /** Record a phase that already finished. */
  record(name: string, ms: number, meta?: Record<string, string | number | boolean>): void;
  /** Start a phase; the returned function ends it and records it. */
  start(name: string, meta?: Record<string, string | number | boolean>): (meta?: Record<string, string | number | boolean>) => number;
  /** The last marks, newest first. */
  recent(limit?: number): PerfMark[];
  /** Per name: how often, how much, how bad. */
  summary(): Record<string, PerfSummaryEntry>;
  /** Forget everything (a measurement run starts clean). */
  clear(): void;
}

/** Marks kept in the ring. Enough for a session's openings, bounded for a long one. */
export const PERF_RING_SIZE = 400;

export function createPerfRecorder(ringSize = PERF_RING_SIZE): PerfRecorder {
  const marks: PerfMark[] = [];
  const totals = new Map<string, PerfSummaryEntry>();

  return {
    record(name, ms, meta) {
      const rounded = Math.round(ms * 10) / 10;
      marks.push({ name, ms: rounded, at: Date.now(), ...(meta ? { meta } : {}) });
      if (marks.length > ringSize) marks.splice(0, marks.length - ringSize);
      const entry = totals.get(name) ?? { count: 0, totalMs: 0, meanMs: 0, maxMs: 0, lastMs: 0 };
      entry.count += 1;
      entry.totalMs += rounded;
      entry.meanMs = Math.round((entry.totalMs / entry.count) * 10) / 10;
      entry.maxMs = Math.max(entry.maxMs, rounded);
      entry.lastMs = rounded;
      totals.set(name, entry);
    },

    start(name, meta) {
      const from = performance.now();
      return (endMeta) => {
        const ms = performance.now() - from;
        this.record(name, ms, meta || endMeta ? { ...meta, ...endMeta } : undefined);
        return ms;
      };
    },

    recent(limit = 50) {
      return marks.slice(Math.max(0, marks.length - limit)).reverse();
    },

    summary() {
      return Object.fromEntries([...totals.entries()].sort((a, b) => b[1].totalMs - a[1].totalMs));
    },

    clear() {
      marks.length = 0;
      totals.clear();
    },
  };
}

/** The page's recorder. One per tab, like the listing cache. */
export const perf: PerfRecorder = createPerfRecorder();

/**
 * A debug affordance and a measurement handle: `__piPerf.recent()`,
 * `__piPerf.summary()`, `__piPerf.clear()`.
 */
if (typeof window !== "undefined") {
  (window as unknown as { __piPerf?: PerfRecorder }).__piPerf = perf;
}
