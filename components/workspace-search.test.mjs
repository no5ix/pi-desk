/**
 * Find and replace, in the two places it lives.
 *
 * The matching rules are `lib/text-search.test.mjs`'s and the client's own rules
 * are `lib/workspace-search.test.mjs`'s. What this file pins is the integration,
 * in the app's usual way (the panels are React and these suites run under Node,
 * so the source is read and its shape asserted):
 *
 * - The **open file** is searched and replaced in Monaco's buffer by **Monaco's own
 *   Find and Replace widget** (⌘/Ctrl+F, the record's `pi.editor.find` chord): the
 *   field, the case / word / regex switches, the `x of n`, the query history and
 *   Replace all belong to the editor, and its Replace edits the model, so the tab's
 *   dirty mark follows the change. The app draws no find row of its own — a second
 *   one was a second surface with a subset of the same keys and switches.
 * - The **workspace** panel lists files and matches, opens a result at its line,
 *   and replaces on disk — asking once, confirming on the second press. It is the
 *   surface that speaks the shared engine's rules (`lib/text-search.ts`).
 * - A file an **editor holds with unsaved changes** is refused by name, and the
 *   refusal is listed. Writing under a draft is how an app eats a day's work.
 * - ⌥⇧F / Alt+Shift+F opens the workspace search; plain ⌘F and ⌘⇧F are left to the editor's widget.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (file) => readFile(new URL(file, import.meta.url), "utf8");

test("the editor's Find and Replace is Monaco's own widget", async () => {
  const editor = await read("./CodeEditor.tsx");
  // ⌘F is the editor's own gesture, and the key is the record's: the command is
  // registered on the editor and the shortcuts page names its chord, `mod+f` by
  // default — Cmd on a Mac, Ctrl elsewhere.
  assert.match(editor, /id: "pi\.editor\.find"/, "Find is a registered command, not a hard-wired key");
  const { PI_DESK_COMMANDS } = await import("../lib/editor/settings/keybindings.ts");
  assert.equal(PI_DESK_COMMANDS.find((command) => command.id === "pi.editor.find")?.key, "mod+f",
    "and the record's default chord for it is the editor's Find key");
  // One helper opens the widget, and it is Monaco's own find action: the field, the
  // three switches, the match count, the query history and Replace all come from the
  // editor, and Monaco seeds the field from the caret's word itself.
  assert.match(editor, /function openMonacoFind\([\s\S]*?getAction\("actions\.find"\)\?\.run\(\);/,
    "the widget is Monaco's find action");
  const find = editor.match(/id: "pi\.editor\.find",[\s\S]*?run: \(\) => \{[\s\S]*?\n        \},/);
  assert.ok(find, "the command's body is there to read");
  assert.match(find[0], /openMonacoFind\(editorRef\.current\);/, "the command opens Monaco's widget");
  // The shell's ask (the handle's `openFind`) is the same gesture, so a key and a
  // control cannot land on two find surfaces.
  assert.match(editor, /openFind\(\) \{[\s\S]*?openMonacoFind\(editorRef\.current\);/,
    "the handle opens the same widget");
  // The app draws no find row and paints no match list over the text. A second
  // widget is the regression this pins, and it comes back as these names.
  for (const gone of [
    "editor-find", "findOpen", "onFindOpenChange", "findQuery", "findReplacement",
    "stepFind", "replaceAllInFile", "FIND_DECORATION_CAP", "deltaDecorations",
  ]) {
    assert.ok(!editor.includes(gone), `the app's own find widget must stay gone (${gone})`);
  }
  // Monaco lays the widget out from its own sheet; the app's part is the centring of
  // the row and the popover shadow, measured in a live editor by e2e/editor-find.mjs.
  const css = await read("../app/native-theme.css");
  assert.match(css, /\.code-editor-monaco \.monaco-editor \.find-widget \{[\s\S]*?box-shadow: var\(--shadow-popover\);/);
  assert.match(css, /\.code-editor-monaco \.monaco-editor \.find-widget > \.find-part,[\s\S]*?margin-top: 4px;/);
});

test("the workspace panel lists matches, replaces on disk, and asks before it writes", async () => {
  const panel = await read("./WorkspaceSearchPanel.tsx");
  assert.match(panel, /useWorkspaceSearch\(\{ cwd, scope, getDirtyPaths \}\)/);
  assert.ok(!panel.includes("new RegExp("), "the panel must not build its own expression");
  for (const piece of [
    "search.setQuery",
    "search.toggleOption",
    "search.setInclude",
    "search.setExclude",
    "search.setReplacement",
    "search.replaceAll()",
  ]) {
    assert.ok(panel.includes(piece), `the panel is missing ${piece}`);
  }
  // One press says what it will do; the press after it does it.
  assert.match(panel, /if \(!confirmReplace\) \{[\s\S]*setConfirmReplace\(true\)/);
  // Refusals are listed under their own names, and a dirty file marks its row.
  assert.match(panel, /workspace-search-refusals/);
  assert.match(panel, /refusalLabel\(refusal\.reason\)/);
  assert.match(panel, /isDirtyPath\(file\.absPath \?\? file\.path\)/);
  // A result opens where the match is, and the file's own row opens at its first match.
  assert.match(panel, /onOpenResult\(file\.absPath \?\? file\.path, file\.path, match\.line\)/);
  assert.match(panel, /const first = file\.matches\[0\];\s*onOpenResult\(file\.absPath \?\? file\.path, file\.path, first \? first\.line : 1\)/);
  assert.match(panel, /<button\s*type="button"\s*className="workspace-search-file-head"\s*onClick=\{\(\) => openFile\(file\)\}/);
});

test("the explorer's box searches names or contents, and one search walks the workspace at a time", async () => {
  const explorer = await read("./FileExplorer.tsx");
  assert.match(explorer, /const \[searchMode, setSearchMode\] = useState<"names" \| "content">\("names"\)/);
  // The names index is not fetched while the panel walks the workspace: one search
  // per box, and no hidden second walk of the same tree.
  assert.match(explorer, /if \(!fileSearchOpen \|\| searchMode !== "names"\) return;/);
  assert.match(explorer, /searchMode === "names" && \(/);
  assert.match(explorer, /\{contentSearchPanel\(searchScope\)\}/);
  // "Find in Folder" is the content search, in that folder.
  assert.match(explorer, /setSearchScope\(directory\);\s*setSearchMode\("content"\);/);
  // The shell raises the box (the strip's magnifier, ⌥⇧F) with a token, so the same
  // request twice opens it again rather than repeating an answered one.
  assert.match(explorer, /request\.token === lastSearchTokenRef\.current/);
});

test("the shell owns the dirty paths, the open-at-line, and the shortcut", async () => {
  const shell = await read("./AppShell.tsx");
  // The dirty tabs travel with every replace, read when the button is pressed.
  assert.match(shell, /dirtyFilePathsRef\.current = fileTabs\s*\.filter\(\(tab\) => tab\.dirty && tab\.filePath\)/);
  assert.match(shell, /const getDirtyPaths = useCallback\(\(\) => dirtyFilePathsRef\.current, \[\]\);/);
  assert.match(shell, /getDirtyPaths=\{getDirtyPaths\}/);
  assert.match(shell, /isDirtyPath=\{isDirtyPath\}/);
  // A result opens the file at the match's line, and the viewer obeys the tab. The
  // reveal is numbered: a result in the file that is already the active tab is a new
  // asking, and the tab has to hear it.
  assert.match(shell, /revealTokenRef\.current \+= 1;/);
  assert.match(shell, /handleOpenFile\(absolutePath, getFileName\(absolutePath\) \|\| absolutePath, \{\s*revealLine: line,\s*revealToken: revealTokenRef\.current,\s*\}\)/);
  assert.match(shell, /revealLine=\{editorTab\.revealLine\}\s*revealToken=\{editorTab\.revealToken\}/);
  // The panel lives in the explorer's search box, in the shell's words.
  assert.match(shell, /contentSearchPanel=\{\(scope\) => \(/);
  assert.match(shell, /<WorkspaceSearchPanel/);
  // The file list's own row and the accelerator raise it. The panel's top strip carries
  // no copy: it is the row of the panel's views, and a search of the tree belongs with
  // the tree.
  assert.match(shell, /onClick=\{\(\) => setExplorerSearchOpen\(!explorerSearchOpen\)\}/);
  assert.ok(!/onClick=\{\(\) => openWorkspaceSearch\("content"\)\}/.test(shell),
    "the right sidebar's top strip has no search button");
  assert.match(shell, /onOpenWorkspaceSearch: settingsSection \|\| shortcutHelpOpen \? undefined : \(\) => openWorkspaceSearch\(\)/);
});

test("the viewer reveals a search result's line in every view", async () => {
  const viewer = await read("./FileViewer.tsx");
  // Find is the editor's, so the viewer owns no widget state and passes no find prop:
  // a flag here was the second surface's owner.
  assert.ok(!viewer.includes("findOpen"), "the viewer carries no find widget state");
  assert.ok(!viewer.includes("onFindOpenChange"), "and no find widget prop");
  // The line a result named: the editor reveals it, the source view scrolls to it.
  assert.match(viewer, /if \(!revealLine \|\| revealLine < 1 \|\| loading \|\| data === null\) return;/);
  // Edit mode delegates: Monaco's own reveal effect (gated on `ready`) jumps,
  // so the viewer returns early there instead of spending the request itself.
  assert.match(viewer, /if \(effectiveDisplayMode === "edit"\) return;/);
  const editor = await read("./CodeEditor.tsx");
  assert.match(editor, /editor\.revealLineInCenter\(revealLine\)/);
  assert.match(viewer, /querySelector<HTMLElement>\(`\[data-line-number="\$\{line\}"\]`\)/);
  // The request is an asking, not only a line: the same row pressed twice jumps twice.
  assert.match(viewer, /const request = revealToken \?\? revealLine;/);
  assert.match(viewer, /if \(revealDoneRef\.current === request\) return;/);
  // The preview renders the document, not its lines, so the jump takes the source
  // view, and the row it lands on flashes so the reader sees the arrival.
  assert.match(viewer, /if \(effectiveDisplayMode === "preview"\) \{[\s\S]*?updateDisplayMode\(canEdit \? "edit" : fallbackDisplayMode\);/);
  assert.match(viewer, /node\.classList\.add\("is-revealed"\)/);
  // A line past the loaded chunk asks for the rest of the file, once per request.
  assert.match(viewer, /if \(data\.truncated && revealLine > data\.content\.split\("\\n"\)\.length\) \{/);
  assert.match(viewer, /revealChunkRef\.current = request;/);
  // A line past the loaded window is reached by paging the file out. The read is
  // authoritative — it is not a save's confirmation, and refusing it would leave the
  // reveal never landing — and it cannot move the save's base, which only the save's
  // own answer moves.
  // `reason: "page"` is authoritative by construction (only save-confirmation is not).
  assert.match(viewer, /void fetchContent\(filePath, \{ offset: data\.nextOffset, reason: "page" \}\);/);
});

test("⌥⇧F / Alt+Shift+F opens the workspace search; ⌘F and ⌘⇧F are the editor's", async () => {
  const { handleWorkspaceSearchShortcut } = await import("../hooks/useKeyboardShortcuts.ts");
  const fired = [];
  const onOpenWorkspaceSearch = () => fired.push("opened");
  const press = (key, modifiers, code = `Key${key.toUpperCase()}`) => {
    const event = { key, code, ...modifiers, preventDefault() { event.prevented = true; } };
    const taken = handleWorkspaceSearchShortcut(event, onOpenWorkspaceSearch);
    return { taken, prevented: Boolean(event.prevented) };
  };
  assert.deepEqual(press("F", { shiftKey: true, altKey: true }), { taken: true, prevented: true });
  assert.equal(fired.length, 1, "the search opened");
  // macOS reports the typed character with Option held, so ⌥⇧F arrives as `ﬁ` on a US
  // layout. The physical key is what the handler matches.
  assert.deepEqual(press("ﬁ", { shiftKey: true, altKey: true }, "KeyF").taken, true);
  // Plain ⌘F is the editor's own Find widget, and ⌘⇧F sits one keypress from it: taking
  // either here would leave a file unsearchable, which is the bug this pins.
  assert.equal(press("f", { metaKey: true }).taken, false);
  assert.equal(press("F", { metaKey: true, shiftKey: true }).taken, false);
  // The accelerator is Option/Alt and Shift, and nothing more: a primary key turns it
  // into the old ⌘⌥⇧F, which is the key the reader asked to be free of.
  assert.equal(press("F", { metaKey: true, ctrlKey: true, shiftKey: true, altKey: true }).taken, false);
  // Half the pair is not the shortcut: Option alone is the browser's, Shift alone is a letter.
  assert.equal(press("F", { altKey: true }).taken, false);
  assert.equal(press("F", { shiftKey: true }).taken, false);
  // A key something nearer already took stays there.
  const taken = { key: "F", code: "KeyF", shiftKey: true, altKey: true, defaultPrevented: true, preventDefault() {} };
  assert.equal(handleWorkspaceSearchShortcut(taken, onOpenWorkspaceSearch), false);
  assert.equal(handleWorkspaceSearchShortcut({ key: "F", code: "KeyF", shiftKey: true, altKey: true, preventDefault() {} }, undefined), false);
});

test("the accelerator is in the keyboard reference, and every new key is translated", async () => {
  const [shell, hooks, locale] = await Promise.all([
    read("./AppShell.tsx"),
    read("../hooks/useKeyboardShortcuts.ts"),
    read("../lib/i18n/locale-plugins.ts"),
  ]);
  assert.ok(shell.includes("⌥/Alt+⇧+F</kbd>"), "the shortcut list carries the accelerator");
  assert.ok(shell.includes('translate("shortcutHelp.workspaceSearch")'));
  assert.ok(hooks.includes("Alt+Shift+F"), "the hook documents the accelerator");
  for (const key of [
    '"search.matches"',
    '"search.matchesTruncated"',
    '"search.replaceAllConfirm"',
    '"search.refusal.dirty"',
    '"search.refusal.stale"',
    '"search.openFileHint"',
    '"sidebar.searchInFiles"',
    '"editor.findToggle"',
    '"editor.findQueryTooLong"',
    '"shortcutHelp.workspaceSearch"',
  ]) {
    assert.equal(locale.split(key).length - 1, 3, `${key} needs a value in all three locales`);
  }
});
test("a reveal says it arrived: the source row and Monaco's line flash, from one token", async () => {
  const css = await read("../app/native-theme.css");
  // One fade, two surfaces, one duration token — the flash is the app's news, not
  // a literal in a component.
  assert.match(css, /@keyframes reveal-line-flash \{/);
  assert.match(css, /\.file-source-line\.is-revealed \{\s*animation: reveal-line-flash var\(--reveal-flash\) ease-out;/);
  assert.match(css, /\.editor-revealed-line \{\s*animation: reveal-line-flash var\(--reveal-flash\) ease-out;/);
  assert.match(css, /--reveal-flash: 1\.4s;/);
  // The file's own row is a result row too, and wears the match rows' affordance.
  assert.match(css, /button\.workspace-search-file-head \{[\s\S]*?cursor: pointer;/);
});
