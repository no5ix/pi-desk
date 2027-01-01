import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";

/**
 * The File List panel on the right sidebar opens and closes with a real
 * transition (the report: "the File list panel's appearance and disappearance
 * should have a proper and smooth transition animation").
 *
 * The column is kept mounted between toggles, so its `hidden` = `display: none`
 * flip was one frame: no start state, no movement. The phase machine (AppShell)
 * keeps the element visible while `lib/panel-fold-motion.ts` animates the width
 * 0 → the resizer's number and back, and the CSS keeps the inner column at the
 * resting width so the tree slides behind the plate's edge instead of squashing.
 * This bundles the real engine and the real CSS over the panel's DOM contract
 * (e2e/file-tree-fold.fixture.jsx) and samples every animation frame.
 */
const out = "test-results/file-tree-fold";
await mkdir(out, { recursive: true });
await build({
  entryPoints: ["e2e/file-tree-fold.fixture.jsx"],
  bundle: true,
  platform: "browser",
  outfile: `${out}/fixture.js`,
  jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"' },
  alias: { "@": process.cwd() },
  logLevel: "warning",
});
const js = await readFile(`${out}/fixture.js`);
const css = (await Promise.all(["app/globals.css", "app/settings.css", "app/native-theme.css"]
  .map((path) => readFile(path, "utf8")))).map((text) => text.replace(/^@import[^;]*;/gm, "")).join("\n");
const server = createServer((req, res) => {
  if (req.url === "/fixture.js") {
    res.setHeader("Content-Type", "text/javascript");
    res.end(js);
    return;
  }
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}
    html,body,#root{margin:0;width:100%;height:100%}button{font:inherit}
    .right-panel-editor{flex:1;min-width:0}
    </style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
page.on("pageerror", (error) => { throw error; });
await page.goto(base);
await page.waitForSelector(".file-tree-toggle");

async function clickAndSample() {
  return page.evaluate(async () => {
    const panel = document.querySelector("#file-tree-panel");
    const row = document.querySelector(".file-tree-row");
    const samples = [];
    const t0 = performance.now();
    document.querySelector(".file-tree-toggle").click();
    await new Promise((resolve) => {
      const tick = () => {
        const r = panel.getBoundingClientRect();
        samples.push({
          t: Math.round(performance.now() - t0),
          w: Math.round(r.width),
          display: getComputedStyle(panel).display,
          inner: row ? Math.round(row.getBoundingClientRect().width) : -1,
          inline: panel.style.width,
        });
        if (performance.now() - t0 > 520) return resolve();
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    return samples;
  });
}

// --- open: the plate slides from zero to the resizer's width ------------------------
const open = (await clickAndSample()).filter((s) => s.display !== "none");
assert.ok(open.length > 15, `frame sampling ran (${open.length} frames)`);
const first = open[0];
assert.ok(first.w < 240,
  `the first painted frame is not the full width (${first.w}px): the slide starts from zero`);
const midOpen = open.find((s) => s.w > 0 && s.w < 240);
assert.ok(midOpen, `the opening passes through mid-slide frames (${midOpen ? midOpen.w : "none"}px)`);
const openEnd = open[open.length - 1];
assert.equal(openEnd.w, 240, "the plate arrives at the resizer's width");
assert.equal(openEnd.inline, "", "the inline width is released back to the layout at the end");
assert.ok(open[open.length - 2].w <= 240, "the arrival is the top of the curve, not an overshoot");
let openMax = 0;
for (let i = 1; i < open.length; i += 1) openMax = Math.max(openMax, Math.abs(open[i].w - open[i - 1].w));
assert.ok(openMax < 240 / 3, `the opening is continuous: largest frame step ${openMax}px of 240px`);
for (const sample of open) {
  assert.ok(sample.inner === 240, `the tree keeps its full width behind the sliding plate (${sample.inner}px)`);
}

// --- close: the plate slides out and the column goes back to `hidden` ---------------
const close = await clickAndSample();
const closeMoving = close.filter((s) => s.display !== "none");
if (process.env.FOLD_DEBUG) console.log(JSON.stringify(close));
assert.ok(closeMoving.length > 15, `the closing runs on frames (${closeMoving.length})`);
assert.ok(closeMoving[0].w <= 240, `the closing starts from the plate's live width (${closeMoving[0].w}px)`);
const midClose = closeMoving.find((s) => s.w > 0 && s.w < 240);
assert.ok(midClose, `the closing passes through mid-slide frames (${midClose ? midClose.w : "none"}px)`);
let closeMax = 0;
for (let i = 1; i < closeMoving.length; i += 1) closeMax = Math.max(closeMax, Math.abs(closeMoving[i].w - closeMoving[i - 1].w));
assert.ok(closeMax < 240 / 3, `the closing is continuous: largest frame step ${closeMax}px of 240px`);
const hiddenTail = close.filter((s) => s.display === "none");
assert.ok(hiddenTail[0].w === 0, "the column goes back to `hidden` only when its width has reached zero");
assert.ok(close[closeMoving.length - 1].w < 8, "the last visible frame is at zero");

// --- rapid clicking: the reversal rides the width it reached -------------------------
const rapid = await page.evaluate(async () => {
  const panel = document.querySelector("#file-tree-panel");
  const samples = [];
  const t0 = performance.now();
  document.querySelector(".file-tree-toggle").click(); // open
  await new Promise((resolve) => setTimeout(resolve, 90));
  document.querySelector(".file-tree-toggle").click(); // close mid-flight
  await new Promise((resolve) => {
    const tick = () => {
      samples.push({ w: Math.round(panel.getBoundingClientRect().width), display: getComputedStyle(panel).display });
      if (performance.now() - t0 > 700) return resolve();
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  return samples;
});
let rapidMax = 0;
for (let i = 1; i < rapid.length; i += 1) rapidMax = Math.max(rapidMax, Math.abs(rapid[i].w - rapid[i - 1].w));
assert.ok(rapidMax < 240 / 3, `a mid-flight reversal stays continuous: largest frame step ${rapidMax}px`);
assert.equal(rapid[rapid.length - 1].display, "none", "the rapid sequence ends hidden");
assert.equal(rapid[rapid.length - 1].w, 0, "the rapid sequence ends at zero width");


// --- repeated complete cycles: every toggle must remain operable --------------------
for (let cycle = 1; cycle <= 3; cycle += 1) {
  const cycleOpen = await clickAndSample();
  const visibleOpen = cycleOpen.filter((sample) => sample.display !== "none");
  assert.ok(visibleOpen.length > 15, `cycle ${cycle}: reopening keeps the panel mounted and visible`);
  assert.ok(visibleOpen.some((sample) => sample.w > 0 && sample.w < 240),
    `cycle ${cycle}: reopening has intermediate animation frames`);
  assert.equal(visibleOpen.at(-1).w, 240, `cycle ${cycle}: reopening reaches full width`);

  const cycleClose = await clickAndSample();
  const visibleClose = cycleClose.filter((sample) => sample.display !== "none");
  assert.ok(visibleClose.length > 15, `cycle ${cycle}: closing remains visible during the slide`);
  assert.ok(visibleClose.some((sample) => sample.w > 0 && sample.w < 240),
    `cycle ${cycle}: closing has intermediate animation frames`);
  assert.equal(cycleClose.at(-1).display, "none", `cycle ${cycle}: closing reaches hidden state`);
}

await browser.close();
server.close();
console.log("file-tree-fold: ok");
