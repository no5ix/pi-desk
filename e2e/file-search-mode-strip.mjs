import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";

/**
 * The file list's "Names / Content" strip: shorter than the field it switches, and
 * centred over it.
 *
 * The strip took the panel header's control height (`--panel-header-control-h`, 24px,
 * 36px on a thumb) and sat flush left. It is not a header row: it is a choice floating
 * above a box that spans the panel, so the pair was taller than that box and its first
 * segment lined up with the field's leading edge, which reads as a label of one segment.
 * It now carries its own height (20px / 28px) and centres its two segments.
 *
 * Measured in a real browser from the live component, in both pointer classes and both
 * palettes, with the seam, the outside corners and the lit plate checked so the shorter
 * box did not turn the pair into two pills.
 */
const out = "test-results/file-search-mode-strip";
await mkdir(out, { recursive: true });
await build({
  bundle: true,
  platform: "browser",
  format: "iife",
  jsx: "automatic",
  alias: { "@": process.cwd() },
  define: { "process.env.NODE_ENV": '"production"' },
  loader: { ".svg": "dataurl", ".ttf": "base64", ".woff2": "base64", ".woff": "base64" },
  entryPoints: ["e2e/file-search-mode-strip.fixture.jsx"],
  outfile: `${out}/fixture.js`,
  logLevel: "warning",
});

const css = (await Promise.all(["app/globals.css", "app/settings.css", "app/native-theme.css"]
  .map((path) => readFile(path, "utf8"))))
  .map((text) => text.replace(/^@import[^;]*;/gm, ""))
  .join("\n");
const bundle = await readFile(`${out}/fixture.js`);

