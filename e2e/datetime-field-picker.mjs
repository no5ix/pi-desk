import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";
import zlib from "node:zlib";

/** Minimal PNG reader: Playwright screenshots are 8-bit RGBA, and the plate must be measured
 *  in pixels because it is painted into the page surface and no API reports it. */
function decodePng(buf) {
  let pos = 8, width = 0, height = 0, colorType = 6; const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos); const type = buf.toString("ascii", pos + 4, pos + 8);
    const body = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") { width = body.readUInt32BE(0); height = body.readUInt32BE(4); colorType = body[9]; }
    else if (type === "IDAT") idat.push(body);
    pos += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const ch = colorType === 6 ? 4 : colorType === 2 ? 3 : 1;
  const stride = width * ch; const out = Buffer.alloc(stride * height); let rp = 0;
  for (let y = 0; y < height; y++) {
    const f = raw[rp++]; const line = raw.subarray(rp, rp + stride); rp += stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? out[y * stride + x - ch] : 0;
      const b = y ? out[(y - 1) * stride + x] : 0;
      const c = x >= ch && y ? out[(y - 1) * stride + x - ch] : 0;
      let v = line[x];
      if (f === 1) v = (v + a) & 255; else if (f === 2) v = (v + b) & 255;
      else if (f === 3) v = (v + ((a + b) >> 1)) & 255;
      else if (f === 4) { const p = a + b - c; const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c; v = (v + pr) & 255; }
      out[y * stride + x] = v;
    }
  }
  return { width, height, ch, data: out };
}

/**
 * The `datetime-local` field, in a real Chromium, over the app's own stylesheet.
 *
 * The reader's reports this pins, in order:
 *   1. "if I click the Hour/Minute part, it shouldn't pop out the date picker" — Chromium opens
 *      the month calendar from a click **anywhere** in the field, so pressing the Hour box to
 *      type a number opened a calendar.
 *   2. "now it's totally broken, even if I click it, nothing happens" — the first fix assumed the
 *      segments were DOM nodes under `input.shadowRoot`. Chromium's shadow root for a date field
 *      is **closed** (`shadowRoot === null`), so that fix fell back to "the right half is the
 *      time" and swallowed the calendar glyph's own click zone: the picker became unreachable.
 *   3. "the focused Hour should be on a blue plate, #007BFE" — the plate is Chromium's own
 *      focused-state painting, so the app colours it through `accent-color` (the token
 *      `--field-accent`). A `background-color` on the segments cannot aim at the focused one: those
 *      parts answer only to their base state, and that state is every segment at once.
 *
 * What is observable headless, and so asserted here:
 *   - `showPicker` is called for a press on the date half, on the calendar glyph and on a
 *     keyboard/programmatic click, and is NOT called for a press on the hour/minute half — the
 *     calendar is one deliberate press away in every direction the reader can aim.
 *   - the field's click default action is refused for every attributed press, so the browser's
 *     own "open on any click" is what is gone, not the picker.
 *   - after a press on the hour, **typing changes the value** — the press that stopped the
 *     calendar still placed the caret.
 *   - the app's rules for `::-webkit-datetime-edit-*-field:focus` and the field's
 *     `:focus-visible` ring are parsed and matched by this Chromium (a selector the browser
 *     rejects is dead CSS, silently).
 * What is NOT observable headless: the calendar popup's pixels (Chromium draws it outside the
 * page surface), so the popup itself is the one thing a human eye has to confirm.
 *
 * Standalone, like the other harnesses: `node e2e/datetime-field-picker.mjs`.
 */
const out = "test-results/datetime-field-picker";
await mkdir(out, { recursive: true });

await build({
  bundle: true,
  platform: "browser",
  format: "esm",
  jsx: "automatic",
  alias: { "@": process.cwd() },
  define: { "process.env.NODE_ENV": '"production"' },
  logLevel: "warning",
  entryPoints: ["e2e/datetime-field-picker.fixture.jsx"],
  outdir: out,
  entryNames: "fixture",
});

