/**
 * The image preview's wheel-gesture rule, driven by the real wheel-gestures
 * recognizer.
 *
 * The E2E cannot show *why* a synthetic stream is a trackpad gesture; this
 * file does. It feeds `wheel-gestures`' own recognizer the exact streams the
 * E2E dispatches — with real wall-clock pacing, because the recognizer closes
 * a gesture with real timers — and applies the component's pure decision
 * function (lib/image-preview-wheel-gestures.ts) to every published state.
 * What each test counts is the navigations the preview would perform.
 *
 * Stream shapes matter and are not arbitrary: the recognizer infers momentum
 * from deceleration (the five most recent merged-pair acceleration factors in
 * [0.6, 0.96]) and closes a gesture ~24ms (momentum) / ~100ms (physical) after
 * its last event. A ramp of two growing deltas, a decelerating tail that keeps
 * momentum true for ~100ms after detection, deltas under the 700px clamp, and
 * 16ms (60Hz) spacing are what make these streams faithful trackpad flicks.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { WheelGestures } from "../node_modules/wheel-gestures/dist/wheel-gestures.esm.js";
import { resolveWheelGestureStep, WHEEL_STEP_PX } from "./image-preview-wheel-gestures.ts";

/** 60Hz spacing — the rate a trackpad reports at. */
const EVENT_INTERVAL_MS = 16;

/** A faithful flick: a two-event press ramp (accelerating), then a long tail
 *  whose merged pairs decay at ~0.82-0.88 — inside the recognizer's momentum
 *  range — and whose last ten events keep momentum true ~160ms past detection. */
const FLICK = [4, 14, 46, 40, 35, 31, 27, 24, 21, 19, 17, 15, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3];
/** A hard new flick interrupting momentum: its first delta (60) is far above
 *  the recognizer's cancel bar (twice the last momentum delta, floor 2). */
const INTERRUPT = [60, 50, 44, 38, 33, 28, 24, 21, 18, 15, 13, 11, 9, 8, 7, 6, 5, 4, 3];
const FLICK_BACK = FLICK.map((v) => -v);
/** The same hard opening as INTERRUPT, backwards: a real reverse flick starts
 *  with a strong delta, which is what clears the momentum-cancel bar. */
const INTERRUPT_BACK = INTERRUPT.map((v) => -v);
/** A slow short flick: merged pairs too few to be momentum, travel enough to turn. */
const SLOW_FLICK = [3, 6, 10, 8, 5];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fakeWheel(deltaX, deltaY = 0) {
  return {
    type: "wheel",
    deltaX,
    deltaY,
    deltaZ: 0,
    deltaMode: 0,
    timeStamp: performance.now(),
    preventDefault() {},
  };
}

/**
 * The component's half: a gesture record threaded through the pure rule, and
 * the list of navigations the rule commands.
 */
function componentMirror(onTurn) {
  const wg = WheelGestures({ preventWheelAction: "x", reverseSign: [false, false, false] });
  const turns = [];
  const phases = [];
  let gesture = { fired: false };
  wg.on("wheel", (state) => {
    phases.push({
      isStart: state.isStart,
      isMomentum: state.isMomentum,
      isMomentumCancel: state.isMomentumCancel,
      isEnding: state.isEnding,
    });
    const resolved = resolveWheelGestureStep(state, gesture, WHEEL_STEP_PX);
    gesture = resolved.gesture;
    if (resolved.direction) {
      turns.push(resolved.direction);
      if (onTurn) onTurn(resolved.direction);
    }
  });
  return {
    wg,
    turns,
    phases,
    async feed(deltas, intervalMs = EVENT_INTERVAL_MS, deltaY = 0) {
      for (const deltaX of deltas) {
        wg.feedWheel(fakeWheel(deltaX, deltaY));
        await sleep(intervalMs);
      }
    },
    /** Let the recognizer's own end-of-stream timer fire. */
    async settle() {
      await sleep(600);
    },
    dispose: () => wg.disconnect(),
  };
}

test("a complete trackpad flick navigates exactly once, at recognized momentum", async () => {
  const c = componentMirror();
  try {
    await c.feed(FLICK);
    await c.settle();
    assert.deepEqual(c.turns, [1], `one navigation per flick (${JSON.stringify(c.turns)})`);
    const momentumIndex = c.phases.findIndex((p) => p.isMomentum);
    const endIndex = c.phases.findIndex((p) => p.isEnding);
    assert.ok(momentumIndex >= 0, "the recognizer really entered its momentum phase");
    assert.ok(endIndex > momentumIndex, "the stream's end arrives after momentum");
    assert.ok(
      c.phases.slice(momentumIndex, endIndex).filter((p) => p.isMomentum).length >= 5,
      "the inertial tail is a real momentum phase, not an artificial one",
    );
  } finally {
    c.dispose();
  }
});

