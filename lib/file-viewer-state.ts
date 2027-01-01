import { getFileExt } from "./file-types.ts";
import { isEditableExtension } from "./editor/language.ts";

/**
 * `edit` is the buffer: Monaco over the file, with the save against the disk
 * time the file was read at. `source` stays the read-only view of the bytes.
 */
export type FileViewerDisplayMode = "source" | "preview" | "diff" | "edit";

/**
 * The read-only **Source** view is switched off (2026-12, by request).
 *
 * This is the **one** switch. Nothing in the UI offers the view, nothing defaults to
 * it, and no stored record can bring it back: the File Mode menu filters it out
 * (`offeredFileDisplayModes`), the shell's default answers a view the app does show
 * (`defaultFileDisplayModeForPath`), and a restored tab that recorded it is re-resolved
 * (`resolveInitialFileDisplayMode`).
 *
 * It is a switch, **not** a deletion. Every part of the read view stays in the tree —
 * `source` stays a member of `FileViewerDisplayMode`, the label and glyph maps keep its
 * key, the viewer keeps rendering it, persistence keeps carrying it — so flipping this
 * one constant back to `true` restores the view exactly as it was, with no other edit.
 *
 * While it is off, **no rule answers `source`**. `isFileDisplayModeEnabled` is the one
 * gate, and every rule that picks the view a tab is about to show goes through it: the
 * menu's rows, the shell's default, a restored tab's record, the panel's stored record,
 * the fallback of a view that has gone away, and the viewer's own writer of the mode.
 * A file with no other renderer (a binary, an uneditable file with nothing to preview)
 * keeps the card that paints it, because the viewer's body renders a file from what the
 * file **is** (the bytes card, the highlighted read card) and not from the mode's name;
 * its header draws no control for a view the reader cannot ask for.
 */
export const SOURCE_VIEW_ENABLED = false;

/** Whether a view exists for the app to offer. Only `source` is switchable. */
export function isFileDisplayModeEnabled(mode: FileViewerDisplayMode): boolean {
  return mode !== "source" || SOURCE_VIEW_ENABLED;
}

/**
 * The views of one file, with a switched-off view taken out of the list the header's
 * File Mode menu draws.
 */
export function offeredFileDisplayModes<T extends FileViewerDisplayMode>(
  modes: readonly T[],
): T[] {
  return modes.filter((mode) => isFileDisplayModeEnabled(mode));
}

/**
 * A view the app can actually show, picked from the caller's own candidates in order of
 * preference. This is the **gate**: every rule that answers "which view now" ends here, so
 * a view switched off by `SOURCE_VIEW_ENABLED` is never the answer — not a menu row, not
 * the shell's default, not a restored record, not a demote, not a line jump, not a
 * fallback, not the viewer's own writer of the mode.
 *
 * With the read view off, a caller that offers nothing at all (a file the editor cannot
 * hold and nothing can preview) gets `preview`: the viewer's body paints such a file from
 * what it is — the bytes card, the highlighted read card — and the mode names a view the
 * app shows, so no tab in the panel ever reads as `Source`.
 */
export function enabledFileDisplayMode(
  ...candidates: FileViewerDisplayMode[]
): FileViewerDisplayMode {
  return candidates.find((mode) => isFileDisplayModeEnabled(mode)) ?? (SOURCE_VIEW_ENABLED ? "source" : "preview");
}

/**
 * The view to show when the one asked for is not available for this file.
 *
 * The answer is the file's own first offered view, in the order the viewer lists them
 * (the rendered document, then the record, then the buffer), so a Markdown file that
 * cannot preview yet and a `.ts` with no diff fall to different places. A file with
 * nothing offered at all goes through the gate, so the answer is never a view the app
 * has switched off.
 */
export function fallbackFileDisplayMode(
  available: readonly FileViewerDisplayMode[],
): FileViewerDisplayMode {
  const offered = offeredFileDisplayModes(available);
  return enabledFileDisplayMode(offered[0] ?? "source");
}

