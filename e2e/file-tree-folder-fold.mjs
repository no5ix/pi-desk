import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";

/**
 * The File list panel's folder fold, in a browser.
 *
 * Expanding a folder used to paint its rows in one frame and collapsing it removed
 * them in one frame, while the branch panel beside it slid — the children box was a
 * bare div. The fold now runs on lib/sidebar-fold-motion.ts, the engine the branch
 * panel's group folders use: the box's own height moves in pixels, a closing box
 * keeps its rows mounted until the height reaches zero, and an opening box follows
 * the rows that land from the async listing mid-flight. This measures all of it
 * from the frames; reduced motion keeps the same state with none of the motion.
 */
const ROOT = "/repo/app";
const aTs = ROOT + "/src/a.ts";
// During a fold exactly one box on the page carries [data-fold] (every fold runs to
// its end before the next click in this file), so the state attribute is the box's
// identity. A settled box is keyed by the rows it owns: the direct wrapper children
// of the src box are the rows the folder listed.
const openingBox = '.file-tree-children[data-fold="opening"]';
const closingBox = '.file-tree-children[data-fold="closing"]';
const srcBoxSettled = `.file-tree-children:has(> div > .file-tree-row[data-file-path="${aTs}"])`;
const srcRow = `.file-tree-row[data-file-path="${ROOT}/src"]`;
const aRow = `.file-tree-row[data-file-path="${aTs}"]`;
const nestedRow = `.file-tree-row[data-file-path="${ROOT}/src/components"]`;

const out = "test-results/file-tree-folder-fold";
await mkdir(out, { recursive: true });
await build({
  bundle: true,
  platform: "browser",
  format: "iife",
  jsx: "automatic",
  alias: { "@": process.cwd() },
  define: { "process.env.NODE_ENV": '"production"' },
  loader: { ".svg": "dataurl", ".ttf": "base64", ".woff2": "base64", ".woff": "base64" },
  entryPoints: ["e2e/file-tree-folder-fold.fixture.jsx"],
  outfile: `${out}/fixture.js`,
  logLevel: "warning",
});

const css = (await Promise.all(["app/globals.css", "app/settings.css", "app/native-theme.css"]
  .map((path) => readFile(path, "utf8"))))
  .map((text) => text.replace(/^@import[^;]*;/gm, ""))
  .join("\n");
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
const context = await browser.newContext({ viewport: { width: 380, height: 1200 } });
const page = await context.newPage();
const pageErrors = [];
page.on("pageerror", (error) => pageErrors.push(String(error?.stack ?? error?.message ?? error)));
page.on("console", (message) => {
  if (message.type() === "error") pageErrors.push(`console.error: ${message.text()}`);
});

