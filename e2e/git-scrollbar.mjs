/**
 * The Git view's scrollbars, measured in a real page.
 *
 * What the reader asked for: no scrollbar down the side of the Git panel while nothing
 * moves, and a thumb that appears while they scroll. The sheet paints the thumb for a box
 * that carries `is-scrolling`, and `hooks/useOverlayScrollbar.ts` puts that class on the
 * box that scrolled, from one capture-phase listener on the panel's root — the same hook and
 * the same paint rule the file tree, the sidebar's tree, the Artifacts list and the
 * conversation's scrollport use.
 *
 * Nothing in a source grep answers the question, and the three ways this breaks are all
 * invisible to a screenshot of a resting page:
 *
 *  - the reveal never lands, because `scroll` does not bubble and a bubbling root listener
 *    hears the root and none of the twelve boxes inside it;
 *  - the thumb fills the whole scrollbar box, because the `background` shorthand resets the
 *    sheet's `background-clip: padding-box` — the bar steps wider and every row re-flows
 *    under the pointer at the moment the reader starts scrolling;
 *  - a panel action flashes a bar: locating a commit scrolls the log and the tree by
 *    itself, and the row's own one-second flash is already the news.
 *
 * So this measures, in Chromium, over the real panel (the fixture's repository,
 * `e2e/git-panel.fixture.jsx`):
 *
 *  1. a scrollable box at rest paints **no** thumb, in every column of the view;
 *  2. a wheel over that box paints one, in the app's thumb ink, with the sheet's inset
 *     border and `background-clip: padding-box` still in place;
 *  3. the thumb fades back to nothing on its own;
 *  4. a row's box is the same width with a thumb and without one;
 *  5. a scroll the reader did not cause paints nothing.
 *
 * Run it directly: `node e2e/git-scrollbar.mjs`.
 */
import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";
import { stubMonaco } from "./support/esbuild-stub.mjs";

const out = "test-results/git-scrollbar";
await mkdir(out, { recursive: true });
await build({
  bundle: true,
  platform: "browser",
  jsx: "automatic",
  alias: { "@": process.cwd() },
  define: { "process.env.NODE_ENV": '"production"' },
  logLevel: "warning",
  plugins: [stubMonaco],
  entryPoints: ["e2e/git-panel.fixture.jsx"],
  outfile: `${out}/fixture.js`,
});

const css = (await Promise.all(["app/globals.css", "app/settings.css", "app/native-theme.css"]
  .map((path) => readFile(path, "utf8")))).map((text) => text.replace(/^@import[^;]*;/gm, "")).join("\n");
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
const pageErrors = [];
const context = await browser.newContext({ viewport: { width: 1100, height: 240 }, deviceScaleFactor: 2, colorScheme: "light" });
const page = await context.newPage();
page.on("pageerror", (error) => pageErrors.push(error.message));
page.on("console", (message) => { if (message.type() === "error") pageErrors.push(`console: ${message.text()}`); });

/** The thumb as the browser paints it, plus the box's own geometry. */
const thumbOf = (page, selector) => page.locator(selector).first().evaluate((el) => {
  const cs = getComputedStyle(el, "::-webkit-scrollbar-thumb");
  const row = el.querySelector(".git-branch-row, .git-log-row, .git-change-row, .git-shelf-row, .git-file-row");
  const box = row?.getBoundingClientRect();
  return {
    color: cs.backgroundColor,
    borderTopWidth: cs.borderTopWidth,
    backgroundClip: cs.backgroundClip,
    marked: el.classList.contains("is-scrolling"),
    overflowY: getComputedStyle(el).overflowY,
    scrollable: el.scrollHeight - el.clientHeight,
    rowWidth: box ? Math.round(box.width * 10) / 10 : null,
    barWidth: (() => {
      const style = getComputedStyle(el);
      return `${style.scrollbarGutter}/${style.paddingRight}`;
    })(),
  };
});

const TRANSPARENT = "rgba(0, 0, 0, 0)";

