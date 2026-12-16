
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
 * - iPhone Safari (WebKit) remembers a scroll element's offset by element
 *   identity — id, class, position — and hands it back to the element a reopened
 *   card creates (measured at 440x956 @3x: scrollTop 0 at commit, an out-of-range
 *   93 by the 400th ms, flakily, after a one-shot reset). The card reopens on
 *   item 2 with item 1 cut off above its top.
 *
 * The fixes are mechanisms, not timings:
 * - the card takes the box the header placement hands it (--top-panel-max-height)
 *   on a phone, so the reading window is the phone's page, not a 60dvh strip;
 * - the scroll element carries a unique id per card instance, so the engine's
 *   saved offset has no element to land on — the reopen is measured to show the
 *   new id and open at item 1, at 450 ms and after the reset window;
 * - the top is additionally re-asserted every frame for 600 ms, covering the
 *   clipped-preview-to-full-prompt swap, where no reopen is involved.
 *
 * The last pass pins the card back to 60dvh and expects the measurement to see
 * the cut on both engines, so the assertions cannot pass by being blind.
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
    scrollerId: scroll.id,
    scrollTop: scroll.scrollTop,
    scrollHeight: scroll.scrollHeight,
    items,
    listRight: list ? box(list).right : null,
    topbarBottom: box(document.querySelector(".app-topbar")).bottom,
    viewport: { width: window.innerWidth, height: window.innerHeight },
  };
};

const assertOpensAtTheStart = (name, m) => {
  assert.ok(m.items.length >= 5, `${name}: the card renders the five-item list, got ${m.items.length}`);
  assert.ok(m.card.top >= m.topbarBottom, `${name}: the card is below the header (card ${m.card.top.toFixed(0)}, bar ${m.topbarBottom.toFixed(0)})`);
  assert.ok(m.card.bottom <= m.viewport.height, `${name}: the card's bottom edge is on the phone screen (${m.card.bottom.toFixed(0)} of ${m.viewport.height})`);
  assert.equal(m.scrollTop, 0, `${name}: the card opens at the prompt's start (scrollTop ${m.scrollTop})`);
  const first = m.items[0];
  assert.ok(first.top >= m.scroll.top - 1,
    `${name}: item 1 is on screen: top ${first.top.toFixed(1)} inside the window from ${m.scroll.top.toFixed(1)}`);
  for (const [i, item] of m.items.entries()) {
    assert.ok(item.left >= m.scroll.left && item.right <= m.scroll.right + 1,
      `${name}: item ${i + 1} is between the card's sides (${item.left.toFixed(1)}..${item.right.toFixed(1)} of ${m.scroll.left.toFixed(1)}..${m.scroll.right.toFixed(1)})`);
  }
  assert.ok(m.listRight <= m.scroll.right + 1, `${name}: the list's text column stays inside the card`);
};

const assertNegativeCut = (name, pinned) => {
  assert.ok(pinned.scrollHeight > pinned.scroll.height + 1,
    `${name}: the 60dvh pin is a window smaller than the prompt (content ${pinned.scrollHeight} vs window ${pinned.scroll.height.toFixed(0)})`);
  const pinnedLast = pinned.items[pinned.items.length - 1];
  assert.ok(pinnedLast.bottom > pinned.scroll.bottom + 1,
    `${name}: the pin cuts the last item: bottom ${pinnedLast.bottom.toFixed(1)} past the window to ${pinned.scroll.bottom.toFixed(1)}`);
};

const pin60dvh = (page) => page.evaluate(() => {
  document.getElementById("negative").textContent =
    ".system-prompt-panel--fit { max-height: 60dvh !important; }";
});

const server = await serve();
const url = `http://127.0.0.1:${server.address().port}/`;

const chromiumBrowser = await chromium.launch();
try {
  const page = await chromiumBrowser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
  page.on("console", (msg) => console.log("CHROMIUM:", msg.text()));
  await page.goto(url, { waitUntil: "networkidle" });
  await page.waitForSelector(".system-prompt-panel .markdown-body ol");
  const m = await page.evaluate(MEASURE);
  assertOpensAtTheStart("chromium 390x844", m);
  // This viewport: the box-fitted card shows the whole prompt with no scroll.
  const last = m.items[m.items.length - 1];
  assert.ok(last.bottom <= m.scroll.bottom + 1,
    `chromium: the last item is not cut: bottom ${last.bottom.toFixed(1)} inside the window to ${m.scroll.bottom.toFixed(1)}`);
  await pin60dvh(page);
  assertNegativeCut("chromium", await page.evaluate(MEASURE));
  console.log("first-prompt-panel-mobile chromium: OK");
} finally {
  await chromiumBrowser.close();
}

const webkitBrowser = await webkit.launch();
try {
  // iPhone 16 Pro Max in Safari with its URL bar: the dynamic viewport the page
  // gets, where the five-item prompt is taller than the reading window and the
  // scroll position is the whole game.
  const page = await webkitBrowser.newPage({ viewport: { width: 440, height: 736 }, hasTouch: true, isMobile: true, deviceScaleFactor: 3 });
  page.on("console", (msg) => console.log("WEBKIT:", msg.text()));
  await page.goto(url, { waitUntil: "networkidle" });
  await page.waitForSelector(".system-prompt-panel .markdown-body ol");
  const m = await page.evaluate(MEASURE);
  assertOpensAtTheStart("webkit 440x736 (iPhone 16 Pro Max, Safari)", m);

  // The restore mechanism, defused: WebKit matches a saved offset to an element
  // by identity. The scroller's id is unique per card instance, so the position
  // the engine remembers has no element to land on.
  const closedId = m.scrollerId;
  assert.ok(closedId, "webkit: the scroller carries an id");
  await page.evaluate(() => {
    const s = document.querySelector(".system-prompt-scroll");
    s.scrollTop = s.scrollHeight;
  });
  const scrolled = await page.evaluate(MEASURE);
  assert.ok(scrolled.scrollTop > 0, `webkit: the prompt is taller than this window, so the position to be restored is real (scrollTop ${scrolled.scrollTop} of ${scrolled.scrollHeight - scrolled.scroll.height})`);
  await page.click("#toggle");
  await page.waitForTimeout(450);
  await page.click("#toggle");
  await page.waitForTimeout(450);
  const mid = await page.evaluate(MEASURE);
  assert.notEqual(mid.scrollerId, closedId,
    `webkit reopen: the card's scroller is a new identity (id ${mid.scrollerId} vs ${closedId}), so the remembered offset cannot be restored`);
  assert.equal(mid.scrollTop, 0,
    `webkit reopen: the card opens at the prompt's start, not on item 2 (scrollTop ${mid.scrollTop} at 450ms)`);
  await page.waitForTimeout(700);
  const reopened = await page.evaluate(MEASURE);
  assert.equal(reopened.scrollTop, 0,
    `webkit reopen: the card is still at the prompt's start when the reader arrives (scrollTop ${reopened.scrollTop})`);
  const first = reopened.items[0];
  assert.ok(first.top >= reopened.scroll.top - 1,
    `webkit reopen: item 1 is on screen: top ${first.top.toFixed(1)} inside the window from ${reopened.scroll.top.toFixed(1)}`);

  await pin60dvh(page);
  assertNegativeCut("webkit", await page.evaluate(MEASURE));
  console.log("first-prompt-panel-mobile webkit: OK");
} finally {
  await webkitBrowser.close();
  server.close();
}

