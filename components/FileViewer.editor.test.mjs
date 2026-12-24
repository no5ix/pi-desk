// The file editor: edit mode, the save, and the unsaved-change protection.
//
// Like the panel tests, these read the source they describe: the behaviour
// lives in a browser component, and what is worth pinning is which channel
// connects which layer, that the save is refused by the server, and that a
// disk write never lands on top of what the user typed.
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });

const viewer = fs.readFileSync("components/FileViewer.tsx", "utf8");
const shell = fs.readFileSync("components/AppShell.tsx", "utf8");
const tabs = fs.readFileSync("components/TabBar.tsx", "utf8");
const editor = fs.readFileSync("components/CodeEditor.tsx", "utf8");
const state = fs.readFileSync("lib/file-viewer-state.ts", "utf8");
const autoSave = fs.readFileSync("lib/editor/auto-save.ts", "utf8");
const theme = fs.readFileSync("app/native-theme.css", "utf8");

await test("Edit is a display mode, offered only for a text file that is not binary", () => {
  assert.match(state, /export type FileViewerDisplayMode = "source" \| "preview" \| "diff" \| "edit"/);
  assert.match(viewer, /DISPLAY_MODE_LABEL_KEYS[\s\S]*?edit: "i18n\.edit"/, "the mode switch names it");
  // The extension rule is for a file; a temp file has no path, so no extension
  // can qualify it — and refusing to edit an empty `Untitled-1` is the bug.
  // A comparison is a reading view: a tab labelled `a ↔ b` that offered Edit opened a
  // second live draft of the left file, each on its own auto-save.
  assert.match(viewer, /const canEdit = !compareWith\n?\s*&& \(untitled \|\| \(!isBinary && !isDeletedDiff && isEditableExtension\(filePath\)\)\);/);
  assert.match(viewer, /\.\.\.\(canEdit \? \["edit" as const\] : \[\]\)/, "the button appears with the mode");
});

