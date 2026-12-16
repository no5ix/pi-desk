
import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium, webkit } from "playwright";

/**
 * The User First Prompt card on a phone, measured in a browser — Chromium and
 * the WebKit engine iPhone Safari uses.
 *
 * The report: opening the card on a phone showed the numbered list's items 2, 3,
 * 4 and 5 with the first item cut off. Two mechanisms, both measured here:
 * - the card capped itself at 60dvh, and a real five-item first prompt is taller,
 *   so the card was a small scroll window in the middle of the prompt;
 * - iPhone Safari hands a recreated scroll element the position it had when the
 *   card closed (measured at 440x956: scrollTop 0 at commit, 93 by the 400th ms),
 *   so the card reopens mid-list even when the code resets it once.
 *
 * The claims:
 * - the card takes the box the header placement hands it (--top-panel-max-height),
 *   so a five-item prompt reads whole: every item's box — marker and text — sits
 *   inside the card's visible window, in Chromium (390x844) and WebKit (440x956,
 *   iPhone 16 Pro Max);
 * - the window opens at the prompt's start (scrollTop 0, item 1 the first row),
 *   also after a close/reopen cycle in WebKit, where the engine restores the old
 *   position in the frames after mount;
 * - the list never runs past the card's sides.
 *
 * The last pass pins the card back to 60dvh and expects the measurement to see
 * the cut, so the assertions cannot pass by being blind.
 */
const out = "test-results/first-prompt-panel-mobile";
await mkdir(out, { recursive: true });
await build({
  entryPoints: ["e2e/first-prompt-panel-mobile.fixture.jsx"],
  bundle: true,
  platform: "browser",
  outfile: `${out}/fixture.js`,
  jsx: "automatic",
  alias: { "@": process.cwd() },
  define: { "process.env.NODE_ENV": '"production"' },
  logLevel: "warning",
});
const js = await readFile(`${out}/fixture.js`);
const css = (await Promise.all(["app/globals.css", "app/settings.css", "app/native-theme.css"]
  .map((path) => readFile(path, "utf8")))).map((text) => text.replace(/^@import[^;]*;/gm, "")).join("\n");

