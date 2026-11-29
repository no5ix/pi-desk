import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";

/**
 * The anchored menus' layer, measured in a browser.
 *
 * `AppPopoverMenu` is portalled to `document.body`, which makes it a sibling of
 * the panel columns and puts it in the page's stacking order. The tab bar's `+`
 * and the file list's `Open Project/Folder` wore the Git context menus'
 * `z-index: 70` — a number that only means something *inside* a panel's own
 * stacking context, where those two menus are drawn. Out on `document.body` the
 * right panel is `z-index: 100` from 960px up and the sidebar is 200, so both
 * menus painted **under** the panel that opened them: on screen, and unreachable.
 * Playwright's own hit-test is the judge, because it is what a user's finger is.
 *
 * The last pass serves the sheet with the menus pushed back to 70 and expects the
 * panel to win the point, so the check is known to measure the layer it guards.
 */
const out = "test-results/popover-menu-layer";
await mkdir(out, { recursive: true });
await build({
  entryPoints: ["e2e/popover-menu-layer.fixture.jsx"],
  bundle: true,
  platform: "browser",
  outfile: `${out}/fixture.js`,
  jsx: "automatic",
  alias: { "@": process.cwd() },
  define: { "process.env.NODE_ENV": '"production"' },
  logLevel: "warning",
});
const js = await readFile(`${out}/fixture.js`);
const baseCss = (await Promise.all(["app/globals.css", "app/settings.css", "app/native-theme.css"]
  .map((path) => readFile(path, "utf8"))))
  .map((text) => text.replace(/^@import[^;]*;/gm, ""))
  .join("\n");

