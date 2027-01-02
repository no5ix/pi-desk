import assert from "node:assert/strict";
import { build } from "esbuild";
import { stubMonaco } from "./support/esbuild-stub.mjs";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";

/**
 * The right panel's Git view, measured.
 *
 * Two things are measured, at a desktop width and at a phone width:
 *
 *  - the control a thumb aims at has a thumb's plate (36px, 32px inside the Git panel,
 *    whose head rows are a 36px band — see the phone block below) when the device has
 *    a finger, at every level of the view — the branch row, the tab, the row's
 *    own menu button;
 *  - no level makes the *page* scroll sideways. A long commit subject, a long
 *    file path and a long diff line are all allowed to scroll inside their own
 *    box; that is what the box is for. The page is not.
 *
 * The repository is the fixture's (e2e/git-panel.fixture.jsx), which answers the
 * panel's own commands: eight branches so the list grows its filter box, one
 * checked out in a linked folder, two remote-only, three under a `chore/` prefix
 * the tree folds; four commits, the newest a merge with two lanes; a commit
 * touching two files; a working tree with a staged edit, an unstaged edit and an
 * untracked file.
 */
const out = "test-results/git-panel";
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
const results = [];
const pageErrors = [];

const box = async (page, selector) => page.locator(selector).first().evaluate((el) => {
  const b = el.getBoundingClientRect();
  return { x: Math.round(b.x * 10) / 10, y: Math.round(b.y * 10) / 10, w: Math.round(b.width * 10) / 10, h: Math.round(b.height * 10) / 10 };
});

/** The page must not scroll sideways: a box may, the page may not. */
const pageOverflow = (page) => page.evaluate(() => {
  const root = document.scrollingElement ?? document.documentElement;
  return { scrollWidth: root.scrollWidth, clientWidth: root.clientWidth };
});

async function expectNoSidewaysScroll(page, label, level) {
  const { scrollWidth, clientWidth } = await pageOverflow(page);
  assert.ok(scrollWidth <= clientWidth + 1,
    `${label}: ${level} does not widen the page (scrollWidth ${scrollWidth} > clientWidth ${clientWidth})`);
}

/** A thumb's plate. The floor is a parameter: the panel's head rows are a 36px band with a
 *  32px control cap (three of them stack in one phone column), everything outside them —
 *  the strip's toggles, a list row — keeps the thumb's 36. */
async function touchPlates(page, label, selectors, min = 36) {
  for (const selector of selectors) {
    const plate = await box(page, `${selector}:visible`);

    assert.ok(plate.w >= min && plate.h >= min,
      `${label}: a finger gets ${plate.w}×${plate.h} on ${selector} (${min} required)`);
  }
}

