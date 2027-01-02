import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";

/**
 * The header's word-wrap button, in the `Edit` tab, in a real Monaco.
 *
 * The regression this pins: the button reported a change in `Edit`, but Monaco's
 * text did not wrap. The Edit tab is Monaco, and Monaco was handed the tab's toggle at
 * creation and then had the Settings record written over it a tick later by the
 * editor registry — the record's `editor.wordWrap: "off"` winning, silently, every
 * time. So this measures the editor's own painted rows, not a class name.
 *
 * The signal: a long line paints as ONE `.view-line` row that overflows the
 * editor's box when wrapping is off, and as SEVERAL rows none wider than the box
 * when it is on. The button's `aria-pressed` is read alongside, because a control
 * that lights up while the text stays put is the same report in the other direction.
 * Each gesture is read until the rows agree with the button, inside a deadline —
 * Monaco repaints a frame behind React, and a reading taken in the click's own tick
 * sees the gesture half-applied.
 *
 * The fixture (e2e/editor-word-wrap.fixture.jsx) mounts the app's own FileViewer,
 * in a 520px panel, over a served Markdown file: the prose the viewer wraps by
 * default, and the header's real labels. The second pass loads the same fixture with
 * `?record=on` — a Settings › Editor record of `editor.wordWrap: "on"` — because a
 * toggle that outranks the record in only one direction is a button whose other half
 * does nothing.
 *
 * Standalone, like the other editor harnesses: `node e2e/editor-word-wrap.mjs`.
 */
const out = "test-results/editor-word-wrap";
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
  entryPoints: ["e2e/editor-word-wrap.fixture.jsx"],
  outdir: out,
  entryNames: "fixture",
  chunkNames: "chunks/[name]-[hash]",
  assetNames: "assets/[name]-[hash]",
});

const css = (await Promise.all(["app/globals.css", "app/settings.css", "app/native-theme.css"]
  .map((path) => readFile(path, "utf8")))).map((text) => text.replace(/^@import[^;]*;/gm, "")).join("\n");

