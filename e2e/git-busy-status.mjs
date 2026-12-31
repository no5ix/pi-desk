import assert from "node:assert/strict";
import { build } from "esbuild";
import { stubMonaco } from "./support/esbuild-stub.mjs";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";

/**
 * The Git panel's "git is running" row, measured.
 *
 * The report: while the view fetched, the row at the bottom of the Git panel
 * printed the bare words `Fetch its remote`. Nothing said *in progress*, and the
 * glyph meant to turn beside the words never painted — the panel's `git-panel-spin`
 * class sat on an **empty** `<span>`, so `animation: spin` ran on a box with no
 * content and no size.
 *
 * This harness therefore measures, in a real browser, on the panel's own fixture
 * (e2e/git-panel.fixture.jsx, whose `fetchAll` answers after 1.2 s so the row is
 * read **mid-flight**). Only a fetch the harness presses is slow: the panel now
 * fetches the repository it is **shown** by itself (components/GitPanel.tsx's
 * `fetchForRepoRef` effect), so the fixture answers that opening fetch at once and
 * the panel is idle — no running row — when its branch rows land.:
 *
 *  - the running row's words end with the ellipsis, **once** — `gitPanel.fetchRunning`
 *    is "Fetching the remotes…" in all three locales, and a second tail is a typo;
 *  - the arrow in that row has a box and is turning (`animation-name: spin`), and
 *    so does the header button's own arrow while the press is in flight;
 *  - with the OS asking for reduced motion, the arrow is still painted and the
 *    animation is off — the mark is the word and the glyph, not the movement.
 */
const out = "test-results/git-busy-status";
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
const results = [];

const box = async (page, selector) => page.locator(selector).first().evaluate((el) => {
  const b = el.getBoundingClientRect();
  return { w: Math.round(b.width * 10) / 10, h: Math.round(b.height * 10) / 10 };
});
const animationName = (page, selector) => page.locator(selector).first()
  .evaluate((el) => getComputedStyle(el).animationName);

/** The header's read-again button, named by its own tooltip (`en`, the fixture's locale). */
const FETCH_BUTTON = '#git-panel .git-panel-toolbar .git-icon-button[aria-label="Fetch the remotes, then read the repository again"]';

async function measure(label, { reducedMotion }) {
  const context = await browser.newContext({
    viewport: { width: 1180, height: 820 },
    deviceScaleFactor: 2,
    reducedMotion: reducedMotion ? "reduce" : "no-preference",
  });
  const page = await context.newPage();
  page.on("pageerror", (error) => pageErrors.push(`${label}: ${error.message}`));
  page.on("console", (message) => { if (message.type() === "error") pageErrors.push(`${label}: console: ${message.text()}`); });
  await page.goto(url);
  await page.waitForSelector("#git-panel .git-branch-row", { timeout: 15_000 });

  // The row before the press: the branch's own news, and no running mark.
  const idle = await page.locator("#git-panel .git-status-busy").count();
  assert.equal(idle, 0, `${label}: an idle panel wears no running row`);

  await page.locator(FETCH_BUTTON).click();
  const busy = page.locator("#git-panel .git-status-busy");
  await busy.waitFor({ state: "visible", timeout: 4_000 });

  const words = (await busy.innerText()).replace(/\s+/g, " ").trim();
  assert.ok(words.includes("Fetching the remotes"),
    `${label}: the running row names the fetch (${JSON.stringify(words)})`);
  assert.ok(words.endsWith("\u2026"),
    `${label}: the running row's words end in progress (${JSON.stringify(words)})`);
  assert.ok(!/\u2026\u2026/.test(words) && !/\.\.\.\./.test(words),
    `${label}: one mark, never two (${JSON.stringify(words)})`);

  const arrow = await box(page, "#git-panel .git-status-busy .git-panel-spin svg");
  assert.ok(arrow.w >= 10 && arrow.h >= 10,
    `${label}: the row's arrow is painted (${arrow.w}×${arrow.h}) — an empty spinning box is invisible`);
  const buttonArrow = await box(page, `${FETCH_BUTTON} .git-panel-spin svg`);
  assert.ok(buttonArrow.w >= 10 && buttonArrow.h >= 10,
    `${label}: the pressed button turns its own arrow (${buttonArrow.w}×${buttonArrow.h})`);

  const spin = await animationName(page, "#git-panel .git-status-busy .git-panel-spin");
  if (reducedMotion) {
    assert.equal(spin, "none", `${label}: the motion is opt-out, and the words and glyph stay`);
  } else {
    assert.equal(spin, "spin", `${label}: the row's arrow turns`);
    assert.equal(await animationName(page, `${FETCH_BUTTON} .git-panel-spin`), "spin",
      `${label}: the button's arrow turns while its fetch runs`);
  }

  // The row is the operation's, not the panel's: when the answer lands it goes,
  // and the branch's own news comes back.
  await busy.waitFor({ state: "hidden", timeout: 10_000 });
  const status = await page.locator("#git-panel .git-panel-status").innerText();
  assert.ok(status.trim().length > 0, `${label}: the status row returns to the branch's news`);
  results.push(`${label}: "${words}", arrow ${arrow.w}×${arrow.h}, animation ${spin}`);
  await context.close();
}

await measure("desktop", { reducedMotion: false });
await measure("reduced motion", { reducedMotion: true });

await browser.close();
server.close();
if (pageErrors.length) assert.fail(`the panel's page reported: ${pageErrors.join(" | ")}`);
console.log(`git busy status: ${results.length} passes\n${results.map((line) => `  ${line}`).join("\n")}`);
