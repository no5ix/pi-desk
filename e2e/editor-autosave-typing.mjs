import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";

/**
 * Fast typing with Auto Save enabled, measured in a browser.
 *
 * The report: with Auto Save on, typing quickly loses characters — `when` becomes
 * `wen`, `whn`; with Auto Save off the same typing is clean. The switch is the only
 * difference the reader can see, so the answer is in what the switch adds to the
 * typing path: the quiet-period timer, the write, the write's answer, the follow-up
 * write it queues, and the read a clean save asks for. Every one of those is an async
 * answer that can land between two keystrokes.
 *
 * The instrument is the model's own change event: a keystroke removes nothing (or one
 * character) at the caret, a document replacement removes everything the document
 * held. A replacement during typing is the write that can move letters, so the log
 * names the author of every mutation and the assertions are about both the exact text
 * and who wrote it.
 *
 * Scenarios:
 *
 *  1. rapid typing with Auto Save **off** — the reader's baseline;
 *  2. rapid typing with Auto Save **on** — the same keystrokes, the same expected text;
 *  3. slow persistence (1.5 s writes, 1.5 s reads) with typing that keeps going while
 *     a write is in flight and while the read a clean save asked for is in flight;
 *  4. a write that is in flight when the reader types on, resolving while the reader
 *     types (the save-completion-during-typing case);
 *  5. a save that resolves, then immediate typing (the settle and the read-back land
 *     in the first keystrokes);
 *  6. rapid repeated words, the report's own sequence, across several save cycles;
 *  7. the same in a **large** document, with the per-keystroke main-thread cost of
 *     Auto Save on and off measured apart (long tasks, keystroke-to-frame gaps);
 *  8. the read a clean save asks for **fails** (the route's error, then a transport
 *     failure) while the reader keeps typing: the document's bytes are safe in
 *     Monaco's model, so a lost keystroke can only mean the surface that receives
 *     keystrokes was taken away — which the page's own MutationObserver measures;
 *  9. the control: pure typing with Auto Save on asks for no read, so there is no
 *     read in the air to fail mid-typing;
 * 10. Auto Save off: the typing path contains no read at all — the sentence that
 *     explains "it disappears when auto save is off";
 * 11. undo and redo after an auto-save;
 * 12. the write's answer carries **no version** (an older build, a proxy that answered the
 *     route), so the save's confirmation read is the machine's only word about the disk —
 *     and it lands while the reader is typing. This is the one case in which a save
 *     completion was allowed to write the editor's bytes over the reader's newer ones;
 * 13. the undo stack's depth across three auto-save cycles, walked in the page and given
 *     back;
 * 14. the disk taken **on purpose**, twice: the failed read's Retry (the read answers, the
 *     reader's words stay), and the conflict row's Reload (the reader chooses the disk, and
 *     a whole-document replacement is the correct outcome).
 *
 * The page records the architecture as well as the text, through Monaco's own API:
 * `onDidCreateModel` / `onWillDisposeModel` (the model's identity), and wrappers on
 * `model.setValue`, `model.applyEdits`, `editor.setValue`, `editor.setModel` and
 * `editor.executeEdits`, each write tagged with whether its range covers the whole
 * document. A keystroke reaches the model through Monaco's own type handler, which is not a
 * public API call, so an empty list of those events across a typing burst is the statement
 * that nothing else wrote the document: no full-document replacement, no model swap, no
 * model rebuilt by a save's state transition.
 *
 * Measured on the branch's base commit (69b3d276), before the fix: scenario 8 lost
 * **all 24** characters of the burst typed through the failing read, the page's observer
 * named the node the viewer removed (`.file-viewer-body`), and the editor never came back
 * — the next scenario's click timed out after 30 s waiting for `.view-lines`. Scenarios
 * 1-7 passed there too, which is the point: the document-sync rule of
 * `lib/editor/document-sync.ts` was never the leak; the leak is the typing surface, and it
 * is not a document write at all. With the fix, all 24 checks pass.
 */
const out = "test-results/editor-autosave-typing";
await mkdir(out, { recursive: true });
await build({
  bundle: true,
  platform: "browser",
  format: "esm",
  jsx: "automatic",
  alias: { "@": process.cwd() },
  define: { "process.env.NODE_ENV": '"production"' },
  loader: { ".css": "text", ".svg": "dataurl", ".ttf": "base64", ".woff2": "base64", ".woff": "base64" },
  entryPoints: ["e2e/editor-autosave-typing.fixture.jsx"],
  outfile: `${out}/fixture.js`,
  logLevel: "warning",
  chunkNames: "chunks/[name]-[hash]",
  assetNames: "assets/[name]-[hash]",
});
const css = (await Promise.all(["app/globals.css", "app/native-theme.css"]
  .map((path) => readFile(path, "utf8")))).map((text) => text.replace(/^@import[^;]*;/gm, "")).join("\n");
