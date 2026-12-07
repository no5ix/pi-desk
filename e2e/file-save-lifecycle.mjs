import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";

/**
 * The Save of a document the disk does not know, measured in a browser.
 *
 * Three documents, three promises:
 *
 *  - a scratch buffer (`Untitled-1`): Ctrl+S asks the shell for a place, exactly
 *    once per press, and the buffer never touches the files API — a pathless
 *    document has no file to write, and a Save that answers nothing is the report
 *    this pins;
 *  - a file picked from the browser's sheet, with a handle this page holds: the row
 *    says "Save", because the write lands on that file;
 *  - a workspace file: typing marks it, the auto-save writes the bytes, and the row
 *    offers no saver.
 *
 * The last pass flips Settings › Editor › Auto save with the page already running:
 * the machine is asked at the decision, so the flip takes the next keystroke — typing
 * writes nothing, the mark stays, and the row's Save (Cmd+S, the same door) writes
 * what had been sitting unsaved. A switch that shut the press with the timer would
 * strand a reader who turned the machine off and still wanted their file written.
 *
 * The words are the point as much as the calls are. A control labelled "Save As"
 * that overwrites the open file, and a control labelled "Save" that opens a panel
 * for a copy, both teach the reader not to press them.
 *
 * What this page cannot drive: the keybinding *inside* Monaco. `editor.addCommand`
 * is inert in a bundle of this size (Ctrl+F, bound the same way, answers nothing
 * here), so the gesture is pressed on the viewer's own row — the reader outside the
 * buffer — and the editor's own save is asserted by the routing the viewer passes
 * into it (`onSave`), by the component's unit tests, and in the running app by
 * `e2e/file-editor.mjs`.
 */
const out = "test-results/file-save-lifecycle";
await mkdir(out, { recursive: true });
await build({
  bundle: true,
  platform: "browser",
  format: "iife",
  jsx: "automatic",
  alias: { "@": process.cwd() },
  define: { "process.env.NODE_ENV": process.env.E2E_DEV ? '"development"' : '"production"' },
  loader: { ".css": "text", ".svg": "dataurl", ".ttf": "base64", ".woff2": "base64", ".woff": "base64" },
  entryPoints: ["e2e/file-save-lifecycle.fixture.jsx"],
  outfile: `${out}/fixture.js`,
  logLevel: "warning",
});

const css = (await Promise.all(["app/globals.css", "app/settings.css", "app/native-theme.css"]
  .map((path) => readFile(path, "utf8")))).map((text) => text.replace(/^@import[^;]*;/gm, "")).join("\n");
const bundle = await readFile(`${out}/fixture.js`);

const server = createServer((req, res) => {
  if (req.url.startsWith("/fixture.js")) {
    res.setHeader("Content-Type", "text/javascript");
    res.end(bundle);
    return;
  }
  if (req.url.startsWith("/styles.css")) {
    res.setHeader("Content-Type", "text/css");
    res.end(css);
    return;
  }
  res.setHeader("Content-Type", "text/html");
  res.end(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/styles.css"></head>
<body style="margin:0;background:var(--bg)"><div id="root"></div><script src="/fixture.js"></script></body></html>`);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${server.address().port}/`;

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 900, height: 1360 } });
const page = await context.newPage();
const pageErrors = [];
page.on("pageerror", (error) => pageErrors.push(String(error?.stack ?? error?.message ?? error)));

const panel = (kind) => page.locator(`[data-panel="${kind}"]`);
// The saver is an icon chip (2026-12, by request), so the words it must carry are its
// accessible name and tooltip: the same rule every other header chip follows, and the
// same rule the test exists to pin — the label has to say what the press does.
const saverLabel = (kind) => panel(kind).locator(".file-viewer-save-button").first().getAttribute("aria-label");
const writes = () => page.evaluate(() => window.__writes.slice());
const saveAsCalls = () => page.evaluate(() => window.__saveAsCalls.slice());

