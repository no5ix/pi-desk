import assert from "node:assert/strict";
import test from "node:test";

const {
  CHAT_COMPOSER_FOLLOW_FIRST_FRAME_MS,
  CHAT_COMPOSER_FOLLOW_MAX_FRAME_MS,
  CHAT_COMPOSER_FOLLOW_MAX_STEP_PX,
  CHAT_COMPOSER_FOLLOW_TAU_MS,
  CHAT_COMPOSER_FOLLOW_TOLERANCE,
  classifyComposerSpacerShrink,
  createComposerSpacerFollow,
  planComposerSpacer,
} = await import("./chat-composer-follow.ts");

/**
 * The ride under a composer band that changes height.
 *
 * The composer floats over the conversation and the transcript's tail ends with a spacer of the
 * band's live height, so a band that grows 40px in one frame (a file chip landing, the Task
 * Progress card opening, the card turning into its tall editor) moves the text the reader is
 * looking at by 40px in one frame. The spacer is therefore animated, and the scrollport is moved
 * by the same per-frame delta — the reader's row keeps its place and the space opens below it.
 *
 * What this file pins is the arithmetic that makes that a smooth move and not a new jitter:
 *  - monotonic, never past the target (an overshoot is the view bouncing);
 *  - the deltas sum to the height it set out to reach (a delta the spacer does not account for is
 *    a scrollport move that shifts the reader);
 *  - the whole move closes in a bounded time (an unbounded tail is a view that keeps creeping);
 *  - a retarget mid-animation resumes from the current value (the composer card animates its own
 *    height, so the target arrives as a stream, and a curve that restarts from zero on every
 *    measure is a step function);
 *  - a stalled clock cannot buy a big jump (a backgrounded tab resumes with a glide);
 *  - reduced motion means no move at all.
 */

const FRAME_MS = 16;

/** Drive the curve at a fixed frame rate and return what each frame painted. */
function run(follow, target, startMs, frames = 60, frameMs = FRAME_MS) {
  const framesOut = [];
  follow.measure(target);
  let now = startMs;
  for (let i = 0; i < frames; i += 1) {
    now += frameMs;
    const step = follow.step(now);
    framesOut.push(step);
    if (step.done) break;
  }
  return framesOut;
}

test("adopt paints the band's height at once, with no move to make", () => {
  const follow = createComposerSpacerFollow();
  follow.adopt(96);
  assert.equal(follow.height, 96);
  const step = follow.step(1000);
  assert.equal(step.height, 96);
  assert.equal(step.delta, 0, "a band that did not change must not move the scrollport");
  assert.equal(step.done, true, "and no frame loop may be left running for it");
  assert.equal(follow.measure(96), false, "the same height is no work");
});

test("a band that opens in one frame opens the space over frames, in one direction", () => {
  const follow = createComposerSpacerFollow();
  follow.adopt(60);
  const frames = run(follow, 100, 0);
  const painted = frames.map((step) => step.height);

  assert.ok(painted[0] < 100, `the first frame lands the whole 40px jump (painted ${painted[0]})`);
  assert.ok(painted[0] > 60, "the first frame must actually move, or the fold starts with a stall");
  for (let i = 0; i < frames.length; i += 1) {
    if (i > 0) {
      assert.ok(painted[i] >= painted[i - 1], `frame ${i} moved backwards: ${painted.join(",")}`);
      assert.ok(painted[i] <= 100, `frame ${i} overshot the band: ${painted.join(",")}`);
    }
    assert.ok(
      Math.abs(frames[i].delta) <= CHAT_COMPOSER_FOLLOW_MAX_STEP_PX,
      `frame ${i} moved the view by ${frames[i].delta}px: one frame of a 40px band is a step, not a ride`,
    );
  }
  const last = frames[frames.length - 1];
  assert.equal(last.done, true, "the ride ends: a frame loop that never stops repaints the tail");
  assert.equal(last.height, 100, "and it lands on the band's height, not near it");
  assert.equal(
    frames.reduce((sum, step) => sum + step.delta, 0),
    100 - 60,
    "the deltas must sum to the height change: the scrollport is moved by the delta, so a delta "
    + "the spacer does not account for is the reader's text moving on its own",
  );
});

