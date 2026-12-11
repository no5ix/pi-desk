import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
const chatInputSource = await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8");
const css = await readFile(new URL("../app/native-theme.css", import.meta.url), "utf8");
const follow = await readFile(new URL("../lib/chat-composer-follow.ts", import.meta.url), "utf8");

/** The composer spacer effect, from its refs to its dependency list. */
function spacerEffect() {
  const start = source.indexOf("  const composerOverlayRef = useRef<HTMLDivElement | null>(null);");
  const end = source.indexOf("}, [isEmptyNew, scrollContainerRef]);", start);
  assert.notEqual(start, -1, "the composer refs are gone");
  assert.notEqual(end, -1, "the composer spacer effect is gone");
  return source.slice(start, end);
}

/**
 * A composer band that changes height moves the conversation. Smoothly, or all at once.
 *
 * The composer floats over the scrollport and the transcript's tail ends with a spacer of the
 * band's live height, so every band change is a change to the page: the Task Progress card, the
 * Edited files card, an armed Send Later moment, a steer row, a queued prompt, an image preview, a
 * file chip, a pasted paragraph, the card opening into its tall editor. The reader is at the bottom
 * of a long session, so the text they are reading is the thing that reacts — and the report was
 * that it reacts in steps.
 *
 * Three ways this effect used to produce the steps, all pinned here:
 *  - the spacer and `scrollTop = scrollHeight` were written in the ResizeObserver callback, and
 *    the `scrollHeight` read follows the spacer's style write, so every animation frame of every
 *    band change forced a synchronous layout of the whole transcript. In a long session frames
 *    drop, the band lands before the transcript catches up, and the view arrives in two moves;
 *  - a band row with no fold of its own (the file chips) changes the band in ONE frame, so the
 *    conversation jumps by the row;
 *  - the ride was decided by a 2px test recomputed each frame, so one lagging frame dropped the
 *    follow, and the tail-follow snapped the remainder — follow, drop, snap: jitter.
 *
 * The fix is one number, moved two places: the spacer's height on a damped curve, and the
 * scrollport by exactly that frame's delta.
 */