await test("the editor is mounted over the file, and its buffer is the source of truth", () => {
  assert.match(viewer, /effectiveDisplayMode === "edit" \? \(\s*<div className="file-editor-host">/);
  // The element grew a document identity and the document's own settings (language,
  // indentation, the callbacks the menus drive), so the window is wide; the load-bearing
  // part is that the value is the buffer when there is one.
  assert.match(viewer, /<CodeEditor[\s\S]{0,1400}value=\{draft \?\? content\}/);
  // The Monaco model and the stored position are keyed to a **document identity** the
  // shell passes — the tab id — because a temp buffer and a browser-picked file have no
  // path to key on. Two tabs on one path, and two pathless buffers, are separate documents.
  assert.match(viewer, /const documentId = documentKey \?\? filePath;/,
    "the identity is the shell's, and the path is only the fallback");
  assert.match(viewer, /documentKey=\{documentId\}/, "and the editor is handed that identity");
  assert.match(viewer, /setDraftAndDirty\(value === content \? null : value\)/, "typing back to the disk text clears the dirty flag");
  // Ctrl+S inside Monaco lands in this callback, and the callback routes by what the
  // document is: a buffer with no place of its own asks the shell for one, a file
  // writes where it lies, and a file the browser picked — which has no path the server
  // can reach but does have the handle the browser handed for it — is written through
  // that same handle, with no panel. `saveDraft()` alone is the Save that answered
  // nothing on a new file: it declines a buffer the machine may not save, in silence.
  assert.match(viewer, /onSave=\{\(\) => void \(untitled && !onWriteDocument \? saveUntitled\(\) : saveDraft\(\)\)\}/);
  assert.match(viewer, /onClick=\{\(\) => void \(onWriteDocument \? saveDraft\(\) : saveUntitled\(\)\)\}/,
    "the row's own Save control answers the same gesture the editor answers, by the same route: a scratch buffer with no place of its own asks the shell for one, and a scratch document the shell can write where it lies (the browser's picked file, with its handle) is written by the machine — routing it by which writer prop happens to exist would send a file with a path to the Save As panel");
  assert.match(viewer, /\{t\(saveLabelKey \?\? "files\.saveAs"\)\}/,
    "and the word on it is what the press does: a scratch buffer picks a place, so it says Save As");
});

await test("the save is a PUT to the file API, against the disk time the file was read at", () => {
  assert.match(viewer, /method: "PUT"/);
  // The shape moved into the machine's `write` (lib/editor/auto-save.ts) when the
  // auto-save stopped being an effect. The load-bearing parts are unchanged: the
  // buffer, the disk time it was read at, and the explicit overwrite.
  // The base is the **version** the read answered, compared by equality on the server;
  // `baseMtime` rides along for a server that has not learned the rule, in the rounded
  // `stat.mtime` shape that rule keeps working.
  assert.match(viewer,
    /body: JSON\.stringify\(\{[\s\S]*?content,[\s\S]*?baseVersion: base\?\.version \?\? undefined,[\s\S]*?baseMtime: base && base\.mtimeMs > 0[\s\S]*?allowOverwrite: overwrite,[\s\S]*?\}\)/,
    "the write carries the buffer, the version it was read at, the legacy time, and the explicit overwrite");
  // A save states the disk's new content before the draft is cleared. Clearing
  // the draft first gave the editor one render in which its value was the older
  // read-view text; the value sync replaced the model, and a full-model flush
  // discards the undo history — Cmd+Z did nothing after a save.
  assert.match(viewer, /setData\(\(current\) => \(current\s*\? \{ \.\.\.current, content \}\s*: current\)\);\s*setDraftAndDirtyRef\.current\(null\);/,
    "the base content and the draft change in one pass (the setter is reached through its ref, so its identity cannot rebuild the machine)");
  assert.doesNotMatch(viewer.slice(viewer.indexOf("onSettled:"), viewer.indexOf("onStaleSave:")), /mtime:/,
    "the save's answer does not write a timestamp into the viewer's data: the machine holds the base");
  // The refusal codes drive the save bar; the client does not guess.
  assert.match(viewer, /code: payload\.code \?\? String\(response\.status\)/);
  assert.match(autoSave, /result\.code === "CONFLICT"/, "the route's CONFLICT is the bar's conflict row");
  // The read follows a save, so a formatter that rewrote the file is visible — and it is
  // NON-authoritative: an answer older than the base the machine holds is refused, which
  // is the stale read that used to become the base of the next save (the false conflict).
  // A server whose answer carries no version cannot re-base the machine, so that one read
  // is taken as authoritative.
  assert.match(viewer, /void fetchContent\(filePath, \{[\s\S]*?diskIsUnversioned: !settledBase\?\.version/,
    "the buffer is re-read after a save, and the read cannot move the base backwards");
});

await test("Cmd and Ctrl+S save while the file is open in the editor", async () => {
  // One answer per press, chosen by **ownership**. The listener used to sit on `window`
  // in the capture phase with no gate, so one keystroke hit the focused editor and then
  // every other mounted panel: three documents saved by a press aimed at one of them,
  // and the untitled buffer `saveDraft()` declines was the one that answered nothing.
  // The shape that replaced it — a listener on the viewer's row that refused any key
  // beginning inside `.monaco-editor` — then went silent in the desktop webview: the
  // record gives `pi.editor.save` its `mod+s`, a registered chord whose precondition is
  // not met consumes the key, and a press the reader made reached no handler at all
  // while the row's Save chip kept writing. So the viewer listens on the window in
  // **capture** and answers only for the document it owns.
  assert.match(viewer, /if \(displayModeRef\.current !== "edit" && !editableDiffRef\.current\) return;/,
    "outside a view that owns a buffer the key is the reader's. The editable Diff pane owns one — its right column is the file (`FileViewer.diff-edit.test.mjs`) — so it answers for the same document the `Edit` tab does, and no other view does");
  assert.match(viewer, /event\.key\.toLowerCase\(\) !== "s"/);
  assert.match(viewer, /const aimsAtThisViewer = useCallback\(\(target: EventTarget \| null\) => \{[\s\S]*?=== row \|\|\s*\(focused != null && row\.contains\(focused\)\);/,
    "the press belongs to the viewer that owns it: its target's row, or the focus that row holds — one rule, read by every gesture the viewer answers");
  assert.match(viewer, /if \(!aimsAtThisViewer\(event\.target\)\) return;/,
    "a panel the key is not aimed at saves nothing: one press, one document");
  assert.match(viewer, /window\.addEventListener\("keydown", saveFromGesture, true\)/,
    "capture on the window: the viewer is asked before an editor chord can swallow the press");
  assert.match(viewer, /return \(\) => \{[\s\S]*?window\.removeEventListener\("keydown", saveFromGesture, true\);[\s\S]*?\};/,
    "and the listener is taken back");
  assert.doesNotMatch(viewer, /closest?\("\.monaco-editor"\)/,
    "the row no longer steps aside for Monaco: a chord that answers nothing left the reader's Command-S inert");
  // Inside Monaco the key is the app's own `pi.editor.save` command, and its chord is
  // the record's — not a constant written at the registration. The two never fight: the
  // viewer takes the press in capture and stops it, so the command's `editorTextFocus`
  // precondition, met or not, cannot leave the key consumed with nothing written.
  assert.match(editor, /id: "pi\.editor\.save"/, "and inside Monaco itself: the app's Save command, registered on the editor");
  const { PI_DESK_COMMANDS } = await import("../lib/editor/settings/keybindings.ts");
  assert.equal(PI_DESK_COMMANDS.find((command) => command.id === "pi.editor.save")?.key, "mod+s",
    "and its chord is the record's, `mod+s`: Cmd on a Mac, Ctrl on the rest");
});

await test("a change on disk never overwrites what the user typed", () => {
  assert.match(viewer, /if \(draftRef\.current !== null\) \{[\s\S]*?setExternalChange\(true\);[\s\S]*?return;/);
  assert.match(viewer, /t\("files\.editorExternalChange"\)/);
  assert.match(viewer, /t\("files\.editorReload"\)/, "the reload is offered, not applied");
  // A save over a change the watcher saw is the user's explicit choice.
  assert.match(viewer, /saveDraft\(\{ overwrite: true \}\)/);
});

await test("the buffer belongs to the tab, so a tab switch does not lose it", () => {
  assert.match(viewer, /onDraftChange\?: \(draft: string \| null\) => void;/);
  assert.match(viewer, /const \[draft, setDraft\] = useState<string \| null>\(initialDraft \?\? null\)/);
  assert.match(shell, /const handleFileDraftChange = useCallback\(\(tabId: string, draft: string \| null\) => \{\s*setFileTabs\(\(prev\) => setTabDraft\(prev, tabId, draft\)\);/,
    "the buffer is written by the tab-state reducer, which refuses an id with no tab behind it");
  // The panel renders one viewer per column, for that column's active tab, so the
  // buffer that comes back is that tab's and `onDraftChange` writes it under that
  // tab's id: two columns are two documents, and each keeps its own draft.
  assert.match(shell, /initialDraft=\{editorTab\.draft \?\? null\}/);
  assert.match(shell, /onDraftChange=\{\(draft\) => handleFileDraftChange\(editorTab\.id, draft\)\}/);
  assert.match(tabs, /draft\?: string \| null;/);
});

await test("a tab with unsaved changes says so, and closing it asks first", () => {
  assert.match(tabs, /dirty\?: boolean;/);
  // The mark is a slot that is always in the row: a clean document keeps the box and
  // is invisible, so the first keystroke no longer widens the tab and shoves every
  // tab beside it along the strip. A clean mark says nothing to a keyboard reader.
  assert.match(tabs, /className=\{`file-tab-dirty\$\{tab\.dirty \? " is-dirty" : " is-clean"\}`\}/,
    "one box, and the class says which state it is in");
  assert.match(tabs, /aria-hidden=\{tab\.dirty \? undefined : true\}/, "a clean mark is not announced");
  assert.match(shell, /const handleFileDirtyChange = useCallback\(\(tabId: string, dirty: boolean\) =>/);
  assert.match(shell, /setFileTabs\(\(prev\) => setTabDirty\(prev, tabId, dirty\)\);/,
    "the flag is written by the tab-state reducer: same flag, no tab, no new state");
  assert.match(shell, /if \(closing\?\.dirty && !window\.confirm\(translate\("files\.editorCloseUnsaved"\)\)\) return;/);
});

await test("completion is the document's words, with nothing from a language service", async () => {
  const { EMPTY_SETTINGS_FILE, monacoOptionsFor } = await import("../lib/editor/settings/store.ts");
  const options = monacoOptionsFor(EMPTY_SETTINGS_FILE, {});
  assert.equal(options.wordBasedSuggestions, "off", "the record's default: Monaco's own word list stays off");
  // The kind an item carries decides whether Monaco keeps it: the suggest model
  // builds a disabled-kinds set from the `editor.suggest.*` switches and drops
  // matching items, silently, with the popup reading "No suggestions". The
  // document's words are `CompletionItemKind.Text`, so `showWords` is on — the
  // word provider Monaco would own is the one switched off above.
  assert.equal(options.suggest.showWords, true, "the kind our items carry stays enabled");
  assert.match(editor, /CompletionItemKind\.Text/, "the document's words are Text items, not Keywords");
  assert.match(editor, /import \{ completeWords, collectDocumentWords, prefixAtCaret \} from "@\/lib\/editor\/word-completions"/);
  assert.match(editor, /completeWords\(cached\.index, prefix, \{ excludeWord: prefix \}\)/);
  assert.match(editor, /monaco\.languages\.registerCompletionItemProvider\("\*"/);
  assert.equal(options.tabCompletion, "on", "Tab completes, as Sublime's did");
  // Enter is the newline the typist asked for. Monaco's default commits the
  // selected suggestion on Enter, which turned a finished line into a word from
  // the list; the list is accepted with Tab and dismissed with Escape.
  assert.equal(options.acceptSuggestionOnEnter, "off", "Enter never accepts a suggestion");
  // A reload replaces the buffer with an edit over the full range, not a model
  // flush: setValue drops the undo history, which is why Cmd+Z went dead after a
  // save (the refetch re-stated the older text and the model was flushed twice).
  assert.doesNotMatch(editor, /model\.setValue\(/, "no full-model flush in the editor");
  assert.match(editor, /model\.applyEdits\(\[\{ range: model\.getFullModelRange\(\), text: value \}\]\)/,
    "an external reload is one undoable edit");
});

await test("the editor paints with the generated Ayu Monokai theme, not a hand-copied palette", () => {
  assert.match(editor, /monaco\.editor\.defineTheme\(EDITOR_THEME, \{/);
  assert.match(editor, /base: "vs-dark",/);
  assert.match(editor, /rules: ayuMonokaiMonacoRules\.map/);
  assert.match(editor, /colors: ayuMonokaiMonacoColors/);
  assert.match(editor, /theme: editorThemeIdRef\.current/, "the editor is created in the palette the app's theme names, read at the moment the build runs — the load is async and a switch during it must win");
  assert.match(editor, /import \{\s*AYU_MONOKAI_NAME,[\s\S]*?\} from "@\/lib\/editor\/ayu-monokai";/);
  assert.match(editor, /defineTheme\(EDITOR_THEME_LIGHT/, "both generated palettes are registered, so a theme switch has a theme to switch to");
  // The palette is generated from the vendored theme file, and the generator is
  // the only place a colour literal appears.
  const generated = fs.readFileSync("lib/editor/ayu-monokai.ts", "utf8");
  assert.match(generated, /GENERATED by scripts\/build-ayu-monokai\.mjs/);
  assert.match(generated, /Source: vendor\/ayu-monokai/);
  assert.match(generated, /"editor\.background": "#1e1e1e"/, "the app's page, spelled in the generated theme: the `Edit` tab sits on the number the panel paints");
  assert.match(generated, /"editor\.foreground": "#bfbdb6"/);
});

await test("the editor's CSS is tokens only, in the fork's stylesheet", () => {
  const block = theme.slice(theme.indexOf(".file-editor-host"));
  assert.ok(block.length > 100, "the editor styles are in native-theme.css");
  const editorCss = theme.slice(theme.indexOf("/* The file editor"), theme.indexOf("@media (max-width: 640px)", theme.indexOf("/* The file editor")));
  assert.doesNotMatch(editorCss, /#[0-9a-fA-F]{3,8}\b/, "no invented palette");
  assert.doesNotMatch(editorCss, /rgba?\(/, "no raw alpha");
  assert.doesNotMatch(editorCss, /font-size: \d+px/, "type comes from the app's scale");
  assert.match(editorCss, /background: var\(--bg\);/, "the editor sits on the app's code surface token");
  // Monaco measures the box it is mounted in: the host and the Monaco div need
  // heights of their own, or the editor paints a strip. Lost rules, found here.
  assert.match(editorCss, /\.code-editor-host \{[\s\S]*?flex: 1 1 auto;[\s\S]*?min-height: 0;/);
  assert.match(editorCss, /\.code-editor-monaco \{[\s\S]*?width: 100%;[\s\S]*?flex: 1 1 auto;/);
});

await test("every save-bar string exists in the three locales", async () => {
  const keys = [...viewer.matchAll(/t\("(files\.editor[A-Za-z]+)"/g)].map((match) => match[1]);
  // The bar states in words the states that carry a decision — conflict, an outside
  // change, reload, overwrite, revert, a failed save. "Saving…" and "Saved" left the bar
  // on purpose: the editor writes a second after the typing stops, so that sentence
  // reported a machine doing its job, and the row's space belongs to the filename.
  // `components/FileViewer.header.test.mjs` pins that the narration is gone.
  assert.ok(keys.length >= 6, `the bar states its states in words (${keys.length} keys)`);
  const said = new Set(keys);
  for (const state of ["editorConflict", "editorExternalChange", "editorReload", "editorOverwrite", "editorSaveFailed"]) {
    assert.ok(said.has(`files.${state}`), `the bar still says "${state}"`);
  }
  for (const locale of ["en", "zh-CN", "zh-TW"]) {
    const pack = await jiti.import(`../lib/i18n/messages/${locale}.ts`);
    const localePack = Object.values(pack).find((value) => value && typeof value === "object" && "messages" in value)
      ?? Object.values(pack.default ?? {}).find((value) => value && typeof value === "object" && "messages" in value);
    const messages = localePack.messages;
    assert.ok(messages, `${locale} exports a message table`);
    for (const key of new Set(keys)) {
      assert.ok(messages[`files.${key.slice("files.".length)}`], `${locale} says "${key}"`);
    }
  }
});

await test("the languages the editor opens are the ones the viewer can show", async () => {
  const { isEditableExtension, languageForPath } = await jiti.import("../lib/editor/language.ts");
  assert.equal(isEditableExtension("src/App.tsx"), true);
  assert.equal(languageForPath("src/App.tsx"), "typescript");
  assert.equal(languageForPath("notes.md"), "markdown");
  assert.equal(languageForPath("app.json"), "json");
  assert.equal(isEditableExtension("image.png"), false, "an image has a viewer, not an editor");
  assert.equal(isEditableExtension("bundle.wasm"), false, "so has a binary");
  assert.equal(isEditableExtension("Makefile"), true, "a well-known name carries its language");
  assert.equal(languageForPath("Makefile"), "makefile");
  assert.equal(isEditableExtension("LICENSE"), true, "an extension-less text file is text");
});
