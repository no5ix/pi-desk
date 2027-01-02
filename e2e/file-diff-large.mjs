import { build } from "esbuild";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";

/**
 * The file panel's Diff tab, on the biggest text file in the repository.
 *
 * The report this pins: a modified `app/native-theme.css` (795 KB, 24,050 lines)
 * opened in the Diff tab "is very laggy, and it didn't use Monaco's diff editor".
 * Two ways the tab failed, and neither shows up in a small fixture:
 *
 *  - The server answers a file past the patch's size cap with the two sides and
 *    **no patch**. The viewer accepted an answer only when it carried a patch, so
 *    it threw that answer away, and the tab fell through to the old read-only renderer's
 *    DOM — 24,000 rows of the technology the Diff tab was replaced to escape.
 *    That column is the lag, and the reason Monaco never appeared.
 *  - The diff's worker. Monaco computes the text diff in `editorWorkerService`,
 *    and on a page with no `MonacoEnvironment` it runs that service on the main
 *    thread — in this harness, where the fallback cannot load, the computation
 *    answers **never**: the widget paints lines and no change, forever. The app
 *    rule under test is that the loader which mounts the diff installs the worker.
 *
 * The fixture mounts the real `FileViewer` over the app's own stylesheet with one
 * line changed, and `/api/git/diff` answers the sides-only shape. Measured: the
 * first line at ~170ms, the change's marks at ~210ms, 14 painted rows for a
 * 24,050-line file, no legacy read-only renderer, no refusal.
 */

const out = "test-results/e2e-file-diff-large";
const LARGE_FILE = "app/native-theme.css";

await build({
  bundle: true,
  platform: "browser",
  format: "esm",
  jsx: "automatic",
  alias: { "@": process.cwd() },
  define: { "process.env.NODE_ENV": '"production"' },
  loader: { ".ttf": "base64", ".woff2": "base64", ".woff": "base64", ".svg": "dataurl" },
  logLevel: "warning",
  entryPoints: ["e2e/file-diff-large.fixture.jsx"],
  outdir: out,
  entryNames: "fixture",
  chunkNames: "chunks/[name]-[hash]",
  assetNames: "assets/[name]-[hash]",
});

// The app asks for its worker with `new URL("./editor-worker.js", import.meta.url)`,
// and webpack/Turbopack emit that as a *bundled* worker. esbuild copies the named
// file verbatim, and its bare `monaco-editor/esm/...` import resolves in nobody's
// browser — so the harness bundles the same entry and answers the app's own
// request with it. This replaces the bundler's job, not the app's: the fixture
// never defines Monaco's worker environment itself.
await build({
  bundle: true,
  platform: "browser",
  format: "esm",
  define: { "process.env.NODE_ENV": '"production"' },
  logLevel: "warning",
  entryPoints: ["components/editor-worker.js"],
  outfile: `${out}/editor-worker-bundle.js`,
});

const css = (await Promise.all(
  ["app/globals.css", "app/settings.css", "app/native-theme.css"].map((path) => readFile(path, "utf8")),
)).map((text) => text.replace(/^@import[^;]*;/gm, "")).join("\n");
const large = await readFile(LARGE_FILE, "utf8");
const workerBundle = await readFile(`${out}/editor-worker-bundle.js`, "utf8");

