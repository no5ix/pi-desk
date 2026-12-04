import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";

/**
 * The selected-text strip's gestures, measured in a real browser.
 *
 * The strip has been broken in three directions on a phone, and all three are
 * invisible in the source: it outlived the tap that was supposed to close it;
 * it reopened on that same tap, because iOS leaves the selection alive and the
 * tap's own `pointerup` re-captured it; and it wiped the reader's drag-select,
 * because the clear was fired from a `pointercancel` and a `scroll`, both of
 * which land **mid-drag** on iOS. The rules and the reasons live in
 * `lib/selection-toolbar.ts` (pinned as event sequences by
 * `lib/selection-toolbar.test.mjs`); this measures what a browser's gestures
 * actually do to the page's selection while those rules run.
 *
 * So the assertions are about the selection, not only the strip: a tap closes
 * and clears, a drag-select and the iOS gesture sequence close **without**
 * clearing, "Quote" closes without clearing (upstream #1319's caret rule), and
 * the strip survives its own buttons, its own composer, and its own scrolling.
 */
const out = "test-results/selection-toolbar";
await mkdir(out, { recursive: true });
await build({
  entryPoints: ["e2e/selection-toolbar.fixture.jsx"],
  bundle: true,
  platform: "browser",
  outfile: `${out}/fixture.js`,
  jsx: "automatic",
  alias: { "@": process.cwd() },
  define: { "process.env.NODE_ENV": '"production"' },
  logLevel: "warning",
});
const js = await readFile(`${out}/fixture.js`);

