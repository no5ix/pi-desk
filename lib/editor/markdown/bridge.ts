/**
 * The bridge between the Markdown commands and Monaco.
 *
 * The commands in `commands.ts` work on plain text. This file is the whole
 * translation: positions to Monaco ranges, an answer to `executeEdits` (one undo
 * element per command, so a bold, a list item and a TOC each undo as one step),
 * and the editor's own commands for a keystroke the Markdown layer does not want.
 *
 * Monaco's own types are not imported: the editor is described structurally, so
 * the bridge is checked in a test with a fake, and an editor-API change shows up
 * as a type error at the one place the real editor is handed over.
 */

import type { MarkdownCommand, MarkdownEditorBridge } from "./commands.ts";
import { MARKDOWN_COMMANDS, runMarkdownCommand, runMarkdownPaste } from "./commands.ts";
import { applyEdits, clampCursor, createDocument, normalizeEdits, type CommandResult, type CursorState } from "./document.ts";
import type { MarkdownEditingSettings } from "./config.ts";
import { chordsToKeybindings, type KeybindingApi } from "./keybindings.ts";

/** The pieces of Monaco's editor API this file uses. */
export interface MonacoEditorLike {
  getValue(): string;
  getSelections(): readonly MonacoSelection[] | null;
  /**
   * Monaco's own `executeEdits`. The cursor list is `any[]` on purpose: the
   * editor wants instances of its `Selection` class, which this file cannot name
   * (Monaco is not imported here). The caller builds them — see
   * `MonacoCursorFactory` — and this file passes them through.
   */
  executeEdits(
    source: string,
    edits: MonacoEdit[],
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    cursorOperations?: any[],
  ): boolean;
  trigger(source: string, commandId: string, args: unknown): void;
  getModel(): { getOptions(): { tabSize: number } } | null;
  focus(): void;
  setPosition(position: MonacoPosition): void;
  getDomNode?(): HTMLElement | null;
  addAction(descriptor: { id: string; label: string; run(): void; keybindings?: number[] }): { dispose(): void };
}

interface MonacoPosition {
  lineNumber: number;
  column: number;
}

interface MonacoRange {
  startLineNumber: number;
  startColumn: number;
  endLineNumber: number;
  endColumn: number;
}

/**
 * Monaco's selection, in the shape the API returns: an anchor and the caret. The
 * layer's `selection` is the ordered range, `active` is the caret, so a command
 * sees what a reader sees whichever way the selection was dragged.
 */
interface MonacoSelection {
  selectionStartLineNumber: number;
  selectionStartColumn: number;
  positionLineNumber: number;
  positionColumn: number;
}

interface MonacoEdit {
  range: MonacoRange;
  text: string;
  forceMoveMarkers?: boolean;
}

/**
 * Monaco's cursor for `executeEdits`. The editor wants instances of its own
 * `Selection` class, not plain objects, so the bridge does not invent the shape:
 * the caller (the one that loaded Monaco) hands over a factory, and this file
 * passes what it builds straight through. The layer's `CursorState` is what the
 * factory is given.
 */
export type MonacoCursorFactory = (state: CursorState) => unknown;

const toRange = (target: { start: { line: number; column: number }; end: { line: number; column: number } }): MonacoRange => ({
  startLineNumber: target.start.line + 1,
  startColumn: target.start.column + 1,
  endLineNumber: target.end.line + 1,
  endColumn: target.end.column + 1,
});

function fromMonacoSelections(selections: readonly MonacoSelection[] | null): CursorState[] {
  if (!selections || selections.length === 0) return [];
  return selections.map((selection) => {
    const anchor = { line: selection.selectionStartLineNumber - 1, column: selection.selectionStartColumn - 1 };
    const active = { line: selection.positionLineNumber - 1, column: selection.positionColumn - 1 };
    const forward = anchor.line < active.line || (anchor.line === active.line && anchor.column <= active.column);
    return {
      selection: forward ? { start: anchor, end: active } : { start: active, end: anchor },
      active,
    };
  });
}

/**
 * Build the bridge for one editor.
 *
 * `clipboardText` is the text the paste listener saw. A command that wants the
 * clipboard (a link's destination) reads it through the bridge, so no command
 * asks the browser for the clipboard on its own: that prompt belongs to a paste,
 * not to a keystroke.
 *
 * `makeCursor` builds the editor's own cursor objects from the layer's cursors;
 * without it the answer is applied with the editor leaving the caret where its
 * own rules put it.
 */
export function createMonacoBridge(
  editor: MonacoEditorLike,
  options: { clipboardText?: () => string | null; makeCursor?: MonacoCursorFactory } = {},
): MarkdownEditorBridge {
  const readClipboard = options.clipboardText ?? (() => null);
  return {
    document: () => createDocument(editor.getValue()),
    selections: () => fromMonacoSelections(editor.getSelections()),
    apply(result: CommandResult) {
      const doc = createDocument(editor.getValue());
      // Monaco's `executeEdits` answers a list where one edit lands inside another
      // with `Overlapping ranges are not allowed!`, and a command run over several
      // carets produces exactly that the moment two carets sit in the same token
      // (a bold over one word with two cursors inside it). Dropping the later edit
      // is what the pure model does — the same rule, in `normalizeEdits` — so the
      // editor writes the text the commands' own tests assert on.
      const kept = normalizeEdits(doc, result.edits);
      const edits: MonacoEdit[] = kept.map((edit) => ({ range: toRange(edit.range), text: edit.text }));
      // A caret the dropped edit asked for names a place in a document that never
      // existed, so the carets are put in the text the kept edits produce, where
      // every one of them exists.
      const written = kept.length === result.edits.length
        ? null
        : createDocument(applyEdits(doc, kept));
      const makeCursor = options.makeCursor;
      const cursors = makeCursor
        ? result.selections.map((state) => makeCursor(written ? clampCursor(written, state) : state))
        : [];
      // One call, so one command is one undo step. The source names the layer, so
      // the editor's own change events say where a change came from.
      editor.executeEdits("pi.markdown", edits, cursors.length > 0 ? cursors : undefined);
      editor.focus();
    },
    fallback(commandId, args) {
      editor.trigger("pi.markdown", commandId, args ?? null);
    },
    tabSize() {
      return editor.getModel()?.getOptions().tabSize ?? 4;
    },
    clipboardText: readClipboard,
  };
}

