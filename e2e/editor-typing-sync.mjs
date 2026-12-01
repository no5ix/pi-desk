import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";

/**
 * Rapid typing in the editor, measured in a browser.
 *
 * The report: typing `test` fast paints `tset`, `tst`, or a word with its letters
 * moved. Typing slowly is fine. The symptom says the characters are not lost in the
 * keyboard path — a keystroke Monaco would have to lose is a keystroke the reader
 * would see missing everywhere — it says something writes the document between the
 * keystrokes.
 *
 * Monaco's own change event is the instrument that can name the writer. Every model
 * mutation carries its range: a keystroke is a one-character range at the caret, and
 * a document replacement is a range over the whole document. So the log distinguishes
 * the two, and the assertions below are about both the text and who wrote it.
 *
 * Scenarios:
 *
 *  1. rapid typing in the real `FileViewer`, **before** the one-second auto-save
 *     debounce expires — nothing has reached the network, so a loss here can only
 *     come from the editor and the component around it;
 *  2. rapid typing across the debounce, and the write's bytes are the buffer;
 *  3. a write response that lands **while the reader is still typing** (the server
 *     answers late), the shape auto-save adds to the typing path;
 *  4. a read that lands while the reader is typing (auto-save re-reads the file
 *     after a save), which is the other async answer the editor has to survive;
 *  5. a React render that carries an **older snapshot** of the document between two
 *     keystrokes — the render a save's settle makes when the clear and the content
 *     do not land in one pass;
 *  6. an explicit reload, an external update, and undo: the things the editor must
 *     keep doing while it refuses the stale writes;
 *  7. a tab switch: the widget is unmounted and the document mounted again, with the
 *     parent holding the snapshot it held before the reader typed;
 *  8. the real viewer against a disk that moved under it: the save is refused, and the
 *     Reload the bar offers is the one write that may land;
 *  9. a server that rewrites the bytes on save (a formatter): its read is what reaches
 *     the editor;
 * 10. the watcher, over a live stream: an outside change to a clean buffer is taken,
 *     and the same news about a dirty buffer is only offered.
 */
const out = "test-results/editor-typing-sync";
await mkdir(out, { recursive: true });

await build({
  bundle: true,
  platform: "browser",
  format: "esm",
  jsx: "automatic",
  alias: { "@": process.cwd() },
  define: { "process.env.NODE_ENV": '"production"' },
  loader: { ".css": "text", ".svg": "dataurl", ".ttf": "base64", ".woff2": "base64", ".woff": "base64" },
  entryPoints: ["e2e/editor-typing-sync.fixture.jsx"],
  outfile: `${out}/fixture.js`,
  logLevel: "warning",
  chunkNames: "chunks/[name]-[hash]",
  assetNames: "assets/[name]-[hash]",
});

const css = (await Promise.all(["app/globals.css", "app/native-theme.css"]
  .map((path) => readFile(path, "utf8")))).map((text) => text.replace(/^@import[^;]*;/gm, "")).join("\n");

const MIME = { ".js": "text/javascript", ".css": "text/css", ".ttf": "font/ttf", ".woff2": "font/woff2", ".svg": "image/svg+xml" };

/**
 * The watcher's stream, in the shape the app's shared stream expects: one open
 * `?type=watch-all` EventSource, and `/__push-frame` writes a frame into it. Frames
 * posted before the stream opens are queued, so the test does not race the leader
 * election.
 */
const sse = { client: null, queued: [] };
const sendFrame = (frame) => {
  if (!sse.client) {
    sse.queued.push(frame);
    return 0;
  }
  sse.client.write(`data: ${JSON.stringify(frame)}\n\n`);
  return 1;
};