const MIME = { ".js": "text/javascript", ".css": "text/css", ".ttf": "font/ttf", ".woff2": "font/woff2", ".woff": "font/woff2", ".svg": "image/svg+xml" };
const server = createServer(async (req, res) => {
  // Everything the bundle asks for beside itself (Monaco's worker chunks, the icon
  // font) comes from the build output, so the editor starts as it does in the app.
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
const page = await browser.newPage({ viewport: { width: 900, height: 800 } });
page.on("pageerror", (error) => {
  if (!(error instanceof Error)) return;
  const message = error.stack ?? error.message ?? "";
  if (!message.trim() || /Failed to load (online|font)/.test(message)) return;
  throw error;
});

/**
 * The editor's own box, the rows it painted, and the button's state.
 *
 * `paragraphRows` counts the rows of one long paragraph: from the row it starts on
 * to the row the next paragraph starts on. One row is no wrapping; several is
 * wrapping, and it is the count a reader sees.
 */
const measure = async () => {
  await page.waitForFunction(() => document.querySelectorAll(".view-line").length > 4, null, { timeout: 15_000 });
  return page.evaluate(() => {
    const monaco = document.querySelector(".monaco-editor");
    const rows = [...document.querySelectorAll(".view-line")].map((line) => ({
      width: Math.round(line.getBoundingClientRect().width),
      text: (line.textContent ?? "").replace(/\u00a0/g, " "),
    }));
    const start = rows.findIndex((row) => /^Paragraph 3 is /.test(row.text));
    const next = rows.findIndex((row) => /^Paragraph 4 is /.test(row.text));
    const wrapButton = document.querySelector('button[aria-label*="word wrap"]');
    // The header's one File Mode button names the view it shows in `data-mode`; the four
    // tabs are a menu under it now, so the view is read off the button, not off a lit tab.
    const modeButton = document.querySelector('.file-viewer-mode-switch > .file-viewer-mode-menu');
    return {
      mode: modeButton?.getAttribute("data-mode") ?? "",
      pressed: wrapButton?.getAttribute("aria-pressed") ?? null,
      label: wrapButton?.getAttribute("aria-label") ?? null,
      editorWidth: monaco ? Math.round(monaco.getBoundingClientRect().width) : 0,
      rows: rows.length,
      widestRow: rows.length ? Math.max(...rows.map((row) => row.width)) : 0,
      paragraphRows: start >= 0 && next > start ? next - start : null,
    };
  });
};

const wrapped = (box) => box.widestRow <= box.editorWidth + 8;

/**
 * Read the editor until the painted rows agree with the button, up to a deadline.
 *
 * The button's state is React and lands in the same tick as the click; Monaco's
 * repaint of every row is its own work, a frame or more behind. A harness that reads
 * the rows immediately therefore sees the gesture half-applied, and an assertion
 * written against that reading fails on the harness, not on the app. The deadline is
 * the point: a toggle that never settles is a real bug, and this still fails it.
 */
const settle = async (wantPressed, timeoutMs = 4_000) => {
  const started = Date.now();
  let box = null;
  while (Date.now() - started < timeoutMs) {
    box = await measure();
    if (box.pressed === wantPressed && wrapped(box) === (wantPressed === "true")) {
      return { ...box, settledMs: Date.now() - started };
    }
    await page.waitForTimeout(120);
  }
  return { ...box, settledMs: Date.now() - started };
};

await page.goto(`${base}/?mode=edit`, { waitUntil: "domcontentloaded" });
await page.waitForSelector(".monaco-editor", { timeout: 30_000 });

// ---------------------------------------------------------------- the Edit tab, opened
const opened = await settle("true");
assert.equal(opened.mode, "edit", "the viewer is in the Edit view, where Monaco owns the text");
assert.ok(opened.editorWidth > 300, `the editor took the panel's width (${opened.editorWidth}px)`);
assert.ok(opened.pressed !== null, "the header carries the word-wrap button in the Edit tab, not only in another view");
assert.equal(opened.pressed, "true", "prose opens wrapped, and the button says so");
assert.ok(wrapped(opened), `opened wrapped: no painted row wider than the editor (${opened.widestRow} vs ${opened.editorWidth})`);
assert.ok((opened.paragraphRows ?? 0) > 1, `the long paragraph painted as ${opened.paragraphRows} rows`);

// ------------------------------------------------- the reader's gesture, off and on
const wrapButton = page.locator('button[aria-label*="word wrap"]');
await wrapButton.click();
const off = await settle("false");
assert.equal(off.pressed, "false", "the button reports the state it moved to");
assert.ok(!wrapped(off), `wrapping is off within ${off.settledMs}ms: a long line is one row overflowing the box (${off.widestRow} vs ${off.editorWidth})`);
assert.equal(off.paragraphRows, 1, "the long paragraph is one row again");

await wrapButton.click();
const on = await settle("true");
assert.equal(on.pressed, "true", "and back on");
assert.ok(wrapped(on), `wrapping is back on within ${on.settledMs}ms (${on.widestRow} vs ${on.editorWidth})`);
assert.ok((on.paragraphRows ?? 0) > 1, `the long paragraph is ${on.paragraphRows} rows again`);

// --------------------------------------- the record that insists on wrapping
/**
 * The same gestures over a Settings › Editor record of `editor.wordWrap: "on"`.
 *
 * The record is a layer *under* the tab's toggle, and the toggle has to outrank it in
 * both directions. The `off` gesture used to write nothing and hand the record its value
 * back, so with the record asking for wrap the text stayed wrapped on every click: the
 * button's light moved and the prose did not, which is the reader's "the wrap button
 * didn't work" in the `Edit` tab. The removed read-only renderer used CSS wrapping; this test now focuses only on
 * the editor, where the persisted setting and the tab-level choice must agree.
 */
await page.goto(`${base}/?mode=edit&record=on`, { waitUntil: "domcontentloaded" });
await page.waitForSelector(".monaco-editor", { timeout: 30_000 });

const forced = await settle("true");
assert.equal(forced.mode, "edit", "the viewer is in the Edit view over the wrapping record");
assert.equal(forced.pressed, "true", "the button opens pressed on prose");
assert.ok(wrapped(forced), `the record's wrap is applied at the opening (${forced.widestRow} vs ${forced.editorWidth})`);
assert.ok((forced.paragraphRows ?? 0) > 1, `the long paragraph opens as ${forced.paragraphRows} rows`);

await wrapButton.click();
const untoggled = await settle("false");
assert.equal(untoggled.pressed, "false", "the button moved to off");
assert.ok(!wrapped(untoggled), `the tab's off outranks a record of "on" within ${untoggled.settledMs}ms: a long line is one row overflowing the box (${untoggled.widestRow} vs ${untoggled.editorWidth})`);
assert.equal(untoggled.paragraphRows, 1, "the long paragraph is one row again, over a record that wants it wrapped");

await wrapButton.click();
const retoggled = await settle("true");
assert.equal(retoggled.pressed, "true", "and back on");
assert.ok(wrapped(retoggled), `wrapping returns within ${retoggled.settledMs}ms (${retoggled.widestRow} vs ${retoggled.editorWidth})`);
assert.ok((retoggled.paragraphRows ?? 0) > 1, `the long paragraph is ${retoggled.paragraphRows} rows again`);

await browser.close();
server.close();
console.log("Editor: the header's word-wrap button wraps the Edit tab's Monaco text off and on — over the record's default and over a record that sets editor.wordWrap: on — and the button's state matches the text.");
