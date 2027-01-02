import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./FileViewer.tsx", import.meta.url), "utf8");
const appShellText = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");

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
  assert.match(block, /initialState\?\.displayModePicked === true && isFileViewerDisplayMode\(initialState\.displayMode\)/);
  // The writer persists the supported view accepted by the viewer into the shell record.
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
  // after the contents arrived painted the wrong view for a frame first.
  assert.match(block, /resolveInitialFileDisplayMode\(initialState, initialDisplayMode, filePath, host\)/);
  assert.match(block, /useState<DisplayMode>\(requestedInitialDisplayMode\)/);
  assert.doesNotMatch(block, /updateDisplayMode\("preview"\)/);
});

test("the shell resolves files to Preview or Edit without a Source mode", () => {
  const block = functionBlock("TextFileViewer", null);
  assert.match(block, /resolveInitialFileDisplayMode\(initialState, initialDisplayMode, filePath, host\)/);
  assert.match(block, /useState<FileViewerHost>/);
  assert.match(block, /onSelect=\{\(mode\) => updateDisplayMode\(mode, \{ picked: true \}\)\}/);
  assert.doesNotMatch(block, /SOURCE_VIEW_ENABLED|isFileDisplayModeEnabled|offeredFileDisplayModes|enabledFileDisplayMode/);
  assert.doesNotMatch(block, /"source"/);
  assert.match(block, /const canEdit = !compareWith/);
  assert.match(block, /displayMode === "edit" && !canEdit\s*\?\s*fallbackDisplayMode/);
  assert.match(block, /displayMode === "preview" && !hasPreview\s*\?\s*fallbackDisplayMode/);
  assert.match(block, /if \(effectiveDisplayMode !== "preview" \|\| !canEdit\) return;\s*updateDisplayMode\("edit"\)/);
  assert.match(block, /const editorRevealLine = useMemo/);
  assert.match(block, /loadedLineCount = initialData\.content\.split\("\\n"\)\.length/);
  assert.match(block, /fetchContent\(filePath, \{ offset: previousOffset, reason: "page" \}\)/);
  assert.match(block, /dataLoaded \|\| !canEdit \|\| draft !== null/);
  assert.match(block, /revealLine=\{editorRevealLine\}/);
});

test("TextFileViewer moves to the file's next view while the preview is unavailable", () => {
  const block = functionBlock("TextFileViewer", null);
  // A truncated (not fully loaded) file has no preview, so a preview default
  // must not paint a partial document or leave both switch buttons inactive.
  // A CSV/TSV table previews from its first chunk; DelimitedTable marks it incomplete.
  // The target is the file's next supported view.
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
  // without it stays the editor it opens as. No diff — there is no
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
  assert.match(source, /effectiveDisplayMode === "edit" && !isBinary/);
});
