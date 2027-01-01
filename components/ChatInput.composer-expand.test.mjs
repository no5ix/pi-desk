import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

// The composer's corner: the way into the tall editor, and the same mark turned around is
// the way back. It is NOT part of the resting card — a one-line prompt is a one-row card with no
// affordance above it — so it arrives with the second line (`COMPOSER_CORNER_MIN_LINES = 1`,
// typed or wrapped, both measured) and leaves with it.
//
// The mark is a corner of the card, and the two rules that place it are pinned: it sits on
// Send's vertical line (the card's two right marks read as one column), and it keeps the same
// distance to the card's top edge as to its right edge. Only the FIRST line of text stops
// short of it, with `padding-right` on the field — never `padding-top` (a band of card the
// user clicks into and cannot type in) and never `padding-left` (a second, ragged left column).
//
// The card has two shapes, and they are pinned here too: one row (the `+`, the prompt, Send)
// while the prompt is one line, and the prompt on its own row above the `+` and Send once it
// wraps, so the typing happens in the block and the band between the two controls is the card,
// not the field. The line count is taken at the one-row width, so the layout cannot feed back
// on the measurement.
//
// What is pinned here: the pair of states, the measurement that decides when the corner exists,
// the room the mark takes out of the text, its placement, both shapes of the row, and the fact
// that the expanded card is the stacked shape the resting card grows into.

const chatInput = readFileSync(new URL("./ChatInput.tsx", import.meta.url), "utf8");
const sessionHook = readFileSync(new URL("../hooks/useAgentSession.ts", import.meta.url), "utf8");
const draftStore = readFileSync(new URL("../lib/draft-store.ts", import.meta.url), "utf8");
const promptRecovery = readFileSync(new URL("../lib/prompt-recovery.ts", import.meta.url), "utf8");
const chatWindow = readFileSync(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
const icon = readFileSync(new URL("./ComposerExpandIcon.tsx", import.meta.url), "utf8");
const heightSource = readFileSync(new URL("../lib/composer-textarea-height.ts", import.meta.url), "utf8");
const promptEntrance = readFileSync(new URL("../lib/prompt-entrance.ts", import.meta.url), "utf8");
const css = readFileSync(new URL("../app/native-theme.css", import.meta.url), "utf8");

// The tail of the shared submission path's dependency array. Every anchor that slices the
// submitResolvedMessage body ends at this exact line, so when the path gains a dependency
// this constant moves once and every slice follows it.
const SUBMIT_DEPS = "  }, [draftKey, clearInput, sessionMentionTargetsRef, waitForSubmissionFold, onSubmissionPendingChange]);";

/** One CSS block, by selector. The fork indents whole sections, so the selector only has
    to open its own line; the block runs to the `}` that closes its line. `nth` walks past
    the first match, which is how a `pointer: coarse` override is read next to its base. */
function cssRule(source, selector, nth = 0) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`\\n\\s*${escaped}\\s*\\{`, "g");
  let seen = 0;
  for (let at = re.exec(source); at; at = re.exec(source)) {
    if (seen++ === nth) return source.slice(at.index, source.indexOf("\n}", at.index));
  }
  return null;
}

