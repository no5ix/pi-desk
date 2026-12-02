import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { chromium } from "playwright";
import { fixtureProjectPath, removeFixture, writePreviewFixture } from "./memory-fixture.mjs";

const run = promisify(execFile);

/**
 * Frontend memory probe.
 *
 * Drives the real browsing workflow — open several heavy sessions, switch between
 * them over and over, read a long conversation, walk a conversation full of
 * artifact previews, open the editor, go idle, repeat — and samples the browser
 * after every step.
 *
 * It measures the frontend, three ways at once:
 *
 *  - `Performance.getMetrics` is Chromium's own bookkeeping for this tab: the V8
 *    heap, the DOM node count and the live listener count. `Nodes` and
 *    `JSEventListeners` are the numbers that say *reachable*, not *allocated*, so
 *    they are the ones a repeated cycle has to return to.
 *  - the in-page counts (message rows, iframes, editors) name the objects a
 *    component is keeping alive.
 *  - the browser's process tree RSS is the part no page metric can show: a
 *    sandboxed preview frame is an opaque origin, so Chromium gives each of them
 *    its own renderer process. A tab that mounts ten previews costs ten processes,
 *    and no JS heap number in the page can see them.
 *
 * Usage:
 *   node e2e/workspace-memory.mjs [--base=http://127.0.0.1:30141]
 *        [--sessions=4] [--cycles=2] [--pages=4] [--artifacts=<session id filter>]
 *        [--json=test-results/workspace-memory.json] [--label=before]
 *
 * Needs a running dev server (`npm run dev`) and the sessions this machine has.
 */
const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const hit = argv.find((arg) => arg.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const base = flag("base", process.env.PI_WEB_BASE || "http://127.0.0.1:30141");
const sessionCount = Number(flag("sessions", "4"));
const cycles = Number(flag("cycles", "2"));
const olderPages = Number(flag("pages", "4"));
const scrollStops = Number(flag("scroll", "10"));
const outPath = flag("json", "test-results/workspace-memory.json");
const label = flag("label", "run");

/** A word that opens exactly one session through the sidebar's prompt search. */
function searchWord(session) {
  const words = String(session.firstMessage ?? "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length >= 6 && !/^[0-9]+$/u.test(word))
    .map((word) => word.toLowerCase());
  if (!words.length) return null;
  // The longest word of the session's own first prompt: the rarest handle on it.
  return words.reduce((best, word) => (word.length > best.length ? word : best));
}

/** Sessions big enough to matter, from one project, each reachable by search. */
async function pickTargets() {
  const res = await fetch(`${base}/api/sessions`);
  assert.ok(res.ok, `${base}/api/sessions answered ${res.status} — is the dev server running?`);
  const { sessions } = await res.json();
  const byProject = new Map();
  for (const session of sessions) {
    if (session.transient || session.workspaceKind === "chat") continue;
    if (!session.firstMessage) continue;
    const list = byProject.get(session.projectKey) ?? [];
    list.push(session);
    byProject.set(session.projectKey, list);
  }
  const scored = [...byProject.values()]
    .map((list) => list.filter((s) => s.messageCount >= 40 && searchWord(s)))
    .filter((list) => list.length >= sessionCount)
    .map((list) => ({
      list: [...list].sort((a, b) => b.messageCount - a.messageCount).slice(0, sessionCount),
    }))
    .sort((a, b) => b.list.reduce((sum, s) => sum + s.messageCount, 0) - a.list.reduce((sum, s) => sum + s.messageCount, 0));
  assert.ok(scored.length, `no project on disk holds ${sessionCount} searchable sessions of 40+ messages`);
  return scored[0].list;
}

/**
 * RSS of every process built from the Playwright Chromium build, in MB.
 *
 * The page's own heap is only the tab's JS. Sandboxed preview frames are opaque
 * origins, so Chromium places them in separate renderer processes; a frame with a
 * React preview parses a 670 KB inlined runtime in its own realm. Summing the
 * Playwright build's processes is the only way to see what a page of previews
 * really costs the machine — the user's own Chrome lives outside this path.
 */
async function browserTreeMb() {
  const { stdout } = await run("ps", ["-axo", "pid=,ppid=,rss=,command="]);
  let total = 0;
  let procs = 0;
  for (const line of stdout.split("\n")) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/);
    if (!m) continue;
    if (!m[4].includes(PLAYWRIGHT_CHROMIUM_DIR)) continue;    total += Number(m[3]);
    procs += 1;
  }
  return { treeMb: +(total / 1024).toFixed(1), procs };
}

