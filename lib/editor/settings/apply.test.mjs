import assert from "node:assert/strict";
import test from "node:test";

/**
 * The apply: from the record to a live editor, without rebuilding it.
 *
 * The rule the whole module is built around is that a settings change never
 * recreates an editor. A recreated editor loses its cursor, its selection, its
 * undo stack and its scroll position, so a user changing the font size would lose
 * what they were doing; the change goes through `updateOptions` and, for the one
 * case the app owns, `model.updateOptions`.
 *
 * That one case is indentation. With `editor.detectIndentation` on, Monaco has
 * already read the file's own indentation into the *model*, and a global
 * `tabSize` written over it is the regression this file pins: the app writes the
 * model only when a language or files layer decided the indentation, or when the
 * user turned detection off.
 */

function installBrowser() {
  const store = new Map();
  const handlers = new Map();
  const window = {
    localStorage: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => { store.set(key, String(value)); },
      removeItem: (key) => { store.delete(key); },
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
  const document = {
    addEventListener: (type, handler) => { handlers.set(type, handler); },
    removeEventListener: (type) => { handlers.delete(type); },
    dispatchEvent: (event) => {
      const handler = handlers.get(event.type);
      if (handler) handler(event);
      return true;
    },
  };
  globalThis.window = window;
  globalThis.localStorage = window.localStorage;
  globalThis.document = document;
  globalThis.CustomEvent = class {
    constructor(type, init) {
      this.type = type;
      this.detail = init?.detail;
    }
  };
  return {
    store,
    restore() {
      delete globalThis.window;
      delete globalThis.localStorage;
      delete globalThis.document;
      delete globalThis.CustomEvent;
    },
  };
}

/** An `ICodeEditor` with the parts this module touches, and a log of what it was told. */
function fakeEditor(options) {
  const { languageId = "typescript", fileName = "/repo/a.ts", modelOptions } = options ?? {};
  const disposeListeners = [];
  const optionListeners = [];
  const modelState = modelOptions ?? { tabSize: 4, indentSize: 4, insertSpaces: true };
  const editor = {
    optionCalls: [],
    modelCalls: [],
    detectCalls: [],
    languageId,
    fileName,
    updateOptions(given) {
      editor.optionCalls.push(given);
    },
    getModel() {
      return model;
    },
    onDidDispose(listener) {
      disposeListeners.push(listener);
      return { dispose() {} };
    },
    added: [],
    disposables: 0,
    addAction(descriptor) {
      editor.added.push(descriptor);
      editor.disposables += 1;
      return {
        dispose: () => {
          editor.disposables -= 1;
        },
      };
    },
    fireDispose() {
      for (const listener of disposeListeners) listener();
    },
    fireModelSwitch(next) {
      model = next ?? null;
      for (const listener of modelSwitchListeners) listener({ previousModel: null, newModel: model });
    },
  };
  const modelSwitchListeners = [];
  let model = {
    // The uri and language follow the editor: the same editor shows another file, and
    // the layers are looked up by what the buffer is, not by what it was at mount.
    get uri() { return { path: editor.fileName, fsPath: editor.fileName, scheme: "file" }; },
    getLanguageId: () => editor.languageId,
    getOptions: () => ({ ...modelState }),
    /** What the model service does too: write the options, then report them. */
    updateOptions(given) {
      editor.modelCalls.push(given);
      Object.assign(modelState, given);
      for (const listener of optionListeners) listener();
    },
    detectIndentation(defaultInsertSpaces, defaultTabSize) {
      editor.detectCalls.push([defaultInsertSpaces, defaultTabSize]);
      // Detection's answer for a tab-indented file: tabs, at the settings' width.
      modelState.insertSpaces = false;
      modelState.tabSize = defaultTabSize;
      modelState.indentSize = defaultTabSize;
    },
    onDidChangeOptions(listener) {
      optionListeners.push(listener);
      return { dispose() { const at = optionListeners.indexOf(listener); if (at >= 0) optionListeners.splice(at, 1); } };
    },
  };
  editor.onDidUpdateEditorModel = (listener) => {
    modelSwitchListeners.push(listener);
    return { dispose() { const at = modelSwitchListeners.indexOf(listener); if (at >= 0) modelSwitchListeners.splice(at, 1); } };
  };
  return editor;
}

/** The parts of the `monaco` module this module touches. */
function fakeMonaco() {
  const self = { batches: [], disposed: 0, themes: [], editor: null };
  self.editor = {
    // `this` inside a method is `monaco.editor`, so the log is closed over, not `this`.
    addKeybindingRules(rules) {
      const batch = { rules, disposed: false };
      self.batches.push(batch);
      return {
        dispose() {
          batch.disposed = true;
          self.disposed += 1;
        },
      };
    },
    setTheme(theme) {
      self.themes.push(theme);
    },
  };
  return self;
}

async function load() {
  return {
    apply: await import("./apply.ts"),
    store: await import("./store.ts"),
    keys: await import("./keys.ts"),
    kb: await import("./keybindings.ts"),
  };
}

test("a registered editor is handed the merged options, and nothing is recreated", async () => {
  const { apply, store } = await load();
  const monaco = fakeMonaco();
  const editor = fakeEditor({ languageId: "typescript", fileName: "/repo/a.ts" });

  let file = store.EMPTY_SETTINGS_FILE;
  file = store.withValue(file, "global", null, "editor.fontSize", 16);
  file = store.withValue(file, "language", "typescript", "editor.fontFamily", "JetBrains Mono");
  file = store.withValue(file, "files", "*.ts", "editor.minimap.enabled", false);

  const count = apply.registeredEditorCount();
  const stop = apply.registerMonacoEditor(monaco, editor);
  assert.equal(apply.registeredEditorCount(), count + 1);
  // Registration hands the record over at once: an editor created after a settings
  // change is born with it, so nothing is shown from a stale record.
  assert.equal(editor.optionCalls.length, 1, "registration applies the record");

  apply.applyEditorSettings(file);
  assert.equal(editor.optionCalls.length, 2, "one updateOptions call per change");
  const given = editor.optionCalls[1];
  assert.equal(given.fontSize, 16, "the global layer");
  assert.equal(given.fontFamily, "JetBrains Mono", "the language layer");
  assert.equal(given.minimap.enabled, false, "the files layer, nested as Monaco takes it");
  assert.equal(editor.modelCalls.length, 0, "a global change does not write the model");

  stop();
  assert.equal(apply.registeredEditorCount(), count, "the teardown removes the editor from the registry");
  const before = editor.optionCalls.length;
  apply.applyEditorSettings(file);
  assert.equal(editor.optionCalls.length, before, "a removed editor is not handed anything");
});

test("the scope is read on every change, because the same editor shows another file", async () => {
  const { apply, store } = await load();
  const monaco = fakeMonaco();
  const editor = fakeEditor({ languageId: "markdown", fileName: "/repo/notes.md" });
  let scope = apply.editorScopeOf(editor);
  const stop = apply.registerMonacoEditor(monaco, editor, () => scope);

  let file = store.EMPTY_SETTINGS_FILE;
  file = store.withValue(file, "files", "*.md", "editor.wordWrap", "on");
  apply.applyEditorSettings(file);
  assert.equal(editor.optionCalls.at(-1).wordWrap, "on");

  // The tab moved to a TypeScript buffer: the layer must stop applying.
  editor.fileName = "/repo/a.ts";
  editor.languageId = "typescript";
  scope = apply.editorScopeOf(editor);
  apply.applyEditorSettings(file);
  assert.notEqual(editor.optionCalls.at(-1).wordWrap, "on", "the files layer follows the buffer, not the mount");
  stop();
});

test("the view's own options sit over the record on every apply", async () => {
  const { apply, store } = await load();
  const monaco = fakeMonaco();
  const editor = fakeEditor({ languageId: "markdown", fileName: "/repo/notes.md" });
  // The file header's word-wrap toggle for one open tab: a layer above the record,
  // read on every apply because the toggle moves while the editor stays alive.
  let wrap = true;
  const stop = apply.registerMonacoEditor(monaco, editor, null, () => (wrap ? { wordWrap: "on" } : {}));
  // Registration is where the regression lived. The record is handed over the moment
  // the editor is created, so an apply that wrote the record alone reset the toggle to
  // the record's value before the first paint, and the toolbar's wrap button did
  // nothing in the Edit tab while it worked in the read view.
  assert.equal(editor.optionCalls.at(-1).wordWrap, "on", "registration keeps the view's override");

  const file = store.withValue(store.EMPTY_SETTINGS_FILE, "global", null, "editor.wordWrap", "wordWrapColumn");
  apply.applyEditorSettings(file);
  assert.equal(editor.optionCalls.at(-1).wordWrap, "on", "a settings change never takes the tab's toggle away");

  // The toggle off says nothing: the record's own value is in charge again.
  wrap = false;
  apply.applyEditorSettings(file);
  assert.equal(editor.optionCalls.at(-1).wordWrap, "wordWrapColumn", "off hands the record its value back");
  stop();
});

test("a live editor that registers again replaces its old registration", async () => {
  const { apply, store } = await load();
  const monaco = fakeMonaco();
  const editor = fakeEditor({ languageId: "markdown", fileName: "/repo/notes.md" });
  const count = apply.registeredEditorCount();
  // The module that loaded first registers the editor; the registry lives on
  // `globalThis`, so a hot reload re-evaluates the module and the editor still on
  // screen is registered a second time, by the new closure.
  apply.registerMonacoEditor(monaco, editor);
  const stop = apply.registerMonacoEditor(monaco, editor, null, () => ({ wordWrap: "on" }));
  assert.equal(apply.registeredEditorCount(), count + 1, "one registration per live editor, not two");

  const file = store.withValue(store.EMPTY_SETTINGS_FILE, "global", null, "editor.wordWrap", "off");
  apply.applyEditorSettings(file);
  // The stale applier had no view layer: left in the set, it would write the record
  // over the tab's toggle for the life of this editor.
  assert.equal(editor.optionCalls.at(-1).wordWrap, "on", "the stale applier is gone, so the view's layer survives");

  stop();
  assert.equal(apply.registeredEditorCount(), count, "the registration that replaced the old one is the one counted");
});

test("indentation: the layer's numbers go to the model, the Global layer's to the shared options", async () => {
  const { apply, store } = await load();
  const monaco = fakeMonaco();

  // The trap this is built around: in the standalone build an editor's options are
  // fed into the shared editor configuration, and the model service applies that
  // configuration to *every* model. A per-file number in the editor options is
  // therefore a page-wide number, and two editors fight over it (measured in a real
  // browser: a `*.ts` tabSize 8 layer and a Markdown editor on the same page, and
  // the TypeScript model came out 5/on-tabs).
  let file = store.withValue(store.EMPTY_SETTINGS_FILE, "files", "*.ts", "editor.tabSize", 8);
  file = store.withValue(file, "files", "*.ts", "editor.insertSpaces", true);

  const ts = fakeEditor({ languageId: "typescript", fileName: "//repo/a.ts" });
  const md = fakeEditor({ languageId: "markdown", fileName: "/repo/notes.md" });
  const stopTs = apply.registerMonacoEditor(monaco, ts);
  const stopMd = apply.registerMonacoEditor(monaco, md);
  apply.applyEditorSettings(file);

  const shared = ts.optionCalls.at(-1);
  assert.equal(shared.tabSize, 2, "the editor options carry the Global layer's tab size, the app's default");
  assert.equal(shared.detectIndentation, true, "and detection stays on in the shared configuration");
  assert.notEqual(shared.tabSize, 8, "the files layer never reaches the shared options");
  assert.deepEqual(ts.modelCalls.at(-1), { tabSize: 8, insertSpaces: true, indentSize: 8 }, "the layer reaches this file's model");
  assert.equal(md.modelCalls.length, 0, "and stops at that file: the Markdown buffer's model is untouched");

  // The model service re-applies the shared configuration on its own schedule, so a
  // number written once can be overwritten a tick later. The registration answers it.
  const writesBefore = ts.modelCalls.length;
  ts.getModel().updateOptions({ tabSize: 5, insertSpaces: false, indentSize: 5 });
  assert.ok(ts.modelCalls.length > writesBefore, "the model service's write is answered");
  assert.deepEqual(ts.getModel().getOptions(), { tabSize: 8, indentSize: 8, insertSpaces: true }, "and the layer's numbers stand");

  // A model the app does not decide is left alone, even when it changes. The one
  // write in the log is the simulated model-service write itself.
  md.getModel().updateOptions({ tabSize: 5, insertSpaces: false, indentSize: 5 });
  assert.equal(md.modelCalls.length, 1, "a file with no indentation layer: the app adds no write of its own");
  assert.deepEqual(md.getModel().getOptions(), { tabSize: 5, indentSize: 5, insertSpaces: false }, "and detection's answer stands");

  // Taking the layer away hands the file back to detection, with the settings as its
  // defaults — otherwise the model keeps a number the user has just removed.
  apply.applyEditorSettings(store.EMPTY_SETTINGS_FILE);
  assert.deepEqual(ts.detectCalls.at(-1), [true, 2], "detection is handed the file again, on the Global layer's defaults");

  // Detection off in the Global layer is the shared configuration's own job: the
  // model service writes those numbers into every model, so the app writes none.
  let detectionOff = store.withValue(store.EMPTY_SETTINGS_FILE, "global", null, "editor.detectIndentation", false);
  detectionOff = store.withValue(detectionOff, "global", null, "editor.tabSize", 8);
  const off = fakeEditor({ languageId: "typescript", fileName: "/repo/off.ts" });
  const stopOff = apply.registerMonacoEditor(monaco, off);
  apply.applyEditorSettings(detectionOff);
  assert.equal(off.optionCalls.at(-1).detectIndentation, false, "the shared options say detection is off");
  assert.equal(off.optionCalls.at(-1).tabSize, 8, "with the settings' width");
  assert.equal(off.modelCalls.length, 0, "and the model service applies that to every model; the app does not write one");

  // The explanation the row shows.
  const indentation = apply.indentationOf(file, { languageId: "typescript", fileName: "/repo/a.ts" });
  assert.equal(indentation.tabSize, 8);
  assert.ok(apply.layerSetsIndentation(file, { languageId: "typescript", fileName: "/repo/a.ts" }));
  assert.equal(apply.layerSetsIndentation(store.EMPTY_SETTINGS_FILE, { languageId: "typescript", fileName: "/repo/a.ts" }), false);

  stopTs();
  stopMd();
  stopOff();
});

test("the file viewer's Indentation row outranks the record's layers", async () => {
  const { apply, store } = await load();
  const monaco = fakeMonaco();

  // Two surfaces decide one model. A record layer decides a whole language; the file
  // viewer's Indentation row decides the document on screen, and the row *prints the
  // numbers the model carries*. A layer that kept writing into a claimed model would
  // leave that row lying and the Tab key doing something else, so the claim wins while
  // it lasts and the file goes back to the layers the moment it is released.
  let file = store.withValue(store.EMPTY_SETTINGS_FILE, "language", "typescript", "editor.tabSize", 8);
  file = store.withValue(file, "language", "typescript", "editor.insertSpaces", true);
  const ts = fakeEditor({ languageId: "typescript", fileName: "/repo/a.ts" });
  const model = ts.getModel();

  // The row's choice, exactly as `applyIndentToModel` in `CodeEditor.tsx` makes it.
  apply.claimModelIndentation(model, true);
  const stop = apply.registerMonacoEditor(monaco, ts);
  apply.applyEditorSettings(file);
  assert.equal(ts.modelCalls.length, 0, "the layer writes nothing into a claimed model");
  assert.equal(ts.detectCalls.length, 0, "and the hand-back to detection is not run over the row's choice");

  // The model service's write is answered by nobody: the document's numbers are the
  // document's, and neither a settings change nor the shared configuration reaches them.
  const writes = ts.modelCalls.length;
  model.updateOptions({ tabSize: 2, insertSpaces: true, indentSize: 2 });
  assert.equal(ts.modelCalls.length, writes + 1, "the app answers that write with none of its own");
  assert.deepEqual(model.getOptions(), { tabSize: 2, indentSize: 2, insertSpaces: true }, "the row's numbers stand");

  // Released ("Detect indentation" in the same row): the layer decides this file again.
  assert.ok(apply.modelIndentationIsClaimed(model), "the claim is readable, for the row's own words");
  apply.claimModelIndentation(model, false);
  apply.applyEditorSettings(file);
  assert.deepEqual(ts.modelCalls.at(-1), { tabSize: 8, insertSpaces: true, indentSize: 8 },
    "the language layer takes the file back");
  assert.equal(apply.modelIndentationIsClaimed(model), false, "and the claim is gone");
  stop();
});

test("a model switch re-reads the layers and the model the app owns", async () => {
  const browser = installBrowser();
  try {
    const { apply, store } = await load();
    const monaco = fakeMonaco();
    let file = store.withValue(store.EMPTY_SETTINGS_FILE, "files", "*.md", "editor.tabSize", 4);
    file = store.withValue(file, "files", "*.md", "editor.insertSpaces", true);
    // The registration reads the record from storage, the way a live editor does, so
    // the layer is written where the page writes it. A test that only builds the
    // record and never writes it reads whatever a previous test left in storage.
    store.writeEditorSettings(file);
    const editor = fakeEditor({ languageId: "typescript", fileName: "/repo/a.ts" });
    const stop = apply.registerMonacoEditor(monaco, editor);
    assert.equal(editor.modelCalls.length, 0, "a TypeScript buffer has no layer here");

    // The viewer shows a Markdown buffer in the same editor.
    editor.languageId = "markdown";
    editor.fireModelSwitch(null);
    editor.fileName = "/repo/notes.md";
    const next = fakeEditor({ languageId: "markdown", fileName: "/repo/notes.md" }).getModel();
    editor.getModel = () => next;
    editor.fileName = "/repo/notes.md";
    editor.languageId = "markdown";
    editor.fireModelSwitch(next);
    assert.deepEqual(next.getOptions(), { tabSize: 4, indentSize: 4, insertSpaces: true }, "the new file's layer reaches the new model");
    stop();
  } finally {
    browser.restore();
  }
});

test("a disposed editor leaves the registry on its own", async () => {
  const { apply, store } = await load();
  const monaco = fakeMonaco();
  const editor = fakeEditor();
  const count = apply.registeredEditorCount();
  apply.registerMonacoEditor(monaco, editor);
  assert.equal(apply.registeredEditorCount(), count + 1);
  const atRegistration = editor.optionCalls.length;
  editor.fireDispose();
  assert.equal(apply.registeredEditorCount(), count, "a viewer that unmounted without the teardown cannot leave a dead editor");

  apply.applyEditorSettings(store.withValue(store.EMPTY_SETTINGS_FILE, "global", null, "editor.fontSize", 20));
  assert.equal(editor.optionCalls.length, atRegistration, "and it is not handed the change");
});

test("the keybinding rules are the user's, and one batch replaces the last", async () => {
  const { apply, kb } = await load();
  const monaco = fakeMonaco();
  const empty = kb.EMPTY_KEYBINDINGS;
  assert.equal(apply.registerEditorKeybindings(monaco, empty).length, 0, "nothing to register from an empty record");
  assert.equal(monaco.batches.length, 0, "an empty record does not call into Monaco at all");

  let file = kb.withKeybinding(empty, { key: "mod+alt+l", command: "editor.action.formatDocument" });
  file = kb.withUnboundChord(file, "editor.action.marker.nextInFiles", "f8");
  const rules = apply.registerEditorKeybindings(monaco, file);
  assert.equal(rules.length, 2);
  assert.equal(monaco.batches.length, 1);
  assert.ok(rules.every((rule) => Number.isInteger(rule.keybinding) && rule.keybinding !== 0));

  const emptied = apply.registerEditorKeybindings(monaco, kb.withCommandReset(file, "editor.action.formatDocument"));
  assert.equal(emptied.length, 1, "the unbind is the one rule left");
  assert.equal(monaco.batches.length, 2);
  assert.equal(monaco.batches[0].disposed, true, "the previous batch is disposed, so the old rule is off the keyboard");
  assert.equal(monaco.batches[1].rules.length, 1);

  apply.registerEditorKeybindings(monaco, kb.EMPTY_KEYBINDINGS);
  assert.equal(monaco.batches[1].disposed, true, "and an emptied record takes the last rule away");

  apply.disposeEditorKeybindings(monaco);
  assert.equal(monaco.disposed, 2, "the page's teardown leaves no rule behind");
});

test("Pi Desk's own commands take their chords from the record", async () => {
  const browser = installBrowser();
  try {
    const { apply, kb } = await load();
    const chords = apply.piDeskChords(kb.EMPTY_KEYBINDINGS);
    assert.deepEqual(chords["pi.editor.save"], ["mod+s"]);
    assert.deepEqual(chords["pi.editor.find"], ["mod+f"]);

    // VS Code's model: an added chord is added, and the command's own chord stays
    // until it is unbound. Pi Desk's commands follow it, so the page's Add/Change/
    // Unbind all mean what they say in the app's own commands too.
    let file = kb.withKeybinding(kb.EMPTY_KEYBINDINGS, { key: "mod+k mod+s", command: "pi.editor.save" });
    assert.deepEqual(apply.piDeskChords(file)["pi.editor.save"], ["mod+k mod+s", "mod+s"]);
    file = kb.withUnboundChord(file, "pi.editor.save", "mod+s");
    assert.deepEqual(apply.piDeskChords(file)["pi.editor.save"], ["mod+k mod+s"], "the chord named is the chord gone");
    file = kb.withUnboundChord(file, "pi.editor.save", "mod+k mod+s");
    assert.deepEqual(apply.piDeskChords(file)["pi.editor.save"], [], "an unbound command runs from the palette and takes no keystroke");

    // The commands are registered with those chords, and the teardown takes them away.
    const editor = fakeEditor();
    const stop = apply.registerEditorCommands(editor, [
      { id: "pi.editor.save", label: "Save file", run() {} },
      { id: "pi.editor.find", label: "Find in file", run() {} },
    ], apply.piDeskChords(kb.EMPTY_KEYBINDINGS));
    const { keybindingOf } = await import("./keys.ts");
    assert.deepEqual(editor.added.map((descriptor) => [descriptor.id, descriptor.keybindings]), [
      ["pi.editor.save", [keybindingOf("mod+s")]],
      ["pi.editor.find", [keybindingOf("mod+f")]],
    ]);
    stop();
    assert.equal(editor.disposables, 0, "the commands are disposed with the editor's effect");
  } finally {
    browser.restore();
  }
});

test("one sync per Monaco module, and every registered editor follows it", async () => {
  const browser = installBrowser();
  try {
    const { apply, store, kb } = await load();
    const monaco = fakeMonaco();
    const editor = fakeEditor();
    const second = fakeEditor({ languageId: "markdown", fileName: "/repo/b.md" });
    const stopEditor = apply.registerMonacoEditor(monaco, editor);
    const stopSecond = apply.registerMonacoEditor(monaco, second);

    let notified = null;
    const events = {
      subscribe: (listener) => {
        notified = listener;
        return () => {
          notified = null;
        };
      },
    };
    kb.writeKeybindings(kb.withKeybinding(kb.EMPTY_KEYBINDINGS, { key: "mod+alt+l", command: "editor.action.formatDocument" }));
    const stopSync = apply.syncMonacoWithEditorSettings(monaco, events);
    assert.equal(typeof notified, "function", "the module is subscribed once");
    assert.equal(apply.syncMonacoWithEditorSettings(monaco, events), stopSync, "a second editor does not add a second subscription");
    assert.equal(monaco.batches.length, 1, "the sync registered the keyboard on its first pass");

    store.writeEditorSettings(store.withValue(store.EMPTY_SETTINGS_FILE, "global", null, "editor.fontSize", 15));
    notified();
    assert.equal(editor.optionCalls.at(-1).fontSize, 15, "every registered editor follows the change");
    assert.equal(second.optionCalls.at(-1).fontSize, 15);

    // One editor's own teardown must not unsubscribe the page: every editor gets the
    // same page-scoped stop back, and closing a viewer is not closing the page. The
    // `CodeEditor` teardown deliberately leaves `stopSync` out of its list.
    stopEditor();
    assert.equal(typeof notified, "function", "an editor leaving leaves the page subscribed");
    store.writeEditorSettings(store.withValue(store.EMPTY_SETTINGS_FILE, "global", null, "editor.fontSize", 16));
    notified();
    assert.equal(second.optionCalls.at(-1).fontSize, 16, "and the editor that stayed open keeps following the record");

    const rebinding = kb.withKeybinding(kb.EMPTY_KEYBINDINGS, { key: "mod+alt+j", command: "editor.action.formatDocument" });
    kb.writeKeybindings(rebinding);
    notified();
    assert.equal(monaco.batches.length, 4, "and every pass re-registers the keyboard: options, keys, one pass");
    assert.equal(monaco.batches[0].disposed, true);
    assert.equal(monaco.batches[2].disposed, true);
    const last = monaco.batches[3].rules;
    assert.deepEqual(last.map((rule) => rule.command), ["editor.action.formatDocument"]);
    assert.equal(last[0].keybinding, (await import("./keys.ts")).keybindingOf("mod+alt+j"), "the keyboard the live editors have is the record's");

    stopSync();
    assert.equal(notified, null, "the teardown unsubscribes");
    assert.equal(monaco.batches[3].disposed, true, "and the last batch of rules is off the keyboard");
    assert.equal(monaco.disposed, 4, "one batch per pass, all disposed");
    stopEditor();
    stopSecond();
  } finally {
    browser.restore();
  }
});
