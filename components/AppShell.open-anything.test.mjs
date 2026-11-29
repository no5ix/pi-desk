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
// it goes through a route that grants it. The web has no panel that answers with
// a path: folders get the app's own folder window (the one "Add project" uses)
// and a **tab of its own** at `?cwd=…&files=1`, a temp file gets the browser's
// downloads, and "Open File…" says which app does have that panel.

const appShell = readFileSync(new URL("./AppShell.tsx", import.meta.url), "utf8");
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
  const items = block("const tabOpenMenuItems = useMemo", "const filesProjectMenuItems = useMemo", "the `+` menu's rows");
  for (const key of ["tabBar.openTerminal", "tabBar.openFile", "tabBar.openFolder", "files.newTempFile"]) {
    assert.match(items, new RegExp(`translate\\("${key}"\\)`), `the menu has ${key}`);
  }
  assert.match(items, /if \(cwd && !isChat\) \{[\s\S]*?id: "terminal",[\s\S]*?handleOpenTerminal\(cwd, \{ newTab: true \}\)/,
    "the terminal row opens a new shell, and only when there is a project to open one in (a chat has no shell)");
  assert.match(items, /if \(!isChat\) \{[\s\S]*?id: "open-file",[\s\S]*?id: "open-folder",/,
    "a chat's menu carries neither the file row nor the folder row: the chat's own guards refuse them");
  // The desktop app is the only one with an OS open panel. The web's row is not
  // hidden (a hidden row is a missing feature with no explanation): it says who
  // has the panel, in the app's words.
  assert.match(items, /title: desktopMode \? undefined : translate\("tabBar\.openFileNeedsDesktop"\)/, "the web's Open File row names the desktop app");
  assert.match(items, /handleOpenFolderFromComputer\(\{ newTab: !desktopMode \}\)/, "the web opens the project in a tab of its own; the desktop replaces this one");
  assert.match(items, /id: "new-temp",[\s\S]*?onSelect: handleNewUntitledFile/, "the temp file is the menu's last row");
  assert.match(appShell, /setWebFolder\(\{ newTab: options\.newTab === true \}\)/, "the web's folder window remembers which gesture opened it");
});

