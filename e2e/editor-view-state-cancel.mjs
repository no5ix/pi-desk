import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";

/**
 * The editor's stored view state, restored in a live Monaco, with the page's report of
 * the cancellation Monaco makes on the way measured.
 *
 * The report this test pins is the dev overlay's `⨯ unhandledRejection: Canceled:
 * Canceled`, printed under a stack that ends at the view-state restore's
 * `editor.restoreViewState(stored)`. It is made inside Monaco: restoring a view state
 * moves the cursor, which arms the word highlighter's 50 ms delayer, and the same
 * restore cancels it — on the promise the highlighter's cursor listener created and
 * discarded, so the `CancellationError` has no owner and reaches `window`.
 * `lib/cancellation-gate.ts` is the app's rule; this test measures it in a browser.
 *
 * Scenarios:
 *
 *  1. the reader's gesture, gated: click a word (the saved state then carries the
 *     highlights), switch tabs, come back. The page *sees* the cancellation — the
 *     trigger is real, so a Monaco that stops making it fails this test too — and every
 *     one of them is marked handled. The browser's own report (`pageerror`) stays clean.
 *  2. the widget unmounted and mounted again: the same.
 *  3. the control: the same gestures with the rule off. The cancellations arrive and are
 *     *not* marked handled, which is what proves the checks above measure the gate and
 *     not an absent trigger.
 *  4. a rejection the app did not cancel: still visible, marked by nothing.
 *  5. the feature the rejection rode in on: the caret and the scroll come back to the
 *     line the reader left.
 */
const out = "test-results/editor-view-state-cancel";
await mkdir(out, { recursive: true });
await build({
  bundle: true,
  platform: "browser",
  format: "esm",
  jsx: "automatic",
  alias: { "@": process.cwd() },
  define: { "process.env.NODE_ENV": '"production"' },
  loader: { ".ttf": "base64", ".woff2": "base64", ".woff": "dataurl", ".svg": "dataurl" },
  logLevel: "warning",
  entryPoints: ["e2e/editor-view-state-cancel.fixture.jsx"],
  outdir: out,
  entryNames: "fixture",
  chunkNames: "chunks/[name]-[hash]",
  assetNames: "assets/[name]-[hash]",
});

// Monaco's stylesheet: the rules that place the view lines the highlight is drawn on.
const monacoCss = await readFile(`${out}/fixture.css`, "utf8");
const appCss = (await Promise.all(["app/globals.css", "app/native-theme.css"]
  .map((path) => readFile(path, "utf8")))).map((text) => text.replace(/^@import[^;]*;/gm, "")).join("\n");

const MIME = { ".js": "text/javascript", ".css": "text/css", ".ttf": "font/ttf", ".woff2": "font/woff2", ".svg": "image/svg+xml" };
const server = createServer(async (req, res) => {
  const wanted = req.url?.split("?")[0] ?? "";
  if (wanted.startsWith("/styles.css")) { res.setHeader("Content-Type", "text/css"); res.end(appCss); return; }
  if (wanted.startsWith("/monaco.css")) { res.setHeader("Content-Type", "text/css"); res.end(monacoCss); return; }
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
  res.setHeader("Content-Type", "text/html");
  res.end(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="/styles.css"><link rel="stylesheet" href="/monaco.css"></head>
<body style="margin:0;background:var(--bg)"><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>`);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}/`;

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1100, height: 900 } });

/**
 * What the browser itself reports. An unhandled rejection the page marked handled is not
 * reported at all, so `canceled` staying empty over the gated phases is the dev
 * overlay's side of the same fact.
 */
const reported = { pageErrors: [], canceled: [] };
page.on("pageerror", (error) => {
  const record = { name: error.name, message: error.message, stack: (error.stack ?? "").split("\n").slice(0, 6).join("\n") };
  reported.pageErrors.push(record);
  if (record.name === "Canceled" && record.message === "Canceled") reported.canceled.push(record);
});
page.on("console", (message) => {
  const text = message.text();
  if (message.type() === "error" && /Canceled/.test(text)) reported.canceled.push({ text });
});

const driver = (call, ...args) => page.evaluate(([name, a]) => window.__driver[name](...a), [call, args]);

