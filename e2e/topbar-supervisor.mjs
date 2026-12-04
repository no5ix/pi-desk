import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium, webkit } from "playwright";

/**
 * The conversation header's supervisor dot, measured in a browser.
 *
 * The user asked for three specific things, and all three are CSS facts a layout has to agree
 * with: the dot goes **before** the session title and on the **title's own row** — centred on the
 * name's text, never on the header band's centre; its colour is the file header's **live-sync**
 * dot's; and its box is the **session title's height** — not the live dot's own 6px, and not a
 * size of its own. A sheet can declare `width: 1em` and still paint a different circle if the
 * font-size it inherits is not the title's, so this measures the boxes, the colours and the
 * order in a real page, in Chromium and in WebKit, and takes the hit box's target size with a
 * thumb's tier.
 *
 * The last pass puts the old shape back — a 6px dot in a literal colour — and expects the
 * measurement to break, so the check cannot pass by being blind.
 */
const out = "test-results/topbar-supervisor";
await mkdir(out, { recursive: true });
await build({
  entryPoints: ["e2e/topbar-supervisor.fixture.jsx"],
  bundle: true,
  platform: "browser",
  outfile: `${out}/fixture.js`,
  jsx: "automatic",
  alias: { "@": process.cwd() },
  define: { "process.env.NODE_ENV": '"production"' },
  logLevel: "warning",
});
const js = await readFile(`${out}/fixture.js`);
const css = (await Promise.all(["app/globals.css", "app/settings.css", "app/native-theme.css"]
  .map((path) => readFile(path, "utf8")))).map((text) => text.replace(/^@import[^;]*;/gm, "")).join("\n");