test("the corner exists, and it is drawn only past the device's threshold", () => {
  const corner = /cornerVisible && \(\s*<button[\s\S]*?className="chat-composer-expand"[\s\S]*?<\/button>/.exec(chatInput);
  assert.ok(corner, "the composer draws a corner button of its own, and it is gated");
  const markup = corner[0];
  for (const state of ["chat.expandComposer", "chat.collapseComposer"]) {
    assert.ok(markup.includes(state), `the corner is labelled for both states (${state})`);
  }
  assert.ok(/data-expanded=\{expanded \? "true" : "false"\}/.test(markup), "the corner states which end of the gesture it is");
  assert.ok(/aria-expanded=\{expanded\}/.test(markup), "the corner tells a reader what is expanded");
  assert.ok(/onClick=\{\(\) => changeExpanded\(!expanded\)\}/.test(markup), "the composer changes its locally owned expansion state");
  assert.ok(/<ComposerExpandIcon expanded=\{expanded\} \/>/.test(markup), "one glyph, turned by the state");
  // The resting card is a one-row card: a corner above a one-line prompt is a glyph for a
  // gesture that does nothing, and it pushed the text into a gutter it did not need.
  assert.ok(/const COMPOSER_CORNER_MIN_LINES = 1;/.test(chatInput),
    "the corner's threshold is one exported number: **more than one line**, the rule the user set, not a magic value in three places");
  assert.ok(/const COMPOSER_CORNER_MIN_LINES_MOBILE = 2;/.test(chatInput),
    "and a second exported number for a mobile device: **more than two lines**, the rule the user set there - a phone's narrow card wraps an ordinary sentence past the desktop threshold, so the corner rose over a prompt that never asked for the editor");
  assert.ok(/const cornerMinLines = composerCornerMinLines\(isMobile \|\| coarsePointer\);/.test(chatInput),
    "the device's threshold comes from the one exported helper, asked on the composer's own mobile test (a phone, or any touch device) - a desktop window dragged narrow is not a phone");
  assert.ok(/const cornerVisible = !compact && canExpand\n\s*&& \(expanded \|\| textLines > cornerMinLines\);/.test(chatInput),
    "compact (the quote box) has no corner, no host means no corner, and the corner needs the editor open OR a prompt past the device's threshold");
  assert.ok(/const \[textLines, setTextLines\] = useState\(1\);/.test(chatInput),
    "the line count is the composer's own measurement, not a `\\n` count: a long sentence WRAPS, and a wrapped sentence must raise the corner like a typed newline");
  assert.ok(chatInput.indexOf("const cornerVisible") < chatInput.indexOf('className={`chat-composer'),
    "the card's class list is built from the same answer the corner is drawn from");
  assert.ok(/className=\{`chat-composer\$\{compact \? " is-compact" : ""\}\$\{expanded \? " is-expanded" : ""\}\$\{cornerVisible \? " has-expand" : ""\}`\}/.test(chatInput),
    "the card carries the expanded state, so the stylesheet owns the height, and the gutter class only with the corner: `has-expand` on a resting card indents a one-line prompt for a glyph that is not there");
});

test("the corner is measured out of the box, released and restored", () => {
  // Counting lines in the string never sees a wrap, and reading `scrollHeight` on the box
  // the composer sized reports that size, not the text's: the corner stayed hidden on a
  // wrapped sentence and appeared on a card that was only tall. So the count comes from the
  // element, released from every height bound it carries. `!important` inline declarations
  // are the only thing that beats the expanded editor's stylesheet `!important`.
  assert.match(chatInput, /import \{ applyComposerTextareaHeight, growComposerTextarea, measureComposerTextLines, prefersReducedMotion \} from "@\/lib\/composer-textarea-height";/,
    "the count is asked of the module that owns the composer's height, next to the autosize it shares the box with");
  const measure = /export function measureComposerTextLines\(\s*textarea: HTMLTextAreaElement,\s*\{ width \}: \{ width\?: number \} = \{\},\s*\): number \{[\s\S]*?\n\}/.exec(heightSource);
  assert.ok(measure, "the measurement is exported");
  const body = measure[0];
  assert.ok(/const properties = pinned\s*\?\s*\[\s*"height", "min-height", "max-height",\s*"width", "flex", "margin", "order", "box-sizing",\s*\] as const\s*:\s*\["height", "min-height", "max-height"\] as const;/.test(body),
    "the three height bounds are always saved, by their CSS names — getPropertyValue and removeProperty speak CSS, and a camelCase name reads back empty, which leaves the released box behind and the expanded editor with no height of its own — and the width pair only on the pinned path, because a count taken at the element's own box has to leave the flex item exactly as the row laid it out");
  assert.ok(/getPropertyPriority\(property\)/.test(body),
    "and each one's priority, because the box it returns to may be `!important`");
  for (const write of [
    'style.setProperty("height", "auto", "important")',
    'style.setProperty("min-height", "0px", "important")',
    'style.setProperty("max-height", "none", "important")',
  ]) {
    assert.ok(body.includes(write), `the release writes ${write}`);
  }
  // The width the count is taken at is the caller's measured one-row box, in px, and only when
  // the caller passes one. The stacked card and the tall editor give the text a WIDER box, so a
  // count taken there would drop to one line, un-stack the card, wrap again, and loop; the caller
  // hands back the width it measured while the card was one row. In the one-row shape the caller
  // passes nothing and the element's own box answers — that box is the width the prompt is typed
  // at. What is forbidden is the arithmetic app/native-theme.css used to own for it.
  assert.ok(/if \(pinned\) \{[\s\S]*?style\.setProperty\("width", `\$\{Math\.round\(width\)\}px`, "important"\)/.test(body),
    "the pinned width is a px number the layout gave, not a calculation about the row");
  assert.ok(body.indexOf('style.setProperty("width"') > body.indexOf("if (pinned) {"),
    "and it is written inside that branch: measuring at the element's own box pins no width, no flex basis, no margin");
  assert.ok(/style\.setProperty\("flex", "0 0 auto", "important"\)/.test(body)
    && /style\.setProperty\("margin", "0", "important"\)/.test(body)
    && /style\.setProperty\("box-sizing", "border-box", "important"\)/.test(body),
    "the pinned width is the USED width: `flex: 1 1 auto` would grow the item back to the row's free space, a margin would eat into it, and a content-box width would not include the padding");
  assert.ok(/style\.setProperty\("order", "0", "important"\)/.test(body),
    "and the stacked card's `order: -1` is neutralised while the box is released");
  assert.ok(!/--composer-text-row-width/.test(css),
    "the stylesheet ships no arithmetic for the one-row width: it was the card less two discs and two gaps, while the row's real cluster is the `+`, the model / reasoning / preset chips, the side chat and Send — some 200px wider than the box the prompt is typed in. Measured at it, a paragraph that visibly wrapped counted as ONE line: the caret sat at the box's right edge and the expand corner never arrived (the report: \"not enough space for one line … it didn't show up\")");
  const read = body.indexOf("textarea.scrollHeight");
  const restore = body.indexOf("for (const { property, value, priority } of saved)");
  assert.ok(read > 0 && restore > read,
    "the height is read between the release and the restore: nothing yields to the browser there, so no frame is painted released (a released box that paints is the flash the smooth growth was asked to replace)");
  assert.ok(/if \(value\) style\.setProperty\(property, value, priority\);\s*\n\s*else style\.removeProperty\(property\);/.test(body),
    "every property is put back, an empty one removed rather than written as \"\"");
  assert.ok(/const text = Math\.max\(0, content - paddingTop - paddingBottom\);\s*\n\s*return Math\.max\(1, Math\.ceil\(text \/ line - MEASURED_LINE_TOLERANCE\)\);/.test(body),
    "the count is the number of lines the prompt NEEDS, so it rounds UP: a prompt that no longer fits on one line is a two-line prompt, and `Math.round` called 1.1 lines \"one\" — the second line was there, clipped by the box's own pinned height, and the corner stayed away. The box's vertical padding is still subtracted exactly (the element's computed padding, not a guessed allowance), so a rule that only adds padding cannot raise the corner");
  assert.ok(/const MEASURED_LINE_TOLERANCE = 0\.25;/.test(heightSource),
    "a quarter of the line box is what the round-up has to absorb: a one-line box is 24px over a 21.7px line box at the composer's own size (1.106), and the reports called that resting card one line");
  for (const read of ["paddingTop", "paddingBottom", "lineHeight", "fontSize"]) {
    assert.ok(body.includes(`computed?.${read}`), `the count reads the box's own ${read}, so any font size and any padding shape is answered by the element`);
  }
  const call = /const measureTextLines = useCallback\(\(\) => \{[\s\S]*?\n  \}, \[\]\);/.exec(chatInput);
  assert.ok(call, "the composer wraps the measurement in a callback");
  assert.ok(/measureComposerTextLines\(ta\)/.test(call[0]), "it is the module's function doing the counting");
  assert.ok(/setTextLines\(\(current\) => \(current === lines \? current : lines\)\)/.test(call[0]),
    "the state only moves on a real change: a resize fires on every pixel, and a new array each time would re-render the composer mid-typing");
  assert.ok(/textRowWidthRef\.current = width;/.test(call[0]),
    "the width the count is taken at is recorded in the card's ONE row, where the box IS the width the prompt is typed at");
  assert.ok(/measureComposerTextLines\(ta, \{ width: textRowWidthRef\.current \}\)/.test(call[0]),
    "and the recorded row width is what the wider boxes (the stacked card, the tall editor) are counted at, so the shape cannot feed back on the count");
  assert.ok(/rowWidthStaleRef\.current = true;/.test(chatInput),
    "a real change to the card's width (a window drag, an open panel, a keyboard) marks the recorded row width stale, so the count goes back to the box the text has now");
  assert.ok(/useLayoutEffect\(\(\) => \{[\s\S]*?cardShapeRef\.current = \{ stacked, expanded \};\s*\n\s*measureTextLines\(\);\s*\n\s*\}, \[value, expanded, stacked, composerTier, measureTextLines\]\);/.test(chatInput),
    "the prompt, the tier and the card's own state are what the count depends on, and the count is taken in the LAYOUT phase: a passive effect runs after the paint, so a paste painted the wrapped text clipped in the one-row card for a frame and folded on the next — the composer jumped once");
  assert.ok(/new ResizeObserver\(\(entries\) => \{[\s\S]*?measureTextLines\(\);\s*\n\s*\}\);/.test(chatInput) && /observer\.observe\(ta\)/.test(chatInput),
    "and the box is observed: a window drag, a keyboard or an open panel re-wraps the same text, and the corner has to follow (the callback is gated on the width — see the send-collapse test)");
});

test("a prompt that shrinks back to the device's threshold folds the card again", () => {
  // The corner that arrived with the second line has to leave with it, and a card left open
  // as the editor after the last line was deleted kept a tall box around one character.
  const fold = /const wasCornerRef = useRef\(false\);[\s\S]*?\}, \[textLines, cornerMinLines, expanded, changeExpanded\]\);/.exec(chatInput);
  assert.ok(fold, "an effect keyed to the line count");
  const body = fold[0];
  assert.ok(/wasCornerRef\.current = true;/.test(body) && /textLines > cornerMinLines/.test(body),
    "the card remembers that the corner had arrived: the rule only closes a card the corner opened, on the same (device's) threshold that opened it");
  assert.ok(/if \(wasCornerRef\.current && expanded\) changeExpanded\(false\);/.test(body),
    "a corner-opened editor closes when its prompt falls back to the threshold, while an editor opened manually on an empty box stays open");
  assert.ok(/wasCornerRef\.current = false;/.test(body), "and the memory is cleared, so one fold per gesture");
  assert.ok(!/textLines > \d/.test(chatInput.replace(/const stacked = !compact && \(expanded \|\| textLines > 1\);/, "")),
    "the corner's threshold is the one exported number: the composer's only literal line count is its own stacked rule, so the corner and the fold cannot drift apart");
});

test("the corner sits in the card's upper-RIGHT, on Send's line, and only the first line stops short of it", () => {
  const corner = cssRule(css, ".chat-composer > .chat-composer-expand");
  assert.ok(corner, "the corner is styled against the card, as its direct child");
  assert.match(corner, /position: absolute;/, "it is laid over the card's padding band, not added to the row");
  const inset = "calc(var(--composer-send-size) / 2 - 5px)";
  assert.ok(corner.includes(`top: ${inset};`),
    "the corner sits on Send's vertical line: the disc is `--composer-send-size` wide inside the card's 8px inset, so its centre is `8 + size/2`, and the 26px plate centres its 18px glyph there from `size/2 - 5px`");
  assert.ok(corner.includes(`right: ${inset};`), "and the same number is the RIGHT inset");
  const topInset = /top: ([^;]+);/.exec(corner)?.[1];
  const rightInset = /right: ([^;]+);/.exec(corner)?.[1];
  assert.equal(topInset, rightInset,
    "the **same distance to the card's top edge as to its right edge** — one inset read twice, so the mark reads as a corner of the card and not as a control pinned to the row");
  assert.doesNotMatch(corner, /left:/,
    "no left anchor: the card's left column is the `+`'s, and the ask put the corner in the upper-right, on Send's line");
  assert.match(corner, /width: 26px;[\s\S]*height: 26px;/, "a corner affordance, smaller than the row's discs");
  assert.match(corner, /border-radius: 9px;/, "a plate radius, not Send's disc");
  assert.match(corner, /background: transparent;/, "no plate at rest, so the card stays one surface");

  const coarse = cssRule(css, ".chat-composer > .chat-composer-expand", 1);
  assert.ok(coarse, "a finger's tier is its own block");
  const fingerInset = "calc(var(--composer-send-size) / 2 - 10px)";
  assert.match(coarse, /width: 36px;[\s\S]*height: 36px;/,
    "the glyph is 18px, so the plate it lives on is the touch target");
  assert.ok(coarse.includes(`top: ${fingerInset};`) && coarse.includes(`right: ${fingerInset};`),
    "the phone's disc is 44px inside the card's 8px inset, so the 36px plate centres on it from `size/2 - 10px` = 12px — written twice: 12px to the top edge, 12px to the right");
  assert.match(coarse, /border-radius: 12px;/, "a plate radius, not Send's disc");

  // The corner sits on the text's first line, so only that FIRST line stops short of it,
  // with `padding-right` on the field: the glyph is on the field's right, and `text-indent`
  // can only step text right, never off a right-side mark. What stays forbidden is what the
  // earlier shape did: a `padding-top` of 26px pushed the text under the glyph and left a band
  // of card that clicked into nothing — "I should be able to type in the red frame area" — and
  // a `padding-left` opened a second, ragged left column.
  const gutter = cssRule(css, ".chat-composer.has-expand .chat-composer-editor > .chat-input-textarea");
  assert.ok(gutter, "the card steps the first line clear of the corner only when it is drawn");
  assert.match(gutter, /padding-right: 34px;/, "the plate's left edge is ~35px in, the row's field ends 14px in: 34px of right padding stands the ink clear of the glyph");
  for (const dead of ["padding-top", "padding-left"]) {
    assert.ok(!gutter.includes(`${dead}:`), `no ${dead}: the box is the editor from its first pixel, so every line is typeable`);
  }
  const stackedGutter = cssRule(css, ".chat-composer.has-expand .chat-composer-editor[data-stacked] > .chat-input-textarea");
  assert.match(stackedGutter ?? "", /padding-right: 40px;/,
    "the stacked block carries no right margin (its field ends 8px in), so it needs 40px for the same clearance");
  const coarseGutter = cssRule(css, ".chat-composer.has-expand .chat-composer-editor > .chat-input-textarea", 1);
  assert.match(coarseGutter ?? "", /padding-right: 40px;/, "and the gutter follows the finger's plate (36px from 12px in: its edge is 48px)");
  const coarseStacked = cssRule(css, ".chat-composer.has-expand .chat-composer-editor[data-stacked] > .chat-input-textarea", 1);
  assert.match(coarseStacked ?? "", /padding-right: 46px;/, "and the finger's stacked block keeps the same clearance");
  assert.ok(!/\.chat-composer\.has-expand[^\n]*\{[^}]*padding-top/.test(css),
    "no band above the text anywhere on the expanded card: a band outside the box is not typeable, and it is what the ask called out");
});

