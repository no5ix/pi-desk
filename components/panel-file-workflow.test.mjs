import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

/**
 * The panel's file workflow, asserted where it is cheap to assert: the sources.
 *
 * Four reported behaviours live across four components, and none of them is a type
 * error:
 *
 *  - the File List that came back empty after a reload (the tree's own listing was
 *    cancelled by the re-run that asked for the same folder);
 *  - the project's own folder, which the list never showed as a row;
 *  - the right-click that answered nothing on a tree row and a git row;
 *  - the unsaved mark that moved the tab's label, the Git row that a drag could
 *    reorder, and the Markdown commands that occupied a row above the editor.
 *
 * The app's established way for wiring is the source: a merge that drops a listener,
 * a mount, or a gate fails here, in one second, and not in a browser at 4x speed.
 * `e2e/file-list-restore.mjs` and `e2e/markdown-commands.mjs` measure the same
 * behaviour where only a browser can.
 */
const read = (rel) => readFile(new URL(`../${rel}`, import.meta.url), "utf8");

const explorer = await read("components/FileExplorer.tsx");
const shell = await read("components/AppShell.tsx");
const viewer = await read("components/FileViewer.tsx");
const tabBar = await read("components/TabBar.tsx");
const editor = await read("components/CodeEditor.tsx");
const menu = await read("components/MarkdownMenuButton.tsx");
const css = await read("app/native-theme.css");

// ── the File List that survived a reload ─────────────────────────────────────

test("the tree answers a re-activation with the listing it already asked for", () => {
  // The reload path: the panel mounts, the tree is told it is active, the panel's
  // folder probe lands, and the effect runs a second time for the same signature.
  // The second run used to cancel the first request and never start a new one —
  // "No files found" on every reload.
  assert.match(explorer, /const listingRequestRef = useRef<\{ signature: string; promise: Promise<FileNode\[\]> \} \| null>\(null\)/);
  assert.match(explorer, /if \(running && running\.signature === signature\) \{\s*\/\/[^\n]*\n\s*running\.promise\.then\(settle, fail\);\s*return;\s*\}/,
    "the same request is joined, not cancelled");
  for (const handler of ["settle", "fail"]) {
    const block = explorer.match(new RegExp(`const ${handler} = \\(entries?: [\\s\\S]*?\\n    \\};|const ${handler} = \\((?:entries: FileNode\\[\\]|e: unknown)\\) => \\{[\\s\\S]*?\\n    \\};`));
    assert.ok(block, `the ${handler} handler is in the effect`);
    assert.match(block[0], /listingRequestRef\.current\?\.signature !== signature/,
      `a ${handler} for a superseded folder paints nothing`);
  }
  // A failure clears its own request, so the retry's row can ask again.
  assert.match(explorer, /const fail = \(e: unknown\) => \{[\s\S]*?listingRequestRef\.current = null;\s*\}/);
});

test("the tree reads its folder through the panel's read rule, and says what a slow read was", () => {
  // `lib/panel-read-rule.ts` is the one rule for "does this panel need a read"; the
  // tree is one of its two callers. A timeout is a request the browser never sent.
  assert.match(explorer, /needsPanelRead\(listedSignatureRef\.current, asked\)/);
  assert.match(explorer, /panelReadFolderChanged\(listedSignatureRef\.current, cwd\)/);
  assert.match(explorer, /setError\(isRequestTimeout\(e\) \? words\(\) : errorMessage\(e\)\)/);
  assert.match(explorer, /translateRef\.current\("files\.listTimeout"\)/,
    "the words are named at the answer, not in the effect's dependencies");
});

// ── the project's own folder, as the first row ───────────────────────────────

