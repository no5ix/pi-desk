import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const { createAutoSave, AUTO_SAVE_DEBOUNCE_MS, baseFromStamp } = await jiti.import("./auto-save.ts");

/**
 * The editor's auto-save, measured against the races it is built for.
 *
 * The clock is a fake: every case names the moment the request is in flight,
 * the moment the reader types, and the moment the answer arrives. With the
 * platform clock those moments blur into one and the test passes while the
 * component loses keystrokes.
 *
 * The base is a **version stamp** (`{version, mtimeMs}`), not a timestamp string.
 * The version is what the server compares for equality, and the whole reason this
 * file's cases speak in `at(n)` is that a base is now a thing with two answers: the
 * equality a write is checked against, and the ordering that decides whether an
 * answer is allowed to move it backwards.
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

/** The disk's stamp at moment `n`. */
const at = (n) => ({ version: `v${n}`, mtimeMs: n });

/** A write harness where each request's answer is answered by name. */
function scripted(options = {}) {
  const writes = [];
  const phases = [];
  const settled = [];
  const stale = [];
  const staleBases = [];
  const timers = clock();
  const doc = createAutoSave({
    delayMs: options.delayMs ?? 1_000,
    enabled: options.enabled,
    autoEnabled: options.autoEnabled,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    write(content, base, opts) {
      const gate = deferred();
      const call = { content, base, overwrite: opts.overwrite, gate };
      writes.push(call);
      return gate.promise;
    },
    onSettled: (content, base) => settled.push({ content, base }),
    onStaleSave: (content, base) => stale.push({ content, base }),
    onStaleBase: (offered, kept) => staleBases.push({ offered, kept }),
    onPhase: (phase, message) => phases.push({ phase, message }),
  });
  const last = () => writes[writes.length - 1];
  const phase = () => phases[phases.length - 1]?.phase ?? null;
  return { doc, writes, phases, settled, stale, staleBases, timers, last, phase };
}

test("the quiet period is one write, carrying the newest text", async () => {
  const h = scripted();
  h.doc.setBase(at(0));
  h.doc.setContent("a");
  h.doc.setContent("ab");
  h.doc.setContent("abc");
  assert.equal(h.writes.length, 0, "nothing is written while the reader is typing");
  await h.timers.advance(1_000);
  assert.equal(h.writes.length, 1);
  assert.equal(h.last().content, "abc");
  assert.deepEqual(h.last().base, at(0), "the write carries the version the buffer was read at");
  h.last().gate.resolve({ ok: true, base: at(1) });
  await h.timers.settle();
  assert.equal(h.phase(), "saved");
  assert.deepEqual(h.settled, [{ content: "abc", base: at(1) }], "the disk holds the buffer, so the buffer may be cleared");
  assert.equal(h.stale.length, 0);
});

test("an edit made while a save is in flight is never cleared by that save", async () => {
  // The race, step by step: `a` is being written while `ab` is typed. The
  // response for `a` says "the disk has a". The buffer is `ab`, and clearing it
  // is the keystroke the reader loses.
  const h = scripted();
  h.doc.setBase(at(0));
  h.doc.setContent("a");
  await h.timers.advance(1_000);
  assert.equal(h.writes.length, 1);
  assert.equal(h.last().content, "a");

  h.doc.setContent("ab");
  h.last().gate.resolve({ ok: true, base: at(1) });
  await h.timers.settle();

  assert.deepEqual(h.stale, [{ content: "a", base: at(1) }], "the viewer is told the disk has the older text and the base moved");
  assert.equal(h.settled.length, 0, "the buffer is NOT cleared");
  assert.equal(h.phase(), "dirty");
  assert.equal(h.doc.isPending(), true);

  // The follow-up carries the newest text, re-based on the write that just landed.
  await h.timers.advance(1_000);
  assert.equal(h.writes.length, 2);
  assert.equal(h.writes[1].content, "ab");
  assert.deepEqual(h.writes[1].base, at(1), "the follow-up writes against the version the last write produced");
  h.writes[1].gate.resolve({ ok: true, base: at(2) });
  await h.timers.settle();
  assert.deepEqual(h.settled, [{ content: "ab", base: at(2) }]);
  assert.equal(h.phase(), "saved");
});

