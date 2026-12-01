// The Markdown outline: what the parser lists, and what the file viewer shows.
//
// The parser is `parseMarkdownHeadings` in `lib/markdown.ts` — the outline of the
// document the reader has open. The bar that lists it, and the corner that opens
// and closes it, are asserted on the source and the stylesheet; jumping to a
// heading is the editor's own `revealLine` and the preview's element order.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const { parseMarkdownHeadings } = await jiti.import("../lib/markdown.ts");

const read = (rel) => readFile(new URL(`../${rel}`, import.meta.url), "utf8");
const viewer = await read("components/FileViewer.tsx");
const panelWorkspace = await read("hooks/usePanelWorkspace.ts");
const css = await read("app/native-theme.css");
const en = await read("lib/i18n/messages/en.ts");
const cn = await read("lib/i18n/messages/zh-CN.ts");
const tw = await read("lib/i18n/messages/zh-TW.ts");

await test("the outline is the document's headings, in order, with the line each is on", () => {
  const text = [
    "# doing",
    "",
    "## background",
    "text",
    "## editor",
    "### inside editor",
    "#### deep",
    "##### deeper",
    "###### deepest",
    "# Fixed",
  ].join("\n");
  const headings = parseMarkdownHeadings(text);
  assert.deepEqual(headings.map((h) => [h.level, h.title, h.line]), [
    [1, "doing", 1],
    [2, "background", 3],
    [2, "editor", 5],
    [3, "inside editor", 6],
    [4, "deep", 7],
    [5, "deeper", 8],
    [6, "deepest", 9],
    [1, "Fixed", 10],
  ], "level, title, line, in the document's order");
  assert.deepEqual(headings.map((h) => h.index), [0, 1, 2, 3, 4, 5, 6, 7], "and the index the preview scrolls by");
});

await test("a `#` inside a code sample is not a section", () => {
  const text = [
    "# Real",
    "",
    "```bash",
    "# a comment in a shell sample",
    "cd docs   # not a heading",
    "```",
    "",
    "## Also real",
    "~~~",
    "# a comment in a tilde fence",
    "~~~",
    "# Last",
  ].join("\n");
  assert.deepEqual(
    parseMarkdownHeadings(text).map((h) => h.title),
    ["Real", "Also real", "Last"],
    "the fence is skipped whole, in both fence styles",
  );
});

await test("a heading's trailing hashes and blank titles are handled", () => {
  assert.deepEqual(parseMarkdownHeadings("# Doing\n## Shipped ##\n###\n").map((h) => h.title), ["Doing", "Shipped"]);
  assert.deepEqual(parseMarkdownHeadings("#"), [], "a bare `#` is not a heading");
  assert.deepEqual(parseMarkdownHeadings("Not a heading\n"), [], "and prose is not either");
});