const server = createServer((req, res) => {
  const asked = new URL(req.url, "http://127.0.0.1");
  if (asked.pathname.startsWith("/fixture.js")) {
    res.setHeader("Content-Type", "text/javascript");
    res.end(bundle);
    return;
  }
  if (asked.pathname.startsWith("/styles.css")) {
    res.setHeader("Content-Type", "text/css");
    res.end(css);
    return;
  }
  // The palette is decided in the served HTML: the strip's light-theme rules are keyed on
  // `html:not(.dark)`, and a root class flipped after the tree mounted left the measured
  // shadow of the other palette on screen.
  const dark = asked.searchParams.get("theme") !== "light";
  res.setHeader("Content-Type", "text/html");
  res.end(`<!doctype html><html${dark ? ' class="dark"' : ""}><head><meta charset="utf-8">
<link rel="stylesheet" href="/styles.css"></head>
<body style="margin:0;background:var(--bg)"><div id="root"></div>
<script src="/fixture.js"></script></body></html>`);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;

/** The strip's box, the two segments' boxes, the field's box, and the strip's corners. */
const measure = () => {
  const rect = (node) => {
    const box = node.getBoundingClientRect();
    return { x: box.x, y: box.y, width: box.width, height: box.height, right: box.right, bottom: box.bottom };
  };
  const strip = document.querySelector(".file-search-mode");
  const buttons = [...document.querySelectorAll(".file-search-mode-button")];
  // The search that is on rides under the strip: the names field in Names, the
  // content panel's "Search in files" field in Content — the same box in both.
  const field = document.querySelector(".file-search-input") ?? document.querySelector(".workspace-search-input");
  const style = (node) => getComputedStyle(node);
  const first = style(buttons[0]);
  const last = style(buttons[buttons.length - 1]);
  const boxes = buttons.map(rect);
  const left = Math.min(...boxes.map((box) => box.x));
  const right = Math.max(...boxes.map((box) => box.right));
  const stripBox = rect(strip);
  return {
    coarse: window.matchMedia("(pointer: coarse)").matches,
    dark: document.documentElement.classList.contains("dark"),
    strip: stripBox,
    buttons: boxes,
    field: field ? rect(field) : null,
    justify: style(strip).justifyContent,
    gap: style(strip).columnGap,
    // The pair's own box, against the strip's content box.
    pairCenter: (left + right) / 2,
    stripCenter: stripBox.x + stripBox.width / 2,
    leftInset: left - stripBox.x,
    rightInset: stripBox.right - right,
    radii: {
      firstLeading: parseFloat(first.borderTopLeftRadius),
      firstTrailing: parseFloat(first.borderTopRightRadius),
      lastLeading: parseFloat(last.borderBottomLeftRadius),
      lastTrailing: parseFloat(last.borderBottomRightRadius),
    },
  };
};

const browser = await chromium.launch();
const results = [];
try {
  for (const { name: pointer, coarse } of [{ name: "pointer", coarse: false }, { name: "thumb", coarse: true }]) {
    for (const { name: theme, dark } of [{ name: "dark", dark: true }, { name: "light", dark: false }]) {
      const name = `${pointer} / ${theme}`;
      const page = await browser.newPage({
        viewport: { width: 900, height: 700 },
        hasTouch: coarse,
        isMobile: coarse,
        deviceScaleFactor: coarse ? 3 : 2,
      });
      const consoleErrors = [];
      page.on("pageerror", (error) => consoleErrors.push(String(error)));
      await page.goto(`${base}/?theme=${dark ? "dark" : "light"}`);
      await page.waitForSelector(".file-search-mode-button", { timeout: 15000 });
      const seen = await page.evaluate(measure);
      results.push({ name, ...seen });

      const expected = coarse ? 28 : 20;
      assert.equal(seen.coarse, coarse, `${name}: the pointer class is the one asked for`);
      assert.equal(seen.dark, dark, `${name}: the palette is the one asked for`);
      assert.equal(seen.justify, "center", `${name}: the strip centres its segments`);
      assert.equal(seen.strip.height, expected, `${name}: the strip row is ${expected}px`);
      for (const [index, box] of seen.buttons.entries()) {
        assert.equal(box.height, expected, `${name}: segment ${index} is ${expected}px tall`);
      }
      // Shorter than the box it switches, which is the panel header's control height.
      assert.ok(seen.field,
        `${name}: the search that is on has a field under the strip`);
      assert.ok(seen.strip.height < seen.field.height,
        `${name}: the strip (${seen.strip.height}px) is shorter than the field (${seen.field.height}px)`);
      // Centred: the pair's centre is the strip's centre, and it is off both edges.
      assert.ok(Math.abs(seen.pairCenter - seen.stripCenter) <= 1,
        `${name}: the pair is centred (${seen.pairCenter} vs ${seen.stripCenter})`);
      assert.ok(seen.leftInset > 8 && seen.rightInset > 8,
        `${name}: the pair floats, not flush (${seen.leftInset}/${seen.rightInset})`);
      assert.ok(Math.abs(seen.leftInset - seen.rightInset) <= 1,
        `${name}: the insets match (${seen.leftInset}/${seen.rightInset})`);
      // One control with a shared edge: only the two outside corners round, and the
      // corner follows the shorter box instead of reading as a pill.
      assert.equal(seen.gap, "0px", `${name}: the segments share an edge`);
      assert.ok(seen.radii.firstLeading > 0 && seen.radii.lastTrailing > 0,
        `${name}: the outside corners round: ${JSON.stringify(seen.radii)}`);
      assert.equal(seen.radii.firstTrailing, 0, `${name}: the seam stays square (top)`);
      assert.equal(seen.radii.lastLeading, 0, `${name}: the seam stays square (bottom)`);
      assert.ok(seen.radii.firstLeading <= 6, `${name}: the corner fits the shorter box`);

      // The lit segment keeps its plate at the new height: the label is not cut, the plate
      // is visible, and the light theme stays the flat row it is today (no elevation).
      const lit = await page.evaluate(() => {
        const button = document.querySelector(".file-search-mode-button.is-active");
        const style = getComputedStyle(button);
        return {
          text: button.innerText.trim(),
          height: button.getBoundingClientRect().height,
          scroll: button.scrollHeight,
          background: style.backgroundColor,
          shadow: style.boxShadow,
          weight: Number(style.fontWeight),
        };
      });
      assert.ok(lit.scroll <= Math.ceil(lit.height), `${name}: the lit label fits its ${expected}px box (${lit.scroll})`);
      assert.ok(["Names", "Content", "文件名", "内容"].includes(lit.text), `${name}: the lit segment reads: ${lit.text}`);
      assert.notEqual(lit.background, "rgba(0, 0, 0, 0)", `${name}: the lit segment paints a plate`);
      assert.ok(lit.weight >= 600, `${name}: the lit segment carries the weight (${lit.weight})`);
      if (dark) assert.notEqual(lit.shadow, "none", `${name}: the dark strip raises the lit plate`);
      else assert.equal(lit.shadow, "none", `${name}: the light strip stays a flat row`);

      // Switching modes keeps the same geometry.
      await page.click(".file-search-mode-content");
      await page.waitForTimeout(60);
      const content = await page.evaluate(measure);
      assert.equal(content.strip.height, expected, `${name}: the strip keeps its height in Content`);
      // The content panel is the shell's (`components/WorkspaceSearchPanel.tsx`), which this
      // fixture does not mount; the strip's own geometry is what has to survive the switch.
      assert.ok(Math.abs(content.pairCenter - content.stripCenter) <= 1, `${name}: centred in Content too`);
      assert.ok(consoleErrors.length === 0, `${name}: no page errors: ${consoleErrors.join("\n")}`);
      await page.close();
    }
  }
} finally {
  await browser.close();
  server.close();
}

console.log("file-search-mode strip:");
for (const row of results) {
  console.log(`  ${row.name}: strip ${row.strip.height}px in a ${row.field.height}px field, `
    + `centred (${row.pairCenter.toFixed(1)} / ${row.stripCenter.toFixed(1)}), `
    + `insets ${row.leftInset.toFixed(1)}/${row.rightInset.toFixed(1)}, corners ${JSON.stringify(row.radii)}`);
}