test("the ride closes in a bounded time, whatever the size of the band", () => {
  for (const [from, to] of [[60, 100], [60, 400], [400, 0], [0, 720]]) {
    const follow = createComposerSpacerFollow();
    follow.adopt(from);
    const frames = run(follow, to, 0, 400);
    const elapsed = frames.length * FRAME_MS;
    const px = Math.abs(to - from);
    const speed = px / (elapsed / 1000);
    // A ride that never finishes is a view that creeps; one that finishes in a blink is the jump
    // this module replaces. The whole move belongs in the band's own ~240ms fold, with room for the
    // settling tail, and no band may cross the screen faster than a fast scroll.
    assert.ok(elapsed >= 60, `${from}→${to} in ${elapsed}ms is a snap, not a move`);
    // 720px at the 22px step cap needs at least 33 frames (528ms) before the
    // settling tail, so the bound is 600ms, not the ~240ms fold a small band gets.
    assert.ok(elapsed <= 600, `${from}→${to} took ${elapsed}ms: a view that keeps creeping reads as a lag`);
    assert.ok(speed <= 3000, `${from}→${to} is ${Math.round(speed)}px/s`);
    assert.ok(speed >= 200, `${from}→${to} is ${Math.round(speed)}px/s: a crawl`);
    assert.equal(frames[frames.length - 1].done, true);
    assert.equal(frames[frames.length - 1].height, to);
  }
});

test("a band that closes is followed down, with the same arithmetic", () => {
  const follow = createComposerSpacerFollow();
  follow.adopt(180);
  const frames = run(follow, 64, 0);
  const painted = frames.map((step) => step.height);
  for (let i = 1; i < painted.length; i += 1) {
    assert.ok(painted[i] <= painted[i - 1], `a closing band pushed the view up at frame ${i}`);
    assert.ok(painted[i] >= 64, `a closing band overshot its resting height at frame ${i}`);
  }
  assert.equal(
    frames.reduce((sum, step) => sum + step.delta, 0),
    64 - 180,
    "the negative deltas must sum to the height the band gave back",
  );
});

test("a target that arrives as a stream is tracked, not restarted", () => {
  // The composer card animates its own height over --dur-fold and the observer reports it every
  // frame, so `measure` is called with a new number on every frame. A curve that restarted from
  // its start on each call would sit still and then land the whole height at the end.
  const follow = createComposerSpacerFollow();
  follow.adopt(80);
  let now = 0;
  const painted = [80];
  for (let target = 84; target <= 160; target += 4) {
    now += FRAME_MS;
    const needsWork = follow.measure(target);
    assert.equal(needsWork, true);
    const step = follow.step(now);
    assert.ok(step.height > painted[painted.length - 1], `the view stalled at ${step.height} while the band was growing`);
    assert.ok(step.height <= target, `the view ran ahead of the band (${step.height} > ${target})`);
    assert.ok(Math.abs(step.delta) <= 12, `one frame moved the view by ${step.delta}px: a tracked stream must not step`);
    painted.push(step.height);
  }
  const tail = run(follow, 160, now, 60);
  assert.equal(tail[tail.length - 1].height, 160);
});

test("a card that opens into its tall editor is a ramp, and every frame is bounded", () => {
  // The tallest band change in the app: the composer card and its 46dvh editor.
  const follow = createComposerSpacerFollow();
  follow.adopt(64);
  const frames = run(follow, 344, 0, 400);
  for (const step of frames) {
    assert.ok(Math.abs(step.delta) <= CHAT_COMPOSER_FOLLOW_MAX_STEP_PX,
      `one frame moved the conversation by ${step.delta}px`);
  }
  assert.equal(frames[frames.length - 1].height, 344);
  assert.equal(frames.reduce((sum, step) => sum + step.delta, 0), 280);
  const elapsed = frames.length * FRAME_MS;
  assert.ok(elapsed >= 100, `a 280px band in ${elapsed}ms is a snap, not a move`);
});

