import assert from "node:assert/strict";
import test from "node:test";

import { createTailFollowScheduler } from "./chat-tail-follow.ts";

function makeFrames() {
  let nextId = 1;
  const pending = new Map();
  return {
    pending,
    requestFrame(callback) {
      const id = nextId++;
      pending.set(id, callback);
      return id;
    },
    cancelFrame(id) {
      pending.delete(id);
    },
    flush() {
      const frames = [...pending.values()];
      pending.clear();
      for (const callback of frames) callback();
    },
  };
}

test("tail resize notifications coalesce into one post-layout synchronization", () => {
  const frames = makeFrames();
  let syncCount = 0;
  const scheduler = createTailFollowScheduler({
    requestFrame: frames.requestFrame,
    cancelFrame: frames.cancelFrame,
    synchronize: () => { syncCount += 1; },
  });
  scheduler.schedule();
  scheduler.schedule();
  scheduler.schedule();
  assert.equal(frames.pending.size, 1);
  frames.flush();
  assert.equal(syncCount, 1);
  scheduler.schedule();
  frames.flush();
  assert.equal(syncCount, 2);
});

test("a pending tail correction can be cancelled when the reader detaches", () => {
  const frames = makeFrames();
  let attached = true;
  let syncCount = 0;
  const scheduler = createTailFollowScheduler({
    requestFrame: frames.requestFrame,
    cancelFrame: frames.cancelFrame,
    synchronize: () => { if (attached) syncCount += 1; },
  });
  scheduler.schedule();
  attached = false;
  scheduler.cancel();
  frames.flush();
  assert.equal(syncCount, 0);
  assert.equal(frames.pending.size, 0);
});

test("disposing the scheduler prevents queued and future synchronization", () => {
  const frames = makeFrames();
  let syncCount = 0;
  const scheduler = createTailFollowScheduler({
    requestFrame: frames.requestFrame,
    cancelFrame: frames.cancelFrame,
    synchronize: () => { syncCount += 1; },
  });
  scheduler.schedule();
  scheduler.dispose();
  scheduler.schedule();
  frames.flush();
  assert.equal(syncCount, 0);
  assert.equal(frames.pending.size, 0);
});
