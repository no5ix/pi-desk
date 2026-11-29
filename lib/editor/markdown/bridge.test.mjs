import { test } from "node:test";
import assert from "node:assert/strict";

import {
  applyMarkdownSaveHooks,
  createMonacoBridge,
  EDITOR_KEYBOARD_WIDGETS,
  handleMarkdownPaste,
  isKeyboardWidgetOpen,
  registerMarkdownCommands,
} from "./bridge.ts";
import { MARKDOWN_DEFAULT_SETTINGS } from "./config.ts";
import { MARKDOWN_COMMANDS } from "./commands.ts";
import { chordToKeybinding, chordsToKeybindings, keyCodeName } from "./keybindings.ts";

/**
 * A stand-in for the editor: it records what the bridge asks for and answers with
 * the shapes the real API returns (1-based, anchor + caret, class-instance
 * cursors built by the factory).
 */
function fakeEditor(text, selections = [], { tabSize = 4 } = {}) {
  const calls = [];
  return {
    calls,
    getValue: () => text,
    getSelections: () => selections,
    executeEdits: (source, edits, cursors) => {
      calls.push({ kind: "edits", source, edits, cursors });
      return true;
    },
    trigger: (source, commandId) => calls.push({ kind: "trigger", commandId }),
    getModel: () => ({ getOptions: () => ({ tabSize }) }),
    focus: () => calls.push({ kind: "focus" }),
    setPosition: () => {},
    addAction: (descriptor) => {
      calls.push({ kind: "action", id: descriptor.id, keybindings: descriptor.keybindings });
      return { dispose() {} };
    },
  };
}

/** The editor's own selection shape: an anchor and the caret. */
function monacoSelection(startLine, startColumn, activeLine, activeColumn) {
  return {
    selectionStartLineNumber: startLine,
    selectionStartColumn: startColumn,
    positionLineNumber: activeLine,
    positionColumn: activeColumn,
  };
}

const makeCursor = (state) => ({
  selectionStartLineNumber: state.selection.start.line + 1,
  selectionStartColumn: state.selection.start.column + 1,
  positionLineNumber: state.active.line + 1,
  positionColumn: state.active.column + 1,
});

function bridgeFor(text, selections, options) {
  const editor = fakeEditor(text, selections, options);
  const bridge = createMonacoBridge(editor, { makeCursor, ...options?.bridge });
  return { editor, bridge };
}

test("an answer reaches the editor in 1-based coordinates, in one call", () => {
  const { editor, bridge } = bridgeFor("|one", [monacoSelection(1, 1, 1, 1)]);
  bridge.apply({
    edits: [{ range: { start: { line: 0, column: 0 }, end: { line: 0, column: 3 } }, text: "**one**" }],
    selections: [{ selection: { start: { line: 0, column: 7 }, end: { line: 0, column: 7 } }, active: { line: 0, column: 7 } }],
  });
  const edit = editor.calls.find((call) => call.kind === "edits");
  assert.equal(edit.source, "pi.markdown");
  assert.deepEqual(edit.edits[0].range, {
    startLineNumber: 1,
    startColumn: 1,
    endLineNumber: 1,
    endColumn: 4,
  });
  assert.deepEqual(edit.cursors[0], {
    selectionStartLineNumber: 1,
    selectionStartColumn: 8,
    positionLineNumber: 1,
    positionColumn: 8,
  });
  // The caret is put back where the command asked, and the editor is focused, so
  // a toolbar click does not leave the reader without a cursor.
  assert.ok(editor.calls.some((call) => call.kind === "focus"));
});

test("the layer sees the selection as a reader sees it, whichever way it was dragged", () => {
  const forward = bridgeFor("hello", [monacoSelection(1, 2, 1, 5)]).bridge.selections();
  const backward = bridgeFor("hello", [monacoSelection(1, 5, 1, 2)]).bridge.selections();
  assert.deepEqual(forward[0].selection, { start: { line: 0, column: 1 }, end: { line: 0, column: 4 } });
  assert.deepEqual(backward[0].selection, { start: { line: 0, column: 1 }, end: { line: 0, column: 4 } });
  // The caret stays where it is: it decides where a command inserts.
  assert.deepEqual(forward[0].active, { line: 0, column: 4 });
  assert.deepEqual(backward[0].active, { line: 0, column: 1 });
});