const server = createServer(async (req, res) => {
  const wanted = (req.url ?? "/").split("?")[0];
  if (wanted === "/api/files/watch-all") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    });
    res.write(": open\n\n");
    sse.client = res;
    for (const frame of sse.queued) res.write(`data: ${JSON.stringify(frame)}\n\n`);
    sse.queued = [];
    req.on("close", () => {
      if (sse.client === res) sse.client = null;
    });
    return;
  }
  if (req.method === "POST" && wanted === "/__push-frame") {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      let sent = 0;
      try {
        sent = sendFrame(JSON.parse(body));
      } catch {
        // A frame the test did not mean to send is not worth a stack trace.
      }
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end(String(sent));
    });
    return;
  }
  if (wanted.startsWith("/styles.css")) {
    res.setHeader("Content-Type", "text/css");
    res.end(css);
    return;
  }
  if (wanted.startsWith("/") && wanted.includes(".")) {
    try {
      const file = await readFile(`${out}${wanted}`);
      res.setHeader("Content-Type", MIME[wanted.slice(wanted.lastIndexOf("."))] ?? "text/javascript");
      res.end(file);
      return;
    } catch {
      // fall through to the page
    }
  }
  res.setHeader("Content-Type", "text/html");
  res.end(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/styles.css"></head>
<body style="margin:0;background:var(--bg)"><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>`);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${server.address().port}/`;

const VIEWER_KEY = "file:/repo/typing.ts";
const PROBE_KEY = "probe:typing";
const WATCHED_KEY = "file:/repo/watched.ts";

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1100, height: 1400 } });
page.on("pageerror", (error) => {
  if (!(error instanceof Error)) return;
  const message = error.stack ?? error.message ?? "";
  if (!message.trim() || /Failed to load (online|font)/.test(message)) return;
  throw error;
});

await page.goto(url, { waitUntil: "domcontentloaded" });
await page.waitForSelector("[data-panel='viewer'] .monaco-editor", { timeout: 30_000 });
await page.waitForSelector("[data-panel='probe'] .monaco-editor", { timeout: 30_000 });
// The models exist once the editors built; the recorder needs them before typing.
await page.waitForFunction((keys) => keys.every((key) => window.__watch(key)), [VIEWER_KEY, PROBE_KEY], { timeout: 15_000 });
await page.waitForTimeout(400);
const model = (key) => page.evaluate((k) => window.__model(k), key);
const caret = (key) => page.evaluate((k) => window.__caret(k), key);
const log = () => page.evaluate(() => window.__log.slice());
const writes = () => page.evaluate(() => window.__writes.slice());
const reset = () => page.evaluate(() => window.__reset());

/** Put the caret in a panel's editor the way a reader does, and park it at a word. */
async function focusEditor(selector, where = "end") {
  const lines = page.locator(`${selector} .monaco-editor .view-lines`).first();
  await lines.click({ position: { x: 40, y: 8 } });
  await page.keyboard.press(where === "end" ? "End" : "Home");
  await page.waitForTimeout(120);
}

/** The whole-document writes in the log: the writes that can move letters. */
const fullWrites = (entries) => entries.filter((entry) => entry.full);

const failures = [];
const check = (label, fn) => {
  try {
    fn();
    console.log(`  ok   ${label}`);
  } catch (error) {
    failures.push(`${label}: ${error?.message ?? error}`);
    console.log(`  FAIL ${label}: ${error?.message ?? error}`);
  }
};

// ---------------------------------------------------------------------------
// 1. Rapid typing before the auto-save debounce has expired.
// ---------------------------------------------------------------------------
await reset();
await focusEditor("[data-panel='viewer']");
await page.keyboard.type("ing", { delay: 0 });
const typedEarly = await model(VIEWER_KEY);
const earlyLog = await log();
const earlyWrites = await writes();
check("rapid typing writes the document the reader typed", () => {
  assert.equal(typedEarly, "testing\n");
});
check("no whole-document replacement happened while typing", () => {
  assert.deepEqual(fullWrites(earlyLog).map((entry) => entry.value), [], "a full-document write during typing is what moves letters");
});
check("nothing was written to disk before the one-second debounce", () => {
  assert.equal(earlyWrites.length, 0);
});

// ---------------------------------------------------------------------------
// 2. Rapid typing across the debounce: the auto-save writes the newest buffer.
// ---------------------------------------------------------------------------
await page.keyboard.type("-x", { delay: 0 });
await page.waitForTimeout(1500);
const afterSave = await model(VIEWER_KEY);
const saveWrites = await writes();
check("auto-save wrote the buffer the reader typed", () => {
  assert.equal(afterSave, "testing-x\n");
  assert.equal(saveWrites.at(-1)?.content, "testing-x\n");
});

// ---------------------------------------------------------------------------
// 3. A write response that lands while the reader keeps typing.
// ---------------------------------------------------------------------------
await reset();
await page.evaluate(() => { window.__putDelay = 1200; });
await focusEditor("[data-panel='viewer']");
await page.keyboard.type("ABC", { delay: 0 });
await page.waitForTimeout(1150);
const inFlightWrites = (await writes()).length;
await page.keyboard.type("DEF", { delay: 0 });
await page.waitForTimeout(1800);
const afterLateSave = await model(VIEWER_KEY);
const lateLog = await log();
check(`a save response that lands mid-typing keeps the newer text (${inFlightWrites} write(s) in flight)`, () => {
  assert.equal(afterLateSave, "testing-xABCDEF\n");
});
check("the late save response did not replace the document", () => {
  assert.deepEqual(fullWrites(lateLog).map((entry) => entry.value), []);
});
await page.evaluate(() => { window.__putDelay = 0; });
await page.waitForTimeout(1400);

