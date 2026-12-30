import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = (await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");

function fileContentBlock() {
  // The panel's content is drawn by one renderer, per editor column
  // (`renderPanelGroupBody`). One column is the panel as it has always been; two
  // are the split. What the block must never do is mount a viewer per *tab*: the
  // strip lists the tabs, the renderer shows the column's active one.
  const start = source.indexOf("const renderPanelGroupBody = (group: EditorGroup) => {");
  const end = source.indexOf("\n  };\n", start);
  assert.notEqual(start, -1, "the panel's content renderer is there");
  assert.notEqual(end, -1, "the content renderer is a function with an end");
  return source.slice(start, end);
}

test("only the active file tab mounts a FileViewer", () => {
  const block = fileContentBlock();
  // The gate is the column's active tab, looked up by id: a tab with a path — or a
  // tab that is a temp file, whose whole point is that it has no path yet (the tab
  // bar's `+` makes one). Anything reaching the viewer is that column's active tab;
  // the strip never mounts them all, in one column or in two.
  assert.match(block, /const tabId = group\.activeTabId;/, "the column's active tab is what the renderer asks about");
  assert.match(block, /const tab = tabId \? panelTabById\.get\(tabId\) \?\? null : null;/, "looked up by id, not by scanning the tab list");
  // The gate is an *editor* tab, not "a tab with a path": a terminal tab carries the
  // shell's cwd as its `filePath` and the Git view carries the project, and neither
  // is a document. See components/AppShell.panel-body-kinds.test.mjs.
  assert.match(block, /const editorTab = !shellTab && tab && \(tab\.kind === "untitled" \|\| \(!tab\.kind && tab\.filePath\)\) \? tab : null;/);
  assert.doesNotMatch(block, /fileTabs\.map\(/);
  assert.equal(block.match(/<FileViewer/g)?.length, 1, "one viewer in the renderer: the columns, not the tab list");
});

test("the active viewer restores tab state and saves it with a revision", () => {
  const block = fileContentBlock();
  assert.match(block, /key=\{`\$\{editorTab\.id\}:\$\{editorTab\.viewerRevision \?\? 0\}`\}/);
  assert.match(block, /initialState=\{editorTab\.viewerState\}/);
  assert.match(block, /handleFileViewerStateChange\(\s*editorTab\.id,\s*editorTab\.viewerRevision \?\? 0,/);
});

test("closing the file panel pauses preview work and file watching without unmounting the viewer", () => {
  const block = fileContentBlock();
  assert.match(block, /previewEnabled=\{rightPanelOpen\}/);
  assert.match(block, /watchEnabled=\{rightPanelOpen\}/);
  assert.equal(block.match(/<FileViewer/g)?.length, 1, "the viewer remains mounted to preserve its state");
});

test("markdown preview links forward a PDF page fragment to the viewer", () => {
  const block = fileContentBlock();
  assert.match(block, /onOpenFile=\{\(filePath, page\) => handleOpenFile\(/);
  assert.match(block, /\{ sourceSessionId: editorTab\.sourceSessionId, page \}/);
});
