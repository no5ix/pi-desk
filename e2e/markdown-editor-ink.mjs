import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";

/**
 * The colour of a markdown document in the file panel, measured in a browser.
 *
 * `Edit` shows the same document as `Source` and `Preview`, and a reader who
 * switches between them expects the same reading aids: an `inline code` span in
 * the palette's code colour, and a heading carrying its own level's colour — the
 * level is the thing the eye is looking for, in the editor and in the outline
 * beside it. Two things are easy to get wrong and invisible from the source:
 * Monaco tokenizes every markdown heading as the same `keyword.md` token, so the
 * ladder has to be drawn from the text (lib/editor/markdown-headings.ts) and can
 * quietly land on a fence's `#` line; and Monaco styles tokens with rules it
 * injects, which can out-rank the line's own colour.
 *
 * So both are measured: the painted colour of each of the six heading levels, of
 * an inline code span, and of the six outline rows, each against the palette
 * variable it is supposed to wear. The fence's `#` must not join the ladder. The
 * last pass flattens the ladder and expects the check to see one colour.
 *
 * The outline is the reader's switch and **starts closed**, so the check opens it the
 * way a reader does — one click on the toolbar's toggle — before it reads the rows.
 * That click is itself asserted: a toggle that is missing, or a panel that opens the
 * column by itself, is the ladder's other half unreachable, and the six rows below
 * would then be measuring a column nobody can get to.
 */
const out = "test-results/markdown-editor-ink";
await mkdir(out, { recursive: true });
await build({
  entryPoints: ["e2e/markdown-editor-ink.fixture.jsx"],
  bundle: true,
  platform: "browser",
  outfile: `${out}/fixture.js`,
  jsx: "automatic",
  alias: { "@": process.cwd() },
  loader: { ".ttf": "base64", ".woff2": "base64", ".woff": "base64", ".svg": "dataurl" },
  define: { "process.env.NODE_ENV": '"production"' },
  logLevel: "warning",
});
const js = await readFile(`${out}/fixture.js`);
const css = (await Promise.all(["app/globals.css", "app/settings.css", "app/native-theme.css"]
  .map((path) => readFile(path, "utf8")))).map((text) => text.replace(/^@import[^;]*;/gm, "")).join("\n");

const MIME = { ".js": "text/javascript", ".css": "text/css", ".ttf": "font/ttf" };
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
  if (wanted.startsWith("/") && !wanted.includes("..") && wanted.includes(".")) {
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
  res.end(`<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/styles.css"></head>
<body style="margin:0;background:var(--bg)"><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>`);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${server.address().port}/`;

const CODE_GREEN = "rgb(170, 217, 76)";

/** Read the heading colours off the painted lines, the inline code span, and the rows. */
const readInk = () => {
  const toRgb = (value) => {
    const hex = value.trim().replace("#", "");
    const full = hex.length === 3 ? hex.split("").map((c) => c + c).join("") : hex;
    const n = parseInt(full.slice(0, 6), 16);
    return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
  };
  const root = getComputedStyle(document.documentElement);
  const palette = {};
  for (let level = 1; level <= 6; level += 1) {
    palette[String(level)] = toRgb(root.getPropertyValue(`--heading-level-${level}`) || "#000000");
  }
  const line = (level) => {
    const lineEl = document.querySelector(`.view-lines .editor-heading-${level}`);
    if (!lineEl) return null;
    const token = lineEl.querySelector("span") ?? lineEl;
    return getComputedStyle(token).color;
  };
  // Monaco names token classes a build hash, so inline code is found by its text:
  // the span that is a backtick-wrapped run.
  const codeSpans = Array.from(document.querySelectorAll(".view-lines span")).filter((span) =>
    /^`[^`]+`$/.test((span.textContent || "").trim()));
  return {
    palette,
    headings: {
      1: line(1), 2: line(2), 3: line(3), 4: line(4), 5: line(5), 6: line(6),
    },
    headingLines: {
      1: document.querySelectorAll(".view-lines .editor-heading-1").length,
    },
    inlineCode: codeSpans.map((span) => ({
      text: span.textContent ?? "",
      colour: getComputedStyle(span).color,
    })),
    toc: Object.fromEntries(
      Array.from({ length: 6 }, (_, i) => {
        const row = document.querySelector(`.file-toc-row.is-level-${i + 1} .file-toc-text`);
        return [String(i + 1), row ? getComputedStyle(row).color : null];
      }),
    ),
  };
};