// ---------------------------------------------------------------------------
// 4. A read that lands while the reader is typing.
// ---------------------------------------------------------------------------
await reset();
await page.evaluate(() => { window.__getDelay = 900; });
await focusEditor("[data-panel='viewer']");
await page.keyboard.type("Z", { delay: 0 });
await page.waitForTimeout(1150);
await page.keyboard.type("Q", { delay: 0 });
await page.waitForTimeout(1600);
const afterLateRead = await model(VIEWER_KEY);
check("a read that lands during typing does not rewind the document", () => {
  assert.equal(afterLateRead, "testing-xABCDEFZQ\n");
});
await page.evaluate(() => { window.__getDelay = 0; });

// ---------------------------------------------------------------------------
// 5. A React render that carries an older snapshot between keystrokes.
// ---------------------------------------------------------------------------
await reset();
await focusEditor("[data-panel='probe']");
await page.evaluate((initial) => window.__typeWithStaleRenders(initial), "test");
const probeTyped = await model(PROBE_KEY);
const probeCaret = await caret(PROBE_KEY);
// The fixture truncates the log once its own document load is done, so what is left
// is the keystrokes and the renders between them.
const probeLog = await log();
const probeReports = await page.evaluate(() => window.__reports.slice());
check("rapid typing with a stale parent render between keystrokes keeps every character", () => {
  assert.equal(probeTyped, "test");
});
check("the caret ends where the typing left it", () => {
  assert.deepEqual(probeCaret, { line: 1, column: 5 });
});
check("no whole-document write landed between the keystrokes", () => {
  assert.deepEqual(fullWrites(probeLog).map((entry) => entry.value), []);
});
check("the parent was never shown a reordered or shortened document", () => {
  assert.ok(probeReports.length > 0, "the editor reported its buffer to the parent");
  for (const report of probeReports) {
    assert.ok("test".startsWith(report), `the report ${JSON.stringify(report)} is not the text typed so far`);
  }
  assert.equal(probeReports.at(-1), "test");
});

// The save's settle, in the order that produced the original report: the draft is
// cleared first, the disk's content a beat later, so one render carries the older
// text while the model holds the newer words.
await reset();
await page.evaluate(() => window.__reload("test"));
await page.waitForTimeout(150);
await focusEditor("[data-panel='probe']");
await page.keyboard.type("-more", { delay: 0 });
await page.waitForTimeout(150);
const beforeSettle = await model(PROBE_KEY);
const settleMark = await page.evaluate(() => window.__markLog());
await page.evaluate(() => window.__settle("clear-first"));
const midSettle = await model(PROBE_KEY);
await page.waitForTimeout(250);
const afterSettleOrder = await model(PROBE_KEY);
const settleLog = (await log()).slice(settleMark);
check("the words typed before a save are in the document while its settle lands", () => {
  assert.equal(beforeSettle, "test-more");
  assert.equal(midSettle, "test-more", "the render between the clear and the content must not rewind the document");
  assert.equal(afterSettleOrder, "test-more");
});
check("the settle did not replace the document", () => {
  assert.deepEqual(fullWrites(settleLog).map((entry) => entry.value), []);
});

// The report in three moves: the document is `test`, a late snapshot of it (`tst`,
// the bytes a save read before the last keystroke) reaches the editor, and the
// reader types one more character. A document replaced with the snapshot puts the
// caret at a column the older text does not have, and the next character lands
// inside the word: `tset`.
await reset();
await page.evaluate(() => window.__reload("test"));
await page.waitForTimeout(150);
await focusEditor("[data-panel='probe']");
const caretBeforeSymptom = await caret(PROBE_KEY);
await page.evaluate(() => window.__renderStaleSync("tst"));
const afterStaleRender = await model(PROBE_KEY);
await page.keyboard.type("e", { delay: 0 });
const afterSymptom = await model(PROBE_KEY);
await page.evaluate(() => window.__renderCurrentSync());
check("a late snapshot of the document cannot reorder the word being typed", () => {
  assert.deepEqual(caretBeforeSymptom, { line: 1, column: 5 });
  assert.equal(afterStaleRender, "test", "the snapshot is older than the document, so the document stands");
  assert.equal(afterSymptom, "teste", `the next keystroke lands where the reader put it, and the document is ${JSON.stringify(afterSymptom)}`);
});

