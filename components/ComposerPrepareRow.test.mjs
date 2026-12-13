import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./ComposerPrepareRow.tsx", import.meta.url), "utf8");

/**
 * The composer's prepare-row animation, pinned at the component.
 *
 * The row keeps the content it had mounted for the length of the closing CSS
 * animation, then drops it — that ghost is what keeps the transcript from
 * snapping when an image preview leaves. Under `prefers-reduced-motion: reduce`
 * the CSS paints no closing animation, so the ghost's 260ms is a row that left
 * and visibly did not, unmounting in one frame afterwards. The settle time
 * answers the media query: reduce means the space comes back now.
 */
test("the closing ghost is unmounted at once under prefers-reduced-motion", () => {
  assert.match(source, /window\.matchMedia\("\(prefers-reduced-motion: reduce\)"\)\.matches/,
    "the close asks the same media query the stylesheet switches on");
  assert.match(source, /reduced \? 0 : CLOSE_SETTLE_MS/,
    "reduce unmounts on the next tick; full motion keeps the settle that outlasts the CSS curve");
  // The open path is untouched: an open row animates its track (or paints it at
  // once under reduce) — this is only about the ghost of a row that left.
  assert.match(source, /if \(open\) \{[\s\S]*?setShow\(true\);\s*setClosing\(false\);/, "opening clears the close timer");
});
