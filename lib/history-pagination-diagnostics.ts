/**
 * Opt-in history pagination diagnostics. Enable with sessionStorage key pi-desk:history-debug=1.
 * No message bodies, prompt text, or tool output are recorded.
 */
export interface HistoryPaginationDiagnostic {
  phase: "request-start" | "request-settled";
  direction?: "older" | "newer";
  sessionId: string;
  leafId: string | null;
  requestId: number;
  cursor: string | null;
  loadedCount?: number;
  visibleCount?: number;
  outcome?: "loaded" | "empty" | "empty-advanced" | "stale" | "failed" | "aborted";
  progress?: boolean;
  returnedCount?: number;
  nextCursor?: string | null;
  elapsedMs?: number;
}

export function emitHistoryPaginationDiagnostic(event: HistoryPaginationDiagnostic): void {
  if (typeof window === "undefined") return;
  try {
    if (window.sessionStorage.getItem("pi-desk:history-debug") !== "1") return;
  } catch {
    return;
  }
  console.debug("[pi-desk:history]", event);
}
