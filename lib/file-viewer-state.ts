import { getFileExt } from "./file-types.ts";

/**
 * `edit` is the buffer: Monaco over the file, with the save against the disk
 * time the file was read at. `source` stays the read-only view of the bytes.
 */
export type FileViewerDisplayMode = "source" | "preview" | "diff" | "edit";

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
 *   reader's way to `Preview` or `Source` from there. A file the editor cannot hold
 *   (bytes, a deleted diff) is not decided here — `effectiveDisplayMode` in the
 *   viewer answers `source` for it, where the read view's own card renders the
 *   bytes. Filtering by extension here could not know the binary answer the read
 *   endpoint has and the fetch has not delivered yet.
 * - **web** → `preview` for a file the viewer can render (Markdown, HTML, a CSV/TSV
 *   table), because that is the document the reader wanted; `source` for everything
 *   else, which has no rendered form — the mode strip has no Preview tab for a `.ts`
 *   file, so `source` is the only read view there.
 */
export function defaultFileDisplayModeForPath(
  filePath?: string,
  host: FileViewerHost = "web",
): FileViewerDisplayMode {
  if (host === "desktop") {
    return "edit";
  }
  return filePath && PREVIEW_FIRST_EXTENSIONS.has(getFileExt(filePath)) ? "preview" : "source";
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
  return picked
    ?? initialDisplayMode
    ?? defaultFileDisplayModeForPath(filePath, host);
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
