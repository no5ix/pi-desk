import test from "node:test";
import assert from "node:assert/strict";
import { RuntimeEventLog } from "./events.ts";

/**
 * The runtime's event log is the only numbering of session news. The web process does not number
 * events, does not queue them, and does not decide what a page has seen — it forwards. So the
 * guarantees the page relies on (every frame in order, a reconnect gets what it missed, a gap is
 * said out loud) live here, and are tested here.
 */
test("every frame gets the next sequence, and the numbering never repeats or goes backwards", () => {
  const log = new RuntimeEventLog("rt-1");
  const frames = [
    log.publish("session-a", "session_event", { n: 1 }),
    log.publish("session-b", "session_event", { n: 2 }),
    log.publish("session-a", "session_event", { n: 3 }),
  ];
  assert.deepEqual(frames.map((frame) => frame.seq), [1, 2, 3]);
  assert.ok(frames.every((frame) => frame.runtimeId === "rt-1"));
  assert.ok(frames.every((frame) => frame.at > 0));
  assert.equal(log.sequence, 3, "the sequence is the last number handed out, not a count of frames");
});

test("a subscriber gets the frames it asked for, and only while it is subscribed", () => {
  const log = new RuntimeEventLog("rt-1");
  const all = [];
  const onlyA = [];
  const stopAll = log.subscribe((frame) => all.push(frame));
  const stopA = log.subscribe((frame) => onlyA.push(frame), { sessionIds: ["session-a"] });

  log.publish("session-a", "session_event", { n: 1 });
  log.publish("session-b", "running_changed", { ids: ["session-b"] });
  stopA();
  log.publish("session-a", "session_event", { n: 2 });

  assert.deepEqual(onlyA.map((frame) => frame.payload), [{ n: 1 }], "the session filter delivers only that session");
  assert.equal(all.length, 3, "the unfiltered listener sees every session's news");
  stopAll();
  log.publish("session-a", "session_event", { n: 4 });
  assert.equal(all.length, 3, "a listener that is gone is not called");
  assert.equal(onlyA.length, 1, "a released subscription is not called");
});

test("a replay answers the frames after a sequence, for the sessions asked for", () => {
  const log = new RuntimeEventLog("rt-1");
  log.publish("session-a", "session_event", { n: 1 });
  log.publish("session-b", "session_event", { n: 2 });
  log.publish("session-a", "session_event", { n: 3 });

  assert.deepEqual(log.replay(0).map((frame) => frame.seq), [1, 2, 3]);
  assert.deepEqual(log.replay(2).map((frame) => frame.seq), [3]);
  assert.deepEqual(log.replay(2, ["session-a"]).map((frame) => frame.seq), [3]);
  assert.deepEqual(log.replay(0, ["session-b"]).map((frame) => frame.seq), [2]);
  assert.deepEqual(log.replay(3), [], "at the front of the stream there is nothing to replay");
});

test("a window that has dropped events says so, and the client is never handed a quiet partial timeline", () => {
  const log = new RuntimeEventLog("rt-1", 3);
  for (let i = 1; i <= 10; i += 1) log.publish("session-a", "session_event", { i });

  const kept = log.replay(7);
  assert.equal(kept.length, 3, "the frames the window still holds");
  assert.notEqual(kept[0].type, "replay_gap", "from seq 7 the window can answer: 8 is the oldest it holds");
  assert.equal(log.oldestSeq, 8, "the oldest event still in the window");
  assert.deepEqual(kept.map((frame) => frame.seq), [8, 9, 10]);

  // A client at seq 4 asked for 5,6,7: they are gone, and the answer says so with a notice in
  // front, so a client that stops at the notice cannot render a partial timeline as a chat.
  const behind = log.replay(4);
  assert.equal(behind[0].type, "replay_gap", "the notice comes first");
  assert.equal(behind[0].payload.evicted, 7, "the notice says how much this log has dropped in all");
  assert.deepEqual(behind[0].payload.from, 5);
  assert.deepEqual(behind[0].payload.to, 7, "the sequences the caller is missing");
  assert.deepEqual(behind.filter((f) => f.type !== "replay_gap").map((f) => f.seq), [8, 9, 10]);

  // A client asking from seq 4 cannot be served: frames 5-7 are gone. The host turns this into
  // `gap: true`, and the web process closes its streams and re-snapshots. A page that rendered
  // frames 8-10 as if they followed 4 would show a conversation with holes in it.
  assert.equal(log.hasGap(6), true, "the event at seq 7 is gone: the client cannot be caught up");
  assert.equal(log.hasGap(7), false, "from the oldest kept event forward the window is continuous");
  assert.equal(log.hasGap(10), false, "a client at the front is served from the window");
});

