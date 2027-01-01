import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import {
  PROMPT_ENTRANCE_MS,
  promptEntranceKeyframes,
  playPromptEntrance,
  registerPromptEntranceRow,
  getPromptEntranceRow,
  subscribePromptEntranceRow,
} from "./prompt-entrance.ts";
// The prompt's entrance: one element (the real transcript row) travels from the composer's
// prompt box to the row's resting place, and the prompt RPC is dispatched only when that
// travel ENDS. These tests pin the geometry, the outcome contract (completed / cancelled /
// skipped / failed are four different answers — a cancel is never a completion), and the
// committed-row registry the gate plays on. components/ChatInput.composer-expand.test.mjs
// pins the row/gate wiring in the components.
test("the row starts at the composer's centre and lands at its own", () => {
  const row = { top: 200, left: 800, width: 300, height: 120 };
  const composer = { top: 640, left: 500, width: 600, height: 24 };
  const frames = promptEntranceKeyframes(row, composer);
  assert.ok(frames, "a visible row animates");
  const parse = (t) => /translate\(([-\d.]+)px, ([-\d.]+)px\)/.exec(t);
  const [fx, fy] = parse(frames[0].transform).slice(1).map(Number);
  // Composer centre (800, 652) minus row centre (950, 260) = (-150, 392).
  assert.equal(fx, -150, "the from-frame sits at the composer's horizontal centre");
  assert.equal(fy, 392, "the from-frame sits at the composer's vertical centre");
  assert.equal(frames[0].opacity, "0", "the prompt fades in as it moves; it never paints its base style first");
  assert.equal(frames[1].transform, "translate(0px, 0px)", "the to-frame is the row's own resting position");
  assert.equal(frames[1].opacity, "1");
});
test("a row that cannot be seen animates nothing", () => {
  assert.equal(promptEntranceKeyframes({ top: 0, left: 0, width: 0, height: 40 }, { top: 0, left: 0, width: 10, height: 10 }), null,
    "a zero-width row (unmounted list, hidden panel) moves nothing");
  assert.equal(promptEntranceKeyframes({ top: Number.NaN, left: 0, width: 10, height: 10 }, { top: 0, left: 0, width: 10, height: 10 }), null,
    "a non-finite box moves nothing and never paints NaN");
});
function fakeElement(finishMode) {
  const style = { opacity: "", transform: "", removeProperty(k) { this[k] = ""; } };
  let settle = null;
  const animation = {
    finished: new Promise((resolve, reject) => { settle = { resolve, reject }; }),
    cancel() { settle.reject(new Error("AbortError")); },
  };
  return {
    style,
    animate(keyframes, options) {
      assert.equal(options.fill, "backwards");
      assert.equal(options.duration, PROMPT_ENTRANCE_MS);
      return animation;
    },
    finish() { settle.resolve(); },
    styleOf: () => style,
  };
}
function rowRect() { return { top: 100, left: 100, width: 200, height: 40 }; }
function composerRect() { return { top: 500, left: 50, width: 300, height: 30 }; }
test("a finished movement answers completed — and answers exactly once", async () => {
  const el = fakeElement();
  const handle = playPromptEntrance(el, rowRect(), composerRect(), { reducedMotion: () => false });
  assert.equal(el.styleOf().opacity, "0", "the from-frame is installed in the same JS task that starts the animation");
  el.finish();
  assert.equal(await handle.done, "completed");
  assert.equal(el.styleOf().opacity, "", "the row's own style owns the layout afterwards");
  const later = await handle.done;
  assert.equal(later, "completed", "the outcome is answered exactly once");
});
test("a cancelled movement answers cancelled — never completed", async () => {
  const el = fakeElement();
  const handle = playPromptEntrance(el, rowRect(), composerRect(), { reducedMotion: () => false });
  handle.cancel();
  assert.equal(await handle.done, "cancelled",
    "cancel() is an interruption, NOT a completion: the dispatch gate must not open on it");
});
test("a cancel from outside the app answers cancelled — never completed", async () => {
  const el = fakeElement();
  let created = null;
  const outer = {
    style: { opacity: "", transform: "", removeProperty(k) { this[k] = ""; } },
    animate(kf, o) { created = el.animate(kf, o); return created; },
  };
  const handle = playPromptEntrance(outer, rowRect(), composerRect(), { reducedMotion: () => false });
  // The outside cancel (a devtools/dev-overlay animation teardown is the real-world case)
  // rejects the WAAPI finished promise; that is "cancelled", not "completed".
  created.cancel();
  assert.equal(await handle.done, "cancelled");
});
test("reduced motion answers skipped — the explicit accessibility completion, not a delay", async () => {
  let animated = false;
  const el = { style: { removeProperty() {} }, animate() { animated = true; return { finished: Promise.resolve(), cancel() {} }; } };
  const handle = playPromptEntrance(el, rowRect(), composerRect(), { reducedMotion: () => true });
  assert.equal(await handle.done, "skipped");
  assert.equal(animated, false, "reduced motion never animates and never waits on a timer");
});
test("a play that cannot start answers failed", async () => {
  const el = { style: { opacity: "", transform: "", removeProperty() {} }, animate() { throw new Error("no WAAPI here"); } };
  const handle = playPromptEntrance(el, rowRect(), composerRect(), { reducedMotion: () => false });
  assert.equal(await handle.done, "failed");
});
test("the registry hands the gate the COMMITTED row, on attach and on removal", () => {
  const key = "sub-1";
  const seen = [];
  const off = subscribePromptEntranceRow((k, el) => seen.push([k, el ? "attach" : "remove"]));
  assert.equal(getPromptEntranceRow(key), null, "nothing is mounted before the row commits");
  const el = { nodeType: 1 };
  registerPromptEntranceRow(key, el);
  assert.equal(getPromptEntranceRow(key), el, "the registration is the committed element");
  registerPromptEntranceRow(key, null);
  assert.equal(getPromptEntranceRow(key), null, "detach removes it — the gate hears about the removal");
  assert.deepEqual(seen, [[key, "attach"], [key, "remove"]]);
  off();
  registerPromptEntranceRow(key, el);
  assert.equal(seen.length, 2, "an unsubscribed gate hears nothing more");
  registerPromptEntranceRow(key, null);
});
test("the play contract stays one element, backwards-filled, with four distinct outcomes", () => {
  const source = readFileSync(new URL("./prompt-entrance.ts", import.meta.url), "utf8");
  assert.match(source, /element\.style\.opacity = "0";\s*element\.style\.transform = keyframes\[0\]\.transform;/,
    "the from-frame is installed in the same JS task that starts the animation");
  assert.match(source, /fill: "backwards"/,
    "no fill mode outlives the animation: the row's own style owns it afterwards");
  assert.match(source, /const answer = \(value: PromptEntranceOutcome\) => \{\s*if \(outcome !== null\) return;/,
    "one answer per movement: completed, cancelled, skipped and failed are four distinct outcomes, answered once");
  assert.match(source, /animation\.finished\s*\.then\(\(\) => answer\("completed"\)\)/,
    "only a movement that ran to its end answers completed");
  assert.match(source, /\.catch\(\(\) => answer\("cancelled"\)\)/,
    "the finished promise rejecting (any cancel) answers cancelled — never completed");
  assert.ok(PROMPT_ENTRANCE_MS > 0 && PROMPT_ENTRANCE_MS <= 600,
    "the gate is an animation, not a delay tax on the run");
});