/** One height sample per animation frame, from the first frame the click lands. */
const sampleFrames = (selector, frames) => page.evaluate(
  ([sel, n]) => new Promise((resolve) => {
    const samples = [];
    let taken = 0;
    const tick = () => {
      const el = document.querySelector(sel);
      samples.push(el
        ? { height: Math.round(el.getBoundingClientRect().height * 100) / 100, cssHeight: el.style.height }
        : null);
      if (++taken >= n) resolve(samples);
      else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }),
  [selector, frames],
);
const settle = () => page.waitForTimeout(500);
const heights = (samples) => samples.filter(Boolean).map((s) => s.height);
const distinct = (samples) => new Set(heights(samples)).size;

await page.goto(url);
await page.waitForSelector(srcRow);

// The tree mounts open at the root and animates nothing: no box carries [data-fold].
assert.equal(await page.locator(".file-tree-children[data-fold]").count(), 0,
  "a freshly opened tree plays no fold (the root box is settled open)");

// The chevron turns on the fold's curve, not faster than the box beside it.
const chevronCurve = await page.evaluate((root) => {
  const svg = document.querySelector('.file-tree-row[data-file-path="' + root + '"] svg');
  return getComputedStyle(svg).transitionDuration;
}, ROOT);
assert.equal(chevronCurve, "0.24s", "the chevron rides --dur-fold (240ms), in step with the box");

// Expanding: the box grows through real intermediate heights, follows the rows
// that land 40ms late, and releases its height back to the layout when it settles.
await page.click(srcRow);
const openSamples = await sampleFrames(openingBox, 30);
const openHeights = heights(openSamples);
assert.ok(openHeights.length >= 12, "the opening box is on screen for most of the sample");
assert.ok(openHeights[0] < 5, `the opening starts at zero, saw ${openHeights[0]}`);
const openFinal = openHeights[openHeights.length - 1];
assert.ok(openFinal > 40, `the opening reaches the rows' height, saw ${openFinal}`);
assert.ok(distinct(openSamples) >= 5, `the opening moves through intermediate heights, saw ${[...new Set(openHeights)].join(", ")}`);
for (let i = 1; i < openHeights.length; i += 1) {
  assert.ok(openHeights[i] >= openHeights[i - 1] - 0.5, `the opening never jumps back (frame ${i}: ${openHeights[i]} < ${openHeights[i - 1]})`);
}
await settle();
assert.equal(await page.locator(".file-tree-children[data-fold]").count(), 0, "a settled box carries no [data-fold]");
const openRestHeight = await page.evaluate((sel) => document.querySelector(sel).style.height, srcBoxSettled);
assert.equal(openRestHeight, "", "the settled box is at the layout's height, not a locked pixel height");
assert.ok(await page.locator(aRow).count() >= 1, "the listed rows stay after the opening");

// Collapsing: the rows stay mounted while the box shrinks through intermediate
// heights, and they unmount when the height reaches zero — not before.
const rowsBefore = await page.locator(srcBoxSettled + " .file-tree-row").count();
assert.ok(rowsBefore >= 3, "the open box owns its rows");
await page.click(srcRow);
const closeSamples = await sampleFrames(closingBox, 30);
const closeHeights = heights(closeSamples);
assert.ok(closeHeights[0] > 40, `the closing starts at the full height, saw ${closeHeights[0]}`);
assert.ok(distinct(closeSamples) >= 5, `the closing moves through intermediate heights, saw ${[...new Set(closeHeights)].join(", ")}`);
for (let i = 1; i < closeHeights.length; i += 1) {
  assert.ok(closeHeights[i] <= closeHeights[i - 1] + 0.5, `the closing never grows back (frame ${i})`);
}
assert.ok(closeHeights[closeHeights.length - 1] < 5, `the closing lands at zero, saw ${closeHeights[closeHeights.length - 1]}`);
await settle();
assert.equal(await page.locator(aRow).count(), 0, "the closing rows unmount at the end of the motion");

// A nested open subtree folds inside the one box of its parent: one motion.
await page.click(srcRow);
await settle();
await page.click(nestedRow);
await settle();
assert.equal(await page.locator(".file-tree-children[data-fold]").count(), 0, "nested boxes settle open");
await page.click(srcRow);
const midRows = await page.evaluate((sel) => document.querySelectorAll(sel + " .file-tree-row").length, closingBox);
assert.ok(midRows >= 5, `the closing parent carries the nested subtree, saw ${midRows} rows`);
await settle();
assert.equal(await page.locator(nestedRow).count(), 0, "the nested rows fold away with the parent");
assert.equal(await page.locator(".file-tree-children[data-fold]").count(), 0, "the nested box went with its parent");

// Reduced motion: the same state, none of the motion.
await page.emulateMedia({ reducedMotion: "reduce" });
await page.click(srcRow);
const reducedSamples = await sampleFrames(openingBox, 10);
for (const sample of reducedSamples.filter(Boolean)) {
  assert.equal(sample.cssHeight, "", "reduced motion locks no pixel height — the box is at the layout's height");
}
await settle();
assert.ok(await page.locator(srcBoxSettled + " .file-tree-row").count() >= 3, "the rows are simply there");
await page.click(srcRow);
const survivedFrames = await page.evaluate((sel) => new Promise((resolve) => {
  let frames = 0;
  const tick = () => {
    if (!document.querySelector(sel)) {
      resolve(frames);
      return;
    }
    if (++frames > 3) {
      resolve(frames);
      return;
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}), closingBox);
assert.ok(survivedFrames <= 1, `reduced motion closes at once, the closing box survived ${survivedFrames} frames`);

assert.deepEqual(pageErrors, [], "no page errors");

await browser.close();
server.close();
console.log("file-tree folder fold: expansion, collapse, nested fold and reduced motion all measured");