test("a stalled clock does not buy a jump", () => {
  const follow = createComposerSpacerFollow();
  follow.adopt(40);
  follow.measure(240);
  follow.step(0);
  // A backgrounded tab: the next frame is ten seconds later. The gap is 200px and the frame is
  // huge, so the catch-up is the per-frame cap — the view glides in on the frames that follow.
  const resumed = follow.step(10_000);
  assert.ok(Math.abs(resumed.delta) <= CHAT_COMPOSER_FOLLOW_MAX_STEP_PX,
    `the resume frame moved the conversation by ${resumed.delta}px`);
  const frames = run(follow, 240, 10_000, 400);
  for (const step of frames) {
    assert.ok(Math.abs(step.delta) <= CHAT_COMPOSER_FOLLOW_MAX_STEP_PX, `a frame moved it by ${step.delta}px`);
  }
  assert.equal(frames[frames.length - 1].height, 240);
});

test("reduced motion takes the ride away", () => {
  const follow = createComposerSpacerFollow({ reducedMotion: true });
  follow.adopt(60);
  follow.measure(160);
  const step = follow.step(0);
  assert.equal(step.height, 160, "a reader who asked for no motion gets the height at once");
  assert.equal(step.delta, 100);
  assert.equal(step.done, true);
});

test("the painted height is whole pixels and the delta is derived from it", () => {
  const follow = createComposerSpacerFollow();
  follow.adopt(0);
  follow.measure(137);
  let painted = 0;
  let now = 0;
  for (let i = 0; i < 60; i += 1) {
    now += FRAME_MS;
    const step = follow.step(now);
    assert.ok(Number.isInteger(step.height), `the spacer was handed a fraction: ${step.height}`);
    assert.equal(step.delta, step.height - painted, "the scrollport delta must be the spacer's change");
    painted = step.height;
    if (step.done) break;
  }
  assert.equal(painted, 137);
});

test("a band that measures as nothing, or as noise, is not a move", () => {
  const follow = createComposerSpacerFollow();
  follow.adopt(120);
  follow.measure(-20);
  assert.equal(follow.target, 0, "a negative height is a layout bug upstream, not a negative spacer");
  follow.measure(Number.NaN);
  assert.equal(follow.target, 0);
  const frames = run(follow, 0, 0, 60);
  for (const step of frames) {
    assert.ok(step.height >= 0, "the spacer is never handed a negative height");
    assert.ok(Math.abs(step.delta) <= CHAT_COMPOSER_FOLLOW_MAX_STEP_PX);
  }
  assert.equal(frames[frames.length - 1].height, 0);
  assert.equal(frames.reduce((sum, step) => sum + step.delta, 0), -120);
});

test("the ride's tolerance is wider than the reader-facing tail tolerance", () => {
  // `CHAT_SCROLL_TAIL_TOLERANCE` (8px) decides news the reader acts on — the scroll-to-latest disc.
  // This one decides whether compensation stays on for a ~200ms band animation, and a long session
  // lags a frame by several pixels: a tight test here drops the ride mid-move, and the follow's
  // snap is exactly the jitter the reader reported.
  assert.ok(
    CHAT_COMPOSER_FOLLOW_TOLERANCE > 8,
    `the ride's tolerance is ${CHAT_COMPOSER_FOLLOW_TOLERANCE}px`,
  );
  assert.ok(CHAT_COMPOSER_FOLLOW_TOLERANCE <= 32, "and it is not so loose that a scroll up is ignored");
  assert.ok(CHAT_COMPOSER_FOLLOW_TAU_MS > 0 && CHAT_COMPOSER_FOLLOW_TAU_MS <= 120);
  assert.ok(CHAT_COMPOSER_FOLLOW_FIRST_FRAME_MS < CHAT_COMPOSER_FOLLOW_MAX_FRAME_MS);
  // The cap is 22px: at 16ms that is ~1400px/s, fast enough to track the
  // band's fold without a jump, and the module's doc says why not higher.
  assert.ok(CHAT_COMPOSER_FOLLOW_MAX_STEP_PX >= 20 && CHAT_COMPOSER_FOLLOW_MAX_STEP_PX <= 56,
    `a ${CHAT_COMPOSER_FOLLOW_MAX_STEP_PX}px cap is either a crawl or a snap`);
});