const MIME = { ".js": "text/javascript", ".css": "text/css", ".ttf": "font/ttf", ".woff2": "font/woff2", ".svg": "image/svg+xml" };
const server = createServer(async (req, res) => {
  const wanted = (req.url ?? "/").split("?")[0];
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

const SMALL_KEY = "/repo/typing.ts";
const LARGE_KEY = "/repo/large.md";

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1100, height: 1200 } });
page.on("pageerror", (error) => {
  if (!(error instanceof Error)) return;
  const message = error.stack ?? error.message ?? "";
  if (!message.trim() || /Failed to load (online|font)/.test(message)) return;
  throw error;
});

await page.goto(url, { waitUntil: "domcontentloaded" });
await page.waitForSelector("[data-panel='small'] .monaco-editor", { timeout: 30_000 });
await page.waitForSelector("[data-panel='large'] .monaco-editor", { timeout: 30_000 });
await page.waitForFunction((keys) => keys.every((key) => window.__watch(key)), [SMALL_KEY, LARGE_KEY], { timeout: 15_000 });
// The architecture instrument, installed once the editors exist (see the fixture: it must
// not run at module scope, where Monaco's services are not registered yet).
await page.evaluate(() => window.__installProbe());
await page.waitForTimeout(500);

const model = (key) => page.evaluate((k) => window.__model(k), key);
const caret = (key) => page.evaluate((k) => window.__caret(k), key);
const log = (key) => page.evaluate((k) => window.__log.filter((entry) => entry.key === k).slice(), key);
const writes = () => page.evaluate(() => window.__writes.slice());
/** Writes the server refused because the disk had moved. */
const refusals = () => page.evaluate(() => window.__writeRefusals.slice());
const reads = () => page.evaluate(() => window.__reads.slice());
const drafts = () => page.evaluate(() => window.__drafts.slice());
const longTasks = () => page.evaluate(() => window.__longTasks.slice());
const setDelays = (put, get) => page.evaluate(([p, g]) => {
  window.__putDelay = p;
  window.__getDelay = g;
}, [put, get]);
const setAutoSave = (on) => page.evaluate((value) => window.__setAutoSave(value), on);
const mounts = () => page.evaluate(() => window.__mounts.slice());
const replacedTree = () => page.evaluate(() => window.__replacedTree());
const failReads = (count, mode) => page.evaluate(([n, m]) => {
  window.__failNextReads = n;
  window.__failRead = m;
}, [count, mode]);
const reset = () => page.evaluate(() => window.__reset());

/** Every model write and identity event the page recorded, in order. */
const modelEvents = () => page.evaluate(() => window.__modelEvents());
/** The document's model, as Monaco holds it: uri, serial, version id. */
const identity = (key) => page.evaluate((k) => window.__identity(k), key);
/** Walk the undo stack to its end, then put the document back. */
const undoSteps = (key) => page.evaluate((k) => window.__undoSteps(k), key);
/** The write's answer carries no version and no mtime, as an older build's does. */
const setWriteNoVersion = (on) => page.evaluate((value) => { window.__writeNoVersion = value; }, on);

/**
 * The architecture, read out of what the page recorded.
 *
 * The requirement is specific: the live document is Monaco's model, and the
 * typing → React → auto-save cycle may not replace it. A keystroke reaches the model
 * through Monaco's own type handler, and is recorded as a mutation that removes one
 * character at the caret, so a window with none of these is the statement that nothing
 * else wrote the document:
 *
 *  - `flush` — a full-model flush (`_setValueFromTextBuffer`, what `model.setValue` and
 *    `editor.setValue` do), which takes the undo stack with it;
 *  - `fullWrite` — any mutation that removed everything the document held, which is the
 *    app's own undoable replacement (`applyEdits` over the full range) and costs the
 *    reader an undo step they did not ask for;
 *  - `created` / `disposed` — the model's identity: a model swapped or rebuilt costs the
 *    reader their history even when the text matches, so every scenario also compares
 *    `window.__identity` (uri, serial, version id) before and after.
 */
const architectureOf = (entries, events) => ({
  flush: entries.filter((entry) => entry.flush === true),
  fullWrite: entries.filter((entry) => entry.full === true),
  created: events.filter((entry) => entry.event === "model.create"),
  disposed: events.filter((entry) => entry.event === "model.dispose"),
});
const architectureSentence = (entries, events) => {
  const parts = architectureOf(entries, events);
  const named = Object.entries(parts)
    .filter(([, list]) => list.length > 0)
    .map(([name, list]) => `${name}=${list.length}`);
  return named.length === 0 ? "clean" : named.join(" ");
};

