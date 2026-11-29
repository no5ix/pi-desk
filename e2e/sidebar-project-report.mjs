import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";

/**
 * The sidebar's project-root report to the shell, measured in a browser.
 *
 * The shell keeps the sidebar's project roots for its own pickers. The report is a
 * `setState` in the shell; the shell's render re-renders the sidebar; the report
 * effect re-arms. Keyed on the project list the sidebar's render body rebuilds
 * (grouping, archiving and pinning are plain derivations), the report therefore
 * fires after every render of the shell — in the running app that measured 22
 * reports in a 15-second window, one per shell render, each one a state update
 * queued from a passive effect. Enough of those in one flush is React's
 * "Maximum update depth exceeded".
 *
 * The fixture runs both shapes against the same shell churn (a 16ms tick) and the
 * same shell handler (AppShell's content compare):
 *
 *   · `?mode=fixed` — the shipped shape, keyed on `useStableList(...)`, one array
 *     while the content is unchanged: the projects are reported once, and the
 *     shell's renders never re-arm the report.
 *   · `?mode=unfixed` — the shape that looped, keyed on the rebuilt list: one
 *     report per sidebar render, i.e. one per shell render.
 */
const out = "test-results/sidebar-project-report";
await mkdir(out, { recursive: true });
await build({
  entryPoints: ["e2e/sidebar-project-report.fixture.jsx"],
  bundle: true,
  platform: "browser",
  outfile: `${out}/fixture.js`,
  jsx: "automatic",
  // React's nested-update check (the warning this measures) only exists in a dev build.
  define: { "process.env.NODE_ENV": '"development"' },
  alias: { "@": process.cwd() },
  logLevel: "warning",
});
const js = await readFile(`${out}/fixture.js`);
const server = createServer((req, res) => {
  if (req.url?.startsWith("/fixture.js")) {
    res.setHeader("Content-Type", "text/javascript");
    res.end(js);
    return;
  }
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.end(`<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div>
    <script src="/fixture.js"></script></body></html>`);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch();
/** @param {"fixed"|"unfixed"} mode */
async function measure(mode) {
  const page = await browser.newPage();
  /** @type {string[]} */
  const depthWarnings = [];
  page.on("console", (message) => {
    if (message.text().includes("Maximum update depth")) depthWarnings.push(message.text());
  });
  page.on("pageerror", (error) => { throw error; });
  await page.goto(`${base}/?mode=${mode}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".shell");
  // Let the shell churn: ~70 renders.
  await page.waitForTimeout(1200);
  const stat = await page.evaluate(() => ({ ...window.__stat, roots: Number(document.querySelector(".report-roots")?.textContent || 0) }));
  const shellRoots = await page.getAttribute(".shell", "data-roots");
  await page.close();
  return { ...stat, shellRoots, depthWarnings: depthWarnings.length };
}

const fixed = await measure("fixed");
const unfixed = await measure("unfixed");
console.log(`fixed   : shell renders ${fixed.shellRenders}, sidebar renders ${fixed.sidebarRenders}, reports ${fixed.reports}, roots on the shell ${fixed.shellRoots}, depth warnings ${fixed.depthWarnings}`);
console.log(`unfixed : shell renders ${unfixed.shellRenders}, sidebar renders ${unfixed.sidebarRenders}, reports ${unfixed.reports}, roots on the shell ${unfixed.shellRoots}, depth warnings ${unfixed.depthWarnings}`);

assert.ok(fixed.shellRenders >= 15, `the shell must churn (got ${fixed.shellRenders} renders)`);
assert.equal(fixed.reports, 1, "the projects are reported once: a shell render never re-arms the report");
assert.equal(fixed.shellRoots, "3", "the shell keeps the three project roots");

assert.ok(
  unfixed.reports >= unfixed.sidebarRenders - 1,
  `the pre-fix shape reports on every sidebar render (renders ${unfixed.sidebarRenders}, reports ${unfixed.reports})`,
);
assert.ok(
  unfixed.reports > fixed.reports * 5,
  `the shipped shape reports ${fixed.reports} times where the old one reported ${unfixed.reports}: the report no longer follows the shell's renders`,
);

await browser.close();
server.close();
console.log("ok - the sidebar's project report is keyed on content, not on a list rebuilt every render");