const browser = await chromium.launch();
const failures = [];

async function measure(page, label) {
  await page.waitForSelector(".monaco-editor .view-lines", { timeout: 30_000 });
  await page.waitForTimeout(600);
  const ink = await page.evaluate(readInk);
  console.log(label, JSON.stringify(ink, null, 2));
  return ink;
}

/** Open the outline the way a reader does, and say what stopped the check getting there. */
async function openOutline(page) {
  const toggle = page.locator(".file-viewer-toc-toggle");
  if (await toggle.count() !== 1) {
    failures.push(`the toolbar has ${await toggle.count()} outline toggles, expected 1 — the outline has no way in`);
    return;
  }
  const pressed = await toggle.getAttribute("aria-pressed");
  if (pressed !== "false") {
    failures.push(`the outline opens by default (aria-pressed=${pressed}); it is the reader's switch and starts closed`);
    return;
  }
  await toggle.click();
  try {
    await page.waitForSelector(".file-toc-row", { timeout: 10_000 });
  } catch {
    failures.push("the toggle drew no outline rows — the outline's column did not open");
  }
}

{
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, colorScheme: "dark" });
  page.on("pageerror", (e) => failures.push(`pageerror: ${e.message}`));
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".monaco-editor .view-lines", { timeout: 30_000 });
  await openOutline(page);
  const ink = await measure(page, "fixed");

  const painted = Object.entries(ink.headings);
  for (const [level, colour] of painted) {
    if (!colour) {
      failures.push(`level ${level}: no painted heading line — the decoration never reached the view (Monaco styles tokens with rules it injects, and it can out-rank the line's colour)`);
      continue;
    }
    if (colour !== ink.palette[level]) {
      failures.push(`level ${level}: painted ${colour}, the palette's --heading-level-${level} is ${ink.palette[level]}`);
    }
  }
  const distinct = new Set(painted.map(([, c]) => c));
  if (distinct.size < 6) {
    failures.push(`the six levels are not six colours: ${painted.map(([l, c]) => `${l}=${c}`).join(", ")}`);
  }
  if (ink.headingLines["1"] !== 1) {
    failures.push(`the fence's "# a fence line" joined the ladder: ${ink.headingLines["1"]} level-one lines, expected 1`);
  }

  if (!ink.inlineCode.length) {
    failures.push("no inline code token was painted — Monaco does not tokenize inline code the way this check expects");
  } else {
    const wrong = ink.inlineCode.filter((span) => span.colour !== CODE_GREEN);
    if (wrong.length) {
      failures.push(`inline code is not the palette's code colour ${CODE_GREEN}: ${JSON.stringify(wrong)}`);
    }
  }

  for (const [level, colour] of Object.entries(ink.toc)) {
    if (!colour) {
      failures.push(`the outline has no level-${level} row`);
    } else if (colour !== ink.palette[level]) {
      failures.push(`the outline's level-${level} row is ${colour}, not the heading's ${ink.palette[level]}`);
    }
  }
  await page.close();
}

// The check must see a flat ladder.
{
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, colorScheme: "dark" });
  await page.goto(`${url}?unfixed=1`, { waitUntil: "domcontentloaded" });
  const ink = await measure(page, "unfixed");
  const colours = new Set(Object.values(ink.headings).filter(Boolean));
  if (colours.size > 1) {
    failures.push(`the flattened ladder still painted ${colours.size} heading colours: ${JSON.stringify(ink.headings)}`);
  }
  if (ink.inlineCode.some((span) => span.colour === CODE_GREEN)) {
    failures.push(`the flattened pass still paints inline code in the palette's code colour (${JSON.stringify(ink.inlineCode)}) — the check does not measure the colour it is for`);
  }
  await page.close();
}

await browser.close();
server.close();

if (failures.length) {
  console.error("FAILURES:\n  " + failures.join("\n  "));
  process.exit(1);
}
console.log("e2e/markdown-editor-ink.mjs: the editor paints the six heading levels and inline code in the palette, the fence's # stays out of the ladder, and the outline repeats the same colours");
