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

import { stampIsNotOlderThan } from "../file-version-stamp.ts";
import type { StampLike } from "../file-version-stamp.ts";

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

/** What to do with a read's answer, in the one place that decides. */
export type ReadOutcome =
  /** Take the bytes: they are the document, and the document goes on screen. */
  | "apply"
  /** Take the stamp only: the disk's version is the machine's business, its bytes are not. */
  | "base"
  /** Take nothing: this read is about a disk the app has already moved past. */
  | "drop";

/**
 * What a read **is**, named by the caller. This is the whole distinction the rule needs,
 * and it is asked for by name rather than inferred from a flag: "the answer is not stale"
 * describes the read's timing, and says nothing about who asked, which is how a save
 * completion's read came to be allowed to move the editor.
 */
export type ReadReason =
  /** The document is being opened, in this viewer, for this path. */
  | "open"
  /** The reader pressed Reload: they asked for the disk and accept what is on it. */
  | "reload"
  /** The watcher reported a disk the editor has not seen. */
  | "watcher"
  /** A later page of a long file. */
  | "page"
  /**
   * The read a **completed save** asks for, so that a formatter which rewrote the file on
   * save shows up the way the read view shows it. It is not a request for the disk: the
   * app wrote that disk a second ago, and the reader may be typing over the buffer right
   * now. This is the read that lands in the middle of typing, and it never owns the
   * editor's bytes.
   */
  | "save-confirmation";

export interface ReadOutcomeInput {
  /** Who asked, and why. */
  reason: ReadReason;
  /**
   * The write's answer carried **no version**, so the save machine cannot re-base from it
   * and this read is the only word about the disk there is. It buys the read the right to
   * move the machine's base, and no right at all over the editor's bytes.
   */
  diskIsUnversioned?: boolean;
  /** The buffer holds words the disk does not — the reader is typing. */
  bufferIsTheReader: boolean;
  /** The disk as this read reports it. */
  stamp: StampLike | null;
  /** The disk as the save machine already knows it. */
  base: StampLike | null;
}

/**
 * The read's answer, decided before any of it touches a component.
 *
 * The reader's own request for the disk (`open`, `reload`, `watcher`, `page`) is applied
 * in both directions: a reload of bytes that went *backwards* (a `git checkout`, a
 * restore) is the disk, and refusing it leaves the editor showing bytes the disk no longer
 * holds. A save completion's read is a different operation and gets the strict rule, in
 * this order:
 *
 * - a stamp the disk has left behind is a late letter, and is dropped whole — that is the
 *   false "changed on disk" the app used to write into its own save base;
 * - a buffer the reader has moved past keeps its words and takes the **stamp** only. Its
 *   bytes are an older snapshot of the document being edited: taking them hands the editor
 *   an older text wearing a fresh `contentSource` name, and costs a whole-document copy and
 *   a rule the editor has to refuse, in the reader's keystrokes;
 * - a buffer that has not moved is clean, so the read can only confirm it — and when the
 *   server rewrote the file on save, those bytes are a genuine external change and go in.
 *
 * The unversioned disk (`diskIsUnversioned`) does not lift the middle branch. An older
 * build, or a proxy that answered the write route, gives the save's read the authority to
 * re-base the machine; it never gives a save completion the right to write over the words
 * the reader typed after that save started.
 */
export function readOutcomeOf(input: ReadOutcomeInput): ReadOutcome {
  const { reason, bufferIsTheReader, stamp, base } = input;
  if (reason !== "save-confirmation") return "apply";
  if (stamp && !stampIsNotOlderThan(stamp, base)) return "drop";
  if (bufferIsTheReader) return "base";
  return "apply";
}
