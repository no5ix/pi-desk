import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, existsSync } from "node:fs";

// Opening something the project does not contain, from the two surfaces that ask
// for it: the panel strip's `+` (a terminal, a file, a folder, a temp file) and
// the file list's `Open Project/Folder` (a folder, then every project the app
// knows).
//
// The desktop asks the OS panel, which answers with a path — a path the user
// chose with their own hand, which is exactly why it is not an authorization, so
// it goes through a route that grants it. The browser opens the app's own file
// window (the folder window's sibling, `mode="file"`), which reads the server's
// disk: its answer is a path too, the file's folder is granted through
// `/api/cwd/validate`, and the tab is a normal file tab that reads and auto-saves
// at it — no OS sheet pops out from under the page. Folders get the app's own
// folder window (the one "Add project" uses) and a **tab of its own** at
// `?cwd=…&files=1`. Both surfaces open a file; the row's title says which window
// is coming.

const appShell = readFileSync(new URL("./AppShell.tsx", import.meta.url), "utf8");
const fileListProjectMenu = readFileSync(new URL("./FileListProjectMenu.tsx", import.meta.url), "utf8");
const fileViewer = readFileSync(new URL("./FileViewer.tsx", import.meta.url), "utf8");
const desktopNative = readFileSync(new URL("../lib/desktop-native.ts", import.meta.url), "utf8");
const initialNav = readFileSync(new URL("../lib/initial-navigation.ts", import.meta.url), "utf8");

function blockIn(source, start, end, label) {
  const from = source.indexOf(start);
  assert.ok(from >= 0, `${label}: ${start} is there`);
  const to = source.indexOf(end, from);
  assert.ok(to > from, `${label}: ${end} follows it`);
  return source.slice(from, to);
}
const block = (start, end, label) => blockIn(appShell, start, end, label);