function serve(styles) {
  const server = createServer((req, res) => {
    if (req.url === "/fixture.js") {
      res.setHeader("Content-Type", "text/javascript");
      res.end(js);
      return;
    }
    if (req.url === "/styles.css") {
      res.setHeader("Content-Type", "text/css");
      res.end(styles);
      return;
    }
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/styles.css"></head>
<body style="margin:0;background:var(--bg)"><div id="root"></div><script src="/fixture.js"></script></body></html>`);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

const MEASURE = () => {
  const button = document.querySelector(".app-topbar-supervisor");
  const title = document.querySelector(".app-topbar-title-line > span");
  const live = document.querySelector('[data-role="live-reference"]');
  const dot = getComputedStyle(button, "::before");
  const buttonBox = button.getBoundingClientRect();
  const titleBox = title.getBoundingClientRect();
  const root = getComputedStyle(document.documentElement);
  return {
    dotWidth: Number.parseFloat(dot.width),
    dotHeight: Number.parseFloat(dot.height),
    dotRadius: dot.borderRadius,
    dotBackground: dot.backgroundColor,
    dotShadow: dot.boxShadow,
    buttonWidth: buttonBox.width,
    buttonHeight: buttonBox.height,
    buttonCenterY: buttonBox.top + buttonBox.height / 2,
    barCenterY: (() => { const b = document.querySelector(".app-topbar").getBoundingClientRect(); return b.top + b.height / 2; })(),
    buttonRight: buttonBox.right,
    titleFontSize: Number.parseFloat(getComputedStyle(title).fontSize),
    titleCenterY: titleBox.top + titleBox.height / 2,
    titleLeft: titleBox.left,
    liveBackground: getComputedStyle(live).backgroundColor,
    liveWidth: Number.parseFloat(getComputedStyle(live).width),
    borderInk: getComputedStyle(document.querySelector('[data-role="token-border"]')).backgroundColor,
    textDimInk: getComputedStyle(document.querySelector('[data-role="token-text-dim"]')).backgroundColor,
    success: root.getPropertyValue("--success").trim(),
    textDim: root.getPropertyValue("--text-dim").trim(),
    border: root.getPropertyValue("--border").trim(),
  };
};

/** A token's hex as the form getComputedStyle answers colours in. */
function toRgb(color) {
  const hex = color.replace("#", "");
  const full = hex.length === 3 ? hex.split("").map((c) => c + c).join("") : hex;
  const value = Number.parseInt(full, 16);
  return `rgb(${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255})`;
}

const server = await serve(css);
const url = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 800 } });
const page = await context.newPage();
await page.goto(`${url}/`);
await page.waitForSelector(".app-topbar-supervisor");
const on = await page.evaluate(MEASURE);
await page.screenshot({ path: `${out}/on.png`, clip: { x: 0, y: 0, width: 720, height: 96 } });

// The three things that were asked for.
assert.ok(on.dotWidth > 0 && Math.abs(on.dotWidth - on.dotHeight) < 0.5, `a circle (${on.dotWidth}×${on.dotHeight})`);
assert.equal(on.dotRadius, "50%");
assert.ok(Math.abs(on.dotWidth - on.titleFontSize) < 0.5,
  `the dot is the session title's height: ${on.dotWidth}px against a ${on.titleFontSize}px title`);
assert.equal(on.dotBackground, on.liveBackground, "the dot wears the file header's live-sync colour");
assert.equal(on.dotBackground, toRgb(on.success), "which is the --success token, in both dots, by construction");
assert.ok(on.buttonRight <= on.titleLeft, `the dot sits before the title (${on.buttonRight} ≤ ${on.titleLeft})`);
assert.ok(Math.abs(on.buttonCenterY - on.titleCenterY) <= 1.5,
  `the dot rides the **session title's own line** (${on.buttonCenterY} against the title's ${on.titleCenterY})`);
assert.ok(Math.abs(on.buttonCenterY - on.barCenterY) > 3,
  `and not the header band's centre, where the chips under the name live (${on.buttonCenterY} against ${on.barCenterY})`);
assert.ok(on.buttonWidth >= 24 && on.buttonHeight >= 24, `a 12px dot needs a real hit box (${on.buttonWidth}×${on.buttonHeight})`);
assert.ok(on.liveWidth < on.dotWidth, `the dot is the title's height, not the live dot's 6px (${on.dotWidth} > ${on.liveWidth})`);

// Off: a state, not a light that is always on.
await page.goto(`${url}/?off=1`);
await page.waitForSelector(".app-topbar-supervisor");
const off = await page.evaluate(MEASURE);
assert.notEqual(off.dotBackground, on.liveBackground, "off is not the live-sync ink");
assert.equal(off.dotBackground, off.textDimInk, "off is the live indicator's neutral ink");
assert.equal(off.dotShadow, "none", "no halo while muted");
assert.equal(off.dotWidth, on.dotWidth, "the state changes the ink, never the size");
await page.screenshot({ path: `${out}/off.png`, clip: { x: 0, y: 0, width: 720, height: 96 } });

// Reading: the conversation's state is not known yet, so the dot says so.
await page.goto(`${url}/?pending=1`);
await page.waitForSelector(".app-topbar-supervisor");
const pending = await page.evaluate(MEASURE);
assert.equal(pending.dotBackground, pending.borderInk, "a state not yet read is neutral ink, so a silenced conversation never flashes green on reload");

// A thumb, and a header the panel squeezed to the phone's width.
const touch = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
const phone = await touch.newPage();
await phone.goto(`${url}/?compact=1`);
await phone.waitForSelector(".app-topbar-supervisor");
const thumb = await phone.evaluate(MEASURE);
assert.ok(thumb.buttonWidth >= 40 && thumb.buttonHeight >= 40,
  `a finger's tier grows the target, not the ink (${thumb.buttonWidth}×${thumb.buttonHeight})`);
assert.ok(Math.abs(thumb.buttonCenterY - thumb.titleCenterY) <= 1.5,
  `the dot stays on the name's line under a thumb (${thumb.buttonCenterY} against ${thumb.titleCenterY})`);
assert.ok(Math.abs(thumb.dotWidth - thumb.titleFontSize) < 0.5, `the dot follows the title at the phone's tier too (${thumb.dotWidth}px / ${thumb.titleFontSize}px)`);
assert.ok(thumb.buttonRight <= thumb.titleLeft, "and it stays before the title on a phone");
await phone.screenshot({ path: `${out}/phone.png`, clip: { x: 0, y: 0, width: 390, height: 96 } });
await touch.close();

// The same geometry in WebKit: the app's sheet, the same rules, a second engine's answer.
const safari = await webkit.launch();
const webkitPage = await safari.newPage({ viewport: { width: 1280, height: 800 } });
await webkitPage.goto(`${url}/`);
await webkitPage.waitForSelector(".app-topbar-supervisor");
const safariMeasure = await webkitPage.evaluate(MEASURE);
assert.ok(Math.abs(safariMeasure.dotWidth - safariMeasure.titleFontSize) < 0.5,
  `WebKit lays the dot at the title's height (${safariMeasure.dotWidth}px / ${safariMeasure.titleFontSize}px)`);
assert.equal(safariMeasure.dotBackground, safariMeasure.liveBackground, "WebKit paints it in the live-sync ink");
assert.ok(safariMeasure.buttonRight <= safariMeasure.titleLeft, "and before the title");
assert.ok(Math.abs(safariMeasure.buttonCenterY - safariMeasure.titleCenterY) <= 1.5,
  `WebKit puts the dot on the title's line (${safariMeasure.buttonCenterY} against ${safariMeasure.titleCenterY})`);
await webkitPage.screenshot({ path: `${out}/webkit.png`, clip: { x: 0, y: 0, width: 720, height: 96 } });
await safari.close();

// The shape the request rules out, pushed back in: the live dot's own 6px box in a literal
// colour. Both measurements must notice.
const demoted = await serve(`${css}\n.app-topbar-supervisor::before { width: 6px !important; height: 6px !important; background: #7fd17f !important; }\n`);
const bad = await page.context().newPage();
await bad.goto(`http://127.0.0.1:${demoted.address().port}/`);
await bad.waitForSelector(".app-topbar-supervisor");
const wrong = await bad.evaluate(MEASURE);
demoted.close();
await bad.close();
assert.ok(Math.abs(wrong.dotWidth - wrong.titleFontSize) > 1, `a 6px dot is not the title's height (${wrong.dotWidth}px / ${wrong.titleFontSize}px)`);
assert.notEqual(wrong.dotBackground, wrong.liveBackground, "a literal green is not the live-sync token");

await browser.close();
server.close();
console.log(`supervisor dot: ${on.dotWidth}×${on.dotHeight}px = the session title's ${on.titleFontSize}px, in the live-sync ink ${on.dotBackground} (the file header's own dot answers the same), ${on.buttonWidth}×${on.buttonHeight}px target on a pointer and ${thumb.buttonWidth}×${thumb.buttonHeight}px under a thumb, off state ${off.dotBackground}, reading state ${pending.dotBackground}, WebKit agrees at ${safariMeasure.dotWidth}px`);