await page.goto(base, { waitUntil: "domcontentloaded" });
await page.waitForSelector(".monaco-editor .view-lines", { timeout: 40_000 });
// Registered now, after the app's gate: this is the dev overlay's position in the
// chain, and what it is handed is what the developer's terminal prints.
await driver("watchDownstream");
await page.waitForTimeout(500);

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

/** The reader's gesture: a word under the caret, the tab away, the tab back. */
async function clickWordThenSwitchBack() {
  const point = await driver("clickPointFor", 12, 24);
  await page.mouse.click(point.x, point.y);
  await page.waitForTimeout(700);
  const highlights = await driver("highlightCount");
  const place = await driver("place");
  await driver("switchTo", "doc:c");
  await page.waitForTimeout(300);
  await driver("switchTo", "doc:a");
  await page.waitForTimeout(1_200);
  return { place, highlights, restored: await driver("place") };
}

/**
 * The browser's own report of a cancellation, read **per phase**. The ungated control
 * phase is meant to produce one, so a phase that expects silence counts only what
 * arrived while it ran — a check over the whole page reads the control's entries as a
 * failure and goes stale the moment a check moves below phase 3.
 */
let browserMark = 0;
const browserCanceledInPhase = () => reported.canceled.slice(browserMark);
const settleBrowserReports = async () => {
  await page.waitForTimeout(300);
  browserMark = reported.canceled.length;
};

// ---------------------------------------------------------------------------
// 1. The reader's gesture, with the app's rule in force.
// ---------------------------------------------------------------------------
const gated = await clickWordThenSwitchBack();
await settleBrowserReports();
const gatedRejections = await driver("rejections");
const downstreamAfterGate = await driver("downstream");
const gatedCancellations = gatedRejections.filter((entry) => entry.name === "Canceled" && entry.message === "Canceled");

check("the caret sits on a word and its occurrences are drawn (the saved state carries them)", () => {
  assert.equal(gated.place.word, "computeTotal", `the click was meant to land on a word, got ${JSON.stringify(gated.place)}`);
  assert.ok(gated.highlights > 0, "no word-highlight decorations: the saved state carries no highlights, so the restore never reaches the path");
});
check("the view-state restore makes a cancellation the page sees (the trigger is real)", () => {
  assert.ok(gatedCancellations.length >= 1, `expected a Canceled rejection at the restore, saw ${JSON.stringify(gatedRejections)}`);
  assert.match(gatedCancellations[0].stack, /restoreViewState/, "the cancellation must ride the view-state restore, not some other path");
  assert.match(gatedCancellations[0].stack, /WordHighlighter/);
});
check("every cancellation is marked handled", () => {
  const unmarked = gatedCancellations.filter((entry) => !entry.prevented);
  assert.deepEqual(unmarked, [], "a cancellation the page did not mark handled is the dev overlay's report back");
});
check("the cancellation never reaches the listener registered after the gate", () => {
  const downstream = downstreamAfterGate.filter((entry) => entry.name === "Canceled" && entry.message === "Canceled");
  assert.deepEqual(downstream, [], `a later listener was handed the cancellation, so the overlay prints it: ${JSON.stringify(downstreamAfterGate)}`);
});
check("the browser reports no cancellation of its own", () => {
  assert.deepEqual(browserCanceledInPhase(), [], `the browser reported: ${JSON.stringify(browserCanceledInPhase())}`);
});

// ---------------------------------------------------------------------------
// 2. The widget unmounted and mounted again on the same document.
// ---------------------------------------------------------------------------
await driver("clearRejections");
await settleBrowserReports();
await driver("unmount");
await page.waitForTimeout(200);
await driver("mount");
await page.waitForSelector(".monaco-editor .view-lines", { timeout: 40_000 });
await page.waitForTimeout(1_200);
await settleBrowserReports();
const remountRejections = await driver("rejections");
const remountCancellations = remountRejections.filter((entry) => entry.name === "Canceled" && entry.message === "Canceled");
check("the remount's restore is the same path, and is marked handled too", () => {
  assert.ok(remountCancellations.length >= 1, "expected a Canceled rejection at the remount's restore");
  assert.deepEqual(remountCancellations.filter((entry) => !entry.prevented), []);
});
check("the browser still reports no cancellation", () => {
  assert.deepEqual(browserCanceledInPhase(), [], `the remount's restore: ${JSON.stringify(browserCanceledInPhase())}`);
});

