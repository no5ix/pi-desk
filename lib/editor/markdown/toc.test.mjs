/**
 * The table of contents.
 *
 * The generated text is the reference's (`src/toc.ts`, `generateTocText`): two
 * spaces per level under the document's own first heading level, the configured
 * marker, `[heading](#anchor)`. What this app adds is how the TOC is *found* to
 * be updated — its shape, plus the reference's similarity bar — because a hand
 * written bullet list must never be overwritten by the command.
 */
import assert from "node:assert/strict";
import test from "node:test";

const {
  bigramSimilarity,
  commonPrefixRatio,
  createToc,
  detectTocRanges,
  generateTocText,
  previewHeadings,
  updateToc,
} = await import("./toc.ts");
const { applyEdits, createDocument, range, position } = await import("./document.ts");

const settings = (over = {}) => ({
  levels: [1, 6],
  marker: "-",
  orderedList: false,
  plaintext: false,
  slugifyMode: "github",
  ...over,
});

const docLines = (text) => applyEdits(createDocument(text), updateToc(createDocument(text), settings()).edits ?? []).split("\n");

test("the TOC lists the headings, linked to their anchors", () => {
  const text = "# Install\n\n## Download\n\n### Build from source\n\n# Use";
  assert.equal(generateTocText(text, settings()), [
    "- [Install](#install)",
    "  - [Download](#download)",
    "    - [Build from source](#build-from-source)",
    "- [Use](#use)",
    "",
  ].join("\n"));
});

test("the TOC starts at the document's own level, so it is never indented", () => {
  assert.equal(generateTocText("## Deep\n\n### Deeper", settings()), "- [Deep](#deep)\n  - [Deeper](#deeper)\n");
  assert.equal(generateTocText("### Only\n\n## Up", settings()), "- [Up](#up)\n");
});

test("the level range, the marker, the ordered list and plain text are settings", () => {
  const text = "# One\n\n## Two\n\n### Three";
  assert.equal(generateTocText(text, settings({ levels: [2, 3] })), "- [Two](#two)\n  - [Three](#three)\n");
  assert.equal(generateTocText(text, settings({ marker: "*" })), "* [One](#one)\n  * [Two](#two)\n    * [Three](#three)\n");
  // A nested row lines up under the text of the row above it, so an ordered list
  // indents by the marker's width plus one: `1. ` is three columns.
  assert.equal(generateTocText(text, settings({ orderedList: true })), "1. [One](#one)\n   1. [Two](#two)\n      1. [Three](#three)\n");
  assert.equal(generateTocText(text, settings({ plaintext: true })), "- One\n  - Two\n    - Three\n");
});

test("an ordered TOC sits its rows under the text of the row above", () => {
  const text = Array.from({ length: 10 }, (_, i) => `# Section ${i + 1}\n\n## Child ${i + 1}`).join("\n");
  const rows = generateTocText(text, settings({ orderedList: true })).split("\n");
  assert.equal(rows[0], "1. [Section 1](#section-1)");
  assert.equal(rows[1], "   1. [Child 1](#child-1)", "under the text of `1. `");
  assert.equal(rows[18], "10. [Section 10](#section-10)");
  assert.equal(rows[19], "    1. [Child 10](#child-10)", "a two-digit parent is a column wider, and its child moves with it");
});

test("an empty document has no TOC to write", () => {
  assert.equal(generateTocText("just prose", settings()), "");
});

test("headings marked out of the TOC are not listed", () => {
  assert.equal(generateTocText("# Keep\n\n<!-- omit in toc -->\n# Legal", settings()), "- [Keep](#keep)\n");
});

test("create puts the TOC after a <!-- TOC --> marker", () => {
  const doc = createDocument("# Install\n\n<!-- TOC -->\n\n## Download");
  const result = createToc(doc, settings(), range(position(0, 0), position(0, 0)));
  assert.equal(applyEdits(doc, result.edits), [
    "# Install",
    "",
    "<!-- TOC -->",
    "- [Install](#install)",
    "  - [Download](#download)",
    "",
    "## Download",
  ].join("\n"));
});

test("create puts the TOC at the caret when there is no marker", () => {
  const doc = createDocument("# Install\n\n## Download");
  const result = createToc(doc, settings(), range(position(1, 0), position(1, 0)));
  assert.equal(applyEdits(doc, result.edits), "# Install\n- [Install](#install)\n  - [Download](#download)\n\n## Download");
});

test("update replaces the TOC in place", () => {
  const text = [
    "# Install",
    "",
    "- [Install](#install)",
    "",
    "## Download",
  ].join("\n");
  assert.deepEqual(docLines(text), [
    "# Install",
    "",
    "- [Install](#install)",
    "  - [Download](#download)",
    "",
    "## Download",
  ]);
});

test("update keeps a nested TOC's rows and rewrites the anchors", () => {
  const text = [
    "# Install",
    "- [Old name](#old-name)",
    "  - [Download](#download)",
    "",
    "## Download",
  ].join("\n");
  assert.deepEqual(docLines(text), [
    "# Install",
    "- [Install](#install)",
    "  - [Download](#download)",
    "",
    "## Download",
  ]);
});

test("update says when there is no TOC, and writes nothing", () => {
  const doc = createDocument("# Install\n\n- a note\n- about the install\n\n## Download");
  const result = updateToc(doc, settings());
  assert.equal(result.notice, "markdown.notice.noTocFound");
  assert.deepEqual(result.edits, []);
});

test("a hand written bullet list of prose is not a TOC, and survives", () => {
  const doc = createDocument([
    "# Notes",
    "",
    "- Buy milk",
    "- Call the plumber",
    "- Write the weekly report",
    "",
    "## Details",
  ].join("\n"));
  const result = updateToc(doc, settings());
  assert.equal(result.notice, "markdown.notice.noTocFound", "the similarity bar is what protects it");
  assert.deepEqual(detectTocRanges(doc, generateTocText(doc.lines.join("\n"), settings()), false), []);
});

test("<!-- no toc --> keeps a list out of the update", () => {
  const doc = createDocument("# Install\n<!-- no toc -->\n- [Install](#install)\n").lines.join("\n");
  const result = updateToc(createDocument(doc), settings());
  assert.equal(result.notice, "markdown.notice.noTocFound");
});

test("a plaintext TOC is found and updated", () => {
  const doc = createDocument("# Install\n\n- Install\n  - Download\n\n## Download");
  const result = updateToc(doc, settings({ plaintext: true }));
  assert.equal(applyEdits(doc, result.edits), [
    "# Install",
    "",
    "- Install",
    "  - Download",
    "",
    "## Download",
  ].join("\n"));
});

test("the similarity helpers say how close two texts are", () => {
  assert.equal(commonPrefixRatio("abc", "abd"), 2 / 3);
  assert.equal(commonPrefixRatio("", "x"), 0);
  assert.equal(bigramSimilarity("same", "same"), 1);
  assert.ok(bigramSimilarity("- [Install](#install)\n", "- [Install](#install)\n") > 0.9);
  assert.ok(bigramSimilarity("- Buy milk\n- Call the plumber\n", "- [Install](#install)\n") < 0.5);
});

test("the preview lists the rows the command would write", () => {
  assert.deepEqual(previewHeadings("# One\n\n## Two", settings()).map((h) => h.slug), ["one", "two"]);
});
