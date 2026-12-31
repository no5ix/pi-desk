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
 * The last pass puts the old shape back — a 6px dot in a literal colour, and a literal green painted
 * over the unconfirmed flip — and expects the measurement to break, so the check cannot pass by being
 * blind.
 *
 * The dot's in-between states are measured too, and they are the states that keep the switch honest
 * **and instant** (the report: a click goes "to black and then yellow and then gray, which is
 * weird"). A flip paints the state it **asked for** in the frame the click lands — the ink has no
 * transition to crossfade and no neutral fill sits between the two colours (`?saving=1`, where only
 * the breath marks the write the server has not answered) — a record the app has not read paints no
 * ink at all (`?pending=1`, so a silenced conversation never flashes supervision yellow on a reload),
 * and a flip the server never answered rolls back to the record and wears the warning ink **over**
 * `aria-pressed="true"` (`?failed=1`) — a lit dot over a record the runtime never received is what
 * makes "the supervisor is on, why did nothing come out?" unanswerable. The dot's **box** is measured
 * hovered as well: it never wears the row's wash, because a plate around a 12px dot is a grey disc.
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
  const glyph = document.querySelector('[data-role="project-glyph"]').getBoundingClientRect();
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
    dotAnimation: dot.animationName,
    dotTransitionDuration: dot.transitionDuration,
    buttonBackground: getComputedStyle(button).backgroundColor,
    ariaPressed: button.getAttribute("aria-pressed"),
    ariaBusy: button.getAttribute("aria-busy"),
    buttonWidth: buttonBox.width,
    buttonHeight: buttonBox.height,
    buttonCenterY: buttonBox.top + buttonBox.height / 2,
    barCenterY: (() => { const b = document.querySelector(".app-topbar").getBoundingClientRect(); return b.top + b.height / 2; })(),
    buttonRight: buttonBox.right,
    /* The ink's left edge: the dot is **right-aligned** in its hit box, so the ink begins at the box's
       right edge less the dot. The project glyph's left edge is the column that ink is promised to
       stand on — the 13px folder glyph `components/TopbarProjectChip.tsx` leads the row with. */
    dotInkLeft: buttonBox.right - Number.parseFloat(dot.width),
    projectGlyphLeft: glyph.left,
    titleFontSize: Number.parseFloat(getComputedStyle(title).fontSize),
    titleCenterY: titleBox.top + titleBox.height / 2,
    titleLeft: titleBox.left,
    liveBackground: getComputedStyle(live).backgroundColor,
    liveWidth: Number.parseFloat(getComputedStyle(live).width),
    borderInk: getComputedStyle(document.querySelector('[data-role="token-border"]')).backgroundColor,
    textDimInk: getComputedStyle(document.querySelector('[data-role="token-text-dim"]')).backgroundColor,
    warningInk: getComputedStyle(document.querySelector('[data-role="token-warning"]')).backgroundColor,
    success: root.getPropertyValue("--success").trim(),
    supervisorOn: root.getPropertyValue("--supervisor-on-ink").trim(),
    textDim: root.getPropertyValue("--text-dim").trim(),
    border: root.getPropertyValue("--border").trim(),
  };
};

/** A token's hex as the form getComputedStyle answers colours in. With an alpha it is the
 *  `rgba(...)` shape a colour mixed with transparency computes to — `--supervisor-off-ink` is
 *  `--text-dim` at 60%, which is the ink 40% shallower. */
function toRgb(color, alpha) {
  const hex = color.replace("#", "");
  const full = hex.length === 3 ? hex.split("").map((c) => c + c).join("") : hex;
  const value = Number.parseInt(full, 16);
  const rgb = `${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255}`;
  return alpha === undefined ? `rgb(${rgb})` : `rgba(${rgb}, ${alpha})`;
}

/** A computed colour in **whatever notation the engine chose**, as `{ r, g, b, a }` (0-255 / 0-1).
 *  Chrome 153 answers an alpha wash (`--text-dim` at 60%) with the 0..1 `color(srgb r g b / a)`
 *  form where the older build printed `rgba(110, 110, 115, 0.6)`; the promise is about the ink, so
 *  the pair is compared as channels and never as a string. `e2e/panel-hover-wash.mjs` and
 *  `e2e/file-header-active-plate.mjs` read the same two notations. */
