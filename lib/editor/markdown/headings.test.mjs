/**
 * The heading scan and the section numbers.
 *
 * The rules are the reference's (`src/toc.ts`, `getAllRootHeading` and
 * `addSectionNumbers`), and the cases are the shapes a document really has:
 * setext underlines, closed `## title ##`, a heading inside a fenced block, front
 * matter, `<!-- omit in toc -->`, and two sections with the same name.
 */
import assert from "node:assert/strict";
import test from "node:test";

const { addSectionNumbers, collectHeadings, linkText, removeSectionNumbers, tocHeadings } = await import("./headings.ts");
const { applyEdits, createDocument } = await import("./document.ts");

const atx = (text, options) => collectHeadings(text, options).map((heading) => ({ level: heading.level, text: heading.rawContent, line: heading.line }));

test("ATX headings report their level, text and line", () => {
  assert.deepEqual(atx("# Title\n\ntext\n\n### Deep"), [
    { level: 1, text: "Title", line: 0 },
    { level: 3, text: "Deep", line: 4 },
  ]);
});

test("a heading is at most six levels in, and indented at most three spaces", () => {
  assert.deepEqual(atx("####### seven"), []);
  assert.deepEqual(atx("   # three spaces"), [{ level: 1, text: "three spaces", line: 0 }]);
  assert.deepEqual(atx("    # four spaces is code"), []);
  assert.deepEqual(atx("#No space, not a heading"), []);
});

test("a closed ATX heading loses its trailing hashes", () => {
  assert.deepEqual(atx("## Title ##"), [{ level: 2, text: "Title", line: 0 }]);
  // One trailing sequence is stripped, as in the reference: a heading that really
  // ends in hashes keeps the rest of them.
  assert.deepEqual(atx("## Hashtags ## #"), [{ level: 2, text: "Hashtags ##", line: 0 }]);
});

test("setext underlines are headings, with the guards Markdown has", () => {
  assert.deepEqual(atx("Title\n==="), [{ level: 1, text: "Title", line: 0 }]);
  assert.deepEqual(atx("Title\n---"), [{ level: 2, text: "Title", line: 0 }]);
  assert.deepEqual(atx("- item\n---"), [], "a list item's underline is a thematic break");
  assert.deepEqual(atx("> quote\n---"), [], "a block quote's underline is a thematic break");
  assert.deepEqual(atx("---\n---"), [], "two thematic breaks are not a heading");
});

test("a heading inside a fenced block, or front matter, is not a heading", () => {
  assert.deepEqual(atx("```sh\n# not a heading\n```"), []);
  assert.deepEqual(atx("~~~\n# nope\n~~~"), []);
  assert.deepEqual(atx("---\ntitle: Notes\n---\n\n# Real"), [{ level: 1, text: "Real", line: 4 }]);
  assert.deepEqual(atx("# unclosed fence\n```\n# inside"), [{ level: 1, text: "unclosed fence", line: 0 }]);
});

test("an unclosed fence swallows the rest, as Markdown does", () => {
  assert.deepEqual(atx("```\n# inside\n# also inside"), []);
});

test("<!-- omit in toc --> keeps a heading out of the TOC, and it keeps its subheadings", () => {
  const headings = collectHeadings("<!-- omit in toc -->\n# Legal\n\n## Fine\n\n# Real", { respectOmitComments: true });
  assert.deepEqual(headings.map((h) => [h.rawContent, h.canInToc]), [["Legal", false], ["Fine", true], ["Real", true]]);
  assert.deepEqual(tocHeadings(headings, [1, 6]).map((h) => h.rawContent), ["Fine", "Real"]);
  const trailing = collectHeadings("# Trailing <!-- omit in toc -->", { respectOmitComments: true });
  assert.equal(trailing[0].canInToc, false);
  assert.equal(collectHeadings("# Kept", { respectOmitComments: false })[0].canInToc, true);
});

test("a repeated heading gets a numbered anchor, as every host does", () => {
  const headings = collectHeadings("# Install\n\n# Install\n\n# Install");
  assert.deepEqual(headings.map((h) => h.slug), ["install", "install-1", "install-2"]);
});

test("the anchor mode is the setting's", () => {
  assert.equal(collectHeadings("# Design & Process", { slugifyMode: "github" })[0].slug, "design--process");
  assert.equal(collectHeadings("# Design & Process", { slugifyMode: "gitlab" })[0].slug, "design-process");
});

test("a TOC link's text keeps the markup a reader expects, and escapes what would break the link", () => {
  assert.equal(linkText("Install `npm ci`"), "Install `npm ci`");
  assert.equal(linkText("A [link](http://x.example.com) here"), "A link here");
  assert.equal(linkText("Brackets [and] squares"), "Brackets \\[and\\] squares");
});

test("the level range picks the headings that make the TOC", () => {
  const headings = collectHeadings("# One\n\n## Two\n\n### Three");
  assert.deepEqual(tocHeadings(headings, [2, 3]).map((h) => h.rawContent), ["Two", "Three"]);
});

// ── Section numbers ──────────────────────────────────────────────────────────

function numbered(text, levels) {
  const doc = createDocument(text);
  return applyEdits(doc, addSectionNumbers(doc, levels ?? [1, 6]).edits).split("\n");
}

function unnumbered(text) {
  const doc = createDocument(text);
  return applyEdits(doc, removeSectionNumbers(doc).edits).split("\n");
}

test("the section numbers count down each level", () => {
  const doc = "# Install\n\n## Download\n\n## Build\n\n# Use\n\n## Download";
  assert.deepEqual(numbered(doc), [
    "# 1. Install",
    "",
    "## 1.1. Download",
    "",
    "## 1.2. Build",
    "",
    "# 2. Use",
    "",
    "## 2.1. Download",
  ]);
});

test("numbering restarts a level under a new parent", () => {
  assert.deepEqual(numbered("# A\n\n## A1\n\n## A2\n\n# B\n\n## B1"), [
    "# 1. A", "", "## 1.1. A1", "", "## 1.2. A2", "", "# 2. B", "", "## 2.1. B1",
  ]);
});

test("the numbering starts at the document's first level", () => {
  assert.deepEqual(numbered("## Deep\n\n### Deeper"), ["## 1. Deep", "", "### 1.1. Deeper"]);
});

test("running the numbering twice does not stack it", () => {
  const once = numbered("# A\n\n## B");
  const doc = createDocument(once.join("\n"));
  assert.deepEqual(applyEdits(doc, addSectionNumbers(doc, [1, 6]).edits).split("\n"), once);
});

test("the numbers come off again", () => {
  assert.deepEqual(unnumbered("# 1. A\n\n## 1.1. B"), ["# A", "", "## B"]);
  assert.deepEqual(unnumbered("# A\n\n## B"), ["# A", "", "## B"], "nothing to take off");
});

test("the numbering leaves the fenced block alone", () => {
  assert.deepEqual(numbered("```\n# inside\n```"), ["```", "# inside", "```"]);
});
