"use client";

// Fork-owned: the desktop shell reopens the last chat on a cold start. This is the
// conversation's memory and nothing else — which chat, in which folder — written to
// `pi-workspace-v1` for `resolveInitialNavigation` (lib/workspace-state.ts) to read.
//
// The right panel used to be saved here, and restored only when the saved tabs
// matched the session and the cwd that came back. That coupled the panel to the
// conversation and to the desktop build: on the web the panel's tabs were never
// saved at all. The panel has its own record now (lib/panel-workspace.ts,
// hooks/usePanelWorkspace.ts) and survives the session, the project, the panel
// closing, and a reload, in every build. AppShell (upstream-owned) only calls this.

import { useEffect } from "react";
import { APP_PREF_KEYS, setPrefJson } from "@/lib/app-prefs";
import type { PersistedWorkspace } from "@/lib/workspace-state";

interface UseDesktopWorkspaceOptions {
  desktopMode: boolean;
  sessionId: string | null;
  /** The selected session's cwd, else the new-session or active cwd. */
  cwd: string | null;
}

/**
 * Persist the conversation the desktop shell last had open, so a cold start lands
 * back in it.
 */
export function useDesktopWorkspaceTabs({
  desktopMode, sessionId, cwd,
}: UseDesktopWorkspaceOptions) {
  useEffect(() => {
    if (!desktopMode) return;
    setPrefJson(APP_PREF_KEYS.workspace, {
      sessionId,
      cwd,
      // The panel's own record owns these now. The keys stay so an older build's
      // record still parses (`lib/workspace-state.ts`), and so a downgrade does not
      // read a record with holes.
      fileTabs: [],
      activeFileTabId: null,
      rightPanelOpen: false,
    } satisfies PersistedWorkspace);
  }, [desktopMode, sessionId, cwd]);
}