function serve() {
  const server = createServer((req, res) => {
    if (req.url === "/fixture.js") {
      res.setHeader("Content-Type", "text/javascript");
      res.end(js);
      return;
    }
    if (req.url === "/styles.css") {
      res.setHeader("Content-Type", "text/css");
      res.end(css);
      return;
    }
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><link rel="stylesheet" href="/styles.css"><style id="negative"></style></head>
<body style="margin:0;background:var(--bg)"><div id="root"></div><script src="/fixture.js"></script></body></html>`);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

const MEASURE = () => {
  const box = (el) => {
    const r = el.getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
  };
  const card = document.querySelector(".system-prompt-panel");
  const scroll = document.querySelector(".system-prompt-scroll");
  const list = card.querySelector("ol");
  const items = [...(list ? list.children : [])].map((li) => box(li));
  return {
    card: box(card),
    scroll: box(scroll),
    scrollTop: scroll.scrollTop,
    scrollHeight: scroll.scrollHeight,
    items,
    listRight: list ? box(list).right : null,
    topbarBottom: box(document.querySelector(".app-topbar")).bottom,
    viewport: { width: window.innerWidth, height: window.innerHeight },
  };
};

const assertWhole = (name, m) => {
  assert.ok(m.items.length >= 5, `${name}: the card renders the five-item list, got ${m.items.length}`);
  assert.ok(m.card.top >= m.topbarBottom, `${name}: the card is below the header (card ${m.card.top.toFixed(0)}, bar ${m.topbarBottom.toFixed(0)})`);
  assert.ok(m.card.bottom <= m.viewport.height, `${name}: the card's bottom edge is on the phone screen (${m.card.bottom.toFixed(0)} of ${m.viewport.height})`);
  assert.equal(m.scrollTop, 0, `${name}: the card opens at the prompt's start (scrollTop ${m.scrollTop})`);
  const first = m.items[0];
  const last = m.items[m.items.length - 1];
  assert.ok(first.top >= m.scroll.top - 1,
    `${name}: item 1 is on screen: top ${first.top.toFixed(1)} inside the window from ${m.scroll.top.toFixed(1)}`);
  assert.ok(last.bottom <= m.scroll.bottom + 1,
    `${name}: the last item is not cut: bottom ${last.bottom.toFixed(1)} inside the window to ${m.scroll.bottom.toFixed(1)}`);
  for (const [i, item] of m.items.entries()) {
    assert.ok(item.left >= m.scroll.left && item.right <= m.scroll.right + 1,
      `${name}: item ${i + 1} is between the card's sides (${item.left.toFixed(1)}..${item.right.toFixed(1)} of ${m.scroll.left.toFixed(1)}..${m.scroll.right.toFixed(1)})`);
  }
  assert.ok(m.listRight <= m.scroll.right + 1, `${name}: the list's text column stays inside the card`);
};

const server = await serve();
const url = `http://127.0.0.1:${server.address().port}/`;
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
  page.on("console", (msg) => console.log("CHROMIUM:", msg.text()));
  await page.goto(url, { waitUntil: "networkidle" });
  await page.waitForSelector(".system-prompt-panel .markdown-body ol");
  const m = await page.evaluate(MEASURE);
  assertWhole("chromium 390x844", m);

  // The negative pass: pin the card back to the old 60dvh cap and the
  // measurement has to see the cut.
  await page.evaluate(() => {
    document.getElementById("negative").textContent =
      ".system-prompt-panel--fit { max-height: 60dvh !important; }";
  });
  const pinned = await page.evaluate(MEASURE);
  assert.ok(pinned.scrollHeight > pinned.scroll.height + 1,
    `chromium: the 60dvh pin is a window smaller than the prompt (content ${pinned.scrollHeight} vs window ${pinned.scroll.height.toFixed(0)})`);
  const pinnedLast = pinned.items[pinned.items.length - 1];
  assert.ok(pinnedLast.bottom > pinned.scroll.bottom + 1,
    `chromium: the pin cuts the last item: bottom ${pinnedLast.bottom.toFixed(1)} past the window to ${pinned.scroll.bottom.toFixed(1)}`);
  console.log("first-prompt-panel-mobile chromium: OK");
} finally {
  await browser.close();
}

const webkitBrowser = await webkit.launch();
try {
  // iPhone 16 Pro Max: the logical viewport iPhone Safari gives a web page.
  const page = await webkitBrowser.newPage({ viewport: { width: 440, height: 956 }, hasTouch: true, isMobile: true, deviceScaleFactor: 3 });
  page.on("console", (msg) => console.log("WEBKIT:", msg.text()));
  await page.goto(url, { waitUntil: "networkidle" });
  await page.waitForSelector(".system-prompt-panel .markdown-body ol");
  const m = await page.evaluate(MEASURE);
  assertWhole("webkit 440x956 (iPhone 16 Pro Max)", m);

  // The iPhone Safari restore: scroll to the end, close the card, reopen. WebKit
  // hands the recreated scroller its old position in the frames after mount; the
  // card must open at the top anyway.
  await page.evaluate(() => {
    const s = document.querySelector(".system-prompt-scroll");
    s.scrollTop = s.scrollHeight;
  });
  await page.click("#toggle");
  await page.waitForTimeout(450);
  await page.click("#toggle");
  await page.waitForTimeout(450);
  const mid = await page.evaluate(MEASURE);
  assert.equal(mid.scrollTop, 0,
    `webkit reopen: the card opens at the prompt's start, not on item 2 (scrollTop ${mid.scrollTop} at 450ms)`);
  // And it stays at the top once the reset window ends: the engine's restored
  // offset must not survive as the reading position the user meets.
  await page.waitForTimeout(700);
  const reopened = await page.evaluate(MEASURE);
  assert.equal(reopened.scrollTop, 0,
    `webkit reopen: the card is still at the prompt's start when the reader arrives (scrollTop ${reopened.scrollTop})`);
  const first = reopened.items[0];
  assert.ok(first.top >= reopened.scroll.top - 1,
    `webkit reopen: item 1 is on screen: top ${first.top.toFixed(1)} inside the window from ${reopened.scroll.top.toFixed(1)}`);
  const last = reopened.items[reopened.items.length - 1];
  assert.ok(last.bottom <= reopened.scroll.bottom + 1,
    `webkit reopen: the last item is not cut: bottom ${last.bottom.toFixed(1)} inside the window to ${reopened.scroll.bottom.toFixed(1)}`);

  // The negative pass on WebKit too: the 60dvh cap cuts the same list.
  await page.evaluate(() => {
    document.getElementById("negative").textContent =
      ".system-prompt-panel--fit { max-height: 60dvh !important; }";
  });
  const pinned = await page.evaluate(MEASURE);
  assert.ok(pinned.scrollHeight > pinned.scroll.height + 1,
    `webkit: the 60dvh pin is a window smaller than the prompt (content ${pinned.scrollHeight} vs window ${pinned.scroll.height.toFixed(0)})`);
  console.log("first-prompt-panel-mobile webkit: OK");
} finally {
  await webkitBrowser.close();
  server.close();
}

