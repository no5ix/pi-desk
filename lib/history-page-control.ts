/**
 * The control plane behind the chat's "Load earlier messages" row, as pure functions.
 *
 * The row is the reader's only way to the older half of a conversation, and its whole job is
 * one question asked from four places (the IntersectionObserver, the re-check after a page
 * lands, the reader's click, the in-page find panel): *what is the older thing this ask can
 * actually reach, and is anyone allowed to go get it?* Four answers, and the app had four
 * hand-written copies of that decision scattered through `components/ChatWindow.tsx`:
 *
 *  - the reveal of rows this tab already holds was asked **before** the server's next page,
 *    and at the rendered-window cap growing the window changes nothing — so the row sat in
 *    front of a reader whose every ask, scroll and click returned from a reveal that revealed
 *    nothing, and the older pages the server would have answered were never asked for;
 *  - a cursor of `null` with "older exists" claimed is a row that answers nothing at all,
 *    silently: no request, no spinner, no state change, forever (the sliding window writes
 *    that pair, and the view cache carries it across a session switch);
 *  - the reveal latch's `at` was recorded and never compared, so its cooldown did not exist;
 *  - a paging right owned by a request that never settles is a row frozen on "loading…" for
 *    the rest of the open conversation, and the only release lived in a session switch.
 *
 * So the decision is here, once, where it can be enumerated and tested: `planOlderAsk` answers
 * what an ask should do, `canRenderOlderSentinel` refuses the state where the affordance is
 * visible and inert, `olderPageOutcome` names what a settled page did (and therefore whether
 * the reader's next ask has to be a real request), and `createOlderPageLock` is a paging right
 * with an owner and an age, so an automatic re-check can recover a request that stopped
 * answering without allowing its straggler to release the new owner's right.
 */

import { MAX_NAVIGATED_LOADED_MESSAGES, OLDER_PAGE_RETRY_MS } from "./chat-lazy-load.ts";
import { PANEL_READ_TIMEOUT_MS } from "./fetch-timeout.ts";

/**
 * How long a paging right may be held before any caller can recover it.
 *
 * The release normally lives in the request settlement. A history read can spend one header
 * deadline on each of two fetch attempts and another deadline reading the response body. The
 * lock must outlive that full worst-case lifecycle plus a small scheduling margin; otherwise an
 * automatic sentinel re-check can start a duplicate page while the original retry is still live.
 * Session changes are handled separately by session-scoped lock ownership and explicit invalidation.
 */
export const OLDER_PAGE_LOCK_STALE_MS = PANEL_READ_TIMEOUT_MS * 3 + 2_000;

export interface OlderPageLockOwner {
  readonly sessionId: string;
  readonly requestId: number;
  /** The clock reading the hold was stamped with, in the same clock as {@link OlderPageLock.isBusy}. */
  readonly at: number;
}

export interface OlderPageRequestLease {
  owner: OlderPageLockOwner;
  controller: AbortController;
  signal: AbortSignal;
}

export interface OlderPageLock {
  /**
   * Take the paging right. `null` when someone else holds it and the hold is fresh. Any caller
   * may reclaim an expired hold; `force` only bypasses the retry cooldown in the ask planner.
   * A steal never releases the previous owner's token — `release` is a no-op for a non-owner,
   * so a straggler settlement cannot free a right it does not own.
   */
  claim(sessionId: string, options?: { force?: boolean; now?: number }): OlderPageLockOwner | null;
  /** Claim the right and create its abort signal as one atomic request lease. */
  begin(sessionId: string, options?: { force?: boolean; now?: number }): OlderPageRequestLease | null;
  /** Release, and only for the current owner. Returns whether this token released. */
  release(owner: OlderPageLockOwner | null | undefined): boolean;
  /** Finish the owned request and release its controller/lock together. */
  finish(owner: OlderPageLockOwner | null | undefined): boolean;
  owner(): OlderPageLockOwner | null;
  /**
   * Is the row owned? A stale hold is no longer busy for automatic or forced callers; claim()
   * then replaces its owner token.
   */
  isBusy(options?: { force?: boolean; now?: number; sessionId?: string }): boolean;
  /** Drop the right: a session switch, an unmount. A straggler settlement must not own it. */
  invalidate(): void;
}