const server = createServer((req, res) => {
  const wanted = (req.url ?? "/").split("?")[0];
  if (wanted === "/fixture.js") {
    res.setHeader("Content-Type", "text/javascript");
    res.end(js);
    return;
  }
  res.setHeader("Content-Type", "text/html");
  res.end(`<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;font:16px system-ui}</style></head>
<body><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>`);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}/`;

const browser = await chromium.launch();
const failures = [];
const SUPPRESS_MS = 400;

/** Failures are printed as they happen: a step that crashes the run must not
 *  hide what was already wrong. */
function fail(label, detail) {
  const line = `${label}: ${detail}`;
  failures.push(line);
  console.log(`FAIL ${line}`);
}

const readState = (page) => page.evaluate(() => ({
  quoted: document.querySelector('[data-testid="quoted"]')?.textContent ?? "",
  toolbar: Boolean(document.querySelector('[data-testid="toolbar"]')),
  inputState: document.querySelector('[data-testid="input-state"]')?.textContent ?? "",
  collapsed: document.getSelection()?.isCollapsed ?? true,
  selectedText: document.getSelection()?.toString() ?? "",
}));

const boxOf = async (page, selector, label) => {
  try {
    const box = await page.locator(selector).boundingBox({ timeout: 5000 });
    if (!box) fail(label, `${selector} has no box`);
    return box;
  } catch {
    fail(label, `${selector} is not on the page`);
    return null;
  }
};

const clickOf = async (page, selector, label) => {
  try {
    await page.locator(selector).click({ timeout: 5000 });
    return true;
  } catch {
    fail(label, `no '${selector}' to click — the strip was not open for this pass`);
    return false;
  }
};

/** A real mouse drag over the transcript's first line, as the reader sees it.
 *
 *  A reader who selects again has clicked away first, and the run does the same,
 *  for two reasons. A dismissal keeps the capture quiet for a moment, so the drag
 *  is asked for after that window; and a selection left on the page puts
 *  Chromium into its own selection-extension drag, which swallows a programmatic
 *  mouse drag and leaves no selection at all (measured: every pass that began
 *  with a live selection "selected nothing", while the app's rules ran
 *  correctly). The scroll pass also leaves the line above the box's top edge, so
 *  the box is scrolled back first.
 */
async function dragSelect(page, label) {
  await page.evaluate(() => { const el = document.querySelector('[data-testid="transcript"]'); if (el) el.scrollTop = 0; });
  const neutral = await page.locator('[data-testid="blank"]').boundingBox();
  if (neutral) await tapAt(page, neutral.x + neutral.width / 2, neutral.y + 10);
  await page.waitForTimeout(SUPPRESS_MS + 120);
  const line = await page.locator('[data-testid="transcript"] p').first().boundingBox();
  const box = await page.locator('[data-testid="transcript"]').boundingBox();
  assert.ok(line && box, "the transcript has no box");
  const y = Math.max(line.y, box.y) + 8;
  const from = Math.max(line.x, box.x) + 4;
  const to = Math.min(line.x + line.width, box.x + box.width) - 12;
  await page.mouse.move(from, y);
  await page.mouse.down();
  await page.mouse.move(to, y, { steps: 14 });
  await page.mouse.up();
  const state = await readState(page);
  if (!state.toolbar || !state.quoted) fail(label, `the drag-select opened nothing (toolbar=${state.toolbar}, quoted=${JSON.stringify(state.quoted)})`);
  if (state.collapsed) fail(label, "the drag left no page selection — the drag itself is broken");
  return state;
}

/** WebKit's own selection gesture: a pointer that goes down, moves, and is
 *  cancelled by the browser. Everything a drag-select does that is not a tap. */
const webkitGesture = (page, selector, pointerId = 7) => page.evaluate(({ selector, pointerId }) => {
  const target = document.querySelector(selector);
  const rect = target.getBoundingClientRect();
  const init = {
    pointerId, pointerType: "touch", isPrimary: true, bubbles: true, cancelable: true, composed: true,
    clientX: rect.left + 30, clientY: rect.top + 10, button: 0, buttons: 1,
  };
  target.dispatchEvent(new PointerEvent("pointerdown", init));
  target.dispatchEvent(new PointerEvent("pointermove", { ...init, clientY: rect.top + 34 }));
  target.dispatchEvent(new PointerEvent("pointercancel", { ...init, buttons: 0 }));
}, { selector, pointerId });

const tapAt = async (page, x, y) => {
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.up();
};

async function runsOnOnePage() {
  const page = await browser.newPage({ viewport: { width: 900, height: 900 } });
  page.on("pageerror", (error) => fail("pageerror", error.message));
  await page.goto(base, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="transcript"]');

  // 1. A drag-select opens the strip.
  const opened = await dragSelect(page, "the drag-select");
  if (opened.quoted.length < 3) fail("the drag-select", `it quoted almost nothing: ${JSON.stringify(opened.quoted)}`);

  // 2. A tap elsewhere closes it and clears the selection it quoted.
  const blank = await boxOf(page, '[data-testid="blank"]', "the tap pass");
  if (blank) {
    await tapAt(page, blank.x + blank.width / 2, blank.y + 10);
    const tapped = await readState(page);
    if (tapped.toolbar) fail("the tap pass", "the strip is still on the screen after a tap elsewhere — the report that started this");
    if (!tapped.collapsed) fail("the tap pass", `the tap left the selection highlighted: ${JSON.stringify(tapped.selectedText)}`);
  }

  // 3. iOS's gesture, mid-selection: the strip closes, the selection survives.
  await dragSelect(page, "the second drag-select");
  const beforeGesture = await readState(page);
  await webkitGesture(page, '[data-testid="transcript"]');
  const gestured = await readState(page);
  if (gestured.toolbar) fail("iOS's gesture", "the strip stayed open through the browser's own selection gesture");
  if (gestured.collapsed) {
    fail("iOS's gesture", `the pointercancel wiped the reader's selection (${JSON.stringify(beforeGesture.selectedText)}) — this is "I can't drag to select"`);
  }

  // 4. A scroll of the text under the strip closes it and leaves the selection.
  await dragSelect(page, "the scroll pass");
  const scrolledBox = await page.evaluate(() => {
    const el = document.querySelector('[data-testid="transcript"]');
    el.scrollTop = 60;
    return el.scrollTop;
  });
  if (scrolledBox === 0) fail("the scroll pass", "the transcript box did not scroll — the fixture's box is not scrollable, so this pass measures nothing");
  await page.waitForTimeout(80);
  const scrolled = await readState(page);
  if (scrolled.toolbar) fail("the scroll pass", "the strip outlived a scroll of the text it quotes");
  if (scrolled.collapsed) fail("the scroll pass", "the scroll wiped the selection — a scroll lands mid-drag when the text auto-scrolls");

  // 5. "Quote" closes it and never clears: the composer's caret rule (upstream #1319).
  await dragSelect(page, "the Quote pass");
  if (await clickOf(page, '[data-testid="quote"]', "the Quote pass")) {
    const quoted = await readState(page);
    if (quoted.toolbar) fail("the Quote pass", "the strip stayed open after Quote");
    if (quoted.collapsed) fail("the Quote pass", "Quote cleared the page selection — that path drops the composer's caret to offset 0 (upstream #1319)");
  }

  // 6. "Ask in side chat" clears the selection in its own gesture and must not
  //    dismiss itself with it; the strip's own composer is never a dismissal.
  await dragSelect(page, "the side-chat pass");
  if (await clickOf(page, '[data-testid="side"]', "the side-chat pass")) {
    const side = await readState(page);
    if (!side.toolbar) fail("the side-chat pass", "the strip dismissed itself when its own click cleared the selection — the quote composer vanished");
    if (side.inputState !== "open") fail("the side-chat pass", `"Ask in side chat" left the small composer ${side.inputState}`);
    const input = await boxOf(page, '[data-testid="quote-input"]', "the side-chat pass");
    if (input) {
      await tapAt(page, input.x + 6, input.y + 6);
      if (!(await readState(page)).toolbar) fail("the side-chat pass", "a tap inside the strip's own composer closed it");
    }
    const blank2 = await boxOf(page, '[data-testid="blank"]', "the side-chat pass");
    if (blank2) {
      await tapAt(page, blank2.x + blank2.width / 2, blank2.y + 10);
      if (!(await readState(page)).toolbar) {
        fail("the side-chat pass", "a tap beside the strip threw away the question being typed — its composer is a dialog with its own close");
      }
      await page.keyboard.press("Escape");
      await page.waitForTimeout(60);
      const escaped = await readState(page);
      if (escaped.toolbar) fail("the side-chat pass", "Escape did not close the strip's composer");
    }
  }

  // 7. A press on the strip's own padding is the strip's own work.
  await dragSelect(page, "the strip's own surface");
  const bar = await boxOf(page, '[data-testid="toolbar"]', "the strip's own surface");
  if (bar) {
    await tapAt(page, bar.x + 2, bar.y + bar.height - 2);
    if (!(await readState(page)).toolbar) fail("the strip's own surface", "a press on the strip's own padding closed it");
  }

  await page.close();
}

