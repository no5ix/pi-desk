import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";

/**
 * Markdown All in One, measured in the editor.
 *
 * What the pure tests cannot measure: that the registrar's keybindings reach the
 * editor, that an answer lands as one undo step, that the caret is where the
 * command asked, that a keystroke the Markdown layer does not want is the editor's
 * own (Enter in prose must stay a newline — the hand-back has to carry `type`'s
 * argument), and that the capture-phase paste listener takes a URL-over-selection
 * paste away from Monaco.
 *
 * The instrument is the buffer, read through the same `onChange` report the file
 * viewer saves from. Chromium here is Linux, so the app's `Cmd` spells `Control`.
 */
const out = "test-results/markdown-commands";
await mkdir(`${out}/src`, { recursive: true });

const fixture = await readFile("e2e/markdown-commands.fixture.jsx", "utf8");
await writeFile(`${out}/src/fixture.jsx`, fixture);
await build({
  bundle: true,
  platform: "browser",
  format: "esm",
  jsx: "automatic",
  alias: { "@": process.cwd() },
  define: { "process.env.NODE_ENV": '"production"' },
  // Monaco's stylesheet is a real CSS import in the ESM build. esbuild extracts it
  // beside the bundle, and the page links it: with the `text` loader the styles are
  // read and dropped, and Monaco's absolutely positioned parts (the line-number
  // margin above all) lose their containing block and float over the page.
  loader: { ".svg": "dataurl", ".ttf": "base64", ".woff2": "base64", ".woff": "base64" },
  entryPoints: [`${out}/src/fixture.jsx`],
  outfile: `${out}/fixture.js`,
  logLevel: "warning",
});

