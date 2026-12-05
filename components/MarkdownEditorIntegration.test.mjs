import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import { createJiti } from "jiti";

/**
 * The Markdown All in One layer, wired to the app.
 *
 * The pure modules (`lib/editor/markdown/*`) are tested for behaviour; this file
 * guards the wiring, which no type check catches:
 *
 *  - the editor registers the commands, their keys, and the paste rule, and stops
 *    doing all of that for a non-Markdown buffer, a read-only buffer, or a switch
 *    that is off;
 *  - the file viewer shows the toolbar where a reader can find it, and shows a
 *    command's answer;
 *  - the Settings panel owns the switches the editor re-registers from;
 *  - every command and every notice has the words to say it in, in English (the
 *    registry test keeps the other locales level with it).
 *
 * The wiring is asserted on the sources, in this app's established way: a merge
 * that drops a registration, a listener, or a mount fails here, not in a browser.
 */

const jiti = createJiti(import.meta.url);
const { MARKDOWN_COMMANDS } = await jiti.import("../lib/editor/markdown/commands.ts");
const { englishMessages: enMessages } = await jiti.import("../lib/i18n/locale-plugins.ts");

const read = (name) => readFileSync(new URL(`./${name}`, import.meta.url), "utf8");

const editor = read("CodeEditor.tsx");
const viewer = read("FileViewer.tsx");
const menu = read("MarkdownMenuButton.tsx");
const shell = read("AppShell.tsx");
const settingsSection = read("MarkdownEditingSection.tsx");
const editorSettingsPage = read("EditorSettings.tsx");
const prefs = readFileSync(new URL("../lib/app-prefs.ts", import.meta.url), "utf8");
const css = readFileSync(new URL("../app/native-theme.css", import.meta.url), "utf8");

test("the editor registers the Markdown commands, and only where they belong", () => {
  assert.match(editor, /registerMarkdownCommands\(editor, bridge, markdownSettings, monaco, MARKDOWN_COMMANDS, markdownChordOverrides\(\)\)/,
    "the set is registered, and the chords come from Settings › Editor › Keyboard Shortcuts");
  assert.match(editor, /if \(language !== "markdown" \|\| readOnly\) return;/,
    "a plain text buffer and a read-only buffer get no Markdown keys");
  // Registration is disposable as a set: a settings change takes every key off
  // before putting the new set on, so a switch that went off cannot leave a key.
  assert.match(editor, /const registration = registerMarkdownCommands/);
  assert.match(editor, /registration\.dispose\(\)/);
  assert.match(editor, /\[ready, filePath, language, readOnly, markdownSettings, keybindingVersion\]/,
    "the set is rebuilt when the file, the language, the read-only flag, the switches, or a rebound chord changes");
});