test("saves for one file never overlap", async () => {
  const h = scripted();
  let concurrent = 0;
  let maxConcurrent = 0;
  h.doc.setBase(at(0));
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

  h.writes[0].gate.resolve({ ok: true, base: at(1) });
  await h.timers.settle();
  concurrent -= 1;
  assert.equal(h.writes.length, 2, "the queued press and the newer buffer are honoured after the running write");
  assert.equal(h.writes[1].content, "abc");
  assert.equal(maxConcurrent, 1);
  h.writes[1].gate.resolve({ ok: true, base: at(2) });
  await h.timers.settle();
  assert.equal(h.phase(), "saved");
  assert.equal(h.doc.stats().queued >= 2, true);
});

test("an answer for a save that is no longer running changes nothing", async () => {
  // The tab was switched (or the buffer reloaded) mid-write. The late answer
  // must not clear the new buffer, move the base, or repaint the chip.
  const h = scripted();
  h.doc.setBase(at(0));
  h.doc.setContent("a");
  await h.timers.advance(1_000);
  const running = h.writes[0];
  await h.doc.stop();
  h.doc.setContent("typed in the next tab");
  running.gate.resolve({ ok: true, base: at(1) });
  await h.timers.settle();

  assert.equal(h.settled.length, 0, "the stale answer did not clear a buffer");
  assert.equal(h.stale.length, 0);
  assert.deepEqual(h.doc.base(), at(0), "the stale answer did not move the base");
  assert.equal(h.writes.length, 1, "the stopped document writes no more");
  assert.equal(h.doc.stats().staleDropped, 1);
});

test("a confirmation read older than the write it confirms does not move the base", async () => {
  // The bug this pins. The save lands, and the viewer also re-reads the file to
  // be sure the disk holds its words. That read was issued **before** the write,
  // so its answer names the older version. A base moved back to it makes the next
  // honest Cmd+S a server-side conflict, and the reader is told the file changed
  // on disk when nothing but the app's own save touched it.
  const h = scripted();
  h.doc.setBase(at(0));
  h.doc.setContent("a");
  await h.timers.advance(1_000);
  h.writes[0].gate.resolve({ ok: true, base: at(2) });
  await h.timers.settle();
  assert.deepEqual(h.doc.base(), at(2), "the write's own answer is the base");

  h.doc.setBase(at(0));
  assert.deepEqual(h.doc.base(), at(2), "the late read did not move the base backwards");
  assert.deepEqual(h.staleBases, [{ offered: at(0), kept: at(2) }], "the refusal is reported, not swallowed");
  assert.equal(h.doc.stats().staleBases, 1);

  // …and the next write goes out against the version the disk actually holds.
  h.doc.setContent("ab");
  await h.timers.advance(1_000);
  assert.deepEqual(h.writes[1].base, at(2), "no conflict, because the base is the disk's version");
});

test("an authoritative base is taken even when it is older", async () => {
  // The first read of a document, a reload, and a watcher frame the viewer accepted
  // are the disk's word: they move the base backwards on purpose, because the file
  // really is that version now.
  const h = scripted();
  h.doc.setBase(at(5));
  h.doc.setBase(at(1), { authoritative: true });
  assert.deepEqual(h.doc.base(), at(1));
  assert.equal(h.doc.stats().staleBases, 0, "an accepted base is not a refusal");
});

test("a base with no version is ordered by its time alone", async () => {
  // A server that answers a read with `mtime` only (the shape a viewer's watch frame
  // carries before any write happened) is a base, and it is ordered by time. Refusing
  // every version-less base would leave a freshly opened file with no base at all, and
  // a write with no base is an unconditional overwrite.
  const h = scripted();
  h.doc.setBase({ version: null, mtimeMs: 500 });
  h.doc.setBase({ version: null, mtimeMs: 400 });
  assert.deepEqual(h.doc.base(), { version: null, mtimeMs: 500 }, "the older time is refused");
  h.doc.setBase({ version: null, mtimeMs: 600 });
  assert.deepEqual(h.doc.base(), { version: null, mtimeMs: 600 }, "the newer time is taken");
});