test("the editor's tab size reaches the indentation rules", () => {
  assert.equal(bridgeFor("x", []).bridge.tabSize(), 4);
  assert.equal(bridgeFor("x", [], { tabSize: 2 }).bridge.tabSize(), 2);
});

test("a command the Markdown layer does not want goes to the editor's own command", () => {
  const { editor, bridge } = bridgeFor("prose", [monacoSelection(1, 1, 1, 1)]);
  bridge.fallback("editor.action.indentLines");
  assert.deepEqual(editor.calls.filter((call) => call.kind === "trigger").map((call) => call.commandId), [
    "editor.action.indentLines",
  ]);
});

test("every command is registered, with its keys, while the feature is on", () => {
  const { editor, bridge } = bridgeFor("x", []);
  const registration = registerMarkdownCommands(editor, bridge, { ...MARKDOWN_DEFAULT_SETTINGS }, keyApi);
  const ids = editor.calls.filter((call) => call.kind === "action").map((call) => call.id);
  assert.ok(ids.includes("pi.markdown.toggleBold"));
  assert.ok(ids.includes("pi.markdown.list.newline"));
  assert.equal(new Set(ids).size, ids.length, "one action per command");
  const bold = editor.calls.find((call) => call.kind === "action" && call.id === "pi.markdown.toggleBold");
  assert.equal(bold.keybindings.length, 1, "Cmd+B is registered");
  assert.deepEqual(registration.unknownChords, [], "every chord in the list is a key the editor knows");
});

test("a switch that is off takes the keys away, and the whole feature with the master switch", () => {
  const off = bridgeFor("x", []);
  registerMarkdownCommands(off.editor, off.bridge, { ...MARKDOWN_DEFAULT_SETTINGS, enabled: false }, keyApi);
  assert.equal(off.editor.calls.filter((call) => call.kind === "action").length, 0);

  const noKeys = bridgeFor("x", []);
  registerMarkdownCommands(noKeys.editor, noKeys.bridge, { ...MARKDOWN_DEFAULT_SETTINGS, shortcutsEnabled: false }, keyApi);
  const actions = noKeys.editor.calls.filter((call) => call.kind === "action");
  assert.ok(actions.length > 0, "the commands are still in the palette");
  assert.ok(actions.every((action) => action.keybindings === undefined), "no key is bound");
});

test("paste over a selection with a URL on the clipboard is a link, and nothing else is", () => {
  // The selection is the link's text; the clipboard is its destination.
  const link = bridgeFor("[text](x)", [monacoSelection(1, 2, 1, 6)]);
  assert.equal(handleMarkdownPaste(link.bridge, MARKDOWN_DEFAULT_SETTINGS, "https://pi.dev"), true);

  const prose = bridgeFor("word", [monacoSelection(1, 1, 1, 5)]);
  assert.equal(handleMarkdownPaste(prose.bridge, MARKDOWN_DEFAULT_SETTINGS, "just words"), false);
  const noSelection = bridgeFor("word", [monacoSelection(1, 5, 1, 5)]);
  assert.equal(handleMarkdownPaste(noSelection.bridge, MARKDOWN_DEFAULT_SETTINGS, "https://pi.dev"), false);
});

