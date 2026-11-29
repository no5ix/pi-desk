import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// A new file, typed into, saved.
//
// The reader's loop was: New File, type, Cmd/Ctrl+S, choose a folder in the panel that
// opens — and the editor went blank. The tab that held the words was closed and a tab
// for the new path was opened in its place, so the Monaco model, the caret and every
// undo step went with it. The file on disk was right. The screen was empty, and the
// words the reader had just typed were gone from the buffer they were looking at.
//
// The shape that fixes it is one tab, not two: the untitled tab is *converted* in place,
// so the document identity — the tab id, which is what the editor's model and the
// stored view state are keyed by — never changes, the buffer stays the reader's own
// words, and the tab keeps its unsaved mark because a save through a native panel is
// not the app's own write.

const source = (await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");

/** The body of a `const name = useCallback(...)` / `function name(...)` definition. */
function body(name) {
  const start = source.indexOf(`const ${name} = useCallback(`);
  assert.notEqual(start, -1, `${name} is in the shell`);
  const open = source.indexOf("{", source.indexOf("=>", start));
  let depth = 0;
  let i = open;
  for (; i < source.length; i++) {
    if (source[i] === "{") depth += 1;
    else if (source[i] === "}") {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  return source.slice(open, i + 1);
}

test("saving a temp file converts the tab in place; the tab id survives", () => {
  const block = body("convertUntitledTabToFile");
  assert.match(block, /tab\.id === tabId/, "the tab is found by its id and rewritten, never replaced");
  assert.match(block, /filePath,/, "it gains the path");
  assert.match(block, /label: getFileName\(filePath\)/, "its row becomes the file's name");
  assert.match(block, /kind: undefined/, "it stops being a temp buffer");
  assert.match(block, /draft: buffer/, "and keeps the reader's own words");
  assert.match(block, /dirty: true/, "a panel-panel save is not the app's write, so the tab keeps its unsaved mark");
  assert.match(block, /initialDisplayMode: "edit" as const/, "and stays in the editor, not the preview");
});

test("a tab with no path is keyed by its id, so the model and the caret stay", () => {
  // The document key is what the editor's Monaco model and its stored view state hang
  // off. A path-keyed model for a file with no path gave every temp tab the same
  // document; a key that changes when the path arrives throws the model away at the
  // exact moment of the save.
  const block = body("handleSaveUntitledAs");
  assert.match(block, /tab\.draft \?\? ""/, "the bytes saved are the buffer the reader typed");
  assert.match(block, /convertUntitledTabToFile\(tabId, targetPath, buffer\)/, "the tab is converted, with that buffer");
  assert.doesNotMatch(block, /closeFileTab\(/, "the tab is not closed — that is what emptied the editor");
  assert.doesNotMatch(block, /openFileTab\(/, "and no second tab for the new path is opened");
});

test("the desktop save authorizes the picked path before it writes", () => {
  const block = body("handleSaveUntitledAs");
  assert.match(block, /authorizePickedPath/, "the folder the panel chose is granted to the file routes");
  assert.match(block, /writeTextFileNative/, "and the bytes go out through the desktop writer");
  assert.match(block, /files\.saveFailed/, "a refusal is said in the app's words");
});

test("a browser-picked document saves back to the same file, and asks when it cannot", () => {
  const block = body("handleSaveUntitledAs");
  assert.match(block, /recallWebSaveHandle\(tabId\)/, "the handle from the open sheet is remembered per tab");
  assert.match(block, /writeWithHandle\(chosen, buffer\)/, "and a save goes straight to that file, with no dialog");
  assert.match(block, /supportsNativeSaveDialog\(\)/, "everywhere else the browser is asked for a target");
  assert.match(block, /pickNativeSaveTarget\(tab\.label\)/, "where the browser has a directory handle, the panel is asked for one");
  assert.match(block, /rememberWebSaveHandle\(tabId, target\.handle\)/, "and the answer is remembered, so the next save does not ask");
  assert.match(block, /saveTextThroughBrowser\(tab\.label, buffer\)/, "where it has none, the save is a download the reader can see");
  assert.match(block, /files\.downloadedTo/, "and the app says which");
});

test("a new temp file is named by its id, not by the translated label", () => {
  const block = body("handleNewUntitledFile");
  assert.match(block, /nextUntitledDocumentId\(\)|untitledTabId\(/, "the tab's id is `untitled:n`, in every language");
  assert.doesNotMatch(block, /=== "Untitled"/, "a translated row name is not an identifier");
});

test("the panel's viewer is given the document key the tab owns", () => {
  assert.match(source, /documentKey=\{/, "the viewer receives the document's key");
  const viewer = source.slice(source.indexOf("<FileViewer"), source.indexOf("<FileViewer") + 4000);
  assert.match(viewer, /documentKey=\{/, "on the shell's own FileViewer");
  assert.match(viewer, /languageOverride=\{/, "with the language this document is shown in");
  assert.match(viewer, /indentOverride=\{/, "and the indentation this document uses");
});