/**
 * Register the Markdown commands on an editor, and return one disposable that
 * takes them all off.
 *
 * The caller re-registers when the language, the read-only flag or the settings
 * change: a keybinding cannot be "half on", so a switch that is off means the key
 * is not registered at all and the editor keeps its own behaviour.
 */
/**
 * The widgets that own the keyboard while they are open: the completion list, the
 * parameter hints, the find bar, the rename box. Enter in the completion list
 * accepts a completion, Enter in the find bar repeats the search — a Markdown rule
 * must not take those keys. The classes are Monaco's, and `visible` is the flag the
 * widget sets on itself.
 */
export const EDITOR_KEYBOARD_WIDGETS =
  ".suggest-widget.visible, .parameter-hints-widget.visible, .find-widget.visible, .rename-box.visible";

/** True while one of those widgets is showing inside this editor. */
export function isKeyboardWidgetOpen(root: HTMLElement | null): boolean {
  if (!root) return false;
  return root.querySelector(EDITOR_KEYBOARD_WIDGETS) !== null;
}

export function registerMarkdownCommands(
  editor: MonacoEditorLike,
  bridge: MarkdownEditorBridge,
  settings: MarkdownEditingSettings,
  keys: KeybindingApi,
  commands: readonly MarkdownCommand[] = MARKDOWN_COMMANDS,
  /**
   * Chords the user has given these commands in Settings › Editor › Keyboard
   * Shortcuts, as `command id → chords`. An id mapped to an empty list is an
   * unbind: the command stays callable from the palette and takes no key.
   *
   * The chords are passed in, not read here, for one reason: an action's keybinding
   * is registered at this moment, so the key it registers is the key that wins.
   * A second registration path for the same command, at the same weight, is a race
   * against the order the two editors mount.
   */
  chordOverrides: Record<string, string[]> = {},
): { dispose(): void; unknownChords: string[] } {
  const unknownChords: string[] = [];
  const root = editor.getDomNode?.() ?? null;

  /**
   * Register the set. `withKeys` says whether the chords ride along: while a keyboard
   * widget is open the commands stay callable (the toolbar, the palette) and the keys
   * go back to the widget. Re-registering is the only way to say that with Monaco's
   * public API — a registered keybinding consumes the key, and gating one on "the
   * widget is closed" would need a context-key expression over keys this app does
   * not own.
   */
  const register = (withKeys: boolean): { dispose(): void } => {
    const disposables: { dispose(): void }[] = [];
    if (!settings.enabled) {
      return { dispose() { for (const entry of disposables) entry.dispose(); } };
    }
    for (const command of commands) {
      const chords = withKeys && settings.shortcutsEnabled ? chordOverrides[command.id] ?? command.keybindings ?? [] : [];
      const resolved = chordsToKeybindings(keys, chords);
      if (withKeys) unknownChords.push(...resolved.unknown);
      disposables.push(editor.addAction({
        id: command.id,
        label: command.titleKey,
        keybindings: resolved.keybindings.length > 0 ? resolved.keybindings : undefined,
        run: () => { runMarkdownCommand(command.id, bridge, settings); },
      }));
    }
    return {
      dispose() {
        for (const entry of disposables) entry.dispose();
        disposables.length = 0;
      },
    };
  };

  let live = register(true);
  let keysOn = true;
  const observers: { disconnect(): void }[] = [];
  const sync = () => {
    const wantsKeys = !isKeyboardWidgetOpen(root);
    // The editor's own class churn (the blinking cursor, the active line) fires this
    // constantly: only a real change re-registers, because adding an action under an
    // id Monaco already has throws, and a throw here would leave the keys unregistered.
    if (wantsKeys === keysOn) return;
    keysOn = wantsKeys;
    live.dispose();
    live = register(wantsKeys);
  };

  if (root && typeof Element !== "undefined" && root instanceof Element && typeof MutationObserver !== "undefined") {
    // Class attributes only, and the test is one querySelector: this fires on the
    // editor's own class churn (the cursor, the active line), so it stays cheap.
    const observer = new MutationObserver(sync);
    observer.observe(root, { attributes: true, attributeFilter: ["class"], subtree: true });
    observers.push(observer);
  }

  return {
    dispose() {
      for (const observer of observers) observer.disconnect();
      observers.length = 0;
      live.dispose();
    },
    unknownChords,
  };
}

/**
 * The editor's paste, with the Markdown rule in front of it. Returns whether the
 * event was handled, so the caller knows to call `preventDefault`.
 */
export function handleMarkdownPaste(
  bridge: MarkdownEditorBridge,
  settings: MarkdownEditingSettings,
  clipboardText: string,
): boolean {
  return runMarkdownPaste(bridge, settings, clipboardText) !== null;
}

/**
 * A save hook: refresh an existing table of contents, when the switch says so.
 * Quiet by design — the reader is saving, not being told about a list.
 */
export function applyMarkdownSaveHooks(
  bridge: MarkdownEditorBridge,
  settings: MarkdownEditingSettings,
): void {
  if (!settings.enabled || !settings.tocUpdateOnSave) return;
  runMarkdownCommand("pi.markdown.toc.update", bridge, settings);
}
