import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";

/**
 * The phone's panel box, measured at a phone width.
 *
 * Opened on a phone, the right panel is the whole viewport: it starts at the top
 * edge, so the conversation's header — the session title, the project chip, the
 * bar's actions — disappears behind it, the same way it does behind the left
 * drawer. It used to sit `top: 52px` down with the header painted above a panel
 * the reader had just opened, and the strip's expand button switched between those
 * two boxes. With the header gone there is no card/screen pair left to switch, so
 * the button is hidden at phone width (upstream's rule, for the same reason) and
 * the card's own `×` in the strip's right end is the way out —
 * `e2e/panel-collapse.mjs` measures that hit test.
 *
 * The last pass pushes the card back down 52px with an extra stylesheet: the
 * header has to come back on top there. Without that pass the check would pass on
 * a page where nothing about the layering is measured at all.
 */
const out = "test-results/mobile-panel-expand";
await mkdir(out, { recursive: true });
await build({
  entryPoints: ["e2e/mobile-panel-expand.fixture.jsx"],
  bundle: true,
  platform: "browser",
  outfile: `${out}/fixture.js`,
  jsx: "automatic",
  alias: { "@": process.cwd() },
  define: { "process.env.NODE_ENV": '"production"' },
  logLevel: "warning",
});
const js = await readFile(`${out}/fixture.js`);
const sheets = ["app/globals.css", "app/settings.css", "app/native-theme.css"];

function serve() {
  const server = createServer((req, res) => {
    if (req.url === "/fixture.js") {
      res.setHeader("Content-Type", "text/javascript");
      res.end(js);
      return;
    }
    // The app's sheets, served as the app serves them: one <link> each, in the
    // app's order. Concatenated into one sheet, a parse error in one file takes
    // the others with it, and a phone media query silently stops applying.
    const index = sheets.findIndex((path) => `/${path}` === req.url);
    if (index >= 0) {
      readFile(sheets[index], "utf8").then((text) => {
        res.setHeader("Content-Type", "text/css");
        res.end(text);
      });
      return;
    }
    res.setHeader("Content-Type", "text/html");
    // A phone viewport needs the meta tag: without it the emulated browser lays
    // the page out at 980px, and every phone media query misses.
    res.end(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${sheets.map((path) => `<link rel="stylesheet" href="/${path}">`).join("")}</head>
<body style="margin:0;background:var(--bg)"><div id="root"></div><script src="/fixture.js"></script></body></html>`);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

function measure() {
  const box = (sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom, display: s.display, visibility: s.visibility };
  };
  const topbar = document.querySelector('[data-role="chat-topbar"]');
  const r = topbar?.getBoundingClientRect();
  const top = r ? document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) : null;
  const layer = (el) => {
    if (!el) return "<nothing>";
    if (el.closest("#file-panel")) return "panel";
    if (el.closest(".app-topbar")) return "topbar";
    return el.className || el.tagName.toLowerCase();
  };
  const expand = document.querySelector(".file-panel-expand-button");
  return {
    panel: box("#file-panel"),
    strip: box(".right-panel-tab-strip"),
    topbar: box('[data-role="chat-topbar"]'),
    expandDisplay: expand ? getComputedStyle(expand).display : "absent",
    headerLayer: layer(top),
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
  };
}

const server = await serve();
const port = server.address().port;
const browser = await chromium.launch();
const failures = [];

async function openPage() {
  const page = await browser.newPage({ viewport: { width: 390, height: 780 }, isMobile: true, hasTouch: true });
  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#file-panel .right-panel-tab-strip", { timeout: 15000 });
  await page.waitForTimeout(400);
  return page;
}

const page = await openPage();
const opened = await page.evaluate(measure);
const isViewport = (box, innerHeight) => box && box.y <= 1 && box.bottom >= innerHeight - 1;

if (!opened.panel) failures.push("the phone's panel is not mounted");
if (opened.panel && Math.abs(opened.panel.w - opened.innerWidth) > 1) {
  failures.push(`the phone's card does not span the width (width ${opened.panel.w.toFixed(1)}, window ${opened.innerWidth})`);
}
if (opened.panel && !isViewport(opened.panel, opened.innerHeight)) {
  failures.push(`opened, the card is not the viewport (top ${opened.panel.y.toFixed(1)}, bottom ${opened.panel.bottom.toFixed(1)}, viewport ${opened.innerHeight})`);
}
if (opened.headerLayer !== "panel") {
  failures.push(`the conversation's header is not behind the open panel (the point at its centre answers "${opened.headerLayer}")`);
}
if (opened.expandDisplay !== "none") {
  failures.push(`the strip's expand control is shown on a phone (display: ${opened.expandDisplay}) — the card is already the screen`);
}
if (opened.strip && !(opened.strip.y <= opened.panel.y + 1)) {
  failures.push(`the panel's header row is not at the top of the card (strip ${opened.strip.y.toFixed(1)}, card ${opened.panel.y.toFixed(1)})`);
}

// The demoted pass: push the card down the 52px it used to carry, and the
// conversation's header has to be the top layer again. A check that never sees the
// bug cannot report its fix.
await page.addStyleTag({
  content: ".right-panel-container.right-panel-open:not(.right-panel-full-width){top:52px !important;height:auto !important;}",
});
await page.waitForTimeout(250);
const pushed = await page.evaluate(measure);
if (pushed.headerLayer !== "topbar") {
  failures.push(`pushed down 52px, the header is still behind the panel (the point at its centre answers "${pushed.headerLayer}") — the hit test measures nothing`);
}

await page.close();
await browser.close();
server.close();

if (failures.length) {
  console.error("FAILURES:\n  " + failures.join("\n  "));
  process.exit(1);
}
console.log("e2e/mobile-panel-expand.mjs: opened on a phone the panel is the viewport, the conversation's header sits behind it, and the strip carries no expand control");
