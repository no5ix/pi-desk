/**
 * The Markdown commands, and the small bridge between them and the editor.
 *
 * Each command is a name, a title, a keyboard rule and a function that reads the
 * document, computes an answer with the pure modules beside this file, and hands
 * the answer back. Nothing here imports Monaco: the editor adapter implements
 * `MarkdownEditorBridge`, and the tests implement it with a fake, so the whole
 * command set is checked without a browser.
 *
 * A keystroke the Markdown layer does not want — Enter in prose, Tab outside a
 * list — goes to `fallback`, which runs the editor's own command for that key.
 * That is the difference between a Markdown layer and a Markdown mode: the keys
 * keep working when this feature has nothing to say.
 */

import type { CommandResult, CursorState, MarkdownDocument, TextRange } from "./document.ts";
import { applyEdits, caret, createDocument, range } from "./document.ts";
import type { MarkdownEditingSettings } from "./config.ts";
import { enterMode, isPhonePointer, LIST_ENTER_COMMAND, LIST_ENTER_INSERT_COMMAND } from "./config.ts";
import {
  backspaceOnListLine,
  continuationOnEnter,
  indentListLines,
  insertItemAbove,
  insertItemBelow,
  insertLineInsideItem,
  moveLines,
  renumberedCommandEdits,
  toggleListMarkers,
  toggleTaskList,
} from "./lists.ts";
import {
  insertHorizontalRule,
  pasteAsLink,
  toggleBlockquote,
  toggleCodeBlock,
  toggleHeading,
  toggleImage,
  toggleLink,
  toggleMath,
  toggleWrap,
} from "./formatting.ts";
import { addSectionNumbers, removeSectionNumbers } from "./headings.ts";
import { createToc, updateToc } from "./toc.ts";
import { formatAllTables, formatTableAtCaret } from "./tables.ts";

/**
 * The editor surface a command needs. The Monaco adapter in
 * `components/CodeEditor.tsx` implements it; a test implements it with a string.
 */
export interface MarkdownEditorBridge {
  /** The document, read fresh for every command. */
  document(): MarkdownDocument;
  /** Every caret, in the order the editor reports them. */
  selections(): CursorState[];
  /** Write the answer: the edits, and the carets that follow them. */
  apply(result: CommandResult): void;
  /**
   * Run the editor's own command for this key, for a keystroke we do not want.
   * `args` is the command's argument: the plain Enter key is Monaco's `type`
   * command with `{ text: "\n" }`, so handing back the key without the argument
   * would swallow it — Enter would stop working outside a list.
   */
  fallback(commandId: string, args?: unknown): void;
  /** The editor's tab size, which an adaptive list indentation reads. */
  tabSize(): number;
  /** The clipboard text a paste command was handed, when there is one. */
  clipboardText(): string | null;
}

/** What a keystroke command is asked to do beyond its own rule. */
export interface MarkdownCommandRunOptions {
  /**
   * Do not hand the key back to the editor when the Markdown rule has nothing to do.
   *
   * The case is Enter with the completion list open: the key belongs to the widget
   * (it accepted a row), the list rule continues the item when it can, and when it
   * cannot the key is **spent** — running the editor's `type "\n"` there would write
   * a newline the reader never asked for, on top of the completion they just took.
   */
  suppressFallback?: boolean;
}

export interface MarkdownCommand {
  /** The id the command palette and the keybinding registration use. */
  id: string;
  /** The app's words for the command, as an i18n key. */
  titleKey: string;
  /** Monaco keybinding rules, in the editor's string form. */
  keybindings?: string[];
  /**
   * Run it. The answer is the editor's words for what happened, when the reader
   * needs to hear about it (a link with nowhere to link, a document with no
   * table), and null when the edit spoke for itself.
   */
  run(bridge: MarkdownEditorBridge, settings: MarkdownEditingSettings, options?: MarkdownCommandRunOptions): string | null;
}

/**
 * A keystroke command: it runs the editor's own command when the Markdown layer
 * has nothing to do, so `Enter`, `Backspace` and `Cmd+]` stay the keys the reader
 * presses everywhere else.
 */
