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
  assert.match(block, /dirty: !options\.written/, "the unsaved mark follows whose write landed — the app's own write leaves the disk holding the buffer, an unverifiable panel write does not");
  assert.match(block, /initialDisplayMode: "edit" as const/, "and stays in the editor, not the preview");
});

test("a tab with no path is keyed by its id, so the model and the caret stay", () => {
  // The document key is what the editor's Monaco model and its stored view state hang
  // off. A path-keyed model for a file with no path gave every temp tab the same
  // document; a key that changes when the path arrives throws the model away at the
  // exact moment of the save.
  const block = body("handleSaveUntitledAs");
  assert.match(block, /tab\.draft \?\? ""/, "the bytes saved are the buffer the reader typed");
  assert.doesNotMatch(block, /closeFileTab\(/, "the tab is not closed — that is what emptied the editor");
  assert.doesNotMatch(block, /openFileTab\(/, "and no second tab for the new path is opened");
  const named = body("handleSaveNamed");
  assert.match(named, /convertUntitledTabToFile\(request\.tabId, targetPath, buffer, \{ written: true \}\)/,
    "the tab is converted, with that buffer, once the window's write has landed");
  assert.doesNotMatch(named, /closeFileTab\(/, "the write converts the reader's tab; it never closes it");
});

test("the folder the app's window chose is validated and granted before the write", () => {
  // The app's own folder window answers the question the OS panel used to answer, so the
  // answer is a path on the server's computer — and a path is only usable once the file
  // routes are granted it. `/api/cwd/validate` is the probe the folder window already
  // answers for "Open Folder…" (it also names the macOS TCC refusals), and a refusal is
  // reported inside the window so the reader picks another folder.
  const block = body("handleSaveTargetSelect");
  assert.match(block, /chooseProjectDirectory\(directory\)/, "the picked folder is validated and granted");
  assert.match(block, /setSaveTargetError\(picked\.reason\)/, "a refusal stays in the window");
  assert.match(block, /rememberValidatedFolder\(picked\.cwd\)/, "the accepted folder is remembered");
  assert.match(block, /directory: picked\.cwd/, "and the window's own path, not the click's, is the one written into");
  assert.match(block, /setSaveNamePrompt\(/, "the name window is the next step");
});

test("the name window refuses a name the folder holds, and writes on the reader's word", () => {
  const block = body("handleSaveNamed");
  assert.match(block, /isSaveableFileName\(trimmed\)/, "a name the disk cannot hold is refused in the field");
  assert.match(block, /files\.saveFileNameEmpty|files\.saveFileNameInvalid/, "in the app's words");
  assert.match(block, /serverFileExists\(targetPath\)/, "an existing file is never replaced on a first press");
  assert.match(block, /setSaveNameExists\(true\)/, "and the commit becomes the overwrite the reader then chooses");
  assert.match(block, /writeBufferToServerFile\(targetPath, buffer, \{ overwrite: options\.overwrite === true \}\)/, "the write is the editor's write route: the file lands where the app can read it back");
  assert.match(block, /files\.saveFailed/, "a refusal is reported and the window stays open");
  assert.match(block, /files\.savedTo/, "and the success names the file");
});

test("a browser-picked document with a live handle saves back to the same file, with no window", () => {
  const block = body("handleSaveUntitledAs");
  assert.match(block, /recallWebSaveHandle\(tabId\)/, "the handle from the open sheet is remembered per tab");
  assert.match(block, /writeWithHandle\(chosen, buffer\)/, "and a save goes straight to that file, with no dialog");
  assert.match(block, /markSaveHandleLive\(tabId\)/, "the tab stays marked writable while the page holds the grant");
  assert.match(block, /files\.saveFailed/, "a handle that died is reported, and the folder window is the next step");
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
