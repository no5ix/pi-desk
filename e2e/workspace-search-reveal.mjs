/**
 * A workspace search result, clicked, opens the file **at its line**.
 *
 * The bug this pins is a click that opened the file and left it at the top (and a
 * second click on the same row that did nothing at all): the tab swallowed the
 * reveal request whenever the tab already existed, and a preview-first file
 * (Markdown) opened in a view that has no lines to jump to.
 *
 * It also watches the console for React's empty-`src` warning, which is what a
 * markdown document that writes `![]()` used to print — and the browser then
 * downloads the app's own HTML into the element.
 *
 * Drives a dev server (`npm run dev`, first free port from 30141) over a project
 * it writes under the home directory (the file-access roots are the home tree), so
 * no fixture state is shipped:
 *
 *     E2E_BASE_URL=http://127.0.0.1:30142 node e2e/workspace-search-reveal.mjs
 */
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const BASE = process.env.E2E_BASE_URL ?? "http://127.0.0.1:30142";
const NEEDLE = "needle_zephyr_quill";

/** A project under the home tree, so the file-access roots accept it. */
const project = mkdtempSync(path.join(homedir(), ".pi-web-e2e-search-"));

/**
 * A file of `lines` lines with the needle on `needleLine`. Long enough that the
 * target is far below the fold, so a scroll that did not happen is measurable.
 */
function filler(lines, needleLine, prefix) {
  const rows = [];
  for (let i = 1; i <= lines; i++) {
    rows.push(i === needleLine ? `${prefix}: ${NEEDLE} at line ${i}` : `${prefix} line ${i} of the padding that keeps the file long`);
  }
  return rows.join("\n");
}

// Both files sit at the project root, so the explorer's tree shows them without
// expanding a folder.
// Source-first: the viewer opens in the source view and the row is there to jump to.
writeFileSync(path.join(project, "code.ts"), filler(240, 190, "code"), "utf8");
// Preview-first: the viewer opens the *rendered* document, which has no lines.
// The document also writes an image with no target (`![]()`).
// The header block is four lines, so the needle lands on the file's line 165 —
// deep enough that a preview-first file left at the top is obvious.
writeFileSync(
  path.join(project, "notes.md"),
  `# Notes\n\n![no target]()\n\n${filler(200, 161, "note")}\n`,
  "utf8",
);

