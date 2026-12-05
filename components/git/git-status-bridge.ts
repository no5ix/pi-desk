"use client";

import { useEffect } from "react";
import type { GitStatusHost, GitStatusNotice } from "./git-api";

/**
 * The bridge between a git surface that lives **outside** the Git view and the
 * view's bottom status row (2026-12, by request).
 *
 * The AI merge / AI rebase handlers run in the shell (`components/AppShell.tsx`):
 * git has already answered by the time they are called, and a refusal — a rebase
 * the working tree will not take, a session that cannot start — used to pop a
 * toast over whatever the reader was doing. The Git view's own rule is that its
 * news rides the foot row: the warning triangle, git's words on one line, the
 * whole answer in the tip (`GitStatusWarningItem`). These surfaces cannot use
 * `useGitStatusNotice` — the panel provides that context, and a handler above
 * its provider cannot consume it — so the sentence is published here and the
 * mounted panel reports it to its own keyed status host.
 *
 * A published notice lives until the next publish or the panel unmounts, the
 * same as a view's read refusal: the row never fades news on a clock of its own.
 */

type BridgeListener = (notice: GitStatusNotice | null) => void;

const listeners = new Set<BridgeListener>();

/** The keyed slot the bridge's notice wears in the panel's status row. */
export const GIT_VIEW_STATUS_NOTICE_ID = "git-view";

/**
 * Publish the git view's next foot-row sentence — or `null` to take the one
 * standing there away (a new operation clearing the refusal it replaces).
 */
export function publishGitViewStatusNotice(notice: GitStatusNotice | null): void {
  for (const listener of listeners) listener(notice);
}

/**
 * The panel's half: report every published notice under the bridge's key, and
 * take the key away when the panel goes — a remount (a repository switch) drops
 * the old repository's sentence instead of wearing it in the new one.
 */
export function useGitViewStatusBridge(host: GitStatusHost): void {
  useEffect(() => {
    const listener: BridgeListener = (notice) => host.report(GIT_VIEW_STATUS_NOTICE_ID, notice);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      host.report(GIT_VIEW_STATUS_NOTICE_ID, null);
    };
  }, [host]);
}