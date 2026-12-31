import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";

/**
 * The Ayu Monokai theme, measured in a browser.
 *
 * The palette reaches the screen through three mechanisms: CSS custom
 * properties for the app chrome and the Markdown preview, a Prism stylesheet
 * object for the source view and a fenced block in a reply, and a Monaco theme
 * generated from `vendor/ayu-monokai/Ayu Monokai-color-theme.json` for editing.
 * A unit test can prove the declarations name the palette; only a browser says
 * what ink a construct ends up in. So this harness mounts the real file panel
 * (e2e/ayu-theme.fixture.jsx) over the real stylesheets and reads
 * `getComputedStyle`.
 *
 * Prism's token spans in the file panel carry no token class — react-syntax-
 * highlighter applies the stylesheet inline and removes the class names it has
 * styles for — so a token is found by the text it paints, and its ink is read
 * from the page. That is the mapping under test: the word `bold` in Markdown,
 * `const` in TypeScript, a key in JSON, `<section>` in HTML, the same words a
 * person reads.
 *
 * What is measured:
 *  - Markdown element by element in preview: every heading level on the heading
 *    ink with the hierarchy in weight and a rule under the levels that open a
 *    section, **bold** on the keyword, *italic* in the default ink, links on the
 *    type colour, `code` on the string, quotations on the comment tone, list
 *    markers, table heads and nested rails on the palette's own marks, a checked
 *    task on the string, raw HTML on the document ink;
 *  - the same document in the source view, where Prism's markdown grammar paints
 *    the markup through the same roles, and a bare URL on the muted ink;
 *  - fenced code in the Markdown and the same languages as their own files
 *    (TypeScript, JSON, CSS, HTML) on the same role colours, on the editor's
 *    page, not a panel of their own;
 *  - Monaco: the generated theme's ink on canvas, the page behind it the
 *    palette's page, the gutter the palette's gutter; and the same for a JSON
 *    file, a language Monaco has no tokenizer for, where the app's own grammar
 *    has to paint the key, the value and the constant in the palette's roles;
 *  - a comparison tab: the pair's patch, its added and removed rows in the
 *    palette's diff inks, its caption naming both files, and no editor;
 *  - the light theme's derived ink, so the palette is a set of tokens and not a
 *    dark-only stylesheet.
 *
 * Screenshots of every case go to test-results/e2e-theme for the human pass.
 */
const out = "test-results/ayu-theme";
const shots = "test-results/e2e-theme";
await mkdir(out, { recursive: true });
await mkdir(shots, { recursive: true });

await build({
  bundle: true,
  platform: "browser",
  format: "esm",
  jsx: "automatic",
  alias: { "@": process.cwd() },
  define: { "process.env.NODE_ENV": '"production"' },
  loader: { ".ttf": "base64", ".woff2": "base64", ".woff": "base64", ".svg": "dataurl" },
  logLevel: "warning",
  entryPoints: ["e2e/ayu-theme.fixture.jsx"],
  outdir: out,
  entryNames: "fixture",
  // Monaco's worker is reached through `new URL(..., import.meta.url)`, which
  // esbuild emits as a chunk beside the bundle; serving the whole output
  // directory is what lets the editor start with its language services.
  chunkNames: "chunks/[name]-[hash]",
  assetNames: "assets/[name]-[hash]",
});

// The app asks for its worker with `new URL("./editor-worker.js", import.meta.url)`,
// and webpack/Turbopack emit that as a *bundled* worker. esbuild copies the named
// file verbatim, and its bare `monaco-editor/esm/...` import resolves in nobody's
// browser — so the harness bundles the same entry and answers the app's own
// request with it. The file panel's Diff tab computes its diff in that worker:
// without it the computation never answers here, and the compare checks below see
// a widget with lines and no change. The fixture never defines Monaco's worker
// environment itself — the app installs it, and that is the rule under test.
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

