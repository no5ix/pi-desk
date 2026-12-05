import assert from "node:assert/strict";
import { chromium } from "playwright";

// Focused check: keeping the scroll down in the commits panel loads another 200
// commits without a press — the sentinel + IntersectionObserver in LogPanel,
// with `loadMoreLog` paging past what is loaded (`--skip`) and the server's
// `hasMore` on the plain (no-ref) first read.
const base = process.env.PI_DESK_URL || "http://127.0.0.1:30141";
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
await page.goto(base, { waitUntil: "domcontentloaded" });
await page.locator(".app-shell").first().waitFor({ state: "visible", timeout: 90000 });
await page.waitForTimeout(1500);

// Open the workspace panel if it is closed, then the Git view.
const showWorkspace = page.locator('button.main-file-toggle[aria-label="Show workspace"]');
if (await showWorkspace.count()) await showWorkspace.first().click();
await page.waitForTimeout(600);
await page.locator("button.git-panel-toggle").first().click();
await page.waitForTimeout(1200);

// The Log tab — icon-only, and the first of the strip (the panel may open on Branches).
await page.locator('.git-tabs [role="tab"]').nth(0).click();
await page.waitForSelector(".git-log-scroll", { timeout: 60000 });
await page.waitForFunction(() => document.querySelectorAll(".git-log-row").length > 0, null, { timeout: 60000 });
await page.waitForTimeout(2000);

const rowsHeight = () => page.evaluate(() => {
  const rows = document.querySelector(".git-log-rows");
  return rows ? rows.getBoundingClientRect().height : 0;
});

const before = await rowsHeight();
assert.ok(before > 0, `the log has a first page (rows height ${before})`);
const perPage = 200 * 28; // ROW_HEIGHT = 28

// Scroll to the very bottom and keep nudging until two more pages have landed:
// the sentinel must ask for them on its own, and each page must be a *new* page.
let pages = 0;
let last = before;
for (let i = 0; i < 20 && pages < 2; i += 1) {
  await page.evaluate(() => {
    const el = document.querySelector(".git-log-scroll");
    if (el) el.scrollTop = el.scrollHeight;
  });
  await page.waitForTimeout(700);
  const now = await rowsHeight();
  if (now > last) { pages += 1; last = now; }
}
const after = await rowsHeight();
console.log(`rows height: ${before} -> ${after} (a page is ${perPage}, pages landed: ${pages})`);
assert.ok(pages >= 2, `scrolling to the bottom appended two pages on its own (${pages})`);
assert.ok(after >= before + 2 * perPage, `two pages of new commits landed (${before} -> ${after})`);
assert.ok(errors.length === 0, `no page errors: ${errors.join("; ")}`);
console.log("OK — auto-loading appends fresh pages without a press");
await browser.close();