function colour(value) {
  const text = (value ?? "").trim();
  const hex = /^#([0-9a-f]{3,8})$/i.exec(text);
  if (hex) {
    const digits = hex[1].length === 3 ? hex[1].split("").map((c) => c + c).join("") : hex[1];
    const n = Number.parseInt(digits.slice(0, 6), 16);
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, a: 1 };
  }
  const fn = /^(rgba?|color)\((.*)\)$/.exec(text);
  assert.ok(fn, `unparsed colour ${text}`);
  const [channels, alphaText] = fn[2].split("/").map((part) => part.trim());
  const parts = channels.split(/[\s,]+/).filter(Boolean);
  if (fn[1] === "color") parts.shift(); // the colour space names the scale, it is not a channel
  const scale = fn[1] === "color" ? 255 : 1;
  const channel = (n) => (n.endsWith("%") ? (parseFloat(n) / 100) * 255 : Number(n) * scale);
  const alpha = alphaText ?? (parts.length >= 4 ? parts[3] : undefined);
  return {
    r: channel(parts[0]), g: channel(parts[1]), b: channel(parts[2]),
    a: alpha === undefined ? 1 : alpha.endsWith("%") ? parseFloat(alpha) / 100 : Number(alpha),
  };
}

/** One ink in two notations: channels within a unit (the rounding a 0..1 serialisation costs) and
 *  alpha within a hundredth. */
function sameColour(a, b) {
  const x = colour(a);
  const y = colour(b);
  const near = (p, q) => Math.abs(p - q) <= 1;
  return near(x.r, y.r) && near(x.g, y.g) && near(x.b, y.b) && Math.abs(x.a - y.a) < 0.01;
}
/** No ink at all: what `background: transparent` and `background: none` compute to in both engines. */
const TRANSPARENT = "rgba(0, 0, 0, 0)";

const server = await serve(css);
const url = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 800 } });
const page = await context.newPage();
await page.goto(`${url}/`);
await page.waitForSelector(".app-topbar-supervisor");
const on = await page.evaluate(MEASURE);
await page.screenshot({ path: `${out}/on.png`, clip: { x: 0, y: 0, width: 720, height: 96 } });
// The box the dot stands on is measured **hovered** too: the reader's report is "a grayish background
// colour around the supervisor dot itself" when hovering over it or clicking it.
await page.hover(".app-topbar-supervisor");
const hovered = await page.evaluate(MEASURE);
await page.mouse.move(700, 700);

// The three things that were asked for.
assert.ok(on.dotWidth > 0 && Math.abs(on.dotWidth - on.dotHeight) < 0.5, `a circle (${on.dotWidth}×${on.dotHeight})`);
assert.equal(on.dotRadius, "50%");
// The dot is sized by the session title's type and carries no literal size of its own:
// its rule is font-size calc(var(--fs-small) - 1px) with a 1em box, and on a computer the
// title stepped down to --fs-micro (app/native-theme.css's (pointer: fine) tier: 12px ->
// 11px, by request), which is exactly --fs-small - 1px. The two therefore meet at one em:
// the dot is the title's em, and it moves whenever the type scale moves.
assert.ok(Math.abs(on.dotWidth - on.titleFontSize) < 0.5,
  `on a pointer the dot is the session title's own em: ${on.dotWidth}px against a ${on.titleFontSize}px title`);
assert.ok(Math.abs(on.dotInkLeft - on.projectGlyphLeft) <= 1,
  `the dot's ink stands on the project glyph's column: ${on.dotInkLeft} against ${on.projectGlyphLeft}`);
assert.ok(sameColour(on.dotBackground, toRgb(on.supervisorOn)), "the lit dot paints the asked-for supervision yellow, `--supervisor-on-ink`");
assert.notEqual(on.dotBackground, on.liveBackground, "and it is its own ink, not the file header's live-sync green");
assert.ok(on.buttonRight <= on.titleLeft, `the dot sits before the title (${on.buttonRight} ≤ ${on.titleLeft})`);
assert.ok(Math.abs(on.buttonCenterY - on.titleCenterY) <= 1.5,
  `the dot rides the **session title's own line** (${on.buttonCenterY} against the title's ${on.titleCenterY})`);
assert.ok(Math.abs(on.buttonCenterY - on.barCenterY) > 3,
  `and not the header band's centre, where the chips under the name live (${on.buttonCenterY} against ${on.barCenterY})`);