/**
 * The paging right. `now` is one clock for the whole lock — the caller's `Date.now`, which is
 * what every ask in the app stamps — because the age test compares a reading of the clock with
 * the stamp the hold was made with, and a second (monotonic) clock makes every hold look
 * ancient.
 */
export function createOlderPageLock(now: () => number = () => Date.now()): OlderPageLock {
  let current: OlderPageLockOwner | null = null;
  let sequence = 0;
  let activeController: AbortController | null = null;
  let activeControllerOwner: OlderPageLockOwner | null = null;
  const release = (owner: OlderPageLockOwner | null | undefined): boolean => {
    if (!owner || !current || current !== owner) return false;
    current = null;
    if (activeControllerOwner === owner) {
      activeController = null;
      activeControllerOwner = null;
    }
    return true;
  };
  const claim = (sessionId: string, options?: { force?: boolean; now?: number }): OlderPageLockOwner | null => {
    // One clock per call, from the caller when it has one: the age test compares this call's
    // reading with the reading the hold was stamped with, and mixing `performance.now` (the
    // module default) with the caller's `Date.now` would make every hold look ancient.
    const at = options?.now ?? now();
    if (current && current.sessionId === sessionId && at - current.at < OLDER_PAGE_LOCK_STALE_MS) {
      // A force ask over a *fresh* hold is two asks for the same cursor: the first one is
      // still in flight, and a second prepend of the same page is a duplicated transcript.
      return null;
    }
    // Any successful ownership change retires the previous transport, even when a caller uses
    // the lower-level claim API instead of begin(). This keeps the lock and request lifecycle
    // inseparable for every consumer of the shared controller.
    activeController?.abort();
    activeController = null;
    activeControllerOwner = null;
    current = { sessionId, requestId: ++sequence, at };
    return current;
  };
  return {
    claim,
    begin(sessionId, options) {
      const owner = claim(sessionId, options);
      if (!owner) return null;
      // The claim has already retired the previous transport. This controller is now the sole
      // abort signal associated with the new owner's paging right.
      const controller = new AbortController();
      activeController = controller;
      activeControllerOwner = owner;
      return { owner, controller, signal: controller.signal };
    },
    release,
    finish: release,
    owner() {
      return current;
    },
    isBusy(options) {
      if (!current || (options?.sessionId && current.sessionId !== options.sessionId)) return false;
      const at = options?.now ?? now();
      return at - current.at < OLDER_PAGE_LOCK_STALE_MS;
    },
    invalidate() {
      current = null;
      activeController?.abort();
      activeController = null;
      activeControllerOwner = null;
    },
  };
}

/** Shared lock type for both older and newer page requests. */
export type HistoryPageLockOwner = OlderPageLockOwner;
export type HistoryPageLock = OlderPageLock;
export const createHistoryPageLock = createOlderPageLock;

export interface OlderAskState {
  /** Rows this tab holds above the rendered window (`startIndex`). */
  hiddenRows: number;
  /** The rendered window's size, in rows. */
  visibleCount: number;
  /**
   * Rows the tab actually holds loaded, in the loaded window's own units (the retention
   * policy's count). A remembered `visibleCount` at the cap is not a full window: a session
   * paged to the cap once, then reopened on a fresh tail window, restores `visibleCount`
   * from the per-session memory while holding only the tail's rows. The ceiling is a fact
   * about the loaded window, not the rendered one — a page lands while the loaded window
   * has room, and only a loaded window at the cap lets the trim cancel a page. Omitted
   * means unknown, and the ceiling is then judged on `visibleCount` alone, as before.
   */
  loadedCount?: number;
  /** The largest window one page may render. */
  windowCap?: number;
  /** The server (or the sliding window) says older history exists. */
  hasEarlierMessages: boolean;
  /** The fetch watermark: the oldest entry this page has asked the server for. */
  cursor: string | null;
  /** The paging right is owned by a request that has not settled. */
  loading: boolean;
  /** A reader asked by hand (a click, an app-driven navigation). */
  force?: boolean;
  now: number;
  /** The last ask's token and the moment it was made. */
  latch: { token: string; at: number } | null;
  /** Consecutive no-progress settles so far. */
  noProgress?: number;
}

