import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import reactSyntaxHighlighter from "react-syntax-highlighter";

const source = await readFile(new URL("./FileViewer.tsx", import.meta.url), "utf8");
const cssSource = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");
const appShellText = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const { Prism: SyntaxHighlighter } = reactSyntaxHighlighter;

function functionBlock(name, nextName) {
  const start = source.indexOf(`function ${name}(`);
  const end = nextName ? source.indexOf(`function ${nextName}(`, start) : source.length;
  assert.notEqual(start, -1, `${name} not found`);
  assert.notEqual(end, -1, `${nextName} not found after ${name}`);
  return source.slice(start, end);
}

for (const [name, nextName] of [
  ["ImageViewer", "formatDuration"],
  ["AudioViewer", "VideoViewer"],
  ["VideoViewer", "DocumentViewer"],
  ["DocumentViewer", "FileViewer"],
  ["TextFileViewer", null],
]) {
  test(`${name} watches through the page's shared stream and synchronizes after connecting`, () => {
    const block = functionBlock(name, nextName);
    const watch = block.indexOf("useFileWatch(");
    const connected = block.indexOf("onConnected:", watch);
    const synchronize = block.indexOf("synchronize();", connected);

    assert.ok(watch >= 0, "the shared watcher is missing");
    if (name === "TextFileViewer") {
      // A temp file has no file to watch: the text viewer is the one opened with
      // `untitled` (the tab bar's `+` makes a buffer with no path), and the
      // watcher stays shut for it. Every other viewer still watches its file.
      assert.match(block, /useFileWatch\(filePath, sourceSessionId, watchEnabled && !untitled, \{/);
    } else {
      assert.match(block, /useFileWatch\(filePath, sourceSessionId, watchEnabled, \{/);
    }
    assert.ok(synchronize > connected, "the connected synchronization is missing");
    assert.match(block, /onDisconnected: \(\) => setWatching\(false\)/);
  });
}

test("no viewer opens a file-watch connection of its own", () => {
  // A browser allows about six open connections to one host over HTTP/1.1. One EventSource
  // per open file tab used to spend them all, and a refresh's document request then queued
  // behind watchers of files nobody was looking at: the service worker answered the starved
  // navigation with a fallback page on a healthy server (e2e/offline-navigation.mjs).
  assert.doesNotMatch(source, /new EventSource/, "the watcher must go through lib/file-watch-channel.ts");
  assert.doesNotMatch(source, /getFileApiUrl\(filePath, "watch"/);
});

test("the shared watcher subscribes through the channel, and reports a removed file as a change", () => {
  const block = functionBlock("useFileWatch", "DownloadLink");
  assert.match(block, /subscribeFileWatch\(/);
  assert.match(block, /onRemoved: \(\) => handlersRef\.current\.onChange\(\{ size: 0 \}\)/);
  assert.match(block, /onDisconnect: \(\) => handlersRef\.current\.onDisconnected\(\)/);
  // The handlers are read through a ref, so a re-render does not resubscribe the file.
  assert.match(block, /\}, \[filePath, sourceSessionId, enabled\]\);/);
});

test("FileViewer forwards watcher state to every viewer implementation", () => {
  const block = functionBlock("FileViewer", "TextFileViewer");
  assert.equal(block.match(/watchEnabled=\{watchEnabled\}/g)?.length, 5);
});

test("TextFileViewer snapshots and restores lightweight tab state", () => {
  const block = functionBlock("TextFileViewer", null);
  assert.match(block, /onStateChangeRef\.current\?\.\(\{ \.\.\.viewerStateRef\.current \}\)/);
  assert.match(block, /displayMode: requestedInitialDisplayMode/);
  // The snapshot carries whether the reader chose that view, because the panel's record is
  // what the next open reads: a mode the shell picked by default must not come back dressed
  // up as the reader's choice.
  assert.match(block, /displayModePicked: initialDisplayModePicked,/);
  // The writer is the gate: it writes the view it accepted (never a switched-off one) into
  // the snapshot the shell's record is built from.
  assert.match(block, /viewerStateRef\.current\.displayMode = next;/);
  assert.match(block, /viewerStateRef\.current\.wrapLines = next/);
  assert.match(block, /viewerStateRef\.current\.scrollTop = event\.currentTarget\.scrollTop/);
  assert.match(block, /viewerStateRef\.current\.scrollLeft = event\.currentTarget\.scrollLeft/);
  assert.match(block, /content\.scrollTop = viewerStateRef\.current\.scrollTop/);
  assert.match(block, /content\.scrollLeft = viewerStateRef\.current\.scrollLeft/);
});

test("TextFileViewer resolves the preview default before the first content render", () => {
  const block = functionBlock("TextFileViewer", null);
  // The path is part of the initial-mode resolution, so a markdown file's very
  // first render after the fetch is already the preview. Deciding the default
  // after the contents arrived painted the source view for a frame first.
  assert.match(block, /resolveInitialFileDisplayMode\(initialState, initialDisplayMode, filePath, host\)/);
  assert.match(block, /useState<DisplayMode>\(requestedInitialDisplayMode\)/);
  assert.doesNotMatch(block, /updateDisplayMode\("preview"\)/);
});

test("the shell decides the mode a file opens in", () => {
  const block = functionBlock("TextFileViewer", null);
  // A **computer** is an editor, so a file opens in `Edit`: the desktop app, a browser tab
  // on a computer and the installed web app on one are the same shell, and the pointer's
  // precision is what says so. A finger (a phone, a paired phone) opens a file to be read.
  // The answer is taken once, at mount, and goes into the same resolution the path default
  // goes through.
  assert.match(block, /useState<FileViewerHost>\(\(\) => resolveFileViewerHost\(\{[\s\S]*?tauriDesktop: isTauriDesktop\(\),/);
  assert.match(block, /coarsePointer: typeof window === "undefined" \|\| !window\.matchMedia[\s\S]*?: window\.matchMedia\(COARSE_POINTER_QUERY\)\.matches,/);
  // The record says whether the reader chose the view. Only a row of the header's File Mode
  // menu marks it: the effects that move the view for a reason of their own (a preview with
  // no rendered form, a diff that resolved to no change, a line jump) leave the shell's
  // default free to answer on the next open.
  assert.match(block, /const initialDisplayModePicked =\s*initialState\?\.displayModePicked === true \|\| initialDisplayMode !== undefined;/);
  assert.match(block, /if \(options\?\.picked\) viewerStateRef\.current\.displayModePicked = true;/);
  assert.match(block, /onSelect=\{\(mode\) => updateDisplayMode\(mode, \{ picked: true \}\)\}/);
  // Automatic Diff selections still demote when no change exists, but a caller that
  // explicitly opened a changed-file row in Diff must not be silently sent to Edit by a
  // transient empty status response. The fallback remains the file's own next offered view.
  const moves = block.match(/updateDisplayMode\([^;]*\)/g) ?? [];
  assert.equal(
    (block.match(/\{\s*picked: true\s*\}/g) ?? []).length,
    1,
    "the header's menu row is the only call that claims a reader's choice",
  );
  assert.ok(moves.some((call) => /updateDisplayMode\(fallbackDisplayMode\)/.test(call)), "a non-explicit diff that resolved to no change demotes to the file's next view");
  assert.match(block, /const preserveRequestedDiff = initialDisplayMode === "diff";/);
  assert.match(block, /const diffDemoted = !preserveRequestedDiff/);
  assert.ok(moves.some((call) => /updateDisplayMode\(canEdit \? "edit" : fallbackDisplayMode\)/.test(call)), "a line jump leaves a preview with no lines for a view that has them");
  assert.match(block, /updateDisplayMode\("diff"\);/);
  // An editor default never opens a tab with no editor: the mode falls back to source
  // for a file the editor cannot hold, exactly as a preview default does for a file
  // with no rendered form.
  // A comparison is a reading view: a tab labelled "a ↔ b" that offered Edit
  // opened a second live draft of the left file, each on its own auto-save.
  assert.match(block, /const canEdit = !compareWith\n?\s*&& \(untitled \|\| \(!isBinary && !isDeletedDiff && isEditableExtension\(filePath\)\)\);/);
  assert.match(block, /displayMode === "edit" && !canEdit\s*\?\s*fallbackDisplayMode/);
  // No way into a view the app switched off, and every way is asked of the one gate
  // (lib/file-viewer-state.ts: isFileDisplayModeEnabled / enabledFileDisplayMode): the mode's
  // only writer refuses a switched-off view and answers this file's own fallback, and the
  // render demotes a mode the app no longer offers — a record written while the read view was
  // on, and anything else that names it.
  assert.match(block, /const next = enabledFileDisplayMode\(nextDisplayMode, fallbackDisplayModeRef\.current\);/);
  assert.match(block, /!isFileDisplayModeEnabled\(displayMode\)\s*\?\s*fallbackDisplayMode/);
});

test("TextFileViewer moves to the file's next view while the preview is unavailable", () => {
  const block = functionBlock("TextFileViewer", null);
  // A truncated (not fully loaded) file has no preview, so a preview default
  // must not paint a partial document or leave both switch buttons inactive.
  // A CSV/TSV table previews from its first chunk; DelimitedTable marks it incomplete.
  // The target is the file's own next view, not the read view, which is switched off.
  assert.match(block, /const hasPreview = isDelimitedTable \|\| \(!data\?\.truncated && \(isHtml \|\| isMarkdown\)\);/);
  assert.match(block, /displayMode === "preview" && !hasPreview\s*\?\s*fallbackDisplayMode/);
});

test("a Markdown buffer previews its own words, and offers Preview beside Edit", () => {
  const block = functionBlock("TextFileViewer", null);
  // A pathless buffer has no read to render: its preview is the draft it is being
  // written in, gated by the same `isMarkdown` answer the view list and the render
  // branch read — the read answers plaintext for a document with no extension, so
  // the reader's language pick is the only answer there is.
  assert.match(block, /const previewWords = untitled \? \(draft \?\? ""\) : \(data\?\.content \?\? ""\);/);
  assert.match(block, /shouldRenderMarkdownPreview \? normalizeDisplayMath\(previewWords\) : ""/);
  assert.match(block, /shouldRenderMarkdownPreview \? parseFrontmatter\(previewWords\) : null/);
  // The view list: a buffer with a rendered form offers Preview beside Edit; one
  // without it stays the editor it opens as. No source, no diff — there is no
  // record of either for a document the repository has never seen.
  assert.match(block, /\? \(hasPreview \? \["preview" as const, "edit" as const\] : \["edit" as const\]/);
  // The menu's open-time re-check asks the repository for nothing a buffer has no
  // record of: the ask would be the working tree's word on a file it never saw.
  const refresh = block.slice(block.indexOf("const refreshDiff = useCallback("));
  assert.ok(
    refresh.indexOf("if (untitled) return;") >= 0
      && refresh.indexOf("if (untitled) return;") < refresh.indexOf("fetchCompareDiff(filePath"),
    "a buffer asks the repository for no diff",
  );
});

test("markdown table tokens stay inline despite Tailwind's table utility", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      SyntaxHighlighter,
      { language: "markdown" },
      "| Name | Desc |\n| --- | --- |\n| A | first |",
    ),
  );

  assert.match(html, /class="token table[ "]/);
  assert.match(cssSource, /span\.token\.table\s*\{[^}]*display:\s*inline;/);
});

test("the viewer's state reset answers to the document, not to its own report", () => {
  // The report cycle: the viewer writes its mode / word wrap / outline / scroll into the tab's
  // record (`saveFileViewerState` in components/file-tab-state.ts), and a reset effect that
  // answers to those record values re-runs on its own report — its cleanup reports the live
  // values again, the shell writes the record again, the record moves the dependency again. The
  // console report this pins is React's "Maximum update depth exceeded", with the setState named
  // at `handleFileViewerStateChange` and the effect named at this effect's cleanup.
  const block = functionBlock("TextFileViewer", null);
  const reset = block.indexOf("const nextState: FileViewerState = {");
  assert.notEqual(reset, -1, "the view-state reset effect is present");
  const open = block.indexOf("}, [", reset);
  const close = block.indexOf("]);", open);
  assert.notEqual(open, -1, "the reset effect closes with a dependency list");
  assert.notEqual(close, -1, "the dependency list closes");
  const deps = block.slice(open, close);
  for (const name of ["filePath", "sourceSessionId", "untitled", "initialDisplayMode"]) {
    assert.ok(new RegExp(`\\b${name}\\b`).test(deps), `the reset answers to ${name}`);
  }
  for (const reported of [
    "initialScrollTop", "initialScrollLeft", "initialWrapLines",
    "initialTocOpen", "initialDisplayModePicked", "requestedInitialDisplayMode",
  ]) {
    assert.ok(!deps.includes(reported), `the reset must not answer to the self-reported ${reported}`);
  }
  // The narrow list is enough because every view the shell asks for remounts this viewer: the
  // shell keys it by the tab and the revision that a view request bumps, so the mount path
  // re-applies the record (scroll, outline, wrap, view) for the reader's own gestures.
  const appShellSource = appShellText.replace(/\r\n/g, "\n");
  assert.match(appShellSource, /key=\{`\$\{editorTab\.id\}:\$\{editorTab\.viewerRevision \?\? 0\}`\}/);
});

test("a CSV/TSV preview is its table and a binary file offers only its download (F1, F3)", async () => {
  const source = (await readFile(new URL("./FileViewer.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
  assert.match(source, /isDelimitedTable && effectiveDisplayMode === "preview" \? \(\s*<DelimitedTable/);
  assert.match(source, /\) : isBinary \? \([\s\S]*?t\("files\.binaryNoPreview"\)[\s\S]*?getFileApiUrl\(filePath, "download", sourceSessionId\)/);
  // The wrap switch is for text only, and a wide line keeps its number in view. "Text" is
  // both reading views now — the source and the editor — so the guard names both.
  assert.match(source, /\(effectiveDisplayMode === "source" \|\| effectiveDisplayMode === "edit"\) && !isBinary && \(/);
  assert.match(source, /lineNumberStyle=\{wrapLines \? FILE_LINE_NUMBER_STYLE : FILE_PINNED_LINE_NUMBER_STYLE\}/);
});