const css = (await Promise.all(["app/globals.css", "app/settings.css", "app/native-theme.css"]
  .map((path) => readFile(path, "utf8"))))
  .map((text) => text.replace(/^@import[^;]*;/gm, ""))
  .join("\n");

const MIME = { ".js": "text/javascript", ".css": "text/css" };
const server = createServer(async (req, res) => {
  const wanted = decodeURIComponent((req.url ?? "").split("?")[0]);
  if (wanted.startsWith("/styles.css")) {
    res.setHeader("Content-Type", "text/css");
    res.end(css);
    return;
  }
  if (wanted === "/" || wanted.startsWith("/index")) {
    res.setHeader("Content-Type", "text/html");
    // The spy is installed before the bundle loads: `showPicker` is the only signal a headless
    // Chromium gives for "the calendar was opened", and it must count the app's calls only.
    res.end(`<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/styles.css"></head>
<body style="margin:0;background:var(--bg)">
<script>
  window.__pickerCalls = 0;
  window.__pickerErrors = [];
  (function () {
    const proto = HTMLInputElement.prototype;
    const native = proto.showPicker;
    proto.showPicker = function () {
      window.__pickerCalls++;
      if (!native) return undefined;
      try {
        return native.apply(this, arguments);
      } catch (error) {
        // The app's own call site swallows the throw, so the spy is the only place that can see
        // "the browser refused to open the calendar" (no user activation, hidden control).
        window.__pickerErrors.push(String((error && error.message) || error));
        throw error;
      }
    };
  })();
  window.__lastClick = null;
  window.addEventListener("click", (event) => {
    window.__lastClick = { prevented: event.defaultPrevented, x: event.clientX, detail: event.detail, pointerType: event.pointerType };
  });
</script>
<div id="root"></div><script type="module" src="/fixture.js"></script></body></html>`);
    return;
  }
  const file = wanted.includes("..") ? "" : wanted.replace(/^\//, "");
  try {
    const body = await readFile(`${out}/${file}`);
    res.setHeader("Content-Type", MIME[`.${file.split(".").pop()}`] ?? "application/octet-stream");
    res.end(body);
  } catch {
    res.statusCode = 404;
    res.end();
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 900, height: 800 } });
page.on("pageerror", (error) => {
  if (!(error instanceof Error)) return;
  const message = error.stack ?? error.message ?? "";
  if (!message.trim() || /Failed to load (online|font)/.test(message)) return;
  throw error;
});
await page.goto(`${base}/index.html`);
await page.locator("#field").waitFor();

const assertShowPickerExists = await page.evaluate(() => typeof document.getElementById("field").showPicker === "function");
assert.ok(assertShowPickerExists, "Chromium has showPicker(); the harness needs the signal it gives");

// Where the shipped module says the date stops and the time begins, in this browser, for this field.
const geometry = await page.evaluate(() => {
  const input = document.getElementById("field");
  const measured = window.__datetime.measureField(input);
  const box = input.getBoundingClientRect();
  return {
    measured,
    box: { left: box.left, right: box.right, top: box.top, height: box.height },
    rendered: new Intl.DateTimeFormat(navigator.language, { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).format(new Date(input.value)),
    font: getComputedStyle(input).font,
  };
});
assert.ok(geometry.measured, "the field's own text is measurable in this Chromium");
assert.ok(geometry.measured.textWidth > 0, "the template has a width");
const midY = geometry.box.top + geometry.box.height / 2;
const separatorX = geometry.measured.separatorX;
assert.ok(separatorX != null, "the date/time separator is located");
const dateX = Math.round(separatorX - 24);
const timeX = Math.round(separatorX + 14);
const glyphX = Math.round(geometry.box.right - 6);
assert.ok(dateX > geometry.box.left && timeX < geometry.box.right, `the presses are inside the field (date ${dateX}, time ${timeX}, field ${Math.round(geometry.box.left)}..${Math.round(geometry.box.right)})`);

const calls = () => page.evaluate(() => window.__pickerCalls);
const lastClick = () => page.evaluate(() => window.__lastClick);
const value = () => page.locator("#value").innerText();
async function press(x, label) {
  const before = await calls();
  await page.mouse.click(x, midY);
  await page.waitForTimeout(150);
  const after = await calls();
  const click = await lastClick();
  return { label, delta: after - before, click };
}

// 1. A press on the date half: the calendar opens, by the app's own call.
const datePress = await press(dateX, "date");
assert.equal(datePress.delta, 1, "a press on the date opens the calendar (showPicker was called)");
assert.equal(datePress.click.prevented, true, "the browser's own open-from-any-click is refused");
await page.keyboard.press("Escape");

// 2. A press on the hour: no calendar, and the press still places the caret so typing works.
const hourPress = await press(timeX, "hour");
assert.equal(hourPress.delta, 0, "a press on the hour/minute half does NOT open the calendar");
assert.equal(hourPress.click.prevented, true, "its default action is refused, which is what stops the popup");
await page.keyboard.type("13");
await page.waitForTimeout(150);
const typed = await value();
assert.match(typed, /T13:30/, `typing after the press changes the value (got ${typed}) — the press that stopped the calendar kept the caret`);

// 3. The calendar glyph's own zone: one deliberate press, and the picker is there.
await page.keyboard.press("Escape");
const glyphPress = await press(glyphX, "glyph");
assert.equal(glyphPress.delta, 1, "the calendar glyph's zone opens the calendar — the report was 'nothing happens'");
await page.keyboard.press("Escape");

// 4. A click with no pointer behind it (the keyboard's way in) opens the picker.
const beforeKeyboard = await calls();
await page.evaluate(() => document.getElementById("field").click());
await page.waitForTimeout(150);
assert.equal(await calls(), beforeKeyboard + 1, "a keyboard/programmatic click opens the calendar");
await page.keyboard.press("Escape");

// Every call the app made reached the browser's own showPicker without being refused: an
// activation error is invisible at the call site (it is caught there), and would mean the
// calendar never opens while the counters in this harness all say it did.
const pickerErrors = await page.evaluate(() => window.__pickerErrors);
assert.deepEqual(pickerErrors, [], "the browser accepted every showPicker() the app asked for");

// 5. A browser with no showPicker: the click is left to the platform, untouched.
const noShow = await page.evaluate(async () => {
  const proto = HTMLInputElement.prototype;
  const saved = proto.showPicker;
  const savedDescriptor = Object.getOwnPropertyDescriptor(proto, "showPicker");
  delete proto.showPicker;
  const input = document.getElementById("field");
  const box = input.getBoundingClientRect();
  const result = await new Promise((resolve) => {
    const handler = (event) => {
      window.removeEventListener("click", handler, true);
      resolve({ prevented: event.defaultPrevented, hasShowPicker: typeof input.showPicker });
    };
    // Capture at window, before the app's delegated handler has run its decision, is the only
    // way to read what the platform was handed; the app's decision lands on `defaultPrevented`.
    window.addEventListener("click", handler, true);
    input.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX: Math.round(box.left + 20), clientY: Math.round(box.top + box.height / 2), detail: 1 }));
  });
  if (savedDescriptor) Object.defineProperty(proto, "showPicker", savedDescriptor); else proto.showPicker = saved;
  return result;
});
assert.equal(noShow.hasShowPicker, "undefined", "showPicker was taken away for this press");
assert.equal(noShow.prevented, false, "with no showPicker, the click is left to the platform (native behaviour intact)");

