import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";

/**
 * No project session paints below the sticky Chats row, at any scroll offset.
 *
 * The Chats header sticks to the tree's bottom and its opaque surface is what
 * project rows slide under. The scroller's `padding-bottom: 12px` sits inside
 * the sticky element's constraint box, so a 26px band left a 12px strip at the
 * bottom of the tree where sliding rows stayed visible — "the Projects session
 * is displayed below the Chats row" (with the picture: the Chats title row and
 * a session row right under it, at the sidebar's bottom edge). The band grew
 * its own 12px strip; this test scrolls to every offset and asserts the paint
 * geometry: the visible part of every project row ends at the band's top, and
 * nothing of it shows below the band's bottom.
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
  for (const top of offsets) {
    scroller.scrollTop = top;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const s = scroller.getBoundingClientRect();
    const b = band.getBoundingClientRect();
    // The band covers the tree's bottom edge to the last pixel of the scroller.
    if (top < max && Math.abs(b.bottom - s.bottom) > 1) {
      problems.push(`offset ${top}: the band floats ${Math.round(s.bottom - b.bottom)}px above the tree's bottom edge`);
    }
    for (const row of rows) {
      const r = row.getBoundingClientRect();
      if (r.bottom <= s.top || r.top >= s.bottom) continue;
      const belowBand = Math.min(r.bottom, s.bottom) - b.bottom;
      if (belowBand > 1) {
        problems.push(`offset ${top}: project row "${row.textContent.trim()}" paints ${Math.round(belowBand)}px below the Chats band`);
      }
      const crossingIntoBand = r.bottom > b.top + 1 && r.top < b.top;
      const visibleUnderBand = r.top >= b.top && r.top < b.bottom && r.bottom > b.bottom;
      if (crossingIntoBand && visibleUnderBand) {
        problems.push(`offset ${top}: project row "${row.textContent.trim()}" straddles the band`);
      }
    }
  }
  // The chats under its header are the section, not the bug: they exist.
  const chatsVisible = chats.filter((c) => {
    const r = c.getBoundingClientRect();
    const b2 = band.getBoundingClientRect();
    return r.top >= b2.bottom - 1 && r.bottom <= scroller.getBoundingClientRect().bottom + 1;
  }).length;
  return { max, offsets, problems, chatsVisible, bandHeight: Math.round(band.getBoundingClientRect().height) };
});

assert.ok(report.max > 300, `the fixture scrolls (${report.max}px)`);
assert.equal(report.bandHeight, 38, "the sticky band carries the 12px strip below the 26px label row");
assert.deepEqual(report.problems, [], "no project session paints below the sticky Chats row at any scroll offset");

// --- the tree FITS: the Chats area is the tree's bottom area, not a floating row ---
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
assert.ok(fit.listBottom >= fit.treeBottom - 14 && fit.listBottom <= fit.treeBottom - 10,
  `the Chats rows end at the tree's bottom edge (list ${Math.round(fit.listBottom)}, tree ${Math.round(fit.treeBottom)})`);
assert.ok(fit.bandTop - fit.projectsBottom > 40,
  `the free space sits ABOVE the Chats area, not below it (gap ${Math.round(fit.bandTop - fit.projectsBottom)}px)`);

await browser.close();
server.close();
console.log("sidebar-sticky-chats: ok");