// ---------------------------------------------------------------------------
// 6. What must keep working: reload, external update, undo, isolation.
// ---------------------------------------------------------------------------
await reset();
await page.evaluate(() => window.__reload("reloaded\n"));
await page.waitForTimeout(200);
const afterReload = await model(PROBE_KEY);
check("an explicit reload updates the document", () => {
  assert.equal(afterReload, "reloaded\n");
});
await page.evaluate(() => window.__readAnswer("from the watcher\n"));
await page.waitForTimeout(200);
const afterExternal = await model(PROBE_KEY);
check("an external update reaches the document", () => {
  assert.equal(afterExternal, "from the watcher\n");
});
await focusEditor("[data-panel='probe']", "end");
await page.keyboard.type(" typed", { delay: 0 });
await page.waitForTimeout(150);
await page.keyboard.press("Meta+Z");
await page.waitForTimeout(250);
const afterUndo = await model(PROBE_KEY);
check("undo takes the typed words back", () => {
  assert.equal(afterUndo, "from the watcher\n");
});
await page.keyboard.press("Shift+Meta+Z");
await page.waitForTimeout(250);
const afterRedo = await model(PROBE_KEY);
check("redo puts them back", () => {
  assert.equal(afterRedo, "from the watcher typed\n");
});

const viewerNow = await model(VIEWER_KEY);
const probeNow = await model(PROBE_KEY);
check("the two documents stay isolated", () => {
  assert.ok(viewerNow.includes("ABCDEFZQ"), `the file's document is ${JSON.stringify(viewerNow)}`);
  assert.ok(probeNow.startsWith("from the watcher typed"), `the probe's document is ${JSON.stringify(probeNow)}`);
  assert.notEqual(viewerNow, probeNow);
});

// ---------------------------------------------------------------------------
// 7. A tab switch: the widget goes away, Monaco's model of the document stays,
//    and the parent comes back holding what it held before the reader typed.
// ---------------------------------------------------------------------------
await reset();
await page.evaluate(() => window.__reload("doc A"));
await page.waitForTimeout(200);
await focusEditor("[data-panel='probe']");
await page.keyboard.type("!", { delay: 0 });
await page.waitForTimeout(150);
const beforeSwitch = await model(PROBE_KEY);
await page.evaluate(() => window.__setProbeMounted(false));
await page.waitForTimeout(200);
await page.evaluate(() => window.__setProbeMounted(true));
await page.waitForSelector("[data-panel='probe'] .monaco-editor", { timeout: 20_000 });
await page.waitForTimeout(400);
await focusEditor("[data-panel='probe']");
await page.keyboard.type("B", { delay: 0 });
await page.waitForTimeout(150);
const afterSwitch = await model(PROBE_KEY);
check("a tab switch keeps the document the reader was typing", () => {
  assert.equal(beforeSwitch, "doc A!");
  assert.ok(afterSwitch.startsWith("doc A!"), `the document came back as ${JSON.stringify(afterSwitch)}`);
  assert.ok(afterSwitch.includes("B"), `the keystroke after the switch landed in it: ${JSON.stringify(afterSwitch)}`);
});

// ---------------------------------------------------------------------------
// 8. The real viewer against a disk that moved: the save is refused, the bar
//    offers the reload, and the reload — not the reader's buffer — is what the
//    editor takes. Nothing rewrote the buffer on the way there.
// ---------------------------------------------------------------------------
await reset();
await page.evaluate(() => window.__setDisk("the disk's own words"));
await focusEditor("[data-panel='viewer']");
await page.keyboard.type("!", { delay: 0 });
const dirtyBeforeConflict = await model(VIEWER_KEY);
await page.waitForTimeout(1400);
const statusRow = page.locator("[data-panel='viewer'] .file-editor-status");
let reloadedText = null;
let conflictSpoken = false;
try {
  await statusRow.waitFor({ timeout: 5_000 });
  conflictSpoken = (await statusRow.textContent())?.includes("changed on disk") === true;
  await statusRow.getByRole("button", { name: "Reload the file" }).click();
  await page.waitForTimeout(500);
  reloadedText = await model(VIEWER_KEY);
} catch {
  // The row, the button or the answer did not appear; the checks below say which.
}
const conflictLog = (await log()).filter((entry) => entry.key === VIEWER_KEY && entry.full);
check("a save the disk refuses leaves the buffer alone, and Reload takes the disk's words", () => {
  assert.ok(conflictSpoken, "the bar says the file changed on disk");
  assert.ok(dirtyBeforeConflict.includes("ZQ!"), `the reader's words were in the buffer: ${JSON.stringify(dirtyBeforeConflict)}`);
  assert.equal(reloadedText, "the disk's own words");
  assert.deepEqual(conflictLog.map((entry) => entry.value), ["the disk's own words"],
    "the only whole-document write is the reload's own");
});