try {
  await page.goto(`${url}?theme=light`);
  await page.waitForSelector("#git-panel .git-branch-row", { timeout: 15_000 });
  // The commit's own boxes exist once a commit is read, so open one: the message, its
  // files and its diff are the bottom of the same column and are scroll boxes too.
  await page.locator("#git-panel .git-log-row").first().click();
  await page.waitForSelector("#git-panel .git-commit-detail-message", { timeout: 10_000 });

  const boxes = [
    { label: "the branches tree", selector: "#git-panel .git-tree-scroll", require: true },
    { label: "the commits log", selector: "#git-panel .git-log-scroll", require: true },
    { label: "one commit's message", selector: "#git-panel .git-commit-detail-message", require: true },
    { label: "one commit's files", selector: "#git-panel .git-commit-files-list", require: true },
  ];

  for (const { label, selector, require: mustScroll } of boxes) {
    const at = await thumbOf(page, selector);
    if (!mustScroll && at.scrollable <= 0) continue;
    assert.ok(at.scrollable > 0, `${label}: the box overflows (${at.scrollable}px), so the check measures a real scroll`);
    assert.equal(at.overflowY, "auto", `${label}: the sheet makes it a scroll box`);
    // 1. at rest: no thumb.
    assert.equal(at.color, TRANSPARENT, `${label}: nothing scrolls, so no thumb is painted (${at.color})`);

    // 2. the reader scrolls: the thumb appears, with the sheet's inset kept.
    const box = await page.locator(selector).first().boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    const rowWidthBefore = at.rowWidth;
    await page.mouse.wheel(0, 120);
    await page.waitForTimeout(120);
    const moved = await page.locator(selector).first().evaluate((el) => el.scrollTop);
    assert.ok(moved > 0, `${label}: the wheel moved the box (scrollTop ${moved})`);
    const during = await thumbOf(page, selector);
    assert.ok(during.marked, `${label}: the scrolling box is marked, from the panel root's capture-phase listener`);
    assert.notEqual(during.color, TRANSPARENT, `${label}: a thumb is painted while the box moves`);
    assert.equal(during.borderTopWidth, "2px", `${label}: the thumb keeps the sheet's 2px inset`);
    assert.equal(during.backgroundClip, "padding-box",
      `${label}: the reveal never resets background-clip, which would widen the bar and re-flow the rows`);
    if (rowWidthBefore !== null) {
      assert.equal(during.rowWidth, rowWidthBefore,
        `${label}: the row is the same width with a thumb and without one (${rowWidthBefore} → ${during.rowWidth}; gutter ${at.barWidth})`);
    }

    // 3. it fades away by itself.
    await page.waitForTimeout(1200);
    const after = await thumbOf(page, selector);
    assert.equal(after.marked, false, `${label}: the mark comes off after the last scroll`);
    assert.equal(after.color, TRANSPARENT, `${label}: the thumb fades back to nothing`);
  }

  // 5. a scroll the reader did not cause paints nothing: locating is the row's flash, not a bar.
  const tree = page.locator("#git-panel .git-tree-scroll");
  await tree.evaluate((el) => { el.scrollTop = 60; });
  await page.waitForTimeout(80);
  const programmatic = await thumbOf(page, "#git-panel .git-tree-scroll");
  assert.equal(programmatic.marked, false, "a programmatic scroll reveals no thumb");
  assert.equal(programmatic.color, TRANSPARENT, "and paints nothing");
  await tree.evaluate((el) => { el.scrollTop = 0; });

  // The Commit tab's lists answer the same rule (the staging page's own scroll boxes).
  // The tabs wear a glyph, so the label is the button's accessible name, not its text.
  const commitTab = page.locator('#git-panel .git-tab[aria-label="Commit"]').first();
  assert.ok(await commitTab.count(), "the view has its Commit tab");
  await commitTab.click();
  await page.waitForTimeout(500);
  await page.locator("#git-panel .git-commit-panel").first().waitFor({ state: "attached", timeout: 10_000 });
  // The staging page keeps several lists mounted (the working tree, the Shelf, the
  // sub-pages the tab switches between), so the check reads every one of them.
  for (const selector of ["#git-panel .git-commit-panel .git-change-list", "#git-panel .git-commit-panel .git-shelf-list", "#git-panel .git-commit-panel .git-recent-list"]) {
    if (!(await page.locator(selector).count())) continue;
    const state = await thumbOf(page, selector);
    if (state.scrollable > 0) {
      assert.equal(state.color, TRANSPARENT, `${selector}: the Commit page's box carries no thumb at rest`);
    }
  }

  assert.deepEqual(pageErrors, [], "the page reported no errors");
  console.log("git scrollbars: no bar at rest, the thumb answers the wheel, fades after it, and the rows do not move");
} finally {
  await browser.close();
  server.close();
}
