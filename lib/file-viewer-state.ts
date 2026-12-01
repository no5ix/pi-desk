import { getFileExt } from "./file-types.ts";

/**
 * `edit` is the buffer: Monaco over the file, with the save against the disk
 * time the file was read at. `source` stays the read-only view of the bytes.
 */
export type FileViewerDisplayMode = "source" | "preview" | "diff" | "edit";

export interface FileViewerState {
  displayMode: FileViewerDisplayMode;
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
 * Rendered-first default for a file that has no restored mode and no open hint.
 * Files without a renderable form stay on source.
 */
export function defaultFileDisplayModeForPath(filePath?: string): FileViewerDisplayMode {
  return filePath && PREVIEW_FIRST_EXTENSIONS.has(getFileExt(filePath)) ? "preview" : "source";
}

export function resolveInitialFileDisplayMode(
  initialState?: FileViewerState,
  initialDisplayMode?: FileViewerDisplayMode,
  filePath?: string,
): FileViewerDisplayMode {
  return initialState?.displayMode ?? initialDisplayMode ?? defaultFileDisplayModeForPath(filePath);
}

// Prose: a long line is the same sentence going on, so the wrap button's job is
// already done and a horizontal scrollbar only hides the rest of the paragraph.
// Source code is the opposite — an editor keeps one line per row and scrolls
// sideways, because indentation and column alignment are the reading cue.
// `.txt` is here because it holds prose more often than structure; `.log` is not,
// because a log line is a column: a timestamp, a level, a message, and wrapping
// it puts the next line's timestamp where its message was.
const PROSE_EXTENSIONS = new Set(["md", "markdown", "mdx", "mdown", "mkd", "rst", "adoc", "txt"]);

export function wrapsByDefault(filePath?: string): boolean {
  if (!filePath) return false;
  const base = filePath.replace(/\\/g, "/").split("/").pop() ?? "";
  const ext = base.toLowerCase().split(".").pop() ?? "";
  return PROSE_EXTENSIONS.has(ext);
}

export function resolveInitialWrapLines(
  initialState?: { wrapLines?: boolean },
  filePath?: string,
): boolean {
  return initialState?.wrapLines ?? wrapsByDefault(filePath);
}