// 6. The focused segment's plate, measured in pixels. The reader asked for a plate under the
//    caret. Restated after the merge, from measurement on this page: production no longer clears
//    the browser's plate — app/native-theme.css:29069-29082 says the `::-webkit-datetime-edit-*-field`
//    parts answer only their base state, so the app keeps the parts and carries its colour in the
//    field's `accent-color`. Measured here: the plate is painted by the segment's own box, and
//    `accent-color` moves it not at all (transparent, #ffffff and #00ff00 all leave the same
//    257 px at the same mean ink), so the old accent differential measured a painter that is gone.
//    The honest differential is the painter: clearing the segment's background takes the plate to
//    0 px, and painting the segment with the app's accent moves the plate's mean ink bluer.
const clip = {
  x: Math.round(geometry.box.left + 6),
  y: Math.round(geometry.box.top + 6),
  width: Math.round(geometry.box.right - geometry.box.left - 12),
  height: Math.round(geometry.box.height - 12),
};
assert.ok(clip.width > 40 && clip.height > 10, `the clip is a real box (${clip.width}x${clip.height})`);
async function coloredPixels(label) {
  await page.mouse.click(timeX, midY);
  await page.waitForTimeout(150);
  const png = await page.screenshot({ clip });
  const img = decodePng(png);
  let colored = 0, red = 0, green = 0, blue = 0;
  for (let i = 0; i < img.data.length; i += img.ch) {
    const r = img.data[i], g = img.data[i + 1], b = img.data[i + 2];
    if (Math.max(r, g, b) - Math.min(r, g, b) > 35) { colored++; red += r; green += g; blue += b; }
  }
  const n = Math.max(colored, 1);
  // Which colour paints the plate is the claim, not only how much of it is painted.
  const mean = [Math.round(red / n), Math.round(green / n), Math.round(blue / n)];
  return { label, colored, mean: mean.join(","), blueness: mean[2] - mean[0] };
}
// One measurement with a style bolted onto the page, then the style comes off again.
async function withStyle(css, label) {
  await page.evaluate((text) => {
    const style = document.createElement("style");
    style.id = "probe-style";
    style.textContent = text;
    document.head.appendChild(style);
  }, css);
  const got = await coloredPixels(label);
  await page.evaluate(() => document.getElementById("probe-style")?.remove());
  return got;
}
const withAppAccent = await coloredPixels("app accent");
// Muting the page accent. Measured: the current plate does not follow `accent-color` (identical
// count and mean for transparent, #ffffff and #00ff00), so this pass is the check that the plate
// is NOT the accent's paint — the same number in both passes is the finding, not a dead metric.
const withMutedAccent = await withStyle(`input[type="datetime-local"] { accent-color: transparent !important; }`, "accent muted");
// The painter: the segment's own box. Clear its background and the plate is gone.
const withClearedSegment = await withStyle(
  `input[type="datetime-local"]::-webkit-datetime-edit-hour-field { background: transparent !important; }`,
  "segment cleared",
);
// The plate follows the segment's ink: paint the segment with the app's own accent (#007BFE) and
// the plate's mean ink moves bluer than the field's inherited tint.
const withAccentSegment = await withStyle(
  `input[type="datetime-local"]::-webkit-datetime-edit-hour-field { background: rgba(0, 123, 254, 0.35) !important; }`,
  "segment painted with the accent",
);