test("a runtime shutdown is a frame like any other, so a page learns the reason in order", () => {
  const log = new RuntimeEventLog("rt-1");
  const frame = log.publish("*", "runtime_shutdown", { reason: "SIGTERM", interrupted: ["session-a"] });
  assert.equal(frame.sessionId, "*");
  const seen = [];
  log.subscribe((f) => seen.push(f));
  assert.deepEqual(log.replay(0).map((f) => f.type), ["runtime_shutdown"]);
  assert.equal(seen.length, 0, "the log does not replay into a subscriber's first frame");
});

test("clearing the log keeps the sequence where it was", () => {
  const log = new RuntimeEventLog("rt-1");
  log.publish("session-a", "session_event", { n: 1 });
  log.clear();
  assert.deepEqual(log.replay(0), [], "a log that dropped nothing has no gap to report");
  const next = log.publish("session-a", "session_event", { n: 2 });
  assert.equal(next.seq, 2, "sequence numbers are never reused: a client that saw seq 2 must not see it twice");
});

test("a session-scoped subscriber receives the app-wide `*` frames", () => {
  const log = new RuntimeEventLog("rt-1");
  const scoped = [];
  log.subscribe((frame) => scoped.push(frame), { sessionIds: ["session-a"] });

  log.publish("session-a", "session_event", { n: 1 });
  log.publish("*", "running_changed", { ids: ["session-a"] });
  log.publish("session-b", "session_event", { n: 2 });
  log.publish("*", "runtime_shutdown", { reason: "SIGTERM" });

  // The running set, the background-task counts and the shutdown notice are published under "*".
  // A per-session stream that never hears them is a client with frozen spinners and no notice
  // that the runtime ended - the live path must agree with the replay path, which already
  // prepends the "*" replay_gap to per-session answers.
  assert.deepEqual(scoped.map((f) => f.type), ["session_event", "running_changed", "runtime_shutdown"]);
  assert.deepEqual(scoped.map((f) => f.sessionId), ["session-a", "*", "*"]);
});

test("clearing after an eviction still reports the gap: `evicted` is a fact about the log", () => {
  const log = new RuntimeEventLog("rt-1", 3);
  for (let i = 1; i <= 6; i += 1) log.publish("session-a", "session_event", { i });
  assert.equal(log.hasGap(2), true, "frames 3-5 were evicted by the window");

  log.clear();
  const next = log.publish("session-a", "session_event", { i: 7 });

  // A client sitting at seq 2 cannot be caught up: the frames it is missing were dropped before
  // the clear, and an honest window says so. Resetting `evicted` on clear would hand this client
  // frame 7 as if it followed 2 - the partial timeline as a chat, the exact shape the replay
  // contract forbids. (A log that never evicted keeps answering quietly - the existing test.)
  assert.equal(next.seq, 7, "the sequence keeps counting across the clear");
  const behind = log.replay(2);
  assert.equal(behind[0].type, "replay_gap", "the old drops are still this client's news");
  assert.equal(behind[0].payload.evicted, 3, "the evicted count survived the clear");
  assert.deepEqual(behind.map((f) => f.seq), [6, 7], "the gap frame carries the last sequence the client was told about");
  assert.equal(log.hasGap(6), false, "the cleared window answers from its own front");
});

test("the byte window trims on a payload-real estimate, not on the frame count alone", () => {
  // `estimateFrameBytes` walks the payload (allocation-free, no JSON.stringify per frame). A
  // multi-megabyte tool payload must move `bytes` by roughly its serialized size, or the byte
  // cap silently stops bounding anything and one tool result holds the replay window open.
  const log = new RuntimeEventLog("rt-1", 10_000, 1_000_000);
  log.publish("session-a", "session_event", { text: "x".repeat(600_000) });
  const afterBig = log.window;
  assert.ok(afterBig.bytes >= 500_000, `the window counts the payload: ${String(afterBig.bytes)} bytes`);
  assert.ok(afterBig.bytes <= 1_200_000, "the estimate tracks the serialized size, it does not wildly overshoot");

  log.publish("session-a", "session_event", { text: "y".repeat(600_000) });
  assert.ok(log.window.bytes <= 1_000_000 + 200_000, "crossing the cap trims the oldest frames off the window");
  assert.equal(log.counters.dropped, 1, "the trim is counted as an eviction: the gap notice is honest");
});
