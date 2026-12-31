import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium, webkit } from "playwright";

/**
 * The composer's corner, measured.
 *
 * The ask: the corner is not part of the resting card. A one-line prompt is a one-row card;
 * past the device's threshold — the line past one for a pointer, the line past two on a mobile
 * device, where a sentence wraps in a third of the width — the corner rises in the card's
 * UPPER-RIGHT, the text
 * keeps a gutter for it, and the same mark turned around is the way back. What the
 * screenshots cannot say, and this measures:
 *
 *  - a resting card (empty, and one line of text) has no corner at all;
 *  - the corner is a real target (36px for a finger, 26px for a pointer), in the card's own
 *    upper-RIGHT corner, and the text stops short of it — the first line is never typed
 *    under it;
 *  - expanding takes the height the collapsed card caps at 200px, the card stays inside the
 *    shell, the row stays a row, and Send keeps the card's bottom-right arc;
 *  - with the phone's keyboard up, the editor is sized by the room above the keyboard AND
 *    never falls back under the collapsed box it grew out of (the phone's report: the card
 *    "changes back" when the keyboard pops out);
 *  - collapsing gives the collapsed box back. The composer sizes its textarea inline, and
 *    the fold has to out-inline it — the regression this pins is a collapsed card that kept
 *    the 340px editor it had grown.
 *
 * The fixture mirrors the composer and the overlay it floats in (including the line
 * measurement that gates the corner); both mirrors are asserted against the sources, so a
 * fixture that drifts measures nothing.
 */
const out = "test-results/composer-expand";
await mkdir(out, { recursive: true });
await build({
  entryPoints: ["e2e/composer-expand.fixture.jsx"],
  bundle: true,
  platform: "browser",
  outfile: `${out}/fixture.js`,
  jsx: "automatic",
  alias: { "@": process.cwd() },
  define: { "process.env.NODE_ENV": '"production"' },
  logLevel: "warning",
});
const js = await readFile(`${out}/fixture.js`);
const css = (await Promise.all(["app/globals.css", "app/settings.css", "app/native-theme.css"]
  .map((path) => readFile(path, "utf8")))).map((text) => text.replace(/^@import[^;]*;/gm, "")).join("\n");

