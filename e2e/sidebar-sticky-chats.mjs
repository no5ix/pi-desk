import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";

/**
 * The Chats section lives in the tree's normal document flow.
 *
 * The Chats header used to stick to the tree's bottom (e5f590781, "Chats
 * pinned to the bottom"); 2e65fa9ce ("fix(sidebar): keep Chats section in
 * normal flow") moved it back: the band follows the Projects content and
 * scrolls with the rest of the tree, as a sibling of the sections, at its
 * measured 38px. This test scrolls the overflowing tree to every offset and
 * asserts the paint geometry of that flow: the band is a static flow child,
 * no project row ever paints below the band's top edge, the Chats rows sit
 * under the band, and scrolling to the end brings the band and the Chats
 * list fully into view. The fitting (short) tree is checked too: the Chats
 * area follows the Projects block with its 4px margin and the free space of
 * a tree that fits sits below it, not above it.
 */
const out = "test-results/sidebar-sticky-chats";
await mkdir(out, { recursive: true });
await build({
  entryPoints: ["e2e/sidebar-sticky-chats.fixture.jsx"],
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
    html,body,#root{margin:0;width:100%;height:100%}#root{display:flex;flex-direction:column}button{font:inherit}
    </style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 420, height: 400 } });
page.on("pageerror", (error) => { throw error; });
await page.goto(base);
await page.waitForSelector(".sidebar-project-tree-group");

const report = await page.evaluate(async () => {
  const scroller = document.querySelector(".sidebar-project-tree");
  const band = document.querySelector(".sidebar-project-tree > .sidebar-chats-header");
  const rows = [...document.querySelectorAll(".sidebar-projects-section-body .session-item")];
  const chats = [...document.querySelectorAll(".sidebar-chats-list .session-item")];
  const max = scroller.scrollHeight - scroller.clientHeight;
  const offsets = Array.from(new Set([0, Math.round(max / 4), Math.round(max / 2), Math.round(max * 3 / 4), max]));
  const problems = [];
  const bandPosition = getComputedStyle(band).position;
  for (const top of offsets) {
    scroller.scrollTop = top;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const s = scroller.getBoundingClientRect();
    const b = band.getBoundingClientRect();
    for (const row of rows) {
      const r = row.getBoundingClientRect();
      if (r.bottom <= s.top || r.top >= s.bottom) continue;
      // In normal flow the Projects section precedes the band, so a visible
      // project row never reaches below the band's top edge.
      if (r.bottom > b.top + 1) {
        problems.push(`offset ${top}: project row "${row.textContent.trim()}" paints ${Math.round(r.bottom - b.top)}px below the Chats band's top`);
      }
    }
    // The Chats rows keep their place under the band (the section follows it).
    for (const chat of chats) {
      const r = chat.getBoundingClientRect();
      if (r.bottom <= s.top || r.top >= s.bottom) continue;
      if (r.top < b.bottom - 1) {
        problems.push(`offset ${top}: chat row "${chat.textContent.trim()}" paints above the band's bottom edge`);
      }
    }
  }
  // The band scrolls with the content: at the tree's end it is fully visible,
  // and the Chats list below it is fully visible with it.
  scroller.scrollTop = max;
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const s = scroller.getBoundingClientRect();
  const b = band.getBoundingClientRect();
  if (b.top < s.top - 1 || b.bottom > s.bottom + 1) {
    problems.push("at the end of the tree the band is not fully in view");
  }
  const chatsVisible = chats.filter((c) => {
    const r = c.getBoundingClientRect();
    return r.top >= s.top - 1 && r.bottom <= s.bottom + 1;
  }).length;
  return { max, offsets, problems, bandPosition, chatsVisible, chatCount: chats.length, bandHeight: Math.round(b.height) };
});

assert.ok(report.max > 300, `the fixture scrolls (${report.max}px)`);
assert.equal(report.bandPosition, "static",
  "the Chats band is a normal-flow child (2e65fa9ce): it follows the Projects content and scrolls with the tree");
assert.equal(report.bandHeight, 38, "the band carries the 12px strip below the 26px label row");
assert.deepEqual(report.problems, [], "no row paints out of the section order at any scroll offset");
assert.equal(report.chatsVisible, report.chatCount, "scrolling to the end brings every Chats row fully into view");

// --- the tree FITS: the Chats area follows the Projects block in flow ---
await page.goto(base + "/?short=1");
await page.waitForSelector(".sidebar-chats-header");
const fit = await page.evaluate(() => {
  const tree = document.querySelector(".sidebar-project-tree");
  const band = document.querySelector(".sidebar-chats-header").getBoundingClientRect();
  const list = document.querySelector(".sidebar-chats-list").getBoundingClientRect();
  const projects = document.querySelector(".sidebar-projects-section-body").getBoundingClientRect();
  return {
    scrollable: tree.scrollHeight - tree.clientHeight > 4,
    treeBottom: tree.getBoundingClientRect().bottom,
    bandTop: band.top,
    listBottom: list.bottom,
    projectsBottom: projects.bottom,
  };
});
assert.equal(fit.scrollable, false, "the short fixture fits the tree (no scrolling)");
assert.ok(Math.abs(fit.bandTop - fit.projectsBottom - 4) < 1.5,
  `the Chats band follows the Projects block with its 4px margin, in flow (gap ${Math.round(fit.bandTop - fit.projectsBottom)}px)`);
assert.ok(fit.treeBottom - fit.listBottom > 40,
  "normal flow leaves the free space of a fitting tree below the Chats rows, not above them");

await browser.close();
server.close();
console.log("sidebar-sticky-chats: ok");