/** One sample of the page. All of it is the browser's own accounting. */
async function sample(cdp, page, step, extra = {}) {
  const { metrics } = await cdp.send("Performance.getMetrics");
  const named = Object.fromEntries(metrics.map((m) => [m.name, m.value]));
  const dom = await page.evaluate(() => {
    const count = (selector) => document.querySelectorAll(selector).length;
    // The three caches that own the page's heavyweight payloads, read from the debug
    // hooks each of them publishes: the editor's models and the words its parking lot
    // keeps, the file tree's listings and their bytes, and the chat's expanded-content
    // caches. They are the numbers the bounds are stated in, so a probe row that carries
    // them says *why* the heap moved, not only that it did.
    const models = (window).__piEditorModels ? (window).__piEditorModels() : null;
    const listingCache = (window).__piFileListingCache;
    const listingSize = listingCache ? listingCache.size() : null;
    const listingStats = listingCache ? listingCache.stats() : null;
    const content = (window).__piContentCaches ? (window).__piContentCaches() : null;
    return {
      messageRows: count("[data-entry-id]"),
      monacoHosts: count(".monaco-editor"),
      terminals: count(".xterm"),
      iframes: count("iframe"),
      domNodes: document.querySelectorAll("*").length,
      monacoModels: models ? models.monacoModels : -1,
      parkedModels: models ? models.parked : -1,
      parkedBytes: models ? models.parkedBytes : -1,
      parkedProtectedBytes: models ? models.parkedProtectedBytes : -1,
      cacheEntries: listingSize ? listingSize.cached : -1,
      cacheBytes: listingSize ? listingSize.cachedBytes : -1,
      cacheOversized: listingStats ? listingStats.oversized : -1,
      contentBytes: content ? content.bytes : -1,
    };
  });
  const { treeMb, procs } = await browserTreeMb();
  return {
    step,
    heapMb: +(named.JSHeapUsedSize / 1048576).toFixed(2),
    heapTotalMb: +(named.JSHeapTotalSize / 1048576).toFixed(2),
    nodes: named.Nodes,
    listeners: named.JSEventListeners,
    documents: named.Documents,
    recalcStyleMs: +named.RecalcStyleDuration.toFixed(1),
    layoutMs: +named.LayoutDuration.toFixed(1),
    treeMb,
    procs,
    ...dom,
    ...extra,
  };
}

async function gc(cdp) {
  await cdp.send("HeapProfiler.collectGarbage");
}

/** A session named by id prefix (for a full cold open), else the heaviest target. */
async function previewSessionById(prefix, targets, fallback) {
  if (!prefix) return { session: targets.find((s) => s.messageCount > 60) ?? fallback, byUrl: false };
  const res = await fetch(`${base}/api/sessions`);
  const { sessions } = await res.json();
  const hit = sessions.find((s) => s.id.startsWith(prefix));
  assert.ok(hit, `no session id starts with ${prefix}`);
  return { session: hit, byUrl: true };
}