test("a temp file is created un-named, edited, and written where the OS panel points", () => {
  const open = block("const handleNewUntitledFile = useCallback", "const handleSaveUntitledAs", "the temp file's open");
  assert.match(open, /nextUntitledIndex\(fileTabs\.filter\(\(tab\) => tab\.kind === "untitled"\)\.map\(\(tab\) => tab\.id\)\)/, "numbered past every temp tab open, by tab id — the label is translated, so counting labels would reuse a name");
  assert.match(open, /kind: "untitled" as const/, "the tab is a temp file, not a path");
  assert.match(open, /setGitPanelOpen\(false\);\n    setRightPanelOpen\(true\);/, "and the panel opens on it, not on the Git tab");

  const save = block("const handleSaveUntitledAs = useCallback", "const handleOpenFileFromComputer", "the temp file's save");
  assert.match(save, /const buffer = tab\.draft \?\? "";/, "the shell writes the editor's buffer, mirrored through onDraftChange");
  assert.match(save, /const destPath = await selectSavePathNative\(\{ defaultPath: tab\.label \}\)/, "the OS **save** panel, pre-named for the buffer");
  assert.match(save, /await writeTextFileNative\(destPath, buffer\)/, "the write goes through the desktop route");
  assert.match(save, /if \(!destPath\) return false;/, "a cancel keeps the buffer — a document that empties itself is a lost afternoon");
  assert.match(save, /setFileTabs\(\(prev\) => prev\.filter\(\(item\) => item\.id !== tabId\)\);[\s\S]*?handleOpenFile\(destPath, getFileName\(destPath\) \|\| destPath, \{ modeHint: "edit" \}\);/,
    "the temp tab becomes the file tab for the file that now exists");
  assert.match(save, /if \(!desktopMode\) \{[\s\S]*?saveTextThroughBrowser\(tab\.label, buffer\);/, "the web has no OS panel: a download, said plainly");

  // The viewer owns the buffer. A temp tab fetches nothing, watches nothing,
  // auto-saves nothing, and is editable with no path and no extension.
  assert.match(fileViewer, /if \(untitled\) \{\n\s*setError\(null\);[\s\S]*?setLoading\(false\);\n\s*return;\n\s*\}/, "the load is skipped, not warned about");
  assert.match(fileViewer, /useFileWatch\(filePath, sourceSessionId, watchEnabled && !untitled,/, "no watcher on a file that does not exist");
  assert.match(fileViewer, /if \(untitled\) return;\n\s*if \(displayMode !== "edit" \|\| !dirty\) return;/, "no auto-save of a pathless buffer: naming it is a decision, not a side effect");
  assert.match(fileViewer, /const saved = await saveAs\(\);/, "Cmd/S hands the save to the shell, which owns the tabs (the callback is read from the ref, so the keystroke listener is registered once)");
  assert.match(fileViewer, /setSaveState\(dirty \? "dirty" : "clean"\);/, "a cancel leaves the buffer dirty, exactly as it was");
  assert.match(fileViewer, /if \(untitled\) \{\n\s*void saveUntitled\(\);/, "and the gesture is Save As, not a write beside a path it does not have");
  assert.match(fileViewer, /const canEdit = untitled \|\| \(!isBinary && !isDeletedDiff && isEditableExtension\(filePath\)\);/, "a nameless buffer is editable: there is no extension to refuse it");

  const saver = block("const handleSaveUntitledAs = useCallback", "const handleOpenFileFromComputer = useCallback", "the Save As callback");
  assert.match(saver, /setFileTabs\(\(prev\) => prev\.filter\(\(item\) => item\.id !== tabId\)\);[\s\S]*?handleOpenFile\(destPath, getFileName\(destPath\) \|\| destPath, \{ modeHint: "edit" \}\);/,
    "and the temp tab becomes the file tab for the file that now exists");
  const viewer = block("<FileViewer\n          key=", "watchEnabled={rightPanelOpen}", "the viewer's props");
  assert.match(viewer, /onSaveAs=\{editorTab\.kind === "untitled" \? \(\) => handleSaveUntitledAs\(editorTab\.id\) : undefined\}/,
    "the Save As is the tab the column shows, so a temp file in the right column saves its own buffer");
  assert.match(fileViewer, /const saveAsRef = useRef\(onSaveAs\);/, "the viewer keeps Cmd/S+S on one window listener and reads the saver through a ref: a per-tab closure must not re-register the listener every render");
  assert.match(viewer, /untitled=\{editorTab\.kind === "untitled"\}/, "AppShell tells the viewer this tab has no path");
  assert.match(viewer, /initialDraft=\{editorTab\.draft \?\? null\}/, "switching tabs, or columns, keeps the buffer");
  // A tab with no path reaches the viewer only as a temp file. `filePath` alone is
  // not "a document": a terminal tab carries the shell's cwd there, and a viewer
  // for it reads a directory and reports a dirty state for a tab the shell has no
  // file tab for — one shell render per report (AppShell.panel-body-kinds).
  assert.match(appShell, /if \(editorTab\)/, "the column shows a viewer for an editor tab");
  assert.match(appShell, /const editorTab = tab && \(tab\.kind === "untitled" \|\| \(!tab\.kind && tab\.filePath\)\) \? tab : null;/,
    "a temp file (no path) and a file tab (no kind) are the editors; a terminal, Git, artifact or side tab is not");
});

test("a picked file is authorized by the desktop route, not by the panel's say-so", () => {
  const open = block("const handleOpenFileFromComputer = useCallback", "const adoptProjectFolder", "the OS open panel");
  assert.match(open, /if \(!desktopMode\) \{[\s\S]*?translate\("tabBar\.openFileNeedsDesktop"\)/, "the web declines, and names the desktop app");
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
  const adopt = block("const adoptProjectFolder = useCallback", "const handleOpenFolderFromComputer", "adopting a folder");
  assert.match(adopt, /const archivedRoot = archivedProjectRootFor\(cwd, sessionCatalog\);\n\s*if \(archivedRoot\) restoreProjectRoot\(archivedRoot\);/, "the sidebar's archived-project rule, first: opening a folder that was archived brings it back");
  assert.match(adopt, /window\.open\(buildProjectTabUrl\(cwd\), "_blank", "noopener,noreferrer"\);/, "the web opens a tab per project");
  assert.match(adopt, /handleNewSession\(`project-\$\{Date\.now\(\)\}`, cwd, "project"\);/, "the desktop swaps this project in place, with a clean task");
  assert.match(adopt, /setFileTreeOpen\(true\);\n\s*setRightPanelOpen\(true\);/, "with the file list, which is the point of the gesture");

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
});

test("the file list's row asks for a project, and carries the tree's own switch", () => {
  const items = block("const filesProjectMenuItems = useMemo", "]);", "the file list's menu");
  assert.match(items, /translate\("files\.openFolderMenu"\)/, "Open Folder");
  assert.match(items, /heading: translate\("files\.projectsMenu"\)/, "then the projects, under a caption");
  assert.match(items, /\.\.\.availableProjectRoots\.map\(\(root\) => \(\{/, "one row per project the app knows");
  assert.match(items, /checked: root === workbenchCwd/, "the current project carries the check");
  assert.match(items, /onSelect: \(\) => adoptProjectFolder\(root\)/, "and a row replaces the folder this list shows");
  assert.match(items, /label: translate\("files\.showGenerated"\),\n\s*checked: fileTreeShowGenerated/, "the generated-folders switch rides in the menu, where the tree's own choices live");

  const toolbar = block('<div className="context-panel-files-toolbar">', "sidebar.uploadFilesTitle", "the file list's toolbar");
  assert.match(toolbar, /translate\("files\.openProjectFolder"\)/, "the eye button became the Open Project/Folder button");
  assert.match(toolbar, /aria-haspopup="menu"/, "it is a menu");
  assert.match(toolbar, /filesProjectMenu\.toggle\(event\.currentTarget\)/, "anchored on the button");
  assert.match(toolbar, /<AppPopoverMenu[\s\S]*?items=\{filesProjectMenuItems\}/, "on the app's menu surface, with the shell's rows");
  assert.doesNotMatch(toolbar, /aria-pressed=\{fileTreeShowGenerated\}/, "the single-purpose eye button is gone");
});