/**
 * Put the caret at the very start of a panel's document.
 *
 * The scenarios assert the typed text is a **prefix** of the model, which is what the
 * report describes: words typed into a document that already has text. A caret anywhere
 * else makes the assertion a string puzzle instead of a measurement.
 */
async function focusEditorStart(panel) {
  const lines = page.locator(`[data-panel='${panel}'] .monaco-editor .view-lines`).first();
  await lines.click({ position: { x: 6, y: 6 } });
  await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowUp" : "Control+Home");
  await page.keyboard.press("Home");
}

/**
 * Type `text` in bursts, the way a fast typist does it: `burst` keystrokes at `delay`
 * milliseconds apart, then a `gap` long enough for the auto-save machine's quiet period
 * (one second) to fire between bursts. The bursts are what put a save, and the read a
 * clean save asks for, underneath the typing.
 */
async function typeBursts(panel, text, { burst = 5, delay = 25, gap = 1200 } = {}) {
  await focusEditorStart(panel);
  for (let index = 0; index < text.length; index += burst) {
    await page.keyboard.type(text.slice(index, index + burst), { delay });
    if (index + burst < text.length) await page.waitForTimeout(gap);
  }
  return text;
}

/** A mutation that removed everything the document held. */
const fullWrites = (entries) => entries.filter((entry) => entry.full);

/** The numbers the report prints: median, p95, max, total. */
const stats = (numbers) => {
  const values = numbers.filter((value) => typeof value === "number" && Number.isFinite(value)).sort((a, b) => a - b);
  if (values.length === 0) return { median: 0, p95: 0, max: 0, total: 0, count: 0 };
  const at = (fraction) => values[Math.min(values.length - 1, Math.floor(fraction * values.length))];
  return {
    median: at(0.5),
    p95: at(0.95),
    max: values[values.length - 1],
    total: values.reduce((sum, value) => sum + value, 0),
    count: values.length,
  };
};

const failures = [];
const check = (label, fn) => {
  try {
    fn();
    console.log(`  ok ${label}`);
  } catch (error) {
    failures.push(label);
    const text = String(error?.message ?? error);
    console.log(`  FAIL ${label}: ${text.split("\n")[0]}`);
    const rest = text.split("\n").slice(1);
    if (rest.length > 0) console.log(rest.join("\n"));
  }
};

/** The sequence, in the order the page saw it — the report's evidence, not a summary. */
const describeLog = (entries) => entries.slice(0, 40).map((entry) =>
  `    t=${entry.t} len=${entry.length} ${entry.flush ? "FLUSH" : entry.full ? "FULL-REPLACE" : "edit"} -${entry.removed}+${entry.inserted} caret=${entry.caret ? `${entry.caret.line}:${entry.caret.column}` : "?"} nextFrame=${entry.nextFrame}ms changes=${JSON.stringify(entry.changes.slice(0, 2))}`).join("\n");

const report = {};

const WORDS = "when when when when when";

// ---------------------------------------------------------------------------
// 1. Auto Save OFF: the reader's baseline.
// ---------------------------------------------------------------------------
await setAutoSave(false);
await reset();
await setDelays(0, 0);
const smallBefore = await model(SMALL_KEY);
const identity1Before = await identity(SMALL_KEY);
const eventsMark1 = (await modelEvents()).length;
const typed1 = await typeBursts("small", WORDS, { burst: 5, delay: 25, gap: 1200 });
await page.waitForTimeout(1500);
const after1 = await model(SMALL_KEY);
const log1 = await log(SMALL_KEY);
const writes1 = await writes();
const events1 = (await modelEvents()).slice(eventsMark1);
const identity1After = await identity(SMALL_KEY);
check(`1 auto save OFF: rapid typing keeps every character (${JSON.stringify(after1)})`, () => {
  assert.equal(after1, `${typed1}${smallBefore}`);
});
check("1 auto save OFF: no whole-document replacement happened while typing", () => {
  assert.deepEqual(fullWrites(log1).map((entry) => entry.length), []);
});
check("1 auto save OFF: the typing cycle replaced nothing, and the model is the same model", () => {
  assert.equal(architectureSentence(log1, events1), "clean",
    `the page recorded ${architectureSentence(log1, events1)} while ${WORDS.length} characters were typed`);
  assert.deepEqual(identity1After, { ...identity1Before, versionId: identity1After.versionId },
    `the model changed identity: ${JSON.stringify(identity1Before)} -> ${JSON.stringify(identity1After)}`);
});
check("1 auto save OFF: nothing reached the disk", () => {
  assert.equal(writes1.length, 0);
});
report.off = {
  keystrokes: log1.length,
  fullWrites: fullWrites(log1).length,
  writes: writes1.length,
  modelEvents: architectureSentence(log1, events1),
  keystrokeFrameGap: stats(log1.map((entry) => entry.nextFrame)),
};

