import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const {
  TOUCH_ACTIVATION_CLICK_MS,
  TOUCH_PRESS_SLOP_PX,
  createTouchPress,
  isClickOfFreshTouchActivation,
  noteTouchActivation,
  resetTouchActivation,
  touchPressCancel,
  touchPressDown,
  touchPressUp,
} = await createJiti(import.meta.url).import("./touch-press.ts");

/**
 * The report: on the phone, tapping "Cancel" under the row's composer does nothing.
 * The reducer is the deciding; `hooks/useTouchPress.ts` is the wiring. The gesture
 * sequences below are the ones the phone actually produces — in particular the iOS
 * keyboard dismissal that fires the lift but swallows the click, and the tap on
 * "Edit from here" whose own click lands on the "Cancel" its commit mounted under
 * the finger (measured in `e2e/edit-composer-row.mjs`).
 */

function lift(events) {
  let press = createTouchPress();
  const outcomes = [];
  for (const event of events) {
    if (event.type === "down") press = touchPressDown(press, event.x, event.y);
    else if (event.type === "up") {
      const step = touchPressUp(press, event.x, event.y);
      press = step.press;
      outcomes.push(step.outcome);
    } else if (event.type === "cancel") press = touchPressCancel(press);
  }
  return outcomes;
}

test("a touch press acts at the lift", () => {
  assert.deepEqual(
    lift([
      { type: "down", x: 100, y: 200 },
      { type: "up", x: 101, y: 201 },
    ]),
    ["fire"],
    "the lift is the activation — the click iOS swallows is not required",
  );
});

test("the tap's own click is swallowed page-wide while the activation is fresh", () => {
  resetTouchActivation();
  assert.equal(isClickOfFreshTouchActivation(1_000), false, "no press, no suppression");
  noteTouchActivation(1_000);
  assert.equal(isClickOfFreshTouchActivation(1_001), true, "the tap's synthesized click is swallowed");
  assert.equal(isClickOfFreshTouchActivation(1_000 + TOUCH_ACTIVATION_CLICK_MS - 1), true);
  assert.equal(isClickOfFreshTouchActivation(1_000 + TOUCH_ACTIVATION_CLICK_MS), false,
    "the window is bounded: a later gesture keeps its click");
});

test("the window covers the control the commit mounted under the tap", () => {
  // "Edit from here" acts at the lift; the row re-renders as the editing row; the
  // tap's click re-hit-tests onto "Cancel". The suppression is not the pressed
  // button's private state, so the fresh window — checked by every wired control —
  // is what keeps the tap from cancelling its own opening.
  resetTouchActivation();
  const tapLift = Date.now();
  noteTouchActivation(tapLift);
  assert.equal(isClickOfFreshTouchActivation(tapLift + 10), true,
    "the freshly mounted Cancel swallows the tap's own click");
  resetTouchActivation();
});

test("the iOS tap whose click never arrives does not strand a later click", () => {
  // The keyboard dismissal fires the lift and delivers no click. When the
  // activation window closes, the next real click — a mouse, a keyboard Enter,
  // the reader's next deliberate tap — acts. A machine that marked the lift
  // "armed, awaiting its click" would eat that later gesture: the e2e measured
  // exactly that dead control.
  resetTouchActivation();
  const tap = Date.now();
  noteTouchActivation(tap);
  assert.equal(isClickOfFreshTouchActivation(tap + 1_015), false,
    "1s after the lift the window is closed: a later click acts");
});

test("a press the browser hands to a scroll acts on nothing", () => {
  assert.deepEqual(
    lift([
      { type: "down", x: 100, y: 200 },
      { type: "cancel" },
      { type: "up", x: 90, y: 60 },
    ]),
    ["ignore"],
    "the list scrolled: the lift is not a click",
  );
});

test("a finger that slid past the slop acts on nothing", () => {
  assert.deepEqual(
    lift([
      { type: "down", x: 100, y: 200 },
      { type: "up", x: 100 + TOUCH_PRESS_SLOP_PX + 4, y: 200 },
    ]),
    ["ignore"],
    "a slid press leaves the decision to the browser's own click, and iOS fires none beyond the slop",
  );
});

test("stray lifts with no press in flight act on nothing", () => {
  assert.deepEqual(lift([{ type: "up", x: 100, y: 200 }]), ["ignore"]);
  assert.deepEqual(
    lift([
      { type: "down", x: 100, y: 200 },
      { type: "up", x: 100, y: 200 },
      { type: "up", x: 100, y: 200 },
    ]),
    ["fire", "ignore"],
    "one press acts once, at its lift",
  );
});
