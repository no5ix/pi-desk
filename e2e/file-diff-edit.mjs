import assert from "node:assert/strict";
import { build } from "esbuild";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";

/**
 * The Diff tab you can type in.
 *
 * The report: open a file in the `Diff` view mode, and the file cannot be edited —
 * not by typing, not by Cmd/S+S, not by auto save — while the pane's **right column
 * is the file itself** (the working tree's bytes). The reader came to the diff to read
 * a change and could not fix it where it was written.
 *
 * What this measures, in the real `FileViewer` over the app's own stylesheet, with a
 * disk the page owns:
 *
 *  1. the right column takes keystrokes and the left one never does;
 *  2. a keystroke in the right column reaches the file: auto save writes the typed
 *     bytes to the disk this page serves, and the tab's unsaved mark lights and clears;
 *  3. the pair is **not** rebuilt under the typing hand — the pair's own URI (the
 *     address names the pair), the caret's column and the left column's text are read
 *     across the keystrokes, because a swap takes the caret, the selection and the
 *     undo stack away in the middle of a word;
 *  4. the baseline is stable: the left column keeps HEAD's copy from the first
 *     keystroke through the save, so the diff does not change shape under the hand
 *     that is editing it;
 *  5. Cmd/S+S writes the buffer with auto save switched off, and the header's Save
 *     chip is on the row to press;
 *  6. undo in the right column gives the file back, and the machine writes that too;
 *  7. a **commit** tab's pair is history: neither column is a buffer, so both are closed;
 *  8. a comparison (`a ↔ b`) stays a reading view: its columns belong to no buffer,
 *     so its right column is closed;
 *  9. a keystroke that takes the file's tail away keeps the pane: the change gutter renders
 *     the change list the worker computed for the **old** text, and the pair's documents
 *     answer a line the file has given up with its last line. This runs on a **development**
 *     bundle of the same fixture, because a production build files the throw as an observable
 *     constraint and the crash the reader reported only surfaces in development.
 */

const out = "test-results/e2e-file-diff-edit";

await build({
  bundle: true,
  platform: "browser",
  format: "esm",
  jsx: "automatic",
  alias: { "@": process.cwd() },
  define: { "process.env.NODE_ENV": '"production"' },
  loader: { ".ttf": "base64", ".woff2": "base64", ".woff": "dataurl", ".svg": "dataurl" },
  logLevel: "warning",
  entryPoints: ["e2e/file-diff-edit.fixture.jsx"],
  outdir: out,
  entryNames: "fixture",
  chunkNames: "chunks/[name]-[hash]",
  assetNames: "assets/[name]-[hash]",
});

/**
 * The same fixture in a **development** bundle of Monaco.
 *
 * The observable scheduler that runs the change gutter catches a computation that
 * throws and files it as a constraint in a production build, and lets it out of the
 * render loop in a development one. The report came from the app's dev server — the
 * development page, with the crash overlay over the diff — so the delete scenario
 * below runs against the build that shows the failure, and the fix is measured where
 * the reader met it.
 */
await build({
  bundle: true,
  platform: "browser",
  format: "esm",
  jsx: "automatic",
  alias: { "@": process.cwd() },
  define: { "process.env.NODE_ENV": '"development"' },
  loader: { ".ttf": "base64", ".woff2": "dataurl", ".woff": "dataurl", ".svg": "dataurl" },
  logLevel: "warning",
  entryPoints: ["e2e/file-diff-edit.fixture.jsx"],
  outdir: out,
  entryNames: "fixture-dev",
  chunkNames: "chunks-dev/[name]-[hash]",
  assetNames: "assets-dev/[name]-[hash]",
});

// Monaco computes the text diff in `editorWorkerService`. The app asks for its worker
// with `new URL("./editor-worker.js", import.meta.url)`, which webpack/Turbopack emit
// as a bundled worker; esbuild copies the source verbatim, so the harness bundles the
// same entry and answers the app's own request with it.
await build({
  bundle: true,
  platform: "browser",
  format: "esm",
  define: { "process.env.NODE_ENV": '"production"' },
  logLevel: "warning",
  entryPoints: ["components/editor-worker.js"],
  outfile: `${out}/editor-worker-bundle.js`,
});

const css = (await Promise.all(
  ["app/globals.css", "app/settings.css", "app/native-theme.css"].map((path) => readFile(path, "utf8")),
)).map((text) => text.replace(/^@import[^;]*;/gm, "")).join("\n");
const workerBundle = await readFile(`${out}/editor-worker-bundle.js`, "utf8");