// ---------------------------------------------------------------------------
// 9. A formatter: the write lands, and the bytes on disk are not the bytes that
//    went out. The save's confirmation read is the editor's word that the file
//    moved, and the reader sees the formatted text.
// ---------------------------------------------------------------------------
await reset();
await page.evaluate(() => { window.__formatOnWrite = true; });
await focusEditor("[data-panel='viewer']");
await page.keyboard.type("-fmt", { delay: 0 });
const beforeFormat = await model(VIEWER_KEY);
await page.waitForTimeout(2600);
const afterFormat = await model(VIEWER_KEY);
check("a file the server rewrote on save is read back into the editor", () => {
  assert.equal(beforeFormat, "the disk's own words-fmt");
  assert.equal(afterFormat, "the disk's own words-fmt// formatted\n");
});
await page.evaluate(() => { window.__formatOnWrite = false; });

// ---------------------------------------------------------------------------
// 10. The watcher, on a real viewer with the stream open: an outside change to a
//     clean buffer is taken; the same news about a buffer with something of ours
//     in it is only offered, and the reader's words stay where they are.
// ---------------------------------------------------------------------------
await reset();
await page.waitForFunction((key) => window.__watch(key), WATCHED_KEY, { timeout: 15_000 });
await page.waitForTimeout(300);
const watchedLoaded = await model(WATCHED_KEY);
await page.evaluate(() => window.__pushFrame(window.__connectedFrame()));
await page.waitForTimeout(400);
const afterConnected = await model(WATCHED_KEY);
check("the watched file opens as its own document", () => {
  assert.equal(watchedLoaded, "watched\n");
  assert.equal(afterConnected, "watched\n");
});
await page.evaluate(() => window.__setDisk("changed by an outside writer", "/repo/watched.ts"));
await page.evaluate(() => window.__pushFrame(window.__changeFrame()));
await page.waitForTimeout(700);
const afterExternalClean = await model(WATCHED_KEY);
check("an outside change to a clean buffer reaches the document", () => {
  assert.equal(afterExternalClean, "changed by an outside writer");
});
// The window this next claim is measured over: from the keystroke to the frame's answer.
await page.evaluate(() => { window.__log.length = 0; });
await focusEditor("[data-panel='watched']");
await page.keyboard.type(" my words", { delay: 0 });
const dirtyWatched = await model(WATCHED_KEY);
// The news arrives while the buffer is still dirty — inside the auto-save's quiet
// period, which is the moment the rule is about. Once the buffer is clean, taking the
// disk's words is correct; a dirty buffer's words are the reader's.
await page.evaluate(() => window.__setDisk("changed again", "/repo/watched.ts"));
await page.evaluate(() => window.__pushFrame(window.__changeFrame()));
await page.waitForTimeout(700);
const afterExternalDirty = await model(WATCHED_KEY);
const watchedStatus = await page.locator("[data-panel='watched'] .file-editor-status").textContent().catch(() => "");
const watchedLog = (await log()).filter((entry) => entry.key === WATCHED_KEY && entry.full && entry.value !== dirtyWatched);
check("an outside change to a dirty buffer never overwrites what the reader typed", () => {
  assert.equal(dirtyWatched, "changed by an outside writer my words");
  assert.equal(afterExternalDirty, dirtyWatched, `the buffer stayed ${JSON.stringify(afterExternalDirty)}`);
  assert.match(watchedStatus ?? "", /changed on disk/, "the bar is the one that speaks about the disk");
  assert.deepEqual(watchedLog.map((entry) => entry.value), [], "nothing replaced the document on the way there");
});

if (failures.length) {
  console.log(`\n${failures.length} check(s) failed:`);
  for (const failure of failures) console.log(` - ${failure}`);
}
console.log(`\nEditor typing sync: ${failures.length ? `${failures.length} FAIL` : "all checks pass"}`);
await browser.close();
server.close();
process.exit(failures.length ? 1 : 0);