/* The palette, as a browser reports the hex values. */
const FG = "rgb(191, 189, 182)";
const KEYWORD = "rgb(255, 143, 64)";
const STRING = "rgb(170, 217, 76)";
const CONSTANT = "rgb(210, 166, 255)";
const FUNCTION = "rgb(255, 180, 84)";
const TYPE = "rgb(89, 194, 255)";
const PROPERTY = "rgb(240, 113, 120)";
/* The operator's warm tone and punctuation's faded ink, as the palette names them. */
const OPERATOR = "rgb(242, 150, 104)";
const PUNCTUATION = "rgba(191, 189, 182, 0.7)";
/* #ACB6BF8C, as a browser reports it. */
const COMMENT = "rgba(172, 182, 191, 0.55)";
const PAGE = "rgb(11, 14, 20)";
const GUIDE = "rgba(108, 115, 128, 0.2)";
const LIGHT_PAGE = "rgb(255, 255, 255)";
/* The file panel's own paper. The file-viewer scope remaps `--bg` to the editor's page
 * (app/native-theme.css:11236, 11466-11477), so a tab's content card, its code fence
 * (`--code-surface: var(--editor-bg)`) and the editor host all paint `--editor-bg`: #1e1e1e in
 * the dark block (2428) and #f4f4f7 in the light one (2032). `PAGE`/`LIGHT_PAGE` stay the chat
 * page's ink, which is a different token and still measures there. */
const PANEL = "rgb(30, 30, 30)";
const LIGHT_PANEL = "rgb(244, 244, 247)";
/* The comparison pane is Monaco's diff editor, so its washes are the theme's
 * own diff tokens: the generated Ayu Monokai palette's inserted and removed
 * line backgrounds (`diffEditor.insertedLineBackground` / `removedLineBackground`
 * in `lib/editor/ayu-monokai.ts`), as a browser reports them. */
const MONACO_DIFF_INSERTED = "rgba(127, 217, 98, 0.12)"; // #7fd9621f, the vendored theme's inserted wash
const MONACO_DIFF_REMOVED = "rgba(242, 109, 120, 0.12)"; // #f26d781f, the vendored theme's removed wash
const LIGHT_HEADING = "rgb(154, 103, 0)";
const LIGHT_KEYWORD = "rgb(164, 98, 42)";
const LIGHT_STRING = "rgb(107, 139, 35)";

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1180, height: 1500 } });
page.on("console", (msg) => { if (msg.type() === "error" || msg.type() === "warning") console.log("PAGE-", msg.type(), msg.text().slice(0, 300)); });
const failures = [];
const pageErrors = [];
// A script error carries a message; a failed resource load reaches `pageerror`
// as a bare "Event". The harness strips `@import` lines out of the stylesheets
// (the icon font they point at is not served here), so those load events are
// expected; a real one names itself and is kept.
page.on("pageerror", (error) => {
  const text = String(error?.stack ?? error?.message ?? error ?? "");
  if (text && text !== "Event") pageErrors.push(text);
});