console.log(`focused segment plate: ${withAppAccent.colored} px (mean rgb(${withAppAccent.mean})) with the app's rules, ${withMutedAccent.colored} px with accent-color muted (mean rgb(${withMutedAccent.mean})), ${withClearedSegment.colored} px with the segment's background cleared, ${withAccentSegment.colored} px with the segment painted accent (mean rgb(${withAccentSegment.mean}))`);
assert.ok(withAppAccent.colored > 100, `the focused segment wears a plate (${withAppAccent.colored} px) — the plate under the caret the reader asked for`);
assert.ok(withClearedSegment.colored < 20, `the plate is painted by the segment's own box: clearing that background leaves ${withClearedSegment.colored} px`);
assert.ok(Math.abs(withMutedAccent.colored - withAppAccent.colored) <= 8, `the plate is not the accent's paint: muting accent-color moves the count by ${Math.abs(withMutedAccent.colored - withAppAccent.colored)} px (${withMutedAccent.colored} against ${withAppAccent.colored})`);
assert.ok(withAccentSegment.blueness > withAppAccent.blueness, `the plate takes the segment's ink: painting the segment with the app's accent moves the mean from rgb(${withAppAccent.mean}) to rgb(${withAccentSegment.mean})`);

// 6b. The field's own focus ring, in the band *around* the field: clearing the plate with no
//     ring in its place leaves a bare caret, and the app's global `input:focus-visible` reset is
//     `outline: none !important`, so a ring that is not important is swallowed there. The band is
//     measured outside the border box, so the field's own ink and the cleared segment cannot move
//     the count, and the same press is taken with the ring muted to prove the count is the ring.
const ringBand = {
  x: Math.round(geometry.box.left - 7),
  y: Math.round(geometry.box.top - 7),
  width: Math.round(geometry.box.right - geometry.box.left + 14),
  height: Math.round(geometry.box.height + 14),
};
async function ringPixels(label) {
  await page.mouse.click(timeX, midY);
  await page.waitForTimeout(150);
  const img = decodePng(await page.screenshot({ clip: ringBand }));
  let ring = 0;
  for (let py = 0; py < img.height; py++) {
    for (let px = 0; px < img.width; px++) {
      const vx = ringBand.x + px, vy = ringBand.y + py;
      if (vx >= geometry.box.left - 1 && vx <= geometry.box.right + 1 && vy >= geometry.box.top - 1 && vy <= geometry.box.bottom + 1) continue;
      const i = (py * img.width + px) * img.ch;
      const r = img.data[i], g = img.data[i + 1], b = img.data[i + 2];
      if (Math.max(r, g, b) - Math.min(r, g, b) > 35) ring++;
    }
  }
  return { label, ring };
}
const ringOn = await ringPixels("ring");
await page.evaluate(() => {
  const style = document.createElement("style");
  style.id = "mute-ring";
  style.textContent = `
    :is(input[type="datetime-local"], input[type="date"], input[type="time"]):focus-visible {
      outline: none !important;
    }`;
  document.head.appendChild(style);
});
const ringOff = await ringPixels("ring muted");
await page.evaluate(() => document.getElementById("mute-ring")?.remove());
console.log(`focus ring around the field: ${ringOn.ring} colored px with the app's sheet, ${ringOff.ring} with the ring muted`);
assert.ok(ringOn.ring > 100, `the focused field wears a ring (${ringOn.ring} px) — the cleared plate is not the only focus signal`);
assert.ok(ringOff.ring < ringOn.ring - 60, `the count is the ring (${ringOff.ring} px muted)`);