/**
 * What the editor runs when the Markdown layer does not want the keystroke: a
 * command id and, where the command needs one, its argument. Monaco spells the
 * plain Enter key as `type` with `{ text: "\n" }`, so a bare `type` swallows the
 * key, and the plain Enter of a reader outside a list is the case that matters most.
 */
export interface EditorFallback {
  id: string;
  args?: unknown;
  /**
   * Renumber the list after the editor's own command has written. The reference
   * does this where its key handler is the plain editor delete followed by
   * `fixMarker` — deleting a selection out of a list changes how many items it
   * holds, and the numbers have to say so.
   */
  renumberAfter?: boolean;
}

function keystroke(
  id: string,
  titleKey: string,
  keybindings: string[],
  fallback: string | EditorFallback,
  compute: (doc: MarkdownDocument, selections: readonly CursorState[], bridge: MarkdownEditorBridge, settings: MarkdownEditingSettings) => CommandResult | null,
): MarkdownCommand {
  const hand = typeof fallback === "string" ? { id: fallback } : fallback;
  return {
    id,
    titleKey,
    keybindings,
    run(bridge, settings, options = {}) {
      const doc = bridge.document();
      const result = compute(doc, bridge.selections(), bridge, settings);
      if (result === null) {
        if (options.suppressFallback) return null;
        bridge.fallback(hand.id, hand.args);
        if (hand.renumberAfter) {
          // The editor has written its delete; the list it left behind is
          // renumbered on the text as it now stands.
          const after = bridge.document();
          const line = bridge.selections()[0]?.selection.start.line ?? 0;
          const edits = renumberedCommandEdits(after, [], line, settings);
          if (edits.length > 0) applyResult(bridge, { edits, selections: bridge.selections() });
        }
        return null;
      }
      applyResult(bridge, result);
      return result.notice ?? null;
    },
  };
}

/** An editing command from the palette: it never runs a fallback. */
function edit(
  id: string,
  titleKey: string,
  keybindings: string[],
  compute: (doc: MarkdownDocument, selections: readonly CursorState[], bridge: MarkdownEditorBridge, settings: MarkdownEditingSettings) => CommandResult | null,
): MarkdownCommand {
  return {
    id,
    titleKey,
    keybindings,
    run(bridge, settings) {
      const result = compute(bridge.document(), bridge.selections(), bridge, settings);
      if (result === null) return null;
      applyResult(bridge, result);
      return result.notice ?? null;
    },
  };
}

/**
 * Apply an answer, and touch the editor only when there is something to write: an
 * empty edit list would leave an undo step that undoes nothing, and a notice-only
 * answer (the TOC update found no list) must not move the caret or mark the file
 * dirty.
 */
function applyResult(bridge: MarkdownEditorBridge, result: CommandResult): void {
  if (result.edits.length === 0 && result.selections.length === 0) return;
  bridge.apply(result);
}

const primaryRange = (selections: readonly CursorState[]): TextRange =>
  selections[0]?.selection ?? range({ line: 0, column: 0 }, { line: 0, column: 0 });

/**
 * True when the reader has selected something in the primary cursor.
 *
 * Every list keystroke rule below reads the **caret's** column, and on a dragged
 * range the caret is one end of the text the reader is targeting: a rule matched
 * to that column fires on a place that is about to be deleted, and the key is
 * spent on the caret while the selection is left standing. For those keys a
 * selection means the editor's own command, whose whole job is the range.
 */
const hasPrimarySelection = (selections: readonly CursorState[]): boolean => {
  const selected = selections[0]?.selection;
  if (!selected) return false;
  return selected.start.line !== selected.end.line || selected.start.column !== selected.end.column;
};

// The list commands renumber the ordered items below themselves as part of their
// own answer (the `autoRenumber` setting is read there), so the command layer
// must not run the pass a second time: a second pass would number the items
// against the item the first pass just wrote.

