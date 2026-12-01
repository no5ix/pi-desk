import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// The file header, measured where it is written.
//
// The row used to be 44px of padding around one line of name and a caption, and the
// caption (`markdown · 81 lines · 3.5 KB`) spent the row's width on facts nobody looks
// for while finding a file — the language, which is now a control the row carries, and a
// line count and a byte count of the file that is already on screen. The words
// "Saving…" and "Saved" went the same way: the editor saves itself a second after the
// typing stops, so a status sentence in the header reported a machine doing its job, and
// a reader who watched it asked whether the file was safe.
//
// What the row is for: which file this is (the name, then the folder it lives in, with
// the whole path on the tooltip when the width truncates it), and the controls that
// belong to this document. The outline starts closed, because a column that opens by
// itself takes width from the file the reader opened.

const source = (await readFile(new URL("./FileViewer.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const css = (await readFile(new URL("../app/native-theme.css", import.meta.url), "utf8")).replace(/\r\n/g, "\n");

/** The row's code, with the design notes taken out: the notes *name* the caption this
 *  header removed, and an assertion that reads them would fail on the explanation. */
function codeOnly(block) {
  return block.replace(/\{\/\*[\s\S]*?\*\/\}/g, "").replace(/\/\/[^\n]*/g, "");
}

/** The end of the `<div>` element that contains `at`. */
function blockEnd(text, at) {
  const open = text.lastIndexOf("<div", at);
  let i = text.indexOf(">", open) + 1;
  let depth = 1;
  while (depth > 0) {
    const nextOpen = text.indexOf("<div", i);
    const nextClose = text.indexOf("</div>", i);
    if (nextClose === -1) return text.length;
    if (nextOpen !== -1 && nextOpen < nextClose) {
      i = nextOpen + 4;
      continue;
    }
    i = nextClose + 6;
    depth -= 1;
  }
  return i;
}

/** The text editor's toolbar: the row that carries the name, the state, the document's
 *  own menus and the controls. */
function toolbarBlock() {
  const start = source.indexOf("function TextFileViewer({");
  assert.notEqual(start, -1, "the text viewer is in the file");
  const toolbar = source.indexOf('className="file-viewer-toolbar"', start);
  const body = source.indexOf('className="file-viewer-body"', toolbar);
  assert.notEqual(toolbar, -1, "it has a toolbar");
  assert.notEqual(body, -1, "and the document starts below it");
  return source.slice(toolbar, body);
}

/** The header every viewer shares (preview, image, audio, diff): the same row. */
function sharedToolbarBlock() {
  const start = source.indexOf("metadata?: string | null;");
  assert.notEqual(start, -1, "the shared header is in the file");
  const toolbar = source.indexOf('className="file-viewer-toolbar"', start);
  assert.notEqual(toolbar, -1, "it has a toolbar");
  return source.slice(toolbar, blockEnd(source, toolbar));
}

test("the header names the file, then shows where it lives, in muted ink", () => {
  const block = toolbarBlock();
  assert.match(block, /className="file-viewer-path"[^>]*title=\{/, "the name's box carries the whole path as a tooltip");
  assert.match(block, /className="file-viewer-path-name"/, "the name comes first");
  assert.match(block, /className="file-viewer-path-dir"/, "and the folder tail follows it");
  // The order is the point: the name is what a reader looks for, and the path is the
  // answer that follows it. A row that leads with the folders buries the name at the
  // right edge, where the controls are.
  const nameAt = block.indexOf('className="file-viewer-path-name"');
  const dirAt = block.indexOf('className="file-viewer-path-dir"');
  assert.ok(nameAt !== -1 && dirAt !== -1 && nameAt < dirAt, "the name is printed before the folders, never after them");
  assert.match(source, /dir: path\.slice\(0, slash\)/, "the tail has no trailing slash once it follows the name");
  const pair = /\.file-viewer-path-name \+ \.file-viewer-path-dir \{([^}]*)\}/.exec(css);
  assert.ok(pair, "the name and its tail have a rule of their own");
  const gap = Number(/margin-inline-start:\s*(-?\d+)px/.exec(pair[1])?.[1]);
  // The air beside the name is the row's own control gap: 8px of **positive** margin, set in
  // 4fc0efbe because the mono tail at the row's 6px gap sat against the name's last glyph
  // (`stale2.mddocs/agents/…`, one word). Glued is the bug; a wide gutter reads as two
  // unrelated captions, so the band is the row's, not a number the rule invented.
  assert.ok(gap >= 4 && gap <= 10, `the tail keeps the row's air beside the name (${gap}px)`);
  // A temp buffer and a file the browser picked have no folder; the row says what they are.
  assert.match(block, /pathNote/, "a pathless document's note is in the same place");
  const pathRule = css.slice(css.indexOf(".file-viewer-path-dir {"));
  assert.match(pathRule.slice(0, 400), /color:\s*var\(--text-dim\)/, "the tail is muted ink, not the name's ink");
  const nameRule = css.slice(css.indexOf(".file-viewer-path-name {"));
  assert.ok(nameRule, "the name has its own rule");
  assert.match(nameRule.slice(0, 400), /text-overflow:\s*ellipsis/, "a long name truncates, it does not push the controls out");
});

test("the caption with the language, the line count and the size is out of the header", () => {
  for (const [where, block] of [["the editor's row", codeOnly(toolbarBlock())], ["the shared row", codeOnly(sharedToolbarBlock())]]) {
    assert.doesNotMatch(block, /file-viewer-meta/, `no metadata caption in ${where}`);
    assert.doesNotMatch(block, /· \{?lines|lines ·/, `the line count is not printed in ${where}`);
    assert.doesNotMatch(block, /KB/, `nor the byte count in ${where}`);
  }
  // What the caption said is not lost: it is on the name's tooltip.
  assert.match(sharedToolbarBlock(), /title=\{metadata \? /, "the size and the count stay reachable on the tooltip");
});

test("the header does not narrate saving", () => {
  const block = codeOnly(toolbarBlock());
  for (const key of ["i18n.saved", "i18n.saving", "files.saved", "files.saving", "editor.saved", "editor.saving"]) {
    assert.ok(!block.includes(`t("${key}")`), `the row does not say "${key}"`);
  }
  // What the row keeps, in words: the one state the reader has to hear about, because
  // it has no safe default — the file changed under the editor, and a save would write
  // over somebody else's work.
  assert.match(block, /saveState === "conflict"/, "the row names a conflict");
  assert.match(block, /t\("files\.editorConflict"\)/, "in the app's own words, with a control beside it");
  assert.match(block, /saveState === "error"/, "and a failed save is news too");
});

test("the outline is closed until the reader asks for it", () => {
  assert.match(source, /const \[tocOpen, setTocOpen\] = useState\(initialTocOpen\);/, "the outline starts closed");
  // Closed is the *default*, not a rule the viewer re-imposes: the tab's record
  // carries the column, so the reader's own choice outlives a tab switch.
  assert.match(source, /const initialTocOpen = initialState\?\.tocOpen === true;/, "and with no record it is closed");
  const block = toolbarBlock();
  assert.match(block, /file-viewer-toc-toggle/, "with a toggle in the row that opens it");
  assert.match(block, /aria-pressed=\{tocOpen\}/, "and the toggle reports the state it is in");
});

test("the row is styled by the sheet, not by the component", () => {
  const toolbar = source.slice(
    source.lastIndexOf("<div", source.indexOf('className="file-viewer-toolbar"', source.indexOf("function TextFileViewer({"))),
    source.indexOf('className="file-viewer-toolbar"', source.indexOf("function TextFileViewer({")) + 60,
  );
  assert.doesNotMatch(toolbar, /style=\{/, "the header row carries no inline style: the sheet owns its height, ink and border");
});

test("the row is one line tall, on the pointer's tier", () => {
  const bodies = css
  .split("\n")
  .join("\n")
  .split(".file-viewer-toolbar {")
  .slice(1)
  .map((chunk) => chunk.slice(0, chunk.indexOf("}")));
  const declared = bodies.map((body) => /\bheight:\s*([^;]+);/.exec(body)?.[1]).filter(Boolean).at(0);
  assert.ok(declared, "the toolbar's height is set in the theme sheet");
  assert.equal(
    declared.trim(),
    "var(--panel-header-h)",
    "the row takes the panel's one header height, not a number of its own: every right-panel header is this tall",
  );
  const px = Number(/--panel-header-h:\s*(\d+)px/.exec(css)?.[1]);
  assert.ok(px >= 23 && px <= 32, `the header is about half the 44px row it replaced (measured ${px}px)`);
  const coarse = css.slice(css.indexOf("@media (pointer: coarse)"));
  assert.match(coarse, /--panel-header-h:\s*44px/, "the thumb keeps its 44px header, because its buttons are 44px");
});

test("the document's own settings are controls in this row", () => {
  const block = toolbarBlock();
  assert.match(block, /<LanguageMenuButton/, "the syntax menu is in the header");
  assert.match(block, /<IndentMenuButton/, "and so is the indentation menu");
  // The row answers for the view, not for the file's life outside the app. The Download
  // button used to sit at the end of the cluster; the tree's row menu, the binary view's
  // own button and the preview views' buttons are the ways out (2026-12).
  assert.doesNotMatch(block, /<DownloadLink/, "the header row carries no download control");
});