const appCss = (await readFile("app/native-theme.css", "utf8")).replace(/^@import[^;]*;/gm, "");
let monacoCss = "";
try {
  monacoCss = await readFile(`${out}/fixture.css`, "utf8");
} catch {
  // No extracted stylesheet: the page runs with the app's sheet alone.
}
const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  if (url.pathname === "/styles.css") {
    res.writeHead(200, { "content-type": "text/css" });
    res.end(appCss + "\n" + monacoCss);
    return;
  }
  if (url.pathname === "/" || url.pathname.startsWith("/index")) {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/styles.css"></head>
<body style="margin:0;background:var(--bg)"><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>`);
    return;
  }
  try {
    const body = await readFile(out + url.pathname);
    res.writeHead(200, { "content-type": "text/javascript" });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end();
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1000, height: 900 } });
page.on("pageerror", (error) => console.log("  ! page error:", error?.stack ?? error?.message ?? error));
page.on("console", (message) => {
  const line = message.text();
  if (message.type() === "error") console.log("  ! console error:", line.slice(0, 200));
  if (line.includes("MDPASTE")) console.log("  ~", line.slice(0, 400));
});
page.on("pageerror", (error) => {
  // Monaco's worker stub in a bare harness throws an Event with no message; the
  // app's own web worker is not part of what this measures.
  if (!(error instanceof Error)) return;
  const message = error.stack ?? error.message ?? "";
  if (!message.trim() || /Failed to load (online|font)/.test(message)) return;
  throw error;
});

await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: "domcontentloaded" });
await page.waitForSelector(".monaco-editor", { timeout: 15_000 });
await page.waitForTimeout(900);

const buffer = () => page.evaluate(() => window.__text());
const model = () => page.evaluate(() => window.__model());
const cursor = () => page.evaluate(() => window.__cursor());
/** What the editor can do right now: the commands it carries and any keyboard widget. */
const probe = () => page.evaluate(() => ({
  bold: window.__has("pi.markdown.toggleBold"),
  bullet: window.__has("pi.markdown.list.toggleBulleted"),
  widget: !!document.querySelector(".suggest-widget.visible"),
  cursor: window.__cursor(),
}));
/** A trace line while the scenario is being written; silent in CI. */
const trace = process.env.MD_E2E_TRACE ? (...parts) => console.log("  ·", ...parts) : () => {};
// The app spells Cmd as `KeyMod.CtrlCmd`, and Monaco picks the real modifier from
// the platform it detects. This headless Chromium reports a Mac, so the key under
// test is Meta here: the assertion presses the key a reader presses.
const CMD = await page.evaluate(() => (document.querySelector(".monaco-editor")?.classList.contains("mac") ? "Meta" : "Control"));
const press = (combo) => page.keyboard.press(combo.replace(/CMD/g, CMD));

/** Focus the editor by clicking in its text, away from the margin overlay. */
async function focusEditor() {
  const box = await page.locator(".code-editor-monaco").first().boundingBox();
  assert.ok(box, "the editor box is measurable");
  await page.mouse.click(box.x + box.width * 0.6, box.y + box.height * 0.5);
  await page.waitForTimeout(80);
}

/** Caret at the start of the first line containing `needle`; `at: "end"` puts it at the line's end. */
/** Open the header's menu and press one of its rows — the reader's own gesture. */
async function openMarkdownRow(label) {
  await page.locator(".markdown-menu-button").click();
  const row = page.locator('[role="menuitem"]').filter({ hasText: label }).first();
  await row.waitFor();
  await row.click();
  await page.waitForTimeout(220);
}

async function goTo(needle, at = "start") {
  const placed = { found: await page.evaluate((text) => window.__goTo(text), needle) };
  assert.ok(placed.found, `the file has a line containing ${JSON.stringify(needle)}`);
  if (at === "end") await page.keyboard.press("End");
  await page.waitForTimeout(60);
  trace(`caret for ${JSON.stringify(needle)}`, JSON.stringify(await cursor()));
  return placed;
}

await focusEditor();

// ── 1. The header's menu is the feature's front door ─────────────────────────
// One icon-only button in the file's header, and the commands inside it. The row of
// fifteen buttons above the editor cost the document a line, and the same commands
// were already on the keys; a command the reader cannot *find* is the reason the row
// existed, so the count that matters is one button that opens every command.
const headerButtons = await page.locator(".markdown-menu-button").count();
assert.equal(headerButtons, 1, "one button in the file's header");
await page.locator(".markdown-menu-button").click();
const menuRows = await page.locator('[role="menuitem"]').count();
assert.ok(menuRows >= 15, `the menu offers the commands (${menuRows} rows)`);
const boldHint = (await page.locator('[role="menuitem"]').filter({ hasText: "Bold" })
  .locator(".app-popover-menu-hint").allTextContents()).join(" ");
assert.match(boldHint, /Ctrl\+B|⌘B/, "a row shows the chord that does the same thing");
await page.keyboard.press("Escape");
await page.waitForTimeout(150);
assert.equal(await page.evaluate(() => window.__markdown()), true, "the editor knows a .md file is Markdown");

// ── 2. Enter inside a list, by key ───────────────────────────────────────────
await goTo("- one", "end");
await page.keyboard.press("Enter");
await page.waitForTimeout(250);
assert.match(await buffer(), /- one\n- /, "Enter continued the item");
assert.match(await buffer(), /- one\n- \n\nplain prose/, "and left the rest of the file alone");

// The caret is the command's answer, not the editor's guess: a typed word lands
// after the new marker.
await page.keyboard.type("two");
await page.waitForTimeout(200);
assert.match(await buffer(), /- one\n- two/, "the caret sat after the new marker");

// An empty item ends the list, by key.
await page.keyboard.press("Enter");
await page.keyboard.press("Enter");
await page.waitForTimeout(250);
assert.doesNotMatch(await buffer(), /- one\n- two\n- \n- /, "an empty item does not grow the list forever");

// ── 3. Enter in prose is the editor's own newline (the hand-back carries its argument) ─
await goTo("plain prose", "end");
const beforeProse = await buffer();
await page.keyboard.press("Enter");
await page.keyboard.type("typed");
await page.waitForTimeout(250);
const afterProse = await buffer();
assert.ok(afterProse.includes("plain prose\ntyped"), "Enter in prose split the line: the key reached the editor");
assert.notEqual(afterProse, beforeProse, "and the buffer moved");

// ── 4. Bold: the button first (the command path), then the key, one undo step ─
const beforeButton = await buffer();
await goTo("plain prose");
await page.keyboard.press("Home");
await page.keyboard.press("Shift+End");
await openMarkdownRow("Bold");
await page.waitForTimeout(250);
assert.match(await buffer(), /\*\*plain prose.*\*\*/, "the toolbar's bold button wrapped the selection");
await focusEditor();
await press("CMD+z");
await page.waitForTimeout(250);
assert.equal(await buffer(), beforeButton, "one press, one undo step");

await goTo("plain prose");
await page.keyboard.press("Home");
// Select the whole line and wrap it, then unwrap it.
await page.keyboard.press("Shift+End");
await press("CMD+b");
await page.waitForTimeout(250);
assert.match(await buffer(), /\*\*plain prose.*\*\*/, "Ctrl+B wrapped the selection");
await press("CMD+b");
await page.waitForTimeout(250);
assert.doesNotMatch(await buffer(), /\*\*plain prose.*\*\*/, "the same key unwrapped it");

// ── 5. The list and TOC commands, by key ─────────────────────────────────────
await goTo("- two", "end");
trace("state before the list Enter", JSON.stringify(await probe()));
await page.keyboard.press("Enter");
await page.waitForTimeout(200);
trace("after the list Enter", JSON.stringify(await probe()), "state:", JSON.stringify((await buffer()).split("\n").slice(2, 5)), "model:", JSON.stringify((await model()).split("\n").slice(2, 5)));
await page.keyboard.type("three");
await page.waitForTimeout(200);
trace("after typing three", "state:", JSON.stringify((await buffer()).split("\n").slice(2, 6)), "model:", JSON.stringify((await model()).split("\n").slice(2, 6)), JSON.stringify(await probe()));
assert.match(await buffer(), /- three/, "the caret sat after the new marker, so the word joined the item");

// Cmd+Shift+8 is a switch on the line the caret is on: the item is already bulleted,
// so the first press takes the marker off and the second puts it back.
await press("CMD+Shift+8");
await page.waitForTimeout(250);
assert.match(await buffer(), /\nthree\n/, `the bulleted key is a switch (off): ${JSON.stringify((await buffer()).split("\n").slice(2, 6))}`);
await press("CMD+Shift+8");
await page.waitForTimeout(250);
assert.match(await buffer(), /- three/, "and the same key is the way back");

// The TOC command writes at the caret, so put the caret where a table of contents
// belongs: at the top of the prose, below the list.
await goTo("plain prose");
await page.evaluate(() => window.__run("pi.markdown.toc.create"));
await page.waitForTimeout(300);
const tocText = await buffer();
assert.match(tocText, /\[Notes\]\(#notes\)/, "the TOC command wrote the list of headings");
assert.match(tocText, /# Notes/, "and left the heading alone");

// ── 6. The table formatter, by key ───────────────────────────────────────────
await goTo("| a | bbbb |");
await press("CMD+Alt+g");
await page.waitForTimeout(300);
const tabled = await buffer();
assert.match(tabled, /\| a {3}\| bbbb \|/, "the columns padded to the widest cell");
assert.match(tabled, /\| --- \| ---- \|/, "the delimiter row padded with them");

// ── 7. Paste a URL over selected words: the app's paste recipe, a DOM ClipboardEvent
const dispatchPaste = (clip) => page.evaluate((text) => {
  const data = new DataTransfer();
  data.setData("text/plain", text);
  // The event starts at Monaco's own textarea, the target a real Ctrl+V reaches. A
  // dispatch on an ancestor never visits a descendant, and the Markdown listener is
  // on the wrapper above the container Monaco owns, so the capture phase comes to it
  // first and the paste can be taken over.
  const node = document.querySelector(".monaco-editor textarea");
  const event = new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true });
  node?.dispatchEvent(event);
  return event.defaultPrevented;
}, clip);

await page.evaluate(() => window.__set("# Notes\n\npi web\n"));
await page.waitForTimeout(400);
await goTo("pi web", "start");
await page.keyboard.press("Home");
await page.keyboard.press("Shift+End");
trace("selection before the paste", JSON.stringify(await page.evaluate(() => window.__range())));
const linkPaste = await dispatchPaste("https://pi.dev");
await page.waitForTimeout(400);
assert.equal(linkPaste, true, "the Markdown layer took the paste");
assert.match(await buffer(), /\[pi web\]\(https:\/\/pi\.dev\)/, `the selected words became a link to the clipboard URL: ${JSON.stringify(await buffer())}`);

// A bare caret is not link text: the paste belongs to the editor. The answer is in
// the buffer, not in `defaultPrevented` — Monaco prevents the default of a paste it
// handles itself, which is what a plain paste is.
await page.evaluate(() => window.__set("# Notes\n\nplain words\n"));
await page.waitForTimeout(400);
await goTo("plain words", "end");
await dispatchPaste("https://pi.dev");
await page.waitForTimeout(400);
const caretText = await buffer();
assert.match(caretText, /plain wordshttps:\/\/pi\.dev/, "with nothing selected, the editor's own paste inserted the text");
assert.doesNotMatch(caretText, /\]\(https:\/\/pi\.dev\)/, "and no link was built around nothing");

// Multi-cursor paste: the rule answers every cursor, not only the primary one.
// Monaco reports the caret the reader placed last first (getSelections()[0]), and
// the Markdown layer prevents the paste event whenever it answers — so an answer
// written for that first selection alone left the other carets with no clipboard
// at all. Three cursors, three links, is the whole assertion.
const cursorCount = () =>
  page.evaluate(() => document.querySelectorAll(".cursors-layer > .cursor").length);
const threeCursors = async () => {
  await page.evaluate(() => window.__set("# Notes\n\npi web\npi web\npi web\n"));
  await page.waitForTimeout(400);
  await focusEditor();
  // The reader's own multi-edit. The keys that spell it (Cmd+D, Cmd+Shift+I)
  // belong to the browser in a headless Chromium, so the mouse carries it: Alt+Click
  // on each line's words, then Home and Shift+End, which every cursor obeys at once.
  const rows = page.locator(".view-lines .view-line");
  await rows.nth(4).click({ modifiers: ["Alt"] });
  await rows.nth(3).click({ modifiers: ["Alt"] });
  await rows.nth(2).click({ modifiers: ["Alt"] });
  await page.keyboard.press("Home");
  await page.keyboard.press("Shift+End");
  await page.waitForTimeout(120);
  trace("cursors", String(await cursorCount()));
  assert.equal(await cursorCount(), 3, "three cursors are live");
};

await threeCursors();
await dispatchPaste("https://pi.dev");
await page.waitForTimeout(400);
const everyCursor = await buffer();
const linkText = "[pi web](https://pi.dev)";
assert.equal(
  everyCursor.split(linkText).length - 1,
  3,
  "the URL became a link at every cursor, not only the last one",
);
assert.equal(await cursorCount(), 3, "and the reader keeps all three carets");

// Plain text is not this rule's business at any number of cursors: the editor's
// own paste runs, and Monaco walks every selection with it.
await threeCursors();
await dispatchPaste("hello");
await page.waitForTimeout(400);
const plainPaste = await buffer();
assert.equal((plainPaste.match(/hello/g) ?? []).length, 3, "plain text lands at every cursor");
assert.ok(!plainPaste.includes("[pi web]"), "and no link was built around plain text");


// ── 8. A notice is a sentence, not an edit ──────────────────────────────────
// The notice strip itself is the file viewer's, and `components/
// MarkdownEditorIntegration.test.mjs` checks that it appears, says the words and
// clears; the fixture has no file viewer, so this scenario measures the answer the
// command hands back.
await page.evaluate(() => window.__set("prose, and no heading at all\n"));
await page.waitForTimeout(400);
const beforeNotice = await buffer();
await page.evaluate(() => window.__run("pi.markdown.toc.create"));
await page.waitForTimeout(300);
const notices = await page.evaluate(() => window.__notices);
assert.equal(notices.at(-1), "markdown.notice.noHeadings", "the command answered with its notice key");
assert.equal(await buffer(), beforeNotice, "and the answer wrote nothing");

// ── 8b. Two carets inside one word: the doubled range is the editor's problem ──
// A command that works per caret emits one edit per caret, and two carets inside
// the same token ask for the same range twice. Monaco answers that list with
// `Overlapping ranges are not allowed!` (it sorts the ranges and throws when the
// next starts before the previous ends), so the bridge has to hand over what the
// pure model writes: the marks once. The carets are added the way a reader adds
// them — Alt+click — and the command is the toolbar's own button.
await page.evaluate(() => window.__set("double caret here\n"));
await page.waitForTimeout(400);

/** Click at a character of a visible line: `needle` plus `offset` characters in. */
async function clickAt(needle, offset) {
  const at = await page.evaluate(({ needle, offset }) => {
    // A line is a run of token spans, and a caret splits a token, so the column is
    // counted across the line's text nodes: the character a reader aims at is one
    // position in the line, whatever span Monaco happens to have put it in.
    const line = [...document.querySelectorAll(".view-line")]
      .find((element) => (element.textContent ?? "").includes(needle));
    if (!line) return null;
    const column = (line.textContent ?? "").indexOf(needle) + offset;
    const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
    let seen = 0;
    let node = walker.nextNode();
    while (node) {
      const length = node.textContent?.length ?? 0;
      if (seen + length >= column) break;
      seen += length;
      node = walker.nextNode();
    }
    if (!node) return null;
    const spot = document.createRange();
    spot.setStart(node, column - seen);
    spot.setEnd(node, column - seen);
    const box = spot.getBoundingClientRect();
    return { x: box.left, y: box.top + box.height / 2 };
  }, { needle, offset });
  assert.ok(at, `the editor shows a line with ${JSON.stringify(needle)}`);
  await page.mouse.click(at.x + 1, at.y);
  await page.waitForTimeout(120);
}

/** A second caret, the way a reader adds one: Alt+click. */
async function addCursorAt(needle, offset) {
  // The modifier is held around the click: Playwright's per-click `modifiers`
  // reaches the page as a plain click, and Monaco only adds a cursor when the
  // modifier is down while it reads the mouse event.
  await page.keyboard.down("Alt");
  await clickAt(needle, offset);
  await page.keyboard.up("Alt");
}

await clickAt("double", 1);
await addCursorAt("double", 5);
assert.equal(await page.locator(".cursors-layer .cursor").count(), 2, "Alt+click added the second caret inside the same word");
await openMarkdownRow("Bold");
await page.waitForTimeout(350);
const doubled = await buffer();
assert.match(doubled, /\*\*double\*\* caret here/, `the word carries one pair of marks: ${JSON.stringify(doubled)}`);
assert.equal(doubled.split("**").length - 1, 2, "and the second caret's edit over the same range wrote nothing extra");
// The bridge focuses the editor, so both carets are visible again: the command
// kept the reader's multi-cursor, it did not collapse it to one.
assert.equal(await page.locator(".cursors-layer .cursor").count(), 2, "both carets are still carets");

// ── 9. The list keys the reference owns, in the real editor ─────────────────
// The unit suite scores these against the imported upstream scenarios; this one
// asks the questions only Monaco can answer: does the chord reach the command at
// all, does one keystroke undo as one step, does the caret land where the
// command said on a line that just changed shape.
await page.evaluate(() => window.__set("1. one\n2. two\n"));
await page.waitForTimeout(300);
await goTo("1. one", "end");
await page.keyboard.press("Enter");
await page.waitForTimeout(300);
const split = await buffer();
assert.match(split, /^1\. one\n2\. \n3\. two$/m, `Enter continues the list and the items below renumber: ${JSON.stringify(split)}`);
// One undo step for the split and the renumbering together.
await press("CMD+z");
await page.waitForTimeout(250);
assert.equal(await buffer(), "1. one\n2. two\n", "the Enter, the new item and the renumbering undo as one move");
await page.evaluate(() => window.__set("1. one\n2. two\n   1. inner\n"));
await page.waitForTimeout(300);
// Tab on an item's marker indents it by the parent's unit and renumbers it.
await goTo("2. two", "start");
await page.keyboard.press("Tab");
await page.waitForTimeout(300);
const indented = await buffer();
assert.match(indented, /^1\. one\n   1\. two\n   2\. inner$/m, `Tab nests the item and the list under it counts again: ${JSON.stringify(indented)}`);
await page.keyboard.press("Shift+Tab");
await page.waitForTimeout(300);
assert.match(await buffer(), /^2\. two$/m, "Shift+Tab brings it back out");
// Cmd+Enter: an item below the current one, without moving the caret's line.
await goTo("1. one", "start");
await press("CMD+Enter");
await page.waitForTimeout(300);
const below = await buffer();
assert.match(below, /^1\. one\n2\. \n3\. two/m, `Cmd+Enter inserts an item below and the list renumbers: ${JSON.stringify(below)}`);
// Moving an item and renumbering. The command runs by id, on purpose: the chord
// `alt+up` is the editor's own move (and the autocomplete list's navigation), which
// the app cannot take over from a popup — see the comment in commands.ts. Measured
// here, the plain chord moves the line and leaves the numbers, exactly as VS Code
// and the reference do; the app's command is the one that renumbers.
assert.ok(await page.evaluate(() => window.__has("pi.markdown.list.moveLineUp")), "the move command is registered");
await page.evaluate(() => window.__set("1. one\n2. two\n"));
await page.waitForTimeout(300);
await goTo("2. two", "start");
await page.keyboard.press("Alt+ArrowUp");
await page.waitForTimeout(300);
assert.equal(await buffer(), "2. two\n1. one\n", "the editor's own Alt+Up moves the line and keeps the numbers it moved");
await page.evaluate(() => window.__set("1. one\n2. two\n"));
await page.waitForTimeout(200);
await goTo("2. two", "start");
await page.evaluate(() => window.__run("pi.markdown.list.moveLineUp"));
await page.waitForTimeout(300);
const moved = await buffer();
assert.match(moved, /^1\. two\n2\. one$/m, `the app's move command renumbers as it moves: ${JSON.stringify(moved)}`);
// Backspace at the marker boundary — the caret right after "- " — turns the item
// into text and leaves it in its column. One column further in and the reference's
// anchored `^([-+*]|[0-9]+[.)]) $` boundary is not met, so the editor deletes.
await page.evaluate(() => window.__set("- one\n"));
await page.waitForTimeout(300);
await goTo("- one", "start");
await page.keyboard.press("ArrowRight");
await page.keyboard.press("ArrowRight");
await page.keyboard.press("Backspace");
await page.waitForTimeout(250);
assert.equal(await buffer(), "  one\n", "Backspace at the marker leaves the text where it was");
// Two spaces after the marker: the reference's boundary is a marker and exactly one
// space, so this caret is not on it — the editor deletes a space and the list keeps
// its shape.
await page.evaluate(() => window.__set("-  one\n"));
await page.waitForTimeout(300);
await goTo("-  one", "start");
await page.keyboard.press("ArrowRight");
await page.keyboard.press("ArrowRight");
await page.keyboard.press("ArrowRight");
await page.keyboard.press("Backspace");
await page.waitForTimeout(250);
assert.equal(await buffer(), "- one\n", "off the boundary, Backspace is the editor's own delete");

// ── 10. The feature is off means the keys are not registered ──────────────────
await page.evaluate(() => {
  window.localStorage.setItem("pi-web:markdown-editing", JSON.stringify({ enabled: false }));
  window.dispatchEvent(new Event("pi-web:markdown-settings-changed"));
});
await page.waitForTimeout(400);
assert.equal(await page.locator(".markdown-menu-button").count(), 0, "the master switch takes the menu away");
await page.evaluate(() => window.__set("- one\n"));
await page.waitForTimeout(300);
await goTo("- one", "end");
await page.keyboard.press("Enter");
await page.keyboard.type("two");
await page.waitForTimeout(300);
assert.match(await buffer(), /- one\ntwo/, "Enter is the editor's newline again");
await page.evaluate(() => {
  window.localStorage.removeItem("pi-web:markdown-editing");
  window.dispatchEvent(new Event("pi-web:markdown-settings-changed"));
});
await page.waitForTimeout(400);
assert.ok((await page.locator(".markdown-menu-button").count()) > 0, "and the switch back on puts the menu back");

console.log("Markdown All in One: keys, buttons, paste, TOC, table, the list keys the reference owns, notices, two carets in one word and the switches, in the editor.");
await browser.close();
server.close();

await browser.close();
server.close();