test("a keystroke the Markdown layer does not want reaches the editor's own command", () => {
  // The fallback is the whole reason Enter, Tab and Cmd+K still work outside a
  // list: `commands.ts` hands the keystroke over, and the bridge triggers it.
  assert.match(readFileSync(new URL("../lib/editor/markdown/commands.ts", import.meta.url), "utf8"),
    /bridge\.fallback\(hand\.id, hand\.args\)/);
  assert.match(readFileSync(new URL("../lib/editor/markdown/commands.ts", import.meta.url), "utf8"),
    /keystroke\("pi\.markdown\.list\.newline", "markdown\.command\.listNewline", \["enter"\], \{ id: "type", args: \{ text: "\\n" \} \},/,
    "Enter handed back is the editor's type with a newline: a bare type swallows the key");
  assert.match(readFileSync(new URL("../lib/editor/markdown/bridge.ts", import.meta.url), "utf8"),
    /editor\.trigger\("pi\.markdown", commandId, args \?\? null\)/);
});

test("paste-as-link runs before Monaco's own paste, and the clipboard text reaches the commands", () => {
  // The capture phase is the point: Monaco's textarea handler is a child, and a
  // bubble listener would run after the paste already happened.
  assert.match(editor, /addEventListener\("paste", onPaste as EventListener, true\)/);
  assert.match(editor, /removeEventListener\("paste", onPaste as EventListener, true\)/);
  assert.match(editor, /event\.preventDefault\(\)/);
  assert.match(editor, /clipboardText: \(\) => clipboardRef\.current/);
});

test("a Markdown answer is one undo step, with the caret where the command asked", () => {
  const bridge = readFileSync(new URL("../lib/editor/markdown/bridge.ts", import.meta.url), "utf8");
  assert.match(bridge, /editor\.executeEdits\("pi\.markdown", edits, cursors/);
  // The cursors are Monaco's own class: plain objects are not accepted, and the
  // only place that can name them is the component that loaded Monaco.
  assert.match(editor, /new monaco\.Selection\(/);
  // Monaco's Selection is (anchor, caret), not (start, end). Passing the layer's
  // ordered start with the caret names one place twice for a bottom-up selection
  // and collapses it to a caret, so the anchor is the end the caret is not.
  assert.match(editor, /const anchor = caretIsEnd \? start : end;/,
    "a selection dragged bottom-up keeps its range, not just its text");
  assert.match(editor, /new monaco\.Selection\(\n\s*anchor\.line \+ 1,/, "the anchor comes first");
  // A notice-only answer must not touch the buffer: an empty edit list would add
  // an undo step that undoes nothing and would mark the file dirty for nothing.
  assert.match(readFileSync(new URL("../lib/editor/markdown/commands.ts", import.meta.url), "utf8"),
    /if \(result\.edits\.length === 0 && result\.selections\.length === 0\) return;/);
});

test("saving refreshes an existing table of contents, and the save itself is unchanged", async () => {
  // The save is an editor command, and the keyboard page owns its chord: the
  // registration is the app's, the chord is the record's (default `mod+s`, which is
  // Cmd and Ctrl on every platform). Asserted from both sides here.
  const { PI_DESK_COMMANDS } = await import("../lib/editor/settings/keybindings.ts");
  const save = PI_DESK_COMMANDS.find((command) => command.id === "pi.editor.save");
  assert.equal(save?.key, "mod+s", "the record's chord for Save is the one the shipped editor used");
  assert.match(editor, /registerEditorCommands\(editor, \[\s*\{[\s\S]*?id: "pi\.editor\.save"/, "the command is registered on the editor");
  const block = editor.match(/id: "pi\.editor\.save",[\s\S]*?run: \(\) => \{[\s\S]*?\n        \},/);
  assert.ok(block, "and its run body is there to read");
  assert.match(block[0], /if \(languageRef\.current === "markdown"\)/);
  assert.match(block[0], /applyMarkdownSaveHooks\(bridge, markdownSettingsRef\.current\)/);
  assert.match(block[0], /onSaveRef\.current\?\.\(\);/, "the save runs after the hook, and always");
});

test("the header's menu offers the commands, and the command's answer is said once", () => {
  // The menu and the editor are one component now: the menu is a control in the
  // file's own header, and the header belongs to the viewer that owns the editor. So
  // a row runs the editor handle directly — no command travels across the shell, and
  // no gate has to guess which tab is on screen.
  assert.match(viewer, /<MarkdownMenuButton/);
  assert.match(viewer, /const markdownMenuShown = isMarkdown && canEdit && effectiveDisplayMode === "edit";/,
    "the button is offered only for the Markdown buffer being edited: in preview, in a diff, in a read-only file, it is not there");
  assert.match(viewer, /run=\{runMarkdownInEditor\}/);
  assert.match(viewer, /editorRef\.current\?\.runCommand\(id\)/,
    "a row runs the editor's command, so the change is one undo step");
  assert.ok(!/onCommands/.test(shell),
    "the shell publishes nothing: it has no Markdown control of its own to feed");
  // The strip of Markdown is gone, and so is the sentence strip under it: the answer
  // a refusal needs is said on the app's notice shelf, once.
  assert.doesNotMatch(viewer, /MarkdownToolbar|markdownNotice|markdown-toolbar-notice/,
    "no toolbar row, no notice strip: the editor's surface carries no row of its own");
  assert.match(viewer, /appNotify\.warning\(\{ message: t\(notice\) \}\)/);
});

test("the header's menu draws its labels and chords from the command list, never its own copy", () => {
  // The row's words, the row's key and the key that is registered are one record in
  // `commands.ts`. Two spellings of one command is how a row ends up naming a key
  // that does something else.
  assert.match(menu, /MARKDOWN_COMMANDS/);
  assert.match(menu, /t\(command\.titleKey\)/);
  assert.match(menu, /command\.keybindings/);
  assert.match(menu, /chordLabel\(keys, isMac\)/);
  // The master switch closes the door: with the feature off, the keys are not
  // registered, and a row that did nothing would be worse than no row.
  assert.match(menu, /if \(!settings\.enabled\) return null;/);
});

test("every menu row is a real command, with a glyph of its own", () => {
  // An id the command list does not have renders a label with no glyph, and a command
  // with no id in the list renders nothing at all. The menu's tables are data, so
  // they are checked as data: the file is a component, so the data is transpiled out
  // of it (the app's established way of running a component's pure pieces).
  const block = menu.slice(menu.indexOf("const ICONS"), menu.indexOf("function isMacPlatform"));
  assert.ok(block.length > 200, "the menu's tables were found in the source");
  const code = ts.transpileModule(`${block}\nexports.MENU_COMMAND_IDS = SECTIONS.flat();\nexports.MENU_ICON_IDS = Object.keys(ICONS);`, {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const exports = {};
  vm.runInNewContext(code, { exports });
  const ids = new Set(MARKDOWN_COMMANDS.map((command) => command.id));
  const icons = new Set(exports.MENU_ICON_IDS);
  assert.ok(exports.MENU_COMMAND_IDS.length >= 15, `the menu offers a set of commands (${exports.MENU_COMMAND_IDS.length})`);
  for (const id of exports.MENU_COMMAND_IDS) {
    assert.ok(ids.has(id), `${id} is a command the app registers`);
    assert.ok(icons.has(id), `${id} has a glyph in the menu`);
  }
  assert.equal(new Set(exports.MENU_COMMAND_IDS).size, exports.MENU_COMMAND_IDS.length, "no command twice in the menu");
});

test("the menu draws its labels and chords from the command list, never its own copy", () => {
  // The row's label, its hint and its action are one record in `commands.ts`. Two
  // spellings of one command is how a hint ends up naming a key that does something
  // else. The menu is presentation: it reads the registry and runs what it finds.
  assert.match(menu, /MARKDOWN_COMMANDS/);
  assert.match(menu, /t\(command\.titleKey\)/, "the label is the registry's key, translated at render");
  assert.match(menu, /command\.keybindings/, "the hint is the registered binding");
  assert.match(menu, /chordLabel\(/, "and it is spelled the way the app spells a chord");
  // The menu is the feature's front door, so the master switch closes it.
  assert.match(menu, /if \(!settings\.enabled\) return null;/);
});

test("a phone's Enter is a switch of its own, and a desktop never sees it", () => {
  const configSource = readFileSync(new URL("../lib/editor/markdown/config.ts", import.meta.url), "utf8");
  const commandSource = readFileSync(new URL("../lib/editor/markdown/commands.ts", import.meta.url), "utf8");
  assert.match(configSource, /phoneListContinuation: false,/, "off by default: a phone's Enter writes no item the thumb did not ask for");
  assert.match(configSource, /export function enterMode\(/, "one function answers what Enter does, on this device, with these switches");
  assert.ok(configSource.includes('window.matchMedia("(pointer: coarse)")'), "a phone is the app's own test for a touch pointer");
  assert.match(settingsSection, /update\(\{ phoneListContinuation: enabled \}\)/, "the switch lives in Settings › Editor › Markdown");
  assert.match(settingsSection, /t\("settings\.markdownPhoneListContinuation"\)/, "with words of its own, in every locale");
  assert.match(commandSource, /enterMode\(settings, isPhone\) === "insertLine"/, "the wiring routes the one key, in one place");
  assert.match(menu, /"pi\.markdown\.list\.insertLine"/, "the menu carries the row, so the behaviour is reachable by key");
  assert.ok(commandSource.includes('keystroke("pi.markdown.list.newlinePhone"'), "the phone's Enter is a registered command, so the palette reaches it");
});

test("the switches live in Settings, and the editor hears about them", () => {
  assert.match(editorSettingsPage, /<MarkdownEditingSection \/>/, "the section is a page of Settings › Editor, below Settings JSON");
  assert.match(settingsSection, /saveMarkdownSettings\(patch\)/);
  assert.match(settingsSection, /AppSelect/);
  assert.match(settingsSection, /ConfigSwitch/);
  // One pref key, in the app's preference store; the editor re-reads on the
  // event the write dispatches, and on the storage event from another tab.
  assert.match(prefs, /markdownEditing: "pi-web:markdown-editing"/);
  const config = readFileSync(new URL("../lib/editor/markdown/config.ts", import.meta.url), "utf8");
  assert.match(config, /window\.dispatchEvent\(new Event\(MARKDOWN_SETTINGS_CHANGED\)\)/);
  const hook = readFileSync(new URL("../hooks/useMarkdownSettings.ts", import.meta.url), "utf8");
  assert.match(hook, /addEventListener\(MARKDOWN_SETTINGS_CHANGED, refresh\)/);
  assert.match(hook, /event\.key === APP_PREF_KEYS\.markdownEditing/);
});

test("every command and notice has words in English", () => {
  // A command whose title key is missing renders its key in the palette and the
  // tooltip; a notice whose key is missing tells the reader "markdown.notice.*".
  // Neither tsc nor the registry test sees these, because the keys are built in
  // the command list, not at a t() call site.
  const messages = enMessages;
  const sources = [
    "../lib/editor/markdown/commands.ts",
    "../lib/editor/markdown/formatting.ts",
    "../lib/editor/markdown/toc.ts",
    "../lib/editor/markdown/tables.ts",
    "../lib/editor/markdown/lists.ts",
  ].map((path) => readFileSync(new URL(path, import.meta.url), "utf8"));
  const keys = new Set();
  for (const command of MARKDOWN_COMMANDS) keys.add(command.titleKey);
  for (const source of sources) {
    for (const match of source.matchAll(/"(markdown\.notice\.[A-Za-z0-9]+)"/g)) keys.add(match[1]);
  }
  for (const key of keys) {
    const text = messages[key];
    assert.ok(typeof text === "string" && text.length > 0, `${key} has no English words`);
  }
  assert.ok(keys.size >= 30, `the command list is wired (${keys.size} keys checked)`);
});

test("the Markdown menu's row styles through the family and the palette, not literals", () => {
  // The strip's rules left with the strip. What remains is one icon row in the file's
  // header: the app's shared icon-button family with a width of its own, and its card
  // is the shared `.app-menu` surface every menu in the app wears.
  for (const rule of [".file-workbench-icon-button", ".markdown-menu-button", ".app-menu"]) {
    assert.ok(css.includes(rule), `${rule} is in the fork sheet`);
  }
  const at = css.indexOf(".markdown-menu-button {");
  assert.ok(at > 0, "the menu row has rules of its own");
  const block = css.slice(at, at + 700);
  assert.ok(!/#[0-9a-fA-F]{3,6}|rgba?\(/.test(block), "no literal colour in the menu row's rules");
  assert.ok(!/\.markdown-(editor-)?toolbar/.test(css), "the strip's rules are gone from the sheet with the strip");
});

test("the settings section and the menu are mounted where the app's rules apply", () => {
  // No raw <select>, no inline style values: the app's own picker and classes.
  assert.ok(!/<select/.test(settingsSection), "form choices go through AppSelect");
  assert.ok(!/style=\{\{/.test(menu), "the menu carries no inline styling");
  assert.match(css, /\.settings-markdown-choice \{[\s\S]*\}/);
});
