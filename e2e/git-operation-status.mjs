import assert from "node:assert/strict";
import { build } from "esbuild";
import { stubMonaco } from "./support/esbuild-stub.mjs";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";

/**
 * The Git view's bottom row names **the operation it is running**, measured in a browser.
 *
 * The report: "when I do any git operation, the operation should show something like
 * `Pushing the branch main … [spinning icon]` on the git view's bottom status bar."
 * What the view did instead was print the pressed **menu item's** words (`Push it`,
 * `Fetch its remote`) — which a second later read as a fact about the repository — and
 * for the presses whose call site named nothing at all (stage all, a conflict accept,
 * a shelf apply, a pin) the row stayed on the branch's news while git worked.
 *
 * So the words come from the command and its subject, reported by the hook that runs
 * the command (`lib/git/operation-labels.ts`, `useGitMutation`), and this harness
 * measures the result on the panel's own fixture, mid-flight:
 *
 *  - a branch's `Push` reads `Pushing the branch <name>…`, with the **branch's name**
 *    in the sentence and the arrow turning beside it;
 *  - `Stage all` — the operation that used to print nothing — reads
 *    `Staging all the changes…`;
 *  - the row is the operation's: when the answer lands, the branch's own news returns;
 *  - in a narrow column the running sentence **ellipsizes** and the glyph stays,
 *    instead of pushing the row's own news out of the panel.
 */
const out = "test-results/git-operation-status";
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

const BUSY = "#git-panel .git-status-busy";
const STATUS = "#git-panel .git-panel-status";
const PUSH_ITEM_LABEL = "Push";
const STAGE_ALL_BUTTON = '#git-panel [aria-label="Stage all"]';
const COMMIT_TAB = '#git-panel [role="tab"][aria-label="Commit"]';
/** The fixture's checked-out branch (`e2e/git-panel.fixture.jsx`'s `MAIN`). */
const BRANCH = "fix/flat-chat-blocks";

const wordsOf = async (page) => (await page.locator(BUSY).innerText()).replace(/\s+/g, " ").trim();
const boxOf = (page, selector) => page.locator(selector).first().evaluate((el) => {
  const b = el.getBoundingClientRect();
  return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height), right: Math.round(b.right) };
});

async function openPage({ width, height, narrowPanel }) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2 });
  const page = await context.newPage();
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("console", (message) => { if (message.type() === "error") pageErrors.push(`console: ${message.text()}`); });
  await page.goto(url);
  await page.waitForSelector("#git-panel .git-branch-row", { timeout: 15_000 });
  if (narrowPanel) {
    // The narrowest column the panel is ever shown in (its side column's minimum is
    // 208px; the phone's stacked page is the same shape). The **parent** is what gets
    // narrowed: the panel is a flex item (`flex: 1 1 0%`), so a width set on the panel
    // is not the constraint — measured here, `#git-panel { width: 190px }` left the
    // panel at the viewport's 720px.
    await page.addStyleTag({ content: "#root { width: 190px; }" });
    await page.waitForTimeout(120);
  }
  return { context, page };
}

/**
 * A branch row's menu, opened. The tree's first rows are its **sections** (`fix`, `chore`,
 * …) with no kebab, so the kebab is what identifies a real branch row; its name in the
 * tree is the part after the section (`flat-chat-blocks`), while the operation names the
 * branch the command is given (`fix/flat-chat-blocks`).
 */
async function openBranchMenu(page, itemLabel) {
  const row = page.locator("#git-panel .git-branch-row:has(.git-row-menu-button)").first();
  await row.locator(".git-row-menu-button").click();
  const item = page.locator(`.git-menu .git-menu-item:has(.git-menu-label:text-is("${itemLabel}"))`).first();
  await item.waitFor({ state: "visible", timeout: 4_000 });
  return item;
}

function assertRunningSentence(label, words, expected) {
  assert.ok(words.startsWith(expected), `${label}: the row names the operation in progress (${JSON.stringify(words)})`);
  assert.ok(words.endsWith("\u2026"), `${label}: the row's words end in progress (${JSON.stringify(words)})`);
  assert.ok(!/\u2026\u2026|\.\.\./.test(words), `${label}: one mark, never two (${JSON.stringify(words)})`);
  assert.ok(!/^Push it$/i.test(words) && !/^Fetch its remote$/i.test(words),
    `${label}: a menu item's words are not the row's sentence (${JSON.stringify(words)})`);
}