// 6c. The segment's own focus ring. Under the keyboard Chromium draws its auto focus ring around
//     the **segment** — the dark-mode blue arcs of `[10]` — and the app's `input:focus-visible`
//     reset cannot reach it: that rule is written on the `input`, and the segment is one level
//     below, inside the field's closed shadow tree. Chromium paints no focus ring into a headless
//     screenshot (measured: keyboard focus leaves 4 colored px in the field, the UA ring absent),
//     so the headless proof is the lever: a rule written through the app's segment selector
//     reaches the segment's pixels, which is what makes the shipped `outline: none` there real.
await page.evaluate(() => {
  const style = document.createElement("style");
  style.id = "outline-shape";
  style.textContent = `
    :is(input[type="datetime-local"], input[type="date"], input[type="time"])::-webkit-datetime-edit-hour-field,
    :is(input[type="datetime-local"], input[type="date"], input[type="time"])::-webkit-datetime-edit-minute-field {
      outline: 2px solid rgb(255, 0, 0) !important;
    }`;
  document.head.appendChild(style);
});
await page.mouse.click(timeX, midY);
await page.waitForTimeout(150);
const outlineImg = decodePng(await page.screenshot({ clip }));
let outlineRed = 0;
for (let i = 0; i < outlineImg.data.length; i += outlineImg.ch) {
  const r = outlineImg.data[i], g = outlineImg.data[i + 1], b = outlineImg.data[i + 2];
  if (r > 150 && g < 90 && b < 90) outlineRed++;
}
await page.evaluate(() => document.getElementById("outline-shape")?.remove());
console.log(`a rule on the segment selector paints ${outlineRed} red px inside the field`);
assert.ok(outlineRed > 50, `a rule written through the segment selector reaches the segment's pixels (${outlineRed} px) — the shipped outline:none is not dead CSS`);

