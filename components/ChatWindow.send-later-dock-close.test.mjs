import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
const css = await readFile(new URL("../app/native-theme.css", import.meta.url), "utf8");
const pendingSource = await readFile(new URL("./ComposerSendLater.tsx", import.meta.url), "utf8");

/**
 * The report: with several Send Later prompts waiting above the composer, only the bottom row
 * had a proper animation when its pencil / × was clicked, and clicking a row above it made
 * that row vanish in one frame and shoved the rows below it up the screen — the other rows
 * moved for a click they never made. React unmounts a task's row the frame its id leaves
 * pendingSendLater, and 1fr of an empty grid track is zero: the row's space had nothing to
 * animate from, and the neighbours snapped. The fix is the outbox tray's per-row close
 * (composer-outbox-row-clip), kept in the leaving row's own slot, so the click folds ONE row
 * and the others slide on the same curve.
 */

test("the dock rows close one by one, in the slot each row holds", () => {
  // (a) the dock rows are one component that keeps a closing ghost mounted in place.
  assert.match(pendingSource, /export function SendLaterDock\(/,
    "the dock rows need their own component to keep ghosts mounted");
  assert.match(pendingSource, /chat-send-later-dock-row-clip\$\{row\.closing \? " is-closing" : ""\}/,
    "a leaving row keeps a closing clip mounted for the length of the fold");
  assert.match(pendingSource, /key: \u0060leaving-\$\{ghost\.id\}\u0060/,
    "the ghost is keyed beside the live rows, never swapped over them");
  assert.match(pendingSource, /rows\.splice\(Math\.min\(ghost\.index, rows\.length\), 0,/,
    "the ghost lands in the slot the row held: the rows below it close the gap on the curve, not a jump");
  assert.match(pendingSource, /SEND_LATER_ROW_LEAVE_MS\)\);\s*\}/,
    "the ghost unmounts on a timer, so reduced motion never leaves a stuck fold behind");

  // (b) the fold is the tray's curve, per row: a grid track 1fr -> 0fr.
  const clip = cssRule(css, ".chat-send-later-dock-row-clip");
  assert.match(clip, /grid-template-rows:\s*1fr/, "every dock row rides its own grid track");
  const closing = cssRule(css, ".chat-send-later-dock-row-clip.is-closing");
  assert.match(closing, /animation:\s*chat-send-later-row-close/, "the close runs the dock's own curve");
  assert.match(closing, /pointer-events:\s*none/, "a closing row answers no clicks — its task is gone");
  assert.match(css, /@keyframes chat-send-later-row-close \{[\s\S]*?grid-template-rows:\s*0fr/,
    "the track travels to 0fr: the row's height folds away frame by frame, and the tail spacer follows");
  const inner = cssRule(css, ".chat-send-later-dock-row-clip > .chat-send-later-dock-row");
  assert.match(inner, /min-height:\s*0/, "no min-height floors the 0fr close short");
  assert.match(css, /\.chat-send-later-dock-row-clip\.is-closing \.send-later-pending-row \{\s*animation: none;/,
    "the closing ghost never replays the row's entrance fade");
  assert.match(css, /\.chat-send-later-dock-row-clip\.is-closing \.send-later-pending-bubble \{\s*max-height: none;/,
    "the fold clips the bubble itself: no bounded scroller re-resolving every frame of the travel");
  assert.ok(/@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.chat-send-later-dock-row-clip\.is-closing \{\s*animation: none;/.test(css),
    "the reduced-motion reader gets no animation pretending to fold");

  // (c) the spacing leaves with the row: the meeting of two rows lives between the clips,
  // never in a container gap that keeps a 6px seam open for the length of the fold.
  const dockRule = cssRule(css, ".chat-send-later-dock");
  assert.ok(!/gap:/.test(dockRule), "the dock carries no container gap");
  assert.match(css, /\.chat-send-later-dock-row-clip \+ \.chat-send-later-dock-row-clip \{\s*margin-top: 6px;/,
    "the meeting of two rows rides with the clips, so the fold takes the margin with it");

  // (d) ChatWindow's dock renders through the component, and the optimistic row wears the
  // same clip so the spacing rule covers every row of the dock.
  assert.match(source, /<SendLaterDock[\s\S]{0,80}tasks=\{pendingSendLater\}/,
    "the dock rows render through the ghost-aware component");
  assert.match(source, /className="chat-send-later-dock-row-clip"/,
    "the optimistic Creating row rides the same clip as the task rows");
  // The tray still folds as a whole when the LAST row leaves: the band is a ComposerPrepareRow.
  assert.ok(source.includes("ComposerPrepareRow open={pendingSendLater.length > 0 || sendLaterOptimistic !== null}"),
    "the whole band opens and closes on the prepare row, on top of the per-row clips");
});

function cssRule(haystack, selector) {
  const at = haystack.indexOf("\n" + selector + " {");
  assert.notEqual(at, -1, selector + " is gone from app/native-theme.css");
  const end = haystack.indexOf("}", at);
  return haystack.slice(at, end);
}