// ---------------------------------------------------------------------------
// 2. Auto Save ON: the same keystrokes.
// ---------------------------------------------------------------------------
await setAutoSave(true);
await reset();
await setDelays(0, 0);
const smallBefore2 = await model(SMALL_KEY);
const identity2Before = await identity(SMALL_KEY);
const eventsMark2 = (await modelEvents()).length;
const typed2 = await typeBursts("small", WORDS, { burst: 5, delay: 25, gap: 1200 });
await page.waitForTimeout(1600);
const after2 = await model(SMALL_KEY);
const log2 = await log(SMALL_KEY);
const writes2 = await writes();
const events2 = (await modelEvents()).slice(eventsMark2);
const identity2After = await identity(SMALL_KEY);
check(`2 auto save ON: rapid typing keeps every character (${JSON.stringify(after2)})`, () => {
  assert.equal(after2, `${typed2}${smallBefore2}`);
});
check("2 auto save ON: the save cycle replaced nothing, and the model is the same model", () => {
  assert.equal(architectureSentence(log2, events2), "clean",
    `the save cycle reached ${architectureSentence(log2, events2)}`);
  assert.deepEqual(identity2After, { ...identity2Before, versionId: identity2After.versionId },
    `the model changed identity across ${writes2.length} save(s): ${JSON.stringify(identity2Before)} -> ${JSON.stringify(identity2After)}`);
});
check("2 auto save ON: no whole-document replacement happened while typing", () => {
  assert.deepEqual(fullWrites(log2).map((entry) => `${entry.length}`), []);
});
check("2 auto save ON: the disk holds the buffer", () => {
  assert.equal(writes2.at(-1)?.content, after2);
});
report.on = {
  keystrokes: log2.length,
  fullWrites: fullWrites(log2).length,
  writes: writes2.length,
  keystrokeFrameGap: stats(log2.map((entry) => entry.nextFrame)),
};

// ---------------------------------------------------------------------------
// 3. Slow persistence: typing keeps going while writes and reads are in flight.
// ---------------------------------------------------------------------------
await setAutoSave(true);
await reset();
await setDelays(1500, 1500);
const smallBefore3 = await model(SMALL_KEY);
const typed3 = await typeBursts("small", "when when when when when when when ", { burst: 5, delay: 20, gap: 1300 });
await page.waitForTimeout(3000);
const after3 = await model(SMALL_KEY);
const log3 = await log(SMALL_KEY);
check(`3 slow persistence: typing through in-flight saves keeps every character (${JSON.stringify(after3)})`, () => {
  assert.equal(after3, `${typed3}${smallBefore3}`);
});
check("3 slow persistence: no whole-document replacement happened while typing", () => {
  assert.deepEqual(fullWrites(log3).map((entry) => `${entry.length}`), []);
});
await setDelays(0, 0);

// ---------------------------------------------------------------------------
// 4. A save response lands while the reader is typing.
// ---------------------------------------------------------------------------
await setAutoSave(true);
await reset();
await setDelays(2500, 0);
const smallBefore4 = await model(SMALL_KEY);
await focusEditorStart("small");
await page.keyboard.type("AAA", { delay: 0 });
await page.waitForTimeout(1150);
const inFlight = (await writes()).length;
await page.keyboard.type("BBB", { delay: 0 });
await page.waitForTimeout(400);
const midFlightText = await model(SMALL_KEY);
await page.waitForTimeout(3000);
const after4 = await model(SMALL_KEY);
const log4 = await log(SMALL_KEY);
check(`4 a save response mid-typing keeps the newer text (${inFlight} write(s) in flight, ${JSON.stringify(after4)})`, () => {
  assert.equal(midFlightText, `AAABBB${smallBefore4}`);
  assert.equal(after4, `AAABBB${smallBefore4}`);
});
check("4 the late save response did not replace the document", () => {
  assert.deepEqual(fullWrites(log4).map((entry) => `${entry.length}`), []);
});
await page.waitForTimeout(2000);

// ---------------------------------------------------------------------------
// 5. A save resolves, then the reader types immediately.
// ---------------------------------------------------------------------------
await setAutoSave(true);
await reset();
await setDelays(0, 700);
const smallBefore5 = await model(SMALL_KEY);
await focusEditorStart("small");
await page.keyboard.type("CCC", { delay: 0 });
await page.waitForTimeout(1200);
const settledText = await model(SMALL_KEY);
await page.keyboard.type("DDD", { delay: 0 });
await page.waitForTimeout(400);
const rightAfterSettle = await model(SMALL_KEY);
await page.waitForTimeout(2000);
const after5 = await model(SMALL_KEY);
const log5 = await log(SMALL_KEY);
check(`5 typing right after a save settles keeps every character (${JSON.stringify(rightAfterSettle)})`, () => {
  assert.equal(settledText, `CCC${smallBefore5}`);
  assert.equal(rightAfterSettle, `CCCDDD${smallBefore5}`);
  assert.equal(after5, `CCCDDD${smallBefore5}`);
});
check("5 the save's read-back did not replace the document", () => {
  assert.deepEqual(fullWrites(log5).map((entry) => `${entry.length}`), []);
});
await setDelays(0, 0);

