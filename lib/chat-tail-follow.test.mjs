import assert from "node:assert/strict";
import test from "node:test";
import { createTailFollowScheduler, syncChatTailToBottom } from "./chat-tail-follow.ts";

test("tail synchronization writes the actual browser maximum only while attached", () => {
  const container = { scrollTop: 120, scrollHeight: 900, clientHeight: 300 };
  assert.equal(syncChatTailToBottom(container, false), false);
  assert.equal(container.scrollTop, 120);
  assert.equal(syncChatTailToBottom(container, true), true);
  assert.equal(container.scrollTop, 600);
});

test("tail synchronization safely handles a missing container and short content", () => {
  assert.equal(syncChatTailToBottom(null, true), false);
  const container = { scrollTop: 12, scrollHeight: 200, clientHeight: 300 };
  assert.equal(syncChatTailToBottom(container, true), true);
  assert.equal(container.scrollTop, 0);
});

function makeFrames() {
  let next = 0;
  const callbacks = new Map();
  const cancelled = [];
  return {
    callbacks, cancelled,
    request(callback) { const id = ++next; callbacks.set(id, callback); return id; },
    cancel(id) { cancelled.push(id); },
    flush(id) { const callback = callbacks.get(id); callbacks.delete(id); callback?.(0); },
  };
}

test("stream bursts coalesce and attachment is rechecked when the frame runs", () => {
  const frames = makeFrames();
  const scheduler = createTailFollowScheduler(frames.request, frames.cancel);
  let attached = true;
  let runs = 0;
  assert.equal(scheduler.schedule("session-a", () => attached, () => { runs += 1; }), true);
  assert.equal(scheduler.schedule("session-a", () => attached, () => { runs += 1; }), false);
  attached = false;
  frames.flush(1);
  assert.equal(runs, 0);
  assert.equal(scheduler.pending, false);
});

test("cancellation invalidates a callback even after the browser has dequeued it", () => {
  const frames = makeFrames();
  const scheduler = createTailFollowScheduler(frames.request, frames.cancel);
  let runs = 0;
  scheduler.schedule(1, () => true, () => { runs += 1; });
  const stale = frames.callbacks.get(1);
  scheduler.cancel();
  stale?.(0);
  assert.deepEqual(frames.cancelled, [1]);
  assert.equal(runs, 0);
  assert.equal(scheduler.pending, false);
});

test("a stale callback cannot clear a newer scheduled frame", () => {
  const frames = makeFrames();
  const scheduler = createTailFollowScheduler(frames.request, frames.cancel);
  let runs = 0;
  scheduler.schedule(1, () => true, () => { runs += 1; });
  const stale = frames.callbacks.get(1);
  scheduler.cancel();
  scheduler.schedule(2, () => true, () => { runs += 1; });
  stale?.(0);
  assert.equal(scheduler.pending, true);
  frames.flush(2);
  assert.equal(runs, 1);
  assert.equal(scheduler.pending, false);
});

test("session-generation changes and unmount make scheduled work stale", () => {
  const frames = makeFrames();
  const scheduler = createTailFollowScheduler(frames.request, frames.cancel);
  let generation = 7;
  let mounted = true;
  let runs = 0;
  scheduler.schedule(generation, token => mounted && token === generation, () => { runs += 1; });
  generation += 1;
  frames.flush(1);
  assert.equal(runs, 0);
  scheduler.schedule(generation, token => mounted && token === generation, () => { runs += 1; });
  mounted = false;
  frames.flush(2);
  assert.equal(runs, 0);
});