await test("the bar opens from the toolbar's corner, and closes from its own", () => {
  assert.match(viewer, /className=\{`file-viewer-mode-button file-viewer-toc-toggle\$\{tocOpen \? " is-active" : ""\}\`\}/,
    "the toolbar's outline button shows the state it is in");
  assert.match(viewer, /aria-pressed=\{tocOpen\}\s*\n\s*aria-controls="file-toc"/, "announced, and pointing at the bar it opens");
  assert.match(viewer, /className="file-toc"[\s\S]{0,400}?role="complementary"/, "the bar is a complementary region");
  // The bar's own corner folds its headings, not the bar: the toolbar's button at
  // the other corner opens and closes the column, and one control cannot do both.
  assert.match(viewer, /onClick=\{toggleTocHeadings\}/, "the corner folds every heading that owns children");
  assert.match(viewer, /useState<Set<string>>\(\(\) => new Set\(\)\)/, "and the fold starts empty: the headings are expanded by default");
  assert.match(viewer, /className=\{`file-toc-disc\$\{foldable \? " is-foldable" : ""\}\$\{folded \? " is-folded" : ""\}`\}/,
    "a heading with children wears a disc, and the disc says which way it is folded");
  assert.match(css, /\.file-toc-disc\.is-folded svg \{\s*transform: rotate\(0deg\);/, "and the chevron turns with the fold");
  assert.match(viewer, /\{"#"\.repeat\(heading\.level\)\}/, "each row carries the level it is at, like the document");
  assert.match(viewer, /is-level-\$\{Math\.min\(heading\.level, 6\)\}/, "and the indentation is the level");
  assert.match(viewer, /editor\.revealLine\(heading\.line\)/, "in the editor, a row reveals the heading's line");
  assert.match(viewer, /querySelectorAll\("h1,h2,h3,h4,h5,h6"\)\[heading\.index\]/, "in the preview, the heading element of that index");
  // The outline is a column of the panel, never a sheet over the document: the
  // body is a flex row, the outline is a column of its own width, the document is
  // the flexible half that may shrink, and nothing about the outline is
  // positioned over anything.
  assert.match(css, /\.file-viewer-body \{\s*display: flex;\s*flex: 1;/,
    "the document and the outline are columns of one row");
  assert.match(css, /\.file-viewer-body \.file-viewer-content \{\s*min-width: 0;/,
    "the document may shrink, so the outline never pushes it sideways");
  assert.match(css, /\.file-toc \{[^}]*width: var\(--file-toc-width, 268px\);[^}]*\}/, "the outline has its own width");
  // The column is separated by its plate, not by a rule: the outline wears the file list's
  // `--file-list-bg`, a step under the document's page, and a hairline on its inner edge drew
  // a second line beside that step (2026-12, by request).
  assert.ok(!/\.file-toc \{[^}]*border-left:/.test(css), "the outline carries no rule on the document's side");
  assert.ok(
    !/\.right-panel-body > \.file-tree-panel \{[^}]*border-right:/.test(css),
    "and the file list carries none on its inner edge, for the same reason",
  );
  assert.doesNotMatch(css, /\.file-toc \{[^}]*position: absolute;/, "it is not an overlay");
  assert.doesNotMatch(css, /\.file-toc \{[^}]*z-index;/, "it has nothing to sit above");
  assert.match(viewer, /className="file-viewer-body"/, "the row is in the markup");
  // The outline starts **closed**. A column that opens by itself takes 268px from the
  // document the reader actually opened — in a side panel, most of the width — and the
  // outline is a lookup, not the reading. The toolbar's corner is the way in, and it
  // wears the state. (Inside the column, a heading's children start expanded: the
  // outline's job is to show the document's shape, and that is the assertion above.)
  assert.match(viewer, /const \[tocOpen, setTocOpen\] = useState\(initialTocOpen\);/, "the outline starts closed");
  assert.match(viewer, /onClick=\{toggleTocOpen\}/, "and one click opens it");
  // The column is the reader's, and the tab is what remembers it. The viewer
  // unmounts when the strip moves to another tab, so an open outline that lived
  // only in the component closed itself on a tab switch and on a reload — the
  // reader came back to a document whose contents had gone away. It rides the tab's
  // viewer record, exactly as word wrap and the scroll do.
  assert.match(viewer, /const initialTocOpen = initialState\?\.tocOpen === true;/, "the tab's record decides what reopens");
  assert.match(viewer, /viewerStateRef\.current\.tocOpen = next;\s*\n\s*setTocOpen\(next\);\s*\n\s*reportViewerState\(\);/,
    "the toggle writes the record's mirror and reports it, as the wrap toggle does");
  assert.match(viewer, /tocOpen: initialTocOpen,/, "the record seeds the mirror the report sends");
  assert.match(panelWorkspace, /tocOpen: tab\.viewerState\?\.tocOpen,/, "the panel's record carries the column");
  assert.match(panelWorkspace, /tocOpen: tab\.tocOpen \?\? false,/, "and a reload reopens it");
  assert.match(css, /--segment-seam: var\(--separator\);/, "the light strip's seam is the row's own hairline ink");
  assert.match(css, /--segment-seam: rgba\(0, 0, 0, 0\.55\);/, "the dark strip keeps its deep groove");
  assert.match(css, /\.file-toc-row\.is-level-2 \{ padding-left: 20px; \}/, "the tree is read as an indent, not a list");
});

await test("the outline speaks in all three languages", () => {
  for (const [name, source] of [["en", en], ["zh-CN", cn], ["zh-TW", tw]]) {
    for (const key of [
      "files.tocTitle", "files.tocToggle", "files.tocCollapse",
      "files.tocCollapseHeadings", "files.tocExpandHeadings", "files.tocEmpty",
    ]) {
      assert.match(source, new RegExp(String.raw`"${key}": "[^"]+"`), `${key} is in ${name}`);
    }
  }
});