test("a shrink at the tail is held, not landed on the browser's clamp", () => {
  // maxTop = 1400 - 400 = 1000; the reader sits exactly at the tail.
  const tail = { scrollTop: 1000, scrollHeight: 1400, clientHeight: 400 };
  assert.equal(classifyComposerSpacerShrink(tail, 240, 100), "clamped-at-tail");
  const held = planComposerSpacer({ height: 100, painted: 240, deferred: -1, window: tail });
  assert.equal(held.kind, "defer");
  assert.equal(held.pending, 100);

  // A slice above the tail: the clamp moves the view by LESS than the band shrank — still held.
  const partial = { scrollTop: 900, scrollHeight: 1400, clientHeight: 400 };
  assert.equal(classifyComposerSpacerShrink(partial, 240, 100), "partial-clamp");
  assert.equal(planComposerSpacer({ height: 100, painted: 240, deferred: -1, window: partial }).kind, "defer");

  // Far enough above the bottom that the shorter document leaves the text exactly where it is:
  // paint now, nothing clamps.
  const free = { scrollTop: 600, scrollHeight: 1400, clientHeight: 400 };
  assert.equal(classifyComposerSpacerShrink(free, 240, 100), "free");
  const landed = planComposerSpacer({ height: 100, painted: 240, deferred: -1, window: free });
  assert.equal(landed.kind, "shrink");
  assert.equal(landed.target, 100);

  // Growth always opens space below the viewport: never held.
  assert.equal(planComposerSpacer({ height: 300, painted: 240, deferred: -1, window: tail }).kind, "grow");
});

test("a held shrink re-plans on release and defers again while the view is still at the tail", () => {
  const tail = { scrollTop: 1000, scrollHeight: 1400, clientHeight: 400 };
  const replan = planComposerSpacer({ height: 100, painted: 240, deferred: 100, window: tail });
  assert.equal(replan.kind, "defer");
  // The reader scrolled up out of the clamp window: the held shrink lands here, not later.
  const up = { scrollTop: 700, scrollHeight: 1400, clientHeight: 400 };
  assert.equal(planComposerSpacer({ height: 100, painted: 240, deferred: 100, window: up }).kind, "shrink");
});

test("the tail is decided by position, so a fold's first small steps are held too", () => {
  // A fold animates: the first ResizeObserver frames report a handful of pixels. At the tail any
  // shrink clamps the view by its own step, so the old "shrink <= tolerance is free" escape was
  // the report "the conversation content moves down slightly" — the first frames landed, the
  // clamp slid them, and only then did the hold begin.
  const tail = { scrollTop: 1000, scrollHeight: 1400, clientHeight: 400 };
  assert.equal(classifyComposerSpacerShrink(tail, 240, 232), "clamped-at-tail");
  const held = planComposerSpacer({ height: 232, painted: 240, deferred: -1, window: tail });
  assert.equal(held.kind, "defer");
  // A view a frame's lag above the bottom is the tail too.
  const lagging = { scrollTop: 1000 - CHAT_COMPOSER_FOLLOW_TOLERANCE + 1, scrollHeight: 1400, clientHeight: 400 };
  assert.equal(classifyComposerSpacerShrink(lagging, 240, 100), "clamped-at-tail");
  // Away from the bottom, a small step is free: the shorter document clamps nothing there.
  const above = { scrollTop: 700, scrollHeight: 1400, clientHeight: 400 };
  assert.equal(classifyComposerSpacerShrink(above, 240, 232), "free");
});

test("a tail-attached reader follows composer spacer shrink instead of deferring it", () => {
  const tail = { scrollTop: 1000, scrollHeight: 1400, clientHeight: 400 };
  const plan = planComposerSpacer({
    height: 100,
    painted: 240,
    deferred: -1,
    window: tail,
    allowTailShrink: true,
  });
  assert.deepEqual(plan, { kind: "shrink", target: 100 });
});

test("a detached reader still defers composer spacer shrink", () => {
  const tail = { scrollTop: 1000, scrollHeight: 1400, clientHeight: 400 };
  const plan = planComposerSpacer({
    height: 100,
    painted: 240,
    deferred: -1,
    window: tail,
    allowTailShrink: false,
  });
  assert.deepEqual(plan, { kind: "defer", pending: 100 });
});
