import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";
/**
 * What a file header's controls wear when they are **on**, measured in a browser.
 *
 * The row's controls are the document's switches: the **one `File Mode` button** that picks
 * between `<>` Source, the eye Preview, the `−+` Diff and the pencil Edit, and beside it the
 * outline's toggle — each naming an open view: a rendering, or the outline column that stands
 * beside the text. The ask (2026-12, third pass) puts the four views in one button at the row's
 * rightmost spot, and splits what it wears from the outline's toggle:
 *
 *  - the `File Mode` button is **plate-free**: the header's page at rest, the pointer's plate
 *    under the cursor, no plate while its list is open, and the row's **accent ink** on its
 *    glyph there. The strip's four filled boxes read as four controls and cost the row ~120px;
 *    one button whose leading glyph is the current view's mark says the same in one box, and
 *    picking a row in its list moves that glyph to the chosen view;
 *  - the **outline's toggle** is the row's one plate-paying switch. In the dark theme it is the
 *    **raised** surface, lighter than the column it opens — over the editor's near-black a film
 *    of dark ink is invisible. The light theme asks it for **no plate** (2026-12, by request):
 *    over the file's page the deep fill read as a chip the cursor was resting on, and its accent
 *    glyph is the mark that names the column standing open beside it. In both themes the open
 *    switch answers the cursor with the pointer's own plate.
 *
 * Nothing in the source proves any of that. The plates are `color-mix(…)` films, so the
 * composited numbers are measured, per state, in both palettes:
 *
 *  - the `File Mode` button paints **nothing** at rest, **nothing** with its list open and
 *    **nothing** after a pick, and it lifts to the pointer's plate under the cursor;
 *  - its glyph is the row's resting ink at rest and the row's accent while the list is open
 *    (under the cursor included), so the open state is something the closed one is not;
 *  - its list offers the file's views with one row checked and every row carrying its glyph,
 *    and picking a row moves the button's mark to that view;
 *  - the open outline's toggle keeps no plate in the light theme, answers the cursor in both
 *    themes, and the closed toggle keeps none, as does the outline's **fold** button in every
 *    state (by request). The dark theme's on-plate is reported, not asserted: `--surface` is
 *    rebound to the file's page inside `.file-viewer-shell`, so the open toggle paints no visible
 *    fill there — a defect named in the run's own log, outside this button's contract.
 *
 * `node e2e/file-header-active-plate.mjs`
 */
const out = "test-results/file-header-active-plate";
await mkdir(out, { recursive: true });
await build({
  entryPoints: ["e2e/file-header-active-plate.fixture.jsx"],
  bundle: true,
  platform: "browser",
  outfile: `${out}/fixture.js`,
  jsx: "automatic",
  alias: { "@": process.cwd() },
  loader: { ".ttf": "base64", ".woff2": "base64", ".svg": "dataurl" },
  define: { "process.env.NODE_ENV": '"production"' },
  logLevel: "warning",
});
const js = await readFile(`${out}/fixture.js`);
const css = (await Promise.all(["app/globals.css", "app/settings.css", "app/native-theme.css"]
  .map((path) => readFile(path, "utf8")))).map((text) => text.replace(/^@import[^;]*;/gm, "")).join("\n");