test("the strip's menu offers a terminal, a file, a folder and a temp file", () => {
  const items = block("const tabOpenMenuItems = useMemo", "const filesProjectMenuRows = useMemo", "the `+` menu's rows");
  for (const key of ["tabBar.openTerminal", "tabBar.openFile", "tabBar.openFolder", "files.newTempFile"]) {
    assert.match(items, new RegExp(`translate\\("${key}"\\)`), `the menu has ${key}`);
  }
  assert.match(items, /const cwd = panelCwd;[\s\S]*?if \(cwd\) \{[\s\S]*?id: "terminal",[\s\S]*?handleOpenTerminal\(cwd, \{ newTab: true \}\)/,
    "the shell row opens in the folder the panel owns, and is dropped only when the panel has no folder");
  assert.match(items, /id: "open-file",[\s\S]*?id: "open-folder",/,
    "the menu is the panel's, so the conversation's workspace kind never drops its rows");
  // The row works on both surfaces. The desktop's click opens the OS panel and the
  // answer is a path; the browser's click opens the app's own file window, which
  // reads the server's disk and answers with a path as well, so the tab is a normal
  // file tab on both. The title on the row says which window is coming. What must
  // not come back is the **disabled** web row: it sent the reader to another app for
  // a file this one opens, edits and saves.
  assert.match(items, /id: "open-file",[\s\S]*?disabled: false,[\s\S]*?title: desktopMode\s*\?\s*translate\("tabBar\.openFileTitle"\)\s*:\s*translate\("tabBar\.openFileBrowserTitle"\)/,
    "Open File works on the desktop and in the browser, and the row names the sheet it opens");
  assert.doesNotMatch(items, /disabled: !desktopMode/, "the web's row is not a pointer at another app");
  assert.match(items, /onSelect: \(\) => void handleOpenFileFromComputer\(\)/, "one handler, which asks which surface it is on");
  assert.match(items, /handleOpenFolderFromComputer\(\{ newTab: !desktopMode \}\)/, "the web opens the project in a tab of its own; the desktop replaces this one");
  assert.match(items, /id: "new-temp",[\s\S]*?onSelect: handleNewUntitledFile/, "the temp file is the menu's last row");
  assert.match(appShell, /setWebFolder\(\{ newTab: options\.newTab === true \}\)/, "the web's folder window remembers which gesture opened it");
});

test("a temp file is created un-named, edited, and written through the app's own windows", () => {
  const open = block("const handleNewUntitledFile = useCallback", "const handleSaveUntitledAs", "the temp file's open");
  // The number is counted by tab **id**, and the id is minted in its own callback, so
  // the two halves of the rule are read where they live.
  const numbering = block("const nextUntitledDocumentId = useCallback", "const handleNewUntitledFile = useCallback", "the temp file's numbering");
  assert.match(numbering, /nextUntitledIndex\(\s*fileTabsRef\.current\.filter\(\(tab\) => tab\.kind === "untitled"\)\.map\(\(tab\) => tab\.id\),\s*\)/,
    "numbered past every temp tab open, by tab id — the label is translated (`未命名-1`), so a counter that reads labels reuses a name the moment the app is not English");
  assert.match(numbering, /untitledTabId\(/, "and the id is the tab-id shape the tab state and the viewer agree on");
  assert.match(open, /const id = nextUntitledDocumentId\(\);[\s\S]*?openUntitledDocumentTab\(\{\s*id,/,
    "the id is the document's identity: the model, the caret and the stored position follow it");
  // The tab itself is opened by one callback the temp file and the browser's picked file
  // share, so its shape is asserted there: a tab with no path, the buffer as its draft,
  // and the panel on it.
  const openTab = block("const openUntitledDocumentTab = useCallback", "const nextUntitledDocumentId = useCallback", "the pathless tab's opening");
  assert.match(openTab, /kind: "untitled" as const/, "the tab is a temp file, not a path");
  assert.match(openTab, /filePath: "",/, "and there is no path to read at, watch, or auto-save");
  assert.match(openTab, /draft: text,\n\s*dirty: text !== "",/, "the text is the tab's buffer, and a buffer with words in it is unsaved");
  assert.match(openTab, /initialDisplayMode: "edit" as const,/, "a document opens in the editor, not in a read view it cannot use");
  assert.match(open, /setGitPanelOpen\(false\);[\s\S]*?setRightPanelOpen\(true\);/, "and the panel opens on it, not on the Git tab");

  const save = block("const handleSaveUntitledAs = useCallback", "const handleOpenFileFromComputer", "the temp file's save");
  assert.match(save, /const buffer = tab\.draft \?\? "";/, "the shell writes the editor's buffer, mirrored through onDraftChange");
  // The window that answers "where?" is the app's own folder window, on the desktop and
  // in the browser alike. The OS panel is what used to answer, and it cost the page two
  // things: the reader's keyboard went to Finder (or Explorer), and a browser never
  // reports the folder it picked, so the saved tab carried a name and no path the editor
  // could open back. The app's window reads the server's disk, so its answer is a path.
  assert.match(save, /setSaveTargetPick\(\{ tabId, buffer, suggestedName: suggestedSaveFileName\(tab\) \}\)/,
    "the app's folder window opens, carrying the tab, its buffer and a name built from the buffer's syntax");
  assert.doesNotMatch(save, /selectSavePathNative\(|pickNativeSaveTarget\(|showSaveFilePicker\(|saveTextThroughBrowser\(|writeTextFileNative\(/,
    "no operating system sheet on any surface: not the native panel, not the browser's picker, not a download");
  // The tab is converted, not replaced. Closing the temp tab took the buffer with it —
  // the buffer lived in the tab being deleted — and the tab opened for the new path
  // carried none of it and had to read a path nothing had granted: the editor emptied
  // itself the moment the reader saved. Keeping the tab id keeps the tab, its editor
  // document, the caret and the undo stack, and carries the buffer onto the path.
  assert.doesNotMatch(save, /prev\.filter\(\(item\) => item\.id !== tabId\)/,
    "no close-and-reopen on a save: that is the flow that emptied the editor");
  assert.match(save, /recallWebSaveHandle\(tabId\)[\s\S]*?await writeWithHandle\(chosen, buffer\)/,
    "the one case with no window: a file this page already holds a handle for is written where it lies");
  assert.match(save, /return false;\n\s*\}, \[fileTabs, markSaveHandleLive, translate\]\);/,
    "the gesture is not finished when this returns: the window's commit writes, so the buffer keeps its unsaved mark here");
  // The folder the window named is adopted the way every other folder in the app is:
  // `/api/cwd/validate` probes it (macOS TCC refuses Desktop, Documents, Downloads) and
  // grants it to the file routes. A refusal is reported in the window, not in a notice,
  // because the reader goes up a level and picks again.
  const folder = appShell.slice(appShell.indexOf("const handleSaveTargetSelect = useCallback("));
  assert.match(folder, /chooseProjectDirectory\(directory\)/, "the folder is validated and granted before anything is written");
  assert.match(folder, /setSaveTargetError\(picked\.reason\)/, "a refused folder is said in the window");
  assert.match(folder, /setSaveNamePrompt\(\{[\s\S]*?directory: picked\.cwd,[\s\S]*?suggestedName: request\.suggestedName,/, "and only an accepted folder opens the name window, with the request intact");
  const named = block("const handleSaveNamed = useCallback", "  /**\n   * A folder becomes the folder the **panel** shows.", "the name window's commit");
  assert.match(named, /isSaveableFileName\(trimmed\)/, "an unbuildable name is refused in the field");
  assert.match(named, /const targetPath = joinFilePath\(request\.directory, trimmed\);/, "the path is joined from the folder the server reported");
  assert.match(named, /serverFileExists\(targetPath\)/, "a name the folder already holds is asked about before the write");
  assert.match(named, /setSaveNameExists\(true\);[\s\S]*?files\.saveFileNameExists/, "and the commit becomes an overwrite, said in the window");
  assert.match(named, /const buffer = fileTabs\.find\(\(item\) => item\.id === request\.tabId\)\?\.draft \?\? request\.buffer;/,
    "the bytes written are the tab's buffer now, not the snapshot the Save gesture captured");
  assert.match(named, /writeBufferToServerFile\(targetPath, buffer, \{ overwrite: options\.overwrite === true \}\)/, "the write is the editor's own write route");
  assert.match(named, /convertUntitledTabToFile\(request\.tabId, targetPath, buffer, \{ written: true \}\);/,
    "the temp tab becomes the file's tab in place: the editor on screen is the file that was just saved");
  assert.match(named, /files\.saveFailed/, "a refusal is said in the app's words, and the window stays open");
  // The web, in the order the browser allows: a handle the save panel already
  // gave this tab writes with no dialog; the app's windows answer everywhere else,
  // and the notice says what happened.
  assert.match(save, /recallWebSaveHandle\(tabId\)/, "the handle from the browser's picker is remembered per tab");
  assert.match(save, /markSaveHandleLive\(tabId\)/, "and the tab is marked writable while the page holds it");

  // The viewer owns the buffer. A temp tab fetches nothing, watches nothing,
  // auto-saves nothing, and is editable with no path and no extension.
  assert.match(fileViewer, /if \(untitled\) \{\n\s*setError\(null\);[\s\S]*?setLoading\(false\);\n\s*return;\n\s*\}/, "the load is skipped, not warned about");
  assert.match(fileViewer, /useFileWatch\(filePath, sourceSessionId, watchEnabled && !untitled,/, "no watcher on a file that does not exist");
  // The auto-save gate moved out of the component's effect into the auto-save
  // machine's `enabled` (see `lib/editor/auto-save.ts`), so it is written on the
  // refs: the machine outlives the render that built it, and a gate closed over a
  // render's `untitled` would save a temp buffer the moment the tab is renamed.
  // The same two guards, the same rule — naming a pathless buffer is a decision.
  assert.match(fileViewer, /if \(untitledRef\.current && !shellWriterRef\.current\) return false;[\s\S]*?if \(displayModeRef\.current === "edit"\) return true;[\s\S]*?if \(displayModeRef\.current === "diff"\) return editableDiffRef\.current;/,
    "no auto-save of a scratch buffer: naming it is a decision, not a side effect. A file the browser picked with a live handle is not in that class — it has a place, so it saves itself");
  // The shell owns the tabs, and the panel reads the saver through a ref, so the
  // window's keystroke listener is bound once for every column's tab.
  assert.match(fileViewer, /const saved = await saveAs\(\);/, "Cmd/S hands the save to the shell, which owns the tabs (the callback is read from the ref, so the keystroke listener is registered once)");
  assert.match(fileViewer, /setSaveState\(dirty \? "dirty" : "clean"\);/, "a cancel leaves the buffer dirty, exactly as it was");
  // The gesture routes by what the document is, in both of its owners: the row's
  // listener outside Monaco, and Monaco's own Ctrl+S. `saveDraft()` on a buffer with no
  // path declines in silence — the Save that answered nothing.
  assert.match(fileViewer,
    /if \(untitledRef\.current && !shellWriterRef\.current\) \{\n\s*void saveUntitled\(\);\n\s*return;\n\s*\}\n\s*void saveDraft\(\);/,
    "the row's gesture is Save As only for a document with no place of its own; a file, and the browser's picked file with a live handle, are written where they lie — never a write beside a path it does not have");
  assert.match(fileViewer, /onSave=\{\(\) => void \(untitled && !onWriteDocument \? saveUntitled\(\) : saveDraft\(\)\)\}/,
    "and the editor's own Ctrl+S routes the same way");
  assert.match(fileViewer, /const canEdit = !compareWith\n?\s*&& \(untitled \|\| \(!isBinary && !isDeletedDiff && isEditableExtension\(filePath\)\)\);/, "a nameless buffer is editable: there is no extension to refuse it, and a comparison tab is read-only, so it opens no second draft of its left file");

  const saver = block("const handleSaveNamed = useCallback", "  /**\n   * A folder becomes the folder the **panel** shows.", "the name window's commit");
  assert.match(saver, /convertUntitledTabToFile\(request\.tabId, targetPath, buffer, \{ written: true \}\);/,
    "and on every surface the answer is the same tab, converted: the file's tab, holding the buffer that was typed");
  const viewer = block("<FileViewer\n          key=", "watchEnabled={rightPanelOpen}", "the viewer's props");
  assert.match(viewer, /onSaveAs=\{needsSaveTarget\(persistenceForTab\(editorTab\), hasDocumentTarget\(editorTab\)\)\n\s*\? \(\) => handleSaveUntitledAs\(editorTab\.id\)\n\s*: undefined\}/,
    "the saver is the tab the column shows, and the rule is the document's: a scratch buffer and a picked file the browser gave no handle to ask for a place; a document the app can write does not");
  assert.match(fileViewer, /const saveAsRef = useRef\(onSaveAs\);/,
    "the saver is read through a ref: the shell hands a fresh closure per render, and a gesture that captured an old one would ask for the wrong tab");
  assert.match(viewer, /untitled=\{editorTab\.kind === "untitled"\}/, "AppShell tells the viewer this tab has no path");
  assert.match(viewer, /initialDraft=\{editorTab\.draft \?\? null\}/, "switching tabs, or columns, keeps the buffer");
  // A tab with no path reaches the viewer only as a temp file. `filePath` alone is
  // not "a document": a terminal tab carries the shell's cwd there, and a viewer
  // for it reads a directory and reports a dirty state for a tab the shell has no
  // file tab for — one shell render per report (AppShell.panel-body-kinds).
  assert.match(appShell, /if \(!content && editorTab\)/, "the column shows a viewer for an editor tab");
  assert.match(appShell, /const editorTab = !shellTab && tab && \(tab\.kind === "untitled" \|\| \(!tab\.kind && tab\.filePath\)\) \? tab : null;/,
    "a temp file (no path) and a file tab (no kind) are the editors; a terminal, Git, artifact or side tab is not");
  // The report this pins: "I opened the file, pressed Cmd+S, it asked me to save as
  // another file, and the content was deleted". A pathless tab's buffer **is** the
  // document (`value={draft ?? content}`, and a pathless document's `content` is empty),
  // so clearing the buffer on a save that left the tab pathless showed the reader an
  // empty editor over the words they had just saved. Saving writes; it never erases.
  assert.match(fileViewer, /const writesInPlace = Boolean\(filePathRef\.current\) \|\| Boolean\(shellWriterRef\.current\);/,
    "a save counts as writing where the document lies only when the document gained a path or has a live handle");
  assert.match(fileViewer, /setData\(\(current\) => \(current \? \{ \.\.\.current, content: buffer \} : current\)\);\n\s*if \(writesInPlace\) setDraftAndDirty\(null\);/,
    "the saved bytes become the document's text first, and the buffer is cleared only when the disk really holds them");
  assert.match(appShell, /forgetSaveHandle\(tabId\);/, "a closed tab's browser handle is dropped, so a later tab never inherits a grant to a file nobody has open");
  assert.match(appShell, /const handle = recallWebSaveHandle\(tabId\);\n\s*if \(!handle\) \{\n\s*forgetSaveHandle\(tabId\);/,
    "a write whose handle is gone is reported and the tab stops claiming a writer, not a save that promises bytes nobody wrote");
});

test("a picked file is authorized by the desktop route, not by the panel's say-so", () => {
  const open = block("const handleOpenFileFromComputer = useCallback", "const adoptProjectFolder", "the OS open panel");
  // The web does not decline and it no longer opens the device's own sheet: it opens
  // the app's own file window (the folder window's sibling, `mode="file"`), which
  // reads the server's disk — so the answer is a path, and no Finder or Explorer
  // pops out from under the page. The file's folder is then granted through
  // `/api/cwd/validate` before the tab names it, exactly like the folder window's
  // answer; a refusal is reported **in the window**, so the reader picks again.
  assert.match(open, /if \(!desktopMode\) \{\n\s*setWebFilePickError\(null\);\n\s*setWebFilePick\(true\);\n\s*return;\n\s*\}/,
    "the web opens the app's own file window, not the OS sheet");
  assert.doesNotMatch(open, /pickBrowserFile\(/, "the device's own sheet no longer answers for the browser");
  assert.match(open, /const picked = await chooseProjectDirectory\(directory\);/, "the file's folder is granted before the tab names the file");
  assert.match(open, /if \(picked\.status !== "picked"\) \{\n\s*setWebFilePickError\(picked\.reason\);\n\s*return;\n\s*\}/, "a refused folder is reported in the window itself");
  assert.match(open, /setWebFilePick\(false\);\n\s*handleOpenFile\(filePath, getFileName\(filePath\) \|\| filePath\);/, "an accepted file opens a normal path-bearing file tab");
  assert.doesNotMatch(open, /translate\("tabBar\.openFileNeedsDesktop"\)/,
    "the web no longer sends the reader to the desktop app for a file it can open itself");
  assert.match(open, /const picked = await selectFileNative\(\{[\s\S]*?multiple: false,/, "a single file");
  assert.match(open, /if \(!picked\) return;\n\s*const authorized = await authorizePickedPath\(picked\);/, "the path is authorized before it is opened");
  assert.match(open, /handleOpenFile\(authorized\.path, getFileName\(authorized\.path\) \|\| authorized\.path\);/, "and the answer is the authorized path");

  const authorize = blockIn(desktopNative, "export async function authorizePickedPath", "export async function writeTextFileNative", "the authorize helper");
  assert.match(authorize, /fetch\("\/api\/desktop\/open-path"/, "the desktop-only, token-gated route");
  assert.match(authorize, /throw new Error\(data\.error/, "a refusal is the server's sentence, in the user's language");
  assert.ok(existsSync(new URL("../app/api/desktop/open-path/route.ts", import.meta.url)), "the route exists");
  assert.match(desktopNative, /export async function selectFileNative\(/, "the single-file panel helper");
  assert.match(desktopNative, /export async function writeTextFileNative\(/, "the native write helper");
});

test("a picked folder becomes the project the file list shows, per platform", () => {
  const adopt = block("const adoptProjectFolder = useCallback", "const handleSelectKnownProject", "adopting a folder");
  assert.match(adopt, /const archivedRoot = archivedProjectRootFor\(cwd, sessionCatalog\);\n\s*if \(archivedRoot\) restoreProjectRoot\(archivedRoot\);/, "the sidebar's archived-project rule, first: opening a folder that was archived brings it back");
  assert.match(adopt, /setAddedProjectRoots\(\(list\) => upsertAddedProject\(list, cwd\)\);/, "a folder the user chose is remembered: the sidebar's projects come from the sessions on disk, and this gesture creates none, so the folder vanished on the next restart");
  assert.match(adopt, /window\.open\(buildProjectTabUrl\(cwd\), "_blank", "noopener,noreferrer"\);/, "the web opens a tab per project");
  // The folder is the panel's. Picking it in the file list must not switch the
  // conversation: no new session, no project swap, no composer reset, no session-list
  // refresh under the click. The web's shape of the ask (a tab per project) is the one
  // that opens a conversation, and it opens a new tab — never this one.
  assert.doesNotMatch(adopt, /handleNewSession\(/, "a panel folder pick never touches the conversation");
  assert.doesNotMatch(adopt, /setRefreshKey/, "and it never repaints the session list");
  assert.match(adopt, /setPanelCwd\(cwd\);\n\s*setFileTreeOpen\(true\);\n\s*setRightPanelOpen\(true\);/,
    "the panel takes the folder, opens, and shows the file list — the point of the gesture");
  assert.match(adopt, /setFileTreeOpen\(true\);\n\s*setRightPanelOpen\(true\);/, "with the file list, which is the point of the gesture");

  // A project row is not trusted on the menu's say-so: a folder that was moved,
  // deleted, or that macOS TCC has since refused is reported, and pruned.
  const known = block("const handleSelectKnownProject = useCallback", "const tabOpenMenuItems", "a project row");
  assert.match(known, /const picked = await chooseProjectDirectory\(root\);/, "the same /api/cwd/validate probe the pickers use, before anything switches");
  assert.match(known, /setAddedProjectRoots\(\(list\) => removeAddedProject\(list, root\)\);/, "a folder that is gone leaves the list");
  assert.match(known, /translate\("files\.projectUnavailable"/, "and the user is told, with the reason");
  assert.match(known, /adoptProjectFolder\(picked\.cwd\);/, "the validated path is what is adopted, not the row's string");

  const pick = block("const handleOpenFolderFromComputer = useCallback", "const handleWebFolderSelect", "the folder pick");
  assert.match(pick, /selectProjectDirectoryNative\(projectPickerStartCwd, ""\)/, "desktop: the OS panel, then /api/cwd/validate — nothing is adopted on the panel's authority");
  assert.match(pick, /setWebFolder\(\{ newTab: options\.newTab === true \}\);\n\s*return;/, "web: the app's own folder window opens");

  const webPick = block("const handleWebFolderSelect = useCallback", "const tabOpenMenuItems", "the web folder window's answer");
  assert.match(webPick, /const picked = await chooseProjectDirectory\(cwd\);/, "validated by /api/cwd/validate before anything is adopted");
  assert.match(webPick, /setWebFolderPickError\(picked\.reason\);\n\s*return;/, "a refusal leaves the window open, with the reason in its own words");

  // The URL a new browser tab opens at, and the flag that leaves it.
  assert.match(initialNav, /fileListOpen: searchParams\.get\("files"\) === "1"/, "?files=1 is part of the initial navigation");
  assert.match(appShell, /if \(initialNavigation\.fileListOpen && !fileListParamAppliedRef\.current\)/, "applied once, on the first navigation");
  assert.match(appShell, /const nextSearch = stripFileListParam\(window\.location\.search\);/, "and taken out of the URL, so the tab's own reload restores what the user left");

  const picker = block("{webFolder && (", "<UpdateReminder", "the web folder window");
  assert.match(picker, /<DirectoryPicker/, "the app's folder window (the one \"Add project\" uses)");
  assert.match(picker, /busy=\{webFolderPickBusy\}[\s\S]*?error=\{webFolderPickError\}/, "with a busy state and the refusal in the window itself");
  assert.ok(appShell.indexOf("{webFolder && (") > appShell.indexOf("{settingsSection && ("),
    "the folder window mounts after the settings dialog, never between the panel and the rows that close it (the layout tail is pinned)");
  const filePicker = block("{webFilePick && (", "<UpdateReminder", "the web file window");
  assert.match(filePicker, /mode="file"/, "the file window is the same window in its file mode");
  assert.match(filePicker, /onSelectFile=\{\(filePath, directory\) => void handleWebFileSelect\(filePath, directory\)\}/,
    "the answer carries the file and the folder it lives in, so the folder can be granted first");
  assert.match(filePicker, /busy=\{webFilePickBusy\}[\s\S]*?error=\{webFilePickError\}/, "with a busy state and the refusal in the window itself");
});

test("the file list's row asks for a project, and carries the tree's own switch", () => {
  // (2026-01, by request) The menu is three parts: 1. the existing Open Folder
  // row, 2. the recent external folders (the 30 most recent, minus anything
  // that is an added project's folder or one of its worktrees), 3. the new
  // GitViewWorktree UI — every added project, its checkouts sliding out to the
  // left, a worktree press opening that folder in the file list. The rows moved
  // out of the shell's item list into the menu's own component, so the pins
  // read the shell's wiring and the component's rows.
  const rows = block("const filesProjectMenuRows = useMemo", "]);", "the file list's project rows");
  assert.match(rows, /availableProjectRoots\.map\(\(root\) => \(\{/, "one row per project the app knows: the sidebar report");
  assert.match(rows, /name: getProjectDisplayName\(root, availableProjectRoots\)/, "named against the whole list, so two worktrees of one repo read apart");
  assert.match(rows, /path: root,/, "and the canonical path is the row's identity: the name is never the identity");
  const menu = block("filesProjectMenu.mounted && filesProjectMenu.pos", "/>", "the file list's project menu");
  assert.match(menu, /<FileListProjectMenu/, "the menu is the shell's three-part picker component");
  assert.match(menu, /onOpenFolder=\{\(\) => void handleOpenFolderFromComputer\(\{ newTab: !desktopMode \}\)\}/, "1. the Open Folder row opens a folder from this computer, unchanged");
  assert.match(menu, /maxHeight=\{filesProjectMenu\.maxHeight\}/,
    "the box is capped to the height placement estimated: the app can know dozens of projects, and a list longer than the window scrolls, so every row stays reachable");
  assert.match(menu, /onPickFolder=\{\(root\) => void handleSelectKnownProject\(root\)\}/, "a picked project, worktree, or recent folder validates, then replaces the folder this list shows");
  assert.doesNotMatch(menu, /showGenerated/, "the generated-folders switch is gone: the tree folds generated folders by policy, not by a menu switch");

  assert.match(fileListProjectMenu, /t\("files\.openFolderMenu"\)/, "1. Open Folder");
  assert.match(fileListProjectMenu, /t\("files\.recentExternalFolders"\)/, "2. the recent external folders");
  assert.match(fileListProjectMenu, /t\("files\.projectsMenu"\)/, "3. the projects, the new GitViewWorktree UI");
  assert.match(fileListProjectMenu, /RECENT_EXTERNAL_FOLDER_MAX/, "the recents list is the store's 30, and no longer");
  assert.match(fileListProjectMenu, /recentFolders\.slice\(0, RECENT_EXTERNAL_FOLDER_MAX\)/, "recents are the store 30 newest first, chronologically: a folder saved as a project rides both lists, as the store note says");
  assert.match(fileListProjectMenu, /aria-checked=\{repo\.rootPath === panelCwd\}/, "a worktree row carries the check when the file list shows that folder");
  assert.match(fileListProjectMenu, /git-repo-project-row\$\{project\.path === panelCwd \? " is-selected" : ""\}/, "and a project row wears the selected plate for the folder the list shows: it is a parent row, so no check mark");
  assert.match(fileListProjectMenu, /className=\{`native-popover app-menu git-repo-menu/, "the menu wears the Git switcher surface");
  assert.match(fileListProjectMenu, /onClick=\{back\}/, "the pages navigate in place, with a back row, not cascading submenus");

  assert.match(appShell, /recordRecentExternalFolder\(cwd\);\n\s*adoptProjectFolder\(cwd/, "the desktop's Open Folder pick is recorded as it is adopted");
  assert.match(appShell, /recordRecentExternalFolder\(picked\.cwd\);\n\s*adoptProjectFolder\(picked\.cwd/, "and so is the app's own folder window's");

  // The menu's project list is the sidebar's report; the folders the user opened ride
  // the recents store inside FileListProjectMenu, and the shell's added list stays
  // the sidebar's own record.
  assert.match(appShell, /projectRoots=\{availableProjectRoots\}/, "the menu takes the projects the sidebar reports");
  assert.match(appShell, /useState<string\[\]>\(\(\) => readAddedProjects\(\)\)/, "the added list is read on the first render, so a restart keeps it");
  assert.match(appShell, /writeAddedProjects\(addedProjectRoots\);/, "and written whenever it changes");

  const toolbar = block('<div className="context-panel-files-toolbar">', "sidebar.uploadFilesTitle", "the file list's toolbar");
  assert.match(toolbar, /translate\("files\.openProjectFolder"\)/, "the eye button became the Open Project/Folder button");
  assert.match(toolbar, /aria-haspopup="menu"/, "it is a menu");
  assert.match(toolbar, /filesProjectMenu\.toggle\(event\.currentTarget\)/, "anchored on the button");
  assert.match(toolbar, /<FileListProjectMenu/, "on the switcher's menu surface, with the shell's rows");
  assert.doesNotMatch(toolbar, /aria-pressed=\{fileTreeShowGenerated\}/, "the single-purpose eye button is gone");
});