test("baseFromStamp reads a read payload, a watch frame and a write answer alike", () => {
  assert.deepEqual(
    baseFromStamp({ version: "v7", mtime: "2026-01-01T00:00:01.000Z", mtimeMs: 1_000.4, size: 12 }),
    { version: "v7", mtimeMs: 1_000 },
    "the millisecond count is truncated, not rounded: an ISO round-trip rounds",
  );
  assert.deepEqual(
    baseFromStamp({ mtime: "2026-01-01T00:00:02.000Z" }),
    { version: null, mtimeMs: Date.parse("2026-01-01T00:00:02.000Z") },
    "a payload with only a time is a base ordered by that time",
  );
  assert.equal(baseFromStamp({ size: 12 }), null, "a payload that names no version and no time is no base");
  assert.equal(baseFromStamp(null), null);
});

test("a conflict keeps the buffer, stops the loop, and Overwrite writes", async () => {
  const h = scripted();
  h.doc.setBase(at(0));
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
  h.writes[1].gate.resolve({ ok: true, base: at(9) });
  assert.equal(await saved, true);
  await h.timers.settle();
  assert.equal(h.phase(), "saved");
});

test("a failed write keeps the buffer and names the failure", async () => {
  const h = scripted();
  h.doc.setBase(at(0));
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

test("a write that answers with no stamp still settles, and keeps the base it sent", async () => {
  // A server that answers the route without a stamp (an older build, a proxy that
  // answered the route) must not be read as "the file is gone": the buffer is the
  // disk's content now, so it clears, and the base stays at the version the write
  // went out with. The viewer re-reads the file **authoritatively** in that case
  // (`FileViewer.onSettled`), because the version-less answer cannot re-base it and
  // a base left behind the disk is the false "changed on disk" this file is about.
  const h = scripted();
  h.doc.setBase(at(3));
  h.doc.setContent("a");
  await h.timers.advance(1_000);
  h.writes[0].gate.resolve({ ok: true });
  await h.timers.settle();
  assert.deepEqual(h.settled, [{ content: "a", base: at(3) }]);
  assert.equal(h.phase(), "saved");
  assert.deepEqual(h.doc.base(), at(3), "no stamp means no new information about the disk");
});

test("a buffer cleared while a save runs ends clean", async () => {
  // The reader hit Revert while the write was in flight. The disk's answer for
  // the old text must not resurrect a buffer the reader threw away.
  const h = scripted();
  h.doc.setBase(at(0));
  h.doc.setContent("a");
  await h.timers.advance(1_000);
  h.doc.setContent(null);
  h.writes[0].gate.resolve({ ok: true, base: at(1) });
  await h.timers.settle();
  assert.equal(h.phase(), "clean");
  assert.equal(h.settled.length, 0);
  assert.equal(h.writes.length, 1, "nothing new is written for a buffer that is gone");
});

test("closing a tab flushes the edits it is holding", async () => {
  const h = scripted();
  h.doc.setBase(at(0));
  h.doc.setContent("work");
  // The tab closes before the quiet period expires.
  const stopping = h.doc.stop({ flush: true });
  await h.timers.settle();
  assert.equal(h.writes.length, 1, "the pending buffer is written, not left in memory");
  assert.equal(h.writes[0].content, "work");
  h.writes[0].gate.resolve({ ok: true, base: at(1) });
  await stopping;
  assert.equal(h.doc.isPending(), false);
});

test("closing a tab during a slow save writes what the save left behind", async () => {
  const h = scripted();
  h.doc.setBase(at(0));
  h.doc.setContent("a");
  await h.timers.advance(1_000);
  h.doc.setContent("ab");
  const stopping = h.doc.stop({ flush: true });
  await h.timers.settle();
  assert.equal(h.writes.length, 1, "the running write is not joined by a second one");
  h.writes[0].gate.resolve({ ok: true, base: at(1) });
  await h.timers.settle();
  assert.equal(h.writes.length, 2, "the flush writes the buffer the running save did not carry");
  assert.equal(h.writes[1].content, "ab");
  h.writes[1].gate.resolve({ ok: true, base: at(2) });
  await stopping;
  assert.equal(h.doc.isPending(), false);
});

test("a document that may not save itself stays dirty", async () => {
  // The viewer's temp file has no path, and a buffer is only saved by itself
  // while the editor owns it. The machine is told, and it keeps the mark.
  let allowed = false;
  const h = scripted({ enabled: () => allowed });
  h.doc.setBase(at(0));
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
  h.writes[0].gate.resolve({ ok: true, base: at(1) });
  await h.timers.settle();
  assert.equal(h.phase(), "saved");
});

test("the debounce is the editor's second, and the machine counts what it did", async () => {
  assert.equal(AUTO_SAVE_DEBOUNCE_MS, 1_000);
  const h = scripted();
  h.doc.setBase(at(0));
  h.doc.setContent("a");
  await h.timers.advance(999);
  assert.equal(h.writes.length, 0, "one ms early is still typing");
  await h.timers.advance(1);
  assert.equal(h.writes.length, 1);
  h.writes[0].gate.resolve({ ok: true, base: at(1) });
  await h.timers.settle();
  const stats = h.doc.stats();
  assert.deepEqual(
    Object.keys(stats).sort(),
    ["conflicts", "errors", "followUps", "queued", "staleBases", "staleDropped", "writes"].sort(),
  );
  assert.equal(stats.writes, 1);
  assert.equal(stats.conflicts, 0);
});

test("Settings' auto save switch shuts the machine's own writes, and never a press", async () => {
  // `lib/editor/auto-save-settings.ts` is the app's switch, and it lands on
  // `autoEnabled`, kept apart from `enabled` on purpose: `enabled` answers "can this
  // document be written where it lies" (a scratch buffer with no writer: no save of
  // any kind), this answers "may we do it without being asked". A reader who switched
  // auto save off still presses Cmd+S, and a press must land.
  let allowed = false;
  const h = scripted({ autoEnabled: () => allowed });
  h.doc.setBase(at(0));
  h.doc.setContent("a");
  await h.timers.advance(5_000);
  assert.equal(h.writes.length, 0, "off: the quiet period writes nothing");
  assert.equal(h.phase(), "dirty", "off: the buffer says unsaved, so the tab keeps its dot");
  assert.equal(h.doc.isPending(), true, "off: the words are the reader's, not the disk's");

  const pressed = h.doc.save();
  assert.equal(h.writes.length, 1, "off: a save the reader asked for still writes");
  assert.equal(h.writes[0].content, "a");
  h.writes[0].gate.resolve({ ok: true, base: at(1) });
  assert.equal(await pressed, true);
  await h.timers.settle();
  assert.equal(h.phase(), "saved");

  h.doc.setContent("ab");
  await h.timers.advance(5_000);
  assert.equal(h.writes.length, 1, "off: typing after a press is again left to the reader");

  allowed = true;
  h.doc.setContent("abc");
  await h.timers.advance(1_000);
  assert.equal(h.writes.length, 2, "on: the next keystroke's quiet period writes again");
  h.writes[1].gate.resolve({ ok: true, base: at(2) });
  await h.timers.settle();
  assert.equal(h.phase(), "saved");
});

test("the switch is asked at the tick, so off inside the quiet period writes nothing", async () => {
  // The reader flips the switch while the timer is already armed. A machine that
  // asked only when arming would write a file after the reader said not to.
  let allowed = true;
  const h = scripted({ autoEnabled: () => allowed });
  h.doc.setBase(at(0));
  h.doc.setContent("a");
  allowed = false;
  await h.timers.advance(5_000);
  assert.equal(h.writes.length, 0, "the armed timer is not a request");
  assert.equal(h.phase(), "dirty");
  assert.equal(h.doc.isPending(), true);
});

test("the follow-up a write leaves behind is auto save's, not a demand", async () => {
  // `a` is in flight, `ab` is typed, and the reader switches off before the answer
  // lands. The write of `ab` would be the machine writing by itself, so the buffer
  // stays dirty — and the answer for `a` still must not clear the newer buffer.
  let allowed = true;
  const h = scripted({ autoEnabled: () => allowed });
  h.doc.setBase(at(0));
  h.doc.setContent("a");
  await h.timers.advance(1_000);
  assert.equal(h.writes.length, 1);
  h.doc.setContent("ab");
  allowed = false;
  h.writes[0].gate.resolve({ ok: true, base: at(1) });
  await h.timers.settle();
  assert.equal(h.writes.length, 1, "off: the newer buffer is not written by itself");
  assert.equal(h.phase(), "dirty");
  assert.equal(h.doc.isPending(), true);
  assert.equal(h.stale.length, 1, "the disk holding `a` is told to the viewer as older than `ab`");
});

test("a closing tab's flush is the viewer's call, ungated by the switch", async () => {
  // The machine writes what it is asked to write. The switch decides whether a
  // closing tab *asks*, in `components/FileViewer.tsx` — the scratch buffer the
  // shell can write where it lies is flushed with auto save off, and a path-backed
  // document is not. Keeping the flush ungated here is what lets that be the
  // viewer's decision, in one place, with the document's own facts in hand.
  const h = scripted({ autoEnabled: () => false });
  h.doc.setBase(at(0));
  h.doc.setContent("scratch");
  const stopping = h.doc.stop({ flush: true });
  assert.equal(h.writes.length, 1, "a flush that was asked for is a demand, like a press");
  h.writes[0].gate.resolve({ ok: true, base: at(1) });
  await stopping;
  assert.equal(h.doc.isPending(), false);
});

test("two machines on one path: the writes queue at the path, and a sibling's stamp moves the base", async () => {
  // The same file open in two viewers means two machines over one disk. The write
  // slot is keyed by the resolved path, not the viewer: the sibling's write queues
  // behind the one in flight, and the version that write leaves behind is the
  // sibling's base when its own request finally leaves — not the stale version that
  // answered its save with a CONFLICT manufactured by its own other window.
  const aWrites = [];
  const bWrites = [];
  const timersA = clock();
  const timersB = clock();
  const gateA = deferred();
  const docA = createAutoSave({
    delayMs: 1_000,
    setTimer: timersA.setTimer,
    clearTimer: timersA.clearTimer,
    pathKey: () => "/abs/file.md",
    onSettled() {},
    onStaleSave() {},
    onPhase() {},
    write(content, base) {
      aWrites.push({ content, base });
      return gateA.promise.then(() => ({ ok: true, base: at(3) }));
    },
  });
  const docB = createAutoSave({
    delayMs: 1_000,
    setTimer: timersB.setTimer,
    clearTimer: timersB.clearTimer,
    pathKey: () => "/abs/file.md",
    onSettled() {},
    onStaleSave() {},
    onPhase() {},
    write(content, base) {
      bWrites.push({ content, base });
      return Promise.resolve({ ok: true, base: at(4) });
    },
  });
  docA.setBase(at(1), { authoritative: true });
  docA.setContent("a");
  docB.setBase(at(1), { authoritative: true });
  docB.setContent("b");

  const runningA = docA.save();
  await timersA.settle();
  assert.equal(aWrites.length, 1, "A's write left");
  assert.equal(aWrites[0].base.version, "v1");

  const runningB = docB.save();
  await timersB.settle();
  assert.equal(bWrites.length, 0, "B does not write while A's write is in flight — the slot is the file");

  gateA.resolve();
  assert.equal(await runningA, true, "A's write landed");
  assert.equal(await runningB, true, "B's turn comes");
  assert.equal(bWrites.length, 1);
  assert.equal(bWrites[0].content, "b", "B writes its own buffer");
  assert.equal(bWrites[0].base.version, "v3", "B's request carries the version A's write left behind, not the version it queued at");
  assert.equal(docB.phase(), "saved", "the sibling's write is news about the disk, not a conflict");
  assert.equal(docA.phase(), "saved");
});

test("a machine without a pathKey keeps the old one-machine serialization", async () => {
  const h = scripted();
  h.doc.setBase(at(1), { authoritative: true });
  h.doc.setContent("a");
  const first = h.doc.save();
  const second = h.doc.save();
  await h.timers.settle();
  assert.equal(h.writes.length, 1, "one write in flight, the press queued");
  h.writes[0].gate.resolve({ ok: true, base: at(2) });
  await first;
  await second;
  assert.ok(h.writes.length >= 1);
});
