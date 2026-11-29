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
import {
  backspaceOnListLine,
  continuationOnEnter,
  indentListLines,
  insertItemAbove,
  insertLineInsideItem,
  renumberOrderedEdits,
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
  run(bridge: MarkdownEditorBridge, settings: MarkdownEditingSettings): string | null;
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
    run(bridge, settings) {
      const doc = bridge.document();
      const result = compute(doc, bridge.selections(), bridge, settings);
      if (result === null) {
        bridge.fallback(hand.id, hand.args);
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

// The list commands renumber the ordered items below themselves as part of their
// own answer (the `autoRenumber` setting is read there), so the command layer
// must not run the pass a second time: a second pass would number the items
// against the item the first pass just wrote.

export const MARKDOWN_COMMANDS: MarkdownCommand[] = [
  keystroke("pi.markdown.list.newline", "markdown.command.listNewline", ["enter"], { id: "type", args: { text: "\n" } },
    (doc, selections, bridge, settings) => continuationOnEnter(doc, selections[0]?.active ?? { line: 0, column: 0 }, selections, settings, bridge.tabSize())),
  keystroke("pi.markdown.list.insertLine", "markdown.command.listInsertLine", ["shift+enter"], "editor.action.insertLineAfter",
    (doc, selections, _bridge, settings) => insertLineInsideItem(doc, selections[0]?.active ?? caret(0, 0), settings)),
  keystroke("pi.markdown.list.insertAbove", "markdown.command.listInsertAbove", ["cmd+enter"], "editor.action.insertLineBefore",
    (doc, selections, _bridge, settings) => insertItemAbove(doc, selections[0]?.active ?? caret(0, 0), settings)),
  keystroke("pi.markdown.list.backspace", "markdown.command.listBackspace", ["backspace"], "deleteLeft",
    (doc, selections, bridge, settings) => backspaceOnListLine(doc, selections[0]?.active ?? caret(0, 0), settings, bridge.tabSize())),
  keystroke("pi.markdown.list.indent", "markdown.command.listIndent", ["cmd+]"], "editor.action.indentLines",
    (doc, selections, bridge, settings) => indentListLines(doc, selections, settings, bridge.tabSize(), "in", "anywhere")),
  keystroke("pi.markdown.list.outdent", "markdown.command.listOutdent", ["cmd+["], "editor.action.outdentLines",
    (doc, selections, bridge, settings) => indentListLines(doc, selections, settings, bridge.tabSize(), "out", "anywhere")),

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
      const edits = renumberOrderedEdits(doc, [], fromLine, settings);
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
): string | null | undefined {
  if (!settings.enabled) return undefined;
  const command = markdownCommand(id);
  if (!command) return undefined;
  return command.run(bridge, settings);
}

/**
 * Paste over a selection with the clipboard's text: a lone URL becomes a link,
 * anything else is the editor's own paste. `null` means "run the plain paste".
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