await test("the outline's width is dragged, and capped to the row's share", () => {
  // The column used to be a fixed 268px, so the reader could only take it or leave it.
  // It is drag-sized on the panel's own idiom (hooks/useResizablePanel, the separator at
  // the column's left edge, the width kept per device), and the sheet's 45% share is the
  // cap the drag cannot pass — an outline that starves the document it points at is a bad
  // way to read a file.
  assert.match(viewer, /cssVariable: "--file-toc-width"/, "the width is one variable the drag writes");
  assert.match(viewer, /storageKey: "pi-file-toc-width"/, "and it is kept for the next file");
  assert.match(viewer, /data-resize-handle="file-toc"/, "the separator names the column");
  assert.match(viewer, /aria-controls="file-toc"/, "and points a keyboard reader at it");
  assert.match(viewer, /const TOC_MAX_ROW_SHARE = 0\.45;/, "the drag's cap is the layout's share");
  // The floor is not a number chosen: it is the header's own Source / Preview / Diff / Edit
  // strip, measured, so the outline narrows to exactly the narrowest row the file's header can
  // be (2026-12, by request). A file with one view has no strip, and the fallback is the sheet's.
  assert.match(viewer, /ref=\{modeStripRef\} className="file-viewer-mode-switch"/, "the strip is the element that is measured");
  assert.match(viewer, /Math\.max\(0, Math\.ceil\(\[\.\.\.strip\.children\]\.reduce\(\(sum, tab\) => sum \+ tab\.getBoundingClientRect\(\)\.width, 0\)\) - 1\)/,
    "its tabs' drawn widths added up, less the one pixel the reader asked off, so the floor is the four buttons' width without overrunning it");
  assert.match(viewer, /minWidth: tocMinWidth,/, "the drag's floor is the measured strip");
  assert.match(viewer, /const \[tocMinWidth, setTocMinWidth\] = useState\(TOC_MIN_WIDTH\);/, "and a file with no strip starts at the fallback");
  assert.match(viewer, /new ResizeObserver\(\(\) => \{\s*measureTocFloor\(\);\s*reclampTocWidth\(\);/, "one observer measures the floor and reclamps the cap");
  assert.match(css, /\.file-toc \{[^}]*min-width: var\(--file-toc-min-width, 160px\);/, "the sheet's floor is the variable the measurement writes");
  assert.match(css, /\.file-toc \{[^}]*max-width: var\(--file-toc-cap, 45%\);/, "and the cap is the row's share, raised to the floor when the row cannot pay");
  assert.match(viewer, /"--file-toc-min-width": `\$\{tocMinWidth\}px`/, "the floor reaches the sheet as a variable");
  assert.match(viewer, /"--file-toc-cap": `\$\{tocCapWidth\}px`/, "and so does the cap");
  assert.match(viewer, /const tocCapWidth = getMaxTocWidth\(\);/, "the cap is the share, floored by the strip");
  assert.match(css, /width: var\(--file-toc-width, 268px\);/, "the column takes the dragged width, with the default as the fallback");
  assert.match(css, /\.file-toc-resize-handle \{\n\s*z-index: 3;/, "the handle rides above the document");
});

await test("the outline's resize label speaks in all three languages", async () => {
  const plugins = await read("lib/i18n/locale-plugins.ts");
  for (const value of ["Resize outline", "调整大纲宽度", "調整大綱寬度"]) {
    assert.ok(plugins.includes(`"layout.resizeToc": "${value}"`), `${value} is one of the three`);
  }
});
