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
 * The fix is one number, moved one place: the spacer's height, on a damped curve. The band is
 * anchored to the scrollport's bottom edge, so it grows upward, over the transcript, and the space it
 * needs opens below the reader's row — the transcript keeps every pixel the reader was reading, and
 * the bottom-most position lands the tail's last line clear of the band (`CLEARANCE_PX`, below).
 *
 * A fourth shape this effect shipped with is pinned as forbidden: compensating the scrollport by the
 * spacer's delta (`scrollTop +=`). At the tail that is arithmetically `scrollTop = scrollHeight`, so
 * the reader's sentences slid up the screen on the gesture and back down on its reversal — the report
 * "don't make the conversation content move up/down" — and it landed a few pixels short whenever a
 * frame was skipped, which is the report "the bottom of the conversation content is blocked by the
 * chat composer and task progress".
 */

test("the composer band's height rides a curve, and the scrollport is left alone", () => {
  const effect = spacerEffect();
  assert.match(effect, /createComposerSpacerFollow\(/, "the spacer height must be animated, not assigned");
  assert.match(effect, /reducedMotion: !prefersComposerSpacerMotion\(\)/,
    "a reader who asked for reduced motion keeps the instant move");
  assert.match(effect, /spacer\.style\.height = `\$\{step\.height\}px`;/);
  assert.match(effect, /setProperty\("--chat-composer-inset", `\$\{step\.height\}px`\)/,
    "the extension overlay stops above the band, so it follows the same number the spacer does");
  // The inset number is a custom property, and custom properties inherit: a per-frame write on an
  // ancestor of the transcript invalidates the style of every message on screen, every frame of
  // every band animation. Measured on the Task Progress fold (a 220ms grid-template-rows transition
  // that retargets the spacer curve per ResizeObserver frame): frame gaps of 150ms and 67ms,
  // long tasks 80-210ms; suppressing only this write, every frame of the same fold is 17ms. That
  // is the report "the Task Progress expand/collapse animation is jittery - it looks like it is
  // fetching something". So the number rides the inset layer (the parent of its only two
  // consumers - the extension dialog and custom panel), never the chat content region.
  assert.match(effect, /insetLayer\.style\.setProperty\("--chat-composer-inset"/,
    "the per-frame inset write belongs to the inset layer, whose subtree is two overlay nodes");
  assert.ok(!/region\.style\.(setProperty|removeProperty)\("--chat-composer-inset"/.test(effect),
    "no custom-property write on the transcript's ancestor - that is the per-frame full-page recalc");
  assert.match(source, /<div ref=\{chatComposerInsetLayerRef\} className="chat-composer-inset-layer">/,
    "the two extension overlays are children of the inset layer, so var(--chat-composer-inset) reaches them");
  assert.match(css, /\.chat-composer-inset-layer \{[^}]*position: absolute;[^}]*inset: 0;[^}]*z-index: 95;/,
    "the layer is a positioned shell carrying the higher of its children's z-index");
  // The band moves the transcript by nothing. `scrollTop +=` the spacer's delta is, at the tail, the
  // same write as `scrollTop = scrollHeight`: the content slides up by the band's height on the
  // gesture and back down on its reversal. The clearance below is what makes the tail readable.
  assert.ok(!/container\.scrollTop \+=/.test(effect),
    "no scrollport compensation: a composer gesture must not move the conversation");
  const paint = effect.slice(effect.indexOf("const paint = () => {"), effect.indexOf("const run = () => {"));
  assert.ok(!/container\.scrollTop/.test(paint),
    "the frame loop paints the spacer and never touches the view");
  assert.ok(!/getBoundingClientRect\(\)/.test(paint), "no layout read in the frame loop");
  assert.match(effect, /if \(frame !== null\) cancelAnimationFrame\(frame\);/,
    "the frame loop belongs to this conversation: a switch must not leave it running");
});

test("the tail keeps room to scroll clear of the band", () => {
  const effect = spacerEffect();
  // A spacer of exactly the band's height leaves the tail's last line 34px (`padding-bottom`) above
  // the band's box, and the band paints above its box: `.chat-composer-overlay::before` fades 32px of
  // transcript, the card carries a shadow. "The bottom of the conversation content would be blocked by
  // the chat composer and task progress … I should be still able to scroll down a little bit."
  assert.match(effect, /\+ CHAT_COMPOSER_SPACER_CLEARANCE_PX/,
    "the spacer is the band's live height plus a clearance, so the bottom-most position reads the tail");
  assert.match(follow, /export const CHAT_COMPOSER_SPACER_CLEARANCE_PX = (\d+);/);
  const clearance = Number(follow.match(/export const CHAT_COMPOSER_SPACER_CLEARANCE_PX = (\d+);/)[1]);
  assert.ok(clearance >= 32, "the clearance must clear the 32px fade above the band's box");
  // The band still tracks the transcript's tail: a Task Progress card that opens is room the reader
  // can scroll into, so the spacer follows the live band, it does not freeze at one height.
  assert.match(effect, /follow\.measure\(plan\.target\)/, "the spacer follows the band's live target through the planner");
});

test("a band shrink is held while it would clamp the scrollport, tail included", () => {
  const effect = spacerEffect();
  // Shrinking the spacer shortens the document; a `scrollTop` past the new maximum is clamped, and
  // a clamped `scrollTop` is the content sliding down — at the tail by the band's whole shrink,
  // which is the report "expand the Task Progress panel at the bottom, then collapse it, and the
  // conversation content moves down". Both clamp windows are decided by the one planner.
  assert.match(effect, /let deferredShrink = -1;/);
  assert.match(effect, /planComposerSpacer\(\{/);
  assert.match(effect, /if \(plan\.kind === "defer"\) \{/);
  assert.match(effect, /deferredShrink = plan\.pending;/);
  // The reader's own scroll up is the good release, and the timer is the bounded backstop whose
  // re-plan defers again while the viewport is still inside the clamp window: a shrink that would
  // slide the transcript never lands on its own.
  assert.match(effect, /const releaseDeferredShrink = \(\) => \{[\s\S]*?planComposerSpacer\(/);
  assert.match(effect, /container\.addEventListener\("scroll", releaseDeferredShrink, \{ passive: true \}\);/);
  assert.match(effect, /container\.removeEventListener\("scroll", releaseDeferredShrink\);/);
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

test("the mount is the one scrollport write, and the reader's gesture owns the view", () => {
  const effect = spacerEffect();
  assert.match(effect, /const ridingTail = \(\) => isScrollAtTail\(/);
  assert.match(effect, /CHAT_COMPOSER_FOLLOW_TOLERANCE,\s*\n\s*\);/,
    "the mount read uses the wide tolerance — a long session's tail is a few pixels off");
  assert.match(effect, /composerRidingTailRef\.current = ridingTail\(\);\s*\n\s*follow\.adopt\(height\);/,
    "the first measurement is not an animation: land it, and keep the view at the tail if that is where it opened");
  assert.match(effect, /if \(composerRidingTailRef\.current\) container\.scrollTop = container\.scrollHeight;/,
    "the one absolute write is the mount, where nothing is animating");
  // Geometry is read once per band change, never per frame: a read after a style write is the forced
  // layout of the whole transcript that drops the frames.
  const paint = effect.slice(effect.indexOf("const paint = () => {"), effect.indexOf("const run = () => {"));
  assert.ok(!/scrollHeight|clientHeight|scrollTop|getBoundingClientRect/.test(paint),
    "the frame loop writes two styles and reads nothing");
  // The reader's own gesture takes the view back, and the same handlers that cancel the prepend
  // anchor cancel this: the app moves the viewport, or the reader does, never both.
  const cancel = source.slice(source.indexOf("const cancelScrollAnchor = useCallback("), source.indexOf("}, []);", source.indexOf("const cancelScrollAnchor = useCallback(")));
  assert.match(cancel, /scrollAnchorRef\.current = null;/);
  assert.match(cancel, /composerRidingTailRef\.current = false;/,
    "a wheel in the middle of a band change must not leave the app holding the view");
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

test("large one-frame band changes are spread into smaller visual steps", () => {
  assert.match(follow, /CHAT_COMPOSER_FOLLOW_MAX_STEP_PX = 22;/,
    "a large paste, attachment, or expanded card must not move the spacer by more than 22px in one frame");
  assert.match(follow, /CHAT_COMPOSER_FOLLOW_TAU_MS = 16;/,
    "the spacer follows the composer fold at the same pace as the composer's fold");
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
