import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const { createAutoSave, AUTO_SAVE_DEBOUNCE_MS } = await jiti.import("./auto-save.ts");

/**
 * The editor's auto-save, measured against the races it is built for.
 *
 * The clock is a fake: every case names the moment the request is in flight,
 * the moment the reader types, and the moment the answer arrives. With the
 * platform clock those moments blur into one and the test passes while the
 * component loses keystrokes.
 */

function deferred() {
  let resolve = null;
  let reject = null;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function clock() {
  const state = { now: 0, due: [] };
  const api = {
    setTimer(callback, ms) {
      const timer = { at: state.now + ms, callback };
      state.due.push(timer);
      return timer;
    },
    clearTimer(handle) {
      const index = state.due.indexOf(handle);
      if (index >= 0) state.due.splice(index, 1);
    },
    pending() {
      return state.due.length;
    },
    async advance(ms) {
      state.now += ms;
      state.due.sort((a, b) => a.at - b.at);
      while (state.due.length > 0 && state.due[0].at <= state.now) {
        const timer = state.due.shift();
        timer.callback();
        await api.settle();
      }
    },
    async settle(rounds = 8) {
      for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
    },
  };
  return api;
}

/** A write harness where each request's answer is answered by name. */
function scripted(options = {}) {
  const writes = [];
  const phases = [];
  const settled = [];
  const stale = [];
  const timers = clock();
  const doc = createAutoSave({
    delayMs: options.delayMs ?? 1_000,
    enabled: options.enabled,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    write(content, baseMtime, opts) {
      const gate = deferred();
      const call = { content, baseMtime, overwrite: opts.overwrite, gate };
      writes.push(call);
      return gate.promise;
    },
    onSettled: (content, mtime) => settled.push({ content, mtime }),
    onStaleSave: (content, mtime) => stale.push({ content, mtime }),
    onPhase: (phase, message) => phases.push({ phase, message }),
  });
  const last = () => writes[writes.length - 1];
  const phase = () => phases[phases.length - 1]?.phase ?? null;
  return { doc, writes, phases, settled, stale, timers, last, phase };
}

test("the quiet period is one write, carrying the newest text", async () => {
  const h = scripted();
  h.doc.setBase("2026-01-01T00:00:00.000Z");
  h.doc.setContent("a");
  h.doc.setContent("ab");
  h.doc.setContent("abc");
  assert.equal(h.writes.length, 0, "nothing is written while the reader is typing");
  await h.timers.advance(1_000);
  assert.equal(h.writes.length, 1);
  assert.equal(h.last().content, "abc");
  assert.equal(h.last().baseMtime, "2026-01-01T00:00:00.000Z", "the write carries the disk time the buffer was read at");
  h.last().gate.resolve({ ok: true, mtime: "2026-01-01T00:00:01.000Z" });
  await h.timers.settle();
  assert.equal(h.phase(), "saved");
  assert.deepEqual(h.settled, [{ content: "abc", mtime: "2026-01-01T00:00:01.000Z" }], "the disk holds the buffer, so the buffer may be cleared");
  assert.equal(h.stale.length, 0);
});

test("an edit made while a save is in flight is never cleared by that save", async () => {
  // The race, step by step: `a` is being written while `ab` is typed. The
  // response for `a` says "the disk has a". The buffer is `ab`, and clearing it
  // is the keystroke the reader loses.
  const h = scripted();
  h.doc.setBase("t0");
  h.doc.setContent("a");
  await h.timers.advance(1_000);
  assert.equal(h.writes.length, 1);
  assert.equal(h.last().content, "a");

  h.doc.setContent("ab");
  h.last().gate.resolve({ ok: true, mtime: "t1" });
  await h.timers.settle();

  assert.deepEqual(h.stale, [{ content: "a", mtime: "t1" }], "the viewer is told the disk has the older text and the base moved");
  assert.equal(h.settled.length, 0, "the buffer is NOT cleared");
  assert.equal(h.phase(), "dirty");
  assert.equal(h.doc.isPending(), true);

  // The follow-up carries the newest text, re-based on the write that just landed.
  await h.timers.advance(1_000);
  assert.equal(h.writes.length, 2);
  assert.equal(h.writes[1].content, "ab");
  assert.equal(h.writes[1].baseMtime, "t1", "the follow-up writes against the time the last write produced");
  h.writes[1].gate.resolve({ ok: true, mtime: "t2" });
  await h.timers.settle();
  assert.deepEqual(h.settled, [{ content: "ab", mtime: "t2" }]);
  assert.equal(h.phase(), "saved");
});

test("saves for one file never overlap", async () => {
  const h = scripted();
  let concurrent = 0;
  let maxConcurrent = 0;
  h.doc.setBase("t0");
  h.doc.setContent("a");
  await h.timers.advance(1_000);
  concurrent += 1;
  maxConcurrent = Math.max(maxConcurrent, concurrent);
  // The reader presses Save twice and keeps typing while the first write runs.
  const first = h.doc.save();
  const second = h.doc.save();
  h.doc.setContent("ab");
  h.doc.setContent("abc");
  await Promise.all([first, second]);
  assert.equal(h.writes.length, 1, "a request while one runs is queued, never a second request");

  h.writes[0].gate.resolve({ ok: true, mtime: "t1" });
  await h.timers.settle();
  concurrent -= 1;
  assert.equal(h.writes.length, 2, "the queued press and the newer buffer are honoured after the running write");
  assert.equal(h.writes[1].content, "abc");
  assert.equal(maxConcurrent, 1);
  h.writes[1].gate.resolve({ ok: true, mtime: "t2" });
  await h.timers.settle();
  assert.equal(h.phase(), "saved");
  assert.equal(h.doc.stats().queued >= 2, true);
});

test("an answer for a save that is no longer running changes nothing", async () => {
  // The tab was switched (or the buffer reloaded) mid-write. The late answer
  // must not clear the new buffer, move the base, or repaint the chip.
  const h = scripted();
  h.doc.setBase("t0");
  h.doc.setContent("a");
  await h.timers.advance(1_000);
  const running = h.writes[0];
  await h.doc.stop();
  h.doc.setContent("typed in the next tab");
  running.gate.resolve({ ok: true, mtime: "t1" });
  await h.timers.settle();

  assert.equal(h.settled.length, 0, "the stale answer did not clear a buffer");
  assert.equal(h.stale.length, 0);
  assert.equal(h.doc.base(), "t0", "the stale answer did not move the base time");
  assert.equal(h.writes.length, 1, "the stopped document writes no more");
  assert.equal(h.doc.stats().staleDropped, 1);
});

test("a conflict keeps the buffer, stops the loop, and Overwrite writes", async () => {
  const h = scripted();
  h.doc.setBase("t0");
  h.doc.setContent("mine");
  await h.timers.advance(1_000);
  h.writes[0].gate.resolve({ ok: false, code: "CONFLICT", message: "The file changed on disk." });
  await h.timers.settle();
  assert.equal(h.phase(), "conflict");
  assert.equal(h.doc.isPending(), true, "the buffer is kept");

  // Typing does not restart a save against a refused file.
  h.doc.setContent("mine and more");
  await h.timers.advance(5_000);
  assert.equal(h.writes.length, 1, "no retry loop against a file the server refused");

  const saved = h.doc.save({ overwrite: true });
  await h.timers.settle();
  assert.equal(h.writes.length, 2);
  assert.equal(h.writes[1].overwrite, true);
  assert.equal(h.writes[1].content, "mine and more");
  h.writes[1].gate.resolve({ ok: true, mtime: "t9" });
  assert.equal(await saved, true);
  await h.timers.settle();
  assert.equal(h.phase(), "saved");
});

test("a failed write keeps the buffer and names the failure", async () => {
  const h = scripted();
  h.doc.setBase("t0");
  h.doc.setContent("a");
  await h.timers.advance(1_000);
  h.writes[0].gate.resolve({ ok: false, code: "READ_ONLY", message: "Read-only file system" });
  await h.timers.settle();
  assert.equal(h.phase(), "error");
  assert.deepEqual(h.phases[h.phases.length - 1].message, "Read-only file system");
  assert.equal(h.doc.isPending(), true);
  await h.timers.advance(10_000);
  assert.equal(h.writes.length, 1);
});

test("a buffer cleared while a save runs ends clean", async () => {
  // The reader hit Revert while the write was in flight. The disk's answer for
  // the old text must not resurrect a buffer the reader threw away.
  const h = scripted();
  h.doc.setBase("t0");
  h.doc.setContent("a");
  await h.timers.advance(1_000);
  h.doc.setContent(null);
  h.writes[0].gate.resolve({ ok: true, mtime: "t1" });
  await h.timers.settle();
  assert.equal(h.phase(), "clean");
  assert.equal(h.settled.length, 0);
  assert.equal(h.writes.length, 1, "nothing new is written for a buffer that is gone");
});

test("closing a tab flushes the edits it is holding", async () => {
  const h = scripted();
  h.doc.setBase("t0");
  h.doc.setContent("work");
  // The tab closes before the quiet period expires.
  const stopping = h.doc.stop({ flush: true });
  await h.timers.settle();
  assert.equal(h.writes.length, 1, "the pending buffer is written, not left in memory");
  assert.equal(h.writes[0].content, "work");
  h.writes[0].gate.resolve({ ok: true, mtime: "t1" });
  await stopping;
  assert.equal(h.doc.isPending(), false);
});

test("closing a tab during a slow save writes what the save left behind", async () => {
  const h = scripted();
  h.doc.setBase("t0");
  h.doc.setContent("a");
  await h.timers.advance(1_000);
  h.doc.setContent("ab");
  const stopping = h.doc.stop({ flush: true });
  await h.timers.settle();
  assert.equal(h.writes.length, 1, "the running write is not joined by a second one");
  h.writes[0].gate.resolve({ ok: true, mtime: "t1" });
  await h.timers.settle();
  assert.equal(h.writes.length, 2, "the flush writes the buffer the running save did not carry");
  assert.equal(h.writes[1].content, "ab");
  h.writes[1].gate.resolve({ ok: true, mtime: "t2" });
  await stopping;
  assert.equal(h.doc.isPending(), false);
});

test("a document that may not save itself stays dirty", async () => {
  // The viewer's temp file has no path, and a buffer is only saved by itself
  // while the editor owns it. The machine is told, and it keeps the mark.
  let allowed = false;
  const h = scripted({ enabled: () => allowed });
  h.doc.setBase("t0");
  h.doc.setContent("draft");
  await h.timers.advance(5_000);
  assert.equal(h.writes.length, 0);
  assert.equal(h.phase(), "dirty");
  assert.equal(h.doc.isPending(), true);
  allowed = true;
  // The gate opening does not itself write: the next change arms the quiet period.
  h.doc.setContent("draft edited");
  await h.timers.advance(1_000);
  assert.equal(h.writes.length, 1);
  assert.equal(h.writes[0].content, "draft edited");
  h.writes[0].gate.resolve({ ok: true, mtime: "t1" });
  await h.timers.settle();
  assert.equal(h.phase(), "saved");
});

test("the debounce is the editor's second, and the machine counts what it did", async () => {
  assert.equal(AUTO_SAVE_DEBOUNCE_MS, 1_000);
  const h = scripted();
  h.doc.setBase("t0");
  h.doc.setContent("a");
  await h.timers.advance(999);
  assert.equal(h.writes.length, 0, "one ms early is still typing");
  await h.timers.advance(1);
  assert.equal(h.writes.length, 1);
  h.writes[0].gate.resolve({ ok: true, mtime: "t1" });
  await h.timers.settle();
  const stats = h.doc.stats();
  assert.deepEqual(Object.keys(stats).sort(), ["conflicts", "errors", "followUps", "queued", "staleDropped", "writes"].sort());
  assert.equal(stats.writes, 1);
  assert.equal(stats.conflicts, 0);
});