export interface FileViewerState {
  displayMode: FileViewerDisplayMode;
  /**
   * True when `displayMode` is a view the **reader** asked for: a row of the header's
   * File Mode menu, or a caller that opened the file in that view (a diff row, a search
   * jump, "New file", "Open in editor"). A mode the shell picked from its own default is
   * not a choice, so it must not outrank the shell's default on the next open: a record
   * written from yesterday's default is how a file stayed in a view nobody picked, long
   * after the app's default moved.
   */
  displayModePicked?: boolean;
  // Undefined means the reader never chose: the file's own kind decides (see
  // wrapsByDefault). A pressed toggle writes a boolean, and that wins forever
  // after, whatever the extension says.
  wrapLines?: boolean;
  scrollTop: number;
  scrollLeft: number;
  /**
   * The Markdown outline, open or closed. A reader who opened the contents column
   * for this file wants it back when they come back to the tab: the switch belongs
   * to the tab, exactly as word wrap and the scroll do, and a tab switch that
   * closed it took the reader's own layout away. Undefined means never chosen:
   * the outline starts closed.
   */
  tocOpen?: boolean;
}

/**
 * What one mounted document's editor can do, and whether it will do it now.
 *
 * The panel's header row is the shell's, and the editor is the viewer's. The
 * header's Markdown menu is drawn by the shell and runs in the viewer, so the
 * viewer publishes this while it is mounted and clears it when it unmounts.
 *
 * `enabled` is the state of the **view**, not of the command: a Markdown buffer
 * sitting in the preview, in a diff, or read-only has the commands registered and
 * the menu put away, because running one there would edit a document the reader is
 * not editing.
 */
export interface FileViewerCommands {
  /** Run one command from the Markdown registry in this document's editor. */
  runMarkdown: (id: string) => void;
  /** True while the editor is showing a Markdown buffer it owns. */
  enabled: boolean;
}

// The extensions the read endpoint reports as `markdown`/`html` and the viewer
// can render. Keep in step with EXT_TO_LANGUAGE in app/api/files/[...path].
const PREVIEW_FIRST_EXTENSIONS = new Set(["md", "mdx", "html", "htm", "csv", "tsv"]);

/**
 * The shell the viewer is running in.
 *
 * `"desktop"` is the packaged desktop app, whose whole job is work over the
 * repository; `"web"` is every other way in — a browser tab, an installed web app,
 * a phone, a paired phone — where a file is opened to be **read**.
 */
export type FileViewerHost = "desktop" | "web";

/**
 * Which shell the viewer is running in, from the two facts the client can measure.
 *
 * The question the app answers is **computer or phone**, not "packaged app or browser":
 * the desktop app, a browser tab on a computer and the installed web app on a computer are
 * all a screen with a mouse, and there a file panel is an editor. A touch device — a
 * phone's browser, the installed phone app, a paired phone — opens a file to read it.
 *
 * `coarsePointer` keeps the three answers distinct: `false` is a precise pointer (a
 * computer), `true` is a finger, and `undefined` was never measured (a server render, a
 * browser with no `matchMedia`) and takes the read view — what a server paints, and what
 * the client's first render then re-answers for the shell it is really in.
 */
export function resolveFileViewerHost(input: {
  tauriDesktop?: boolean;
  coarsePointer?: boolean;
} = {}): FileViewerHost {
  if (input.tauriDesktop) return "desktop";
  return input.coarsePointer === false ? "desktop" : "web";
}