test("the list shows the project's folder as its first row", () => {
  // The tree used to render the folder's *contents* at the top level: the folder the
  // panel was about had no row, so the path the header showed had nothing to click,
  // and the tree had no top to scroll back to.
  assert.match(explorer, /const projectRootNode = useMemo<FileNode>\(/);
  assert.match(explorer, /isDir: true/);
  assert.match(shell, /<FileExplorer/, "the shell mounts the tree");
  // One row, and the row owns the listing the tree already made: a root that listed
  // its own folder asked for the root a second time on every refresh.
  assert.match(explorer, /node=\{projectRootNode\}/);
  assert.match(explorer, /managedChildren/);
  assert.match(explorer, /const children = managedChildren \? \(node\.children \?\? \[\]\) : localChildren;/);
  assert.match(explorer, /if \(managedChildren\) return;/, "a managed row never lists itself");
  // The project's folder is the one folder that is open when the list opens.
  assert.match(explorer, /setExpandedPaths\(new Set\(\[cwd\]\)\)/);
});

// ── right-click, everywhere a row lives ──────────────────────────────────────

test("a right-click on a file row opens the row's own menu", () => {
  // The row's ⋮ already built the menu; the gesture now opens the same one, through
  // the same function, anchored to the same row. A row being renamed or typed into
  // leaves the pointer to the field.
  assert.match(explorer, /onContextMenu=\{\(event\) => \{\s*if \(!actions\) return;[\s\S]*?actions\.openMenu\(event\.currentTarget, node\)/);
  assert.match(explorer, /target\?\.closest\("input, textarea, select, \.file-tree-create-row"\)/);
  assert.match(explorer, /event\.preventDefault\(\);\s*event\.stopPropagation\(\);/,
    "the gesture is answered, and the desktop's native menu is not opened on top of it");
  assert.match(explorer, /openMenu: \(anchor: Element, node: FileNode\) => openRowMenu\(anchor, buildRowMenu\(node\)\)/,
    "one builder for both doors");
});

test("the ignored rows carry no mark: the dimmed name and its tip are the fact", () => {
  // "Git excluded" on every ignored row cost the name 70px in a narrow panel; the
  // circle-slash that replaced it cost the row a third saying of what the dimmed name
  // and the name's own tooltip already say. The mark is gone, and so is its CSS.
  assert.ok(!/file-tree-hidden-tag/.test(explorer), "no excluded mark in the tree");
  assert.ok(!/IgnoredIcon/.test(explorer), "and no glyph kept for a row that draws none");
  assert.ok(!/\.file-tree-hidden-tag/.test(css), "no rules for markup that no longer exists");
  assert.ok(!/files\.gitExcluded/.test(shell), "no Git-excluded label in the shell's header");
  assert.ok(!/files\.gitExcluded/.test(explorer), "none in the tree either");
  assert.match(explorer, /HIDDEN_ENTRY_OPACITY = 0\.55/, "the dim that carries the fact is the one it always was");
});

// ── the File List header, without a field that filtered nothing ──────────────

test("the header's dead filter field is gone, and the working filter is one press away", () => {
  // The input's value went into state no listing read: typing in it changed nothing.
  // The tree's own search (names as you type, and the workspace's content search) is
  // what filters, and the row now opens it.
  assert.ok(!/context-panel-file-filter/.test(shell), "no dead filter input in the header");
  assert.ok(!/fileExplorerQuery/.test(shell), "and no state keeping its words");
  assert.ok(!/context-panel-file-filter/.test(css), "and no rules for markup that no longer exists");
  assert.match(shell, /onClick=\{\(\) => setExplorerSearchOpen\(!explorerSearchOpen\)\}/);
  assert.match(shell, /aria-pressed=\{explorerSearchOpen\}/);
  assert.match(shell, /fileSearchOpen=\{explorerSearchOpen\}/, "the tree is the one that answers");
});

// ── the tab strip: the mark's slot, and the row the app owns ─────────────────

test("the unsaved mark never moves the tab's label", () => {
  // The dot used to be mounted only while dirty, so the label jumped 7px at the first
  // keystroke and again at Save. One span, always there; the state is its ink.
  assert.match(tabBar, /className=\{`file-tab-dirty\$\{tab\.dirty \? " is-dirty" : " is-clean"\}`\}/);
  assert.match(css, /\.file-tab-dirty\.is-dirty \{\s*background: currentColor;\s*\}/);
  assert.match(css, /\.file-tab-dirty\.is-clean \{\s*background: transparent;\s*\}/);
  // The transient "Saved" word is gone: a state that leaves in a second is not news
  // about a document; the dot leaving is.
  assert.ok(!/tabBar\.saved|file-tab-saved/.test(tabBar), "no Saved word in the strip");
});

test("the Git row is pinned: no drag, no close button, and the press is the way out", () => {
  assert.match(tabBar, /const isPinned = tab\.kind === "git";/);
  assert.match(tabBar, /data-pinned=\{isPinned \? "true" : undefined\}/);
  assert.match(tabBar, /draggable=\{Boolean\(onReorderTab\) && !isPinned\}/, "a pinned row is not a drag handle");
  assert.match(tabBar, /if \(isPinned\) return;/, "and it is not a drop target");
  // The row wears no close button, so pressing the row that is showing is what puts
  // the view away — and pressing it again brings the repository back.
  assert.match(tabBar, /className="file-tab-close"[\s\S]*?hidden=\{isPinned\}/,
    "the row wears no × : a pinned row with a close button is a row a drag can close");
  assert.match(shell, /if \(gitPanelOpen\) \{\s*setGitPanelOpen\(false\);\s*return;\s*\}/);
  assert.match(shell, /const pinnedPanelTabIds = useMemo\(/);
  assert.match(shell, /movePanelTab\(panelTabs\.map\(\(tab\) => tab\.id\), source, target, after, pinnedPanelTabIds\)/);
  assert.match(shell, /if \(isPinnedPanelTabId\(source, pinnedPanelTabIds\) \|\| isPinnedPanelTabId\(target, pinnedPanelTabIds\)\) return;/,
    "a cross-column drag refuses the pinned row too");
  assert.match(css, /\.file-tab--git \{[\s\S]*?cursor: default;/);
});

// ── the documents the disk does not know ─────────────────────────────────────

test("a document's persistence is written on the tab, and the header asks the record", () => {
  // The tab's name is not the fact. `Untitled-3` with a path is a saved scratch
  // buffer; `notes.txt` from the browser's sheet is a document whose Save opens a
  // panel. `lib/editor/document-persistence.ts` is the vocabulary, and the tab is
  // where the save key reads it.
  assert.match(tabBar, /persistence\?: DocumentPersistence;/);
  assert.match(shell, /persistence: "scratch",/, "a new file says it is a scratch buffer");
  assert.match(shell, /persistence: picked\.handle \? "browser-file-handle" : "browser-file-readonly"/,
    "a picked file says whether the browser gave a way back");
  assert.match(shell, /persistence: "browser-file-handle" as const/, "a save through a handle records the handle's document");
  assert.match(shell, /persistence: "workspace-file" as const/, "Save As ends the scratch life");
  assert.match(shell, /persistencePathNoteKey\(persistenceForTab\(editorTab\), editorTab\.filePath \?\? ""\)/,
    "the header's sentence comes from the record, not from the tab's label");
  assert.match(shell, /needsSaveTarget\(persistenceForTab\(editorTab\), hasDocumentTarget\(editorTab\)\)/,
    "the shell offers a saver exactly where a target is needed — and a target is a path **or** the handle this page holds for the tab, so the browser's picked file is never asked for a place twice");
  assert.match(shell, /onWriteDocument=\{writesPickedDocumentTab\(editorTab\)\n\s*\? \(buffer: string\) => writePickedDocument\(editorTab\.id, buffer\)\n\s*: undefined\}/,
    "a picked file with a live handle is handed a writer: the viewer's machine writes that file, so Cmd+S saves itself and auto-save runs");
});

test("a pathless document is in the panel's record, text and all", async () => {
  // A file tab is a pointer; a document with no path has nowhere else to live, and a
  // reload used to throw the draft away.
  const panelHook = await read("hooks/usePanelWorkspace.ts");
  const panelRecord = await read("lib/panel-workspace.ts");
  assert.match(panelHook, /documentTabs: options\.fileTabs\n\s*\.filter\(\(tab\) => tab\.kind === "untitled" && isPathlessDocument\(tab\.persistence, tab\.filePath\)\)/);
  assert.match(panelHook, /\[\.\.\.fileTabsFromWorkspace\(workspace\), \.\.\.documentTabsFromWorkspace\(workspace\)\]/);
  assert.match(panelRecord, /MAX_PANEL_DOCUMENT_TEXT = 200_000/, "the text is capped: a fat draft must not cost the whole panel");
});

// ── the editor's own two fixes ───────────────────────────────────────────────

test("a language's tokenizer is registered once, and a failure is retryable", () => {
  // Two editors opening at once asked for the same language twice. One map, one
  // promise per language, and a failure that leaves nothing marked: an editor that
  // paints in plain text while the tokens arrive is the report this pins.
  assert.match(editor, /const languageRegistrations = new Map<string, Promise<void>>\(\)/);
  assert.match(editor, /function loadLanguageTokenizer\(language: string\): Promise<void>/);
  assert.match(editor, /const running = languageRegistrations\.get\(language\);\s*if \(running\) return running;/);
  assert.match(editor, /if \(languageRegistrations\.get\(language\) === request\) languageRegistrations\.delete\(language\)/,
    "a failed registration is asked for again, not trusted");
  assert.match(editor, /loadLanguageTokenizer\(language\)\.then\(\(\) => monaco\)/,
    "the editor's module is handed over only after the tokenizer settled");
});

test("the Markdown commands left the editor's surface and the notice strip with them", () => {
  assert.ok(!/MarkdownToolbar|markdown-toolbar|markdownNotice/.test(viewer),
    "no row of fifteen buttons, and no strip under it, above the buffer");
  assert.match(viewer, /<MarkdownMenuButton/);
  assert.match(viewer, /const markdownMenuShown = isMarkdown && canEdit && effectiveDisplayMode === "edit";/,
    "the menu is offered for the document this header belongs to, and for no other");
  assert.ok(!/<MarkdownMenuButton/.test(shell),
    "over the Git view, or over a shell, the Markdown button is gone: the panel's top strip is shared with them, and the button lives in the file's own header now");
  assert.match(menu, /MARKDOWN_COMMANDS/);
  assert.match(menu, /t\(command\.titleKey\)/);
  assert.match(menu, /chordLabel\(keys, isMac\)/, "the row's key is the key that is registered");
  assert.match(menu, /if \(!settings\.enabled\) return null;/, "the master switch closes the door");
  assert.match(css, /\.markdown-menu-button \{/);
  assert.ok(!/\.markdown-toolbar-button/.test(css), "the toolbar's rules left with the toolbar");
});

// ── the Save of a document the disk does not know, at the gesture's owner ─────

test("one Ctrl+S answers one document, and a new file's Save asks for a place", () => {
  // The gesture used to be a capture listener on `window`, mounted by every viewer
  // the panel keeps mounted: a press in one file saved every open file, and opened
  // the OS panel for every scratch buffer in the strip. It also answered *nothing*
  // for a new file, because the editor's own binding ran `saveDraft()` and the
  // auto-save declines a buffer with no path.
  assert.ok(!/window\.addEventListener\("keydown", onKeyDown, true\)/.test(viewer),
    "no viewer mounts a window-wide save listener");
  assert.match(viewer, /const saveFromGesture = useCallback\(\(event: KeyboardEvent\) => \{/);
  assert.match(viewer, /if \(target\?\.closest\("\.monaco-editor"\)\) return;/,
    "a keypress that arrives through an editor is the editor's, which has answered it");
  assert.match(viewer, /row\.addEventListener\("keydown", saveFromGesture\)/,
    "the handler is the viewer's own row, not the window");
  assert.match(viewer, /onSave=\{\(\) => void \(untitled && !onWriteDocument \? saveUntitled\(\) : saveDraft\(\)\)\}/,
    "the editor's own Save routes by what the document is: a place of its own (path or handle) is written, a document with none is named");
  assert.match(viewer, /saveLabelKey=\{saveLabelKey\}/,
    "the untitled branch is the one that renders a pathless document, and it carries the word");
});

test("the viewer's hooks sit above its early returns", () => {
  // The viewer's first render is the loading card: `data` is null and it returns.
  // A hook below that return is a hook the first render never calls, and the render
  // after that one is a changed hook order — React throws (#310), and the panel that
  // "went blank when a file opened" carries no clue that points here.
  const textBody = viewer.slice(viewer.indexOf("function TextFileViewer({"));
  const returns = [
    textBody.indexOf("if (loading || (requestedInitialDisplayMode"),
    // The component's own error return: a block, not the read handler's guard
    // (`if (error && !isDeletedDiff) return;`), which sits above it in the file.
    textBody.indexOf("if (error && !isDeletedDiff) {"),
    textBody.indexOf("if (!data && !isDeletedDiff) return null;"),
  ];
  for (const needle of ["const onCommandsRef = useRef(onCommands);", "const canEdit = untitled ||"]) {
    const at = textBody.indexOf(needle);
    assert.ok(at >= 0, `${needle} is in the viewer`);
    for (const [index, ret] of returns.entries()) {
      assert.ok(ret > at, `the hook at ${at} is above early return ${index} at ${ret}`);
    }
  }
});
