/**
 * Who may write the editor's document, as a function with no React in it.
 *
 * The editor's model is the authoritative text while the reader is typing: a
 * keystroke lands in the model, the model reports the new text to the parent, and
 * the parent keeps that text for the tab, the dirty mark and the auto-save. The
 * parent's `value` prop is therefore a *report of the model, one beat later* most of
 * the time — and the source of truth the moment the bytes come from somewhere else:
 * a read, a watcher's change, a reload, a document switch.
 *
 * Those two cannot be told apart by the text alone. An older snapshot of the
 * document — the disk's bytes a save's settle is about to replace, a read that was
 * in the air while the reader typed on, a parent that clears its buffer before it
 * states the new one — is a string the model has never carried, so the "is this our
 * own words coming back?" test (the text of our last report) does not catch it, and
 * the document is replaced over the reader's keystrokes: characters vanish, the caret
 * is put back at a place the new text does not have, so the *next* keystroke lands
 * inside the word, and `test` becomes `tset`.
 *
 * So the parent declares what its text *is*: `contentSource` names the bytes it is
 * showing — the document plus the read that produced them — and it moves when and
 * only when the parent's text comes from a new document read. A prop whose source is
 * the one this editor already applied is a snapshot of text the model owns, and the
 * model wins. A prop with a new source is a document change, and it is applied.
 *
 * `contentSource` is optional: a parent that does not name its bytes keeps the old
 * contract (everything that is not our own report is applied), which is what the
 * editor's test fixtures and the pre-existing consumers do.
 *
 * Bookkeeping is part of the rule: a render is accounted for in every branch. The
 * model already carrying the parent's bytes (`none`), and the parent repeating the
 * editor's own report (`echo`), both mean the parent's source is now known to the
 * editor — so a later render of that source is a snapshot of a document the editor
 * has loaded, not a fresh read. Only `external` writes the model.
 */

/** What to do with the `value` the parent is rendering. */
export type DocumentValueSync =
  /** Nothing to do: the model already says this. */
  | "none"
  /** Our own report, coming back one beat later. Never write it. */
  | "echo"
  /** An older snapshot of the document this editor already applied. Never write it. */
  | "stale"
  /** The document itself moved (a read, a reload, a new document). Apply it. */
  | "external";

export interface DocumentValueSyncInput {
  /** The text the parent is rendering. */
  value: string;
  /** The model's text, right now. */
  current: string;
  /** The text this editor last handed the parent, or null when it has reported nothing. */
  reported: string | null;
  /** The parent's name for the bytes it is showing, or null/undefined when it names none. */
  contentSource: string | null | undefined;
  /** The source this editor last applied for this document, or null when it applied none. */
  appliedSource: string | null;
}

/**
 * The one decision, in one place.
 *
 * The order is the rule: the model's own text and the editor's own report are the
 * two shapes a typing render takes, and they are answered before the source is
 * consulted. A parent with no source is the legacy contract. Anything else is
 * refused only when the source is exactly the one already applied — a document the
 * editor has loaded and typed on, with no read in between.
 */
export function documentValueSyncOf(input: DocumentValueSyncInput): DocumentValueSync {
  const { value, current, reported, contentSource, appliedSource } = input;
  if (value === current) return "none";
  if (reported !== null && value === reported) return "echo";
  if (contentSource == null) return "external";
  if (appliedSource !== null && contentSource === appliedSource) return "stale";
  return "external";
}

/** The writes a `DocumentValueSync` answers with: only `external` touches the model. */
export function documentValueNeedsApply(sync: DocumentValueSync): boolean {
  return sync === "external";
}