test("saving refreshes an existing table of contents only when the switch is on", () => {
  const text = "# One\n\n## Two\n\n- [One](#one)\n";
  const off = bridgeFor(text, [monacoSelection(1, 1, 1, 1)]);
  applyMarkdownSaveHooks(off.bridge, { ...MARKDOWN_DEFAULT_SETTINGS, tocUpdateOnSave: false });
  assert.equal(off.editor.calls.some((call) => call.kind === "edits"), false);

  const on = bridgeFor("# One\n\n## Two\n", [monacoSelection(1, 1, 1, 1)]);
  applyMarkdownSaveHooks(on.bridge, { ...MARKDOWN_DEFAULT_SETTINGS, tocUpdateOnSave: true });
  assert.equal(on.editor.calls.some((call) => call.kind === "edits"), false, "nothing to update: a create is never silent");

  const stale = bridgeFor("# One\n\n## Two\n\n- [One](#one)\n- [Two](#two-old)\n", [monacoSelection(1, 1, 1, 1)]);
  applyMarkdownSaveHooks(stale.bridge, { ...MARKDOWN_DEFAULT_SETTINGS, tocUpdateOnSave: true });
  assert.ok(stale.editor.calls.some((call) => call.kind === "edits"), "the list is rewritten in place");

  // A hand-written bullet list that is not the document's contents is left alone:
  // the similarity bar is what keeps a save from overwriting a reader's own list.
  const handwriting = bridgeFor("# One\n\n- buy milk\n- call the bank\n", [monacoSelection(1, 1, 1, 1)]);
  applyMarkdownSaveHooks(handwriting.bridge, { ...MARKDOWN_DEFAULT_SETTINGS, tocUpdateOnSave: true });
  assert.equal(handwriting.editor.calls.some((call) => call.kind === "edits"), false);
});

// The editor's keybinding API, in the shape the real enum has: numbers for the
// modifiers, an enum object for the codes. Every key the command list binds is
// present, so an unknown chord in the list is a real bug, not a fake-enum gap.
const keyApi = {
  KeyMod: { CtrlCmd: 2048, Shift: 1024, Alt: 512, WinCtrl: 256 },
  KeyCode: Object.fromEntries(
    MARKDOWN_COMMANDS.flatMap((command) => command.keybindings ?? [])
      .map((chord) => chord.toLowerCase().split("+").pop())
      .filter((key) => key !== undefined)
      .map((key, index) => [keyCodeName(key), 100 + index]),
  ),
};

test("a chord becomes the editor's keybinding number, and an unknown chord says so", () => {
  assert.equal(chordToKeybinding(keyApi, "cmd+b"), keyApi.KeyMod.CtrlCmd | keyApi.KeyCode.KeyB);
  assert.equal(chordToKeybinding(keyApi, "cmd+shift+7"), keyApi.KeyMod.CtrlCmd | keyApi.KeyMod.Shift | keyApi.KeyCode.Digit7);
  assert.equal(chordToKeybinding(keyApi, "cmd+]"), keyApi.KeyMod.CtrlCmd | keyApi.KeyCode.BracketRight);
  assert.equal(chordToKeybinding(keyApi, "enter"), keyApi.KeyCode.Enter, "a bare key needs no modifier");
  assert.equal(chordToKeybinding(keyApi, "cmd+shift+v"), null, "V is not in this fake enum");
  assert.equal(chordToKeybinding(keyApi, "hyper+b"), null, "an unknown modifier binds nothing");
  assert.deepEqual(
    chordsToKeybindings(keyApi, ["cmd+b", "cmd+shift+v"]),
    { keybindings: [keyApi.KeyMod.CtrlCmd | keyApi.KeyCode.KeyB], unknown: ["cmd+shift+v"] },
  );
});

test("the chord's key names the editor's enum", () => {
  assert.equal(keyCodeName("b"), "KeyB");
  assert.equal(keyCodeName("7"), "Digit7");
  assert.equal(keyCodeName("f12"), "F12");
  assert.equal(keyCodeName("]"), "BracketRight");
  assert.equal(keyCodeName("enter"), "Enter");
});

test("the widgets that own the keyboard are named by Monaco's own classes", () => {
  // The names are Monaco's, not this app's: a widget that renames its `visible`
  // flag stops being seen, and Enter in the completion list starts being eaten by a
  // Markdown rule. The selector list is the contract, so it is asserted literally.
  for (const widget of ["suggest-widget.visible", "parameter-hints-widget.visible", "find-widget.visible", "rename-box.visible"]) {
    assert.ok(EDITOR_KEYBOARD_WIDGETS.includes(widget), `${widget} is watched`);
  }
  assert.equal(isKeyboardWidgetOpen(null), false, "no editor DOM: the keys are ours");
  const closed = { querySelector: () => null };
  assert.equal(isKeyboardWidgetOpen(closed), false, "a closed widget leaves the keys alone");
  const open = { querySelector: (selector) => (selector.includes("suggest-widget") ? {} : null) };
  assert.equal(isKeyboardWidgetOpen(open), true, "an open completion list owns Enter");
});