async function measurePush(name, { width, height, narrowPanel }) {
  const { context, page } = await openPage({ width, height, narrowPanel });
  assert.equal(await page.locator(BUSY).count(), 0, `${name}: an idle Git view wears no running row`);
  const idleStatus = (await page.locator(STATUS).innerText()).replace(/\s+/g, " ").trim();
  assert.ok(idleStatus.includes(BRANCH), `${name}: the idle row carries the branch's own news (${JSON.stringify(idleStatus)})`);

  await (await openBranchMenu(page, PUSH_ITEM_LABEL)).click();
  const busy = page.locator(BUSY);
  await busy.waitFor({ state: "visible", timeout: 4_000 });
  const words = await wordsOf(page);
  assertRunningSentence(name, words, `Pushing the branch ${BRANCH}`);

  const arrow = await boxOf(page, `${BUSY} .git-panel-spin svg`);
  assert.ok(arrow.w >= 10 && arrow.h >= 10, `${name}: the row's arrow is painted (${arrow.w}×${arrow.h})`);
  const spin = await page.locator(`${BUSY} .git-panel-spin`).first().evaluate((el) => getComputedStyle(el).animationName);
  assert.equal(spin, "spin", `${name}: the arrow turns while git has the branch`);

  if (narrowPanel) {
    // The sentence is longer than the column, so it is the words that give: the label
    // ellipsizes and the glyph survives, and nothing hangs outside the panel.
    const panel = await boxOf(page, "#git-panel");
    const row = await boxOf(page, BUSY);
    assert.ok(row.right <= panel.right + 1, `${name}: the running row stays inside the panel (row right ${row.right}, panel right ${panel.right})`);
    const label = await page.locator(`${BUSY} .git-status-item`).first().evaluate((el) => ({
      scrollWidth: Math.round(el.scrollWidth), clientWidth: Math.round(el.clientWidth),
    }));
    assert.ok(label.scrollWidth > label.clientWidth,
      `${name}: the running sentence ellipsizes in a narrow column (${label.clientWidth}px of ${label.scrollWidth}px of text)`);
    assert.ok(arrow.x >= panel.x, `${name}: the arrow stays where it was painted (x ${arrow.x}, panel x ${panel.x})`);
  }

  await busy.waitFor({ state: "hidden", timeout: 10_000 });
  const after = (await page.locator(STATUS).innerText()).replace(/\s+/g, " ").trim();
  assert.ok(after.includes(BRANCH), `${name}: the row returns to the branch's news when git answers (${JSON.stringify(after)})`);
  results.push(`${name}: "${words}"`);
  await context.close();
}

async function measureStageAll() {
  // The operation whose call site used to name nothing: the row sat on the branch's
  // news while git rewrote the index.
  const { context, page } = await openPage({ width: 1180, height: 820, narrowPanel: false });
  await page.locator(COMMIT_TAB).click();
  await page.locator(STAGE_ALL_BUTTON).waitFor({ state: "visible", timeout: 8_000 });
  await page.locator(STAGE_ALL_BUTTON).click();
  const busy = page.locator(BUSY);
  await busy.waitFor({ state: "visible", timeout: 4_000 });
  const words = await wordsOf(page);
  assertRunningSentence("stage all", words, "Staging all the changes");
  const spin = await page.locator(`${BUSY} .git-panel-spin`).first().evaluate((el) => getComputedStyle(el).animationName);
  assert.equal(spin, "spin", "stage all turns the same arrow: the row does not depend on the branch tree's own glyph");
  await busy.waitFor({ state: "hidden", timeout: 10_000 });
  results.push(`stage all: "${words}"`);
  await context.close();
}

await measurePush("desktop", { width: 1180, height: 820, narrowPanel: false });
await measurePush("narrow column", { width: 720, height: 820, narrowPanel: true });
await measureStageAll();

await browser.close();
server.close();
if (pageErrors.length) assert.fail(`the panel's page reported: ${pageErrors.join(" | ")}`);
console.log(`git operation status: ${results.length} passes\n${results.map((line) => `  ${line}`).join("\n")}`);
