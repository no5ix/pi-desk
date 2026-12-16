
import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";

/**
 * The User First Prompt card on a phone, measured in a browser.
 *
 * The report: opening the card on a phone showed the numbered list's items 2, 3,
 * 4 and 5 with the first item cut off — the card caps itself at 60dvh, and a real
 * five-item first prompt is taller, so the card was a small scroll window in the
 * middle of the prompt: the reader saw the middle of the list and had to hunt for
 * the ends.
 *
 * The claims are measurable:
 * - on a phone the card takes the box the header placement hands it
 *   (`--top-panel-max-height`), so a five-item prompt reads whole: every item's
 *   box — the marker and the text — sits inside the card's visible window;
 * - the scroll window opens at the top (scrollTop 0): item 1 is the first row;
 * - the list never runs past the card's sides (the markers are inside).
 *
 * The last pass pins the card back to 60dvh and expects the measurement to see the
 * cut, so the assertions cannot pass by being blind.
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
    res.end(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/styles.css"><style id="negative"></style></head>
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
    cardMaxHeight: getComputedStyle(card).maxHeight,
    scroll: box(scroll),
    scrollTop: scroll.scrollTop,
    scrollHeight: scroll.scrollHeight,
    items,
    listRight: list ? box(list).right : null,
    firstItemLeft: items.length ? items[0].left : null,
    topbarBottom: box(document.querySelector(".app-topbar")).bottom,
    viewport: { width: window.innerWidth, height: window.innerHeight },
  };
};

const server = await serve();
const url = `http://127.0.0.1:${server.address().port}/`;
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
  page.on("console", (msg) => console.log("PAGE:", msg.text()));
  await page.goto(url, { waitUntil: "networkidle" });
  await page.waitForSelector(".system-prompt-panel .markdown-body ol");
  const m = await page.evaluate(MEASURE);

  assert.ok(m.items.length >= 5, `the card renders the five-item list, got ${m.items.length}`);

  // The card sits under the header and inside the phone.
  assert.ok(m.card.top >= m.topbarBottom, `the card is below the header (card ${m.card.top.toFixed(0)}, bar ${m.topbarBottom.toFixed(0)})`);
  assert.ok(m.card.bottom <= m.viewport.height, `the card's bottom edge is on the phone screen (${m.card.bottom.toFixed(0)} of ${m.viewport.height})`);

  // The whole list is visible: item 1 starts at the top of the window and item 5
  // ends inside it. A card that caps below the prompt cuts them.
  assert.equal(m.scrollTop, 0, `the card opens at the prompt's start (scrollTop ${m.scrollTop})`);
  const first = m.items[0];
  const last = m.items[m.items.length - 1];
  assert.ok(first.top >= m.scroll.top - 1,
    `item 1 is on screen: top ${first.top.toFixed(1)} inside the window from ${m.scroll.top.toFixed(1)}`);
  assert.ok(last.bottom <= m.scroll.bottom + 1,
    `the last item is not cut: bottom ${last.bottom.toFixed(1)} inside the window to ${m.scroll.bottom.toFixed(1)}`);

  // Nothing runs past the card's sides — the markers and the prose are inside.
  for (const [i, item] of m.items.entries()) {
    assert.ok(item.left >= m.scroll.left && item.right <= m.scroll.right + 1,
      `item ${i + 1} is between the card's sides (${item.left.toFixed(1)}..${item.right.toFixed(1)} of ${m.scroll.left.toFixed(1)}..${m.scroll.right.toFixed(1)})`);
  }
  assert.ok(m.listRight <= m.scroll.right + 1, `the list's text column stays inside the card`);

  // The negative pass: pin the card back to the old 60dvh cap and the measurement
  // has to see the cut — the same five items no longer fit the window.
  await page.evaluate(() => {
    document.getElementById("negative").textContent =
      ".system-prompt-panel--fit { max-height: 60dvh !important; }";
  });
  const pinned = await page.evaluate(MEASURE);
  assert.ok(pinned.scrollHeight > pinned.scroll.height + 1,
    `the 60dvh pin is a window smaller than the prompt (content ${pinned.scrollHeight} vs window ${pinned.scroll.height.toFixed(0)})`);
  const pinnedLast = pinned.items[pinned.items.length - 1];
  assert.ok(pinnedLast.bottom > pinned.scroll.bottom + 1,
    `the pin cuts the last item: bottom ${pinnedLast.bottom.toFixed(1)} past the window to ${pinned.scroll.bottom.toFixed(1)}`);

  console.log("first-prompt-panel-mobile: OK");
  console.log(JSON.stringify({ card: m.card, scroll: m.scroll, items: m.items.length, pinned: pinned.scrollHeight }, null, 1));
} finally {
  await browser.close();
  server.close();
}

