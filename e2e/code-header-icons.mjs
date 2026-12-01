import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";

/**
 * The fenced block's two header controls, in a browser.
 *
 * The ask (2026-12, with a screenshot of a ```text fence): the strip's "No wrap" and
 * "Copy" chips become glyphs, and the copy answers a click with a check mark for one
 * second. Words do not disappear from the app for free: an icon-only control must
 * carry its name on the button, so every reading here takes `aria-label` and `title`
 * beside the glyph that is drawn.
 *
 * The signals, measured and not asserted from the source:
 *  - neither button has text, and each draws one svg in a box as wide as it is tall
 *    (a glyph in a word-shaped pill is the report this pins shut);
 *  - the wrap control names both of its states and its `aria-pressed` moves with the
 *    body's `is-wrapped` class, so the glyph is a control and not a decoration;
 *  - a copy swaps the sheet glyph for the check (`polyline points="20 6 9 17 4 12"`,
 *    the shape the message row's copy uses), keeps it for half a second, and the copy
 *    glyph is back inside the second and a half.
 *
 * The fixture (e2e/code-header-icons.fixture.jsx) mounts the app's own `CodeBlock` —
 * the fenced block the chat renders — in the dark theme.
 *
 * Standalone, like the other harnesses: `node e2e/code-header-icons.mjs`.
 */
const out = "test-results/code-header-icons";
await mkdir(out, { recursive: true });
await build({
  bundle: true,
  platform: "browser",
  format: "esm",
  jsx: "automatic",
  alias: { "@": process.cwd() },
  define: { "process.env.NODE_ENV": '"production"' },
  loader: { ".ttf": "base64", ".woff2": "base64", ".woff": "base64", ".svg": "dataurl" },
  logLevel: "warning",
  entryPoints: ["e2e/code-header-icons.fixture.jsx"],
  outdir: out,
  entryNames: "fixture",
  chunkNames: "chunks/[name]-[hash]",
  assetNames: "assets/[name]-[hash]",
});

const css = (await Promise.all(["app/globals.css", "app/settings.css", "app/native-theme.css"]
  .map((path) => readFile(path, "utf8")))).map((text) => text.replace(/^@import[^;]*;/gm, "")).join("\n");