async function panel(label, { width, height, touch, theme = "light" }) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 2,
    hasTouch: touch,
    isMobile: touch,
    colorScheme: theme === "dark" ? "dark" : "light",
  });
  const page = await context.newPage();
  page.on("pageerror", (error) => pageErrors.push(`${label}: ${error.message}`));
  page.on("console", (message) => { if (message.type() === "error") pageErrors.push(`${label}: console: ${message.text()}`); });
  await page.goto(`${url}?theme=${theme}`);
  await page.waitForSelector("#git-panel .git-branch-row", { timeout: 15_000 }).catch(async () => {
    // A panel that renders nothing is a fixture problem, and the page's own
    // errors are the answer: report them here rather than as a timeout.
    const text = await page.evaluate(() => document.getElementById("git-panel")?.innerText ?? "(no panel)");
    assert.fail(`${label}: the branch tree never appeared. Panel says: ${text.slice(0, 400)}; page errors: ${pageErrors.join(" | ")}`);
  });

  // ─── the button that opens the view, in the panel's header row ───
  // One control per view: the Git view opens from the strip's button, straight after
  // the file list's toggle, and that button is a glyph with no count on it. It is not a
  // tab of the bar, so the bar lists the documents and the Git view never sits beside
  // a file as a peer that has to be closed.
  const git = await box(page, ".right-panel-tab-strip .git-panel-toggle");
  const tree = await box(page, ".right-panel-tab-strip .file-tree-toggle");
  const strip = await box(page, ".right-panel-tab-strip");
  assert.ok(git.w > 0 && git.h > 0, `${label}: the Git button is on screen (${git.w}×${git.h})`);
  assert.ok(git.y >= strip.y - 1 && git.y + git.h <= strip.y + strip.h + 2, `${label}: the button is inside the panel's header row`);
  assert.ok(tree.x < git.x,
    `${label}: the Git button is after the file list's toggle (tree x=${tree.x}, git x=${git.x})`);
  assert.equal(await page.locator(".right-panel-tab-strip .file-tab--git").count(), 0,
    `${label}: the Git view is not a tab of the bar`);
  assert.equal(await page.locator(".right-panel-tab-strip .git-panel-toggle .git-panel-toggle-badge").count(), 0,
    `${label}: the button wears no badge — the count is the view's news, not a mark over the glyph`);
  assert.equal(await page.getAttribute(".right-panel-tab-strip .git-panel-toggle", "aria-controls"), "git-panel",
    `${label}: the button names the view it opens`);
  if (touch) await touchPlates(page, label, [".right-panel-tab-strip .git-panel-toggle", ".right-panel-tab-strip .file-tree-toggle"]);

  // ─── level 1: the branch tree ───
  const rows = page.locator("#git-panel .git-branch-row");
  assert.ok(await rows.count() >= 5, `${label}: the branch list has rows (${await rows.count()})`);
  assert.equal(await page.locator("#git-panel .git-branch-row.is-current").count(), 1,
    `${label}: the branch this checkout is on is marked`);
  assert.equal(await page.locator('#git-panel .git-branch-row.is-group:has-text("chore")').count(), 1,
    `${label}: the chore/ prefix is a group the tree folds`);
  assert.ok(await page.locator("#git-panel .git-branch-row.is-group").count() >= 3,
    `${label}: three prefixes became groups (${await page.locator("#git-panel .git-branch-row.is-group").count()})`);
  const remoteRows = page.locator("#git-panel .git-branch-row .git-branch-tag");
  // The panel opens with the Remote section folded (`DEFAULT_SECTION_COLLAPSED`,
  // the fold-by-default change): open it the way the reader opens it before reading
  // what its rows wear.
  const remoteHeader = page.locator('#git-panel .git-tree-section-header:has(.git-tree-section-title:text-is("Remote"))');
  assert.equal(await remoteHeader.getAttribute("aria-expanded"), "false", `${label}: the Remote section opens folded`);
  await remoteHeader.click();
  await page.waitForSelector("#git-panel .git-branch-row .git-branch-tag", { timeout: 5000 });

  assert.ok(await remoteRows.count() >= 2, `${label}: the remote-only branches are tagged (${await remoteRows.count()})`);
  assert.ok((await page.locator("#git-panel .git-branch-row").allInnerTexts()).some((text) => text.includes("preview")),
    `${label}: a remote branch is listed under the remote section`);
  // The server answers per remote (`{ remote, branches: ["main"] }`), so the row
  // is named by the short branch, and a `feat/…` remote is a folder like a local
  // one. Asserted here because the fixture and the component once agreed with
  // each other instead of with the server, and the panel crashed on the first
  // click of the Git button.
  const remoteSection = page.locator('.git-tree-section:has(.git-tree-section-title:text-is("Remote"))');
  // The tree's folders open folded (the group's aria-expanded is the state);
  // open the remote feat folder so its leaf rows are on screen.
  const remoteFeatFolder = remoteSection.locator('.git-branch-row.is-group:has-text("feat")');
  assert.equal(await remoteFeatFolder.count(), 1, `${label}: the remote tree has the feat folder`);
  await remoteFeatFolder.first().click();
  await page.waitForSelector('#git-panel .git-branch-row:not(.is-group):has-text("remote-only")', { timeout: 5000 });

  const remoteText = (await remoteSection.allInnerTexts()).join("\n");
  assert.ok(remoteText.includes("preview"), `${label}: the remote rows are named by the branch, not by origin/preview`);
  assert.ok(remoteText.includes("remote-only"), `${label}: a feat/… remote branch is a leaf inside the feat folder`);
  assert.ok(remoteText.includes("feat"), `${label}: the remote tree has the feat folder`);
  assert.ok(!remoteText.includes("origin/"), `${label}: the remote prefix is not painted into the row`);
  // The dot sits on the current row, and the 2026-12 fold change carries it up
  // into the row's folder chain (the amber runs from the row into its folder),
  // so the panel's count is the leaf mark plus one per containing folder.
  assert.ok(await page.locator('#git-panel .git-branch-current-mark').count() >= 1, `${label}: the current branch is marked with the dot`);
  assert.equal(await page.locator('#git-panel .git-branch-row.is-current .git-branch-current-mark').count(), 1, `${label}: the current branch row wears exactly one dot`);
  assert.ok(await page.locator("#git-panel .git-search-input").isVisible(), `${label}: a long branch list gets its filter box`);

  await expectNoSidewaysScroll(page, label, "the branch tree");
  if (touch) await touchPlates(page, label, ["#git-panel .git-branch-row"]);

  // The filter narrows the tree to the matches, and the match is reachable. The
  // rows are labelled with the name minus the prefix, as Branchshift's are.
  await page.locator("#git-panel .git-search-input").fill("docs");
  await page.waitForTimeout(60);
  const filtered = (await page.locator("#git-panel .sidebar-project-context-menu-branch-name").allInnerTexts()).map((t) => t.trim());
  assert.ok(filtered.includes("docs"), `${label}: a query keeps the group its match lives in (saw ${filtered.join(", ")})`);
  assert.ok(filtered.includes("panel-notes"), `${label}: and the match itself`);
  assert.ok(!filtered.includes("chore"), `${label}: and folds away what does not match`);
  assert.ok(!filtered.includes("flat-chat-blocks"), `${label}: the current branch's row is folded too`);
  await page.locator("#git-panel .git-search-input").fill("");
  await page.waitForTimeout(60);

  // ─── level 2: one branch's commits ───
  // The tree labels a row with the name minus its prefix, so the branch under
  // `feat/panel/` is the row named `git-view`.
  // The tree's folders open folded; open feat and panel so the nested leaf is
  // on screen, the way the reader opens them before clicking a branch.
  const localSection = page.locator('#git-panel .git-tree-section:has(.git-tree-section-title:text-is("Local"))');
  for (const folder of ["feat", "panel"]) {
    const folderRow = localSection.locator(`.git-branch-row.is-group:has(.sidebar-project-context-menu-branch-name:text-is("${folder}"))`).first();
    if ((await folderRow.getAttribute("aria-expanded")) === "false") {
      await folderRow.click();
      await page.waitForTimeout(60);
    }
  }
  await page.waitForSelector('#git-panel .sidebar-project-context-menu-branch-name:text-is("git-view")', { timeout: 5000 });


  await page.locator('#git-panel .sidebar-project-context-menu-branch-name:text-is("git-view")').first().click();
  await page.waitForSelector("#git-panel .git-log-row");
  const commits = page.locator("#git-panel .git-log-row");
  assert.ok(await commits.count() >= 2, `${label}: the commit list has rows (${await commits.count()})`);
  assert.ok(await page.locator("#git-panel .git-log-hash").first().innerText() !== "", `${label}: a row carries the short hash`);
  if (touch) {
    // A phone's row is the subject and the moment, not the hash: eight mono characters
    // in a 390px row cost the subject a third of its line, and the hash is in the row's
    // menu, in the detail, and searchable. `innerText` answers a hidden node's text, so
    // the text assertion above says the hash is in the row; visibility says it is not painted.
    assert.ok(!(await page.locator("#git-panel .git-log-hash").first().isVisible()),
      `${label}: a phone's row does not paint the hash`);
  } else {
    assert.ok(await page.locator("#git-panel .git-log-hash").first().isVisible(), `${label}: a desktop row shows the short hash`);
  }
  assert.ok(await page.locator("#git-panel .git-graph-layer").count() === 1, `${label}: the graph is drawn behind the list`);
  await expectNoSidewaysScroll(page, label, "the commit list");
  if (touch) {
    // The commit row is the graph's grid (28-32px), not a thumb's plate; the
    // control inside it is. Measured as what it is.
    const commitRow = await box(page, "#git-panel .git-log-row");
    assert.ok(commitRow.h >= 32, `${label}: a commit row is at least the grid's 32 (${commitRow.h})`);
    await touchPlates(page, label, ["#git-panel .git-row-menu-button", "#git-panel .git-icon-button"], 32);
  }

  // ─── level 3: one commit, its files and its diff ───
  await page.locator('#git-panel .git-log-row:has-text("memory sampler")').first().click();
  await page.waitForSelector("#git-panel .git-file-row");
  assert.equal(await page.locator("#git-panel .git-file-row").count(), 2, `${label}: the commit lists the files it touched`);
  // Picking a file is how its diff arrives. The stacked phone keeps the detail
  // below the fold, so the patch is asserted where the columns sit side by side.
  const detail = await page.locator("#git-panel").innerText();
  assert.match(detail, /LogPanel\.tsx/, `${label}: the commit detail names the file`);
  if (!touch) {
    // A press on the file's name opens the file in the panel (its own button);
    // the row is what asks for the commit's patch for this file, so the press
    // lands on the row's status letter, outside the name button.
    await page.locator("#git-panel .git-file-row .git-file-letter").first().click();

    await page.waitForSelector("#git-panel .file-diff-split-row", { timeout: 5_000 }).catch(() => null);
    const withPatch = await page.locator("#git-panel").innerText();
    // The view is built from hunks (the `@@` header is consumed as the hunk's
    // marker), so the assertion reads the lines it drew.
    assert.ok(await page.locator("#git-panel .file-diff-split-row").count() >= 2, `${label}: the picked file shows its diff`);
    assert.match(withPatch, /--git-lane-1: var\(--ansi-blue\)/, `${label}: the diff shows the added line`);
  }
  await expectNoSidewaysScroll(page, label, "the commit detail");

  // ─── the detail reads in two columns, and a long message stays in its box ───
  const message = await box(page, "#git-panel .git-commit-detail-message");
  const files = await box(page, "#git-panel .git-commit-files");
  const panelBox = await box(page, "#git-panel");
  assert.ok(files.x >= message.x + message.w - 1,
    `${label}: the message and its FILES are columns beside each other (message ${message.x}+${message.w}, files x=${files.x})`);
  const divider = await page.locator("#git-panel .git-commit-files")
    .evaluate((el) => Number.parseFloat(getComputedStyle(el).borderLeftWidth));
  assert.ok(divider >= 1, `${label}: a divider separates the message from the files (${divider}px)`);
  const detailBox = await page.locator("#git-panel .git-commit-detail-message").evaluate((el) => ({
    scrolls: el.scrollHeight > el.clientHeight,
    overflowY: getComputedStyle(el).overflowY,
    bottom: el.getBoundingClientRect().bottom,
  }));
  assert.ok(detailBox.scrolls && detailBox.overflowY === "auto",
    `${label}: a long commit message scrolls in its own box (scrolls ${detailBox.scrolls}, ${detailBox.overflowY})`);
  assert.ok(detailBox.bottom <= panelBox.y + panelBox.h + 1,
    `${label}: the message does not run out under the window's bar (bottom ${detailBox.bottom}, panel ${Math.round(panelBox.y + panelBox.h)})`);
  const panelText = await page.locator("#git-panel").innerText();
  assert.ok(!/Pick a file to read its diff/.test(panelText), `${label}: the empty diff area says nothing`);

  // ─── a branch and its remote, at the same checkpoint, are one chip ───
  // The asked-for #CDC12D border is the checked-out branch alone: its local
  // chip (here unpushed: the dotted square, yellow), and its remote-tracking
  // chips (yellow). A synced pair on another branch is solid, not yellow.
  // The chip reading is about the whole log: the branch pick filtered the list to
  // that branch's history, so put every branch back (the ×) before reading which
  // chips the rows wear.
  if (await page.locator("#git-panel .git-chip-clear").count()) {
    await page.locator("#git-panel .git-chip-clear").first().click();
    await page.waitForTimeout(300);
  }


  const currentChip = page.locator("#git-panel .git-ref-chip.is-current.git-ref-branch");
  assert.equal(await currentChip.count(), 1, `${label}: one chip carries the checked-out branch`);
  assert.equal((await currentChip.first().innerText()).trim(), "fix/flat-chat-blocks",
    `${label}: the current branch chip carries the branch name`);
  const currentBorder = await currentChip.first().evaluate((el) => getComputedStyle(el).borderTopColor);
  assert.equal(currentBorder, "rgb(205, 193, 45)", `${label}: the current branch chip wears the asked-for colour (${currentBorder})`);
  const currentRemote = page.locator("#git-panel .git-log-row .git-ref-chip.is-current.git-ref-remote");
  assert.equal(await currentRemote.count(), 1, `${label}: one chip carries the current branch's remote`);
  assert.equal((await currentRemote.first().innerText()).trim(), "origin/fix/flat-chat-blocks",
    `${label}: the remote chip carries the remote-tracking name`);
  const currentRemoteStyle = await currentRemote.first().evaluate((el) => {
    const cs = getComputedStyle(el);
    return { color: cs.borderTopColor, style: cs.borderTopStyle, width: cs.borderTopWidth };
  });
  assert.equal(currentRemoteStyle.color, "rgb(205, 193, 45)", `${label}: the current branch's remote chip wears the asked-for colour (${currentRemoteStyle.color})`);
  assert.equal(currentRemoteStyle.style, "dashed", `${label}: a remote chip keeps the dashed remote edge (${currentRemoteStyle.style})`);
  assert.equal(currentRemoteStyle.width, "1px", `${label}: the current branch's remote chip is as thin as the other remote chips (${currentRemoteStyle.width})`);
  // The commit detail's chips are the log's chips: the same component with the
  // current-branch mark, so both areas draw the checked-out branch identically.
  // The row click toggles the selection off on the already-picked row, and the
  // level-3 pass left this very commit picked, so pick a different commit first.
  await page.locator("#git-panel .git-log-row").first().click();


  await page.locator("#git-panel .git-log-row:has(.git-ref-chip.is-current.git-ref-remote)").first().click();
  const detailChip = page.locator("#git-panel .git-commit-detail-refs .git-ref-chip.is-current.git-ref-remote");
  await detailChip.waitFor({ state: "attached", timeout: 5000 });
  const detailStyle = await detailChip.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { color: cs.borderTopColor, style: cs.borderTopStyle, width: cs.borderTopWidth, weight: cs.fontWeight };
  });
  const logStyle = await currentRemote.first().evaluate((el) => {
    const cs = getComputedStyle(el);
    return { color: cs.borderTopColor, style: cs.borderTopStyle, width: cs.borderTopWidth, weight: cs.fontWeight };
  });
  assert.deepEqual(detailStyle, logStyle, `${label}: the commit detail draws the branch chip with the commits log design (${JSON.stringify(detailStyle)} vs ${JSON.stringify(logStyle)})`);
  // The local half of that check, and the report the user filed: the commit
  // message area drew the checked-out branch chip 1px while the commits log drew
  // it 2px #CDC12D. Both areas run the same component with the current-branch
  // Pick the commit the checked-out branch stands on (the row carrying its
  // branch chip), then read the same chip in the commit detail: the report the
  // user filed is about that pair of chips, so measure that pair.
  await page.locator("#git-panel .git-log-row:has(.git-ref-chip.is-current.git-ref-branch)").first().click();
  await page.waitForTimeout(200);


  const detailBranchChip = page.locator("#git-panel .git-commit-detail-refs .git-ref-chip.is-current.git-ref-branch");
  assert.equal(await detailBranchChip.count(), 1, `${label}: the commit detail carries the checked-out branch chip`);
  const detailBranchStyle = await detailBranchChip.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { color: cs.borderTopColor, style: cs.borderTopStyle, width: cs.borderTopWidth, weight: cs.fontWeight };
  });
  const logBranchStyle = await currentChip.first().evaluate((el) => {
    const cs = getComputedStyle(el);
    return { color: cs.borderTopColor, style: cs.borderTopStyle, width: cs.borderTopWidth, weight: cs.fontWeight };
  });
  assert.deepEqual(detailBranchStyle, logBranchStyle, `${label}: the commit detail draws the current branch chip exactly like the log (` + JSON.stringify(detailBranchStyle) + ` vs ` + JSON.stringify(logBranchStyle) + `)`);
  assert.equal(detailBranchStyle.width, "2px", `${label}: the current branch chip is 2px in the commit detail (` + detailBranchStyle.width + `)`);
  assert.equal(detailBranchStyle.color, "rgb(205, 193, 45)", `${label}: the current branch chip wears the asked-for colour in the commit detail (` + detailBranchStyle.color + `)`);

  const syncedRow = page.locator("#git-panel .git-log-row:has(.git-ref-chip.is-synced:not(.is-current))").first();
  // The row carries three facts: the pair (one chip), the branch that opens the
  // log filter, and the remote-tracking tip of the current branch.
  assert.equal(await syncedRow.locator(".git-ref-chip").count(), 3,

    `${label}: the branch and its remote are one chip, not two (${await syncedRow.locator(".git-ref-chip").count()} chips on that row)`);
  const synced = syncedRow.locator(".git-ref-chip.is-synced");
  assert.equal(await synced.count(), 1, `${label}: one chip carries the pair`);
  assert.equal((await synced.first().innerText()).trim(), "origin & feat/synced-branch",
    `${label}: the chip says origin & the branch`);
  const syncedBorder = await synced.first().evaluate((el) => getComputedStyle(el).borderTopColor);
  assert.notEqual(syncedBorder, "rgb(205, 193, 45)", `${label}: #CDC12D is reserved for the current branch chip (${syncedBorder})`);

  // ─── right click is the row's own menu (the fork's context menu) ───
  // (The phone shows one Git view at a time, so a branch row is only reachable
  // where the branch tree is up; `panel-reports.test.mjs` 6 checks both sources.)
  if (!touch) {
    for (const [what, selector] of [["a commit row", "#git-panel .git-log-row"], ["a branch row", "#git-panel .git-branch-row:not(.is-group)"]]) {
      await page.locator(selector).first().click({ button: "right" });
      await page.waitForTimeout(150);
      const menus = await page.locator(".native-popover.app-menu, #git-panel .git-menu").count();
      assert.equal(menus, 1, `${label}: right click on ${what} opens the row's own menu (${menus})`);
      await page.keyboard.press("Escape");
      await page.waitForTimeout(150);

    }
  }

  // The phone layout shows one Git view at a time, so the branch list is off screen
  // once a branch was picked; the filter is exercised where both views are up.
  if (!touch) {
    // ─── picking a branch is `git log <branch>`; × puts every branch back ───
    // The level-2 branch click already set a filter; clear it first, and read the
    // query the panel sends — that is where "show this branch's commits" lives.
    if (await page.locator("#git-panel .git-chip-clear").count()) {
        await page.evaluate(() => { window.__logQueries = []; });
        await page.locator("#git-panel .git-chip-clear").first().click();
        await page.waitForTimeout(300);
        assert.equal((await page.evaluate(() => window.__logQueries.at(-1)))?.branch, undefined,
            `${label}: × asks for every branch again`);
        assert.equal(await page.locator("#git-panel .git-filter-chips .git-chip").count(), 0, `${label}: × takes the branch chip away`);
    }
    const allRows = await page.locator("#git-panel .git-log-row").count();
    await page.evaluate(() => { window.__logQueries = []; });
    await page.locator('#git-panel .sidebar-project-context-menu-branch-name:text-is("git-view")').first().click();
    await page.waitForTimeout(300);
    const asked = await page.evaluate(() => window.__logQueries.map((query) => ({ branch: query.branch, search: query.search })));
    assert.equal(asked.at(-1)?.branch, "feat/panel/git-view", `${label}: the log is asked for that branch's commits (asked: ${JSON.stringify(asked.at(-1))})`);
    const chip = page.locator("#git-panel .git-log-panel .git-panel-section-header .git-filter-chips .git-chip");
    assert.ok((await chip.first().innerText()).includes("git-view"), `${label}: the picked branch shows as the filter`);
    // The chip belongs to the row that names the view (`Commits 200`), not to a row
    // of its own: a row under the title cost the log a line of commits.
    const chipRow = await page.evaluate(() => {
      const header = document.querySelector("#git-panel .git-log-panel .git-panel-section-header");
      const chipEl = header?.querySelector(".git-filter-chips .git-chip");
      const h = header?.getBoundingClientRect();
      const c = chipEl?.getBoundingClientRect();
      return h && c ? { sameRow: c.top >= h.top - 1 && c.bottom <= h.bottom + 1, headerHeight: Math.round(h.height) } : null;
    });
    assert.ok(chipRow?.sameRow, `${label}: the branch chip is on the Commits row (${JSON.stringify(chipRow)})`);

    // ─── the filter row, and the date a commit is read by ───
    // The Commits head gained its branches-fold glyph (4dc1086c6) ahead of the filter,
    // so `first()` is no longer the filter button; name the control the step presses.
    await page.locator('#git-panel .git-log-panel .git-panel-section-header .git-icon-button[aria-label="Filter the commits"]').click();
    await page.waitForSelector("#git-panel .git-filter-row", { timeout: 5_000 });
    const filterGap = await page.evaluate(() => {
      const row = document.querySelector("#git-panel .git-filter-row");
      const above = row?.previousElementSibling?.getBoundingClientRect();
      // The reading gap: the field's own edge under the rule, not the row box,
      // whose padding is the space.
      const field = row?.querySelector(".git-search-input")?.getBoundingClientRect();
      // Every field of the row — the author box and the two date boxes included — is the
      // branch search box's height. A native `type="date"` field brings its own metrics,
      // so the date boxes were the tall ones.
      // The branch tree's search rides its header row now (the header names the section
      // by the field's placeholder), so the box this row's fields are told to match is
      // that header's field: same control height, and it stays inside the header's box
      // at the split's minimum.
      const branch = document
        .querySelector("#git-panel .git-panel-section-header.is-search-row .git-search-input")
        ?.getBoundingClientRect();
      const branchRowEl = document.querySelector("#git-panel .git-panel-section-header.is-search-row");
      const branchRow = branchRowEl?.getBoundingClientRect();
      const boxes = [...(row?.querySelectorAll("input") ?? [])].map((el) => Math.round(el.getBoundingClientRect().height));
      return field && above && branch && branchRow && branchRowEl
        ? {
          gap: Math.round(field.top - above.bottom),
          // The field is inside its header row, not past its edge: the header's own box
          // is what the split's minimum must not overflow.
          level: Math.round(branch.top - branchRow.top),
          insideRow: branch.right <= branchRow.right + 1 && branch.left >= branchRow.left - 1,
          boxes,
          branchBox: Math.round(branch.height),
          // The branches head is one of the panel's heads: its box is `--panel-header-h`
          // **with the rule inside it**, and its rule is the file header's (`--hairline` in
          // `--separator`). It used to paint no rule at all, so the column's head was the only
          // head in the panel that ended without a line, a box 1px off its neighbours.
          branchRowHeight: branchRow.height,
          branchRowRule: (() => {
            const s = getComputedStyle(branchRowEl);
            return { width: s.borderBottomWidth, color: s.borderBottomColor };
          })(),
          // The token is read **where the row lives**: the panel re-declares the pair for a
          // thumb, so the value at `:root` (44px) is not the value this row uses.
          rowH: parseFloat(getComputedStyle(branchRowEl).getPropertyValue("--panel-header-h")),
        }
        : null;
    });
    assert.ok(filterGap, `${label}: the filter row and the branch search box are measurable`);
    assert.ok(filterGap.gap >= 5, `${label}: the search row is not flush against the row above (${filterGap.gap}px)`);
    assert.ok(filterGap.level >= 0 && filterGap.insideRow,
      `${label}: the branch search box sits inside its header row (${JSON.stringify(filterGap)})`);
    for (const box of filterGap.boxes) {
      assert.equal(box, filterGap.branchBox, `${label}: every field of the row is the branch search box's height (${box} vs ${filterGap.branchBox})`);
    }

    // ─── the split's two heads are one band ───
    // The repository row (the side column's head) and the `Commits` header (the main
    // column's head) sit side by side, so they are read against each other. Each is the panel
    // header's box — `--panel-header-h` — with its own rule drawn *inside* that box in
    // `--separator`, the pair the file header's row draws, so the two boxes open together,
    // their rules are one line, and both are as tall as the file's head above them. The
    // repository row used to be `min-height` plus `padding: 3px` — a 24px control made it
    // 31px, and its `--border` line sat three pixels under the Commits header's and painted
    // heavier than the line beside it. The Commits header used to have no rule of its own: the
    // filter row below it carried the only line, and that line went away with the filter row,
    // leaving the commits list without the separation every other panel header has. Both then
    // carried the token **plus** 1px with the rule under it, which is the row that left them a
    // pixel taller than the file header's head and a pixel below its line.
    const heads = await page.evaluate(() => {
      const toolbar = document.querySelector("#git-panel .git-panel-toolbar");
      const header = document.querySelector("#git-panel .git-log-panel > .git-panel-section-header");
      const picker = toolbar?.querySelector(".git-repo-button");
      if (!toolbar || !header || !picker) return null;
      // Each row's own token, not the root's: the Git panel's head rows are a tier of
      // their own under a thumb (36/32), and that is the box these rows are built from.
      const rowH = parseFloat(getComputedStyle(toolbar).getPropertyValue("--panel-header-h"));
      const tb = toolbar.getBoundingClientRect();
      const hb = header.getBoundingClientRect();
      const ts = getComputedStyle(toolbar);
      const hs = getComputedStyle(header);
      return {
        rowH,
        toolbarHeight: tb.height,
        headerHeight: hb.height,
        toolbarTop: tb.top,
        headerTop: hb.top,
        pickerHeight: picker.getBoundingClientRect().height,
        controlH: parseFloat(getComputedStyle(toolbar).getPropertyValue("--panel-header-control-h")),
        toolbarRule: { width: ts.borderBottomWidth, color: ts.borderBottomColor, top: tb.bottom - parseFloat(ts.borderBottomWidth) },
        commitsRule: { width: hs.borderBottomWidth, color: hs.borderBottomColor, top: hb.bottom - parseFloat(hs.borderBottomWidth) },
      };
    });
    assert.ok(heads, `${label}: the repository row and the Commits header are measurable`);
    assert.equal(Math.round(heads.toolbarHeight), Math.round(heads.rowH),
      `${label}: the repository row is the panel header's box, its rule drawn inside it (${heads.toolbarHeight}px vs ${heads.rowH}px)`);
    assert.equal(Math.round(heads.headerHeight), Math.round(heads.rowH),
      `${label}: the Commits header is the same box (${heads.headerHeight}px vs ${heads.rowH}px)`);
    // The branches head, one row under the repository row, is the same box and the same rule:
    // every head the reader sees at once in the panel is measured by the file header.
    assert.equal(Math.round(filterGap.branchRowHeight), Math.round(heads.rowH),
      `${label}: the branches head is the panel header's box too (${filterGap.branchRowHeight}px vs ${heads.rowH}px)`);
    // The 2026-12 request took the rule off this head: the tree's own section seams
    // close the column, and the line read as a divider stacked above LOCAL. The
    // Commits head keeps its rule; the branches head closes with nothing.
    assert.equal(filterGap.branchRowRule.width, "0px",
      `${label}: the branches head closes with no rule of its own (${filterGap.branchRowRule.width})`);

    assert.ok(heads.pickerHeight <= heads.toolbarHeight - 1,
      `${label}: the repository picker fits the row it leads (${heads.pickerHeight} of ${heads.toolbarHeight})`);
    assert.ok(heads.pickerHeight >= heads.controlH - 1,
      `${label}: and keeps its control height (${heads.pickerHeight} vs ${heads.controlH})`);
    assert.equal(heads.toolbarRule.color, heads.commitsRule.color,
      `${label}: the row's rule is the Commits header's ink (${heads.toolbarRule.color} vs ${heads.commitsRule.color})`);
    assert.equal(heads.toolbarRule.width, heads.commitsRule.width,
      `${label}: and its width (${heads.toolbarRule.width} vs ${heads.commitsRule.width})`);
    if (!touch) {
      // Side by side, the two rules are one line and the two boxes start together.
      assert.ok(Math.abs(heads.toolbarTop - heads.headerTop) <= 0.5,
        `${label}: the two heads start at the same line (toolbar ${heads.toolbarTop}, Commits ${heads.headerTop})`);
      assert.ok(Math.abs(heads.toolbarRule.top - heads.commitsRule.top) <= 0.5,
        `${label}: and their rules are the same line (toolbar ${heads.toolbarRule.top}, Commits ${heads.commitsRule.top})`);
    }
    if (touch) {
      // A thumb lifts the panel's head rows, but not to the file header's 44px: the Git view
      // stacks three of them in one phone column — its own row, the branches' search row, the
      // Commits head — and 44px of each is a fifth of the screen before a branch is read. The
      // panel re-declares the pair one notch under the thumb's (36px of row, 32px of control),
      // so its heads are **one** measure; the file header, a shell and the file list keep the
      // root's 44/36.
      const stacked = await page.evaluate(() => {
        const rows = [
          document.querySelector("#git-panel .git-panel-toolbar"),
          document.querySelector("#git-panel .git-panel-section-header.is-search-row"),
          document.querySelector("#git-panel .git-log-panel > .git-panel-section-header"),
        ];
        const panelEl = document.querySelector("#git-panel");
        return {
          heights: rows.map((el) => (el ? Math.round(el.getBoundingClientRect().height) : 0)),
          panelRowH: Math.round(parseFloat(getComputedStyle(panelEl).getPropertyValue("--panel-header-h"))),
          panelControlH: Math.round(parseFloat(getComputedStyle(panelEl).getPropertyValue("--panel-header-control-h"))),
          rootRowH: Math.round(parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--panel-header-h"))),
        };
      });
      const [stackToolbar, stackBranches, stackCommits] = stacked.heights;
      assert.ok(stackToolbar > 0 && stackBranches > 0 && stackCommits > 0,
        `${label}: the phone shows the three head rows (${JSON.stringify(stacked.heights)})`);
      assert.equal(stacked.panelRowH, 36, `${label}: the Git panel's head row is 36px for a thumb (root is ${stacked.rootRowH})`);
      assert.equal(stacked.panelControlH, 32, `${label}: around a 32px control`);
      for (const [name, height] of [["the repository row", stackToolbar], ["the branches head", stackBranches], ["the Commits head", stackCommits]]) {
        assert.equal(height, stacked.panelRowH, `${label}: ${name} is the panel's one head row (${height} vs ${stacked.panelRowH})`);
      }
      assert.ok(stacked.panelRowH < stacked.rootRowH,
        `${label}: and the Git view's heads are the smaller row, not the file header's (${stacked.panelRowH} vs ${stacked.rootRowH})`);
    }
    // The column says when, not “14h”: a commit list is read across a week.
    const dateText = (await page.locator("#git-panel .git-log-date").first().innerText()).trim();
    if (touch) {
      // A phone paints the short form of the same moment (`11-25 23:21`): the year is
      // the half of `2026-11-25 23:21` a thumb never reads, and its 104px is the room
      // the subject keeps instead.
      assert.match(dateText, /^\d{2}-\d{2} \d{2}:\d{2}$/, `${label}: the phone's row states the moment (${dateText})`);
    } else {
      assert.match(dateText, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/, `${label}: the row states the date and the time (${dateText})`);
    }
    const filteredRows = await page.locator("#git-panel .git-log-row").count();
    assert.ok(filteredRows < allRows, `${label}: the list is that branch's history, not every branch's (${filteredRows} of ${allRows})`);
    const firstSubject = (await page.locator("#git-panel .git-log-subject").first().innerText()).trim();
    assert.match(firstSubject, /memory sampler/, `${label}: the branch's own tip is the first row (${firstSubject})`);

    await page.locator("#git-panel .git-chip-clear").first().click();
    await page.waitForTimeout(300);
    assert.equal(await page.locator("#git-panel .git-filter-chips .git-chip").count(), 0, `${label}: × takes the branch chip away`);
    assert.equal((await page.evaluate(() => window.__logQueries.at(-1)))?.branch, undefined, `${label}: × asks for every branch again`);
    assert.equal(await page.locator("#git-panel .git-log-row").count(), allRows, `${label}: × puts the whole history back (${allRows} rows)`);

  }

  // The search box and the project list are asserted in
  // `components/git/panel-reports.test.mjs` (9, 10): the search's contract is the
  // `search` it puts on the log query, and the switcher's is the list it renders.
  // Here, opening the filter row above an open commit detail leaves the virtualised
  // list too short to paint a row — that measures the layout, not the filter, and
  // the `?wide=1` pass below is where the rendered list is measured.


  // ─── the Commit tab: the working tree split, with the checkbox as the selection ───
  // The tabs are glyphs: the label is the accessible name, never the row's text.
  await page.locator('#git-panel .git-tabs .git-tab[aria-label="Commit"]').first().click();
  await page.waitForSelector("#git-panel .git-change-row");
  const groups = await page.locator("#git-panel .git-change-group-label").allInnerTexts();
  assert.ok(groups.length >= 2, `${label}: the working tree is split into its groups (${groups.join(" / ")})`);
  assert.ok(await page.locator("#git-panel .git-change-row").count() >= 3, `${label}: every change is a row`);
  assert.ok(await page.locator("#git-panel .git-checkbox").count() >= 3, `${label}: each row carries its selection checkbox`);
  await expectNoSidewaysScroll(page, label, "the commit panel");
  if (touch) {
    await touchPlates(page, label, ["#git-panel .git-tabs .git-tab"], 32);
    // The commit page's own toolbar is the third row of that stack, so it is the same box.
    const commitRow = await box(page, "#git-panel .git-commit-toolbar");
    const panelRowH = await page.evaluate(() =>
      Math.round(parseFloat(getComputedStyle(document.querySelector("#git-panel")).getPropertyValue("--panel-header-h"))));
    assert.equal(Math.round(commitRow.h), panelRowH,
      `${label}: the commit toolbar is the panel's one head row (${commitRow.h} vs ${panelRowH})`);
  }

  results.push({
    label,
    branches: await rows.count(),
    commits: await commits.count(),
    groups: groups.length,
  });
  await page.screenshot({ path: `${out}/${label.replace(/[^a-z0-9]+/gi, "-")}.png`, fullPage: false });
  await context.close();
}