async function visit(file, mode, theme, ready, extra = "") {
  await page.goto(`${base}?file=${file}&mode=${mode}&theme=${theme}${extra}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(ready, { timeout: 20000 });
  await page.evaluate(async () => {
    await Promise.allSettled([document.fonts?.ready ?? Promise.resolve()]);
    for (let i = 0; i < 8; i += 1) await new Promise((resolve) => requestAnimationFrame(resolve));
  });
}

function note(failure) {
  failures.push(failure);
}

/** The computed style of the first element matching `selector`. A property
 *  starting with `::` reads that pseudo-element's colour. */
async function check(label, selector, expected) {
  const properties = Object.keys(expected);
  const got = await page.evaluate(({ selector, properties }) => {
    const el = document.querySelector(selector);
    if (!el) return { missing: selector };
    const style = getComputedStyle(el);
    const out = {};
    for (const property of properties) {
      out[property] = property.startsWith("::") ? getComputedStyle(el, property).color : style[property];
    }
    return out;
  }, { selector, properties });
  if (got.missing) {
    note(`${label}: ${selector} is not in the document`);
    return;
  }
  for (const property of properties) {
    const want = expected[property];
    const have = got[property];
    const ok = want instanceof RegExp ? want.test(String(have)) : have === want;
    if (!ok) note(`${label}: ${selector} ${property} = ${JSON.stringify(have)}, expected ${String(want)}`);
  }
}

/** The ink of a highlighted word: the deepest span in `region` whose text is
 *  exactly `text`. Prism gives no class to key on, so the word is the handle. */
async function checkWord(label, region, text, expected) {
  const properties = Object.keys(expected);
  const got = await page.evaluate(({ region, text, properties }) => {
    const host = document.querySelector(region);
    if (!host) return { missing: region };
    const nodes = [...host.querySelectorAll("span")]
      .filter((el) => !el.querySelector("span") && (el.textContent ?? "").trim() === text);
    if (!nodes.length) return { missing: `${text} (in ${region})` };
    const style = getComputedStyle(nodes[0]);
    const out = {};
    for (const property of properties) out[property] = style[property];
    return out;
  }, { region, text, properties });
  if (got.missing) {
    note(`${label}: no painted word ${JSON.stringify(got.missing)}`);
    return;
  }
  for (const property of properties) {
    const want = expected[property];
    const have = got[property];
    const ok = want instanceof RegExp ? want.test(String(have)) : have === want;
    if (!ok) note(`${label}: word ${JSON.stringify(text)} ${property} = ${JSON.stringify(have)}, expected ${String(want)}`);
  }
}

const SOURCE = ".file-source-view";
const PREVIEW = ".markdown-file-preview";
const FENCE = ".markdown-file-preview .markdown-code-block";

/* Chromium spells the palette's 8-bit alphas rounded: #6c73805c is 0.36,
   #6c738033 is 0.2, #ACB6BF8C is 0.55, #6c738099 is 0.6. The rules name the
   tokens; these are the same colours as the browser reports them. */
const RULE = "rgba(108, 115, 128, 0.36)";
const GUTTER = "rgba(108, 115, 128, 0.6)";

// ---------------------------------------------------------------- Markdown, preview
await visit("notes.md", "preview", "dark", `${PREVIEW} h1`);
await page.screenshot({ path: `${shots}/markdown-preview-dark.png`, fullPage: true });

await check("preview page", ".file-viewer-content", { backgroundColor: PANEL });
for (const level of [1, 2, 3, 4, 5, 6]) {
  await check(`preview h${level}`, `${PREVIEW} h${level}`, { color: FUNCTION });
}
await check("preview heading hierarchy", `${PREVIEW} h1`, { fontWeight: "700", borderBottomWidth: "1px", borderBottomColor: RULE });
await check("preview h4 weight", `${PREVIEW} h4`, { fontWeight: "600" });
await check("preview bold", `${PREVIEW} strong`, { color: KEYWORD, fontWeight: "700" });
await check("preview italic", `${PREVIEW} em`, { color: FG, fontStyle: "italic" });
await check("preview strike", `${PREVIEW} del`, { textDecorationLine: /line-through/ });
await check("preview link", `${PREVIEW} a`, { color: TYPE, textDecorationLine: /underline/ });
await check("preview inline code", `${PREVIEW} code`, { color: STRING });
await check("preview quote", `${PREVIEW} blockquote`, { color: COMMENT, borderLeftColor: KEYWORD });
await check("preview list marker", `${PREVIEW} li`, { "::marker": FUNCTION });
await check("preview ordered marker", `${PREVIEW} ol li`, { "::marker": FUNCTION });
await check("preview nested rail", `${PREVIEW} li > ul`, { borderLeftColor: GUIDE });
await check("preview table head", `${PREVIEW} th`, { color: FUNCTION, borderBottomColor: RULE });
await check("preview table cell", `${PREVIEW} td`, { color: FG });
await check("preview rule", `${PREVIEW} hr`, { backgroundColor: RULE });
await check("preview task checked", `${PREVIEW} input[type="checkbox"]:checked`, { backgroundColor: STRING });
await checkWord("preview raw html", PREVIEW, "HTML", { color: FG });
await check("preview fence surface", FENCE, { backgroundColor: PANEL });
// The fenced TypeScript inside the Markdown is the palette's code roles, on the
// editor's page — the same ink the `.ts` file gets in the source view.
await checkWord("preview fence keyword", FENCE, "const", { color: KEYWORD });
await checkWord("preview fence string", FENCE, '"./parser"', { color: STRING });
await checkWord("preview fence number", FENCE, "42", { color: CONSTANT });
await checkWord("preview fence class", FENCE, "Palette", { color: TYPE });
await checkWord("preview fence function", FENCE, "matches", { color: FUNCTION });
await checkWord("preview fence comment", FENCE, "// The comment tone.", { color: COMMENT });
// The second fence, in JSON: a key is the property rose, a value the string, a
// number and a boolean the constant.
await checkWord("preview fence json key", PREVIEW, '"enabled"', { color: PROPERTY });
await checkWord("preview fence json boolean", PREVIEW, "true", { color: CONSTANT });

// ------------------------------------------------- A fenced block, as chat paints it
// The real `CodeBlock`, the component a reply and the preview both use: the
// palette's own code surface, and the same roles the read view paints.
const CHAT_FENCE = "#fences .markdown-code-block:nth-child(1)";
const CHAT_TS_FENCE = "#fences .markdown-code-block:nth-child(2)";
/* Restated after the merge: the file panel's read view is switched off in production
 * (lib/file-viewer-state.ts `SOURCE_VIEW_ENABLED = false`, and the asked mode falls back at
 * components/FileViewer.tsx `effectiveDisplayMode`), so `?mode=source` never lands a tab in
 * `.file-source-view` and the Prism palette it painted has no DOM left to measure. These are the
 * fixture's fences — the app's Prism surface today (`components/MermaidBlock.tsx` `CodeBlock`,
 * reading through the same `markdownCodeTheme`/`calmCodeTheme` sheets) — built from the same texts
 * the file fixtures carry, so every word and colour below is the one the source-view check asked
 * for, on the surface the app ships. Order: 1 short Markdown fence, 2 theme.ts, 3 notes.md,
 * 4 theme.json, 5 theme.css, 6 page.html, 7 the long file. */
const MD_DOC = "#fences .markdown-code-block:nth-child(3)";
const TS_DOC = "#fences .markdown-code-block:nth-child(2)";
const JSON_DOC = "#fences .markdown-code-block:nth-child(4)";
const CSS_DOC = "#fences .markdown-code-block:nth-child(5)";
const HTML_DOC = "#fences .markdown-code-block:nth-child(6)";
const LONG_DOC = "#fences .markdown-code-block:nth-child(7)";
await check("chat fence surface", `${CHAT_FENCE} pre`, { backgroundColor: "rgb(25, 25, 26)" });
// Prism aliases a Markdown heading to `bold`/`important`, so in a fence a heading
// lands in the palette's warm family (heading amber, keyword orange); the source
// view's heading line carries heading amber, as the preview's does.
await checkWord("chat fence md heading", CHAT_FENCE, "Heading", { color: /rgb\(255, 180, 84\)|rgb\(255, 143, 64\)/ });
await checkWord("chat fence md emphasis", CHAT_FENCE, "strong", { color: KEYWORD });
await checkWord("chat fence md link", CHAT_FENCE, "https://example.com", { color: TYPE });
await checkWord("chat fence md inline code", CHAT_FENCE, "`code`", { color: KEYWORD });
await checkWord("chat fence ts comment", CHAT_TS_FENCE, "// A comment in the comment tone.", { color: COMMENT });
await checkWord("chat fence ts keyword", CHAT_TS_FENCE, "import", { color: KEYWORD });
await checkWord("chat fence ts string", CHAT_TS_FENCE, '"node:fs/promises"', { color: STRING });
await checkWord("chat fence ts type", CHAT_TS_FENCE, "Palette", { color: TYPE });
await checkWord("chat fence ts function", CHAT_TS_FENCE, "load", { color: FUNCTION });
await checkWord("chat fence ts number", CHAT_TS_FENCE, "42", { color: CONSTANT });
await checkWord("chat fence ts operator", CHAT_TS_FENCE, "=", { color: OPERATOR });
await checkWord("chat fence md marker", CHAT_FENCE, "#", { color: PUNCTUATION });
await checkWord("chat fence line numbers", CHAT_FENCE, "1", { color: GUTTER });

// ------------------------------------------------- Markdown read as Markdown (Prism)
// The panel page ink, measured in the view the app offers for a .md file (the source view is
// switched off, so the panel lands in Preview; the content box is the same element).
await visit("notes.md", "preview", "dark", `${PREVIEW} h1`);
await page.screenshot({ path: `${shots}/markdown-panel-dark.png`, fullPage: true });
await check("md page", ".file-viewer-content", { backgroundColor: PANEL });
await page.screenshot({ path: `${shots}/markdown-md-fence-dark.png`, fullPage: true });
await checkWord("md heading", MD_DOC, "Ayu Monokai", { color: FUNCTION, fontWeight: "700" });
await checkWord("md heading rule", MD_DOC, "Second level", { color: FUNCTION });
await checkWord("md bold", MD_DOC, "bold", { color: FUNCTION, fontWeight: "700" });
await checkWord("md italic", MD_DOC, "italic", { color: FG, fontStyle: "italic" });
await checkWord("md strike", MD_DOC, "struck", { textDecorationLine: /line-through/ });
await checkWord("md link label", MD_DOC, "guide", { color: TYPE });
await checkWord("md inline code", MD_DOC, "`inline_code`", { color: STRING });
await checkWord("md list marker", MD_DOC, "-", { color: FUNCTION });
await checkWord("md quote marker", MD_DOC, ">", { color: FUNCTION });
// A fenced block inside Markdown is highlighted as its own language in that sheet too: the
// palette's code roles, in the Markdown grammar's own reading.
await checkWord("md code block", MD_DOC, "LIMIT", { color: CONSTANT });
await checkWord("md fence string", MD_DOC, '"./parser"', { color: STRING });
// The gutter: the fence's own line numbers (the source view's `.linenumber` has no DOM left).
await checkWord("md line numbers", MD_DOC, "1", { color: GUTTER });

// ------------------------------------------------- The code languages (Prism sheet)
// Each language is the file fixture's own text, painted by the app's `calmCodeTheme` fence.
await page.screenshot({ path: `${shots}/typescript-fence-dark.png`, fullPage: true });
await checkWord("ts comment", TS_DOC, "// A comment in the comment tone.", { color: COMMENT });
await checkWord("ts keyword", TS_DOC, "import", { color: KEYWORD });
await checkWord("ts string", TS_DOC, '"node:fs/promises"', { color: STRING });
await checkWord("ts number", TS_DOC, "42", { color: CONSTANT });
await checkWord("ts type", TS_DOC, "Palette", { color: TYPE });
await checkWord("ts function", TS_DOC, "load", { color: FUNCTION });

await checkWord("json key", JSON_DOC, '"name"', { color: PROPERTY });
await checkWord("json string", JSON_DOC, '"ayu"', { color: STRING });
await checkWord("json number", JSON_DOC, "7", { color: CONSTANT });
await checkWord("json boolean", JSON_DOC, "true", { color: CONSTANT });

await checkWord("css comment", CSS_DOC, "/* The comment tone. */", { color: COMMENT });
await checkWord("css at-rule", CSS_DOC, "@media", { color: KEYWORD });
await checkWord("css selector", CSS_DOC, ".panel", { color: PROPERTY });
await checkWord("css property", CSS_DOC, "padding", { color: PROPERTY });
await checkWord("css function", CSS_DOC, "rgb", { color: FUNCTION });

await checkWord("html comment", HTML_DOC, "<!-- The comment tone. -->", { color: COMMENT });
await checkWord("html tag", HTML_DOC, "section", { color: PROPERTY });
await checkWord("html attribute", HTML_DOC, "class", { color: FUNCTION });
await checkWord("html value", HTML_DOC, "panel", { color: STRING });

/* ---------------------------------------------------------------- A long code sample
 * past the fold.
 *
 * Restated after the merge. The window this section measured — a coloured top, the strip naming the
 * line colour stops at, and the plain numbered rows under it — belongs to the read view, and the
 * read view is switched off (lib/file-viewer-state.ts `SOURCE_VIEW_ENABLED = false`), so it has no
 * DOM left to measure. The app's current rule for a long code sample is the fence's fold
 * (components/MermaidBlock.tsx `CODE_FOLD_LINES = 30`): over the threshold a block folds, says so
 * with its own control naming the line count, and the sheet colours the whole sample — no window,
 * so the "the app has no highlighting" cliff stays pinned on the surface the app ships. The
 * fixture's 4200-line file is the same sample the panel used to be handed.
 */
await page.screenshot({ path: `${shots}/fence-long-dark.png` });
const longFence = await page.evaluate((region) => {
  const block = document.querySelector(region);
  const fold = block?.querySelector(".markdown-code-fold");
  return {
    tokens: block?.querySelectorAll(".token").length ?? 0,
    folded: block?.querySelector(".markdown-code-body")?.classList.contains("is-folded") ?? false,
    expanded: fold?.getAttribute("aria-expanded") ?? null,
    foldText: fold?.textContent ?? "",
  };
}, LONG_DOC);
if (longFence.tokens < 4000) note(`long fence: ${longFence.tokens} coloured tokens; the sheet is expected to reach through the sample, not stop at a window`);
if (!longFence.folded || longFence.expanded !== "false") note(`long fence: over the fold the body is folded with an expand control (is-folded ${longFence.folded}, aria-expanded "${longFence.expanded}")`);
if (!/4[,.]?200/.test(longFence.foldText)) note(`long fence: the control says "${longFence.foldText}"; expected the folded line count 4200`);
await checkWord("long fence keyword", LONG_DOC, "export", { color: KEYWORD });
await checkWord("long fence string", LONG_DOC, '"value 0"', { color: STRING });

// ---------------------------------------------------------------- Monaco
await visit("theme.ts", "edit", "dark", ".monaco-editor .view-lines .view-line");
await page.waitForTimeout(1500);
await page.screenshot({ path: `${shots}/monaco-edit-dark.png`, fullPage: true });
await check("monaco page", ".file-editor-host", { backgroundColor: PANEL });
// The gutter, in the palette's muted ink, with the caret's line one step
// brighter — the palette's gutter, not Monaco's default gray.
await check("monaco gutter (caret line)", ".monaco-editor .line-numbers.active-line-number", { color: "rgba(108, 115, 128, 0.9)" });
await check("monaco gutter", ".monaco-editor .line-numbers:not(.active-line-number)", { color: GUTTER });
const monacoInk = () => page.evaluate(() => {
  const seen = new Set();
  for (const span of document.querySelectorAll(".monaco-editor .view-lines .view-line span")) {
    const el = span.querySelector("span") ?? span;
    const color = getComputedStyle(el).color;
    if (color) seen.add(color);
  }
  return [...seen];
});
const paintedTypeScript = await monacoInk();
for (const want of [FG, KEYWORD, STRING, CONSTANT, TYPE, FUNCTION]) {
  if (!paintedTypeScript.includes(want)) {
    note(`monaco ink: nothing painted in ${want}; canvas ink was ${paintedTypeScript.join(", ") || "nothing"}`);
  }
}
// Nothing outside the palette reaches the canvas. Monaco's defaults for bracket
// pairs, guides and gutter ink (gold, magenta, blues) are re-pointed at the
// palette, and the translucent comment tone is handed over blended onto the
// page, because a Monaco theme colour loses its alpha.
const PALETTE_INK = new Set([
  FG, KEYWORD, STRING, CONSTANT, TYPE, FUNCTION, PROPERTY, COMMENT,
  "rgb(100, 111, 115)",            // --code-comment, blended on the page
  "rgb(179, 174, 156)",            // --code-operator
  "rgb(152, 230, 194)",            // --code-inserted
  "rgb(149, 230, 203)",            // --code-regexp
  "rgb(240, 71, 71)",              // --code-deleted
  "rgb(114, 160, 224)",            // --code-changed
]);
for (const painted of paintedTypeScript) {
  if (!PALETTE_INK.has(painted)) note(`monaco ink outside the palette: ${painted}`);
}

/* ---------------------------------------------------------------- Monaco, a
 * language Monaco ships no tokenizer for.
 *
 * `json` is the file a person opens first, and Monaco has no grammar for it, so
 * the `Edit` panel drew a `package.json` in one flat ink while the `Source`
 * panel of the same file painted keys, values, numbers and `true` in four hues.
 * `lib/editor/app-grammars.ts` is the grammar, and this is the picture: the key
 * in the property rose, the value in the string green, the number and the
 * boolean in the constant purple. An editor in one colour cannot pass it, and
 * the inks are the palette's, so a grammar that painted a scope the theme has no
 * rule for shows up as the editor's default ink — which is the failure mode.
 */
await visit("theme.json", "edit", "dark", ".monaco-editor .view-lines .view-line");
await page.waitForTimeout(1500);
await page.screenshot({ path: `${shots}/monaco-edit-json-dark.png`, fullPage: true });
const paintedJson = await monacoInk();
for (const [label, want] of [["a JSON key", PROPERTY], ["a JSON value", STRING], ["a number or boolean", CONSTANT]]) {
  if (!paintedJson.includes(want)) {
    note(`monaco json ink: nothing painted in ${want} (${label}); canvas ink was ${paintedJson.join(", ") || "nothing"}`);
  }
}
for (const painted of paintedJson) {
  if (!PALETTE_INK.has(painted)) note(`monaco json ink outside the palette: ${painted}`);
}

/* ---------------------------------------------------------------- A comparison tab.
 *
 * "Select for Compare" then "Compare with X" opens the pair, and the pane is the
 * whole answer to the second press. `compareWith` is the prop that makes the
 * viewer ask `/api/files/compare`; drop it and the tab opens the file as text —
 * the regression, and the reason this is measured in a browser. The pane is
 * **Monaco's diff editor** (`components/MonacoDiffView.tsx`): the pair's two
 * sides travel with the answer and the editor computes and virtualizes the
 * changes, so the measurements are Monaco's own DOM — the diff widget and the
 * inserted and deleted line washes — in the theme's diff tokens, not the patch
 * view's rows. Both layouts are read: the pair is drawn side by side by default
 * and as one column by the app's setting.
 */
await visit("theme.json", "diff", "dark", ".monaco-diff-editor", "&compare=theme-alt.json");
await page.screenshot({ path: `${shots}/compare-split-dark.png`, fullPage: true });
const compare = await page.evaluate(() => ({
  note: document.querySelector(".file-diff-source-note")?.textContent ?? "",
  widget: Boolean(document.querySelector(".monaco-diff-editor")),
  sideBySide: Boolean(document.querySelector(".monaco-diff-editor.side-by-side")),
  inserted: document.querySelectorAll(".monaco-diff-editor .insert-sign").length,
  deleted: document.querySelectorAll(".monaco-diff-editor .delete-sign").length,
  editor: Boolean(document.querySelector(".file-editor-host")),
  empty: Boolean(document.querySelector(".file-diff-empty")),
}));
if (!compare.note.includes("theme.json") || !compare.note.includes("theme-alt.json")) {
  note(`compare caption: the pane says "${compare.note}", expected both paths of the pair`);
}
if (!compare.widget) note("compare: the pane did not open Monaco's diff editor — the tab is not a diff");
if (!compare.sideBySide) note("compare split: the diff is not side by side — the app's layout is split");
if (compare.inserted === 0) note("compare split: no inserted line — the pane is not drawing the pair's change");
if (compare.deleted === 0) note("compare split: no deleted line — the pane is not drawing the pair's change");
if (compare.editor) note("compare mode: the pane opened an editor — the tab is a comparison, not a file");
if (compare.empty) note("compare mode: the pane says “no changes” for a pair that differs");
await check("compare inserted wash", ".monaco-diff-editor .line-insert", { "background-color": MONACO_DIFF_INSERTED });
await check("compare deleted wash", ".monaco-diff-editor .line-delete", { "background-color": MONACO_DIFF_REMOVED });

// The other layout: one column. The layout is the app's one setting and Settings
// owns its control — a file header's row used to change every diff in the app, and
// the row never said so — so the test asks for the layout the way the app keeps it,
// then opens the pair again.
await page.evaluate(() => window.localStorage.setItem("pi-diff-view-mode", "unified"));
await visit("theme.json", "diff", "dark", ".monaco-diff-editor", "&compare=theme-alt.json");
await page.screenshot({ path: `${shots}/compare-unified-dark.png`, fullPage: true });
const unified = await page.evaluate(() => ({
  sideBySide: Boolean(document.querySelector(".monaco-diff-editor.side-by-side")),
  inserted: document.querySelectorAll(".monaco-diff-editor .insert-sign").length,
}));
if (unified.sideBySide) note("compare unified: the diff is still side by side — the setting did not reach Monaco");
if (unified.inserted === 0) note("compare unified: no inserted line in one column");
await check("compare unified inserted wash", ".monaco-diff-editor .line-insert", { "background-color": MONACO_DIFF_INSERTED });

// ---------------------------------------------------------------- Light theme
await visit("notes.md", "preview", "light", `${PREVIEW} h1`);
await page.screenshot({ path: `${shots}/markdown-preview-light.png`, fullPage: true });
await check("light preview page", ".file-viewer-content", { backgroundColor: LIGHT_PANEL });
await check("light preview heading", `${PREVIEW} h1`, { color: LIGHT_HEADING });
await check("light preview bold", `${PREVIEW} strong`, { color: LIGHT_KEYWORD });
await check("light preview inline code", `${PREVIEW} code`, { color: LIGHT_STRING });
await check("light preview link", `${PREVIEW} a`, { color: "rgb(31, 126, 173)" });

// The Prism sheets are built from the theme's own tokens, so the same fence paints the light
// palette on the light page the previous visit left: the two light source-view checks, kept.
await page.screenshot({ path: `${shots}/typescript-fence-light.png`, fullPage: true });
await checkWord("light ts keyword", TS_DOC, "import", { color: LIGHT_KEYWORD });
await checkWord("light ts string", TS_DOC, '"node:fs/promises"', { color: LIGHT_STRING });

// The `Edit` panel on the same paper. Monaco is painted from a generated theme, not
// from `var(--…)`, so it is the one surface that can keep a dark card on a light
// page — and it did: the file read dark beside its own light `Source` tab. The
// light theme is generated from the light block, so the page is paper, the gutter
// is the palette's paper gutter, and the canvas ink is the same seven roles the
// `Source` view paints one tab over.
const LIGHT_FG = "rgb(29, 29, 31)";              // --editor-fg
const LIGHT_CONSTANT = "rgb(125, 75, 196)";      // --code-constant
const LIGHT_FUNCTION = "rgb(154, 103, 0)";       // --code-function
const LIGHT_TYPE = "rgb(31, 126, 173)";          // --code-type
const LIGHT_PROPERTY = "rgb(178, 60, 99)";       // --code-property
const LIGHT_COMMENT = "rgb(124, 132, 140)";      // --code-comment
const LIGHT_OPERATOR = "rgb(176, 106, 58)";      // --code-operator
const LIGHT_GUTTER = "rgba(110, 110, 110, 0.75)"; // --editor-line-number
await visit("theme.ts", "edit", "light", ".monaco-editor .view-lines .view-line");
await page.waitForTimeout(1500);
await page.screenshot({ path: `${shots}/monaco-edit-light.png`, fullPage: true });
await check("light monaco page", ".file-editor-host", { backgroundColor: LIGHT_PANEL });
await check("light monaco gutter", ".monaco-editor .line-numbers:not(.active-line-number)", { color: LIGHT_GUTTER });
const paintedTypeScriptLight = await monacoInk();
for (const want of [LIGHT_FG, LIGHT_KEYWORD, LIGHT_STRING, LIGHT_CONSTANT, LIGHT_TYPE, LIGHT_FUNCTION]) {
  if (!paintedTypeScriptLight.includes(want)) {
    note(`light monaco ink: nothing painted in ${want}; canvas ink was ${paintedTypeScriptLight.join(", ") || "nothing"}`);
  }
}
const LIGHT_PALETTE_INK = new Set([
  LIGHT_FG, LIGHT_KEYWORD, LIGHT_STRING, LIGHT_CONSTANT, LIGHT_TYPE, LIGHT_FUNCTION,
  LIGHT_PROPERTY, LIGHT_COMMENT, LIGHT_OPERATOR, "rgb(22, 114, 95)", "rgb(74, 138, 43)",
  "rgb(192, 69, 63)", "rgb(42, 114, 173)",
]);
for (const painted of paintedTypeScriptLight) {
  if (!LIGHT_PALETTE_INK.has(painted)) note(`light monaco ink outside the paper palette: ${painted}`);
}
// The dark palette must be gone, not layered under the light one.
for (const dark of [PAGE, FG, KEYWORD, STRING, FUNCTION, TYPE, CONSTANT]) {
  if (paintedTypeScriptLight.includes(dark)) note(`light monaco paints the dark palette's ${dark}`);
}
if (paintedTypeScript.includes(LIGHT_KEYWORD)) note("the dark `Edit` panel paints the paper palette's keyword");

await browser.close();
server.close();

await writeFile(`${shots}/report.json`, JSON.stringify({ failures, pageErrors }, null, 2));

if (pageErrors.length) {
  note(`page errors: ${pageErrors.slice(0, 4).join(" | ")}`);
}
assert.deepEqual(failures, [], `the Ayu Monokai palette: ${failures.length} measurement(s) off`);
console.log("Ayu Monokai theme: Markdown preview and source, fenced code, TypeScript/JSON/CSS/HTML, Monaco and the light palette all measure the palette.");