test("the composer band's height rides a curve, and the scrollport follows the same delta", () => {
  const effect = spacerEffect();
  assert.match(effect, /createComposerSpacerFollow\(/, "the spacer height must be animated, not assigned");
  assert.match(effect, /reducedMotion: !prefersComposerSpacerMotion\(\)/,
    "a reader who asked for reduced motion keeps the instant move");
  assert.match(effect, /spacer\.style\.height = `\$\{step\.height\}px`;/);
  assert.match(effect, /setProperty\("--chat-composer-inset", `\$\{step\.height\}px`\)/,
    "the extension overlay stops above the band, so it follows the same number the spacer does");
  // The compensation: the same delta, added. An absolute write (`= scrollHeight`) reads the layout
  // it just invalidated, and the reader's row is moved by whatever the browser had settled.
  assert.match(effect, /container\.scrollTop \+= step\.delta;/,
    "the scrollport must move by exactly the pixels the spacer moved, as a write");
  const paint = effect.slice(effect.indexOf("const paint = () => {"), effect.indexOf("const apply = (next: number)"));
  assert.ok(!/container\.scrollTop = container\.scrollHeight/.test(paint),
    "reading scrollHeight after writing the spacer's height forces a layout of the transcript per frame");
  assert.ok(!/getBoundingClientRect\(\)/.test(paint), "no layout read in the frame loop");
  assert.match(effect, /if \(frame !== null\) cancelAnimationFrame\(frame\);/,
    "the frame loop belongs to this conversation: a switch must not leave it running");
});

test("the band's measured height comes off the observer entry, not off a forced layout", () => {
  const effect = spacerEffect();
  assert.match(effect, /new ResizeObserver\(\(entries\) => \{[\s\S]*resizeEntryHeight\(entries\[entries\.length - 1\]\)/,
    "the entry carries the border box for free; reading a rect per frame is the layout that drops frames");
  assert.match(source, /function resizeEntryHeight\(entry: ResizeObserverEntry \| undefined\)/);
  assert.match(source, /borderBoxSize/, "borderBoxSize is what getBoundingClientRect().height reports");
  // A first measurement is not an animation: it lands, and a view at the tail stays at the tail.
  assert.match(effect, /follow\.adopt\(height\);/);
  assert.match(effect, /if \(composerRidingTailRef\.current\) container\.scrollTop = container\.scrollHeight;/,
    "the one absolute write is the mount, where nothing is animating");
});

test("riding the tail is decided once per band change, on the wide tolerance", () => {
  const effect = spacerEffect();
  assert.match(effect, /const ridingTail = \(\) => isScrollAtTail\(/);
  assert.match(effect, /CHAT_COMPOSER_FOLLOW_TOLERANCE,\s*\n\s*\);/,
    "the ride's tolerance is the wide one — a lagging frame must not drop the compensation mid-move");
  assert.match(effect, /composerRidingTailRef\.current = ridingTail\(\);\s*\n\s*if \(follow\.measure\(height\)/,
    "one geometry read per band change, never per frame");
  // The reader's own gesture takes the view back, and the same handlers that cancel the prepend
  // anchor cancel this: the app moves the viewport, or the reader does, never both.
  const cancel = source.slice(source.indexOf("const cancelScrollAnchor = useCallback("), source.indexOf("}, []);", source.indexOf("const cancelScrollAnchor = useCallback(")));
  assert.match(cancel, /scrollAnchorRef\.current = null;/);
  assert.match(cancel, /composerRidingTailRef\.current = false;/,
    "a wheel in the middle of a band change must not keep moving the view");
  assert.match(source, /onWheel=\{cancelScrollAnchor\}/);
  assert.match(source, /onTouchStart=\{cancelScrollAnchor\}/);
  assert.match(source, /onKeyDown=\{cancelScrollAnchor\}/);
});

test("the ride never fights the browser's own anchoring, and keeps the tail's padding", () => {
  // One mechanism owns the scrollport. With `overflow-anchor: auto` the browser anchors the same
  // spacer change on top of this one, and the two disagree by a frame — the page moves twice.
  assert.match(css, /\.chat-scroll-container \{[^}]*overflow-anchor: none;[^}]*padding-bottom: 3[0-9]px;/s);
  // The band's rows keep folding: a row that opens over frames is less for the ride to absorb.
  assert.match(css, /\.composer-prepare-row\.is-open \{\s*animation: composer-prepare-row-open/);
  assert.match(css, /@keyframes composer-prepare-row-close \{[\s\S]*grid-template-rows: 0fr;/);
});

test("the band's rows open and close, and the file chips are one of them", () => {
  // The image previews and the armed Send Later moment already fold. The text-file chips were the
  // band row left out: attaching a file took the whole chip in one frame, and removing the last one
  // gave it back in one frame.
  const rowOpen = "<ComposerPrepareRow open={attachedFiles.length > 0}>";
  const start = chatInputSource.indexOf(rowOpen);
  assert.notEqual(start, -1, "the attached-file chips must open and close in a prepare row, not land");
  const end = chatInputSource.indexOf("</ComposerPrepareRow>", start);
  assert.notEqual(end, -1, "the prepare row around the file chips is not closed");
  assert.match(chatInputSource.slice(start, end), /<AttachedFileChips/, "the chips are the row's content");
  assert.match(chatInputSource, /<ComposerPrepareRow open=\{attachedImages\.length > 0\}>/);
});

test("the ride's duration is a fold, not a crawl, and a frame's move is capped", () => {
  assert.match(follow, /export const CHAT_COMPOSER_FOLLOW_TAU_MS = \d+;/);
  assert.match(follow, /export const CHAT_COMPOSER_FOLLOW_MAX_FRAME_MS = \d+;/);
  assert.match(follow, /export const CHAT_COMPOSER_FOLLOW_MAX_STEP_PX = \d+;/);
  // Damped toward the target, capped and floored by the gap, so the curve can only approach: an
  // overshoot would push the view past the tail and bounce, and the scrollport is moved by the same
  // delta the spacer grew by.
  assert.match(follow, /const damped = gap \* \(1 - Math\.exp\(-elapsed \/ tauMs\)\);/);
  assert.match(follow, /Math\.min\(Math\.abs\(damped\), maxStepPx\)/);
  assert.match(follow, /const next = shown \+ Math\.sign\(gap\) \* Math\.min\(speed, magnitude\);/);
  assert.match(follow, /const height = Math\.round\(shown\);\s*\n\s*const delta = height - painted;/,
    "the delta the scrollport moves by is derived from the height the spacer was painted at");
});