// ---------------------------------------------------------------------------
// 3. The control: the same gestures with the rule off, so the checks above are
//    seen to measure the gate and not a trigger that quietly disappeared.
// ---------------------------------------------------------------------------
await driver("clearRejections");
const gateOffFlag = await driver("stopGate");
// The mark sits **before** the gesture: this phase expects the browser's own report, so
// its check reads the entries the ungated gesture produced.
await settleBrowserReports();
const ungatedGesture = await clickWordThenSwitchBack();
const ungatedRejections = await driver("rejections");
const downstreamUngated = await driver("downstream");
const ungatedCancellations = ungatedRejections.filter((entry) => entry.name === "Canceled" && entry.message === "Canceled");
check("with the rule off, the same gesture leaves cancellations unmarked (the gate is what is measured)", () => {
  assert.equal(gateOffFlag, null, "the stop cleared the page's install flag");
  assert.ok(ungatedGesture.highlights > 0, "the ungated gesture must set up the same state: highlights, then the restore");
  assert.ok(ungatedCancellations.length >= 1, `the ungated gesture made no cancellation: ${JSON.stringify(ungatedRejections)}`);
  assert.ok(ungatedCancellations.every((entry) => !entry.prevented), "with no gate, nothing marks them handled");
});
const downstreamCancellations = downstreamUngated
  .slice(downstreamAfterGate.length)
  .filter((entry) => entry.name === "Canceled" && entry.message === "Canceled");
check("with the rule off, the later listener is handed the cancellations — the terminal's report is back",
  () => {
    assert.ok(downstreamCancellations.length >= 1,
      `the later listener saw: ${JSON.stringify(downstreamUngated.slice(downstreamAfterGate.length))}`);
  });
check("with the rule off, the browser's own report of the cancellation is back", () => {
  const browserCanceled = browserCanceledInPhase().filter((entry) => entry.name === "Canceled" && entry.message === "Canceled");
  assert.ok(browserCanceled.length >= 1,
    `the ungated gesture left no browser-level report: ${JSON.stringify(reported.canceled)}`);
});
const gateOnFlag = await driver("startGate");
check("the rule installs again on request", () => {
  assert.equal(gateOnFlag, true);
});

// ---------------------------------------------------------------------------
// 4. A rejection the app did not cancel stays the report's.
// ---------------------------------------------------------------------------
await driver("clearRejections");
await settleBrowserReports();
await driver("rejectForReal", "a read that really failed");
await page.waitForTimeout(300);
const all = await driver("rejections");
const downstreamAll = await driver("downstream");
check("a real rejection is not marked handled", () => {
  const real = all.find((entry) => entry.message === "a read that really failed");
  assert.ok(real, `the deliberate rejection never reached the page: ${JSON.stringify(all)}`);
  assert.equal(real.prevented, false);
});
check("a real rejection reaches the listener registered after the gate", () => {
  assert.ok(downstreamAll.some((entry) => entry.message === "a read that really failed"),
    `the later listener saw: ${JSON.stringify(downstreamAll)}`);
});
check("the browser still reports that real rejection, and reports no cancellation", () => {
  assert.ok(reported.pageErrors.some((entry) => entry.message === "a read that really failed"),
    `pageerrors: ${JSON.stringify(reported.pageErrors.map((entry) => entry.message))}`);
  assert.deepEqual(browserCanceledInPhase(), [], "nothing here cancels anything, so no cancellation may be reported");
});

// ---------------------------------------------------------------------------
// 5. The feature the cancellation rode in on: the reader comes back to the line
//    they left.
// ---------------------------------------------------------------------------
check("the restore still puts the caret and the scroll back where the reader left them", () => {
  assert.equal(gated.restored.line, gated.place.line, `the caret came back at line ${gated.restored.line}, the reader left it at ${gated.place.line}`);
  assert.equal(gated.restored.column, gated.place.column);
  assert.equal(gated.restored.word, gated.place.word);
  assert.ok(Math.abs(gated.restored.scrollTop - gated.place.scrollTop) < 40,
    `scroll ${gated.restored.scrollTop} vs ${gated.place.scrollTop}`);
});

console.log(failures.length ? `\nFAILURES:\n${failures.map((f) => ` - ${f}`).join("\n")}` : "\nall checks passed");

await browser.close();
server.close();
process.exit(failures.length ? 1 : 0);
