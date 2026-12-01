import assert from "node:assert/strict";
import test from "node:test";

const { applyComposerTextareaHeight, growComposerTextarea } = await import("./composer-textarea-height.ts");

/**
 * Who owns the composer text area's height, when two writes are in flight.
 *
 * The card's box is animated by hand: a measurement is taken, the write lands on the next
 * frame (a px -> px change is the only intrinsic-height animation Safari and Firefox run),
 * and the card follows its child. A prompt change can also change the card's SHAPE in the
 * same step — a paste that wraps the prompt stacks the card, and the stacked card gives the
 * text the whole width, so the prompt needs FEWER lines than the number measured a moment
 * ago at the one-row width. The queued write then lands after the shape's own effect has
 * already put the text at its final height, and replaces it with the older number: the text
 * outgrows a card whose animated height was measured over the shorter box, the taller
 * content is clipped by the fold's `overflow: hidden`, and the card jumps once when the
 * hand-written height is released. That is the composer shaking once on a paste.
 *
 * So every writer claims a generation, and a queued write that no longer holds it is
 * dropped — and a write that does hold it is measured at the frame it lands, where the box
 * already carries the shape the prompt needs.
 */

/** A textarea whose content height follows a shape the test moves between. */
function makeTextarea({ shape, initial = "" }) {
  const box = {
    shape,
    style: { height: initial },
    get scrollHeight() {
      return this.shape;
    },
  };
  return box;
}

/** Install the browser pieces the module asks of, and hand back the frame queue. */
function withFrameQueue({ reducedMotion = false } = {}) {
  const frames = [];
  const previousWindow = globalThis.window;
  const previousRaf = globalThis.requestAnimationFrame;
  globalThis.window = { matchMedia: () => ({ matches: reducedMotion }) };
  globalThis.requestAnimationFrame = (callback) => {
    frames.push(callback);
    return frames.length;
  };
  const flush = () => {
    const pending = frames.splice(0, frames.length);
    for (const callback of pending) callback();
  };
  return {
    flush,
    get queued() {
      return frames.length;
    },
    restore() {
      if (previousWindow === undefined) delete globalThis.window;
      else globalThis.window = previousWindow;
      if (previousRaf === undefined) delete globalThis.requestAnimationFrame;
      else globalThis.requestAnimationFrame = previousRaf;
    },
  };
}

test("a queued write loses to the write that moved the card's shape", () => {
  const frames = withFrameQueue();
  // The one-row card: the prompt wraps to three lines at the width the `+` and Send leave.
  const ta = makeTextarea({ shape: 66, initial: "24px" });
  try {
    // A keystroke (or a paste) asks for the growth; the write is deferred to the next frame.
    growComposerTextarea(ta);
    assert.equal(ta.style.height, "24px", "the ask measures without painting: no frame sees the new height");
    assert.equal(frames.queued, 1, "the write is queued for the next frame");

    // The same step re-wraps the prompt: the line count rises, the card stacks, and the
    // stacked card gives the text its whole width — the prompt is two lines tall.
    ta.shape = 44;
    growComposerTextarea(ta, { animate: false });
    assert.equal(ta.style.height, "44px", "the shape's own write puts the text at the height the new shape needs");

    frames.flush();
    assert.equal(ta.style.height, "44px", "the older frame's number is dropped: writing 66px over the measured 44px is the jump");
  } finally {
    frames.restore();
  }
});

test("a write that owns the box is measured where the box stands when it lands", () => {
  const frames = withFrameQueue();
  const ta = makeTextarea({ shape: 66, initial: "24px" });
  try {
    growComposerTextarea(ta);
    // Nothing claimed the box in between, but the shape moved (the line count is a state
    // update that lands after the paint). The number written is the one the card lands at.
    ta.shape = 44;
    frames.flush();
    assert.equal(ta.style.height, "44px", "the frame re-measures, so a shape that moved in flight is not written as a stale height");
  } finally {
    frames.restore();
  }
});

test("a height that does not change asks for no frame and still retires the older write", () => {
  const frames = withFrameQueue();
  const ta = makeTextarea({ shape: 24, initial: "24px" });
  try {
    growComposerTextarea(ta);
    assert.equal(frames.queued, 0, "no transition, no queued write: a px -> px change of one value is nothing to animate");
    ta.shape = 66;
    growComposerTextarea(ta);
    ta.shape = 44;
    growComposerTextarea(ta, { animate: false });
    frames.flush();
    assert.equal(ta.style.height, "44px", "the newest write owns the box whatever the earlier asks queued");
  } finally {
    frames.restore();
  }
});

test("a reduced-motion reader gets the height jump back", () => {
  const frames = withFrameQueue({ reducedMotion: true });
  const ta = makeTextarea({ shape: 66, initial: "24px" });
  try {
    growComposerTextarea(ta);
    assert.equal(ta.style.height, "66px", "no frame is waited for: the transition is off in CSS, so the number lands now");
    assert.equal(frames.queued, 0, "and nothing is left in flight to overwrite a later write");
  } finally {
    frames.restore();
  }
});

test("a hand-written pin and write claims the box too", () => {
  const frames = withFrameQueue();
  const ta = makeTextarea({ shape: 66, initial: "24px" });
  try {
    growComposerTextarea(ta);
    // The corner's tall editor animates by hand: pin the height the box stands at, flush,
    // write the height it is moving to. Both writes go through the owner of the box.
    applyComposerTextareaHeight(ta, 24);
    applyComposerTextareaHeight(ta, 120);
    frames.flush();
    assert.equal(ta.style.height, "120px", "a grow queued before the fold cannot land after it and undo the animation's target");
  } finally {
    frames.restore();
  }
});
