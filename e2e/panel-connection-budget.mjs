import assert from "node:assert/strict";
import { chromium, webkit } from "playwright";

/**
 * The right panel's connection budget, measured in a real browser.
 *
 * The report: opening the file list and the Git view showed nothing, or took one to
 * three minutes. The server answered every one of those reads in 30–700 ms; the reads
 * were queued *inside the browser*, behind the page's long-lived event streams. A
 * browser allows about six open connections to one host over HTTP/1.1, and the page used
 * to spend them on streams: the open session, a terminal, the file watchers, the running
 * set, the scheduled changes, the background-task counts and the Git watcher — six to
 * seven, with the file tree's `GET /api/files/<dir>?type=list` and the Git view's
 * `POST /api/git/execute` waiting behind them and no client-side deadline. The tree
 * renders its empty wording while it waits ("No files found"), and the panel renders
 * "Reading the branches…", so a healthy server looked like a project with no files, no
 * branches and no commits.
 *
 * So this file measures the cost of opening the panel, in connections and in seconds:
 *
 *   1. the app's page-wide news (running set, scheduled, background tasks) rides ONE
 *      shared stream (`lib/app-events/bus.ts`), so it costs one connection, not three;
 *   2. a Git panel costs one stream per repository per browser, shared by the tabs that
 *      show the same repository (`components/git/git-api.ts`);
 *   3. opening the file list, the Git view and a terminal adds at most one connection each
 *      (three in all) to a page that is already open, and the app's page-wide news costs
 *      exactly one for the whole browser;
 *   4. with all of them open, a plain directory listing still answers in seconds, and
 *      the tree and the branch list paint.
 *
 * Point it at a running dev (or production) server:
 *
 *     PI_DESK_URL=http://127.0.0.1:30141 PI_DESK_SESSION=<id> node e2e/panel-connection-budget.mjs
 */

const base = process.env.PI_DESK_URL || "http://127.0.0.1:30141";
const session = process.env.PI_DESK_SESSION;
assert.ok(session, "PI_DESK_SESSION must name a session in a project with files and git history");
const url = `${base}/?session=${session}`;

/** Every read the panel makes is served in well under a second; the queue is the bug. */
const RENDER_BUDGET_MS = 25_000;
/** The commit list's read starts after the branch list arrives and has a 30 s deadline. */
const LOG_RENDER_BUDGET_MS = 40_000;
const LISTING_BUDGET_MS = 5_000;

const shotDir = "test-results/panel-connection-budget";
await import("node:fs").then(({ mkdirSync }) => mkdirSync(shotDir, { recursive: true }));

async function serverSnapshot() {
  const response = await fetch(`${base}/api/agent/debug`);
  if (!response.ok) throw new Error(`GET /api/agent/debug answered ${response.status}`);
  const body = await response.json();
  return { sseTotal: body.server.sseTotal, pages: body.server.pages, fileWatches: body.server.fileWatches, terminals: body.server.terminals.count };
}

/** `{sseTotal, fileWatches, terminals}` for the whole server: the number of open streams. */
async function streamCount() {
  const snapshot = await serverSnapshot();
  return { sseTotal: snapshot.sseTotal, fileWatches: snapshot.fileWatches, terminals: snapshot.terminals };
}