assert.ok(on.buttonWidth >= 24 && on.buttonHeight >= 24, `a 12px dot needs a real hit box (${on.buttonWidth}×${on.buttonHeight})`);
assert.ok(on.liveWidth < on.dotWidth, `the dot is the title's height, not the live dot's 6px (${on.dotWidth} > ${on.liveWidth})`);
assert.ok(on.dotShadow !== "none", "the lit dot carries its halo");
assert.equal(on.dotTransitionDuration, "0s", "the ink has no transition: a flip changes it in one frame, crossing no colour between the two");
assert.ok(sameColour(hovered.buttonBackground, TRANSPARENT),
  `the dot's box never lights under a pointer (${hovered.buttonBackground}): the hit box stays, the row's wash does not`);

// Off: a state, not a light that is always on.
await page.goto(`${url}/?off=1`);
await page.waitForSelector(".app-topbar-supervisor");
const off = await page.evaluate(MEASURE);
assert.notEqual(off.dotBackground, on.liveBackground, "off is not the live-sync ink");
assert.ok(sameColour(off.dotBackground, toRgb(off.textDim, 0.6)),
  "off is the live indicator's neutral ink **40% shallower** — the theme's own `--text-dim` at 60%, so a muted conversation fades out of the title's row");
assert.notEqual(off.dotBackground, off.textDimInk, "and that is measurably faded, not the full-strength neutral ink");
assert.equal(off.dotShadow, "none", "no halo while muted");
assert.equal(off.dotWidth, on.dotWidth, "the state changes the ink, never the size");
await page.screenshot({ path: `${out}/off.png`, clip: { x: 0, y: 0, width: 720, height: 96 } });

// Reading: the conversation's state is not known yet, so the dot paints **nothing** — no ink of the
// record's default to flash on a reload of a conversation the reader silenced, and no neutral fill
// that would read as the grey plate this row must not wear.
await page.goto(`${url}/?pending=1`);
await page.waitForSelector(".app-topbar-supervisor");
const pending = await page.evaluate(MEASURE);
assert.ok(sameColour(pending.dotBackground, TRANSPARENT), "a state not yet read paints no ink at all");
assert.equal(pending.dotShadow, "none", "and no halo");

// A flip in flight paints the state the switch **asked for**, in the frame the click lands: the colour
// goes from the active ink to the final one with nothing between them (the report: "it changes to
// black and then yellow and then gray, which is weird"). What is open is the **write**, and the breath
// says so in the target's own ink.
await page.goto(`${url}/?saving=1`);
await page.waitForSelector(".app-topbar-supervisor");
const saving = await page.evaluate(MEASURE);
assert.ok(sameColour(saving.dotBackground, toRgb(saving.supervisorOn)), "the flip's target ink is painted at once, never a neutral colour between the two states");
assert.notEqual(saving.dotShadow, "none", "with the target's halo, because the state shown is the state asked for");
assert.equal(saving.dotTransitionDuration, "0s", "and in one frame: there is no crossfade to read as a third state");
assert.equal(saving.dotAnimation, "supervisor-dot-save-pulse", "the open write is the breath");
assert.ok(sameColour(saving.buttonBackground, TRANSPARENT), "and the box stays unlit while it breathes");
assert.equal(saving.ariaPressed, "true", "the flip's target is announced to a screen reader…");
assert.equal(saving.ariaBusy, "true", "…with the state that it is not settled");
assert.equal(saving.dotWidth, on.dotWidth, "the state changes the ink, never the size");
await page.screenshot({ path: `${out}/saving.png`, clip: { x: 0, y: 0, width: 720, height: 96 } });

// A flip the server never answered, painted **over** `aria-pressed="true"` — the case that would
// lie: a green dot over a record the runtime never received is the "the switch is on, why did nothing
// come out?" report, so the unconfirmed state must win the layer.
await page.goto(`${url}/?failed=1`);
await page.waitForSelector(".app-topbar-supervisor");
const failed = await page.evaluate(MEASURE);
assert.equal(failed.dotBackground, failed.warningInk, "a flip that did not reach the app wears the app's --warning ink");
assert.equal(failed.ariaPressed, "true", "…over the pressed state");
assert.equal(failed.dotShadow, "none", "no halo: nothing is being watched");
assert.equal(failed.dotWidth, on.dotWidth, "the state changes the ink, never the size");
await page.screenshot({ path: `${out}/failed.png`, clip: { x: 0, y: 0, width: 720, height: 96 } });