await panel("desktop", { width: 1440, height: 900, touch: false });
await panel("desktop-dark", { width: 1440, height: 900, touch: false, theme: "dark" });
await panel("phone", { width: 390, height: 844, touch: true });
await panel("phone-dark", { width: 390, height: 844, touch: true, theme: "dark" });
await panel("narrow-window", { width: 900, height: 700, touch: false });

/**
 * A repository the size of a real one: eighteen lanes, two hundred commits.
 *
 * The four-commit fixture cannot show this layout, and that is how the commit
 * rows shipped broken: the row class was shared with the project panel's
 * two-line commit list, so the log row was a column — the subject at zero
 * height, the sha on top of the author, no message on screen. A wide page also
 * makes the graph's fixed width a lie: eighteen lanes need 192px, not 76.
 */
async function wideLog(label, { width, height, theme, touch }) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 2,
    hasTouch: touch,
    isMobile: touch,
    colorScheme: theme === "dark" ? "dark" : "light",
  });
  const page = await context.newPage();
  page.on("pageerror", (error) => { pageErrors.push(`${label} (wide): ${error.message}`); if (process.env.GIT_PANEL_DEBUG) console.log("PAGEERROR", label, error.message.slice(0, 200)); });
  await page.goto(`${url}?theme=${theme}&wide=1&commits=200&lanes=18`);
  await page.waitForSelector("#git-panel", { timeout: 15_000 });
  if (touch) {
    // On a phone the panel is one column at a time, and it opens on the branches:
    // picking one switches to the log and filters it in the same act.
    await page.locator("#git-panel .git-branch-row:not(.is-group)").first().click();
  }
  await page.waitForSelector("#git-panel .git-log-row", { timeout: 15_000 });
  await page.waitForTimeout(400);
  if (!touch) {
    // The reported action, on a desktop panel: pick a branch, read its commits.
    await page.locator("#git-panel .git-branch-row:not(.is-group)").first().click();
    await page.waitForTimeout(400);
  }

  const rows = await page.evaluate(() => {
    const row = document.querySelector(".git-log-row");
    const graph = document.querySelector(".git-graph-layer");
    const scroll = document.querySelector(".git-log-scroll");
    const children = [...row.children].map((el) => {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return { cls: el.className.toString(), display: cs.display, position: cs.position, top: el.offsetTop, left: el.offsetLeft, x: r.x, right: r.right, w: r.width, h: r.height, text: (el.textContent ?? "").trim().slice(0, 24) };
    });
    const indent = Number.parseFloat(getComputedStyle(row).paddingLeft);
    return {
      painted: document.querySelectorAll(".git-log-row").length,
      rowWidth: Math.round(row.getBoundingClientRect().width),
      indent,
      graphWidth: graph ? Math.round(graph.getBoundingClientRect().width) : 0,
      scrollWidth: Math.round(scroll.getBoundingClientRect().width),
      subjectText: (document.querySelector(".git-log-subject")?.textContent ?? "").trim(),
      children,
    };
  });

  assert.ok(rows.painted >= 10, `${label} (wide): a long list is virtualised, ${rows.painted} rows painted of 200`);
  assert.ok(rows.subjectText.startsWith("commit 0"), `${label} (wide): the subject is on screen — "${rows.subjectText.slice(0, 30)}"`);

  // One line, no overlap: the columns of a commit row are one line of reading.
  // A phone drops the author and the hash on purpose (the row is the subject and the
  // moment it happened — the date stays, in its short form); anything else that vanishes
  // is a layout that lost a column.
  const line = rows.children.filter((child) => child.cls.includes("git-log") || child.cls.includes("git-row-menu"));
  const hidden = line.filter((child) => child.display === "none").map((child) => child.cls);
  const mayHide = touch ? ["git-log-author", "git-log-hash"] : ["git-log-author", "git-log-date"];
  for (const cls of hidden) {
    assert.ok(mayHide.includes(cls), `${label} (wide): ${cls} is hidden, and only ${mayHide.join(" and ")} may be`);
  }
  const shown = line.filter((child) => child.display !== "none");
  for (const child of shown) {
    assert.ok(child.h >= 14, `${label} (wide): ${child.cls} has a height (${child.h}) — a column collapsed to nothing`);
  }
  // The row's menu button is pinned to the row's right edge (it is absolutely
  // placed, so a row of thirty pixels can carry a control of thirty-six). It is
  // not one of the reading columns.
  const flow = shown.filter((child) => child.position !== "absolute");
  // They share a line: the centres align. A touch control is 36 in a 28-pixel
  // row (the plate rule), so `offsetTop` alone would call that a second line.
  const subject = flow.find((child) => child.cls.includes("git-log-subject"));
  const middle = subject.top + subject.h / 2;
  for (const child of flow) {
    const centre = child.top + child.h / 2;
    assert.ok(Math.abs(centre - middle) <= 4,
      `${label} (wide): ${child.cls} is on the subject's line (centre ${centre.toFixed(1)} against ${middle.toFixed(1)})`);
  }
  const ordered = [...flow].sort((a, b) => a.left - b.left);
  for (let index = 1; index < ordered.length; index += 1) {
    const previous = ordered[index - 1];
    const current = ordered[index];
    assert.ok(current.x >= previous.right - 1,
      `${label} (wide): ${previous.cls} and ${current.cls} do not overlap (${previous.right} > ${current.x})`);
  }

  // The graph is as wide as the lanes, and the row is indented by the same number.
  assert.ok(Math.abs(rows.indent - rows.graphWidth) < 1.5,
    `${label} (wide): the row's indent (${rows.indent}) is the graph's width (${rows.graphWidth})`);
  const budget = Math.max(36, Math.floor(rows.scrollWidth * 0.42));
  assert.ok(rows.graphWidth <= Math.min(206, budget) + 1,
    `${label} (wide): the graph takes at most its cap and 42% of the panel (${rows.graphWidth} of ${rows.scrollWidth})`);
  const lanes = 18;
  assert.ok(rows.graphWidth >= Math.min(lanes * 10 + 12, Math.min(206, budget)) - 1,
    `${label} (wide): eighteen lanes are given their width, up to the budget (${rows.graphWidth})`);
  assert.ok(subject.w >= 60, `${label} (wide): the subject keeps room beside the graph (${subject.w})`);

  // The reported action: pick a branch, read its commits. The filter goes on the
  // log, the graph is re-laid from that ref, and the rows must stay what they
  // are — one line each, with the subject.
  const afterBranch = await page.evaluate(() => {
    const row = document.querySelector(".git-log-row");
    if (!row) return null;
    const chips = [...document.querySelectorAll(".git-filter-chips .git-chip")].map((el) => el.textContent.trim());
    const children = [...row.children]
      .map((el) => ({ cls: el.className.toString(), display: getComputedStyle(el).display, x: el.getBoundingClientRect().x, right: el.getBoundingClientRect().right }))
      .filter((child) => child.display !== "none")
      .sort((a, b) => a.x - b.x);
    return {
      chips,
      rows: document.querySelectorAll(".git-log-row").length,
      subject: (document.querySelector(".git-log-subject")?.textContent ?? "").trim(),
      overlap: children.some((child, index) => index > 0 && child.x < children[index - 1].right - 1),
    };
  });
  assert.ok(afterBranch, `${label} (wide): a branch's log still has rows after the branch is picked`);
  assert.ok(afterBranch.chips.length >= 1, `${label} (wide): the picked branch shows as the log's filter (${afterBranch.chips.join(",")})`);
  assert.ok(afterBranch.subject.startsWith("commit"), `${label} (wide): the subject is readable after the branch is picked ("${afterBranch.subject.slice(0, 24)}")`);
  assert.ok(!afterBranch.overlap, `${label} (wide): the columns do not overlap after the branch is picked`);

  await expectNoSidewaysScroll(page, `${label} (wide)`, "a wide repository");
  await page.screenshot({ path: `${out}/${label.replace(/[^a-z0-9]+/gi, "-")}-wide.png`, fullPage: false });
  await context.close();
}

await wideLog("desktop", { width: 1440, height: 900, touch: false, theme: "light" });
await wideLog("desktop-dark", { width: 1440, height: 900, touch: false, theme: "dark" });
await wideLog("phone", { width: 390, height: 844, touch: true, theme: "light" });
await wideLog("narrow-window", { width: 900, height: 700, touch: false, theme: "light" });

await browser.close();
server.close();

assert.deepEqual(pageErrors, [], "the panel runs without page errors");
console.log(JSON.stringify(results, null, 2));