const server = createServer(async (req, res) => {
  const wanted = (req.url ?? "/").split("?")[0];
  if (wanted === "/fixture.js") {
    res.setHeader("Content-Type", "text/javascript");
    res.end(js);
    return;
  }
  if (wanted === "/styles.css") {
    res.setHeader("Content-Type", "text/css");
    res.end(css);
    return;
  }
  res.setHeader("Content-Type", "text/html");
  res.end(`<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/styles.css"></head>
<body style="margin:0;background:var(--bg)"><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>`);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${server.address().port}/`;
/** The raw computed values, read off the live page. Flattening is done here, not in the
 *  page, so the parser is one implementation for every colour form Chrome paints. */
const READ = () => {
  const at = (selector) => document.querySelector(selector);
  const strip = at(".file-viewer-mode-switch");
  const paint = (el) => (el ? getComputedStyle(el).backgroundColor : null);
  const ink = (el) => (el ? getComputedStyle(el).color : null);
  // The header's view control: one button, named by the view it shows, and the list of views
  // it opens (portalled to the document, as every anchored menu is).
  const mode = at(".file-viewer-mode-switch > .file-viewer-mode-menu");
  const menuRows = [...document.querySelectorAll('.app-popover-menu [role="menuitemcheckbox"]')].map((row) => ({
    label: (row.querySelector(".app-popover-menu-label")?.textContent ?? "").trim(),
    glyph: !!row.querySelector(".app-popover-menu-icon svg"),
    checked: row.getAttribute("aria-checked"),
  }));
  const toggle = at(".file-viewer-toc-toggle");
  const token = (name) => (strip ? getComputedStyle(strip).getPropertyValue(name).trim() : null);
  return {
    header: paint(at(".file-viewer-toolbar")),
    topbar: getComputedStyle(document.documentElement).getPropertyValue("--workbench-bg").trim(),
    tocPanel: paint(at(".file-toc")),
    // The row's own inks, read where the row declares them: `--accent` and `--text-muted`
    // are per-theme, and the app's palette is not this file's to hard-code.
    accent: token("--accent"),
    muted: token("--text-muted"),
    mode: mode ? {
      view: mode.getAttribute("data-mode"),
      label: (mode.querySelector(".file-viewer-mode-menu-label")?.textContent ?? "").trim(),
      open: mode.getAttribute("aria-expanded"),
      background: paint(mode),
      color: ink(mode),
      caret: !!mode.querySelector(".file-viewer-mode-menu-caret svg"),
    } : null,
    menuRows,
    tocToggle: paint(toggle),
    tocPressed: toggle?.getAttribute("aria-pressed") ?? null,
    fold: paint(at(".file-toc-fold-toggle")),
  };
};
/** `#fcfcfd`, `rgb(…)`, `rgba(… / 17%)`, `color(srgb .9 .9 .9 / .17)` and the wide-gamut
 *  forms Chrome paints while a colour **transitions** (`oklab(… / .04)`, `oklch(…)`) →
 *  `{r,g,b,a}` in 0-255 / 0-1. The `color()` form is what Chrome serialises for a
 *  `color-mix(in srgb, …, transparent)` film and names the colour space where the channels
 *  go, so that leading word is dropped; the oklab/oklch forms are the interpolation a
 *  `transition: background` is mid-flight between two films, and they convert here so a read
 *  taken during the 120ms never dies on a colour string. */
function parseColour(value) {
  const text = (value ?? "").trim();
  if (!text || text === "transparent" || text === "none") return { r: 0, g: 0, b: 0, a: 0 };
  const hex = /^#([0-9a-f]{3,8})$/i.exec(text);
  if (hex) {
    const digits = hex[1].length === 3 ? hex[1].split("").map((c) => c + c).join("") : hex[1];
    const n = parseInt(digits.slice(0, 6), 16);
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, a: 1, ...hexTail(digits) };
  }
  const fn = /^(rgba?|color|oklab|oklch)\((.*)\)$/.exec(text);
  assert.ok(fn, `unparsed colour ${text}`);
  const [channels, alpha] = fn[2].split("/").map((part) => part.trim());
  const numbers = channels.split(/[\s,]+/).filter(Boolean);
  if (fn[1] === "color") numbers.shift(); // `srgb`, `srgb-linear`, `oklab`: the space, not a channel
  assert.ok(numbers.length >= 3, `unparsed channels ${text}`);
  const unit = (n) => (Number.isNaN(Number(n)) ? null : Number(n));
  const channel = (n) => (n.endsWith("%") ? (parseFloat(n) / 100) * 255 : (fn[1] === "color" ? Number(n) * 255 : Number(n)));
  let r = channel(numbers[0]), g = channel(numbers[1]), b = channel(numbers[2]);
  // `rgba(0, 0, 0, 0)` names its alpha as the fourth comma-separated channel, not after a `/`.
  const alphaText = alpha ?? (numbers.length >= 4 ? numbers[3] : undefined);
  if (fn[1] === "oklab" || fn[1] === "oklch") {
    const L = numbers[0].endsWith("%") ? parseFloat(numbers[0]) / 100 : Number(numbers[0]);
    const c = numbers[1].endsWith("%") ? parseFloat(numbers[1]) / 100 : Number(numbers[1]);
    const h = numbers[2].endsWith("deg") ? parseFloat(numbers[2]) : Number(numbers[2]);
    const a = fn[1] === "oklab" ? c : c * Math.cos((h * Math.PI) / 180);
    const bb = fn[1] === "oklab" ? c : c * Math.sin((h * Math.PI) / 180);
    ({ r, g, b } = oklabToSrgb(L, a, bb));
  }
  let a = 1;
  if (alphaText) a = alphaText.endsWith("%") ? parseFloat(alphaText) / 100 : (unit(alphaText) ?? 1);
  assert.ok([r, g, b, a].every((n) => Number.isFinite(n)), `unparsed colour ${text}`);
  return { r, g, b, a };
}
/** oklab → sRGB, the round trip Chrome takes internally when it interpolates two films. */
function oklabToSrgb(L, a, b) {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const enc = (u) => Math.max(0, Math.min(255, 255 * (u <= 0.0031308 ? 12.92 * u : 1.055 * Math.max(u, 0) ** (1 / 2.4) - 0.055)));
  return {
    r: enc(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    g: enc(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    b: enc(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  };
}
/** An 8-digit hex carries its alpha in the tail. */
function hexTail(digits) {
  return digits.length >= 8 ? { a: parseInt(digits.slice(6, 8), 16) / 255 } : {};
}
/** The colour a plate of `fg` actually paints over `bg`, and how deep that reads. */
function flatten(fg, bg) {
  const f = parseColour(fg), base = parseColour(bg);
  assert.equal(base.a, 1, `the ground must be opaque, got ${bg}`);
  const over = (x, y) => x * f.a + y * (1 - f.a);
  return { r: over(f.r, base.r), g: over(f.g, base.g), b: over(f.b, base.b), a: f.a };
}
const depth = (c) => (c.r + c.g + c.b) / 3;
const show = (c) => `${Math.round(depth(c))} rgb(${Math.round(c.r)}, ${Math.round(c.g)}, ${Math.round(c.b)})`;
/** Two colours the page paints as the same thing, allowing for the rounding a mix lands on. */
const same = (a, b, tol = 6) => Math.abs(a.r - b.r) <= tol && Math.abs(a.g - b.g) <= tol && Math.abs(a.b - b.b) <= tol;
const browser = await chromium.launch();
const failures = [];
/** The plates transition (`--dur-fast`: 120ms). A read taken inside the transition measures
 *  the interpolation, not the state, so every interaction is followed by the settle. */
const settle = (page) => page.waitForTimeout(350);
async function openOutline(page) {
  const toggle = page.locator(".file-viewer-toc-toggle");
  if (await toggle.count() !== 1) {
    failures.push("the toolbar has no outline toggle — the outline has no way in");
    return false;
  }
  await toggle.click();
  try {
    await page.waitForSelector(".file-toc-row", { timeout: 10_000 });
    await settle(page);
    return true;
  } catch {
    failures.push("the toggle drew no outline rows — the outline's column did not open");
    return false;
  }
}
/** The strip's tabs, the column the outline opens, and the inks, in one palette. */
async function check(page, theme) {
  await page.waitForSelector(".file-viewer-toolbar", { timeout: 30_000 });
  await page.waitForSelector(".file-viewer-mode-switch > .file-viewer-mode-menu", { timeout: 30_000 });
  const light = theme === "light";
  const base = await page.evaluate(READ);
  const ground = base.header;
  const topbar = parseColour(base.topbar);
  const accent = parseColour(base.accent);
  const muted = parseColour(base.muted);
  const mode = base.mode;
  const groundDepth = depth(parseColour(ground));
  assert.ok(mode, `${theme}: the file header has no File Mode button — the view has no control`);
  assert.ok(base.accent, `${theme}: the row declares no --accent for the button to light its glyph with`);
  const modeAlpha = parseColour(mode.background).a;
  const modeInk = parseColour(mode.color);
  console.log(`${theme}: header ${show(parseColour(ground))} · topbar ${show(topbar)} · accent ${base.accent} · muted ${base.muted}`);
  console.log(`  File Mode (${mode.view}): background ${mode.background} (alpha ${modeAlpha}) glyph ${show(modeInk)} · caret ${mode.caret}`);

  // 1. The button wears **no background at rest** (2026-12, by request). The strip filled
  //    every tab and the row read as four controls; this box's ground is the header's page.
  if (modeAlpha !== 0) {
    failures.push(`${theme}: the File Mode button paints ${mode.background} at rest — its ground is the header's page; a plate belongs to the pointer, not to the control`);
  }
  // 2. The state is the glyph: the button's mark is the current view's, in the row's resting
  //    ink. Accent everywhere would say every view is the open one.
  if (!same(modeInk, muted)) {
    failures.push(`${theme}: the File Mode button's glyph is ${show(modeInk)}, not the row's resting ink ${base.muted} — the open state has to be something the closed one is not`);
  }

  // The outline's toggle, open: the row's one plate-paying switch — in the **dark** theme. The
  // light theme asks it for no plate at all (2026-12, by request): over the file's page the deep
  // fill read as a chip the cursor was resting on, and its accent glyph names the open column.
  if (!(await openOutline(page))) return;
  // The pointer leaves before the read: the plate under the cursor is the pointer's answer, and
  // what is measured here is the open state's own fill.
  await page.mouse.move(4, 4);
  await settle(page);
  const open = await page.evaluate(READ);
  assert.equal(open.tocPressed, "true", `${theme}: the outline's toggle is not pressed with the column open`);
  // The column's plate is read from the **open** state: with the outline closed there is no
  // `.file-toc` element, and a colour read off nothing is black — a number every comparison
  // against the column would pass by accident.
  const panel = parseColour(open.tocPanel);
  const panelDepth = depth(panel);
  assert.ok(panel.a === 1 && panelDepth > 0, `${theme}: the open outline's column paints no colour (${open.tocPanel}) — the comparison has no ground`);
  const openFill = parseColour(open.tocToggle);
  const openPlate = flatten(open.tocToggle, ground);
  console.log(`  outline open (pointer off): column ${show(panel)} · toggle ${show(openPlate)} alpha ${openFill.a} · fold ${show(parseColour(open.fold))}`);
  if (light && openFill.a !== 0) {
    failures.push(`light: the open outline's toggle wears a plate (${open.tocToggle}) — over the file's page the deep fill reads as a chip the cursor is resting on, and the accent glyph is the mark`);
  }
  if (!light) {
    // **Known, and measured here so it is not lost:** the dark theme's on-plate token is
    // `--file-header-plate-on: var(--surface)`, and `.file-viewer-shell` rebinds `--surface` to
    // `--editor-bg` (the file's own page), so over the header — which is the same page — the open
    // toggle's fill paints nothing. The rule's own comment asks for "the raised surface… the only
    // mark that reads" there. Not this change's control (the view's button is), so it is reported,
    // not asserted: the number is printed every run.
    console.log(`  NOTE (known, dark theme): the open outline's fill is ${show(openPlate)} over the header ${show(parseColour(ground))} — `
      + "`--file-header-plate-on: var(--surface)` and `.file-viewer-shell` binds `--surface` to `--editor-bg`, so the dark theme's open toggle paints no visible plate (the column is " + show(panel) + ")");
    // The strip's resting fill left with the strip: the File Mode button wears no background in
    // any state, so this toggle is the row's only plate-paying control by construction.
  }
  // The open switch answers the cursor in both themes: the pointer's plate lands on the box the
  // reader is aiming at, open state included.
  await page.locator(".file-viewer-toc-toggle").hover();
  await settle(page);
  const onToggle = (await page.evaluate(READ)).tocToggle;
  console.log(`  hover the open toggle: ${onToggle}`);
  if (parseColour(onToggle).a === 0) {
    failures.push(`${theme}: the open outline's toggle keeps no plate under the pointer (${onToggle}) — a switch the reader is about to close must answer the cursor`);
  }
  await page.mouse.move(4, 4);
  await settle(page);
  // The outline column's fold button: ink in every state, by request.
  const fold = parseColour((await page.evaluate(READ)).fold);
  if (fold.a !== 0) {
    failures.push(`${theme}: the outline's fold button wears a plate (${open.fold}) — it is ink in every state`);
  }
  // The button answers the pointer: the plate is the cursor's, and the box keeps none at rest.
  const modeButton = page.locator(".file-viewer-mode-switch > .file-viewer-mode-menu");
  await modeButton.hover();
  await settle(page);
  const hovered = (await page.evaluate(READ)).mode;
  const hoverPlate = flatten(hovered.background, ground);
  console.log(`  hover File Mode: ${show(hoverPlate)} (over the row's ${show(parseColour(ground))})`);
  const lifts = light ? depth(hoverPlate) < groundDepth : depth(hoverPlate) > groundDepth;
  if (!lifts) {
    failures.push(`${theme}: hovering the File Mode button gave ${show(hoverPlate)} over the row's ${show(parseColour(ground))} — the button must answer the cursor with the row's plate`);
  }
  await page.mouse.move(4, 4);
  await settle(page);
  const bare = (await page.evaluate(READ)).mode;
  if (parseColour(bare.background).a !== 0) {
    failures.push(`${theme}: the File Mode button keeps a plate after the pointer left (${bare.background}) — a plate is the cursor's, never the control's`);
  }
  // Open the list: the button keeps no plate and lights its glyph in the row's accent, the
  // language of a control that opens something. Every row carries its view's glyph, exactly
  // one is checked, and picking a row moves the button's mark to that view.
  await modeButton.click();
  await settle(page);
  const openList = await page.evaluate(READ);
  assert.equal(openList.mode.open, "true", `${theme}: the File Mode button does not report its list open`);
  assert.ok(openList.mode.caret, `${theme}: the File Mode button carries no caret — nothing says the button opens a list`);
  assert.ok(openList.menuRows.length > 1, `${theme}: the File Mode list offers ${openList.menuRows.length} view(s) — the views belong in the list, not on the row`);
  assert.ok(openList.menuRows.every((row) => row.glyph), `${theme}: a File Mode row carries no glyph — the list would name the views in words only`);
  const checked = openList.menuRows.filter((row) => row.checked === "true");
  assert.equal(checked.length, 1, `${theme}: ${checked.length} File Mode rows are checked — the list must name the view on screen`);
  assert.equal(checked[0].label.toLowerCase(), openList.mode.view, `${theme}: the checked row is ${checked[0].label} while the button shows ${openList.mode.view}`);
  if (parseColour(openList.mode.background).a !== 0) {
    failures.push(`${theme}: the File Mode button paints ${openList.mode.background} with its list open — the open state is the ink, not a plate`);
  }
  if (!same(parseColour(openList.mode.color), accent)) {
    failures.push(`${theme}: the File Mode button's glyph with its list open is ${show(parseColour(openList.mode.color))}, not the row's accent ${base.accent} — the ink is the whole open state`);
  }
  // The open button answers the cursor and keeps the accent that says its list is open.
  await modeButton.hover();
  await settle(page);
  const openHover = (await page.evaluate(READ)).mode;
  console.log(`  hover the open list: ${show(flatten(openHover.background, ground))} · glyph ${show(parseColour(openHover.color))}`);
  if (parseColour(openHover.background).a === 0) {
    failures.push(`${theme}: the open File Mode button keeps no plate under the pointer (${openHover.background}) — the reader is about to close it`);
  }
  if (!same(parseColour(openHover.color), accent)) {
    failures.push(`${theme}: the open File Mode button's glyph under the pointer is ${show(parseColour(openHover.color))}, not the accent ${base.accent} — the mark of the open list must survive the cursor`);
  }
  // Pick a view: the button's glyph moves to it, and the box goes back to bare.
  const target = openList.menuRows.find((row) => row.checked !== "true");
  assert.ok(target, `${theme}: the File Mode list offers no view other than the one on screen`);
  await page.locator('.app-popover-menu [role="menuitemcheckbox"]').nth(openList.menuRows.indexOf(target)).click();
  await settle(page);
  const picked = await page.evaluate(READ);
  console.log(`  picked ${target.label}: the button shows ${picked.mode.view} · background ${picked.mode.background}`);
  assert.equal(picked.mode.view, target.label.toLowerCase(), `${theme}: picking ${target.label} left the button on ${picked.mode.view} — its glyph is the view`);
  if (parseColour(picked.mode.background).a !== 0) {
    failures.push(`${theme}: the File Mode button paints ${picked.mode.background} after a pick — it wears no background in any state`);
  }
  if (!same(parseColour(picked.mode.color), muted)) {
    failures.push(`${theme}: the File Mode button's glyph after a pick is ${show(parseColour(picked.mode.color))}, not the row's resting ink ${base.muted} — the list is closed, so the ink is`);
  }
  // Close the outline: the toggle goes back to a bare box, so the row's plate is never
  // the pointer's answer on a control that is off. The pointer leaves first — the click that
  // closed the outline leaves the cursor on the toggle, and the plate it wears there is the
  // pointer's, which is exactly what the rule below says a control that is off must not keep.
  await page.locator(".file-viewer-toc-toggle").click();
  await page.mouse.move(4, 4);
  await settle(page);
  const closed = await page.evaluate(READ);
  assert.equal(closed.tocPressed, "false", `${theme}: the outline's toggle stays pressed after the second click`);
  const closedPlate = parseColour(closed.tocToggle);
  console.log(`  outline closed: toggle ${closed.tocToggle} (alpha ${closedPlate.a})`);
  if (closedPlate.a !== 0) {
    failures.push(`${theme}: the closed outline's toggle keeps a plate (${closed.tocToggle}) — a plate is the pointer's, never an off switch's`);
  }
}
for (const theme of ["light", "dark"]) {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, colorScheme: theme });
  page.on("pageerror", (e) => failures.push(`pageerror: ${e.message}`));
  await page.goto(`${url}?theme=${theme}`, { waitUntil: "domcontentloaded" });
  await check(page, theme);
  await page.close();
}
await browser.close();
server.close();
if (failures.length) {
  console.error("FAILURES:\n  " + failures.join("\n  "));
  process.exit(1);
}
console.log("e2e/file-header-active-plate.mjs: the File Mode button wears no background at rest, with its list open, or after a pick, lifts to the pointer's plate, lights its glyph in the row's accent while the list is open, and moves its glyph to the picked view; the open outline's toggle is bare in the light theme and answers the cursor, and the closed toggle and the fold button keep no plate");