const MIME = { ".js": "text/javascript", ".css": "text/css", ".ttf": "font/ttf", ".woff2": "font/woff2", ".svg": "image/svg+xml" };
const server = createServer(async (req, res) => {
  const wanted = req.url?.split("?")[0] ?? "";
  if (wanted === "/editor-worker.js" || /^\/assets\/editor-worker-/.test(wanted)) {
    res.setHeader("Content-Type", "text/javascript");
    res.end(workerBundle);
    return;
  }
  if (wanted.startsWith("/styles.css")) {
    res.setHeader("Content-Type", "text/css");
    res.end(css);
    return;
  }
  if (wanted.startsWith("/large.css")) {
    res.setHeader("Content-Type", "text/css; charset=utf-8");
    res.end(large);
    return;
  }
  if (wanted.startsWith("/") && !wanted.includes("..")) {
    try {
      const file = await readFile(`${out}${wanted}`);
      res.setHeader("Content-Type", MIME[wanted.slice(wanted.lastIndexOf("."))] ?? "text/javascript");
      res.end(file);
      return;
    } catch {
      // fall through to the page
    }
  }
  res.setHeader("Content-Type", "text/html");
  res.end(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/fixture.css"><link rel="stylesheet" href="/styles.css"></head>
<body style="margin:0;background:var(--bg)"><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>`);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}/`;

// The tab's budget. Measured on this file: the first line at ~170ms and the
// change's marks at ~210ms. The budget is generous to a real computation and
// tight to a stall — the symptom was a tab that never finishes, and a tab that
// needs seconds is the same report.
const DIFF_BUDGET_MS = 5000;
// Virtualization's proof: a viewport's worth of rows, not the file's 24,050.
const MAX_PAINTED_LINES = 400;

const browser = await chromium.launch();
const VIEWPORT = Number(process.env.E2E_VIEWPORT ?? 1400);
const PANEL = Number(process.env.E2E_PANEL ?? 0);
const page = await browser.newPage({ viewport: { width: VIEWPORT, height: 900 } });
const failures = [];
const pageErrors = [];
page.on("console", (msg) => {
  if (msg.type() === "error" || msg.type() === "warning") console.log("PAGE-", msg.type(), msg.text().slice(0, 300));
});
page.on("pageerror", (error) => {
  const text = String(error?.stack ?? error?.message ?? error ?? "");
  // The harness strips `@import` lines out of the stylesheets (the icon font they
  // point at is not served here), so a bare failed-resource "Event" is expected.
  if (text && text !== "Event") pageErrors.push(text);
});

await page.goto(PANEL > 0 ? `${base}?panel=${PANEL}` : base, { waitUntil: "domcontentloaded" });
const painted = await page
  .waitForFunction(() => window.__painted?.linesAt !== null, { timeout: DIFF_BUDGET_MS })
  .then(() => true)
  .catch(() => false);
// The diff's own marks arrive a moment after the first lines, computed in the
// worker: a widget that paints lines and no change is a diff that never answered.
await page
  .waitForFunction(() => window.__painted?.signsAt !== null, { timeout: DIFF_BUDGET_MS })
  .then(() => true)
  .catch(() => false);
// --- the layout rule, measured on the panel's box ---
// The reader's second report: the tab's setting says Split and the tab renders one
// merged column. Both halves are pinned here on boxes the file panel reaches, by
// resizing the box the diff lives in (not the window).
const LAYOUT_CASES = [
  { panel: 900, split: true },
  { panel: 620, split: true },
  { panel: 480, split: true },
  { panel: 280, split: false },
];
await page.setViewportSize({ width: 1400, height: 900 });
for (const c of LAYOUT_CASES) {
  await page.evaluate((width) => {
    const host = document.getElementById("file-panel");
    if (host) host.style.cssText = `flex:0 0 ${width}px;width:${width}px;min-height:0;display:block`;
  }, c.panel);
  await page.waitForTimeout(450);
  const state = await page.evaluate(() => ({
    sideBySide: Boolean(document.querySelector(".monaco-diff-editor.side-by-side")),
    widths: Array.from(document.querySelectorAll(".monaco-diff-editor .editor"))
      .map((el) => Math.round(el.getBoundingClientRect().width)),
    widgetWidth: Math.round(document.querySelector(".monaco-diff-editor")?.getBoundingClientRect().width ?? 0),
  }));
  check(
    `a ${c.panel}px panel renders ${c.split ? "side by side" : "one column"}`,
    c.split ? state.sideBySide : !state.sideBySide,
    `widget ${state.widgetWidth}px editors ${JSON.stringify(state.widths)}`,
  );
}

// Back to the box the harness opened with, so the checks above the sweep read the
// panel they describe, not the last case the sweep left behind.
await page.evaluate(() => {
  const host = document.getElementById("file-panel");
  if (host) host.style.cssText = "flex:1;min-height:0;display:block";
});
await page.waitForTimeout(450);

const report = await page.evaluate(() => window.__report?.() ?? null);

function check(name, ok, detail) {
  if (!ok) failures.push(`${name}${detail ? `: ${detail}` : ""}`);
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

check("the fixture mounted the file viewer over the app's own stylesheet", Boolean(report?.mounted), `${report?.bytes} bytes`);
check("the Diff tab is Monaco's diff editor", Boolean(report?.monaco), "no `.monaco-diff-editor` on screen");
check(
  "it paints lines inside the budget — the symptom was a tab that never finishes",
  typeof report?.linesAt === "number" && report.linesAt < DIFF_BUDGET_MS,
  painted ? `first line at ${report.linesAt}ms` : `no line painted within ${DIFF_BUDGET_MS}ms`,
);
check(
  "the change is computed and painted inside the budget",
  typeof report?.signsAt === "number" && report.signsAt < DIFF_BUDGET_MS,
  `first change mark at ${report?.signsAt}ms`,
);
check(
  "both changes are marked, in both panes of the pair",
  (report?.inserts ?? 0) >= 2 && (report?.deletes ?? 0) >= 2,
  `${report?.inserts} inserted / ${report?.deletes} deleted rows — a whitespace-only change is invisible when Monaco ignores trailing whitespace`,
);
check(
  "the removed read-only renderer is not mounted in the Diff tab",
  report?.legacyRendererNodes === 0,
  `${report?.legacyRendererNodes} legacy read-only renderer nodes on screen — the Diff tab mounted an obsolete renderer`,
);
check(
  "no refusal and no empty state on a file the repository says is modified",
  report?.diffDenied === 0,
  `${report?.diffDenied} refusal/empty panes`,
);
check(
  "the widget virtualizes: a viewport's rows, not the file's 24,050",
  (report?.lines ?? 0) > 0 && (report?.lines ?? 0) <= MAX_PAINTED_LINES,
  `${report?.lines} painted rows`,
);
// The layout rule, stated in the harness so a change to it is a change here too:
// the reader's Split setting, and two columns are painted whenever the box the
// diff lives in can hold them. The box is the **panel**, measured — not the window
// (a 1500px window with the panel open leaves a ~600px diff), and a phone's
// viewport keeps the app's own clamp.
const BOX = PANEL > 0 ? PANEL : VIEWPORT;
const IS_PHONE = VIEWPORT <= 640;
const EXPECT_SPLIT = !IS_PHONE && BOX >= 300;
check(
  EXPECT_SPLIT
    ? "the layout is split, measured on the panel's box (not the window)"
    : "the layout folds to one column, because the box cannot hold two readable columns",
  EXPECT_SPLIT ? Boolean(report?.sideBySide) : !report?.sideBySide,
  `window ${VIEWPORT}px panel ${report?.panelWidth}px widget ${report?.widgetWidth}px editors ${JSON.stringify(report?.editorWidths)} class "${report?.widgetClass}"`,
);
check("the page reported no script errors", pageErrors.length === 0, pageErrors.slice(0, 2).join(" | "));

// 5. The model addresses, on the same widget with small files. A Diff view's two
//    documents live in Monaco's page-global registry, keyed by URI, and the shape
//    this measures named a model by the file's last segment: `src/index.ts` beside
//    `tests/index.ts` asked for one URI, `createModel` threw, and the pane fell to
//    its "no diff" state.
//
//    What is NOT measured here: disposal. esbuild's bundle of a partial Monaco puts
//    this harness's widget in the graph the app's own `lib/editor/start-failure.ts`
//    names (`[createInstance] … depends on UNKNOWN service IOutlineModelService`),
//    and a widget built on that graph throws `InstantiationService has been
//    disposed` out of its cleanup — so the registry count here measures the
//    harness, not the app. The release rule is pinned where it can be measured:
//    `components/monaco-diff-models.test.mjs` (the address rule and the release
//    walk) and `components/MonacoDiffView.layout.test.mjs` (the pair is created,
//    swapped and released by the view that owns it).
{
  await page.goto(`${base}?lab=1`, { waitUntil: "domcontentloaded" });
  // React's root renders asynchronously, so the lab's controls exist a moment after
  // the document does. Asking before they are there is the harness's race, not the app's.
  await page.waitForFunction(() => typeof window.__setPaths === "function" && typeof window.__diffModels === "function", null, { timeout: 20000 });
  await page.evaluate(() => window.__setPaths(["/repo/src/index.ts", "/repo/tests/index.ts"]));
  await page.waitForFunction(() => document.querySelectorAll(".monaco-diff-editor").length >= 2, null, { timeout: 20000 });
  await page.evaluate(() => window.__monacoReady);
  const twins = await page.evaluate(() => window.__diffModels());
  check("two files with the same name live in the panel at once", twins.length >= 4 && new Set(twins).size === twins.length,
    `${twins.length} documents, ${new Set(twins).size} addresses: ${twins.join(", ")}`);
  check("a model's address carries the path, so a basename cannot collide",
    twins.filter((uri) => uri.includes("/src/")).length >= 2 && twins.filter((uri) => uri.includes("/tests/")).length >= 2,
    twins.join(", "));
  check("a pair's two sides and a second view never share an address",
    twins.filter((uri) => uri.startsWith("diff-original://")).length >= 2
      && twins.filter((uri) => uri.startsWith("diff-modified://")).length >= 2
      && new Set(twins.map((uri) => uri.split("/").slice(0, 3).join("/"))).size >= 2,
    twins.join(", "));
  await page.screenshot({ path: `${out}/lab-same-basename.png` }).catch(() => {});

  // 6. The commit tab, on a page of its own (no unmount involved): the pane's own
  //    request must name the commit the tab was opened from. The audit's repro was
  //    a tab that asked for the commit it first opened with, forever, and painted
  //    commit A's diff under commit B.
  await page.goto(`${base}?commit=abc1234`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.__diffRequests().length > 0, null, { timeout: 20000 });
  const asked = await page.evaluate(() => window.__diffRequests());
  check("a Diff tab opened from a commit asks for that commit", asked.some((request) => request.includes("ref=abc1234")),
    asked.slice(-2).join(" | "));

  await page.goto(base, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.__diffRequests().length > 0, null, { timeout: 20000 });
  const working = await page.evaluate(() => window.__diffRequests());
  check("the working tree's Diff tab asks with no ref", working.every((request) => !request.includes("ref=")),
    working.slice(-2).join(" | "));
}

await page.screenshot({ path: `${out}/diff-large-dark.png` }).catch(() => {});
await browser.close();
server.close();

if (failures.length) {
  console.log(`\nFAILURES:\n - ${failures.join("\n - ")}`);
  process.exit(1);
}
console.log(`\nthe Diff tab of a ${Math.round((report?.bytes ?? 0) / 1024)} KB file is a Monaco diff editor: first line at ${report?.linesAt}ms, the change at ${report?.signsAt}ms, ${report?.lines} painted rows`);
