import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

/**
 * The shape of Settings › Editor — the parts a merge or a refactor breaks.
 *
 * The task's acceptance criteria are structural, and a type-checker cannot see
 * them: there is exactly **one** new entry in Settings, and the keyboard and the
 * JSON live inside it; the editor is configured from the record and never
 * recreated; the app gained no dependency to do it; the strings are in all three
 * language packs. Those are asserted here, the way `fork-extractions.test.mjs`
 * guards code that git cannot see moving.
 */

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (relative) => readFileSync(join(repoRoot, relative), "utf8");
const require = createRequire(import.meta.url);

async function load() {
  return {
    catalog: await import("../lib/editor/settings/catalog.ts"),
    generated: await import("../lib/editor/settings/monaco-generated.ts"),
  };
}

test("Settings gains exactly one section, and it is the editor", () => {
  const navigation = read("lib/settings-navigation.ts");
  const values = /SETTINGS_SECTION_VALUES = \[([\s\S]*?)\]/.exec(navigation)?.[1] ?? "";
  const ids = [...values.matchAll(/"([a-z]+)"/g)].map((match) => match[1]);
  assert.equal(ids.filter((id) => id === "editor").length, 1, "exactly one editor entry in the section list");

  const panel = read("components/SettingsPanel.tsx");
  const items = /SETTINGS_SECTION_ITEMS: [^=]+ = \[([\s\S]*?)\n\];/.exec(panel)?.[1] ?? "";
  const entries = [...items.matchAll(/\{ id: "([a-z]+)", labelKey: "([^"]+)", requiresProject: (true|false) \}/g)];
  const editor = entries.filter((entry) => entry[1] === "editor");
  assert.equal(editor.length, 1, "one entry in the sidebar of Settings");
  assert.equal(editor[0][2], "settings.editor");
  assert.equal(editor[0][3], "false", "the editor's settings need no project: they are the app's");
  assert.ok(
    panel.includes('{sectionHost("editor", <EditorSettings embedded'),
    "the section renders the page, embedded like every other section",
  );
});

test("the keyboard and the JSON are pages inside it, not sections of their own", () => {
  const panel = read("components/SettingsPanel.tsx");
  assert.ok(!/sectionHost\("keybindings"|sectionHost\("editorKeybindings"/.test(panel), "no second Settings entry for the keyboard");
  assert.ok(!/\{ id: "keyboard"|\{ id: "keybindings"/.test(panel), "the sidebar does not list the shortcuts");

  const page = read("components/EditorSettings.tsx");
  for (const marker of ['"keybindings"', '"json"', "EditorKeybindings", "EditorSettingsJson", "editor.group.keyboard", "editor.group.file"]) {
    assert.ok(page.includes(marker), `the page hosts ${marker}`);
  }

  // The shortcuts page is the whole VS Code experience: search by name, id and key,
  // the platform switch, the recorder, conflicts, `when`, `args`, unbind and reset.
  const kb = read("components/EditorKeybindings.tsx");
  for (const marker of [
    "editor.keybindings.search",
    "editor.keybindings.platform",
    "editor.keybindings.filter",
    "editor.keybindings.conflicts",
    "editor.keybindings.builtInOverlaps",
    "editor.keybindings.whenHint",
    "editor.keybindings.recorder",
    "editor.keybindings.unbind",
    "editor.keybindings.reset",
    "ChordRecorder",
  ]) {
    assert.ok(kb.includes(marker), `the shortcuts page has ${marker}`);
  }
});

test("an editor is configured from the record, and never rebuilt to apply it", () => {
  const codeEditor = read("components/CodeEditor.tsx");
  for (const marker of [
    "editorOptionsOf",
    "registerMonacoEditor",
    "syncMonacoWithEditorSettings",
    "applyEditorSettingsTo",
    "registerEditorCommands",
    "markdownChordOverrides",
  ]) {
    assert.ok(codeEditor.includes(marker), `CodeEditor wires ${marker}`);
  }
  // The options it used to hard-code, and the keys it used to hard-wire: a literal
  // here is a setting the record cannot reach, and a second keybinding path.
  for (const forbidden of [
    "fontSize: 14",
    "minimap: {",
    "renderLineHighlight",
    "tabCompletion:",
    "wordBasedSuggestions",
    "editor.addCommand(",
    "KeyMod.CtrlCmd | monaco.KeyCode.KeyS",
  ]) {
    assert.ok(!codeEditor.includes(forbidden), `CodeEditor still contains the hard-coded ${forbidden}`);
  }
  // The sync is one handle per Monaco module, shared by every editor on the page. A
  // teardown that stops it unsubscribes the whole page: the files still open stop
  // following the record the moment one viewer closes.
  assert.ok(!codeEditor.includes("stopRefs.current = [unregisterCommands, unregisterEditor, stopSync]"),
    "CodeEditor's teardown leaves the page-scoped sync alone");
  assert.ok(codeEditor.includes("stopRefs.current = [unregisterCommands, unregisterEditor]"),
    "and the editor's own handles are the ones it releases");
});

test("the record is stored once, under the app's own keys, by the store alone", () => {
  const prefs = read("lib/app-prefs.ts");
  assert.ok(prefs.includes('editorSettings: "pi-web:editor-settings"'));
  assert.ok(prefs.includes('editorKeybindings: "pi-web:editor-keybindings"'));
  for (const file of ["components/EditorSettings.tsx", "components/EditorKeybindings.tsx", "components/EditorSettingsJson.tsx"]) {
    const source = read(file);
    assert.ok(!source.includes("localStorage."), `${file} writes storage through the store, not by hand`);
  }
});

test("Pi Desk's own auto save switch is a row of General, kept outside the Monaco record", () => {
  const page = read("components/EditorSettings.tsx");
  for (const marker of [
    "EditorAutoSaveRow",
    "readEditorAutoSave",
    "writeEditorAutoSave",
    "subscribeEditorAutoSave",
    "DEFAULT_EDITOR_AUTO_SAVE",
    "AUTO_SAVE_SECONDS",
    "AUTO_SAVE_SEARCH_TERMS",
    "editor.group.piweb",
    "editor.autoSave.title",
    "editor.autoSave.description",
    "editor.autoSave.idHint",
  ]) {
    assert.ok(page.includes(marker), `the page hosts ${marker}`);
  }
  // It is Pi Desk's switch, so it is not a row of the three-layer record: the page
  // shows it in the General section, for the Global scope only (a language layer and
  // a files layer have nothing to say about whether files are written at all), and
  // the search reaches it, because "save" is a search this row answers and none of
  // the Monaco rows is.
  assert.ok(page.includes("showAutoSaveRow"), "the row's placement is one decision");
  assert.ok(page.includes('page === "general"'), "the row is the General section's");
  const prefs = read("lib/app-prefs.ts");
  assert.ok(prefs.includes('editorAutoSave: "pi-web:editor-auto-save"'), "the switch has its own pref key, beside the record");
  const store = read("lib/editor/settings/store.ts");
  assert.ok(!store.includes("autoSave"), "the Monaco record does not carry a key no editor can act on");

  // The machine's gate: the switch shuts the writes the machine starts by itself and
  // never a press, so Cmd+S and the header's Save keep working with it off.
  const machine = read("lib/editor/auto-save.ts");
  for (const marker of [
    "autoEnabled?: () => boolean;",
    "const autoEnabled = env.autoEnabled ?? (() => true);",
    "if (!autoEnabled()) return;",
    "if (autoEnabled()) schedule();",
  ]) {
    assert.ok(machine.includes(marker), `the machine gates its own writes with ${marker}`);
  }
  const viewer = read("components/FileViewer.tsx");
  assert.ok(viewer.includes("autoEnabled: () => readEditorAutoSave(),"), "the viewer hands the switch to the machine");
});

test("the page is styled in the fork's sheet, with no styling values in TSX", () => {
  const css = read("app/native-theme.css");
  for (const className of ["editor-setting-row", "editor-scope-bar", "editor-kb-row", "editor-recorder", "editor-json-read", "editor-layer-chip"]) {
    assert.ok(css.includes(`.${className}`), `.${className} is styled in app/native-theme.css`);
  }
  for (const file of ["components/EditorSettings.tsx", "components/EditorKeybindings.tsx", "components/EditorSettingsJson.tsx"]) {
    const source = read(file);
    assert.ok(!/style=\{\{/.test(source), `${file} carries no inline style block`);
  }
});

test("the strings are in every language pack", () => {
  const keys = [
    "settings.editor", "editor.page.keybindings", "editor.scope.hint.file", "editor.command.save", "editor.json.applied",
    "editor.group.piweb", "editor.autoSave.title", "editor.autoSave.description", "editor.autoSave.idHint",
    "editor.autoSave.noticeOn", "editor.autoSave.noticeOff",
  ];
  for (const locale of ["en", "zh-CN", "zh-TW"]) {
    const pack = read(`lib/i18n/messages/${locale}.ts`);
    for (const key of keys) assert.ok(pack.includes(`"${key}":`), `${locale} is missing ${key}`);
  }
});

test("the feature added no dependency: the glob matcher is this repository's own", () => {
  const manifest = require(join(repoRoot, "package.json"));
  const dependencies = { ...manifest.dependencies, ...manifest.devDependencies };
  for (const forbidden of ["minimatch", "micromatch", "picomatch", "fast-glob", "tinyglobby", "vscode-jsonrpc"]) {
    assert.ok(!(forbidden in dependencies), `${forbidden} was not here before, and the feature does not need it`);
  }
  const installed = JSON.parse(readFileSync(join(repoRoot, "node_modules/monaco-editor/package.json"), "utf8"));
  assert.equal(installed.version, "0.52.2");
  assert.ok(
    Object.hasOwn(dependencies, "monaco-editor") && dependencies["monaco-editor"] === "^0.52.2",
    "the editor the page describes is the editor the app ships",
  );
});

test("every option Monaco documents is a row, or an exclusion with a reason", async () => {
  const { catalog, generated } = await load();
  const MONACO_OPTION_SCHEMA = generated.MONACO_OPTION_SCHEMA;
  const uncovered = MONACO_OPTION_SCHEMA.map((schema) => schema.id).filter((id) => !catalog.coversEditorOption(id));
  assert.deepEqual(uncovered, [], "a documented option the page neither shows nor explains");
  const documented = new Set(MONACO_OPTION_SCHEMA.map((schema) => schema.id));
  const stale = Object.keys(catalog.EDITOR_OPTION_EXCLUSIONS).filter((id) => !documented.has(id));
  assert.deepEqual(stale, [], "an exclusion names an option this Monaco does not have: the page must stop excusing it");
  for (const [id, reason] of Object.entries(catalog.EDITOR_OPTION_EXCLUSIONS)) {
    assert.ok(reason.length > 20, `${id}'s exclusion is not a sentence a reader can act on`);
  }
});
