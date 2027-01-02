import { getFileExt } from "./file-types.ts";

export type FileViewerDisplayMode = "preview" | "diff";

export interface FileViewerState {
  displayMode: FileViewerDisplayMode;
  scrollTop: number;
  scrollLeft: number;
}

const PREVIEW_FIRST_EXTENSIONS = new Set(["md", "mdx", "html", "htm"]);

export function defaultFileDisplayModeForPath(filePath?: string): FileViewerDisplayMode {
  return "preview";
}

export function resolveInitialFileDisplayMode(
  initialState?: FileViewerState,
  initialDisplayMode?: FileViewerDisplayMode,
  filePath?: string,
): FileViewerDisplayMode {
  const picked = initialState?.displayMode;
  if (picked === "preview" || picked === "diff") return picked;
  if (initialDisplayMode === "preview" || initialDisplayMode === "diff") return initialDisplayMode;
  return defaultFileDisplayModeForPath(filePath);
}