async function run(label, browserType) {
  const browser = await browserType.launch();
  const context = await browser.newContext({ viewport: { width: 1512, height: 950 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(`pageerror: ${String(error).slice(0, 160)}`));

  const opened = [];
  const started = Date.now();
  page.on("request", (request) => {
    const path = request.url().replace(base, "");
    // The page's long-lived streams: an agent/terminal/watch route ends in `/events`, and
    // the app's shared stream is `/api/app-events` — which does not contain `/events`.
    if (path.includes("/events") || path.includes("/api/app-events") || path.includes("watch-all")) {
      opened.push({ path: path.slice(0, 90), at: Date.now() - started });
    }
  });

  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.locator(".app-shell").first().waitFor({ state: "visible", timeout: 90_000 });
  await page.locator(".chat-composer").first().waitFor({ state: "visible", timeout: 90_000 });

  // The page at rest: the session's stream and the app's one shared stream.
  const idle = await streamCount();

  const clickIfVisible = async (role, name) => {
    const control = page.getByRole(role, { name, exact: true }).first();
    if (!(await control.isVisible().catch(() => false))) return false;
    await control.click();
    return true;
  };

  assert.ok(await clickIfVisible("button", "Show workspace"), "the right panel opens from its toggle");
  await page.locator("#file-panel").first().waitFor({ state: "visible", timeout: 60_000 });

  const treeStarted = Date.now();
  const treeToggle = page.getByRole("button", { name: "Show file list", exact: true }).first();
  if (await treeToggle.isVisible().catch(() => false)) await treeToggle.click();
  // The Git view's way in is its tab in the panel's strip (`TabBar.tsx`, `.file-tab--git`).
  // The strip's separate Git button is gone: the tab and that button were one job, and the
  // tab carries the changed-file count.
  const gitTab = page.locator("#file-panel .right-panel-tab-strip .file-tab--git").first();
  await gitTab.waitFor({ state: "visible", timeout: 60_000 });
  const gitStarted = Date.now();
  // The tab strip overflows its box when the panel has several tabs, and the Git tab can
  // sit past its edge: a DOM click, not an actionability-gated one.
  await gitTab.evaluate((el) => el.click());
  // The panel's terminal tab: TabBar's new-terminal button (components/TabBar.tsx, whose
  // `aria-label` is `terminal.newTerminal`), opened from the panel's tab strip.
  assert.ok(await clickIfVisible("button", "New terminal"), "a terminal opens from the panel's row");

  const treeRows = page.locator(".file-tree-row");
  const branchRows = page.locator(".git-branch-row");
  const logRows = page.locator(".git-log-subject");
  // The panel's terminal tabs, counted from the tab strip: a terminal's stream is per tab
  // (a shell's output belongs to the tab that shows it), so this is the bound the page's
  // terminal streams are allowed against. Restored shells of the project count here too.
  const terminalTabs = await page.locator('#file-panel .file-tab[aria-label^="Terminal:"]').count();

  const settle = async (locator, budgetMs, openedAtMs) => {
    while (Date.now() - openedAtMs < budgetMs) {
      const count = await locator.count().catch(() => 0);
      if (count > 0) return { ms: Date.now() - openedAtMs, count };
      await page.waitForTimeout(200);
    }
    return { ms: Date.now() - openedAtMs, count: await locator.count().catch(() => 0), timedOut: true };
  };

  const tree = await settle(treeRows, RENDER_BUDGET_MS, treeStarted);
  const git = await settle(branchRows, RENDER_BUDGET_MS, gitStarted);
  // The panel is ~335 px wide, which is the Git panel's narrow view: it shows the branches
  // OR the log, never both (components/GitPanel.tsx, `NarrowView`). The commit list opens
  // from a branch row — that is the reader's flow, so the test follows it: the current
  // branch's row, then its commits. That read is `getGraphData`, the panel's longest
  // deadline (30 s, `GIT_LOG_DEADLINE_MS`), so its budget is that read's, not the tree's.
  const currentBranch = page.locator(".git-branch-row.is-current").first();
  if (await currentBranch.isVisible().catch(() => false)) await currentBranch.evaluate((el) => el.click());
  const logStarted = Date.now();
  const log = await settle(logRows, LOG_RENDER_BUDGET_MS, logStarted);

  // With every stream open, a plain read of the directory the tree just listed.
  const listingMs = await page.evaluate(async (projectCwd) => {
    const row = document.querySelector(".file-tree-row");
    const rowPath = row?.getAttribute("data-file-path") ?? null;
    const fromRow = rowPath ? rowPath.replace(/\/[^/]*$/, "") : "";
    const target = projectCwd || fromRow;
    const began = performance.now();
    const response = await fetch(`/api/files/${encodeURIComponent(target)}?type=list`);
    const body = await response.json().catch(() => null);
    return { target, ms: Math.round(performance.now() - began), status: response.status, entries: (body?.entries ?? []).length };
  }, process.env.PI_DESK_CWD ?? "");

  const busy = await streamCount();
  await page.screenshot({ path: `${shotDir}/${label}.png` });

  console.log(`===== ${label} =====`);
  console.log(`streams at rest: ${JSON.stringify(idle)}`);
  console.log(`streams with the file list, the Git view and a terminal open: ${JSON.stringify(busy)}`);
  console.log(`page's streams opened: ${JSON.stringify(opened.map((entry) => entry.path))}`);
  console.log(`file tree: ${JSON.stringify(tree)}; branches: ${JSON.stringify(git)}; commits: ${JSON.stringify(log)}`);
  console.log(`a directory listing with every stream open: ${JSON.stringify(listingMs)}`);
  assert.ok(errors.length === 0, `no page errors: ${errors.join(" | ")}`);

  // What this page spent, counted from its own requests: the pool a browser gives an origin
  // is about six connections, and the page's long-lived streams are what the panels' reads
  // used to queue behind. Each kind of news costs one stream, and a terminal one per tab.
  const openedCount = (needle) => opened.filter((entry) => entry.path.includes(needle)).length;
  const streams = {
    appEvents: openedCount("/api/app-events"),
    git: openedCount("/api/git/events"),
    fileWatch: openedCount("/api/files/watch-all"),
    terminal: openedCount("/api/terminal/"),
    session: openedCount("/api/agent/") + openedCount("/api/chat/") + openedCount("/api/chat-workspace/"),
  };
  console.log(`the page's streams, by kind: ${JSON.stringify(streams)}; terminal tabs: ${terminalTabs}`);
  assert.equal(streams.appEvents, 1, `the app's page-wide news is ONE stream for the browser, opened ${streams.appEvents}`);
  assert.ok(streams.git <= 1, `the Git panels share one watcher per repository, opened ${streams.git}`);
  assert.ok(streams.fileWatch <= 1, `the file watchers share one stream, opened ${streams.fileWatch}`);
  assert.ok(streams.terminal <= Math.max(terminalTabs, 1), `one stream per terminal tab: ${streams.terminal} streams, ${terminalTabs} tabs`);
  // The whole page, in the browser's own budget: session + app news + git + watchers + one
  // terminal tab. Six is the pool; the panels' ordinary reads must fit in front of it, and
  // the listing below is the proof they do.
  assert.ok(opened.length <= 6, `the page spends at most six of the browser's connections: ${JSON.stringify(opened.map((entry) => entry.path))}`);
  // The server's own count, for context: on a dev server shared by several pages it also
  // carries their streams, so it is reported, not asserted against.
  console.log(`the server's streams went ${idle.sseTotal} → ${busy.sseTotal} (other pages of a shared server count here)`);
  assert.ok(tree.count > 0 && !tree.timedOut, `the file tree paints in ${tree.ms}ms: ${JSON.stringify(tree)}`);
  assert.ok(git.count > 0 && !git.timedOut, `the branch list paints in ${git.ms}ms: ${JSON.stringify(git)}`);
  assert.ok(log.count > 0 && !log.timedOut, `the commit list paints in ${log.ms}ms: ${JSON.stringify(log)}`);
  assert.ok(listingMs.ms < LISTING_BUDGET_MS && listingMs.status === 200 && listingMs.entries > 0,
    `a directory listing answers with every stream open: ${JSON.stringify(listingMs)}`);

  await browser.close();
}

for (const [label, type] of [["webkit", webkit], ["chromium", chromium]]) {
  await run(label, type);
}

console.log(`panel connection budget measured at ${base}`);