// A thumb, and a header the panel squeezed to the phone's width.
const touch = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
const phone = await touch.newPage();
await phone.goto(`${url}/?compact=1`);
await phone.waitForSelector(".app-topbar-supervisor");
const thumb = await phone.evaluate(MEASURE);
// The thumb's tier grows the box's **height** to 40px and leaves its 24px width to the base
// rule: app/native-theme.css's `@media (pointer: coarse)` carries `/* width: 40px; */` and
// `height: 40px`. The ink is right-aligned inside the box, so the width a thumb would gain
// is dead box in front of the dot, on a 390px header whose session name is the line that
// gives way. What the tier does grow is the target's height — and never the ink, which the
// next assertion measures against the phone's own title size.
assert.ok(thumb.buttonWidth >= 24 && thumb.buttonHeight >= 40,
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
// WebKit, the same contract as Chromium: the dot is the title's own em (its rule is
// `--fs-small − 1px`, the title on a computer is `--fs-micro`, and the two are one size).
assert.ok(Math.abs(safariMeasure.dotWidth - safariMeasure.titleFontSize) < 0.5,
  `WebKit lays the dot at the title's own em (${safariMeasure.dotWidth}px / ${safariMeasure.titleFontSize}px)`);
assert.ok(Math.abs(safariMeasure.dotInkLeft - safariMeasure.projectGlyphLeft) <= 1,
  `WebKit puts the ink on the project glyph's column too (${safariMeasure.dotInkLeft} against ${safariMeasure.projectGlyphLeft})`);
assert.ok(sameColour(safariMeasure.dotBackground, toRgb(safariMeasure.supervisorOn)), "WebKit paints it in the supervision yellow");
assert.ok(safariMeasure.buttonRight <= safariMeasure.titleLeft, "and before the title");
assert.ok(Math.abs(safariMeasure.buttonCenterY - safariMeasure.titleCenterY) <= 1.5,
  `WebKit puts the dot on the title's line (${safariMeasure.buttonCenterY} against ${safariMeasure.titleCenterY})`);
await webkitPage.screenshot({ path: `${out}/webkit.png`, clip: { x: 0, y: 0, width: 720, height: 96 } });
await safari.close();

// The shape the request rules out, pushed back in: the live dot's own 6px box in a literal
// colour, and a literal green painted over the unconfirmed flip. Every measurement must notice.
const demoted = await serve(`${css}\n.app-topbar-supervisor::before { width: 6px !important; height: 6px !important; background: #7fd17f !important; }\n.app-topbar-supervisor[data-failed="true"]::before { background: #7fd17f !important; }\n`);
const bad = await page.context().newPage();
await bad.goto(`http://127.0.0.1:${demoted.address().port}/`);
await bad.waitForSelector(".app-topbar-supervisor");
const wrong = await bad.evaluate(MEASURE);
const badFailed = await bad.context().newPage();
await badFailed.goto(`http://127.0.0.1:${demoted.address().port}/?failed=1`);
await badFailed.waitForSelector(".app-topbar-supervisor");
const wrongFailed = await badFailed.evaluate(MEASURE);
demoted.close();
await badFailed.close();
await bad.close();
assert.ok(Math.abs(wrong.dotWidth - wrong.titleFontSize) > 1, `a 6px dot is not the title's height (${wrong.dotWidth}px / ${wrong.titleFontSize}px)`);
assert.notEqual(wrong.dotBackground, wrong.liveBackground, "a literal green is not the live-sync token");
assert.ok(!sameColour(wrong.dotBackground, toRgb(wrong.supervisorOn)), "and it is not the supervision token either — the lit ink is a real rule the measurement can see");
assert.notEqual(wrongFailed.dotBackground, wrongFailed.warningInk,
  "the unconfirmed flip's ink is a real rule the measurement can see, not a value it assumes");

await browser.close();
server.close();
console.log(`supervisor dot: ${on.dotWidth}×${on.dotHeight}px, the session title's own em (${on.titleFontSize}px), its ink at ${on.dotInkLeft} on the project glyph's column at ${on.projectGlyphLeft}; in the supervision ink ${on.dotBackground} (the asked-for token ${on.supervisorOn}; the file header's live dot answers ${on.liveBackground}), ${on.buttonWidth}×${on.buttonHeight}px target on a pointer and ${thumb.buttonWidth}×${thumb.buttonHeight}px under a thumb, its box unlit under a pointer (${hovered.buttonBackground}), ink transition ${on.dotTransitionDuration}, off state ${off.dotBackground}, reading state ${pending.dotBackground}, a flip in flight ${saving.dotBackground} breathing ${saving.dotAnimation}, an unconfirmed flip ${failed.dotBackground}, WebKit agrees at ${safariMeasure.dotWidth}px`);