// ---------------------------------------------------------------------------
// 6. Rapid repeated words, the report's own sequence, at realistic speeds.
// ---------------------------------------------------------------------------
for (const [label, delay] of [["delay 0", 0], ["delay 8", 8], ["delay 30", 30]]) {
  await setAutoSave(true);
  await reset();
  await setDelays(0, 0);
  const before = await model(SMALL_KEY);
  const typed = await typeBursts("small", "when when when when when when when when ", { burst: 4, delay, gap: 1150 });
  await page.waitForTimeout(1500);
  const after = await model(SMALL_KEY);
  const rapidLog = await log(SMALL_KEY);
  check(`6 rapid repeated words (${label}) with auto save on stay exact`, () => {
    assert.equal(after, `${typed}${before}`);
    assert.deepEqual(fullWrites(rapidLog).map((entry) => `${entry.length}`), []);
  });
}

// ---------------------------------------------------------------------------
// 7. The large document, auto save off then on, with the cost measured apart.
// ---------------------------------------------------------------------------
for (const on of [false, true]) {
  await setAutoSave(on);
  await reset();
  await setDelays(0, 0);
  const before = await model(LARGE_KEY);
  const typed = await typeBursts("large", "when when when when when when when when ", { burst: 5, delay: 10, gap: 1150 });
  await page.waitForTimeout(1600);
  const after = await model(LARGE_KEY);
  const entries = await log(LARGE_KEY);
  const tasks = await longTasks();
  const gaps = stats(entries.map((entry) => entry.nextFrame));
  const reportKey = on ? "largeOn" : "largeOff";
  report[reportKey] = {
    keystrokes: entries.length,
    fullWrites: fullWrites(entries).length,
    writes: (await writes()).length,
    drafts: (await drafts()).length,
    longTasks: tasks.length,
    longTaskMs: stats(tasks.map((task) => task.duration)),
    keystrokeFrameGap: gaps,
  };
  check(`7 large document, auto save ${on ? "on" : "off"}: rapid typing stays exact`, () => {
    assert.equal(after, `${typed}${before}`);
    assert.deepEqual(fullWrites(entries).map((entry) => `${entry.length}`), []);
  });
}

// ---------------------------------------------------------------------------
// 8. The read a clean save asks for FAILS while the reader keeps typing.
//
// This is the read auto save adds to the typing path, and the failure is the app's
// own: a 500 from the read route, a file that moved out of the app's folder, a dev
// server that restarted, a connection pool the page's streams already hold. What the
// viewer does with that failure is the measurement: the document's text is safe in
// Monaco's model, so the only way a keystroke is lost is if the surface that receives
// keystrokes is taken away.
// ---------------------------------------------------------------------------
for (const mode of ["error", "reject"]) {
  await setAutoSave(true);
  await reset();
  await setDelays(0, 60);
  await failReads(1, mode);
  const before = await model(SMALL_KEY);
  const identityBefore = await identity(SMALL_KEY);
  const eventsMark = (await modelEvents()).length;
  await focusEditorStart("small");
  await page.keyboard.type("EEE", { delay: 0 });
  // The quiet period fires: the write runs, its settle clears the draft, and the
  // settle asks for the read. That read is the one armed to fail, and it fails in the
  // first keystrokes of the burst below.
  await page.waitForTimeout(1150);
  const burst = "when when when when when";
  await page.keyboard.type(burst, { delay: 30 });
  const after = await model(SMALL_KEY);
  const entries = await mounts();
  const unmounts = entries.filter((entry) => entry.op === "unmount").map((entry) => entry.cls);
  const said = await page.evaluate(() => window.__statusText("small"));
  const expectedText = `EEE${burst}${before}`;
  const lostCharacters = Math.max(0, expectedText.length - after.length);
  check(`8 the save's read failing (${mode}) keeps every character of ${burst.length} typed through it (${JSON.stringify(after)})`, () => {
    assert.equal(after, expectedText, `${lostCharacters} of the ${burst.length} characters typed through the failing read never reached the document`);
  });
  check(`8 the save's read failing (${mode}) never takes the editor's surface away`, () => {
    assert.deepEqual(unmounts, [],
      `the editor's DOM was unmounted ${unmounts.length} time(s) (${unmounts.join(", ")}); a key pressed while it is away is a character typed into the page, not into the document`);
  });
  const cardsOnScreen = await page.evaluate(() => window.__replacedTree());
  check(`8 the save's read failing (${mode}) is said in the file's own row, not by a card`, () => {
    assert.match(said ?? "", /Reading the file failed/i, `the row says: ${JSON.stringify(said)}`);
    assert.equal(cardsOnScreen, 0, "no card stands in the viewer's body");
  });
  const events8 = (await modelEvents()).slice(eventsMark);
  const log8 = await log(SMALL_KEY);
  const identityAfter = await identity(SMALL_KEY);
  check(`8 the save's read failing (${mode}) never replaced the live document, and the model is the same model`, () => {
    assert.equal(architectureSentence(log8, events8), "clean",
      `the failing read's path reached ${architectureSentence(log8, events8)}`);
    assert.deepEqual(identityAfter, { ...identityBefore, versionId: identityAfter.versionId },
      `the model changed identity: ${JSON.stringify(identityBefore)} -> ${JSON.stringify(identityAfter)}`);
  });
}
await failReads(0, "error");
await setDelays(0, 0);