test("the card has two shapes: one row for one line, the prompt above the controls past it", () => {
  // The ask, from the two screenshots: a one-line prompt is one row (`+`, the text, Send);
  // past one line the text is the card's block and the typing happens there, and the band
  // between the `+` and Send is the card, not the field — a click there reaches nothing. The
  // tall editor is the same stacked shape, taken further, so the expanded card is NOT a third
  // geometry.
  assert.match(chatInput, /const stacked = !compact && \(expanded \|\| textLines > 1\);/,
    "the stacked shape is the card's own state: the prompt's second line, or the open editor; the quote box keeps its column");
  assert.match(chatInput, /data-stacked=\{stacked \? "true" : undefined\}/,
    "the card marks the shape and the stylesheet lays it out");
  assert.match(chatInput, /useLayoutEffect\(resizeTextarea, \[value, fontSize, stacked, resizeTextarea\]\);/,
    "the autosize runs again when the shape changes: the text's width changes with it, so the height it grew is stale");
  const row = cssRule(css, ".chat-composer-editor[data-inline]");
  assert.ok(row, "the row is styled in the stylesheet");
  for (const declaration of ["display: flex;", "flex-direction: row;", "gap: 0;", "align-items: flex-end;"]) {
    assert.ok(row.includes(declaration), `the one-row card keeps ${declaration}`);
  }
  const stacked = cssRule(css, ".chat-composer-editor[data-stacked]");
  assert.ok(stacked, "the stacked card is a rule of its own");
  assert.match(stacked, /flex-wrap: wrap;/, "one wrapping row is both shapes: the text's basis is the whole width, so the row breaks after it");
  assert.match(stacked, /column-gap: 6px;/, "the controls' row keeps the row's 6px gaps");
  const stackedText = cssRule(css, ".chat-composer-editor[data-stacked] > .chat-input-textarea");
  assert.ok(stackedText, "the text's stacked box is a rule of its own");
  assert.match(stackedText, /order: -1;/, "the text leads the wrapped row while the DOM keeps the row's order: the `+`, the prompt, Send");
  assert.match(stackedText, /flex: 0 0 100%;/, "the text takes the card's whole width on its own row (the ask: type in the block)");
  assert.match(stackedText, /margin: 0 0 6px;/, "no horizontal margin in the stacked shape — a full basis plus a margin is what pushed the text past the card's edge; the 6px below is the room above the controls");
  assert.match(stackedText, /padding: 8px 13px 0 calc\(var\(--composer-send-size\) \/ 2 - 8px\);/,
    "the block is inset by PADDING, not margins (a margin on a whole-width basis crosses the card's right edge): 8px of air over the first line, the caret 13px off the edge, and the left inset stands the prompt's first character on the `+` glyph's edge — half the disc less 8px");
  // The inline style must not fight either shape: an inline `flex` beats the stylesheet, so a
  // `1 1 auto` basis kept the text on the controls' line and the card never stacked.
  const textareaStyle = /className="chat-input-textarea"[\s\S]*?overflow: "auto",/.exec(chatInput);
  assert.ok(textareaStyle, "the text area's box is one style object");
  assert.doesNotMatch(textareaStyle[0], /\bflex:/, "no inline flex: the stylesheet owns both shapes, and an inline `flex` beats them");
  assert.match(textareaStyle[0], /minHeight: compact \? 96 : 24,/, "the height the autosize grew, and the card's cap, stay inline");
  const editorCard = /className="chat-composer-editor"[\s\S]*?transition: "border-color/.exec(chatInput);
  assert.ok(editorCard, "the editor's box is one style object");
  assert.doesNotMatch(editorCard[0], /display:|flexDirection:|alignItems:/,
    "the row and its two shapes are not written in the JSX: a second copy of the layout in the component is what drifts");
  const column = cssRule(css, ".chat-composer-editor");
  assert.ok(column, "the editor's base shape is a rule");
  for (const declaration of ["display: flex;", "flex-direction: column;", "align-items: stretch;", "gap: 8px;"]) {
    assert.ok(column.includes(declaration), `the quote box's column keeps ${declaration}`);
  }
  // Send keeps the card's bottom-right arc in both shapes, so the card's radius arithmetic
  // (Send's centre at the arc's centre) survives the wrap.
  const send = cssRule(css, ".chat-composer-actions > .composer-send-button");
  assert.ok(send && send.includes("margin-left: auto"),
    "Send is pushed to the right end of the controls' row, in the card's bottom-right arc");
  // The shape change is a band of card appearing under the text, and the card's height is its
  // content's height: pinned and flushed, the same px -> px pair the text's own height
  // animates, is what keeps "one line to two lines" from reading as a jump (the ask: 生硬).
  const cardHeight = cssRule(css, "\.chat-composer");
  assert.match(cardHeight, /box-shadow var\(--dur-base\) var\(--ease-native\),(?:\s|\/\*[\s\S]*?\*\/)*height var\(--dur-fold\) var\(--ease-fold\),/,
    "the card animates its height on the fold's own duration and easing: a whole band of card appearing in --dur-base is what read as a jump (a comment between the two declarations is the stylesheet's, not a missing transition)");
  const cardObserver = /useEffect\(\(\) => \{\s*const card = composerRef\.current;[\s\S]*?new ResizeObserver\(\(\[entry\]\) => \{[\s\S]*?observer\.observe\(card, \{ box: "border-box" \}\);[\s\S]*?return \(\) => observer\.disconnect\(\);[\s\S]*?\}, \[\]\);/.exec(chatInput);
  assert.ok(cardObserver, "the card observer tracks the width needed for line-count invalidation");
  assert.ok(cardObserver[0].includes("entry.contentRect.width"), "the observer uses its delivered width instead of reading layout again");
  assert.ok(!cardObserver[0].includes("entry.borderBoxSize"), "height is not sampled asynchronously during the card's animation frames");
  assert.ok(cardObserver[0].includes("entry.contentRect.width"), "the observer only invalidates the line-count width");
  assert.ok(!/offsetHeight|offsetWidth/.test(cardObserver[0]), "height-only fold frames do not trigger redundant synchronous box reads");
  const shape = /useLayoutEffect\(\(\) => \{[\s\S]*?\}, \[stacked, expanded, finishSubmissionFold\]\);/.exec(chatInput);
  assert.ok(shape, "an effect keyed to the card's shape AND the corner's open: the tall editor is the same move, taken further");
  const shapeBody = shape[0];
  assert.ok(shapeBody.includes("const capturedStart = pendingShapeStartHeightRef.current;")
    && shapeBody.includes("const from = capturedStart ?? (cardHeightRef.current || card.getBoundingClientRect().height);"),
    "the fold consumes the exact card height captured before React changes its shape");
  assert.ok(shapeBody.includes("growComposerTextarea(ta, { animate: false });"),
    "the textarea is put at its final height before the card target is measured");
  assert.ok(shapeBody.includes('if (submissionFold) card.classList.add("is-measuring");')
    && shapeBody.indexOf('if (submissionFold) card.classList.add("is-measuring");') < shapeBody.indexOf("growComposerTextarea(ta, { animate: false })"),
    "submission disables child transitions before writing the final textarea height");
  assert.ok(shapeBody.includes('card.style.height = "auto";') && shapeBody.includes("const to = card.offsetHeight;"),
    "the card target is its natural content height, measured with its height released");
  assert.ok(shapeBody.includes('card.style.height = `${from}px`;') && shapeBody.includes("void card.offsetHeight;"),
    "the previous height is pinned and flushed before the target height is written");
  assert.ok(shapeBody.includes('if (!submissionFold) card.classList.add("is-measuring");'),
    "ordinary shape changes retain their existing measurement order");
  assert.ok(shapeBody.includes("const interruptedHeight = card.getBoundingClientRect().height;")
    && shapeBody.includes('card.style.height = `${interruptedHeight}px`;'),
    "an interrupted transition pins its current visual height for the next layout effect");
  assert.ok(shapeBody.includes('card.style.overflow = "hidden";') && shapeBody.includes('card.style.overflow = "";'),
    "the card clips during the fold and restores its normal overflow afterward");
  assert.ok(shapeBody.includes('card.dataset.folding = "true";') && shapeBody.includes("delete card.dataset.folding;"),
    "the bottom-alignment state lasts only for the card transition");
  assert.ok(shapeBody.includes("void animation.finished.then(() => settleFold(animation))")
    && shapeBody.includes("animation.cancel();"),
    "the card releases the fold when the keyframe animation finishes, is superseded, or its fallback timer fires");
  assert.ok(shapeBody.includes("settleSubmission")
    && shapeBody.includes("finishSubmissionFold();"),
    "the submission fold releases the fold waiter when its animation settles");
  const submitStart = chatInput.indexOf("const submitResolvedMessage = useCallback");
  const submitEnd = chatInput.indexOf(SUBMIT_DEPS, submitStart);
  const submitBody = chatInput.slice(submitStart, submitEnd);
  assert.ok(submitBody.indexOf("clearInput(true);") >= 0
    && submitBody.indexOf("clearInput(true);") < submitBody.indexOf("await waitForSubmissionFold();")
    && submitBody.indexOf("await waitForSubmissionFold();") < submitBody.indexOf("submissionResult = submit("),
    "the composer clears, the card folds on the cleared box, and the fold finishes before the send callback");
  assert.doesNotMatch(submitBody, /preparePromptEntrance|playPromptEntrance|startSubmissionEntrance/,
    "the composer carries no prompt-entrance phase of its own: the fold lands directly on the empty one-line card, and the prompt's entrance belongs to the conversation");
  const foldStart = chatInput.indexOf("if (submissionFold) {");
  const foldEnd = chatInput.indexOf("    const from = capturedStart", foldStart);
  const foldBody = chatInput.slice(foldStart, foldEnd);
  assert.ok(foldStart >= 0 && foldBody.includes("card.animate(")
    && foldBody.includes("animation.finished")
    && foldBody.includes("submissionStartHeightRef.current"),
    "the submission fold is one Web Animations height animation from the box captured at the click — not the CSS transition that started from the last settled height and painted the expanded card's jump (the send flash)");
  assert.ok(foldBody.indexOf('card.dataset.folding = "true"') < foldBody.indexOf("card.animate("),
    "the bottom-pinned folding state is installed before the fold animates, so the controls keep the card's inset at every frame");
  assert.ok(foldBody.includes("settleSubmission()") && foldBody.includes("finishSubmissionFold()"),
    "the fold's finish settles the card's style and releases the send that awaits the fold");
  assert.ok(chatInput.includes("const captureShapeStartHeight = useCallback(() => {")
    && chatInput.includes("if (next !== expanded) captureShapeStartHeight();")
    && chatInput.includes("if (nextStacked !== shape.stacked) captureShapeStartHeight();"),
    "both manual expansion and text-driven stacking capture the real start geometry before state changes");
  assert.ok(css.includes(".chat-composer.is-measuring,") && css.includes("transition: none !important;"),
    "the measuring class disables descendant transitions in the stylesheet");
  assert.ok(css.includes(".chat-composer[data-folding] {") && css.includes("justify-content: flex-end;"),
    "the content is pinned to the bottom edge while the card folds");
  assert.ok(css.includes(".chat-composer[data-folding] > .chat-composer-editor {") && css.includes("flex: 0 0 auto;"),
    "the editor keeps its natural height so the card clips rather than squashing it");
  assert.ok(promptEntrance.includes('fill: "backwards"') && promptEntrance.includes("translate("),
    "the prompt's entrance is one WAAPI transform of the real row — first frame painted before registration, moving from the composer's box to the row's resting place (lib/prompt-entrance.ts)");
  assert.doesNotMatch(css, /\.chat-prompt-entrance\b/,
    "the composer has no entrance fade of its own: the old empty-composer phase between the fold and the dispatch is what the reader called the extra step");
  assert.ok(css.includes(".chat-composer-editor[data-inline] > .chat-input-textarea {") && css.includes("height var(--dur-base) var(--ease-native)"),
    "the text keeps its existing height and corner-gutter transitions for non-submission changes");
  const tall = cssRule(css, ".chat-composer.is-expanded .chat-composer-editor > .chat-input-textarea");
  assert.ok(tall, "the editor's height is a rule, not the composer's inline box");
  assert.match(tall, /height: auto !important;/, "it out-inlines the box the composer grew to the text");
  assert.match(tall, /min-height: min\(42dvh, 300px\) !important;/, "the bounds are the card's, not the text's");
  assert.match(tall, /max-height: min\(58dvh, 520px\) !important;/, "so a longer prompt scrolls inside the editor instead of pushing the card past the screen");
  // A pointer's device: the opened editor is the height the reader chose, 60% of the window, so
  // the field is pinned (height = min = max) 60dvh less the card's own chrome — the card, the
  // box the reader sees, lands on 60dvh. The chrome is written from the card's numbers, so the
  // fold's measured target and the resting box are the same number and the animation stops on
  // 60% instead of jumping when the hand-written height is handed back.
  const desktop = cssRule(css, ".chat-composer.is-expanded .chat-composer-editor > .chat-input-textarea", 2);
  assert.ok(desktop, "the pointer's tier is the third rule for the tall editor (base, phone width, pointer)");
  const desktopAt = css.indexOf(desktop);
  const fineTierAt = css.lastIndexOf("@media (pointer: fine) {", desktopAt);
  assert.ok(fineTierAt > -1 && !css.slice(fineTierAt, desktopAt).includes("}"),
    "the tier is a pointer: fine device rule, not a window width: a narrow desktop window gets the same editor as a wide one");
  for (const property of ["height", "min-height", "max-height"]) {
    assert.match(desktop, new RegExp(`${property}:\\s*max\\(160px, calc\\(60dvh - var\\(--composer-expanded-chrome\\)\\)\\) !important;`),
      `${property} is pinned at 60dvh less the card's chrome, so typing does not move a box the reader picked`);
  }
  assert.match(desktop, /--composer-expanded-chrome: calc\(\s*var\(--composer-border-width\) \* 2 \+ var\(--composer-inset\) \* 2\s*\+ 6px \+ 8px \+ var\(--control-h-lg\)/,
    "the chrome is the card's own arithmetic (hairline, inset, the field's margin, the row gap, Send's disc), not a magic pixel total");
  const keyboard = cssRule(css, "html[data-keyboard-open] .chat-composer.is-expanded .chat-composer-editor > .chat-input-textarea");
  assert.match(keyboard, /min-height: clamp\(224px, calc\(var\(--app-viewport-height, 100dvh\) \* 0\.52\), calc\(var\(--app-viewport-height, 100dvh\) \* 0\.72\)\) !important;/,
    "with the keyboard up the editor is measured against the keyboard's own height, and floored above the collapsed box's 200px: the keyboard may not size the open editor back under the box it grew out of (the phone's report: it 'changes back' when the keyboard pops out)");
});

test("the corner's choice is remembered, because it is a way of writing", () => {
  const prefs = readFileSync(new URL("../lib/app-prefs.ts", import.meta.url), "utf8");
  assert.ok(/composerExpanded: "pi-composer-expanded"/.test(prefs), "the preference is a key of its own");
  assert.ok(/useState\(\(\) => getPrefBool\(APP_PREF_KEYS\.composerExpanded, false\)\)/.test(chatWindow),
    "the card opens as the device left it, collapsed by default");
  assert.ok(/setPrefBool\(APP_PREF_KEYS\.composerExpanded, next\)/.test(chatWindow), "and the corner writes it back");
});

test("the corner is not drawn where there is no room to grow", () => {
  assert.ok(/onExpandedChange\?: \(expanded: boolean\) => void;/.test(chatInput), "absent means no button, stated in the props");
  assert.ok(/onExpandedChange=\{panel \? undefined : handleComposerExpanded\}/.test(chatWindow),
    "a docked side chat has no corner: its column is a panel beside the chat");
  assert.ok(/initialExpanded=\{panel \? false : initialComposerExpanded\}/.test(chatWindow), "the side panel is initialized collapsed while the conversation restores its saved preference");
  assert.ok(/canExpand=\{!panel\}/.test(chatWindow), "and the side panel cannot open the tall editor later");
});

test("folding the card runs the composer's own autosize again", () => {
  const effect = /useEffect\(\(\) => \{\s*\/\/ Consume the one-shot even if the textarea was temporarily absent during a ref change\.[\s\S]*?\}, \[expanded\]\);/.exec(chatInput);
  assert.ok(effect, "an effect keyed to the corner's state");
  const body = effect[0];
  assert.ok(body.includes('ta.style.height = "auto"'), "expanded: the box is released to the stylesheet");
  // Reading `scrollHeight` inside the tall editor reports the editor's height, not the
  // text's; the fold releases the box first, pins the height the reader sees, flushes it,
  // and only then sets the height the collapsed card uses.
  assert.ok(body.includes('ta.style.height = "auto";') && /const target = Math\.min\(ta\.scrollHeight, 200\)/.test(body),
    "the collapsed height is measured with the box released");
  assert.ok(/const from = ta\.offsetHeight;/.test(body) && /void ta\.offsetHeight;/.test(body),
    "the pair the composer's height transition animates between is pinned and flushed");
});

test("Escape in the field folds the card, and a running agent keeps its abort", () => {
  const fold = /if \(e\.key === "Escape" && !isComposing && expanded && !isStreaming && canExpand\)/.exec(chatInput);
  assert.ok(fold, "the fold is asked for while nothing is streaming");
  const foldAt = fold.index;
  const abortAt = chatInput.indexOf('e.key === "Escape" && !isComposing && isStreaming && onAbort');
  assert.ok(abortAt > foldAt, "the abort branch stays below it, so a run is never left without its Stop");
});

test("the corner's mark is the same shape turned around", () => {
  assert.ok(/expanded \? \(/.test(icon), "one component, two states");
  for (const path of ['d="M14 4h6v6"', 'd="M10 20H4v-6"', 'd="M20 10h-6V4"', 'd="M4 14h6v6"']) {
    assert.ok(icon.includes(path), `the glyph carries ${path}`);
  }
  // The expand mark runs 左下斜向右上 (bottom-left to top-right): the mark lives in the card's
  // upper-RIGHT corner, and a corner glyph reads along the diagonal that starts at the corner
  // it sits in — the old top-left/bottom-right pair read against the card's own left edge. The
  // collapse mark is the same inward fold mirrored onto that diagonal, so the two states stay
  // one shape turning around its centre, and the old pair stays out of the file.
  for (const gone of ['d="M10 4H4v6"', 'd="M14 20h6v-6"', 'd="M4 10h6V4"', 'd="M20 14h-6v6"']) {
    assert.ok(!icon.includes(gone), `the top-left/bottom-right pair no longer ships: ${gone}`);
  }
  assert.ok(icon.includes('aria-hidden="true"'), "the button's label carries the meaning, not the drawing");
  for (const locale of ["en", "zh-CN", "zh-TW"]) {
    const messages = readFileSync(new URL(`../lib/i18n/messages/${locale}.ts`, import.meta.url), "utf8");
    for (const key of ['"chat.expandComposer"', '"chat.collapseComposer"']) {
      assert.ok(messages.includes(key), `${locale}: the corner's two states are named in ${locale}`);
    }
  }
});

test("the long prompt gets no second mark in the card's corner: the side chat stays a row of the `+` menu", () => {
  // The corner is one mark, the editor's. A running session's side chat used to wear the same
  // corner (the card's upper-right, on Send's line), and two marks on one line read as a
  // toolbar: the ask took it back. The action stays where the row's other controls live — a
  // row of the `+`'s menu — and the card keeps one corner glyph.
  assert.ok(!/chat-composer-side-chat-corner/.test(chatInput),
    "the card draws no side-chat corner");
  assert.ok(!/chat-composer-side-chat-corner/.test(css),
    "and no stylesheet carries it: a rule for a mark that is not drawn is how a merge brings it back");
  assert.match(chatInput, /sideChat=\{isStreaming && onSideChat \? \{/, "the side chat is the `+` menu's row while the run streams");
  const menu = readFileSync(new URL("./ComposerPlusMenu.tsx", import.meta.url), "utf8");
  assert.match(menu, /sideChat/, "and the hub renders that row");
});

test("the fold's height-only frames do not re-measure the line count (send-collapse jank)", () => {
  // Expanding the composer and sending animates three boxes at once: the field's height,
  // the card's 240ms fold, and the transcript spacer's damped curve. The textarea's
  // ResizeObserver used to answer EVERY frame of those folds — the box's height is what
  // animates — and each answer ran the line-count measurement: release the box's inline
  // bounds (eight `!important` writes), read scrollHeight and four computed styles, restore.
  // That is a forced synchronous layout of the composer and the transcript once per
  // animation frame, landing in the same window as the send's React commit — the collapse
  // a reader calls "very laggy". The count is a width phenomenon (it is taken at the
  // one-row width), so a height-only frame can change nothing and the observer reports
  // work only when the width moved: a window drag, an open panel, a tier change, a shape
  // switch all move the width and still re-wrap the count.
  const observer = /new ResizeObserver\(\(entries\) => \{[\s\S]*?\n    \}\);\n    observer\.observe\(ta\);/.exec(chatInput);
  assert.ok(observer, "the textarea's observer reads the entries it is given");
  const body = observer[0];
  assert.match(body, /contentRect/, "the width comes off the entry — the callback paints no box read of its own");
  assert.match(body, /if \(width === lastWidth\) return;/, "a height-only frame is dropped before any measurement");
  assert.match(body, /lastWidth = width;/, "the width is recorded when work is reported");
  assert.match(body, /measureTextLines\(\);/, "a width change still re-wraps the count");
  assert.ok(!/new ResizeObserver\(\(\) => measureTextLines\(\)\)/.test(chatInput),
    "no unconditional measure-per-box-change observer is left in the file");
});

test("a send from the tall editor folds it in the batch that clears the box (no expanded stall)", () => {
  // The reported shape: expand the composer, send — the card sat tall for about half a
  // second and then folded suddenly, which is what the reader calls a very laggy
  // collapse. The fold was gated behind the line-count chain: the empty prompt measured
  // in one commit, the count moved in the next, the corner rule asked the host in a
  // third, and in a conversation that has just rendered a large prompt every ChatWindow
  // commit costs hundreds of milliseconds. The fold is asked at the box-clearing moment
  // instead: `clearInput` is the one place every accepted send (direct, builtin, queue,
  // Send Later, side chat) empties the composer, a refused send never clears, and the
  // line count moves in the same batch so the card folds from the tall editor to the
  // one-row card in ONE animation instead of a fold into the stacked shape and a
  // second fold to the row.
  const clear = /const clearInput = useCallback\(\(preservePendingSubmission = false\) => \{[\s\S]*?\n  \}, \[[^\]]*\]\);/.exec(chatInput);
  assert.ok(clear, "the composer clears the accepted prompt in one callback");
  const body = clear[0];
  assert.match(body, /const currentShape = cardShapeRef\.current;[\s\S]*?if \(currentShape\.stacked\) \{[\s\S]*?submissionStartHeightRef\.current = composerRef\.current\?\.getBoundingClientRect\(\)\.height[^;]*;[\s\S]*?captureShapeStartHeight\(\);[\s\S]*?submissionFoldRef\.current = true;[\s\S]*?submissionFoldGenerationRef\.current \+= 1;[\s\S]*?\}/,
    "a stacked composer captures the live rendered box (not the last settled height) before claiming the coordinated submission fold — the fold starts from the box the reader is looking at, so the send never paints a jump");
  assert.match(body, /if \(currentShape\.expanded\) \{\s*skipNextExpandedTextareaEffectRef\.current = true;\s*changeExpanded\(false\);\s*\}/,
    "the expanded state folds locally and suppresses the competing textarea effect");
  assert.match(body, /setTextLines\(1\);/,
    "the line count moves in the same batch, so the card takes one fold, not two");
  const foldAt = body.indexOf("changeExpanded(false)");
  const wordsGoneAt = body.indexOf('setValue("")');
  assert.ok(foldAt >= 0 && wordsGoneAt >= 0 && foldAt < wordsGoneAt,
    "the fold is asked before the words go — one batch, one commit, the animation starts with the send");
  assert.match(body, /draftKey, changeExpanded, setHashQuery/, "the callback reads the latest shape from its ref instead of capturing render state");
});

test("a prompt is synchronously persisted before the composer fold can be interrupted by reload", () => {
  assert.match(chatInput, /flushDraftImmediately,/,
    "the composer can force the durable draft store to disk");
  const submitStart = chatInput.indexOf("const submitResolvedMessage = useCallback");
  const submitEnd = chatInput.indexOf(SUBMIT_DEPS, submitStart);
  const submit = chatInput.slice(submitStart, submitEnd);
  const snapshot = submit.indexOf("pendingSubmissionDraftRef.current = {");
  const persist = submit.indexOf("setDraft(draftKey, pendingSubmissionDraftRef.current);", snapshot);
  const flush = submit.indexOf("flushDraftImmediately(draftKey);", persist);
  const clear = submit.indexOf("clearInput(true);", flush);
  const fold = submit.indexOf("await waitForSubmissionFold();", clear);
  assert.ok(snapshot >= 0 && persist > snapshot && flush > persist && clear > flush && fold > clear,
    "the exact submitted draft is synchronously written before the visible composer clears and starts folding");
  const store = readFileSync(new URL("../lib/draft-store.ts", import.meta.url), "utf8");
  assert.match(store, /export function flushDraftImmediately\(key: string\): void/,
    "the flush is an explicit synchronous operation, not the debounced timer");
  assert.match(store, /new Set\(\[key, mirrorKeyFor\(key\), parkedKeyForFreshComposerKey\(key\)\]\)/,
    "both the composer key and any parked New Session draft are flushed");
});

test("a submission remains durable through both animations and the send acknowledgement", () => {
  const clearStart = chatInput.indexOf("const clearInput = useCallback((preservePendingSubmission = false)");
  const clearEnd = chatInput.indexOf("  }, [clearAttachedFiles", clearStart);
  assert.ok(clearStart >= 0 && clearEnd > clearStart, "clearInput supports a pending-send preservation mode");
  const clear = chatInput.slice(clearStart, clearEnd);
  assert.match(clear, /if \(!preservePendingSubmission && draftKey\) clearSentDraft\(draftKey\);/,
    "the visual clear does not retire the durable draft during either animation");
  assert.match(clear, /if \(!preservePendingSubmission && draftKey\) clearDeviceCopy\(draftKey\);/,
    "the device copy also remains recoverable until the server acknowledges the send");

  const submitStart = chatInput.indexOf("const submitResolvedMessage = useCallback");
  const submitEnd = chatInput.indexOf(SUBMIT_DEPS, submitStart);
  const submit = chatInput.slice(submitStart, submitEnd);
  const snapshot = submit.indexOf("pendingSubmissionDraftRef.current = {");
  const foldAndEntrance = submit.indexOf("await waitForSubmissionFold();", snapshot);
  const callback = submit.indexOf("submissionResult = submit(", foldAndEntrance);
  const acknowledgement = submit.indexOf("const accepted = await (submissionResult", callback);
  const acceptedBranch = submit.indexOf("if (clearBeforeSubmit && pendingSubmissionDraftRef.current)", acknowledgement);
  const retire = submit.indexOf("pendingSubmissionDraftRef.current = null;", acceptedBranch);
  const ackKeyLine = submit.indexOf("const ackKey = draftKeyRef.current ?? draftKey;", retire);
  const clearSent = submit.indexOf("clearSentDraft(ackKey);", ackKeyLine);
  assert.ok(snapshot >= 0 && foldAndEntrance > snapshot && callback > foldAndEntrance
    && acknowledgement > callback && acceptedBranch > acknowledgement && retire > acceptedBranch && clearSent > retire,
    "the draft remains durable until the fold and the successful send acknowledgement have both completed, and it is retired under the key it lives under NOW — a new-session promotion rekeys the snapshot mid-send, and clearing the click-time key would leave the sent attachments restorable on the new conversation");
  assert.match(chatInput, /const activePendingDraft = pendingSubmissionDraftRef\.current;[\s\S]*?const draft = activePendingDraft && \(pendingSubmissionInFlightRef\.current \|\| value === activePendingDraft\.value\)\s*\? activePendingDraft\s*:\s*\{/,
    "the normal draft persistence effect keeps the in-flight snapshot while the visible composer is empty, then falls back to the editable draft");
  const refusalStart = submit.indexOf("if (accepted === false) {");
  const refusalEnd = submit.indexOf("\n      }", refusalStart);
  const refusal = submit.slice(refusalStart, refusalEnd);
  assert.ok(refusal.includes("const refusedDraft = pendingSubmissionDraftRef.current;")
    && refusal.includes("pendingSubmissionDraftRef.current = null;")
    && refusal.includes("pendingSubmissionInFlightRef.current = false;")
    && refusal.includes("valueRef.current = retryDraft.value;")
    && refusal.includes("setValue(retryDraft.value);")
    && refusal.includes("setAttachedImages(retryImages);")
    && refusal.includes("setAttachedFiles(attachedFilesRef.current);")
    && refusal.includes("setDraft(retryDraftKey, retryDraft);") && refusal.includes("const retryDraftKey = draftKeyRef.current;")
    && refusal.includes("flushDraftImmediately(retryDraftKey);"),
    "a refused send restores the exact text and attachments to the composer and synchronously persists an ordinary retryable draft");
  assert.doesNotMatch(refusal, /clearSentDraft\((draftKey|ackKey)\)|clearDeviceCopy\((draftKey|ackKey)\)/,
    "a refused send never retires the retryable draft or its device copy");
});

test("an expanded send transitions directly to the empty one-line composer", () => {
  const clear = /const clearInput = useCallback\(\(preservePendingSubmission = false\) => \{([\s\S]*?)\n  \}, \[/.exec(chatInput);
  assert.ok(clear, "the composer owns one atomic clear operation");
  const clearBody = clear[1];
  const collapse = clearBody.indexOf("changeExpanded(false);");
  const lineReset = clearBody.indexOf("setTextLines(1);");
  const emptyDraft = clearBody.indexOf('setValue("");');
  assert.ok(collapse >= 0 && lineReset > collapse && emptyDraft > lineReset,
    "expanded state, line count, and empty text are reset together in clearInput");

  const submit = /const submitResolvedMessage = useCallback\(async \(([\s\S]*?)\n  \}, \[draftKey, clearInput, sessionMentionTargetsRef, waitForSubmissionFold, onSubmissionPendingChange\]\);/.exec(chatInput);
  assert.ok(submit, "the shared submission path is present");
  const body = submit[1];
  const resolve = body.indexOf("await resolveSessionReferences(msg, targets)");
  const clearBeforeSubmit = body.indexOf("if (clearBeforeSubmit && unchanged()) {");
  const clearAt = body.indexOf("clearInput(true);", clearBeforeSubmit);
  const waitForFold = body.indexOf("await waitForSubmissionFold();", clearAt);
  const send = body.indexOf("startTransition(() =>", waitForFold);
  assert.ok(resolve >= 0 && clearBeforeSubmit > resolve,
    "the original draft remains intact until reference resolution succeeds");
  assert.ok(clearAt > clearBeforeSubmit && waitForFold > clearAt && send > waitForFold,
    "the composer folds directly from the cleared card into its empty one-line state, and the fold finishes before submission starts");
  assert.ok(body.includes("waitForSubmissionFold"), "submission coordinates with the real card transition rather than a guessed delay");
  assert.doesNotMatch(body.slice(0, resolve), /changeExpanded\(false\)|setTextLines\(1\)/,
    "submission must not fold the still-populated draft in a separate visual step");
});


test("the fold lands the card empty, and the send callback starts only when the fold finishes", () => {
  assert.doesNotMatch(chatInput, /preparePromptEntrance|startSubmissionEntrance/,
    "the composer has no entrance machinery of its own");
  const foldStart = chatInput.indexOf("if (submissionFold) {");
  const foldEnd = chatInput.indexOf("    const from = capturedStart", foldStart);
  const foldBody = chatInput.slice(foldStart, foldEnd);
  assert.ok(foldStart >= 0 && foldBody.includes("animation.finished") && foldBody.includes("settleSubmission()"),
    "the fold is a real animation whose completion is observed through animation.finished, not a guessed delay");
  assert.ok(foldBody.includes("return () =>") && foldBody.includes("animation.cancel()"),
    "a dep change mid-fold settles the card on the frame it stands on and releases the dispatch — the send is never stranded between fold and entrance");
  const start = chatInput.indexOf("const submitResolvedMessage = useCallback");
  const end = chatInput.indexOf(SUBMIT_DEPS, start);
  const body = chatInput.slice(start, end);
  const clear = body.indexOf("clearInput(true);");
  const fold = body.indexOf("await waitForSubmissionFold();", clear);
  const dispatch = body.indexOf("submissionResult = submit(", fold);
  assert.ok(clear >= 0 && fold > clear && dispatch > fold,
    "the composer clears, the fold animates, and dispatch begins only after the fold resolves");
  assert.doesNotMatch(body, /await playPromptEntrance\(\)/,
    "submission does not schedule a second entrance phase after the fold promise resolves");
  assert.match(chatInput, /onSend: \(\s*\n\s*message: string,\s*\n\s*images\?: AttachedImage\[\],\s*\n\s*source\?: "dock" \| "edit",\s*\n\s*submissionId\?: string,\s*\n\s*\) => void \| boolean \| Promise<void \| boolean>/,
    "the composer awaits the send handler's acceptance result, and hands it the stable submission id");
  assert.match(sessionHook, /await sendAgentCommand\(session\.id, \{[\s\S]*?type: "prompt"/,
    "the send handler awaits the server's prompt command acknowledgement");
  assert.match(sessionHook, /if \(acceptedByServer\) \{[\s\S]*?return true;/,
    "an ambiguous transport response is accepted only after runtime state/history confirms it");
  assert.match(sessionHook, /restoreSubmission\(message, images, composerDraftKey\);[\s\S]*?return false;/,
    "a prompt not confirmed by the server is restored for retry");
});

test("a reload reconciles an already-accepted prompt instead of restoring it as a draft", () => {
  assert.match(chatInput, /pendingSubmissionFingerprint: userMessageFingerprint\(/,
    "the pending draft carries a stable identity for the exact resolved payload");
  assert.match(chatInput, /initialPendingDraft\?\.pendingSubmissionFingerprint/,
    "a reload restores the pending-send marker before the normal draft persistence effect runs");
  assert.match(chatInput, /clearPendingSubmission\(expectedValue, targetDraftKey\)/,
    "the composer can retire only the matching restored pending submission");
  assert.match(draftStore, /pendingSubmissionFingerprint\?: string;/,
    "the pending identity is part of the durable draft shape");
  assert.match(draftStore, /pendingSubmissionHasAttachments\?: boolean;/,
    "attachment-bearing pending sends wait for their IndexedDB bytes to be restored before rewriting the draft");
  assert.match(chatInput, /const draftAttachmentRestoreGenerationRef = useRef\(0\);/,
    "the IndexedDB restore generation guard is declared before effects and callbacks use it");
  assert.match(chatInput, /pendingSubmissionAttachmentsReadyRef\.current = ![^;]*pendingSubmissionHasAttachments/,
    "the composer initializes attachment readiness from the persisted pending-send record before the normal draft effect runs");
  assert.match(chatInput, /if \(pendingDraft\?\.pendingSubmissionHasAttachments && !pendingSubmissionAttachmentsReadyRef\.current\) return;/,
    "draft persistence waits until the original attachment set has been rehydrated");
  assert.match(chatInput, /attachmentsTouchedRef\.current\.has\(targetDraftKey\)/,
    "reconciliation never clears a prompt after the user has changed its attachments");
  assert.match(draftStore, /pendingSubmissionFingerprint \? \{ pendingSubmissionFingerprint \}/,
    "the identity survives localStorage serialization and reload");
  assert.match(promptRecovery, /export function userMessageFingerprint\(/,
    "the same stable fingerprint is available for transcript reconciliation");
  assert.match(sessionHook, /userMessageFingerprint\(message\) === fingerprint/,
    "session history is checked for the exact submitted user message");
  assert.match(sessionHook, /input\.clearPendingSubmission\(pendingDraft\.value, composerDraftKey\)/,
    "a matching server message clears the stale prompt from the mounted composer");
});


test("session promotion rekeys the pending outbox snapshot without repopulating the cleared composer", () => {
  const rekeyStart = chatInput.indexOf("rekeyDraft(previousKey: string, nextKey: string)");
  const rekeyEnd = chatInput.indexOf("clearPendingSubmission(expectedValue, targetDraftKey)", rekeyStart);
  const rekey = chatInput.slice(rekeyStart, rekeyEnd);
  assert.match(rekey, /pendingSubmissionInFlightRef\.current && pendingDraft\?\.pendingSubmissionFingerprint/,
    "promotion detects the unresolved submission");
  assert.match(rekey, /pendingInFlight && pendingDraft\s*\?\s*pendingDraft/,
    "the exact submitted snapshot, not the empty visible editor, is passed to draft rekeying");
  assert.match(rekey, /if \(pendingInFlight \|\| unchanged\) return;/,
    "the in-flight prompt is not repainted into the composer during promotion");

  const transitionStart = chatInput.indexOf("const previousDraftKey = draftKeyRef.current;");
  const transitionEnd = chatInput.indexOf("  }, [draftKey, setHashQuery]);", transitionStart);
  const transition = chatInput.slice(transitionStart, transitionEnd);
  assert.match(transition, /if \(pendingInFlight && draftKey && promotesOwnPage\) rekeyStoredDraft\(previousDraftKey, draftKey, previousDraft\)/,
    "the fallback key transition moves the pending snapshot intact ONLY on the page's own promotion - a conversation switch writes it back under its own key (ChatInput.session-switch-draft.test.mjs)");
  assert.match(transition, /if \(pendingSubmissionInFlightRef.current && pendingSubmissionDraftRef.current\?\.pendingSubmissionFingerprint\) \{\s*if \(\/\^new:\/\.test\(previousDraftKey \|\| ""\)\) \{\s*draftKeyRef.current = draftKey;\s*return;/,
    "a fallback promotion keeps the visible composer empty; a switch falls through to the repaint");
});

test("the row lands at the fold's end, the prompt dispatch waits for the entrance, and waiting-for-model begins at dispatch", () => {
  const start = sessionHook.indexOf("const handleSend = useCallback(async (");
  const end = sessionHook.indexOf("const handleSendLater = useCallback", start);
  const body = sessionHook.slice(start, end);
  const insert = body.indexOf("const insertOptimisticPromptRow = () => {");
  const beginRun = body.indexOf("const beginDispatchRun = () => {");
  const insertRow = body.indexOf("setMessages((prev) => [...prev, userMsg]);", insert);
  const waitPhase = body.indexOf('setAgentPhase(isSlashCommandPrompt ? { kind: "running_command" } : { kind: "waiting_model" });', beginRun);
  assert.ok(insert >= 0 && insertRow > insert && beginRun > insert,
    "the prompt row is inserted on its own — the row is what leaves the welcome page, before the session is created");
  const sending = body.indexOf('{ kind: "sending_prompt" }', insert);
  assert.ok(sending > insert && sending < beginRun,
    "the row's own notice is 'Sending prompt...' — the reader is never left on a silent transcript while the session is reserved");
  assert.ok(body.slice(insert, beginRun).indexOf("beginRunTiming") < 0 && body.slice(insert, beginRun).indexOf("waiting_model") < 0,
    "run timing and 'Waiting for model' belong to the dispatch, not to the row");
  assert.match(body.slice(beginRun, beginRun + 900), /setAgentPhase\(isSlashCommandPrompt \? \{ kind: "running_command" \} : \{ kind: "waiting_model" \}\);/,
    "beginDispatchRun replaces the sending notice with the run phase at the RPC boundary");
  const arm = body.indexOf("armPromptEntrance(submissionId)", insert);
  const newInsert = body.indexOf("insertOptimisticPromptRow();");
  const newRequest = body.indexOf('await sendAgentCommand(sid, {\n          type: "prompt"');
  const newDispatch = body.indexOf("beginDispatchRun();", newInsert);
  assert.ok(newInsert >= 0 && arm > newInsert && newDispatch > arm && newRequest > newDispatch,
    "the new-session row lands first, its entrance is armed, the run starts, and only then is the prompt RPC dispatched");
  const parallel = body.indexOf("await Promise.all([");
  const gateWait = body.indexOf("awaitPromptPreparation(entranceDone)", parallel);
  const sessionWait = body.indexOf("awaitPromptPreparation(existingSid ? Promise.resolve(existingSid) : ensureNewSession())", parallel);
  assert.ok(parallel >= 0 && gateWait > parallel && sessionWait > parallel && sessionWait < newRequest,
    "the session is reserved in parallel with the entrance animation — the visible transition never waits on the runtime's session birth");
  const existingInsert = body.indexOf("insertOptimisticPromptRow();", body.indexOf("} else if (session) {"));
  const existingArm = body.indexOf("armPromptEntrance(submissionId)", existingInsert);
  const existingDispatch = body.indexOf("beginDispatchRun();", existingArm);
  const existingRequest = body.indexOf('await sendAgentCommand(session.id, {\n          type: "prompt"', existingDispatch);
  assert.ok(existingInsert > 0 && existingArm > existingInsert && existingDispatch > existingArm && existingRequest > existingDispatch,
    "existing sessions use the same boundary: row, entrance gate, then dispatch");
  assert.ok(body.indexOf("armPromptEntrance").toString().length > 0 && body.includes("source === \"edit\" ? Promise.resolve()"),
    "the edit-from-here send has no entrance to wait for and is never gated");
  assert.match(body, /let optimisticStarted = false;/,
    "a preparation failure does not try to remove an optimistic row that was never shown");
  assert.match(body, /if \(optimisticStarted\) \{\s*rpcPromptPendingRef\.current = false;/,
    "only a dispatched prompt owns optimistic cleanup");
});

test("submission uses one outer-card fold without a competing textarea resize", () => {
  const start = chatInput.indexOf("const clearInput = useCallback");
  const end = chatInput.indexOf("  }, [clearAttachedFiles, clearImages, draftKey, changeExpanded", start);
  assert.ok(start >= 0 && end > start, "the shared clear operation is present");
  const clear = chatInput.slice(start, end);
  assert.ok(clear.includes("submissionFoldRef.current = true;"), "a tall or stacked submission marks one coordinated fold");
  assert.ok(!clear.includes("growComposerTextarea(textareaRef.current)"), "clearInput does not measure the old textarea contents before the empty value commits");
  assert.ok(chatInput.includes("if (skipNextExpandedTextareaEffectRef.current)"), "the passive expanded-state resize is skipped for submission");
  assert.ok(chatInput.includes("await waitForSubmissionFold();"), "submission waits for the actual collapse transition, not a fixed timer or animation-frame guess");

  const layoutStart = chatInput.indexOf("const submissionFold = submissionFoldRef.current;");
  const layoutEnd = chatInput.indexOf("  }, [stacked, expanded, finishSubmissionFold]);", layoutStart);
  assert.ok(layoutStart >= 0 && layoutEnd > layoutStart, "the card layout effect coordinates the submission fold");
  const layout = chatInput.slice(layoutStart, layoutEnd);
  assert.ok(layout.indexOf('card.classList.add("is-measuring")') < layout.indexOf("growComposerTextarea(ta, { animate: false })"), "the textarea is set to its final height with child transitions disabled");
  assert.ok(layout.includes("void animation.finished.then(() => settleFold(animation))"), "an interrupted fold also releases its transaction state");
});


test("composer folds do not run a second damped spacer animation", () => {
  const direct = chatWindow.indexOf('composer.querySelector(".chat-composer[data-folding]")');
  const adopt = chatWindow.indexOf("follow.adopt(plan.target);", direct);
  const paintSpacer = chatWindow.indexOf("spacer.style.height = `${plan.target}px`;", direct);
  const damped = chatWindow.indexOf("if (follow.measure(plan.target)) paint();", direct);
  assert.ok(direct >= 0 && adopt > direct && paintSpacer > adopt && damped > paintSpacer,
    "while the card owns a height transition, the transcript spacer mirrors that measured height instead of starting a second damped animation");
});


test("the new-session welcome layout holds through the fold and leaves when the optimistic prompt row lands", () => {
  assert.match(chatWindow, /const \[newSessionSubmissionPending, setNewSessionSubmissionPending\] = useState\(false\);/);
  assert.match(chatWindow, /const isEmptyNew = \(newSessionSubmissionPending \|\| promptEntranceTarget !== null\s*\|\| \(isNew && !sessionBusy && !loading && !error\)\)\s*&& messages\.length === 0 && !isStreaming\s*&& sendLaterOptimistic === null && pendingSendLater\.length === 0/,
    "the pending-submission and armed-entrance latches override runtime busy/loading gates; the optimistic row (messages.length) is what ends the welcome");
  assert.match(chatWindow, /onSubmissionPendingChange=\{handleSubmissionPendingChange\}/,
    "the dock composer owns the pending visual transaction");
  assert.match(chatInput, /onSubmissionPendingChange\?\.\(true\);[\s\S]*?clearInput\(true\);/,
    "the pending layout is armed after durable persistence and before the composer clears");
  assert.match(chatInput, /if \(clearBeforeSubmit\) onSubmissionPendingChange\?\.\(false\);/,
    "the latch is released after dispatch acknowledgement or refusal");
});

test("the prompt entrance moves the real row, never exposes the base style, and answers the dispatch gate once", () => {
  assert.match(promptEntrance, /element\.style\.opacity = "0";\s*element\.style\.transform = keyframes\[0\]\.transform;/,
    "the invisible first frame is installed in the same JS task, before the animation is registered — no base-style paint");
  assert.match(promptEntrance, /element\.animate\(keyframes,[\s\S]*?fill: "backwards"/,
    "fill: backwards keeps the from-frame painted until the animation is running, and nothing outlives it");
  assert.match(promptEntrance, /animation\.finished\s*\.then\(\(\) => answer\("completed"\)\)/,
    "the movement ends on the browser's own animation completion — the only WAAPI answer that opens the gate");
  assert.match(promptEntrance, /\.catch\(\(\) => answer\("cancelled"\)\)/,
    "a cancelled movement answers cancelled: an interruption is never a completion, the gate stays shut");
  assert.match(promptEntrance, /if \(reduced\(\)/,
    "the entrance respects the user's reduced-motion setting — and answers the gate immediately");
  assert.match(promptEntrance, /const answer = \(value: PromptEntranceOutcome\) => \{\s*if \(outcome !== null\) return;/,
    "one answer per movement, shared by finish, external cancel and cancel() — the gate answers exactly once");
  assert.match(promptEntrance, /cancel: \(\) => answer\("cancelled"\)/,
    "cancel ends the movement and answers cancelled — the caller's stop/replay decides the send, the animation never strandss it and never completes it");
  // The row is the moving element, and the gate opens when the movement finishes.
  assert.match(chatWindow, /playPromptEntrance\(row, rect\(rowRect\), rect\(composerRect\)\);/,
    "the element that animates is the real transcript row, measured from the composer's own prompt box");
  assert.match(chatWindow, /if \(outcome === "completed" \|\| outcome === "skipped"\) \{\s*completePromptEntrance\(target\.generation\);/,
    "the prompt RPC is gated on the animation genuinely ending (finished, or the explicit reduced-motion completion), answered once per generation");
  assert.match(chatWindow, /failPromptEntrance\(target\.generation, new Error\("The prompt entrance was interrupted"\)\);/,
    "a cancelled movement that cannot be replayed fails the gate — the send's catch takes the prompt back, and a cancellation never dispatches");
  assert.match(chatWindow, /const row = measure\(\);\s*if \(row\) play\(row\);/, 
    "the entrance plays on the row the registry holds — the COMMITTED DOM row, not a row that state only named");
  assert.match(chatWindow, /subscribePromptEntranceRow/,
    "a row that commits after this effect ran is met by its registration: a delayed transition commit cannot bypass the animation");
  assert.match(chatWindow, /return \(\) => \{\s*cancelled = true;\s*offRow\(\);\s*if \(raf\) cancelAnimationFrame\(raf\);\s*handle\?\.cancel\(\);/,
    "an unmount, a session switch, or a cancelled submission ends the movement and the dock row's bounded size-wait and answers the gate — the send is never stranded");
  assert.match(chatWindow, /failPromptEntrance\(target\.generation, new Error\("The prompt entrance ended with its conversation"\)\);/,
    "a target torn down with the page fails the gate into the send's catch — the durable pending record stays for reload reconciliation");
  assert.match(sessionHook, /const \[promptEntranceTarget, setPromptEntranceTarget\] = useState</,
    "the armed entrance is state, so the transcript can paint it and answer it exactly once");
  assert.match(sessionHook, /clearPromptEntrance\(\);\n      \/\/ The event connection is shared/,
    "a refused or stopped preparation clears the entrance with the prompt's return");
});


test("a missed animation event cannot strand prompt submission", () => {
  const start = chatInput.indexOf("if (submissionFold) {");
  const end = chatInput.indexOf("    const from = capturedStart", start);
  const fold = chatInput.slice(start, end);
  assert.match(fold, /animation\.finished\.then\(\(\) => finished\(animation\)\)\.catch\(\(\) => finished\(animation\)\)/,
    "the fold resolves on the animation's own finish, and a cancelled animation resolves the same way — no event is trusted alone");
  assert.match(fold, /return \(\) => \{[\s\S]*?animation\.cancel\(\);[\s\S]*?settleSubmission\(\);/,
    "a dep change mid-fold settles the card on the frame it stands on and releases the dispatch — a missed event strands nothing");
});

test("an armed Send Later press clears the box and folds the card, like a normal send", () => {
  const branch = chatInput.slice(
    chatInput.indexOf('if (sendLaterArmed && sendLaterAt !== null'),
    chatInput.indexOf("const builtinAllowed"),
  );
  assert.match(
    branch,
    /const accepted = await submitResolvedMessage\(prompt, attachedImages, async \(text, images\) => \{[\s\S]*?setSendLaterAt\(null\);[\s\S]*?\}, true\);/,
    "the accepted press hands the draft to the submission handler: clear and fold at once, words never frozen in the box during the schedule",
  );
  assert.match(branch, /setSendLaterAt\(null\);[\s\S]*?setTimeout\(resolve, PREPARE_ROW_ANIM_MS\)[\s\S]*?onSendLater\?\.\(text, images, at\)/,
    "the pill folds right behind the composer, and the schedule is asked only after that fold: card folds, pill folds, prompt flies");
  assert.match(branch, /if \(accepted\) \{[\s\S]*?clearSentDraft\(submittedDraftKey\);[\s\S]*?clearDeviceCopy\(submittedDraftKey\);/,
    "the promoted session key and the parked new-session key are both retired on acceptance");
});