const MIME = { ".js": "text/javascript", ".css": "text/css", ".ttf": "font/ttf", ".woff2": "font/woff2", ".svg": "image/svg+xml" };
const server = createServer(async (req, res) => {
  const wanted = req.url?.split("?")[0] ?? "";
  if (wanted === "/editor-worker.js" || /^\/assets\/editor-worker-/.test(wanted)) {
    res.setHeader("Content-Type", "text/javascript");
    res.end(workerBundle);
    return;
  }
  if (wanted.startsWith("/styles.css")) {
    res.setHeader("Content-Type", "text/css");
    res.end(css);
    return;
  }
  if (wanted.startsWith("/") && !wanted.includes("..")) {
    try {
      const file = await readFile(`${out}${wanted}`);
      res.setHeader("Content-Type", MIME[wanted.slice(wanted.lastIndexOf("."))] ?? "text/javascript");
      res.end(file);
      return;
    } catch {
      // fall through to the page
    }
  }
  const stem = wanted === "/dev" ? "fixture-dev" : "fixture";
  res.setHeader("Content-Type", "text/html");
  res.end(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/${stem}.css"><link rel="stylesheet" href="/styles.css"></head>
<body style="margin:0;background:var(--bg)"><div id="root"></div><script type="module" src="/${stem}.js"></script></body></html>`);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}/`;

// The app's own quiet period is 1000ms (`AUTO_SAVE_MS`); the budgets below are that
// number plus the round trip of a write and the read a clean save asks for.
const SAVE_BUDGET_MS = 6000;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
const failures = [];
const pageErrors = [];
page.on("console", (msg) => {
  if (msg.type() === "error" || msg.type() === "warning") console.log("PAGE-", msg.type(), msg.text().slice(0, 300));
});
page.on("pageerror", (error) => {
  const text = String(error?.stack ?? error?.message ?? error ?? "");
  if (text && text !== "Event") pageErrors.push(text);
});
/**
 * The harness's own noise, not the app's.
 *
 * esbuild's bundle of a partial Monaco leaves a diff widget in the service graph
 * `lib/editor/start-failure.ts` names: the widget asks for `IOutlineModelService`,
 * `ICodeLensCache`, `IInlayHintsCache` — contributions that a real build registers —
 * and the instantiation service throws in strict mode. `e2e/file-diff-large.mjs`
 * documents the same graph. Nothing in the app's diff path calls for them, so the run
 * refuses to fail on them and fails on everything else.
 */
const realPageErrors = () => pageErrors.filter((text) => !/depends on UNKNOWN service|InstantiationService has been disposed/.test(text));

function check(name, ok, detail) {
  if (!ok) failures.push(`${name}${detail ? `: ${detail}` : ""}`);
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

const state = () => page.evaluate(() => window.__diffState());

/** Put the caret in the Diff pane's right column, at the end of one of its lines. */
async function focusRightColumn(lineIndex = 2) {
  const box = await page.locator(".monaco-diff-editor .modified-in-monaco-diff-editor").first().boundingBox();
  assert.ok(box, "the Diff pane's right column is on screen");
  // The column's rows appear when the diff lands, and a beat of the re-render leaves
  // none on screen, so the row is waited for before the click is aimed at it.
  const rows = page.locator(".monaco-diff-editor .modified-in-monaco-diff-editor .view-line");
  await rows.first().waitFor({ state: "attached", timeout: 20000 });
  const lines = await rows.all();
  const target = lines[Math.min(lineIndex, lines.length - 1)];
  const lineBox = await target.boundingBox();
  assert.ok(lineBox, "the row has a box to click");
  await page.mouse.click(lineBox.x + lineBox.width - 2, lineBox.y + lineBox.height / 2);
  await page.keyboard.press("End");
}

await page.goto(base, { waitUntil: "domcontentloaded" });
const opened = await page
  .waitForFunction(() => {
    const current = window.__diffState?.();
    return Boolean(current) && current.modified.includes("as it lies on disk")
      && document.querySelectorAll(".view-line").length > 0;
  }, null, { timeout: 20000 })
  .then(() => true)
  .catch(() => false);
check("the Diff tab opened on the working tree's pair", opened);
const first = await state();
check("the pane paints two columns (the box is the panel, 900px)", first?.sideBySide, JSON.stringify(first?.sideBySide));

// 1. The two columns' standing, in the widget's own options.
check("the right column is the document: it takes keystrokes", first && first.modifiedReadOnly === false,
  `readOnly=${first?.modifiedReadOnly}`);
check("the left column stays a baseline: it never takes keystrokes", first && first.originalReadOnly === true,
  `readOnly=${first?.originalReadOnly}`);
check("the pane says what the right column is, before the reader types",
  (await page.evaluate(() => window.__notes())).some((note) => /right side is the file/i.test(note)),
  (await page.evaluate(() => window.__notes())).join(" | "));

// 2/3/4. A keystroke in the right column is a keystroke in the file.
const before = await state();
await focusRightColumn(2);
const caret = await state();
check("the caret is in the right column", (caret?.column ?? 0) > 1, JSON.stringify({ line: caret?.lineNumber, column: caret?.column }));
await page.keyboard.type(" TYPED IN THE DIFF", { delay: 12 });
const typed = await state();
check("the typed words are in the right column", typed?.modified.includes("TYPED IN THE DIFF"),
  JSON.stringify((typed?.modified ?? "").split("\n")[2]));
check("the caret stayed under the typing hand (the column moved with the text)",
  (typed?.column ?? 0) === (caret?.column ?? 0) + " TYPED IN THE DIFF".length,
  `from ${caret?.column} to ${typed?.column}`);
check("the pair was not rebuilt by the buffer's round trip (the address names the pair)",
  typed?.modifiedUri === before?.modifiedUri && typed?.originalUri === before?.originalUri,
  `${before?.modifiedUri} -> ${typed?.modifiedUri}`);
check("the left column is still HEAD's copy while the right one is being edited",
  typed?.original === before?.original,
  JSON.stringify({ before: before?.original?.slice(0, 24), after: typed?.original?.slice(0, 24) }));
check("the tab's unsaved mark lit while the buffer held the reader's words",
  (await page.evaluate(() => window.__dirty())) === "true");

const written = await page
  .waitForFunction(() => window.__writes().some((entry) => entry.content.includes("TYPED IN THE DIFF")), null, { timeout: SAVE_BUDGET_MS })
  .then(() => true)
  .catch(() => false);
check("auto save wrote the typed bytes to the file", written,
  (await page.evaluate(() => window.__writes().map((entry) => entry.content.slice(0, 40)))).join(" | "));
check("the disk is what the reader typed", (await page.evaluate(() => window.__disk())).includes("TYPED IN THE DIFF"));

const settled = await page
  .waitForFunction(() => window.__dirty() === "false", null, { timeout: SAVE_BUDGET_MS })
  .then(() => true)
  .catch(() => false);
check("the unsaved mark cleared when the write settled", settled);
const afterSave = await state();
check("the reader's words are still on screen when the write lands (no beat of the pre-write text)",
  (afterSave?.modified ?? "").includes("TYPED IN THE DIFF"),
  JSON.stringify((afterSave?.modified ?? "").split("\n")[2]));
check("the save did not rebuild the pair, so the caret and the undo stack survived",
  afterSave?.modifiedUri === before?.modifiedUri && afterSave?.original === before?.original,
  `${afterSave?.modifiedUri} / original unchanged: ${afterSave?.original === before?.original}`);

// 6. Undo in the right column is undo of the file, and the machine writes that too.
// The chord is `mod+z`, and `mod` is the platform's primary key: ⌘ on the Mac, Ctrl on
// Linux and Windows. The page's own platform decides the press, so the run measures the
// same gesture a reader makes on the machine they are on.
const primaryMod = await page.evaluate(() => (/Mac|iPhone|iPad|iPod/i.test(navigator.platform) ? "Meta" : "Control"));
const undoStart = await page.evaluate(() => window.__undoFacts());
let undone = false;
for (let press = 0; press < 12 && !undone; press += 1) {
  await page.keyboard.press(`${primaryMod}+z`);
  await page.waitForTimeout(150);
  undone = await page.evaluate(() => !window.__diffState()?.modified.includes("TYPED IN THE DIFF"));
}
const undoFacts = await page.evaluate(() => window.__undoFacts());
check("Cmd/Ctrl+Z in the right column gives the words back", undone,
  `before=${JSON.stringify(undoStart)} after=${JSON.stringify(undoFacts)}`);
const afterUndo = (await state())?.modified ?? "";
const rewritten = await page
  .waitForFunction((text) => window.__disk() === text, afterUndo, { timeout: SAVE_BUDGET_MS })
  .then(() => true)
  .catch(() => false);
check("the undo is saved too — the disk holds what the undo left", rewritten,
  `pane=${JSON.stringify(afterUndo.split("\n")[2])} disk=${JSON.stringify((await page.evaluate(() => window.__disk())).split("\n")[2])}`);

// The same gesture forward: the words come back, and the machine writes them again. The
// chord is `mod+shift+z`, and the app's answer is the pane's own redo.
let redone = false;
for (let press = 0; press < 12 && !redone; press += 1) {
  await page.keyboard.press(`${primaryMod}+Shift+z`);
  await page.waitForTimeout(150);
  redone = await page.evaluate(() => window.__diffState()?.modified.includes("TYPED IN THE DIFF") ?? false);
}
check("the redo gives the words back", redone,
  JSON.stringify((await state())?.modified.split("\n")[2]));
const afterRedo = (await state())?.modified ?? "";
const rewrittenBack = await page
  .waitForFunction((text) => window.__disk() === text, afterRedo, { timeout: SAVE_BUDGET_MS })
  .then(() => true)
  .catch(() => false);
check("and the redo is saved — the disk holds the words again", rewrittenBack,
  `pane=${JSON.stringify(afterRedo.split("\n")[2])} disk=${JSON.stringify((await page.evaluate(() => window.__disk())).split("\n")[2])}`);

// 5. Auto save off: the row carries the writing, and Cmd/S+S presses the same route.
await page.evaluate(() => window.__setAutoSave(false));
await page.waitForTimeout(250);
check("with auto save off, the row carries the Save chip",
  await page.evaluate(() => window.__saveChip()));
const writesBeforeGesture = (await page.evaluate(() => window.__writes())).length;
await focusRightColumn(4);
await page.keyboard.type(" SAVED BY CMD+S", { delay: 12 });
await page.waitForTimeout(1600);
const idleWrites = (await page.evaluate(() => window.__writes())).length;
const idleFacts = await page.evaluate(() => ({
  dirty: window.__dirty(),
  draft: window.__draft()?.includes("SAVED BY CMD+S") ?? false,
  typed: window.__diffState()?.modified.includes("SAVED BY CMD+S") ?? false,
}));
check("with auto save off, the words sit in the buffer and the mark, not on the disk",
  idleWrites === writesBeforeGesture && idleFacts.dirty === "true" && idleFacts.draft && idleFacts.typed,
  `${writesBeforeGesture} -> ${idleWrites} writes; ${JSON.stringify(idleFacts)}`);
await page.keyboard.press("Control+s");
const byGesture = await page
  .waitForFunction((count) => window.__writes().length > count
    && window.__writes().at(-1).content.includes("SAVED BY CMD+S"), writesBeforeGesture, { timeout: SAVE_BUDGET_MS })
  .then(() => true)
  .catch(() => false);
check("Cmd/S+S in the Diff pane writes the file", byGesture,
  `draft=${JSON.stringify(await page.evaluate(() => window.__draft()?.slice(-40) ?? null))} dirty=${await page.evaluate(() => window.__dirty())} last=${JSON.stringify((await page.evaluate(() => window.__writes().at(-1)?.content ?? "")).slice(0, 60))}`);
await page.screenshot({ path: `${out}/diff-edit.png` }).catch(() => {});

// The Save chip presses the same route as the gesture.
await page.evaluate(() => window.__setAutoSave(false));
await focusRightColumn(0);
await page.keyboard.type(" SAVED BY CHIP", { delay: 12 });
const writesBeforeChip = (await page.evaluate(() => window.__writes())).length;
await page.locator(".file-viewer-save-button").click();
const byChip = await page
  .waitForFunction((count) => window.__writes().length > count
    && window.__writes().at(-1).content.includes("SAVED BY CHIP"), writesBeforeChip, { timeout: SAVE_BUDGET_MS })
  .then(() => true)
  .catch(() => false);
check("the row's Save chip writes the file from the Diff pane", byChip,
  `draft=${JSON.stringify(await page.evaluate(() => window.__draft()?.slice(-40) ?? null))} dirty=${await page.evaluate(() => window.__dirty())} last=${JSON.stringify((await page.evaluate(() => window.__writes().at(-1)?.content ?? "")).slice(0, 60))}`);

// 7. A commit tab is history: its pair is the commit's copy beside its parent's, and
//    writing that to the working file would paste history into the present.
await page.goto(`${base}?commit=abc1234`, { waitUntil: "domcontentloaded" });
const commitTab = await page
  .waitForFunction(() => {
    const current = window.__diffState?.();
    return Boolean(current) && current.modified.includes("the commit's own copy");
  }, null, { timeout: 20000 })
  .then(() => true)
  .catch(() => false);
check("a Diff tab opened from a commit paints that commit's pair", commitTab, JSON.stringify((await state())?.modified?.slice(-24)));
const commitState = await state();
check("a commit tab's right column is the commit's copy, not a buffer to type in",
  commitState && commitState.modifiedReadOnly === true && commitState.originalReadOnly === true,
  `readOnly modified=${commitState?.modifiedReadOnly} original=${commitState?.originalReadOnly}`);
check("a commit tab carries no Save chip", await page.evaluate(() => window.__saveChip()) === false);

// 8. A comparison stays a reading view: neither column is the reader's document.
await page.goto(`${base}?compare=1`, { waitUntil: "domcontentloaded" });
const compared = await page
  .waitForFunction(() => {
    const current = window.__diffState?.();
    return Boolean(current) && document.querySelectorAll(".view-line").length > 0;
  }, null, { timeout: 20000 })
  .then(() => true)
  .catch(() => false);
check("the comparison tab paints its pair", compared);
const pair = await state();
check("a comparison's right column is not a buffer to type in",
  pair && pair.modifiedReadOnly === true && pair.originalReadOnly === true,
  `readOnly modified=${pair?.modifiedReadOnly} original=${pair?.originalReadOnly}`);
check("the comparison's Diff pane carries no Save chip",
  (await page.evaluate(() => window.__saveChip())) === false);

// 9. A keystroke that takes the file's lines away keeps the pane.
//
// Monaco computes the diff in its worker, so the change list the widget paints lags
// the text by one computation. The pane's right column is the file, and select-all
// plus Delete leaves one line while the change list computed for the old text still
// names lines the file has given up. The widget's change gutter renders from that
// list and asks the document for a line it does not have: `Illegal value for
// lineNumber`, thrown inside Monaco's own render transaction — the report was a crash
// over a diff the reader was typing in. Monaco guards the range's start and not its
// end, so the app guards the pair's documents (`guardDiffModelLineReads`).
await page.goto(`${base}dev?big=1`, { waitUntil: "domcontentloaded" });
const reopened = await page
  .waitForFunction(() => (window.__diffState?.()?.lineCount ?? 0) >= 420
    && document.querySelectorAll(".view-line").length > 0, null, { timeout: 30000 })
  .then(() => true)
  .catch(() => false);
check("the Diff tab reopened on a file whose diff is real work for the worker", reopened,
  JSON.stringify({ lines: (await state())?.lineCount }));
// The reader's ordinary beat, where a keystroke writes on its own: the section above
// switched auto save off, and the setting belongs to the device, not to one page load.
await page.evaluate(() => window.__setAutoSave(true));
await page.waitForTimeout(250);
// The reader's gesture: the caret inside the file's first change block, the whole tail
// below it selected, one Delete. What is left is **fewer lines than the block spans**.
const tail = await page.evaluate(() => window.__selectTail(5));
check("the reader's selection runs from inside the change block to the end of the file",
  (tail?.lines ?? 0) >= 420, JSON.stringify(tail));
await page.keyboard.press("Delete");
// The beat the crash lived in: the short model is here, the worker's answer for it is
// on its way, and the change gutter renders the change list it already has — whose first
// block spans modified lines 3..7, and the file now has five lines.
await page.waitForTimeout(400);
const shrunk = await state();
check("the delete leaves the block's first lines and nothing below them",
  (shrunk?.lineCount ?? -1) === 5 && (shrunk?.modified ?? "").startsWith("line 0\nline 1\nTOP A"),
  JSON.stringify({ lines: shrunk?.lineCount, head: (shrunk?.modified ?? "").slice(0, 30) }));
const gutter = await page.evaluate(() => window.__gutter());
check("the change gutter that renders the stale list is live in this pane",
  gutter?.present && gutter.height > 0, JSON.stringify(gutter));
const staleAsk = await page.evaluate(() => window.__askLine(999));
check("the gutter's ask for a line the file gave up meets the last line, not a throw",
  staleAsk?.ok === true, JSON.stringify(staleAsk));
check("the pane is still a live diff after the delete",
  await page.evaluate(() => Boolean(document.querySelector(".monaco-diff-editor .modified-in-monaco-diff-editor .view-line"))));
const shrunkDisk = await page
  .waitForFunction(() => (window.__disk() ?? "").startsWith("line 0\nline 1\nTOP A")
    && window.__disk().split("\n").length <= 6, null, { timeout: SAVE_BUDGET_MS })
  .then(() => true)
  .catch(() => false);
check("the shortened file is written by auto save", shrunkDisk,
  JSON.stringify((await page.evaluate(() => window.__disk())).slice(0, 34)));
check("the delete that outlives the worker's diff raises no script error",
  realPageErrors().length === 0, realPageErrors().slice(0, 2).join(" | "));

check("the page reported no script errors", realPageErrors().length === 0, realPageErrors().slice(0, 3).join(" | "));

await browser.close();
server.close();

if (failures.length) {
  console.log(`\nFAILURES:\n - ${failures.join("\n - ")}`);
  process.exit(1);
}