// ---------------------------------------------------------------------------
// 9. Control: pure typing with auto save on asks for no read, so there is no read
// to fail mid-typing, and the typing surface is never replaced.
// ---------------------------------------------------------------------------
await setAutoSave(true);
await reset();
await setDelays(0, 0);
await focusEditorStart("small");
await page.keyboard.type("HHH", { delay: 10 });
const midTypingReads = (await reads()).length;
const midTypingMounts = (await mounts()).filter((entry) => entry.op === "unmount").length;
await page.waitForTimeout(1600);
check("9 typing then a save: the typing itself asked for no read, and the surface stayed", () => {
  assert.equal(midTypingReads, 0, "no read is in the air while the reader types");
  assert.equal(midTypingMounts, 0, "the editor's DOM is never unmounted during typing");
});

// ---------------------------------------------------------------------------
// 10. Auto Save OFF: the typing path has no read in it at all. This is the sentence
// that explains the report's "it disappears when auto save is off".
// ---------------------------------------------------------------------------
await setAutoSave(false);
await reset();
await setDelays(0, 0);
await focusEditorStart("small");
await page.keyboard.type("GGG", { delay: 10 });
await page.waitForTimeout(1600);
const offTypingReads = (await reads()).length;
const offTypingWrites = (await writes()).length;
const offTypingUnmounts = (await mounts()).filter((entry) => entry.op === "unmount").length;
check("10 auto save OFF: typing produces no read, so the read cannot fail mid-typing", () => {
  assert.equal(offTypingReads, 0);
  assert.equal(offTypingWrites, 0);
  assert.equal(offTypingUnmounts, 0);
});

// ---------------------------------------------------------------------------
// 11. Undo and redo after an auto-save.
// ---------------------------------------------------------------------------
await setAutoSave(true);
await reset();
await setDelays(0, 0);
const before8 = await model(SMALL_KEY);
await focusEditorStart("small");
await page.keyboard.type("undo-me ", { delay: 15 });
await page.waitForTimeout(1500);
const saved8 = await model(SMALL_KEY);
const undoKey = process.platform === "darwin" ? "Meta+z" : "Control+z";
const redoKey = process.platform === "darwin" ? "Meta+Shift+z" : "Control+Shift+z";
await page.keyboard.press(undoKey, { delay: 20 });
await page.waitForTimeout(300);
const undone8 = await model(SMALL_KEY);
await page.keyboard.press(redoKey, { delay: 20 });
await page.waitForTimeout(300);
const redone8 = await model(SMALL_KEY);
check("11 undo after an auto-save takes the typed words back", () => {
  assert.equal(saved8, `undo-me ${before8}`);
  assert.notEqual(undone8, saved8);
});
check("11 redo puts them back", () => {
  assert.equal(redone8, saved8);
});

