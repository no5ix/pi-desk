import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const {
  QUOTE_RECAPTURE_SUPPRESS_MS,
  QUOTE_TOOLBAR_AUTOHIDE_MS,
  TAP_MOVE_SLOP_PX,
  canCaptureToolbarSelection,
  createToolbarDismissState,
  openedToolbarState,
  reduceToolbarDismiss,
} = await createJiti(import.meta.url).import("./selection-toolbar.ts");

const T0 = 10_000;

/** Runs a whole gesture sequence through the reducer and returns what happened. */
function run(events, now = T0) {
  let state = openedToolbarState(createToolbarDismissState(now), now);
  const decisions = [];
  for (const event of events) {
    const outcome = reduceToolbarDismiss(state, event, now);
    state = outcome.state;
    decisions.push(outcome.decision);
  }
  return { state, decisions, cleared: decisions.some((decision) => decision.clearPageSelection) };
}

const OUTSIDE = { insideToolbar: false, inputOpen: false };

test("a drag-select on the phone never touches the page's selection", () => {
  // iOS cancels the pointer the moment its selection gesture takes the pointer
  // over, and auto-scrolls near the text's edges. Both land mid-drag: clearing
  // the selection there is the report "I can't drag to select".
  const drag = run([
    { type: "pointerdown", pointerId: 7, x: 120, y: 300, ...OUTSIDE },
    { type: "pointermove", pointerId: 7, x: 140, y: 302 },
    { type: "pointercancel", pointerId: 7 },
  ]);
  assert.equal(drag.cleared, false, "a cancelled gesture must never clear the selection");
  assert.equal(drag.decisions[0].close, true, "the strip goes away when a pointer goes down outside it");
  assert.equal(drag.decisions[0].clearPageSelection, false, "and nothing is cleared while the pointer is down");

  // The same, for a drag that runs to completion outside the strip.
  const finished = run([
    { type: "pointerdown", pointerId: 7, x: 120, y: 300, ...OUTSIDE },
    { type: "pointermove", pointerId: 7, x: 320, y: 420 },
    { type: "pointerup", pointerId: 7, ...OUTSIDE },
  ]);
  assert.equal(finished.cleared, false, "a drag that ends outside the strip is a selection, not a dismissal");

  // A drag's auto-scroll, the other mid-drag event.
  const scrolled = run([
    { type: "pointerdown", pointerId: 7, x: 120, y: 300, ...OUTSIDE },
    { type: "scroll", insideToolbar: false, inputOpen: false },
    { type: "pointercancel", pointerId: 7 },
  ]);
  assert.equal(scrolled.cleared, false, "a scroll during a drag must not wipe the range being dragged");
  assert.equal(scrolled.decisions[1].close, true, "the strip still closes on the scroll");
});

test("a completed tap outside closes the strip and clears the selection it quoted", () => {
  const tap = run([
    { type: "pointerdown", pointerId: 3, x: 40, y: 500, ...OUTSIDE },
    { type: "pointerup", pointerId: 3, ...OUTSIDE },
  ]);
  assert.equal(tap.decisions[0].close, true);
  assert.equal(tap.decisions[1].close, true);
  assert.equal(tap.decisions[1].clearPageSelection, true, "the release of a tap that never moved is the only clear");

  // iOS keeps a long-press selection alive under a tap, so the capture must stay
  // quiet for the rest of that gesture: clearing plus the stamp is what stops the
  // strip reopening on the selection the tap was meant to leave.
  assert.equal(canCaptureToolbarSelection(tap.state, T0), false);
  assert.equal(canCaptureToolbarSelection(tap.state, T0 + QUOTE_RECAPTURE_SUPPRESS_MS - 1), false);
  assert.equal(canCaptureToolbarSelection(tap.state, T0 + QUOTE_RECAPTURE_SUPPRESS_MS + 1), true);
});

