"use client";

import { useCallback, useSyncExternalStore } from "react";
import { useIsMobile } from "./useIsMobile";
import {
  DEFAULT_DIFF_VIEW_MODE,
  readDiffViewMode,
  resolveDiffLayout,
  subscribeDiffViewMode,
  writeDiffViewMode,
  type DiffViewMode,
} from "@/lib/diff-view-mode";

export type { DiffViewMode };

/**
 * The React binding of the app's diff display mode (`lib/diff-view-mode.ts`).
 *
 * Read it in any diff surface, and the setting is the setting everywhere: the
 * writer publishes, and every diff that is open repaints. The store, not this
 * hook, owns the value, so a plain module (a renderer, a test) can read it too.
 */
function getServerSnapshot(): DiffViewMode {
  return DEFAULT_DIFF_VIEW_MODE;
}

export function useDiffViewMode(): {
  mode: DiffViewMode;
  setMode: (next: DiffViewMode) => void;
} {
  const mode = useSyncExternalStore(subscribeDiffViewMode, readDiffViewMode, getServerSnapshot);
  const setMode = useCallback((next: DiffViewMode) => writeDiffViewMode(next), []);
  return { mode, setMode };
}

/**
 * The layout a diff should paint in, right now: the setting, with the app's
 * phone clamp applied (`resolveDiffLayout`).
 *
 * Every renderer asks for this. A renderer that asked for the stored mode
 * directly would paint two columns on a phone, and the chat's patch cards and
 * the file panel's Diff tab would answer a narrow window differently.
 */
export function useEffectiveDiffViewMode(): DiffViewMode {
  const { mode } = useDiffViewMode();
  const isMobile = useIsMobile();
  return resolveDiffLayout(mode, { narrow: isMobile });
}