export type OlderAskDecision =
  /** Reveal rows this tab already holds: no request, and the only answer when the server has none. */
  | { action: "reveal"; token: string }
  /** Ask the server for the page above `cursor`. */
  | { action: "fetch"; cursor: string }
  /** Nothing this ask can reach: the reader is at the oldest row this page can produce. */
  | { action: "done" }
  /** A request owns the row. */
  | { action: "busy" }
  /** This exact ask was already made inside the bounded retry cooldown. */
  | { action: "throttled" };

/**
 * What the reader's ask should do.
 *
 * The reveal comes first, and only while it can *do* something: at the window cap growing the
 * window returns the same number, React bails out, the rows above never come down, and a
 * reveal that is a no-op must fall through to the page the server would answer — that fall
 * through is the whole reason this function exists.
 *
 * A cursor of `null` is "done", not a silent return: the caller refuses to render a sentinel
 * that cannot issue a request.
 */
/**
 * The common request gate for both history directions. Direction-specific affordances (older
 * local-row reveal) stay outside this function; ownership, cursor validity, and retry timing do
 * not. Keeping this gate singular prevents older and newer requests from drifting on busy,
 * terminal, and cooldown semantics.
 */
export function planHistoryPageRequest(state: {
  hasMore: boolean;
  cursor: string | null;
  loading: boolean;
  now: number;
  retryAfter: number;
  force?: boolean;
}): OlderAskDecision {
  if (state.loading) return { action: "busy" };
  if (!state.hasMore || !state.cursor) return { action: "done" };
  if (!state.force && state.now < state.retryAfter) return { action: "throttled" };
  return { action: "fetch", cursor: state.cursor };
}

export function planOlderAsk(state: OlderAskState): OlderAskDecision {
  const cap = state.windowCap ?? MAX_NAVIGATED_LOADED_MESSAGES;
  const force = state.force === true;
  if (state.loading) return { action: "busy" };

  const canReveal = state.hiddenRows > 0 && state.visibleCount < cap;
  if (canReveal) {
    const token = `window:${state.visibleCount}:${state.hiddenRows}`;
    if (!force && state.latch?.token === token && state.now - state.latch.at < OLDER_PAGE_RETRY_MS) {
      return { action: "throttled" };
    }
    return { action: "reveal", token };
  }

  // At capacity, directional retention evicts from the newer edge, so older navigation remains
  // possible. A failed/empty page is retryable after bounded exponential backoff.
  const retryAfter = state.latch?.token === state.cursor
    ? state.latch.at + historyPageRetryDelay(state.noProgress ?? 0)
    : 0;
  return planHistoryPageRequest({
    hasMore: state.hasEarlierMessages,
    cursor: state.cursor,
    loading: state.loading,
    now: state.now,
    retryAfter,
    force,
  });
}

/**
 * The newer-edge half of the same pagination decision. It has no local-row reveal path, but
 * shares the lock, cursor validity and bounded retry policy with older paging.
 */
export function planNewerAsk(state: {
  hasLaterMessages: boolean;
  cursor: string | null;
  loading: boolean;
  now: number;
  retryUntil: number;
}): OlderAskDecision {
  return planHistoryPageRequest({
    hasMore: state.hasLaterMessages,
    cursor: state.cursor,
    loading: state.loading,
    now: state.now,
    retryAfter: state.retryUntil,
  });
}

