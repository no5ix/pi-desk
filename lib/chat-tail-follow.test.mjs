import assert from "node:assert/strict";
import test from "node:test";
import { createTailFollowScheduler, syncChatTailToBottom } from "./chat-tail-follow.ts";
import { getLiveFollowAttached } from "./chat-lazy-load.ts";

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

// The lifecycle the Playwright E2E (e2e/chat-tail-follow.mjs) measures in a
// browser: a React commit grows the message list and the composer spacer in
// ONE update, the layout effect schedules the tail frame, and the scroll event
// queued by the PREVIOUS tail write is delivered at the next frame boundary -
// after the commit, when the document has already grown under the unmoved
// viewport. The three production pieces (frame scheduler, tail write, and the
// movement-aware attachment rule) must keep the follow alive through that race.
function makeTailFollowFixture() {
  const frames = makeFrames();
  const container = { scrollTop: 912, scrollHeight: 1592, clientHeight: 680 };
  const scheduler = createTailFollowScheduler(frames.request, frames.cancel);
  const state = { container, frames, scheduler, attached: true, previousTop: 912 };
  // One frame of growth: rows and the composer spacer commit in one update.
  state.commitGrowth = (rowsPx, spacerPx) => {
    container.scrollHeight += rowsPx + spacerPx;
    scheduler.schedule(
      1,
      () => true,
      () => {
        if (syncChatTailToBottom(container, state.attached)) {
          state.previousTop = container.scrollTop;
        }
      },
    );
  };
  // The scroll event fired by the last tail write, delivered at the next frame
  // boundary: the production handleScrollPositionChange rule.
  state.deliverScrollEvent = () => {
    state.attached = getLiveFollowAttached(
      state.attached,
      state.previousTop,
      container.scrollTop,
      container.clientHeight,
      container.scrollHeight,
    );
    state.previousTop = container.scrollTop;
    if (!state.attached) scheduler.cancel();
  };
  return state;
}

test("a late scroll event after a growth commit keeps the tail follow alive", () => {
  const fixture = makeTailFollowFixture();
  fixture.commitGrowth(370, 108);
  // The stale scroll event lands between the commit and the scheduled frame:
  // the gap is 478 px, far past any tolerance, but the viewport never moved -
  // the production rule reads movement, not the gap, and keeps the reader.
  const gap = fixture.container.scrollHeight - fixture.container.clientHeight - fixture.container.scrollTop;
  assert.ok(gap > 24, `the layout grew the tail gap to ${gap}px`);
  fixture.deliverScrollEvent();
  assert.equal(fixture.attached, true, "an unmoved tail viewport must stay attached through layout growth");
  fixture.frames.flush(1);
  // The scheduled frame reads the COMMITTED geometry and lands on the new maximum.
  assert.equal(fixture.container.scrollTop, 2070 - 680);
  assert.equal(fixture.previousTop, 1390);
  // And the follow is re-armed: the next growth can schedule again (no deadlock).
  fixture.commitGrowth(74, 0);
  assert.equal(fixture.scheduler.pending, true);
});

test("a detached reader stays at their viewport through the same race", () => {
  const fixture = makeTailFollowFixture();
  // The reader scrolls up: an upward hand move detaches and cancels the frame.
  fixture.container.scrollTop = 732;
  fixture.deliverScrollEvent();
  assert.equal(fixture.attached, false);
  assert.equal(fixture.scheduler.pending, false);
  // Streaming and the composer band grow under them; the late event of a stale
  // frame must not pull them to the tail.
  fixture.commitGrowth(370, 108);
  fixture.deliverScrollEvent();
  fixture.frames.flush(1);
  assert.equal(fixture.attached, false, "layout growth alone never reattaches a detached reader");
  assert.equal(fixture.container.scrollTop, 732, "the detached viewport is never moved");
});

test("a composer shrink that clamps at the tail keeps the reader attached", () => {
  // The spacer shrinks while the reader rides the tail: the browser clamps
  // scrollTop down to the shorter document's maximum and queues a scroll event
  // for a position BELOW the previous top. That clamp is not the reader's hand:
  // the clamp lands on the new tail, so the at-tail rule keeps the attachment.
  const fixture = makeTailFollowFixture();
  fixture.container.scrollTop = 912;
  fixture.commitGrowth(370, 108);
  fixture.frames.flush(1);
  assert.equal(fixture.container.scrollTop, 1390);
  // Spacer shrink 212 -> 92: the document loses 120 px and the clamp moves the
  // view down to the new maximum, an apparent "upward" move of the old top.
  fixture.container.scrollHeight = 2070 - 120;
  fixture.container.scrollTop = Math.min(fixture.container.scrollTop, 1950 - 680);
  fixture.deliverScrollEvent();
  assert.equal(fixture.attached, true, "the browser's tail clamp is not a reader detach");
  assert.equal(fixture.container.scrollTop, 1270);
});
