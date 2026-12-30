import type { SessionInfo } from "@/lib/types";

/**
 * Overlay a catalogue row onto the session already on screen.
 *
 * Catalogue rows omit optional keys instead of setting them to undefined, so a
 * plain spread can never clear one that stopped being true: a hydrated row drops
 * `detailsPending`, a session that left a worktree drops `branch`/`isWorktree`,
 * and a fork whose parent went away drops `relation`. Reset those from the
 * refreshed row explicitly. Locally applied fields such as an auto-generated
 * title still survive until the next listing carries them.
 */
export function mergeCatalogRow(current: SessionInfo, refreshed: SessionInfo): SessionInfo {
  // A newly promoted session can reach the catalogue before its first prompt has
  // been flushed to disk. That empty scan is older than the optimistic row and must
  // not replace its title with "(no messages)" or mark it fully hydrated.
  const hasProvisionalTitle = Boolean(
    current.transient
    && current.firstMessage.trim().length > 0
    && current.firstMessage !== "(no messages)"
    && refreshed.messageCount === 0,
  );
  const merged: SessionInfo = {
    ...current,
    ...refreshed,
    ...(hasProvisionalTitle ? {
      firstMessage: current.firstMessage,
      messageCount: current.messageCount,
      transient: true,
    } : {}),
    detailsPending: refreshed.detailsPending,
    relation: refreshed.relation,
    branch: refreshed.branch,
    isWorktree: refreshed.isWorktree,
  };
  // Deserialized nested values can be new objects even when their data is unchanged.
  // Keep the selected row identity stable so memoized chat content skips sidebar beats.
  if (JSON.stringify(current) === JSON.stringify(merged)) return current;
  return merged;
}

/**
 * Decide whether running sessions missing from the catalogue require a reload.
 *
 * While the initial `?summary=1` fetch is still in flight (`summaryInFlight`
 * true), `allSessions` is still empty: triggering `loadSessions()` on the first
 * running frame would supersede the fast summary with a full `/api/sessions`
 * scan (every transcript parsed before the first rows paint). Once the summary
 * settles — lands, fails, or its bounded wait (`INITIAL_SUMMARY_WAIT_MS`) runs
 * out, so a stalled request cannot block the check forever — inspect all
 * currently running sessions once (catching any that started after the summary
 * snapshot), then only newly-running sessions thereafter.
 */
export function checkUnlistedRunningSessions(options: {
  summaryInFlight: boolean;
  checkedAfterInitialLoad: boolean;
  runningSessionIds: ReadonlySet<string>;
  newlyRunningSessionIds: readonly string[];
  listedSessionIds: ReadonlySet<string>;
}): { shouldReload: boolean; nextCheckedAfterInitialLoad: boolean } {
  if (options.summaryInFlight) {
    return { shouldReload: false, nextCheckedAfterInitialLoad: options.checkedAfterInitialLoad };
  }
  const candidates = options.checkedAfterInitialLoad
    ? options.newlyRunningSessionIds
    : options.runningSessionIds;
  for (const id of candidates) {
    if (!options.listedSessionIds.has(id)) {
      return { shouldReload: true, nextCheckedAfterInitialLoad: true };
    }
  }
  return { shouldReload: false, nextCheckedAfterInitialLoad: true };
}