const consoleLines = [];
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.on("console", (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
page.on("pageerror", (error) => consoleLines.push(`pageerror: ${error.message}`));

const searchInput = page.locator(".workspace-search-input").first();
const matchRows = page.locator(".workspace-search-match");
const viewer = page.locator(".file-viewer-content");

/**
 * Open the workspace panel and its file tree, the way the app asks for them: the
 * topbar's panel toggle, then the strip's file-list toggle. A closed panel keeps
 * its strip mounted and invisible, so a click there is intercepted — the panel has
 * to be open before the strip takes a pointer.
 */
async function openWorkspace() {
  const tree = page.locator(".file-tree-panel").first();
  if (await tree.isVisible().catch(() => false)) return;
  if (!(await page.locator(".right-panel-open").count())) {
    await page.locator(".main-file-toggle").first().click();
  }
  await page.locator(".right-panel-open").first().waitFor({ state: "attached", timeout: 15000 });
  const treeToggle = page.locator(".file-tree-toggle").first();
  await treeToggle.waitFor({ state: "visible", timeout: 15000 });
  if ((await treeToggle.getAttribute("aria-pressed")) !== "true") await treeToggle.click();
  await tree.waitFor({ state: "visible", timeout: 15000 });
}

/** The panel's row for one needle occurrence: its line number, then a click. */
async function openResult(fileName, expectedLine) {
  const row = matchRows.filter({ has: page.locator(".workspace-search-match-text", { hasText: NEEDLE }) }).filter({ hasText: String(expectedLine) }).first();
  await row.waitFor({ state: "visible", timeout: 15000 });
  const line = Number(await row.locator(".workspace-search-match-line").innerText());
  assert.equal(line, expectedLine, `${fileName}: the panel names the match's line`);
  await row.click();
  return line;
}

/** Let a smooth scroll settle, then report where the viewer ended up. */
async function scrollPast(min) {
  await page.waitForFunction(
    (px) => (document.querySelector(".file-viewer-content")?.scrollTop ?? 0) > px,
    min,
    { timeout: 5000 },
  );
  return viewer.evaluate((el) => el.scrollTop);
}

/** The row the viewer is standing on, once the reveal has landed. */
async function revealedLine() {
  const row = page.locator(".file-source-line.is-revealed").first();
  await row.waitFor({ state: "attached", timeout: 5000 });
  return Number(await row.getAttribute("data-line-number"));
}

try {
  await page.goto(`${BASE}/?cwd=${encodeURIComponent(project)}`, { waitUntil: "domcontentloaded" });
  await openWorkspace();

  // ── the source view: click a result, the file opens and jumps ───────────
  await page.locator('[aria-label="Search in files"]').first().click();
  await searchInput.waitFor({ state: "visible", timeout: 10000 });
  await searchInput.fill(NEEDLE);
  await matchRows.first().waitFor({ state: "visible", timeout: 20000 });

  const codeLine = await openResult("code.ts", 190);
  await page.locator(`.file-tab-label[title="${path.join(project, "code.ts")}"]`)
    .waitFor({ state: "visible", timeout: 15000 });
  assert.equal(await revealedLine(), codeLine, "the source view revealed the result's line");
  const scrolled = await scrollPast(200);
  assert.ok(scrolled > 200, `the source view scrolled to the line (scrollTop ${scrolled})`);

  // The same row pressed again is a new request: the tab already carries the line,
  // so only a numbered ask moves the viewer.
  await page.waitForFunction(() => !document.querySelector(".file-source-line.is-revealed"), null, { timeout: 5000 });
  const scrolledAway = await viewer.evaluate((el) => {
    el.scrollTop = 0;
    return el.scrollTop;
  });
  assert.equal(scrolledAway, 0, "the reader scrolled back to the top between the two clicks");
  await matchRows.filter({ hasText: String(codeLine) }).first().click();
  assert.equal(await revealedLine(), codeLine, "the same result clicked twice jumps again");
  assert.ok((await scrollPast(200)) > 200, "and the viewer is back at the line");

  // ── the preview-first file: the jump takes the source view ──────────────
  const mdLine = await openResult("notes.md", 165);
  assert.equal(await revealedLine(), mdLine, "the Markdown result revealed its line");
  assert.equal(await page.locator(".file-source-line.is-revealed").count(), 1);
  assert.ok((await scrollPast(200)) > 200, "the preview jump scrolled the source view");

  // ── the file's own row opens the file at its first match ────────────────
  const head = page.locator(".workspace-search-file-head", { hasText: "notes.md" }).first();
  await head.click();
  await page.locator(`.file-tab-label[title="${path.join(project, "notes.md")}"]`)
    .waitFor({ state: "visible", timeout: 15000 });

  // ── a document that writes `![]()` must not hand the browser an empty src ──
  await page.goto(`${BASE}/?cwd=${encodeURIComponent(project)}`, { waitUntil: "domcontentloaded" });
  await openWorkspace();
  const treeRow = page.locator(".file-tree-panel", { hasText: "notes.md" }).locator("text=notes.md").first();
  await treeRow.waitFor({ state: "visible", timeout: 15000 });
  await treeRow.click();
  await page.locator(".file-viewer-panel, .file-viewer-shell, .markdown-body").first()
    .waitFor({ state: "visible", timeout: 15000 });
  // The preview is the first paint for Markdown, and its image has no target.
  const emptySrc = await page.evaluate(() =>
    [...document.querySelectorAll("img")].filter((img) => img.getAttribute("src") === "").length);
  assert.equal(emptySrc, 0, "no img element carries an empty src");

  const srcWarnings = consoleLines.filter((line) => line.includes('empty string ("")') && line.includes("src"));
  assert.deepEqual(srcWarnings, [], `React must not report an empty src:\n${srcWarnings.join("\n")}`);

  console.log("workspace search reveal: ok");
  console.log(`  project ${project}`);
  console.log(`  opened at lines code.ts:${codeLine}, notes.md:${mdLine}`);
} finally {
  await browser.close();
  rmSync(project, { recursive: true, force: true });
  const failed = consoleLines.filter((line) => line.startsWith("pageerror"));
  if (failed.length) console.log("page errors:\n" + failed.join("\n"));
}