/**
 * The mode a file opens in. A mode the **reader** picked (`displayModePicked` in the
 * restored tab) and an open hint (a diff row, "Open in editor") win; a restored mode the
 * record inherited from the shell's default does not, so a moved default reaches a file
 * the reader opened long ago. The two shells open a file differently, and the difference
 * is the app's, not the file's:
 *
 * - **desktop** → `edit` for **every** file. The desktop app is an editor, so the
 *   first thing a file opens in is the buffer, ready to type and to save: a `.md`
 *   opens in it exactly as a `.ts` does, and the header's one view button is the
 *   reader's way to `Preview` from there. A file the editor cannot hold (bytes, a
 *   deleted diff) is not decided here — `effectiveDisplayMode` in the viewer answers
 *   the file's own offered view for it, and the body paints the bytes card. Filtering
 *   by extension here could not know the binary answer the read endpoint has and the
 *   fetch has not delivered yet.
 * - **web** → `preview` for a file the viewer can render (Markdown, HTML, a CSV/TSV
 *   table), because that is the document the reader wanted; `edit` for a text file it
 *   cannot render, the buffer that holds it; and for a file the editor cannot hold
 *   (bytes) the answer is asked of the gate, so it names a view the app shows while the
 *   body paints the file's own card. A document with no path is the buffer to write.
 *
 * The answer is always a view the app offers: this function is one of the gate's callers,
 * so a `source` view switched off never comes out of it (`enabledFileDisplayMode`).
 */
export function defaultFileDisplayModeForPath(
  filePath?: string,
  host: FileViewerHost = "web",
): FileViewerDisplayMode {
  if (host === "desktop") {
    return "edit";
  }
  if (filePath && PREVIEW_FIRST_EXTENSIONS.has(getFileExt(filePath))) return "preview";
  // The read view is off: a text file the editor can hold opens in the buffer, and a file
  // it cannot (a binary) keeps the card that paints it — through the gate, so the mode
  // names a view the app shows. A document with no path is the buffer the reader writes.
  if (!SOURCE_VIEW_ENABLED && filePath && isEditableExtension(filePath)) return "edit";
  return filePath ? enabledFileDisplayMode("source") : enabledFileDisplayMode("source", "edit");
}

export function resolveInitialFileDisplayMode(
  initialState?: FileViewerState,
  initialDisplayMode?: FileViewerDisplayMode,
  filePath?: string,
  host: FileViewerHost = "web",
): FileViewerDisplayMode {
  // A view the reader asked for is theirs and wins. A view the record only inherited from
  // the shell's default answers the default again — the only way a moved default reaches a
  // file that has a record.
  const picked = initialState?.displayModePicked ? initialState.displayMode : undefined;
  const asked = picked ?? initialDisplayMode;
  const fallback = defaultFileDisplayModeForPath(filePath, host);
  // A record written while the read view was on (or by a build that had it on) is not a
  // reason to show a view the app no longer offers, so an asked view that is switched off
  // answers the shell's default — the same rule that lets a moved default reach an old tab.
  // Both halves are asked of the gate, so neither can name a view the app has taken away.
  return enabledFileDisplayMode(asked ?? fallback, fallback);
}

// Prose: a long line is the same sentence going on, so the wrap button's job is
// already done and a horizontal scrollbar only hides the rest of the paragraph.
// Source code is the opposite — an editor keeps one line per row and scrolls
// sideways, because indentation and column alignment are the reading cue.
// `.txt` is here because it holds prose more often than structure; `.log` is not,
// because a log line is a column: a timestamp, a level, a message, and wrapping
// it puts the next line's timestamp where its message was.
const PROSE_EXTENSIONS = new Set(["md", "markdown", "mdx", "mdown", "mkd", "rst", "adoc", "txt"]);

/**
 * Whether a document wraps by its kind, before the reader ever pressed the button.
 *
 * `pathlessWraps` is the answer for a document with **no path at all** — the scratch
 * buffer (`Untitled-1`) and the file a browser picked, which report a name and no
 * path. There is no extension to read, so the caller names the kind: a scratch buffer
 * is opened to write prose, so it wraps like prose; nothing else asks, and nothing
 * else wraps.
 */
export function wrapsByDefault(filePath?: string, pathlessWraps = false): boolean {
  if (!filePath) return pathlessWraps;
  const base = filePath.replace(/\\/g, "/").split("/").pop() ?? "";
  const ext = base.toLowerCase().split(".").pop() ?? "";
  return PROSE_EXTENSIONS.has(ext);
}

export function resolveInitialWrapLines(
  initialState?: { wrapLines?: boolean },
  filePath?: string,
  pathlessWraps = false,
): boolean {
  return initialState?.wrapLines ?? wrapsByDefault(filePath, pathlessWraps);
}