test("momentum of the current gesture never navigates a second time", async () => {
  const c = componentMirror();
  try {
    await c.feed(FLICK);
    await c.settle();
    const momentumTurns = c.phases
      .map((p, i) => ({ p, i }))
      .filter(({ p }) => p.isMomentum && !p.isStart && !p.isEnding)
      .length;
    assert.ok(momentumTurns >= 5, "the stream carries a long momentum tail");
    assert.equal(c.turns.length, 1, "the tail produced no extra navigation");
  } finally {
    c.dispose();
  }
});

test("a strong new flick during momentum is a momentum-cancel, not a turn; the new flick turns once", async () => {
  const c = componentMirror();
  try {
    await c.feed(FLICK);
    // The new physical press lands 16ms after the last momentum event —
    // inside the recognizer's 24ms momentum-end window, so it interrupts.
    await c.feed(INTERRUPT);
    await c.settle();
    assert.ok(
      c.phases.some((p) => p.isMomentumCancel),
      "the recognizer really published the momentum-cancel boundary",
    );
    assert.deepEqual(c.turns, [1, 1], `flick one turns, the boundary does not, flick two turns (${JSON.stringify(c.turns)})`);
  } finally {
    c.dispose();
  }
});

test("two gestures separated by a quiet gap each turn once", async () => {
  const c = componentMirror();
  try {
    await c.feed(FLICK);
    await c.settle();
    await c.feed(FLICK);
    await c.settle();
    assert.deepEqual(c.turns, [1, 1], JSON.stringify(c.turns));
  } finally {
    c.dispose();
  }
});

test("a reversed flick turns backwards", async () => {
  const c = componentMirror();
  try {
    await c.feed(FLICK_BACK);
    await c.settle();
    assert.deepEqual(c.turns, [-1], JSON.stringify(c.turns));
  } finally {
    c.dispose();
  }
});

test("a mouse-wheel notch turns on its start and not again at its end", async () => {
  const c = componentMirror();
  try {
    await c.feed([120]);
    await c.settle();
    assert.deepEqual(c.turns, [1], JSON.stringify(c.turns));
  } finally {
    c.dispose();
  }
});

test("a vertical stream navigates nothing, notch after notch", async () => {
  const c = componentMirror();
  try {
    await c.feed([120, 90, 70, 50], 30, 240);
    await c.feed([0, 0, 0, 0], 30, 240);
    await c.settle();
    assert.deepEqual(c.turns, [], JSON.stringify(c.turns));
  } finally {
    c.dispose();
  }
});

test("a slow short flick without momentum turns once, at the gesture's end", async () => {
  const c = componentMirror();
  try {
    await c.feed(SLOW_FLICK, 40);
    await c.settle();
    assert.ok(!c.phases.some((p) => p.isMomentum), "this stream stays physical — no momentum phase");
    assert.deepEqual(c.turns, [1], JSON.stringify(c.turns));
  } finally {
    c.dispose();
  }
});

test("recognized gestures recognized during an animation are processed in order", async () => {
  // The component's queue, mirrored exactly as ImagePreview.tsx shapes it:
  // requestWheelStep pushes when animating, the drain effect shifts one per
  // completed transition.
  const queue = [];
  const applied = [];
  let animating = false;
  let animationTimer = null;
  const request = (direction) => {
    if (animating || queue.length > 0) {
      queue.push(direction);
      return;
    }
    animating = true;
    applied.push(direction);
    animationTimer = setTimeout(() => {
      animating = false;
      animationTimer = null;
      if (queue.length > 0) request(queue.shift());
    }, 220);
  };
  const c = componentMirror(request);
  try {
    // Flick one is recognized mid-stream and starts its animation. Flick two
    // interrupts its momentum and is recognized while flick one is animating;
    // a third, backwards, arrives right after — all three land in order.
    await c.feed(FLICK);
    await c.feed(INTERRUPT);
    await c.feed(INTERRUPT_BACK);
    await c.settle();
    await sleep(700);
    assert.deepEqual(c.turns, [1, 1, -1], `three recognized gestures (${JSON.stringify(c.turns)})`);
    assert.deepEqual(applied, [1, 1, -1], `and the queue applied them in order (${JSON.stringify(applied)})`);
  } finally {
    if (animationTimer) clearTimeout(animationTimer);
    c.dispose();
  }
});