async function boundClosesTheStrip() {
  const page = await browser.newPage({ viewport: { width: 900, height: 900 } });
  page.on("pageerror", (error) => fail("pageerror (bound)", error.message));
  await page.goto(`${base}?autohide=300`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="transcript"]');
  await dragSelect(page, "the bound");
  await page.waitForTimeout(80);
  if (!(await readState(page)).toolbar) fail("the bound", "the strip closed before its bound — the bound is shorter than this test can measure");
  await page.waitForTimeout(420);
  const bound = await readState(page);
  if (bound.toolbar) fail("the bound", "the strip outlived its bound — a strip the browser never hears about again sits on the screen forever");
  if (!bound.collapsed) fail("the bound", `the bound left the selection highlighted: ${JSON.stringify(bound.selectedText)}`);
  await page.close();
}

try {
  await runsOnOnePage();
  await boundClosesTheStrip();
} catch (error) {
  fail("the run crashed", `${error instanceof Error ? error.message : String(error)} (failures above are the state it reached)`);
}

await browser.close();
server.close();

if (failures.length) {
  console.error("FAILURES:\n  " + failures.join("\n  "));
  process.exit(1);
}
console.log("e2e/selection-toolbar.mjs: a drag-select opens the strip, a tap closes and clears it, iOS's gesture closes it without touching the selection, Quote and the strip's own buttons keep it, and the bound ends it");
