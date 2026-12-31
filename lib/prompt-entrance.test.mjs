import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

import { PROMPT_ENTRANCE_MS, promptEntranceKeyframes } from "./prompt-entrance.ts";

// The prompt's entrance: one element (the real transcript row) travels from the composer's
// prompt box to the row's resting place, and the prompt RPC is dispatched only when that
// travel finishes. These tests pin the geometry and the play contract; components/
// ChatInput.composer-expand.test.mjs pins the row/gate wiring.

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

test("the play is one element, backwards-filled, and answers its gate on finish and on cancel", () => {
  const source = readFileSync(new URL("./prompt-entrance.ts", import.meta.url), "utf8");
  assert.match(source, /element\.style\.opacity = "0";\s*element\.style\.transform = keyframes\[0\]\.transform;/,
    "the from-frame is installed in the same JS task that starts the animation");
  assert.match(source, /fill: "backwards"/,
    "no fill mode outlives the animation: the row's own style owns it afterwards");
  assert.match(source, /animation\.finished\s*\.then\(\(\) => \{ settled = true; settle\(\); \}\)\s*\.catch\(\(\) => \{ if \(!settled\) settle\(\); \}\);/,
    "finish and cancel share one settle, so the dispatch gate answers exactly once");
  assert.ok(PROMPT_ENTRANCE_MS > 0 && PROMPT_ENTRANCE_MS <= 600,
    "the gate is an animation, not a delay tax on the run");
});