/**
 * The outcome of a settled page, named.
 *
 * The outcome is deliberately independent of retry timing: the caller retains a timestamped
 * latch for a no-progress result, and planOlderAsk expires it with bounded backoff. A page that
 * moved the cursor is progress and resets the backoff; a page that did not move it remains
 * askable after the cooldown rather than becoming permanently disabled.
 */
/** Shared bounded retry schedule for both directions of history navigation. */
export function historyPageRetryDelay(noProgress = 0): number {
  return OLDER_PAGE_RETRY_MS * (2 ** Math.min(Math.max(noProgress, 0), 3));
}

export type OlderPageOutcome = "loaded" | "empty" | "empty-advanced" | "stale" | "failed" | "aborted";

export function olderPageOutcome(
  context: { messages?: unknown[]; oldestEntryId?: string | null } | false | null | undefined,
  askedCursor: string,
  options: { aborted?: boolean } = {},
): { outcome: OlderPageOutcome; progress: boolean } {
  if (options.aborted) return { outcome: "aborted", progress: false };
  // `false` is the read's own "this page was discarded" (a newer read, an abort): the rows never
  // reached the list, so the reader is exactly where they were and the cursor is askable again.
  if (context === false) return { outcome: "stale", progress: false };
  if (!context) return { outcome: "failed", progress: false };
  const landed = (context.messages?.length ?? 0) > 0;
  if (!landed) {
    const progress = context.oldestEntryId != null && context.oldestEntryId !== askedCursor;
    return { outcome: progress ? "empty-advanced" : "empty", progress };
  }
  return { outcome: "loaded", progress: context.oldestEntryId !== askedCursor };
}

/**
 * Whether the older-history row may be on screen.
 *
 * Hidden rows are always revealable. At the loaded-window ceiling, a server page is still
 * useful because directional retention evicts from the newer edge; the only inert state is
 * a server claim without a cursor.
 */
export function canRenderOlderSentinel(state: {
  startIndex: number;
  hasEarlierMessages: boolean;
  cursor: string | null;
  /** Retained for call-site compatibility; bidirectional trimming can always make room. */
  atWindowCeiling?: boolean;
}): boolean {
  if (state.startIndex > 0 && !state.atWindowCeiling) return true;
  return state.hasEarlierMessages && Boolean(state.cursor);
}

/**
 * A running session's fresh tail window, merged onto the window the reader scrolled into.
 *
 * The agent's end, a reconnect's resnapshot and the reconciliation net all land a fresh read
 * whose revision moved, so the `revisionUnchanged` keep never fires. The fresh window is the
 * file's tail; when its floor (`freshIds[0]`) sits *inside* the loaded window - strictly below
 * the top - the loaded window's head is older history the reader paid pages for. A wholesale
 * replace erases those pages at every run end, and the scroll-up restarts from the tail forever:
 * "scrolling up many times loads nothing" on a session that keeps working. The merge keeps the
 * head rows (`0..keepPrefix`) and swaps the tail for the fresh window's rows; the history pair
 * stays the reader's, because the cursor row lives in the kept head.
 *
 * `null` means "replace": the fresh floor is not inside the loaded window (there is no
 * demonstrated shared prefix), the loaded window is empty, or both windows start at the same row
 * (there is nothing above to keep). This also works across a branch change: rows before a fresh
 * floor found inside the loaded window are the shared trunk; only the abandoned tail is replaced.
 */
export function planLoadedWindowMerge(
  loadedIds: string[],
  freshIds: string[],
): { keepPrefix: number } | null {
  if (loadedIds.length === 0 || freshIds.length === 0) return null;
  const keepPrefix = loadedIds.indexOf(freshIds[0]);
  if (keepPrefix <= 0) return null;
  return { keepPrefix };
}


