import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const {
  DEFAULT_INDENT,
  INDENT_SIZES,
  buildIndent,
  convertIndentation,
  detectIndentSetting,
  dominantIndentSetting,
  extensionForLanguage,
  indentColumns,
  indentLabel,
  indentModelOptions,
  indentUnit,
  sameIndent,
  trimTrailingWhitespace,
} = await jiti.import("./document-settings.ts");

/**
 * The document settings: the pure layer under the header's two menus.
 *
 * The rules worth pinning are the ones a reader feels. Detection answers with the
 * file's own shape. A setting change touches no byte. A conversion is a decision about
 * the file, so it re-indents by the *columns* the current setting means — four spaces
 * at size 4 is one tab, not four tabs — and it leaves a line whose tab is inside the
 * text alone. Trailing whitespace goes, and a CRLF file stays a CRLF file.
 */

test("detection reads the file's own leading whitespace", () => {
  assert.deepEqual(detectIndentSetting("class A {\n    x: number;\n}\n"), { kind: "spaces", size: 4 });
  assert.deepEqual(detectIndentSetting("class A {\n  x: number;\n}\n"), { kind: "spaces", size: 2 });
  assert.deepEqual(detectIndentSetting("func main() {\n\tprintln()\n}\n"), { kind: "tabs", size: 4 });
  // A tab in the leading column is a convention, not an accident: it wins.
  assert.deepEqual(detectIndentSetting("a\n \tindented\n"), { kind: "tabs", size: 4 });
  assert.deepEqual(detectIndentSetting("no indentation at all\nnone here\n"), DEFAULT_INDENT);
  assert.deepEqual(detectIndentSetting(""), DEFAULT_INDENT);
  assert.deepEqual(detectIndentSetting("\n\n   x"), { kind: "spaces", size: 3 }, "blank lines are not the file's shape");
});

test("detection looks at the first lines, not the whole file", () => {
  const text = `${"    a\n".repeat(400)}\t tab later`;
  assert.deepEqual(detectIndentSetting(text), { kind: "spaces", size: 4 });
});

test("the dominant step is the smallest opening a file uses", () => {
  assert.deepEqual(dominantIndentSetting("a\n    four\n  two\n"), { kind: "spaces", size: 2 });
  assert.deepEqual(dominantIndentSetting("no indent"), DEFAULT_INDENT);
  assert.deepEqual(dominantIndentSetting("a\n\tt\n", { kind: "tabs", size: 8 }), { kind: "tabs", size: 8 }, "the fallback's size rides along");
});

test("the menu's widths are the set the rows offer", () => {
  assert.deepEqual(INDENT_SIZES, [1, 2, 3, 4, 5, 6, 7, 8]);
});

test("the model options are a tab stop and a shape, clamped to something usable", () => {
  assert.deepEqual(indentModelOptions({ kind: "spaces", size: 4 }), { tabSize: 4, insertSpaces: true });
  assert.deepEqual(indentModelOptions({ kind: "tabs", size: 2 }), { tabSize: 2, insertSpaces: false });
  assert.deepEqual(indentModelOptions({ kind: "spaces", size: 0 }), { tabSize: 1, insertSpaces: true });
  assert.deepEqual(indentModelOptions({ kind: "spaces", size: 99 }), { tabSize: 32, insertSpaces: true });
  assert.deepEqual(indentModelOptions({ kind: "spaces", size: 2.7 }), { tabSize: 2, insertSpaces: true });
});

test("the label and the unit say what the setting puts in the document", () => {
  assert.equal(indentLabel({ kind: "spaces", size: 4 }), "Spaces: 4");
  assert.equal(indentLabel({ kind: "tabs", size: 4 }), "Tab: 4");
  assert.equal(indentUnit({ kind: "spaces", size: 3 }), "   ");
  assert.equal(indentUnit({ kind: "tabs", size: 4 }), "\t");
});

test("two settings are the same setting by value, not by reference", () => {
  assert.equal(sameIndent({ kind: "spaces", size: 4 }, { kind: "spaces", size: 4 }), true);
  assert.equal(sameIndent({ kind: "spaces", size: 4 }, { kind: "tabs", size: 4 }), false);
  assert.equal(sameIndent(null, null), true);
  assert.equal(sameIndent(null, { kind: "spaces", size: 4 }), false);
  assert.equal(sameIndent(undefined, null), false, "a missing setting is not the same as an explicit none");
});

test("columns are counted under the setting that owns the text", () => {
  assert.equal(indentColumns("    ", { kind: "spaces", size: 4 }), 4);
  assert.equal(indentColumns("\t\t", { kind: "tabs", size: 4 }), 8);
  assert.equal(indentColumns("\t\t", { kind: "tabs", size: 2 }), 4);
  assert.equal(indentColumns("  \t", { kind: "tabs", size: 4 }), 6, "a mixed run counts what it occupies");
});

test("the indent for a columns count is built in the target's shape", () => {
  assert.equal(buildIndent(8, { kind: "spaces", size: 4 }), "        ");
  assert.equal(buildIndent(8, { kind: "tabs", size: 4 }), "\t\t");
  assert.equal(buildIndent(0, { kind: "tabs", size: 4 }), "");
  assert.equal(buildIndent(-3, { kind: "spaces", size: 4 }), "");
});

test("converting spaces to tabs keeps the depth the columns meant", () => {
  const from = { kind: "spaces", size: 4 };
  const to = { kind: "tabs", size: 4 };
  assert.equal(
    convertIndentation("class A {\n    x: number;\n        y: number;\n}\n", from, to),
    "class A {\n\tx: number;\n\t\ty: number;\n}\n",
  );
});

test("converting tabs to spaces keeps the depth the columns meant", () => {
  const from = { kind: "tabs", size: 4 };
  const to = { kind: "spaces", size: 2 };
  // One tab is four columns, and four columns are four spaces at any tab size.
  assert.equal(convertIndentation("\tone\n\t\ttwo\n", from, to), "    one\n        two\n");
});

test("conversion touches leading whitespace only", () => {
  const from = { kind: "spaces", size: 4 };
  const to = { kind: "tabs", size: 4 };
  assert.equal(convertIndentation("const a\t= 1;\n", from, to), "const a\t= 1;\n");
  assert.equal(convertIndentation("\n", from, to), "\n", "a blank line keeps nothing");
  assert.equal(convertIndentation("no indent\n", from, from), "no indent\n", "the same setting writes nothing");
});

test("a CRLF file keeps its line endings through a conversion", () => {
  const from = { kind: "spaces", size: 2 };
  const to = { kind: "tabs", size: 2 };
  assert.equal(convertIndentation("  a\r\n  b\r\n", from, to), "\ta\r\n\tb\r\n");
});

test("trimming trailing whitespace leaves the text and the line endings alone", () => {
  assert.equal(trimTrailingWhitespace("a   \nb\t\n c  \n"), "a\nb\n c\n");
  assert.equal(trimTrailingWhitespace("a  \r\nb  \r\n"), "a\r\nb\r\n", "the carriage return is the ending, not trailing space");
  assert.equal(trimTrailingWhitespace("clean\nlines\n"), "clean\nlines\n");
});

test("a language implies an extension for the name of a file that has none", () => {
  assert.equal(extensionForLanguage("typescript"), "ts");
  assert.equal(extensionForLanguage("markdown"), "md");
  assert.equal(extensionForLanguage("plaintext"), "txt");
  assert.equal(extensionForLanguage("klingon"), null, "an id this table does not know names no extension");
});