test("a tap that wanders is a drag, and a drag leaves the selection alone", () => {
  const jitter = run([
    { type: "pointerdown", pointerId: 3, x: 40, y: 500, ...OUTSIDE },
    { type: "pointermove", pointerId: 3, x: 40 + TAP_MOVE_SLOP_PX, y: 500 },
    { type: "pointerup", pointerId: 3, ...OUTSIDE },
  ]);
  assert.equal(jitter.cleared, true, "a move up to the slop is still the reader's tap, and its release clears");

  const drag = run([
    { type: "pointerdown", pointerId: 3, x: 40, y: 500, ...OUTSIDE },
    { type: "pointermove", pointerId: 3, x: 40 + TAP_MOVE_SLOP_PX + 1, y: 500 },
    { type: "pointerup", pointerId: 3, ...OUTSIDE },
  ]);
  assert.equal(drag.cleared, false, "past the slop the gesture is a drag");

  const releasedByAnotherPointer = run([
    { type: "pointerdown", pointerId: 3, x: 40, y: 500, ...OUTSIDE },
    { type: "pointerup", pointerId: 4, ...OUTSIDE },
  ]);
  assert.equal(releasedByAnotherPointer.cleared, false, "a second pointer's release is not the tap's release");
});

test("the strip's own surface and its small composer are never dismissed by their own gestures", () => {
  for (const events of [
    [{ type: "pointerdown", pointerId: 3, x: 10, y: 10, insideToolbar: true, inputOpen: false }],
    [{ type: "pointerdown", pointerId: 3, x: 10, y: 10, insideToolbar: false, inputOpen: true }],
    [{ type: "pointerup", pointerId: 3, insideToolbar: true, inputOpen: false }],
    [{ type: "scroll", insideToolbar: true, inputOpen: false }],
    [{ type: "autohide", inputOpen: true }],
    [{ type: "selectionchange", selectionGone: true, inputOpen: true }],
  ]) {
    const outcome = run(events);
    assert.equal(outcome.decisions[0].close, false, `${events[0].type} must leave the strip open`);
    assert.equal(outcome.decisions[0].clearPageSelection, false, `${events[0].type} must not clear`);
  }
});

test("the selection collapsing on its own closes the strip without touching the page", () => {
  const gone = run([{ type: "selectionchange", selectionGone: true, inputOpen: false }]);
  assert.equal(gone.decisions[0].close, true);
  assert.equal(gone.cleared, false, "there is nothing left to clear");

  const dragging = run([{ type: "selectionchange", selectionGone: false, inputOpen: false }]);
  assert.equal(dragging.decisions[0].close, false, "a live selection is the strip's reason to be open");
});

test("a scroll of the text under the strip closes it, and the bound closes it when the browser says nothing", () => {
  const scrolled = run([{ type: "scroll", insideToolbar: false, inputOpen: false }]);
  assert.deepEqual(scrolled.decisions[0], { close: true, clearPageSelection: false });

  const bound = run([{ type: "autohide", inputOpen: false }]);
  assert.deepEqual(bound.decisions[0], { close: true, clearPageSelection: true }, "a timer is not a live gesture");
  assert.ok(QUOTE_TOOLBAR_AUTOHIDE_MS >= 5000, "the bound must be long enough to reach the strip's buttons");
});

test("Escape closes it, and a send in flight is not interrupted", () => {
  const escape = run([{ type: "escape", submitting: false }]);
  assert.deepEqual(escape.decisions[0], { close: true, clearPageSelection: false });

  const busy = run([{ type: "escape", submitting: true }]);
  assert.equal(busy.decisions[0].close, false);
});

test("a fresh capture after the suppression window opens a clean state", () => {
  const dismissed = run([
    { type: "pointerdown", pointerId: 3, x: 40, y: 500, ...OUTSIDE },
    { type: "pointerup", pointerId: 3, ...OUTSIDE },
  ]);
  const reopenedAt = T0 + QUOTE_RECAPTURE_SUPPRESS_MS + 50;
  assert.equal(canCaptureToolbarSelection(dismissed.state, reopenedAt), true);
  const reopened = openedToolbarState(dismissed.state, reopenedAt);
  assert.equal(canCaptureToolbarSelection(reopened, reopenedAt), true, "the new selection is not suppressed");
  assert.equal(reopened.tap, null, "no pending tap survives a fresh capture");
});
