import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";

/**
 * "Show 5 more" inside the animated project fold, measured in a browser, in the
 * states the real sidebar reaches: settled open, reduced motion, and a click
 * that lands while the opening transition is still in flight.
 *
 * The group carries ten always-visible rows (pinned / running / Send Later /
 * unread), the auto-toc shape that made the first click on "Show 5 more" draw
 * the same ten rows: the window rule multiplied the page into the five-row
 * base and took the max against the always-visible count, so page one was
 * max(10, 10) = 10 — nothing. Every click must add five rows on top of the
 * base, and every mounted row must be visible once the fold has settled.
 */
const out = "test-results/sidebar-show-more";
await mkdir(out, { recursive: true });
await build({
  entryPoints: ["e2e/sidebar-show-more.fixture.jsx"],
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
    </style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const foldState = (page) => page.$eval(".sidebar-project-tree-children", (el) => ({
  dataFold: el.getAttribute("data-fold"),
  inlineHeight: el.style.height,
  offsetHeight: el.offsetHeight,
  scrollHeight: el.scrollHeight,
  rows: [...el.querySelectorAll(".session-item")].map((r) => r.getBoundingClientRect().bottom),
}));
const visibleCount = (s) => s.rows.filter((bottom) => bottom <= s.offsetHeight + 1).length;

async function scenario(name, { reducedMotion, clickDelay }) {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 420, height: 1400 } });
  page.on("pageerror", (error) => { throw error; });
  if (reducedMotion) await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(base);
  await page.waitForSelector(".sidebar-project-tree-group");

  // Open the project: the ten always-visible rows, no recency page yet.
  await page.click(".sidebar-project-tree-row");
  await page.waitForTimeout(clickDelay);
  const opened = await foldState(page);
  assert.ok(opened.rows.length === 10,
    `${name}: the open window shows the always-visible base, saw ${opened.rows.length}`);

  // Click "Show 5 more". The window must grow by five rows on the FIRST click.
  await page.click(".sidebar-project-tree-show-more");
  await page.waitForTimeout(120);
  const afterFirst = await foldState(page);
  assert.ok(afterFirst.rows.length === 15,
    `${name}: the first click grows the window 10→15, saw ${afterFirst.rows.length} `
    + `(fold height ${afterFirst.offsetHeight}px, content ${afterFirst.scrollHeight}px, data-fold ${afterFirst.dataFold})`);

  // Give any in-flight fold transition its full time; every mounted row is visible.
  await page.waitForTimeout(500);
  const settled = await foldState(page);
  assert.ok(visibleCount(settled) === 15,
    `${name}: every row of the first page is visible after settling: `
    + `${visibleCount(settled)}/${settled.rows.length} (height ${settled.offsetHeight}px, content ${settled.scrollHeight}px)`);

  // And the gesture repeats: the second page arrives the same way, fully visible.
  await page.click(".sidebar-project-tree-show-more");
  await page.waitForTimeout(300);
  const afterSecond = await foldState(page);
  assert.ok(afterSecond.rows.length === 20, `${name}: the second click grows the window 15→20, saw ${afterSecond.rows.length}`);
  assert.ok(visibleCount(afterSecond) === 20,
    `${name}: every row of the second page is visible: `
    + `${visibleCount(afterSecond)}/${afterSecond.rows.length} (height ${afterSecond.offsetHeight}px, content ${afterSecond.scrollHeight}px)`);
  await browser.close();
  console.log(`${name}: ok (10 → 15 → 20 rows, all visible)`);
}

await scenario("settled-open", { reducedMotion: false, clickDelay: 500 });
await scenario("mid-animation", { reducedMotion: false, clickDelay: 80 });
await scenario("rapid", { reducedMotion: false, clickDelay: 20 });
await scenario("reduced-motion", { reducedMotion: true, clickDelay: 300 });

server.close();
console.log("sidebar-show-more: ok");
