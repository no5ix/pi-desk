
export type FileViewerDisplayMode = "preview" | "diff";

export interface FileViewerState {
  displayMode: FileViewerDisplayMode;
  wrapLines?: boolean;
  scrollTop: number;
  scrollLeft: number;
}

export function defaultFileDisplayModeForPath(_filePath?: string): FileViewerDisplayMode {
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