// ---------------------------------------------------------------------------
// 12. The write's answer carries NO VERSION and NO MTIME — an older build, a proxy that
// answered the route. The save's confirmation read is then the only word the machine gets
// about the disk, and it is the one read a save completion used to be allowed to write into
// the editor: the rule read `authoritative`, which describes the read's *timing*, and took
// the disk's bytes over a buffer the reader had moved past. The reader is typing while that
// read is in the air, so the bytes it carries are an older snapshot of this document.
// ---------------------------------------------------------------------------
await setAutoSave(true);
await setWriteNoVersion(true);
await reset();
await setDelays(0, 140);
const before12 = await model(SMALL_KEY);
const identity12Before = await identity(SMALL_KEY);
const eventsMark12 = (await modelEvents()).length;
await focusEditorStart("small");
await page.keyboard.type("QQQ", { delay: 0 });
// The quiet period: the write goes out, its answer names no version, and the settle asks
// for the read. The burst below is what the reader does while that read is in the air.
await page.waitForTimeout(1150);
const burst12 = "when when when when when";
await page.keyboard.type(burst12, { delay: 30 });
await page.waitForTimeout(500);
const after12 = await model(SMALL_KEY);
const writes12 = await writes();
const reads12 = await reads();
const log12 = await log(SMALL_KEY);
const events12 = (await modelEvents()).slice(eventsMark12);
const identity12After = await identity(SMALL_KEY);
check(`12 an unversioned save answer, its read landing mid-typing, keeps every character (${JSON.stringify(after12)})`, () => {
  assert.ok(reads12.length >= 1, "the save's confirmation read really went out (that is the read under test)");
  assert.ok(writes12.length >= 1, "the save went out");
  assert.equal(after12, `QQQ${burst12}${before12}`,
    `the save completion wrote ${JSON.stringify(writes12[0]?.content ?? "")} over the words typed after it`);
});
check("12 a save completion's read never writes the live model (no full-document write, model identity intact)", () => {
  assert.equal(architectureSentence(log12, events12), "clean",
    `the save completion reached ${architectureSentence(log12, events12)}`);
  assert.deepEqual(fullWrites(log12).map((entry) => entry.length), [],
    `a mutation replaced the whole document during ${JSON.stringify(burst12)}: ${describeLog(fullWrites(log12))}`);
  assert.deepEqual(identity12After, { ...identity12Before, versionId: identity12After.versionId },
    `the model changed identity: ${JSON.stringify(identity12Before)} -> ${JSON.stringify(identity12After)}`);
});
await setWriteNoVersion(false);
await setDelays(0, 0);

// ---------------------------------------------------------------------------
// 13. The undo stack across auto-save cycles. A save cycle that replaces the document —
// by `setValue`, or by any write the reader did not make — costs the reader their history:
// the stack is the model's, and a flush empties it. The depth is walked in the page and the
// document is given back, so the measurement leaves the buffer as it found it.
// ---------------------------------------------------------------------------
await setAutoSave(true);
await reset();
await setDelays(0, 0);
const eventsMark13 = (await modelEvents()).length;
await focusEditorStart("small");
for (const word of ["alpha ", "beta ", "gamma "]) {
  await page.keyboard.type(word, { delay: 20 });
  await page.waitForTimeout(1350);
}
const events13 = (await modelEvents()).slice(eventsMark13);
const log13 = await log(SMALL_KEY);
const writes13 = await writes();
const depth13 = await undoSteps(SMALL_KEY);
check(`13 three typed words and ${writes13.length} auto-save cycle(s) leave an undo stack of ${depth13?.steps} steps`, () => {
  assert.ok(depth13, "the undo probe ran");
  assert.ok(writes13.length >= 3, `expected three saves, saw ${writes13.length}`);
  assert.equal(architectureSentence(log13, events13), "clean",
    `the save cycles reached ${architectureSentence(log13, events13)}`);
  assert.ok(depth13.steps >= 3,
    `the stack held ${depth13.steps} undo step(s) after three typed words and ${writes13.length} saves — a save that replaces the document leaves one`);
  assert.equal(depth13.restored, true, "the probe put the document back exactly as it was");
});

// ---------------------------------------------------------------------------
// 14. The disk, taken on purpose. Two gestures, and the rule must answer them
// differently from a save completion:
//
//  (a) the row's Retry after a read failed. The reader asked for the file again; the read
//      answers; the reader's words stay in the buffer, because nothing about a successful
//      read says their newer text should go;
//  (b) the conflict row's Reload. The disk moved under a dirty buffer, the server refused
//      the write, and the reader chose the disk. Here a whole-document replacement is the
//      CORRECT outcome, and it lands on the model the document already had.
// ---------------------------------------------------------------------------
await setAutoSave(true);
await reset();
await setDelays(0, 60);
await failReads(1, "error");
const before14 = await model(SMALL_KEY);
await focusEditorStart("small");
await page.keyboard.type("ZZZ", { delay: 0 });
await page.waitForTimeout(1250);            // the save, and the read it asks for, which fails
const said14 = await page.evaluate(() => window.__statusText("small"));
const retryRow = page.locator("[data-panel='small'] .file-viewer-controls button").filter({ hasText: "Reload the file" }).first();
const retryRows = await retryRow.count();
const eventsMark14a = (await modelEvents()).length;
await retryRow.click();
await page.waitForTimeout(500);
const after14a = await model(SMALL_KEY);
const reads14a = await reads();
const said14a = await page.evaluate(() => window.__statusText("small"));
const log14a = await log(SMALL_KEY);
const events14a = (await modelEvents()).slice(eventsMark14a);
const identity14a = await identity(SMALL_KEY);
check(`14a a failed read's Retry answers, and the reader's words stay (${JSON.stringify(after14a)})`, () => {
  assert.match(said14 ?? "", /Reading the file failed/i, `the row said: ${JSON.stringify(said14)}`);
  assert.equal(retryRows, 1, "the failure's row carries exactly the one gesture that can act on it");
  assert.ok(reads14a.length >= 2, "the Retry asked for the file again");
  assert.equal(after14a, `ZZZ${before14}`, "a successful read does not throw out the words typed over it");
  assert.doesNotMatch(said14a ?? "", /Reading the file failed/i,
    `the read answered, and the row kept saying it failed: ${JSON.stringify(said14a)}`);
});
check("14a the Retry took the disk onto the model the document already had", () => {
  assert.deepEqual(architectureOf(log14a, events14a).created.map((entry) => entry.uri), [],
    "no model was created to take the disk's bytes");
  assert.deepEqual(architectureOf(log14a, events14a).disposed.map((entry) => entry.serial), [],
    "no model was disposed");
  assert.ok(identity14a.serial > 0, "the document's model is named");
});