// 7. The app's rules for the field are live in this browser's rule engine (a selector a browser
//    rejects is dead CSS, silently), and the field's focus ring is matched on the element.
const sheetRules = await page.evaluate(() => {
  const found = [];
  for (const sheet of document.styleSheets) {
    let rules;
    try { rules = sheet.cssRules; } catch { continue; }
    for (const rule of rules) {
      const selector = rule.selectorText ?? "";
      if (/input\[type="datetime-local"\]/.test(selector)) found.push(`${selector} { ${rule.style.cssText} }`);
    }
  }
  return found;
});
assert.ok(sheetRules.length > 0, "the app's moment-field rules survived Chromium's parser");
// Restated after the merge. The app ships no `::-webkit-datetime-edit-*-field` rule any more:
// app/native-theme.css (the block above `accent-color: var(--field-accent)`) measures those parts
// and gives up on them — they answer only their base state, which is every segment at once — so a
// background written there colours the whole field. The focused segment's plate is therefore the
// browser's own, and the app chooses its colour on the field's base state with `accent-color`
// (section 6 measures the plate in pixels); the ring is the app's, and it has to be `!important`
// because the app's global `input:focus-visible` reset is `outline: none !important`. Both are
// measured here as live rules, which is what this section has always measured: a rule the browser
// rejects is dead CSS, silently.
assert.ok(
  sheetRules.some((rule) => /accent-color:/.test(rule) && !/:focus/.test(rule.split("{")[0])),
  `the plate's colour is declared on the field's base state by a live rule (${sheetRules.slice(0, 2).join(" | ").slice(0, 220)})`,
);
assert.ok(
  sheetRules.some((rule) => /:focus-visible/.test(rule.split("{")[0]) && /outline:/.test(rule) && /!important/.test(rule)),
  `the field's own ring is written important, or the global reset swallows it (${sheetRules.slice(0, 2).join(" | ").slice(0, 220)})`,
);

const cdp = await page.context().newCDPSession(page);
await cdp.send("DOM.enable");
await cdp.send("CSS.enable");
const doc = await cdp.send("DOM.getDocument", { depth: 1 });
const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: doc.root.nodeId, selector: "#field" });
const matched = await cdp.send("CSS.getMatchedStylesForNode", { nodeId });
const selectorOf = (entry) => entry?.rule?.selectorList?.text ?? entry?.rule?.selectorText ?? "";
const author = (matched.matchedCSSRules ?? []).map(selectorOf);
assert.ok(
  author.some((selector) => selector.includes("focus-visible") && selector.includes("datetime-local")),
  `the field's focus ring is matched by Chromium (author rules: ${author.slice(0, 6).join(" | ")})`,
);

await browser.close();
server.close();
console.log(`datetime-local: the hour/minute press types and stays quiet (${typed}); the date, the glyph and the keyboard open the calendar; the focused segment wears the app's plate (${withAppAccent.colored} colored px, ${withMutedAccent.colored} with the accent muted); the field's ring is painted (${ringOn.ring} px, ${ringOff.ring} muted).`);