const rows = [];
let targets = [];
const PLAYWRIGHT_CHROMIUM_DIR = "/ms-playwright/";
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");

  targets = await pickTargets();
  const [first, ...rest] = targets;

  /** Open a session the way a person finds an old one: search its prompt, pick the row. */
  const openSession = async (session) => {
    const word = searchWord(session);
    const field = page.locator(".sidebar-search-input");
    await field.click();
    await field.fill(word);
    await field.press("Enter");
    const result = page.locator("div.min-h-20 button").filter({ hasText: word }).first();
    await result.waitFor({ timeout: 20000 });
    await result.click();
    await page.keyboard.press("Escape");
    await field.fill("");
    await page.waitForTimeout(1600);
  };

  // 1. Cold load of the largest session in the chosen project.
  await page.goto(`${base}/?session=${encodeURIComponent(first.id)}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".chat-scroll-container", { timeout: 60000 });
  await page.waitForTimeout(2500);
  rows.push(await sample(cdp, page, "1 cold load: largest session", { session: first.id.slice(0, 8), messageCount: first.messageCount }));

  // 2. Open the other heavy sessions, one at a time.
  for (let i = 0; i < rest.length; i++) {
    await openSession(rest[i]);
    rows.push(await sample(cdp, page, `2 open session ${i + 2}/${targets.length}`, { session: rest[i].id.slice(0, 8), messageCount: rest[i].messageCount }));
  }

  // 3. Read a long conversation: older pages, so the loaded window grows.
  for (let p = 0; p < olderPages; p++) {
    const sentinel = page.locator(".chat-load-earlier");
    if (await sentinel.count() === 0) break;
    await sentinel.first().click();
    await page.waitForTimeout(1700);
    rows.push(await sample(cdp, page, `3 load earlier page ${p + 1}/${olderPages}`));
  }

  // 4. Switch between the sessions over and over. The step per cycle is the leak test.
  const openOrder = [first, ...rest];
  for (let cycle = 0; cycle < cycles; cycle++) {
    for (const session of openOrder) await openSession(session);
    rows.push(await sample(cdp, page, `4 switch cycle ${cycle + 1}/${cycles} (${openOrder.length} sessions each)`));
  }

  // 5. Idle, then a forced collect: what is reachable, not what is fragmented.
  await page.waitForTimeout(12000);
  rows.push(await sample(cdp, page, "5 idle 12s"));
  await gc(cdp);
  await page.waitForTimeout(500);
  rows.push(await sample(cdp, page, "5b after HeapProfiler.collectGarbage"));

  // 6. Walk a conversation full of artifact previews: every preview that scrolls
  //    into range builds a frame, and the question is what happens to the ones that
  //    scrolled out again. `--preview=<session id prefix>` names one on purpose.
  const previewId = flag("preview", "");
  const { session: previewSession, byUrl } = await previewSessionById(previewId, targets, first);
  if (byUrl) {
    await page.goto(`${base}/?session=${encodeURIComponent(previewSession.id)}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector(".chat-scroll-container", { timeout: 60000 });
    await page.waitForTimeout(2500);
  } else {
    await openSession(previewSession);
  }
  rows.push(await sample(cdp, page, `6a opened the preview session (${previewSession.id.slice(0, 8)})`, { session: previewSession.id.slice(0, 8), messageCount: previewSession.messageCount }));
  for (let stop = 0; stop < scrollStops; stop++) {
    await page.evaluate(() => {
      const scroller = document.querySelector(".chat-scroll-container");
      if (scroller) scroller.scrollTop -= Math.max(600, scroller.clientHeight * 0.9);
    });
    await page.waitForTimeout(900);
    rows.push(await sample(cdp, page, `6 scroll up stop ${stop + 1}/${scrollStops} (preview frames load on demand)`));
  }
  await gc(cdp);
  rows.push(await sample(cdp, page, "6b after scroll pass, collected"));

  // 7. Repeat the whole workflow, to see whether the second pass costs the same.
  for (let cycle = 0; cycle < cycles; cycle++) {
    for (const session of openOrder) await openSession(session);
  }
  await gc(cdp);
  rows.push(await sample(cdp, page, `7 second full pass: ${cycles} more switch cycles, collected`));

  // 8. Leave the session for a blank one: what does the page keep?
  await page.goto(`${base}/`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(3000);
  await gc(cdp);
  rows.push(await sample(cdp, page, "8 blank new session, collected"));

  // 9. A controlled preview-frame experiment: a conversation of exactly N ```html
  //    fences, so a frame count is a fact and not a coincidence of one transcript.
  //    A sandboxed preview frame is an opaque-origin document of its own — for a
  //    React preview a 670 KB inlined runtime — and every one that scrolled into
  //    range stays. The two numbers that matter are the frame count at the far end
  //    of the walk and the frame count after walking back past them.
  const fixtureCount = Number(flag("fixture", "0"));
  if (fixtureCount > 0) {
    const cwd = await fixtureProjectPath();
    // --mermaid=all swaps every fence for a diagram: the same shape of card, the DOM
    // and the render being the cost instead of a frame of its own.
    const mermaidAll = flag("mermaid", "") === "all";
    const fixture = await writePreviewFixture(fixtureCount, cwd, {
      mermaidAt: mermaidAll ? Array.from({ length: fixtureCount }, (_, i) => i + 1) : [],
    });
    try {
      await page.goto(`${base}/?session=${encodeURIComponent(fixture.id)}`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector(".chat-scroll-container", { timeout: 60000 });
      await page.waitForTimeout(3500);
      rows.push(await sample(cdp, page, `9a fixture: ${fixtureCount} preview fences, opened`, { fences: fixtureCount }));
      for (let stop = 0; stop < 8; stop++) {
        await page.evaluate(() => {
          const scroller = document.querySelector(".chat-scroll-container");
          if (scroller) scroller.scrollTop -= Math.max(500, scroller.clientHeight * 0.8);
        });
        await page.waitForTimeout(700);
        rows.push(await sample(cdp, page, `9b scroll to the old previews (stop ${stop + 1}/8)`));
      }
      await page.evaluate(() => {
        const scroller = document.querySelector(".chat-scroll-container");
        if (scroller) scroller.scrollTop = scroller.scrollHeight;
      });
      await page.waitForTimeout(2500);
      await gc(cdp);
      rows.push(await sample(cdp, page, "9c back at the newest previews, collected (the far ones are off-screen)"));
    } finally {
      await removeFixture(fixture.path);
    }
  }

  // 11. Editor stress (Scenario A): open files, edit one, switch tabs, close them.
  //     The claim is the model registry's: a page that opened and closed a stack of files
  //     holds no Monaco model and no parked text, and the words it keeps for the documents
  //     it left are bounded by the byte budget.
  const editorFiles = Number(flag("editor", "12"));
  const openPanel = async () => {
    const toggle = page.locator('button[aria-label="Show workspace"], button[aria-label="Hide workspace"]').first();
    if (await toggle.count().catch(() => 0)) {
      const show = page.locator('button[aria-label="Show workspace"]').first();
      if (await show.count().catch(() => 0)) await show.click().catch(() => {});
      await page.waitForTimeout(900);
    }
    const showList = page.locator('button[aria-label="Show file list"]').first();
    if (await showList.count().catch(() => 0)) await showList.click().catch(() => {});
    await page.waitForTimeout(700);
  };
  const treeRows = (filter) => page.evaluate((test) => {
    const out = [];
    for (const row of document.querySelectorAll(".file-tree-row[title]")) {
      const title = row.getAttribute("title") ?? "";
      // A row whose name carries an extension is a file; the rest of the tree is folders.
      if (test === "file" && /\.[A-Za-z0-9]{1,8}$/.test(title)) out.push(title);
      else if (test === "dir" && title && !/\.[A-Za-z0-9]{1,8}$/.test(title)) out.push(title);
    }
    return out;
  }, filter);
  await openPanel();
  const fileRows = (await treeRows("file").catch(() => [])).slice(0, editorFiles);
  if (fileRows.length >= 3) {
    for (const title of fileRows) {
      const row = page.locator(`.file-tree-row[title="${title}"]`).first();
      if (!(await row.count().catch(() => 0))) continue;
      await row.click().catch(() => {});
      await page.waitForTimeout(420);
    }
    rows.push(await sample(cdp, page, `11a opened ${fileRows.length} files in the editor`));
    // Switch between the tabs, the way a reader checks three files.
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 0; i < Math.min(fileRows.length, 6); i++) {
        const tab = page.locator(".file-tab").nth(i);
        if (await tab.count().catch(() => 0)) await tab.click({ timeout: 2500 }).catch(() => {});
      }
      await page.waitForTimeout(700);
    }
    rows.push(await sample(cdp, page, "11b switched editor tabs twice"));
    // Type in one document: a parked copy of an unsaved buffer is the one the budget must
    // never spend, and the tree's rows are about to be walked over it.
    const editorBox = page.locator(".monaco-editor .view-lines").first();
    if (await editorBox.count().catch(() => 0)) {
      await editorBox.click().catch(() => {});
      await page.keyboard.press("Meta+End").catch(() => {});
      await page.keyboard.type("  // an unsaved line the reader typed and never saved\n").catch(() => {});
      await page.waitForTimeout(900);
    }
    rows.push(await sample(cdp, page, "11c typed an unsaved line in one document"));
    // Close every tab, the way the tab bar answers: the close button of the first row, over
    // and over, until the bar holds no file tabs.
    for (let guard = 0; guard < 40; guard++) {
      const close = page.locator('.file-tab button[aria-label^="Close"]').first();
      if (!(await close.count().catch(() => 0))) break;
      await close.click().catch(() => {});
      await page.waitForTimeout(220);
    }
    await page.waitForTimeout(1200);
    await gc(cdp);
    rows.push(await sample(cdp, page, "11d closed every editor tab, collected"));
  } else {
    rows.push(await sample(cdp, page, "11 editor stress SKIPPED (the tree has no readable files)"));
  }

  // 12. File tree stress (Scenario B): expand a stack of directories, and read the listing
  //     cache's own numbers. Both bounds are the cache's to report, so a row that walks a
  //     few hundred folders is the measurement.
  await openPanel();
  const dirTitles = (await treeRows("dir").catch(() => [])).slice(0, 40);
  for (let i = 0; i < dirTitles.length; i++) {
    const row = page.locator(`.file-tree-row[title="${dirTitles[i]}"]`).first();
    if (!(await row.count().catch(() => 0))) continue;
    await row.click().catch(() => {});
    await page.waitForTimeout(150);
    if (i % 10 === 9) rows.push(await sample(cdp, page, `12a expanded ${i + 1} directories`));
  }
  await gc(cdp);
  rows.push(await sample(cdp, page, `12b walked ${dirTitles.length} directories, collected`));

  // 13. The Git panel, visible and hidden: the view is kept mounted on purpose (its filters,
  //     its selected branch and its scroll are the reader's), so the question is what that
  //     costs. The log's list is virtualized and every read is gated on the panel being the
  //     active view, so the number this step is about is DOM nodes, and they are reported.
  const gitToggle = page.locator(".git-panel-toggle").first();
  if (await gitToggle.count().catch(() => 0)) {
    await gitToggle.click().catch(() => {});
    await page.waitForTimeout(3500);
    rows.push(await sample(cdp, page, "13a git panel opened (the branch tree read)"));
    const logTab = page.locator('#git-panel select, #git-panel .git-tabs button').first();
    if (await logTab.count().catch(() => 0)) await logTab.click({ timeout: 2500 }).catch(() => {});
    await page.waitForTimeout(3500);
    rows.push(await sample(cdp, page, "13b git log read (the list is virtualized)"));
    await gitToggle.click().catch(() => {});
    await page.waitForTimeout(2500);
    await gc(cdp);
    rows.push(await sample(cdp, page, "13c git panel hidden, kept mounted (the number is what that costs)"));
  }

  // 14. The Artifacts page: a list whose rows rasterise content into a cache.
  await page.goto(`${base}/?view=artifacts`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(4000);
  rows.push(await sample(cdp, page, "10a artifacts page opened"));
  for (let stop = 0; stop < 5; stop++) {
    await page.evaluate(() => window.scrollBy(0, window.innerHeight * 0.9));
    await page.waitForTimeout(900);
    rows.push(await sample(cdp, page, `10b artifacts page scroll ${stop + 1}/5`));
  }
  await gc(cdp);
  rows.push(await sample(cdp, page, "10c artifacts page, collected"));
  await page.goto(`${base}/`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(2000);
  await gc(cdp);
  rows.push(await sample(cdp, page, "10d left the artifacts page, collected"));
} finally {
  await browser.close();
}

const pad = (value, width) => String(value).padEnd(width);
/** A row's cache counters, printed for the steps that are about them. */
const cacheLine = (row) =>
  `models=${row.monacoModels} parked=${row.parkedModels}/${(row.parkedBytes / 1024).toFixed(0)}KB`
  + ` protected=${(Math.max(0, row.parkedProtectedBytes) / 1024).toFixed(0)}KB`
  + ` tree=${row.cacheEntries}/${(Math.max(0, row.cacheBytes) / 1024).toFixed(0)}KB oversized=${row.cacheOversized}`
  + ` content=${(Math.max(0, row.contentBytes) / 1024).toFixed(0)}KB`;
console.log(`\nfrontend memory probe — ${label} — ${base}`);
console.log(`sessions: ${targets.map((s) => `${s.id.slice(0, 8)}(${s.messageCount})`).join(" ")}`);
console.log(`search:   ${targets.map((s) => searchWord(s)).join(", ")}\n`);
console.log(pad("step", 50) + pad("heap", 8) + pad("nodes", 8) + pad("listen", 7) + pad("rows", 6) + pad("iframe", 7) + pad("dom", 8) + pad("procs", 6) + pad("treeMB", 9) + "styleMs");
for (const row of rows) {
  console.log(
    pad(row.step, 50)
      + pad(row.heapMb, 8) + pad(row.nodes, 8) + pad(row.listeners, 7) + pad(row.messageRows, 6)
      + pad(row.iframes, 7) + pad(row.domNodes, 8) + pad(row.procs, 6) + pad(row.treeMb, 9) + row.recalcStyleMs,
  );
}
const last = rows[rows.length - 1];
const cycles1 = rows.filter((r) => r.step.startsWith("4 switch cycle"));
if (cycles1.length > 1) {
  const n = cycles1.length - 1;
  const delta = (key) => +((cycles1[n][key] - cycles1[0][key]) / n).toFixed(2);
  console.log(`\nper repeated switch cycle: heap ${delta("heapMb")} MB · nodes ${delta("nodes")} · listeners ${delta("listeners")} · rows ${delta("messageRows")} · iframes ${delta("iframes")} · tree ${delta("treeMb")} MB`);
}
console.log(`heap start ${rows[0].heapMb} MB → end ${last.heapMb} MB; browser tree ${rows[0].treeMb} MB → ${last.treeMb} MB (${last.procs} processes)`);
const editorSteps = rows.filter((r) => r.step.startsWith("11") || r.step.startsWith("12") || r.step.startsWith("13"));
if (editorSteps.length) {
  console.log("\ncache counters (the bounds the fixes are stated in):");
  for (const row of editorSteps) console.log(`  ${pad(row.step, 50)}${cacheLine(row)}`);
}
await mkdir(outPath.split("/").slice(0, -1).join("/") || ".", { recursive: true });
await writeFile(outPath, JSON.stringify({ label, base, targets, rows }, null, 2));
console.log(`wrote ${outPath}`);