const MIME = { ".js": "text/javascript", ".css": "text/css", ".ttf": "font/ttf", ".woff2": "font/woff2", ".woff": "font/woff2", ".svg": "image/svg+xml" };
const server = createServer(async (req, res) => {
  const wanted = decodeURIComponent((req.url ?? "").split("?")[0]);
  if (wanted.startsWith("/styles.css")) {
    res.setHeader("Content-Type", "text/css");
    res.end(css);
    return;
  }
  if (wanted === "/" || wanted.startsWith("/index")) {
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/styles.css"></head>
<body style="margin:0;background:var(--bg)"><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>`);
    return;
  }
  const file = wanted.includes("..") ? "" : wanted.replace(/^\//, "");
  try {
    const body = await readFile(`${out}/${file}`);
    res.setHeader("Content-Type", MIME[`.${file.split(".").pop()}`] ?? "application/octet-stream");
    res.end(body);
  } catch {
    res.statusCode = 404;
    res.end();
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 900, height: 700 } });
await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: base });
const page = await context.newPage();
page.on("pageerror", (error) => {
  if (!(error instanceof Error)) return;
  const message = error.stack ?? error.message ?? "";
  if (!message.trim() || /Failed to load (online|font)/.test(message)) return;
  throw error;
});

/** The strip as the reader sees it: the words on the buttons, the glyphs drawn, the boxes. */
const readHeader = () => page.evaluate(() => {
  const header = document.querySelector(".markdown-code-header");
  const box = (button) => {
    const rect = button.getBoundingClientRect();
    return { width: Math.round(rect.width), height: Math.round(rect.height) };
  };
  const buttons = [...header.querySelectorAll("button.markdown-code-action")].map((button) => ({
    text: (button.textContent ?? "").trim(),
    label: button.getAttribute("aria-label"),
    title: button.getAttribute("title"),
    pressed: button.getAttribute("aria-pressed"),
    svgs: button.querySelectorAll("svg").length,
    check: Boolean(button.querySelector('svg polyline[points="20 6 9 17 4 12"]')),
    sheets: Boolean(button.querySelector("svg rect")),
    ...box(button),
  }));
  return {
    lang: (header.querySelector(".markdown-code-lang")?.textContent ?? "").trim(),
    buttons,
    wrapped: document.querySelector(".markdown-code-body")?.classList.contains("is-wrapped") ?? null,
  };
});

await page.goto(`${base}/`, { waitUntil: "networkidle" });
await page.waitForFunction(() => document.querySelectorAll(".markdown-code-header button.markdown-code-action").length === 2, null, { timeout: 15_000 });

const atRest = await readHeader();
assert.equal(atRest.lang, "text", "the fence still names its language");
assert.equal(atRest.buttons.length, 2, "the header has the two controls");
const [wrap, copy] = atRest.buttons;
for (const [name, button] of [["wrap", wrap], ["copy", copy]]) {
  assert.equal(button.text, "", `the ${name} control carries no words in the strip`);
  assert.equal(button.svgs, 1, `the ${name} control draws one glyph`);
  assert.ok(Math.abs(button.width - button.height) <= 1, `the ${name} glyph sits in a square box, not a word-shaped pill (${button.width}×${button.height})`);
  assert.ok(button.label && button.title, `the ${name} glyph is named: aria-label and tooltip`);
}
assert.equal(wrap.pressed, "true", "wrapping is on at rest, as pi's TUI shows a fence (C10)");
assert.equal(wrap.label, "No wrap", "and the glyph offers to turn it off");
assert.equal(copy.label, "Copy", "the second glyph is the copy");
assert.ok(copy.sheets && !copy.check, "at rest it is the two sheets, not the check");

// The glyph is a control: the wrap gesture moves the body, and the name follows the state.
await page.click('.markdown-code-header button[aria-label="No wrap"]');
await page.waitForFunction(() => document.querySelector('.markdown-code-header button[aria-label="Wrap"]'), null, { timeout: 4_000 });
const off = await readHeader();
assert.equal(off.buttons[0].pressed, "false", "the wrap glyph is released");
assert.equal(off.buttons[0].label, "Wrap", "and now it offers to put wrapping back");
assert.equal(off.wrapped, false, "the block's long lines stopped wrapping");
await page.click('.markdown-code-header button[aria-label="Wrap"]');
await page.waitForFunction(() => document.querySelector(".markdown-code-body.is-wrapped"), null, { timeout: 4_000 });

// The copy: the check for a second. Clipboard writes are headless-hostile in some
// sandboxes, so the read is on the control's own answer, and it waits for the news.
const clicked = Date.now();
await page.click('.markdown-code-header button[aria-label="Copy"]');
await page.waitForFunction(() => Boolean(document.querySelector('.markdown-code-header button svg polyline[points="20 6 9 17 4 12"]')), null, { timeout: 4_000 });
const during = await readHeader();
assert.ok(during.buttons[1].check, "the copy glyph became the check mark");
assert.ok(!during.buttons[1].sheets, "and the sheets are gone, not stacked under it");
assert.equal(during.buttons[1].title, "Copied", "the tooltip says the word the glyph draws");
assert.ok(Date.now() - clicked < 900, `the check lands in the click's own moment (${Date.now() - clicked}ms) — a copy that confirms a second late confirms nothing`);

await page.waitForTimeout(500);
const half = await readHeader();
assert.ok(half.buttons[1].check, "the check is still there half a second in — the reader's eye is on the strip");

await page.waitForFunction(() => Boolean(document.querySelector('.markdown-code-header button svg rect')), null, { timeout: 2_600 });
const back = await readHeader();
const held = Date.now() - clicked;
assert.ok(back.buttons[1].sheets && !back.buttons[1].check, "the copy glyph is back");
assert.equal(back.buttons[1].title, "Copy", "and the tooltip is the copy again");
assert.ok(held > 900 && held < 2_400, `the check was held for a second, no longer (${held}ms)`);

await browser.close();
server.close();
console.log("Code header: both controls are named glyphs in square boxes, wrap moves the block, copy answers with a check for one second.");