/** Put the caret in a panel's editor, the way a reader does: a click in the text. */
async function focusEditor(kind) {
  const editor = panel(kind).locator(".monaco-editor .view-lines").first();
  await editor.click({ position: { x: 40, y: 8 } });
  await page.waitForTimeout(150);
}

/**
 * Ctrl+S pressed inside the viewer, outside the buffer: the reader with the caret in
 * the read view, the toolbar, or nowhere in particular. A synthetic keydown on the
 * viewer's own element is that event — a real click on the row would press whatever
 * control is under the pointer, and a click on a control is a different gesture.
 */
async function pressSaveInViewersRow(kind) {
  await panel(kind).locator(".file-viewer-shell").first()
    .evaluate((element) => element.dispatchEvent(
      new KeyboardEvent("keydown", { key: "s", code: "KeyS", keyCode: 83, ctrlKey: true, bubbles: true, cancelable: true }),
    ));
  await page.waitForTimeout(300);
}

try {
  await page.goto(`${url}/`, { waitUntil: "domcontentloaded" });
  await panel("scratch").locator(".monaco-editor").first().waitFor({ timeout: 15000 });
  await panel("file").locator(".monaco-editor").first().waitFor({ timeout: 15000 });

  // ── 1. the words on the controls ───────────────────────────────────────────
  assert.equal((await saverLabel("scratch"))?.trim(), "Save As…",
    "a scratch buffer's write picks a place, and says so");
  assert.equal((await saverLabel("handle"))?.trim(), "Save",
    "a file the browser gave a handle for writes that file; the row does not call it a copy");
  assert.equal(await panel("file").locator(".file-editor-status .file-viewer-mode-button, .file-viewer-save-button").count(), 0,
    "a file with a path offers no saver: it saves itself");

  // ── 2. the gesture, on the buffer with no name ─────────────────────────────
  // One press, one ask — and only of the document the press belongs to. The gesture
  // used to be a capture listener on `window`, mounted by every viewer the panel
  // keeps mounted: Ctrl+S in one file saved every open file and opened the OS panel
  // for every scratch buffer in the strip.
  await pressSaveInViewersRow("scratch");
  assert.deepEqual(await saveAsCalls(), ["scratch"], "the press asked the shell for a place, once, in this document only");
  const afterFirstSave = await writes();
  assert.equal(afterFirstSave.length, 0,
    "and the pathless buffer never reached the files API: there is no file to write");

  // A second press is a second ask, not a queue, and not a silent nothing.
  await pressSaveInViewersRow("scratch");
  assert.deepEqual(await saveAsCalls(), ["scratch", "scratch"], "the gesture answers every press");

  // The browser-picked file's Save is the same door, and the shell's answer differs.
  await pressSaveInViewersRow("handle");
  assert.deepEqual(await saveAsCalls(), ["scratch", "scratch", "handle"],
    "the picked file's Save goes through the shell, which knows the handle — and asking it did not ask the scratch buffer again");

  // ── 3. typing in the buffer asks for no write behind the reader's back ─────
  await focusEditor("scratch");
  await page.keyboard.type(" written by hand");
  await page.waitForTimeout(1600);
  const afterTyping = await writes();
  assert.equal(afterTyping.length, 0, "a scratch buffer is never auto-saved to a path it does not have");

  // ── 4. the file with a path: the mark, then the write ──────────────────────
  await focusEditor("file");
  await page.keyboard.press("End");
  await page.keyboard.type("\nexport const typed = 2;");
  await page.waitForTimeout(2200);
  const fileWrites = await writes();
  assert.ok(fileWrites.length >= 1, `the workspace file was written (${fileWrites.length})`);
  const last = fileWrites[fileWrites.length - 1];
  assert.match(last.content, /export const typed = 2;/, "the write carried the typed bytes");
  assert.equal(last.path, "/api/files/repo/app/a.ts", "and it went to the file's own path");

  // ── 5. Settings › Editor › Auto save, flipped with the app running ─────────
  // The switch is the reader's own "don't write behind my back", and it must be
  // exact on both sides: it shuts the writes the machine starts by itself — the
  // quiet-period timer, the follow-up a write leaves behind — and it never shuts a
  // save the reader asked for. The pref is written mid-run, because the machine is
  // asked at the decision: a flip in Settings takes the next keystroke, with nothing
  // remounted. And the mark stays, because a file that is not on disk must say so.
  await page.evaluate(() => window.__setAutoSave(false));
  const beforeSwitch = (await writes()).length;
  await focusEditor("file");
  await page.keyboard.press("End");
  await page.keyboard.type("\nexport const unsaved = 1;");
  await page.waitForTimeout(2200);
  assert.equal((await writes()).length, beforeSwitch, "with auto save off, typing writes nothing by itself");
  assert.equal(await panel("file").getAttribute("data-dirty"), "true",
    "and the buffer says unsaved: the mark is how the reader learns the disk is behind");

  // The row gained its saver. The reason it had none was the machine's rhythm — "it
  // saves a second after the typing stops, so there is no Save button to press" — and
  // the switch turned that rhythm off, so a file with a path and unsaved words needs
  // the door in front of the reader, named for what the press does.
  // The door is an icon at the row's leading edge, before the Markdown commands: this
  // header is the row's icon family, and the word is the chip's name, not its paint.
  const saver = panel("file").locator(".file-viewer-save-button").first();
  assert.equal((await saver.getAttribute("aria-label"))?.trim(), "Save",
    "the row offers a file with a path a saver once the machine is off, named Save, not Save As");
  await saver.click();
  await page.waitForTimeout(500);
  const afterClick = await writes();
  assert.ok(afterClick.length > beforeSwitch, "the press wrote the file: the switch never shuts a save the reader asked for");
  assert.match(afterClick[afterClick.length - 1].content, /export const unsaved = 1;/,
    "and it wrote the bytes that had been sitting unsaved");
  assert.equal(await panel("file").getAttribute("data-dirty"), "false", "the mark left with the write");
  await page.waitForTimeout(1600);
  assert.equal((await writes()).length, afterClick.length, "and the save's own follow-up is quiet: nothing writes itself");

  // ── 6. back on, in the same running page ─────────────────────────────────
  // The pref is read at the decision, not captured at mount: this is the whole point
  // of a switch a reader flips while working, and a machine that needed a remount to
  // notice would leave the next ten minutes of typing unsaved.
  await page.evaluate(() => window.__setAutoSave(true));
  await page.waitForTimeout(400);
  assert.equal(await panel("file").locator(".file-editor-status .file-viewer-mode-button, .file-viewer-save-button").count(), 0,
    "the row is silent again: a file that saves itself has no saver to offer");
  await focusEditor("file");
  await page.keyboard.press("End");
  await page.keyboard.type("\nexport const auto = 3;");
  await page.waitForTimeout(2200);
  assert.ok((await writes()).length > afterClick.length, "the machine writes by itself again, on the next keystroke");
  assert.match((await writes()).at(-1)?.content ?? "", /export const auto = 3;/);

  // ── 7. the gesture, on the row, with the machine running ────────────────
  // Ctrl+S with the caret outside the buffer is the reader who reaches for the row.
  // For a file with a path it must write, and write *now*: a press is a demand, not a
  // quiet period. This is the door a reader uses when they will not wait the second.
  const beforeGesture = (await writes()).length;
  await focusEditor("file");
  await page.keyboard.press("End");
  await page.keyboard.type("\nexport const pressed = 4;");
  await pressSaveInViewersRow("file");
  const afterGesture = await writes();
  assert.ok(afterGesture.length > beforeGesture, "Ctrl+S on the row wrote the file with a path, without waiting for the quiet period");
  assert.match(afterGesture[afterGesture.length - 1].content, /export const pressed = 4;/);

  const fatal = pageErrors.filter((text) => !/favicon|ResizeObserver/.test(text));
  assert.deepEqual(fatal, [], "no page errors across three documents and four gestures");

  console.log("PASS: the Save of a scratch buffer, a browser-picked file, a file with a path, and the auto save switch");
} finally {
  await browser.close();
  server.close();
}