// (b) the disk moved under a dirty buffer: the save is refused, and the reader chooses it.
await reset();
await setDelays(0, 0);
const moved = "the disk moved while the reader typed\n";
await focusEditorStart("small");
await page.keyboard.type("WWW", { delay: 10 });
const eventsMark14b = (await modelEvents()).length;
const identity14bBefore = await identity(SMALL_KEY);
await page.evaluate(([text, path]) => window.__setDisk(text, path), [moved, SMALL_KEY]);
await page.waitForTimeout(1300);            // the quiet period: the write goes out and is refused
const conflictRow = page.locator("[data-panel='small'] .file-viewer-controls button").filter({ hasText: "Reload the file" }).first();
const conflictRows = await conflictRow.count();
await conflictRow.click();
await page.waitForTimeout(600);
const after14b = await model(SMALL_KEY);
const log14b = await log(SMALL_KEY);
const writes14b = await writes();
const refusals14b = await refusals();
const events14b = (await modelEvents()).slice(eventsMark14b);
const identity14bAfter = await identity(SMALL_KEY);
check(`14b the conflict row's Reload takes the disk into the live document (${JSON.stringify(after14b)})`, () => {
  assert.equal(refusals14b.length, 1,
    `the save went out and the server refused it, because the disk moved (refusals=${refusals14b.length}, accepted writes=${writes14b.length})`);
  assert.equal(conflictRows, 1, "the refused write's row offers the reader the disk");
  assert.equal(after14b, moved, "the reader chose the disk, and the document is the disk");
});
check("14b an accepted external change replaces the document on the model it already had", () => {
  assert.ok(fullWrites(log14b).length >= 1,
    "a whole-document write is the correct outcome here, and the page did not see one");
  assert.deepEqual(architectureOf(log14b, events14b).created.map((entry) => entry.uri), [],
    "the document kept its model: its undo history and its caret are the reader's");
  assert.deepEqual(architectureOf(log14b, events14b).disposed.map((entry) => entry.serial), [],
    "no model was disposed");
  assert.deepEqual(identity14bAfter, { ...identity14bBefore, versionId: identity14bAfter.versionId },
    `the model changed identity: ${JSON.stringify(identity14bBefore)} -> ${JSON.stringify(identity14bAfter)}`);
});

console.log("");
console.log("Measurements (auto save on/off, keystroke → next frame, in ms):");
for (const [key, value] of Object.entries(report)) {
  console.log(`  ${key}: keystrokes=${value.keystrokes} full-writes=${value.fullWrites} writes=${value.writes} drafts=${value.drafts ?? 0} longtasks=${value.longTasks ?? 0} gap median=${value.keystrokeFrameGap.median} p95=${value.keystrokeFrameGap.p95} max=${value.keystrokeFrameGap.max} total=${value.keystrokeFrameGap.total}`
    + (value.longTaskMs ? ` longtask median=${value.longTaskMs.median} max=${value.longTaskMs.max}` : ""));
}

if (failures.length > 0) {
  console.log("");
  console.log(`Editor autosave typing: ${failures.length} check(s) failed`);
  for (const failure of failures) console.log(`  - ${failure}`);
  // The sequence around the first failure, for the report.
  const dump = await log(SMALL_KEY);
  console.log("");
  console.log("Last event sequence (small document):");
  console.log(describeLog(dump.slice(-25)));
  await browser.close();
  server.closeAllConnections();
  server.close();
  process.exit(1);
}

await browser.close();
// The page's fetches are Playwright routes over the served origin, and a keep-alive socket
// outlives `browser.close()`. A listening server is a handle, and a handle is an event loop
// that never empties: this suite measures typing in the page, so it must hand its own
// handles back before it claims to be finished.
server.closeAllConnections();
server.close();
console.log("");
console.log("Editor autosave typing: all checks pass");
process.exit(0);
