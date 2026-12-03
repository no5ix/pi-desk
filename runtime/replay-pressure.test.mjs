// The replay window under a long run, in one process.
//
// The report this branch starts from is a runtime that had been up for 32 hours. The window's budget
// was named in the code (`RUNTIME_REPLAY_MAX_BYTES`, `RUNTIME_REPLAY_MAX_EVENTS`) and the retention
// loop honoured neither for one large frame, so "the window is 24 MB" was a sentence nobody measured.
// This suite is that measurement: twenty thousand frames of mixed size, a quarter of them over the
// per-event ceiling, and the assertions are the bounds themselves.
//
// It asserts bytes, not messages: 4 000 frames of a tool's output is the case that made the count
// bound meaningless.

import assert from "node:assert/strict";
import test from "node:test";

import { RuntimeEventLog } from "./events.ts";

const MAX_EVENTS = 2_000;
const MAX_BYTES = 6 * 1024 * 1024;
const MAX_FRAME_BYTES = 512 * 1024;

function newLog() {
  return new RuntimeEventLog("rt-pressure", MAX_EVENTS, MAX_BYTES, MAX_FRAME_BYTES);
}

/**
 * Sizes a run actually produces: a token frame, a tool call, a tool result with output, a patched
 * file in text that is not ASCII (the case a `.length` measure under-counts by half).
 * Deterministic - a memory test that varies is a memory test that flakes.
 */
function publish(log, count) {
  for (let i = 0; i < count; i += 1) {
    const kind = i % 4;
    const payload = kind === 0
      ? { type: "text", text: `frame ${i}` }
      : kind === 1
        ? { type: "tool_call", name: "bash", args: { command: `sed -n ${i}p big.txt` } }
        : kind === 2
          ? { type: "tool_result", content: "x".repeat(20_000 * (1 + (i % 40))) }
          : { type: "tool_result", content: "字".repeat(100 * (1 + (i % 12))) };
    log.publish(`session-${String(i % 7)}`, "session_event", payload);
  }
}

test("twenty thousand frames: the window stays inside every bound it names", () => {
  const log = newLog();
  const delivered = [];
  const release = log.subscribe((frame) => delivered.push(frame));
  publish(log, 20_000);
  release();

  const window = log.window;
  assert.ok(window.events > 0, "the window is not empty");
  assert.ok(window.events <= MAX_EVENTS, `events ${window.events} <= ${MAX_EVENTS}`);
  assert.ok(window.bytes <= MAX_BYTES, `bytes ${window.bytes} <= ${MAX_BYTES}`);

  // Counters are facts, not decoration: what went in, what the budgets trimmed, what the per-event
  // ceiling refused. `dropped` counts every frame the window no longer carries.
  assert.equal(log.counters.published, 20_000);
  assert.ok(log.counters.dropped > 0, "frames were trimmed");
  assert.ok(log.counters.unretained > 0, "oversized frames were refused retention");
  assert.ok(log.counters.unretainedBytes > MAX_BYTES, "the refused bytes are counted, so the report can say what the ceiling kept out");
  assert.equal(log.counters.retained, window.events, "the counters and the window agree");
  assert.equal(log.counters.retainedBytes, window.bytes, "and agree on bytes");
  // The arithmetic of a log: everything published is retained, trimmed by the budgets, or refused by
  // the ceiling. The third group never entered the window, so it is not a "drop" - the report shows
  // it separately, which is what lets an operator tell "my client was behind" from "one tool result
  // was bigger than the ceiling".
  assert.equal(
    log.counters.retained + log.counters.dropped + log.counters.unretained,
    log.counters.published,
    "published == retained + trimmed + refused",
  );

  // Live delivery is not a retention decision: a subscriber that was there got every frame, at every
  // size. Cutting a live client's frame to protect a buffer the client is draining is the bug this
  // separation exists to prevent.
  assert.equal(delivered.length, 20_000, "delivery is not a retention decision");
});

test("the window does not grow with the run: the same bounds at 200 frames and at 200 000", () => {
  const small = newLog();
  publish(small, 200);
  const big = newLog();
  publish(big, 200_000);

  assert.ok(big.window.bytes <= MAX_BYTES, "the byte bound holds at 200 000 frames");
  assert.ok(big.window.events <= MAX_EVENTS, "the count bound holds at 200 000 frames");
  assert.ok(
    big.window.bytes <= small.window.bytes + MAX_BYTES,
    `a thousand times the traffic is not a thousand times the window: ${small.window.bytes} -> ${big.window.bytes}`,
  );
  // The newest frames are the ones kept: a window holding the run's first frames replays nothing a
  // client can use.
  assert.ok(big.oldestSeq > small.oldestSeq, "the window is the tail of the run, not its head");
});

test("a client behind the ceiling is told there is a gap, and a client that is not is not", async () => {
  const log = newLog();
  const delivered = [];
  const release = log.subscribe((frame) => delivered.push(frame));
  publish(log, 4_000);
  release();

  // A cursor from the beginning of a run that produced refused frames is a gap, named as one, in
  // front of the frames - so a client that stops at the notice cannot render a partial timeline.
  const behind = log.replay(0);
  assert.equal(behind[0].type, "replay_gap", "the notice comes first");
  assert.ok(behind[0].payload.evicted > 0, "the notice says how much this log has dropped in all");
  assert.ok(behind[0].payload.unretained > 0, "and how many events the per-event ceiling refused to retain");
  assert.equal(behind.filter((frame) => frame.type === "replay_gap").length, 1, "one gap notice, not one per hole");
  assert.equal(log.hasGap(0), true, "the answer the stream sends as `gap: true`");

  // A cursor behind a refused event is a gap even when the window is full: the client missed an event
  // the log will never show it, and a page that rendered the kept frames as continuous would show a
  // conversation with a hole in it.
  assert.equal(log.hasGap(log.window.lastUnretainedSeq - 1), true, "one step behind a refused event is a gap");

  // From the newest refused event forward the answer is continuous, and a gap must not be invented:
  // a reconnect that is told there is a gap closes every browser stream and re-snapshots.
  const clean = log.replay(log.window.lastUnretainedSeq);
  assert.equal(log.hasGap(log.window.lastUnretainedSeq), false, "from the newest refused event forward the window is continuous");
  assert.equal(clean.filter((frame) => frame.type === "replay_gap").length, 0, JSON.stringify(clean[0]));
  assert.ok(clean.length > 0 && clean.length <= log.window.events, "the kept frames after the cursor");
  const seqs = clean.map((frame) => frame.seq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), "in order");
  assert.equal(new Set(seqs).size, seqs.length, "and numbered once");
});

test("measuring 200 000 frames costs a pass, not a copy", () => {
  // The old publish path serialized each frame to measure it: a second full copy of a 40 MB tool
  // payload, allocated by the process that has no room. The estimator walks the payload. The bound
  // here is deliberately loose - it is a smoke test that the hot path is not quadratic, not a
  // benchmark, and it will not flake on a loaded machine.
  const log = new RuntimeEventLog("rt-pressure", 200_000, 64 * 1024 * 1024, 0);
  const started = process.hrtime.bigint();
  publish(log, 200_000);
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(elapsedMs < 30_000, `200 000 frames measured in ${elapsedMs.toFixed(0)}ms`);
  assert.ok(log.window.bytes > 0, "and the window is in bytes");
});
