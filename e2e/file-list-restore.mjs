import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";

/**
 * The panel's File List, in a browser: the folder's own row, the reload that used to
 * empty it, the ignored folder's mark, and the right-click.
 *
 * The list is the panel's oldest control, and the report was that it came back
 * showing "No files found" for the folder it had listed a second ago: the tree's
 * root listing was cancelled by the tree's own re-activation, and the re-run asked
 * for nothing. The race is only there while a listing is in the air, so the
 * fixture's directory reads take 80 ms and the tree is remounted inside that window.
 *
 * The cache's own counters (`lib/file-listing-cache.ts`) are the instrument: a
 * panel that reopens from a photograph asks for nothing, and a panel that reopens
 * on a folder that changed asks once. The old code asked for nothing and painted
 * nothing — the failure was an empty tree, not a slow one, so the rows are asserted
 * next to the numbers every time.
 */
const out = "test-results/file-list-restore";
await mkdir(out, { recursive: true });
await build({
  bundle: true,
  platform: "browser",
  format: "iife",
  jsx: "automatic",
  alias: { "@": process.cwd() },
  define: { "process.env.NODE_ENV": '"production"' },
  loader: { ".svg": "dataurl", ".ttf": "base64", ".woff2": "base64", ".woff": "base64" },
  entryPoints: ["e2e/file-list-restore.fixture.jsx"],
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
const context = await browser.newContext({ viewport: { width: 380, height: 1700 } });
const page = await context.newPage();
const pageErrors = [];
page.on("pageerror", (error) => pageErrors.push(String(error?.stack ?? error?.message ?? error)));
page.on("console", (message) => {
  if (message.type() === "error") pageErrors.push(`console.error: ${message.text()}`);
});

const ROOT = "/repo/app";
const rows = () => page.locator(".file-tree-row");
// Restated after the merge: the row identifies its file with `data-file-path` (components/FileExplorer.tsx
// sets it on the row), and the `title` moved to the name's own span — the row element has no title
// attribute, so a [title=...] selector matches nothing. Same rows, same paths, current attribute.
const rowByPath = (path) => page.locator(`.file-tree-row[data-file-path="${path}"]`).first();
const listingsFor = () => page.evaluate(() => window.__listings.slice());
const cacheStats = () => page.evaluate(() => window.__cache());
const askedForRoot = async () => (await listingsFor()).filter((path) => path === ROOT).length;

try {
  await page.goto(`${url}/`, { waitUntil: "domcontentloaded" });
  await rows().first().waitFor({ timeout: 5000 });

  // ── 1. the folder the list is about, as the first row ──────────────────────
  const rootRow = page.locator(".file-tree-root-row");
  assert.equal(await rootRow.count(), 1, "the list carries the project's own folder as a row");
  const firstRowText = (await rows().first().textContent())?.trim();
  assert.match(firstRowText ?? "", /^app/, "and it is the first row: the list's top");
  assert.equal(await rootRow.getAttribute("aria-expanded"), "true", "the project's folder opens as the list opens");
  await rowByPath(`${ROOT}/notes.md`).waitFor();
  await rowByPath(`${ROOT}/src`).waitFor();
  assert.ok(await rowByPath(`${ROOT}/notes.md`).isVisible(), "the folder's contents are under the row");

  // ── 2. the ignored folder: its name, dimmed, the reason in the name's own tip ──
  // The circle-slash that used to sit at the row's right edge said a third time what
  // the dimmed name and the tooltip already say, so it is gone. The fact stays.
  assert.equal(await page.locator(".file-tree-hidden-tag").count(), 0,
    "no excluded mark anywhere in the list: the row is its name");
  const ink = await page.evaluate((name) => {
    const read = (label) => {
      const spans = [...document.querySelectorAll(".file-tree-row > span")];
      const span = spans.find((item) => item.textContent?.trim() === label);
      if (!span) return null;
      const style = getComputedStyle(span);
      return { opacity: style.opacity, color: style.color, title: span.getAttribute("title") };
    };
    return { ignored: read(name), normal: read("src") };
  // The ignored folder's name: the fixture lists ${ROOT}/build with hidden: "ignored".
  }, "build");
  assert.ok(ink.ignored, "the ignored folder has a row");
  assert.ok(ink.normal, "and the list has a row Git does not ignore");
  assert.ok(Number(ink.ignored.opacity) < 1, `the row is dimmed, and its opacity is ${ink.ignored.opacity}`);
  assert.notEqual(ink.ignored.color, ink.normal.color, "painted with the reason's own ink");
  assert.match(ink.ignored.title ?? "", /Ignored by Git/, "and the reason is in the name's tooltip");

  // ── 3. the right-click, on a row ───────────────────────────────────────────
  await rowByPath(`${ROOT}/notes.md`).click({ button: "right" });
  // The row's menu is the app's menu surface (`native-popover app-menu`), drawn by
  // the tree's own menu (`components/FileTreeMenu.tsx`).
  const menu = page.locator(".file-tree-menu").last();
  await menu.waitFor({ state: "visible", timeout: 2000 });
  const items = (await menu.locator(".file-tree-menu-label").allTextContents()).map((text) => text.trim());
  console.log("menu items:", items.join(" | "));
  // The row's own menu, in full: the operations the row has, not a shorter list
  // invented for the gesture. A file row carries its path, its rename, its delete
  // and its download; the tree's git rows are the row's git operations.
  for (const label of ["Copy Path", "Rename", "Delete", "Download file"]) {
    assert.ok(items.some((text) => text.includes(label)), `the file row's menu carries ${label} (${items.join(" / ")})`);
  }
  await page.keyboard.press("Escape");
  await page.waitForTimeout(400);
  assert.equal(await page.locator(".file-tree-menu:visible").count(), 0, "Escape answers the menu");

  // The folder's own row answers the same gesture: the tree's top is a row.
  await rootRow.click({ button: "right" });
  await menu.waitFor({ state: "visible", timeout: 2000 });
  const rootItems = (await menu.locator(".file-tree-menu-label").allTextContents()).map((text) => text.trim());
  console.log("root menu items:", rootItems.join(" | "));
  assert.ok(rootItems.length > 0, "the root row opens its own menu");
  assert.ok(rootItems.some((text) => text.includes("Copy Path")), "with the folder's own operations");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(400);

  // ── 4. the project's row opens and closes, like every folder row ───────────
  // The row is the control: a press toggles it, and `aria-expanded` says which way
  // it is, so the state is not carried by the chevron's rotation alone.
  await rootRow.click();
  await page.waitForTimeout(300);
  assert.equal(await rootRow.getAttribute("aria-expanded"), "false", "the row closes");
  assert.ok(!(await rowByPath(`${ROOT}/notes.md`).isVisible()), "and its contents leave with it");
  await rootRow.click();
  await page.waitForTimeout(300);
  await rowByPath(`${ROOT}/notes.md`).waitFor();
  const askedAfterToggle = await askedForRoot();
  assert.ok(askedAfterToggle <= 2,
    `opening the project's row did not list the root a second time (asked ${askedAfterToggle} times)`);

  // ── 5. the reload, with the listing in the air ─────────────────────────────
  // The panel's reload: the tree unmounts and mounts again for the same folder, and
  // a second effect pass for the same signature arrives while the first request is
  // still running. The cancelled answer used to be the end of the story: the tree
  // painted "No files found" and stayed there.
  await page.evaluate(() => {
    window.__clearCache();
    window.__reset();
  });
  await page.evaluate(() => window.__remount(true));
  await rowByPath(`${ROOT}/notes.md`).waitFor({ timeout: 2000 });
  const askedOnRestore = await askedForRoot();
  assert.ok(askedOnRestore >= 1, "the restored tree asked for its folder, and the rows arrived");
  // The mount's read, then the convergence that follows the git status landing (the
  // tree's refresh token moves when the change counts do). Two is the design's
  // number; the failure this pins is zero rows, which is what a cancelled first
  // answer left behind. The same signature asked twice is joined, never cancelled:
  // the tree's own request bookkeeping (`listingRequestRef`) is the source.
  assert.ok(askedOnRestore <= 2, `the restore asks at most twice (${askedOnRestore})`);

  // ── 6. opening the list again is a look, not a read ────────────────────────
  // The panel keeps the tree mounted while it is closed. Showing it again is a look
  // at the folders that are already there: the read rule answers with nothing, the
  // rows stay, and no directory read is paid for a folder listed seconds ago.
  await page.evaluate(() => window.__setActive(false));
  await page.waitForTimeout(250);
  await page.evaluate(() => window.__reset());
  await page.evaluate(() => window.__setActive(true));
  await page.waitForTimeout(400);
  const askedOnShow = await askedForRoot();
  assert.equal(askedOnShow, 0, "showing the list asks for nothing: the rows are the answer");
  await rowByPath(`${ROOT}/notes.md`).waitFor();

  // ── 7. a real remount, with the cache warm ─────────────────────────────────
  // A remount is a new tree, and a new tree reads its folder once (then converges
  // once the git status lands and the refresh token moves). Two is the design's
  // ceiling; the failure this pins is the empty tree a cancelled read left.
  await page.evaluate(() => window.__reset());
  await page.evaluate(() => window.__remount(true));
  await rowByPath(`${ROOT}/notes.md`).waitFor({ timeout: 2000 });
  const askedOnRemount = await askedForRoot();
  assert.ok(askedOnRemount >= 1 && askedOnRemount <= 2, `a remount asks once, and converges at most twice (${askedOnRemount})`);
  const stats = await cacheStats();
  assert.ok(stats.fetches > 0, `the tree's reads are counted (${JSON.stringify(stats)})`);

  const fatal = pageErrors.filter((text) => !/favicon|ResizeObserver/.test(text));
  assert.deepEqual(fatal, [], "the tree mounted, re-mounted and answered gestures without an error");

  console.log("PASS: the File List's project row, its marks, its menus, its reload and its cache");
} finally {
  await browser.close();
  server.close();
}