export const MARKDOWN_COMMANDS: MarkdownCommand[] = [
  keystroke("pi.markdown.list.newline", "markdown.command.listNewline", ["enter"], { id: "type", args: { text: "\n" } },
    (doc, selections, bridge, settings) => continuationOnEnter(doc, selections[0]?.active ?? { line: 0, column: 0 }, selections, settings, bridge.tabSize())),
  keystroke("pi.markdown.list.insertLine", "markdown.command.listInsertLine", ["cmd+shift+o"], "editor.action.insertLineAfter",
    (doc, selections, _bridge, settings) => insertLineInsideItem(doc, selections[0]?.active ?? caret(0, 0), settings)),
  // A phone's Enter, with the phone switch off (`lib/editor/markdown/config.ts`
  // `enterMode`): the item's own prefix on a line of its own, never a new item. It
  // runs the pure rule the desktop's Shift+Enter already runs, so the two keys write
  // the same line, and off an item the key is the editor's own newline. It takes no
  // chord of its own and no menu row: it *is* Enter, on the one tier that asked for it.
  keystroke("pi.markdown.list.newlinePhone", "markdown.command.listNewlinePhone", [], { id: "type", args: { text: "\n" } },
    (doc, selections, _bridge, settings) => insertLineInsideItem(doc, selections[0]?.active ?? caret(0, 0), settings)),
  keystroke("pi.markdown.list.insertBelow", "markdown.command.listInsertBelow", ["cmd+enter"], "editor.action.insertLineAfter",
    (doc, selections, _bridge, settings) => insertItemBelow(doc, selections[0]?.active ?? caret(0, 0), settings)),
  keystroke("pi.markdown.list.insertAbove", "markdown.command.listInsertAbove", [], "editor.action.insertLineBefore",
    (doc, selections, _bridge, settings) => insertItemAbove(doc, selections[0]?.active ?? caret(0, 0), settings)),
  // Lines selected: Backspace removes the selection and the list renumbers what is
  // left (the reference's "Backspace key. Fix ordered marker. 5: Selection range").
  // The marker rules are caret rules, and the caret is an end of the range: with
  // several items selected and the caret resting right after `1. `, the marker rule
  // matched, blanked the marker, and the reader's selection survived the keystroke.
  keystroke("pi.markdown.list.backspace", "markdown.command.listBackspace", ["backspace"],
    { id: "deleteLeft", renumberAfter: true },
    (doc, selections, bridge, settings) => hasPrimarySelection(selections)
      ? null
      : backspaceOnListLine(doc, selections[0]?.active ?? caret(0, 0), settings, bridge.tabSize())),
  // Tab is the reference's list key, and the key the editor most wants: it
  // accepts a completion, it expands a snippet, it indents inside a word. So the
  // list takes it only on an item's marker or over a range, and every other Tab
  // goes straight back to the editor's own `tab` command.
  keystroke("pi.markdown.list.tab", "markdown.command.listTab", ["tab"], "tab",
    (doc, selections, bridge, settings) => indentListLines(doc, selections, settings, bridge.tabSize(), "in", "marker")),
  keystroke("pi.markdown.list.shiftTab", "markdown.command.listShiftTab", ["shift+tab"], "editor.action.outdentLines",
    (doc, selections, bridge, settings) => indentListLines(doc, selections, settings, bridge.tabSize(), "out", "anywhere")),
  keystroke("pi.markdown.list.indent", "markdown.command.listIndent", ["cmd+]"], "editor.action.indentLines",
    (doc, selections, bridge, settings) => indentListLines(doc, selections, settings, bridge.tabSize(), "in", "anywhere")),
  keystroke("pi.markdown.list.outdent", "markdown.command.listOutdent", ["cmd+["], "editor.action.outdentLines",
    (doc, selections, bridge, settings) => indentListLines(doc, selections, settings, bridge.tabSize(), "out", "anywhere")),
  // Moving a list item is the editor's action and the renumbering in one step:
  // a moved `3.` that stays `3.` is a list that lies about its order.
  // Move and copy a line, with the list renumbered around the move. NO default
  // chord, and this is the reason: Monaco registers an `addAction` keybinding
  // below the built-in's weight, so `alt+up` reaches `editor.action.moveLinesUpAction`
  // and this command is never asked. Taking the chord with `addCommand` would win
  // it outright — and `alt+up`/`alt+down` are the autocomplete list's own
  // navigation, which this app cannot condition on: the registration gate has no
  // context keys for "the suggestion widget is open" (see bridge.ts). A command
  // the palette and the toolbar run is honest; a chord that works except inside a
  // popup is a trap. The reference does not renumber on a line move at all, so
  // the editor's own `alt+up` here is the reference's behaviour.
  keystroke("pi.markdown.list.moveLineUp", "markdown.command.listMoveLineUp", [], "editor.action.moveLinesUpAction",
    (doc, selections, _bridge, settings) => moveLines(doc, selections, "up", false, settings)),
  keystroke("pi.markdown.list.moveLineDown", "markdown.command.listMoveLineDown", [], "editor.action.moveLinesDownAction",
    (doc, selections, _bridge, settings) => moveLines(doc, selections, "down", false, settings)),
  keystroke("pi.markdown.list.copyLineUp", "markdown.command.listCopyLineUp", [], "editor.action.copyLinesUpAction",
    (doc, selections, _bridge, settings) => moveLines(doc, selections, "up", true, settings)),
  keystroke("pi.markdown.list.copyLineDown", "markdown.command.listCopyLineDown", [], "editor.action.copyLinesDownAction",
    (doc, selections, _bridge, settings) => moveLines(doc, selections, "down", true, settings)),

  edit("pi.markdown.task.toggle", "markdown.command.taskToggle", ["alt+t"],
    (doc, selections) => toggleTaskList(doc, selections)),
  edit("pi.markdown.list.toggleBulleted", "markdown.command.listToggleBulleted", ["cmd+shift+8"],
    (doc, selections, _bridge, settings) => toggleListMarkers(doc, selections, settings, "-")),
  edit("pi.markdown.list.toggleNumbered", "markdown.command.listToggleNumbered", ["cmd+shift+7"],
    (doc, selections, _bridge, settings) => toggleListMarkers(doc, selections, settings, "1.")),
  edit("pi.markdown.list.cycleMarker", "markdown.command.listCycleMarker", [],
    (doc, selections, _bridge, settings) => toggleListMarkers(doc, selections, settings)),
  edit("pi.markdown.list.renumber", "markdown.command.listRenumber", [],
    (doc, selections, _bridge, settings) => {
      const fromLine = selections[0]?.selection.start.line ?? 0;
      const edits = renumberedCommandEdits(doc, [], fromLine, settings);
      return {
        edits,
        selections: [...selections],
        notice: edits.length === 0 ? "markdown.notice.nothingToRenumber" : null,
      };
    }),

  edit("pi.markdown.toggleBold", "markdown.command.toggleBold", ["cmd+b"],
    (doc, selections, _bridge, settings) => toggleWrap(doc, selections, settings.boldIndicator)),
  edit("pi.markdown.toggleItalic", "markdown.command.toggleItalic", ["cmd+i"],
    (doc, selections, _bridge, settings) => toggleWrap(doc, selections, settings.italicIndicator)),
  edit("pi.markdown.toggleStrikethrough", "markdown.command.toggleStrikethrough", ["alt+s"],
    (doc, selections) => toggleWrap(doc, selections, "~~")),
  edit("pi.markdown.toggleCodeSpan", "markdown.command.toggleCodeSpan", ["cmd+alt+s"],
    (doc, selections) => toggleWrap(doc, selections, "`")),
  edit("pi.markdown.toggleCodeBlock", "markdown.command.toggleCodeBlock", ["cmd+shift+`"],
    (doc, selections) => toggleCodeBlock(doc, selections)),
  edit("pi.markdown.heading.up", "markdown.command.headingUp", ["ctrl+shift+]"],
    (doc, selections) => toggleHeading(doc, selections, "up")),
  edit("pi.markdown.heading.down", "markdown.command.headingDown", ["ctrl+shift+["],
    (doc, selections) => toggleHeading(doc, selections, "down")),
  edit("pi.markdown.heading.cycle", "markdown.command.headingCycle", ["cmd+shift+h"],
    (doc, selections) => toggleHeading(doc, selections, "cycle")),
  edit("pi.markdown.blockquote", "markdown.command.blockquote", ["alt+q"],
    (doc, selections) => toggleBlockquote(doc, selections)),
  edit("pi.markdown.horizontalRule", "markdown.command.horizontalRule", ["cmd+shift+e"],
    (doc, selections) => insertHorizontalRule(doc, selections)),
  edit("pi.markdown.math", "markdown.command.math", ["cmd+shift+m"],
    (doc, selections) => toggleMath(doc, selections)),
  edit("pi.markdown.link", "markdown.command.link", ["cmd+shift+a"],
    (doc, selections, bridge) => toggleLink(doc, selections, bridge.clipboardText())),
  edit("pi.markdown.image", "markdown.command.image", ["cmd+shift+d"],
    (doc, selections) => toggleImage(doc, selections)),

  edit("pi.markdown.toc.create", "markdown.command.tocCreate", ["cmd+alt+t"],
    (doc, selections, _bridge, settings) => createToc(doc, {
      levels: settings.tocLevels,
      marker: settings.tocMarker,
      orderedList: settings.tocOrderedList,
      plaintext: settings.tocPlaintext,
      slugifyMode: settings.tocSlugifyMode,
    }, primaryRange(selections))),
  edit("pi.markdown.toc.update", "markdown.command.tocUpdate", [],
    (doc, _selections, _bridge, settings) => updateToc(doc, {
      levels: settings.tocLevels,
      marker: settings.tocMarker,
      orderedList: settings.tocOrderedList,
      plaintext: settings.tocPlaintext,
      slugifyMode: settings.tocSlugifyMode,
    })),
  edit("pi.markdown.toc.addNumbers", "markdown.command.tocAddNumbers", ["cmd+alt+n"],
    (doc, _selections, _bridge, settings) => addSectionNumbers(doc, settings.tocLevels)),
  edit("pi.markdown.toc.removeNumbers", "markdown.command.tocRemoveNumbers", [],
    (doc) => removeSectionNumbers(doc)),

  edit("pi.markdown.table.format", "markdown.command.tableFormat", ["cmd+alt+g"],
    (doc, selections, _bridge, settings) => {
      if (!settings.tableFormatterEnabled) return null;
      const at = selections[0]?.active ?? caret(0, 0);
      const one = formatTableAtCaret(doc, at, { delimiterRowNoPadding: settings.tableDelimiterRowNoPadding });
      return one ?? formatAllTables(doc, { delimiterRowNoPadding: settings.tableDelimiterRowNoPadding });
    }),
];