/**
 * True when the window on screen is **ahead** of the freshly read one, so applying the read
 * would erase live rows the file has not reached.
 *
 * A mid-run read is a snapshot of the file at request time. A steered prompt claimed from the
 * tray puts a row on screen before the file carries it (the injection happens at the next tool
 * boundary), and the stream's delivered copy names an entry the read's snapshot never saw. The
 * tail swap and the wholesale replace below both cut from the page's tail down to the snapshot,
 * which deletes exactly the rows the page earned after the read began — the report "the session
 * took my steer and the conversation shows nothing until I reload".
 *
 * The page is ahead when the fresh read's newest visible row overlaps a contiguous suffix
 * of the retained window, and the retained window has addressed rows or an unaddressed optimistic
 * slot after it. Requiring overlap prevents an unrelated branch with different IDs from being
 * mistaken for a stale read. A leaf jump whose live tail legitimately leaves the window goes
 * through the leaf-scoped read, not through this rule.
 */
export function liveTailAheadOfRead(
  loadedIds: string[],
  freshIds: string[],
  hasLaterMessages = false,
): boolean {
  if (loadedIds.length === 0 || freshIds.length === 0) return false;

  // The fresh page may start before the currently retained window (the reader has already
  // paged/trimmed older rows). Its newest visible row must still overlap the retained window,
  // and the shared suffix from that row backward must be contiguous on both sides. A missing
  // tail ID or a single unrelated overlap is not enough to prove that this is the same branch.
  const freshTailIndex = freshIds.length - 1;
  const loadedTailIndex = loadedIds.lastIndexOf(freshIds[freshTailIndex]);
  if (loadedTailIndex < 0) return false;
  let freshIndex = freshTailIndex;
  let loadedIndex = loadedTailIndex;
  let overlap = 0;
  while (freshIndex >= 0 && loadedIndex >= 0 && freshIds[freshIndex] === loadedIds[loadedIndex]) {
    overlap += 1;
    freshIndex -= 1;
    loadedIndex -= 1;
  }
  const retainedForwardGap = hasLaterMessages
    && loadedTailIndex === loadedIds.length - 1
    && loadedTailIndex > 0;
  // A forward gap plus an exact live-tail overlap is sufficient even when the fresh read
  // contains only one visible row (for example, a short tail after a very long trimmed gap).
  // Without that explicit gap claim, retain the stricter two-row proof against false matches.
  if (overlap < (retainedForwardGap ? 1 : 2)) return false;

  // The retained window has addressed rows after the fresh read's tail, or an unaddressed
  // optimistic/live row occupies the final slot while stream alignment is still pending.
  const hasAddressedSuffix = loadedIds.slice(loadedTailIndex + 1).some((id) => id.length > 0);
  const hasUnaddressedTail = loadedTailIndex < loadedIds.length - 1
    && loadedIds[loadedIds.length - 1] === "";
  if (hasAddressedSuffix || hasUnaddressedTail) return true;

  // The reader may have trimmed the newer edge, then received live rows beyond that gap.
  // A fresh tail read can overlap the live suffix while containing the missing middle rows.
  // Keep the current bounded window and its forward cursor in this case; the next forward-page
  // request fills the gap and is inserted at its retained boundary.
  return retainedForwardGap;
}

/**
 * A full-session read can finish with the leaf it started on after a persisted live message has
 * already advanced the active leaf. Treat that response as a lagging snapshot only when the
 * request began on the returned leaf (or before the first leaf was resolved) and the retained
 * rows prove a contiguous live suffix. A request that began on another leaf is a real branch
 * change, not a stale-read race.
 */
export function isLaggingLiveBranchRead(input: {
  requestBranchToken: string | null;
  currentBranchToken: string | null;
  responseBranchToken: string;
  loadedIds: string[];
  freshIds: string[];
  /** The retained window has rows beyond its visible tail because newer history was trimmed. */
  hasLaterMessages?: boolean;
}): boolean {
  return (input.requestBranchToken === null || input.requestBranchToken === input.responseBranchToken)
    && input.currentBranchToken !== input.responseBranchToken
    && liveTailAheadOfRead(input.loadedIds, input.freshIds, input.hasLaterMessages === true);
}