function serve(demote) {
  const server = createServer((req, res) => {
    if (req.url === "/fixture.js") {
      res.setHeader("Content-Type", "text/javascript");
      res.end(js);
      return;
    }
    if (req.url === "/styles.css") {
      res.setHeader("Content-Type", "text/css");
      res.end(demote ? `${baseCss}\n.app-popover-menu { z-index: 70; }\n` : baseCss);
      return;
    }
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/styles.css"></head>
<body style="margin:0;background:var(--bg)"><div id="root"></div><script src="/fixture.js"></script></body></html>`);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

/** Open one of the two menus. */
function openMenu(which) {
  const selector = which === "panel"
    ? ".right-panel-container button[aria-haspopup='menu']"
    : ".file-tab-add";
  document.querySelector(selector)?.click();
}

/** The open menu, the panel it was opened in, and who answers at a row's centre. */
function measure(which) {
  const menu = document.querySelector(".app-popover-menu");
  if (!menu) return { missing: true, reason: "no menu opened" };
  const item = menu.querySelector(".app-popover-menu-item");
  if (!item) return { missing: true, reason: "the menu has no rows" };
  const box = item.getBoundingClientRect();
  const centre = { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  const hit = document.elementFromPoint(centre.x, centre.y);
  const panel = document.querySelector(".right-panel-container");
  const panelBox = panel?.getBoundingClientRect();
  const main = document.querySelector(".app-main-column");
  const menuBox = menu.getBoundingClientRect();
  const style = getComputedStyle(menu);
  return {
    which,
    portalledToBody: menu.parentElement === document.body,
    classes: menu.className,
    zIndex: style.zIndex,
    panelZIndex: panel ? getComputedStyle(panel).zIndex : null,
    animationName: style.animationName,
    menuWidth: menuBox.width,
    menuLeft: menuBox.left,
    menuRight: menuBox.right,
    menuBottom: menuBox.bottom,
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    mainColumnRight: main ? main.getBoundingClientRect().right : null,
    panelRight: panelBox ? panelBox.right : null,
    panelLeft: panelBox ? panelBox.left : null,
    rowCentre: centre,
    rowLabel: (item.querySelector(".app-popover-menu-label")?.textContent ?? item.textContent ?? "").trim(),
    // Who owns the pixel at the row's centre — the answer a click gets.
    hitIsInMenu: Boolean(hit && hit.closest(".app-popover-menu") === menu),
    hitClass: hit ? `${hit.tagName.toLowerCase()}.${(hit.className ?? "").toString().split(" ")[0]}` : "nothing",
    hitIsInPanel: Boolean(hit && hit.closest(".right-panel-container")),
    hitIsPanelBody: Boolean(hit && hit.closest(".context-panel-files-body")),
  };
}

/** The exit animation: the node stays, wearing `is-closing`. */
function measureClosing() {
  const menu = document.querySelector(".app-popover-menu");
  if (!menu) return { mounted: false };
  return { mounted: true, closing: menu.classList.contains("is-closing"), animationName: getComputedStyle(menu).animationName };
}

const cases = [
  { label: "the file panel's Open Project/Folder", which: "panel" },
  { label: "the tab bar's +", which: "plus" },
];
const viewport = { width: 1280, height: 800 };
const failures = [];
let demotedSeen = false;

const server = await serve(false);
const port = server.address().port;
const browser = await chromium.launch();

for (const spec of cases) {
  const page = await browser.newPage({ viewport });
  const notes = [];
  page.on("pageerror", (e) => notes.push(`[pageerror] ${e.message}`));
  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(spec.which === "panel" ? ".right-panel-container button" : ".file-tab-add", { timeout: 15000 });
  await page.evaluate(openMenu, spec.which);
  await page.waitForSelector(".app-popover-menu", { timeout: 3000 }).catch(() => {});
  // The pop is a transform: measure the settled box, not the scaled first frame.
  await page.waitForTimeout(340);
  const m = await page.evaluate(measure, spec.which);
  if (m.missing) {
    failures.push(`${spec.label}: ${m.reason}`);
    await page.close();
    continue;
  }
  if (notes.length) failures.push(`${spec.label}: ${notes.join("; ")}`);

  if (!m.portalledToBody) {
    failures.push(`${spec.label}: the menu is not a child of document.body — a clipping column owns its box (${m.classes})`);
  }
  if (!(Number.parseInt(m.zIndex, 10) > 100)) {
    failures.push(`${spec.label}: the menu is at z-index ${m.zIndex}, not above the right panel's ${m.panelZIndex} — it paints under the panel that opened it`);
  }
  if (!m.hitIsInMenu) {
    failures.push(`${spec.label}: a click at the “${m.rowLabel}” row's centre (${m.rowCentre.x.toFixed(0)}, ${m.rowCentre.y.toFixed(0)}) is answered by ${m.hitClass}, not by the menu row`);
  }
  if (m.animationName === "none" || !m.classes.includes("app-menu") || !m.classes.includes("native-popover")) {
    failures.push(`${spec.label}: the menu is not on the app's animated surface (classes “${m.classes}”, animation ${m.animationName})`);
  }
  // The width is the one the placement was computed with: a menu placed for 292px
  // and painted at the CSS floor leaves its hints floating.
  if (m.menuWidth < 240) {
    failures.push(`${spec.label}: the menu is ${m.menuWidth.toFixed(0)}px wide — it collapsed to its anchor instead of taking its measured width`);
  }
  if (m.menuRight > m.innerWidth - 4 || m.menuLeft < 4 || m.menuBottom > m.innerHeight - 4) {
    failures.push(`${spec.label}: the menu leaves the window (left ${m.menuLeft.toFixed(0)}, right ${m.menuRight.toFixed(0)}, bottom ${m.menuBottom.toFixed(0)}, window ${m.innerWidth}x${m.innerHeight})`);
  }
  // The `+` menu is opened from the column that clips: portalled, it is not cut
  // by it, so it may sit past the column's right edge and still be whole.
  if (spec.which === "plus" && m.mainColumnRight !== null && m.menuRight > m.mainColumnRight && m.hitIsInMenu === false) {
    failures.push(`${spec.label}: the menu hangs past the clipping column (${m.menuRight.toFixed(0)} > ${m.mainColumnRight.toFixed(0)}) and its rows are not reachable`);
  }

  // The exit: the node is held, wearing the closing state, so the pop-out plays.
  await page.keyboard.press("Escape");
  await page.waitForTimeout(40);
  const closing = await page.evaluate(measureClosing);
  if (closing.mounted && !closing.closing) {
    failures.push(`${spec.label}: the closing menu does not wear is-closing, so the shared exit animation never plays`);
  }
  await page.waitForTimeout(400);
  const gone = await page.evaluate(() => !document.querySelector(".app-popover-menu"));
  if (!gone) failures.push(`${spec.label}: the closed menu is still in the tree after the exit`);
  await page.close();
}

// The probe must be able to see the bug. The same page with the sheet demoted to
// 70: the panel owns the pixel the row is sitting on.
const demoted = await serve(true);
const demotedPort = demoted.address().port;
{
  const page = await browser.newPage({ viewport });
  const notes = [];
  page.on("pageerror", (e) => notes.push(`[pageerror] ${e.message}`));
  await page.goto(`http://127.0.0.1:${demotedPort}/`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".right-panel-container button", { timeout: 30000 }).catch(() => {});
  if (notes.length) failures.push(`the demoted pass: ${notes.join("; ")}`);
  await page.evaluate(openMenu, "panel");
  await page.waitForSelector(".app-popover-menu", { timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(340);
  const m = await page.evaluate(measure, "panel");
  await page.close();
  if (m.missing) {
    failures.push("the demoted pass opened no menu: the probe cannot see the layer bug it is for");
  } else if (m.hitIsInMenu) {
    failures.push(`the demoted pass (z-index 70) still puts the row at the front (z-index ${m.zIndex}): the probe does not measure the stacking order`);
  } else {
    demotedSeen = true;
  }
}

await browser.close();
server.close();
demoted.close();

if (failures.length) {
  console.error("FAILURES:\n  " + failures.join("\n  "));
  process.exit(1);
}
if (!demotedSeen) {
  console.error("the demoted pass never reproduced the panel painting over the menu");
  process.exit(1);
}
console.log("e2e/popover-menu-layer.mjs: both anchored menus are portalled, wear the app's animated surface at a layer above the panel columns, take their measured width inside the window, answer a click at the row's centre, and play the shared exit; the demoted pass reproduces the panel winning the pixel");