/** The command the app asks for by id, or undefined. */
export function markdownCommand(id: string): MarkdownCommand | undefined {
  return MARKDOWN_COMMANDS.find((command) => command.id === id);
}

/**
 * Run one command by id. The answer is the notice key, `null` for "done, nothing
 * to say", and `undefined` for an id this layer does not know (so the caller lets
 * the editor handle it).
 */
export function runMarkdownCommand(
  id: string,
  bridge: MarkdownEditorBridge,
  settings: MarkdownEditingSettings,
  options: MarkdownCommandRunOptions = {},
  /**
   * The device's pointer tier: a phone's finger, or a precise pointer. A test names
   * it; the app asks the browser (`pointer: coarse`), so a desktop never learns that
   * the phone's switch exists.
   */
  isPhone: boolean = isPhonePointer(),
): string | null | undefined {
  if (!settings.enabled) return undefined;
  // Enter is the one key whose answer depends on the tier: a phone with its switch
  // off gets the line that carries the item's prefix, not a new item. Every other
  // command is the same command on every device.
  const runId = id === LIST_ENTER_COMMAND && enterMode(settings, isPhone) === "insertLine"
    ? LIST_ENTER_INSERT_COMMAND
    : id;
  const command = markdownCommand(runId);
  if (!command) return undefined;
  return command.run(bridge, settings, options);
}

/**
 * Paste over the cursors with the clipboard's text: a lone URL becomes a link at
 * every cursor that carries words, anything else is the editor's own paste.
 * `null` means "run the plain paste".
 */
export function runMarkdownPaste(
  bridge: MarkdownEditorBridge,
  settings: MarkdownEditingSettings,
  clipboardText: string,
): CommandResult | null {
  if (!settings.enabled || !settings.pasteAsLink) return null;
  const result = pasteAsLink(bridge.document(), bridge.selections(), clipboardText);
  if (result) bridge.apply(result);
  return result;
}

/**
 * The document an answer produces, shared by the editor adapter and the renumber
 * pass: one definition of "the text after this answer".
 */
export function documentAfterResult(doc: MarkdownDocument, result: Pick<CommandResult, "edits">): MarkdownDocument {
  return createDocument(applyEdits(doc, result.edits));
}
