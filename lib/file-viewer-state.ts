import { getFileExt } from "./file-types.ts";
import { isEditableExtension } from "./editor/language.ts";

/** The views a file can actually enter. */
export type FileViewerDisplayMode = "preview" | "diff" | "edit";

export interface FileViewerState {
  displayMode: FileViewerDisplayMode;
  displayModePicked?: boolean;
  wrapLines?: boolean;
  scrollTop: number;
  scrollLeft: number;
  tocOpen?: boolean;
}

/** Commands exposed by the currently mounted document editor. */
export interface FileViewerCommands {
  runMarkdown: (id: string) => void;
  enabled: boolean;
}

const PREVIEW_FIRST_EXTENSIONS = new Set(["md", "mdx", "html", "htm", "csv", "tsv"]);

export type FileViewerHost = "desktop" | "web";

export function resolveFileViewerHost(input: {
  tauriDesktop?: boolean;
  coarsePointer?: boolean;
} = {}): FileViewerHost {
  if (input.tauriDesktop) return "desktop";
  return input.coarsePointer === false ? "desktop" : "web";
}

/**
 * Renderable documents open in Preview on the web; editable text opens in Edit.
 * Binary/download-only files use Preview as the safe fallback. The desktop shell
 * requests Edit by default, while unsupported files fall through to the download surface.
 */
export function defaultFileDisplayModeForPath(
  filePath?: string,
  host: FileViewerHost = "web",
): FileViewerDisplayMode {
  if (host === "desktop") return "edit";
  if (!filePath) return "edit";
  if (PREVIEW_FIRST_EXTENSIONS.has(getFileExt(filePath))) return "preview";
  return isEditableExtension(filePath) ? "edit" : "preview";
}

export function fallbackFileDisplayMode(
  available: readonly FileViewerDisplayMode[],
): FileViewerDisplayMode {
  return available[0] ?? "preview";
}

export function isFileViewerDisplayMode(value: unknown): value is FileViewerDisplayMode {
  return value === "preview" || value === "diff" || value === "edit";
}

export function resolveInitialFileDisplayMode(
  initialState?: FileViewerState,
  initialDisplayMode?: FileViewerDisplayMode,
  filePath?: string,
  host: FileViewerHost = "web",
): FileViewerDisplayMode {
  const fallback = defaultFileDisplayModeForPath(filePath, host);
  // Older persisted tabs may still contain the removed "source" mode.
  // Only a supported saved mode can carry the reader's "picked" flag forward.
  const picked = initialState?.displayModePicked && isFileViewerDisplayMode(initialState.displayMode)
    ? initialState.displayMode
    : undefined;
  return picked ?? (isFileViewerDisplayMode(initialDisplayMode) ? initialDisplayMode : fallback);
}

const PROSE_EXTENSIONS = new Set(["md", "markdown", "mdx", "mdown", "mkd", "rst", "adoc", "txt"]);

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