const server = createServer((req, res) => {
  if (req.url.startsWith("/fixture.js")) {
    res.setHeader("Content-Type", "text/javascript");
    res.end(js);
    return;
  }
  if (req.url === "/styles.css") {
    res.setHeader("Content-Type", "text/css");
    res.end(css);
    return;
  }
  res.setHeader("Content-Type", "text/html");
  res.end(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/styles.css"></head>
<body style="margin:0;background:var(--bg)"><div id="root"></div><script src="/fixture.js"></script></body></html>`);
});
const port = await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

// The mirror, against the sources it models.
const chatInput = await readFile("components/ChatInput.tsx", "utf8");
const chatWindow = await readFile("components/ChatWindow.tsx", "utf8");
const themeCss = await readFile("app/native-theme.css", "utf8");

// Submission resolves references first, then clears the draft as one coordinated visual transaction.
// Keep animation ownership and cancellation cleanup pinned against the production component.
const clearStart = chatInput.indexOf("const clearInput = useCallback");
const clearEnd = chatInput.indexOf("  }, [clearAttachedFiles, clearImages, draftKey, changeExpanded", clearStart);
assert.ok(clearStart >= 0 && clearEnd > clearStart, "ChatInput owns the shared clear operation");
const clearFlow = chatInput.slice(clearStart, clearEnd);
assert.ok(clearFlow.includes("submissionFoldRef.current = true;"), "clearing a tall or stacked composer marks one submission fold");
assert.ok(clearFlow.includes("const currentShape = cardShapeRef.current;") && clearFlow.includes("if (currentShape.stacked)") && clearFlow.includes("if (currentShape.expanded)"), "an async submission uses the latest committed composer shape, even if the reader changed it while references resolved");
assert.ok(!clearFlow.includes("growComposerTextarea(textareaRef.current)"), "clearInput never measures the old textarea contents before React commits the empty value");
const layoutStart = chatInput.indexOf("const submissionFold = submissionFoldRef.current;");
// The merged layout effect gained a dependency: the submission fold is a generation the layout
// effect coordinates, so its closing line names finishSubmissionFold. The anchor is the effect's
// current shape, not a new expectation.
const layoutEnd = chatInput.indexOf("  }, [stacked, expanded, finishSubmissionFold]);", layoutStart);
assert.ok(layoutStart >= 0 && layoutEnd > layoutStart, "the card layout effect coordinates the fold");
const layoutFlow = chatInput.slice(layoutStart, layoutEnd);
assert.ok(layoutFlow.indexOf('card.classList.add("is-measuring")') < layoutFlow.indexOf("growComposerTextarea(ta, { animate: false })"), "the textarea reaches its final geometry without starting its own transition");
assert.ok(layoutFlow.includes("void animation.finished.then(() => settleFold(animation))") && layoutFlow.includes("animation.cancel();"), "the card releases the fold when the keyframe animation finishes, is superseded, or its fallback timer fires");
assert.ok(chatInput.includes("if (skipNextExpandedTextareaEffectRef.current)"), "the passive textarea effect cannot start a second submission animation");
// The merge put the geometry captured at the click in front of the rendered height: a new shape
// starts at the box the press was made on, falling back to the height the card stands on.
assert.ok(layoutFlow.includes("const from = capturedStart ?? (cardHeightRef.current || card.getBoundingClientRect().height);"), "a new shape starts at the captured box, then the current rendered height, never at the previous target");
assert.ok(layoutFlow.includes("const interruptedHeight = card.getBoundingClientRect().height;") && layoutFlow.includes("card.style.height = `${interruptedHeight}px`;"), "an interrupted fold preserves its visual height for the next layout effect");
// The submission paint lost its shape gate (cardShapeRef.current.stacked): the merge folds a
// cleared composer from a painted frame in BOTH shapes, so the current contract is the
// unconditional clear-when-unchanged branch.
assert.ok(chatInput.includes("if (clearBeforeSubmit && unchanged()) {"), "a cleared submission gets a paint before transcript work, in either shape (the stacked-only gate is gone)");
// The card observer now observes with a box option ({ box: "border-box" }), so the anchor
// matches the call it ships with; the effect it selects is the card's own, deps and all.
// Anchored to the card's own effect (it opens with the card ref, the merge added a textarea
// height effect in front of it that reads offsetHeight): the block selected is the observer,
// not everything between the file's first effect and it.
const cardObserver = /useEffect\(\(\) => \{\s*const card = composerRef\.current;[\s\S]*?new ResizeObserver\(\(\[entry\]\) => \{[\s\S]*?observer\.observe\(card,[\s\S]*?\}, \[\]\);/.exec(chatInput);
assert.ok(cardObserver && cardObserver[0].includes("entry.contentRect.width"), "the card observer uses its delivered content-box width");
assert.ok(cardObserver && !/offsetHeight|offsetWidth/.test(cardObserver[0]), "the card observer performs no per-frame height or width reads");

for (const needle of [
  'className={`chat-composer',
  'className="chat-composer-editor"',
  'className="chat-input-textarea"',
  'className="chat-composer-actions"',
  "data-inline={compact ? undefined : \"true\"}",
  "data-stacked={stacked ? \"true\" : undefined}",
  "minHeight: compact ? 96 : 24,",
  "maxHeight: 200,",
  'className="chat-composer-expand"',
  "const cornerVisible = !compact && canExpand",
  "const cornerMinLines = composerCornerMinLines(isMobile || coarsePointer)",
  "(expanded || textLines > cornerMinLines)",
  "{cornerVisible && (",
  "measureComposerTextLines(ta)",
  'data-expanded={expanded ? "true" : "false"}',
  "const from = ta.offsetHeight;",
  "const target = Math.min(ta.scrollHeight, 200);",
  "void ta.offsetHeight;",
]) {
  assert.ok(chatInput.includes(needle), `the composer ships ${needle}; the run measures it`);
}
assert.ok(chatWindow.includes('className={isEmptyNew ? "relative shrink-0" : "chat-composer-overlay absolute inset-x-0 z-20"}'),
  "the card floats in the overlay; the fixture must mirror it");
// The fixture is the app's composer, not a drawing of one. The merge made components/ChatInput.tsx
// read its labels through the app's i18n provider, so a fixture that mounts the component bare
// throws "useI18n must be used inside I18nProvider" in the render pass, React unmounts the tree
// and the card that is measured never paints - the timeout this pinned. The provider is the one
// the app mounts its tree in (app/page.tsx), so the fixture mounts it the same way; the corner's
// props are the current interface (canExpand gates the corner, onExpandedChange is the app's
// memory of the shape), and the box is components/ChatWindow.tsx's own overlay and wrap.
const fixture = await readFile("e2e/composer-expand.fixture.jsx", "utf8");
for (const needle of [
  "import { ChatInput } from \"../components/ChatInput\";",
  "import { I18nProvider } from \"../hooks/useI18n\";",
  "<I18nProvider>",
  "className=\"chat-composer-wrap\"",
  "canExpand",
  "onExpandedChange={setExpanded}",
]) {
  assert.ok(fixture.includes(needle), `the fixture mounts the composer as the app mounts it: ${needle}`);
}
assert.ok(chatInput.includes("const { t } = useI18n();"),
  "the composer reads its labels through i18n, which is why the fixture needs the provider");
for (const needle of [
  ".chat-composer > .chat-composer-expand",
  ".chat-composer-editor[data-inline] {",
  ".chat-composer-editor[data-stacked] {",
  "top: calc(var(--composer-send-size) / 2 - 5px);",
  "right: calc(var(--composer-send-size) / 2 - 5px);",
  "top: calc(var(--composer-send-size) / 2 - 10px);",
  "right: calc(var(--composer-send-size) / 2 - 10px);",
  "min-height: min(42dvh, 300px) !important",
  "max-height: min(58dvh, 520px) !important",
  "min-height: min(46dvh, 340px) !important",
  "clamp(224px, calc(var(--app-viewport-height, 100dvh) * 0.52), calc(var(--app-viewport-height, 100dvh) * 0.72))",
  "max-height: calc(var(--app-viewport-height, 100dvh) * 0.72) !important",
  "padding-right: 34px",
  "padding-right: 40px",
  "padding-right: 46px",
]) {
  assert.ok(themeCss.includes(needle), `the stylesheet ships ${needle}; the run measures the shipped rule`);
}
// The corner sits in the upper-RIGHT, on Send's line: a stylesheet that moves it back to the
// left, or that reserves the gutter on the wrong side, is what these needles catch.
assert.ok(!/\.chat-composer > \.chat-composer-expand \{[^}]*left:/.test(themeCss),
  "the corner has no left anchor: it is the card's upper-right, on Send's vertical line");

const measure = () => {
  const rect = (el) => {
    if (!el) return null;
    const b = el.getBoundingClientRect();
    return { x: b.x, y: b.y, w: b.width, h: b.height, right: b.right, bottom: b.bottom, top: b.top };
  };
  const card = document.querySelector(".chat-composer");
  const ta = document.querySelector(".chat-input-textarea");
  const corner = document.querySelector(".chat-composer-expand");
  const send = document.querySelector(".composer-send-button");
  const shell = document.querySelector(".app-shell");
  // The row's first control, current shape: the "+" hub (components/ComposerPlusMenu.tsx).
  const plus = document.querySelector(".composer-plus-button");
  const cs = getComputedStyle(ta);
  return {
    expanded: card.classList.contains("is-expanded"),
    hasExpand: card.classList.contains("has-expand"),
    cornerState: corner ? corner.dataset.expanded : null,
    cornerLabel: corner ? corner.getAttribute("aria-label") : null,
    corner: rect(corner),
    card: rect(card),
    ta: { ...rect(ta), client: ta.clientHeight, scroll: ta.scrollHeight },
    taPadLeft: parseFloat(cs.paddingLeft),
    taPadRight: parseFloat(cs.paddingRight),
    editorDirection: getComputedStyle(document.querySelector(".chat-composer-editor")).flexDirection,
    // The shape the merged stylesheet writes: one row that wraps, the text ordered first and
    // basis 100%. Measured next to editorDirection so a stylesheet that moves the shape back to
    // a flex-direction change is caught too.
    editorWrap: getComputedStyle(document.querySelector(".chat-composer-editor")).flexWrap,
    taOrder: cs.order,
    taBasis: cs.flexBasis,
    plus: rect(plus),
    send: rect(send),
    shell: rect(shell),
    innerHeight: window.innerHeight,
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  };
};

async function shape({ name, engine, viewport, coarse }) {
  const browser = engine === "webkit" ? await webkit.launch() : await chromium.launch();
  const page = await browser.newPage({ ...viewport, isMobile: coarse, hasTouch: coarse, deviceScaleFactor: coarse ? 3 : 2 });
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e).slice(0, 160)));
  await page.goto(`http://127.0.0.1:${port}/?v=${name}`);
  await page.waitForSelector(".chat-composer");
  const plate = coarse ? 36 : 26;
  // The gutter is the text's `padding-right` in the shape the corner arrives with (stacked):
  // 40px for a pointer, 46px for a finger.
  const gutter = coarse ? 46 : 40;
  const results = [];

  // The resting card: empty, and one line, carry no corner at all.
  const idle = await page.evaluate(measure);
  results.push(["idle", idle]);
  assert.equal(idle.corner, null, `${name}: an empty card shows no corner`);
  assert.equal(idle.hasExpand, false, `${name}: and reserves no gutter for a corner it does not draw`);
  assert.ok(idle.card.h < 260, `${name}: the resting card is a card, not an editor (${Math.round(idle.card.h)}px)`);

  await page.click(".chat-input-textarea");
  await page.keyboard.insertText("One line");
  await page.waitForTimeout(400);
  const oneLine = await page.evaluate(measure);
  results.push(["one line", oneLine]);
  assert.equal(oneLine.corner, null, `${name}: a one-line prompt keeps the corner away`);

  // Past the device's threshold it arrives, in the card's upper-right, with the text clear of
  // it: the line past one on a pointer, the line past two on a finger (a phone's card is a
  // third of the width, so the second line of an ordinary sentence is not a prompt that has
  // asked for the tall editor).
  // A line break in the CURRENT composer: on a phone tier Enter inserts (the mobile keyboard's
  // own behavior, components/ChatInput.tsx handleKeyDown), on a pointer tier plain Enter is the
  // send shortcut and Shift+Enter is the line break. Pressing plain Enter on the desktop phase
  // shipped the prompt and cleared the card, so the corner never came.
  await page.keyboard.press(coarse ? "Enter" : "Shift+Enter");
  await page.keyboard.insertText("the second line");
  await page.waitForTimeout(400);
  const twoLines = await page.evaluate(measure);
  results.push(["two lines", twoLines]);
  if (coarse) {
    assert.equal(twoLines.corner, null, `${name}: a finger's card keeps the corner off the second line`);
    assert.equal(twoLines.hasExpand, false, `${name}: and reserves no gutter for a corner it does not draw`);
    await page.keyboard.press(coarse ? "Enter" : "Shift+Enter");
    await page.keyboard.insertText("and a third line");
  }
  await page.waitForSelector(".chat-composer-expand");
  await page.waitForTimeout(400);
  const rest = await page.evaluate(measure);
  results.push(["rest", rest]);
  assert.ok(rest.corner, `${name}: a prompt past the device's threshold raises the corner`);
  assert.equal(rest.hasExpand, true, `${name}: and the card reserves the text's gutter`);
  assert.ok(Math.abs(rest.corner.w - rest.corner.h) < 0.6, `${name}: the corner's plate is square`);
  assert.ok(Math.abs(rest.corner.w - plate) < 1, `${name}: the corner's plate is ${plate}px for this pointer (${rest.corner.w})`);
  const cardInsetTop = rest.corner.top - rest.card.top;
  const cardInsetRight = rest.card.right - rest.corner.right;
  // The inset is the shipped rule, not a taste: the corner plate ends at the centre of
  // Send's disc (`--composer-send-size` 44 on a finger, 28.8 on a pointer), so the inset
  // the stylesheet writes is 44/2-10 = 12 on a phone and 28.8/2-5 = 9.4 on a pointer
  // (app/native-theme.css spells both out next to the corner's rules).
  const insetExpected = (coarse ? 44 : 28.8) / 2 - (coarse ? 10 : 5);
  assert.ok(Math.abs(cardInsetTop - insetExpected) < 1.5, `${name}: the corner's top inset follows Send's centre (${cardInsetTop.toFixed(1)} vs ${insetExpected.toFixed(1)}px in)`);
  assert.ok(Math.abs(cardInsetRight - insetExpected) < 1.5, `${name}: the corner's right inset follows Send's centre (${cardInsetRight.toFixed(1)} vs ${insetExpected.toFixed(1)}px in)`);
  assert.ok(Math.abs(rest.taPadRight - gutter) < 1, `${name}: the text keeps a ${gutter}px gutter for the corner (${rest.taPadRight})`);
  const textInkRight = rest.ta.right - rest.taPadRight;
  assert.ok(textInkRight <= rest.corner.x + 1,
    `${name}: the text's box stops short of the plate (${Math.round(textInkRight)} before ${Math.round(rest.corner.x)})`);
  assert.ok(rest.card.h < 260, `${name}: a card at the threshold is still a card (${Math.round(rest.card.h)}px)`);
  assert.equal(rest.cornerState, "false", `${name}: the collapsed corner says collapsed`);
  assert.ok(/Expand/.test(rest.cornerLabel), `${name}: the collapsed corner is labelled for what it does (${rest.cornerLabel})`);

  // The corner goes back when the prompt shrinks to one line.
  await page.fill(".chat-input-textarea", "One line");
  await page.waitForTimeout(400);
  const shrunk = await page.evaluate(measure);
  results.push(["shrunk", shrunk]);
  assert.equal(shrunk.corner, null, `${name}: a prompt that shrinks to one line takes the corner back`);

  await page.fill(".chat-input-textarea", coarse
    ? "One line\nand a second line\nand a third line"
    : "One line\nand a second line");
  await page.waitForSelector(".chat-composer-expand");
  await page.waitForTimeout(300);
  await page.click(".chat-composer-expand");
  await page.waitForTimeout(500);
  const wide = await page.evaluate(measure);
  results.push(["expanded", wide]);
  assert.equal(wide.expanded, true, `${name}: the card is the tall editor`);
  assert.equal(wide.cornerState, "true", `${name}: the corner turned into the way back`);
  assert.ok(/Collapse/.test(wide.cornerLabel), `${name}: and is labelled for it (${wide.cornerLabel})`);
  assert.ok(wide.ta.h >= 300, `${name}: the editor is a screen of text, not a 200px box (${Math.round(wide.ta.h)}px)`);
  assert.ok(wide.ta.h > rest.ta.h + 200, `${name}: it took the room the collapsed card did not have`);
  // Restated for the merged stylesheet, same measured behavior. The tall editor is the stacked
  // shape taken further, and the merge spells that shape on ONE row that wraps
  // (app/native-theme.css: `.chat-composer-editor[data-stacked] { flex-wrap: wrap }`,
  // `> .chat-input-textarea { order: -1; flex: 0 0 100% }`); the direction stays `row` in every
  // shape, so a `column` expectation measured the JSX layout the merge replaced. The assertion
  // below measures what the message always claimed: the text on the card's top row, the "+" and
  // Send on the row under it.
  assert.equal(wide.editorWrap, "wrap", `${name}: the tall editor is the stacked shape taken further: the row wraps`);
  assert.equal(wide.taOrder, "-1", `${name}: and the text is the first item of that wrapped row`);
  assert.equal(wide.taBasis, "100%", `${name}: the text takes the card's whole width, so the row breaks after it`);
  assert.ok(wide.plus && wide.plus.top >= wide.ta.bottom - 1,
    `${name}: the "+" and Send keep the row under the text (${Math.round(wide.plus ? wide.plus.top : -1)} below ${Math.round(wide.ta.bottom)})`);
  assert.ok(wide.card.bottom <= wide.shell.bottom + 1, `${name}: the grown card stays inside the shell (${Math.round(wide.card.bottom)} of ${Math.round(wide.shell.bottom)})`);
  assert.ok(wide.send.bottom <= wide.card.bottom + 1 && wide.send.right <= wide.card.right + 1,
    `${name}: Send keeps the card's bottom-right corner while the card grows`);
  assert.ok(wide.corner.top - wide.card.top <= insetExpected + 1 && wide.card.right - wide.corner.right <= insetExpected + 1,
    `${name}: the corner stays in the card's upper-right as the card grows (inset ${Math.round(wide.corner.top - wide.card.top)}px of ${insetExpected}px)`);
  assert.ok(wide.scrollWidth <= wide.innerWidth, `${name}: nothing runs sideways`);

  // A long prompt: the editor scrolls its own text and never outgrows the screen.
  await page.click(".chat-input-textarea");
  await page.keyboard.insertText(Array.from({ length: 46 }, (_, i) => `Line ${i + 1}: the composer's corner turns the card into an editor tall enough to read a paragraph.`).join("\n"));
  await page.waitForTimeout(400);
  const long = await page.evaluate(measure);
  results.push(["long", long]);
  assert.ok(long.ta.scroll > long.ta.client + 200, `${name}: a long prompt scrolls inside the editor (${long.ta.client} of ${long.ta.scroll})`);
  assert.ok(long.card.h <= long.innerHeight, `${name}: a long prompt never pushes the card past the screen (${Math.round(long.card.h)} of ${long.innerHeight})`);
  assert.ok(long.card.bottom <= long.shell.bottom + 1, `${name}: the card with a long prompt is still inside the shell`);

  // The phone's keyboard: the editor is measured against the room above it.
  if (coarse) {
    const keyboardHeight = 560;
    await page.evaluate((px) => {
      document.documentElement.setAttribute("data-keyboard-open", "true");
      document.documentElement.style.setProperty("--app-viewport-height", `${px}px`);
    }, keyboardHeight);
    await page.waitForTimeout(400);
    const kb = await page.evaluate(measure);
    results.push(["keyboard", kb]);
    assert.ok(kb.ta.h <= keyboardHeight * 0.72 + 2,
      `the editor fits the room above the keyboard (${Math.round(kb.ta.h)} of ${Math.round(keyboardHeight * 0.72)})`);
    assert.ok(kb.ta.h >= Math.max(224, keyboardHeight * 0.52) - 2,
      `and takes it: a tall prompt is typed where the thumb is (${Math.round(kb.ta.h)})`);
    // The phone's report: the keyboard must never size the open editor back under the
    // collapsed card's own 200px box (the 224px floor is what pins it).
    assert.ok(kb.ta.h > 200,
      `the keyboard does not collapse the editor back: ${Math.round(kb.ta.h)}px, over the collapsed box's 200px`);
    assert.ok(kb.card.bottom <= kb.shell.bottom + 1, "the card never stands under the keyboard");
    await page.evaluate(() => {
      document.documentElement.removeAttribute("data-keyboard-open");
      document.documentElement.style.removeProperty("--app-viewport-height");
    });
    await page.waitForTimeout(300);
  }

  // The way back. The composer sizes the textarea inline, so collapsing has to out-inline
  // it; the regression is a collapsed card that kept the editor's height.
  await page.click(".chat-composer-expand");
  await page.waitForTimeout(600);
  const folded = await page.evaluate(measure);
  results.push(["folded", folded]);
  assert.equal(folded.expanded, false, `${name}: the corner folded the card`);
  assert.ok(folded.ta.h <= 202, `${name}: the box is back inside the composer's own 200px cap (${Math.round(folded.ta.h)}px)`);
  // What the fold owes the reader is the card's own chrome back: the band around the
  // text (the row, the card's insets) is the resting card's band, and only the text box
  // carries the prompt it was given.
  const restChrome = rest.card.h - rest.ta.h;
  const foldedChrome = folded.card.h - folded.ta.h;
  assert.ok(Math.abs(foldedChrome - restChrome) <= 40,
    `${name}: the folded card is the resting card plus the text (${Math.round(foldedChrome)} of ${Math.round(restChrome)} chrome)`);

  const brief = results.map(([state, m]) => `${state}: card ${Math.round(m.card.h)} · editor ${Math.round(m.ta.h)} · corner ${m.corner ? `${Math.round(m.corner.w)}@${Math.round(m.corner.top - m.card.top)},${Math.round(m.card.right - m.corner.right)}` : "none"} · gutter ${m.taPadRight}`);
  assert.deepEqual(errors, [], `${name}: no page errors`);
  await page.screenshot({ path: `${out}/${name}-folded.png` });
  await browser.close();
  return brief;
}

for (const brief of [
  await shape({ name: "phone", engine: "webkit", viewport: { viewport: { width: 390, height: 844 } }, coarse: true }),
  await shape({ name: "desktop", engine: "chromium", viewport: { viewport: { width: 1280, height: 900 } }, coarse: false }),
]) {
  console.log(brief.join("\n"));
}
server.close();
console.log("the composer's corner: no corner on a resting card, a plate in the upper-left with the second line, a screen of text, the keyboard's room, and the way back");
