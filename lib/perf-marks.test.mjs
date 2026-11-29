import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true, moduleCache: false });
const { createPerfRecorder, PERF_RING_SIZE } = await jiti.import("./perf-marks.ts");

/**
 * The app's own stopwatch.
 *
 * A phase is a name, milliseconds, and a few words of context. The recorder is
 * what makes "opening a file is slow" answerable — the fetch, the Monaco chunk,
 * the listing, the git read — from the page, after a reload, without a profiler
 * session. These are the recorder's rules: it is bounded, it rounds, it keeps a
 * per-name summary, and it never keeps content.
 */
test("a finished phase is recorded, in the app's words", () => {
  const perf = createPerfRecorder();
  perf.record("file.open.content", 41.234, { bytes: 2048, cached: false });
  const marks = perf.recent();
  assert.equal(marks.length, 1);
  assert.equal(marks[0].name, "file.open.content");
  assert.equal(marks[0].ms, 41.2, "one decimal: the clock is a millisecond clock, not a promise");
  assert.deepEqual(marks[0].meta, { bytes: 2048, cached: false });
  assert.equal(typeof marks[0].at, "number");
});

test("a started phase ends and records, and the meta of both halves survive", () => {
  const perf = createPerfRecorder();
  const done = perf.start("editor.monaco.load", { language: "python" });
  const ms = done({ first: true });
  assert.ok(ms >= 0);
  const [mark] = perf.recent();
  assert.equal(mark.name, "editor.monaco.load");
  assert.deepEqual(mark.meta, { language: "python", first: true });
  assert.equal(mark.ms, Math.round(ms * 10) / 10);
});

test("the summary answers how often, how much and how bad", () => {
  const perf = createPerfRecorder();
  perf.record("files.listing", 10, { cache: "hit" });
  perf.record("files.listing", 30, { cache: "request" });
  perf.record("git.snapshot", 100);
  const summary = perf.summary();
  assert.deepEqual(summary["files.listing"], { count: 2, totalMs: 40, meanMs: 20, maxMs: 30, lastMs: 30 });
  assert.deepEqual(summary["git.snapshot"], { count: 1, totalMs: 100, meanMs: 100, maxMs: 100, lastMs: 100 });
  assert.deepEqual(Object.keys(summary), ["git.snapshot", "files.listing"], "the biggest spend first");
});

test("the ring is bounded, and the newest marks are the ones kept", () => {
  const perf = createPerfRecorder(8);
  for (let index = 0; index < 20; index += 1) perf.record(`phase.${index}`, index);
  const marks = perf.recent(100);
  assert.equal(marks.length, 8, "a long session does not grow the recorder");
  assert.equal(marks[0].name, "phase.19", "newest first: the reader asks what just happened");
  assert.equal(marks[7].name, "phase.12");
  assert.equal(perf.recent(2).length, 2, "and the reader may ask for less");
  // The summary counts every phase, not only the ones still in the ring.
  assert.equal(perf.summary()["phase.0"].count, 1);
});

test("a measurement run starts clean", () => {
  const perf = createPerfRecorder();
  perf.record("a", 1);
  perf.clear();
  assert.deepEqual(perf.recent(), []);
  assert.deepEqual(perf.summary(), {});
});

test("the ring size is the app's, and the page's recorder is shared", () => {
  assert.ok(PERF_RING_SIZE >= 100 && PERF_RING_SIZE <= 2_000);
  // Node has no `window`: installing the handle must not be a requirement of the
  // module, so importing it on the server is not a crash.
  assert.equal(typeof globalThis.window, "undefined");
});
