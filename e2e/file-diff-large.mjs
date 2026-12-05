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
 *    it threw that answer away, and the tab fell through to the Source view's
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
 * 24,050-line file, no Source column, no refusal.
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
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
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

await page.goto(base, { waitUntil: "domcontentloaded" });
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
  "the change is marked, in both panes of the pair",
  (report?.inserts ?? 0) > 0 && (report?.deletes ?? 0) > 0,
  `${report?.inserts} inserted / ${report?.deletes} deleted rows`,
);
check(
  "the Source tab's column of rows is not painted in the Diff tab",
  report?.sourceRows === 0,
  `${report?.sourceRows} source rows on screen — the Diff tab fell through to the Source view`,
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
check("the page reported no script errors", pageErrors.length === 0, pageErrors.slice(0, 2).join(" | "));

await page.screenshot({ path: `${out}/diff-large-dark.png` }).catch(() => {});
await browser.close();
server.close();

if (failures.length) {
  console.log(`\nFAILURES:\n - ${failures.join("\n - ")}`);
  process.exit(1);
}
console.log(`\nthe Diff tab of a ${Math.round((report?.bytes ?? 0) / 1024)} KB file is a Monaco diff editor: first line at ${report?.linesAt}ms, the change at ${report?.signsAt}ms, ${report?.lines} painted rows`);
