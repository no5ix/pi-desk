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
 * with an owner and an age, so a reader's click can take the row back from a request that
 * stopped answering.
 */

import { MAX_NAVIGATED_LOADED_MESSAGES, OLDER_PAGE_RETRY_MS } from "./chat-lazy-load.ts";

/**
 * How long a paging right may be held before a reader's click takes it over.
 *
 * The release lives in the settlement of the request, and the request goes through
 * `fetchWithRetry` (6 s, retried at 10 s). A lock that outlives the retry's own budget has no
 * live owner worth respecting: the reader is standing on the row, and a lock that cannot be
 * reclaimed is the "scroll up many times, nothing happens" report. Eight seconds is the retry
 * budget plus the transport's own slack.
 */
export const OLDER_PAGE_LOCK_STALE_MS = 8_000;

/** Consecutive settles that made no progress before the row stops asking on its own. */
export const OLDER_PAGE_NO_PROGRESS_AUTO_ASKS = 2;

export interface OlderPageLockOwner {
  readonly sessionId: string;
  readonly requestId: number;
  /** The clock reading the hold was stamped with, in the same clock as {@link OlderPageLock.isBusy}. */
  readonly at: number;
}

export interface OlderPageLock {
  /**
   * Take the paging right. `null` when someone else holds it and the hold is fresh: the
   * request owns the row until it settles, or until a `force` ask (a reader's click, an
   * app-driven navigation) finds the hold older than {@link OLDER_PAGE_LOCK_STALE_MS} and
   * takes it. A steal never releases the previous owner's token — `release` is a no-op for a
   * non-owner, so a straggler settlement cannot free a right it does not own.
   */
  claim(sessionId: string, options?: { force?: boolean; now?: number }): OlderPageLockOwner | null;
  /** Release, and only for the current owner. Returns whether this token released. */
  release(owner: OlderPageLockOwner | null | undefined): boolean;
  owner(): OlderPageLockOwner | null;
  /**
   * Is the row owned? A `force` caller (a click) is told "not busy" once the hold is stale, so
   * the click can plan a real ask; the plan then claims and the claim decides.
   */
  isBusy(options?: { force?: boolean; now?: number }): boolean;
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
  return {
    claim(sessionId, options) {
      // One clock per call, from the caller when it has one: the age test compares this call's
      // reading with the reading the hold was stamped with, and mixing `performance.now` (the
      // module default) with the caller's `Date.now` would make every hold look ancient.
      const at = options?.now ?? now();
      if (current && at - current.at < OLDER_PAGE_LOCK_STALE_MS) {
        // A force ask over a *fresh* hold is two asks for the same cursor: the first one is
        // still in flight, and a second prepend of the same page is a duplicated transcript.
        return null;
      }
      current = { sessionId, requestId: ++sequence, at };
      return current;
    },
    release(owner) {
      if (!owner || !current || current !== owner) return false;
      current = null;
      return true;
    },
    owner() {
      return current;
    },
    isBusy(options) {
      if (!current) return false;
      const at = options?.now ?? now();
      return at - current.at < OLDER_PAGE_LOCK_STALE_MS;
    },
    invalidate() {
      current = null;
    },
  };
}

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
  /** The most no-progress settles the row may keep asking about on its own. */
  noProgressBudget?: number;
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
  /** This exact ask was already made inside the cooldown, or the no-progress budget is spent. */
  | { action: "throttled" };

/**
 * What the reader's ask should do.
 *
 * The reveal comes first, and only while it can *do* something: at the window cap growing the
 * window returns the same number, React bails out, the rows above never come down, and a
 * reveal that is a no-op must fall through to the page the server would answer — that fall
 * through is the whole reason this function exists.
 *
 * A cursor of `null` is "done", not a silent return: the caller keeps the row for a click and
 * never claims a request.
 */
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

  if (!state.hasEarlierMessages || !state.cursor) return { action: "done" };

  // The rendered window's ceiling, with nothing hidden above it, is a real end: a page that
  // lands there is the page the retention policy evicts in the same breath, so every ask returns
  // the reader to the row they stand on. Past the ceiling, older rows are reached by a navigation
  // (a search jump loads a window around its own target), never by scrolling forever — and the
  // row must not sit there asking. `canRenderOlderSentinel` refuses to draw it in that state.
  // A window at the ceiling that still holds rows above it keeps the old answer: the ask is not
  // the dead end there, and a page is what the reader has left.
  // The ceiling ends the ask only when the loaded window itself is full: a remembered
  // `visibleCount` at the cap over a fresh tail window (the per-session memory restores the
  // rendered size, the load answers with the tail) still has room for a page, and refusing
  // the ask there left the row hidden and the scroll-up answered by silence until a reload
  // cleared the memory. The retention policy evicts a page only once the loaded count
  // passes the cap, so a loaded window below it keeps what a fetch brings.
  const loadedWindowFull = state.loadedCount === undefined || state.loadedCount >= cap;
  if (state.visibleCount >= cap && state.hiddenRows === 0 && loadedWindowFull) return { action: "done" };

  // A failed/empty page must remain retryable without requiring the reader to click. Use
  // bounded exponential backoff instead of permanently disabling automatic asks after a
  // small number of transient failures. The sentinel may stay visible while the reader is
  // parked at the top, so the cooldown is also the loop's rate limit.
  const retryMs = OLDER_PAGE_RETRY_MS * (2 ** Math.min(Math.max(state.noProgress ?? 0, 0), 3));
  if (!force && state.latch?.token === state.cursor && state.now - state.latch.at < retryMs) {
    return { action: "throttled" };
  }
  return { action: "fetch", cursor: state.cursor };
}

/**
 * The outcome of a settled page, named.
 *
 * `progress` is the only outcome that keeps the ask latched on its cursor: a page that failed,
 * went stale, was aborted, came back empty, or landed on the same cursor left the reader exactly
 * where they were, and their next ask has to be a real request — not an instant return from a
 * latch. A page that landed rows is the one answer that must not be asked twice for one cursor.
 */
export type OlderPageOutcome = "loaded" | "empty" | "stale" | "failed" | "aborted";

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
  if (!landed) return { outcome: "empty", progress: context.oldestEntryId != null && context.oldestEntryId !== askedCursor };
  return { outcome: "loaded", progress: context.oldestEntryId !== askedCursor };
}

/**
 * Whether the row may be on screen.
 *
 * A row over rows this tab already holds is honest on its own: the ask reveals them. A row that
 * promises the server's next page needs the watermark to ask for it with, and a row that has
 * neither is an affordance that answers nothing — the report is "I scroll up many times and
 * nothing loads", and the reader has no way to know the app is not trying.
 */
export function canRenderOlderSentinel(state: {
  startIndex: number;
  hasEarlierMessages: boolean;
  cursor: string | null;
  /**
   * The loaded window is at its ceiling, where a fetch cannot land rows: the caller
   * computes it from the loaded count, not the remembered rendered-window size alone.
   * A `visibleCount` at the cap over a fresh tail window still has room for a page.
   */
  atWindowCeiling?: boolean;
}): boolean {
  if (state.startIndex > 0) return true;
  // Nothing hidden, and a fetch cannot help: an affordance that answers nothing is the failure
  // this function exists to refuse, and it is the reader's own report ("I scroll up many times
  // and nothing loads") that it is asked to prevent.
  if (state.atWindowCeiling) return false;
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
 * `null` means "replace": the fresh floor is not inside the loaded window (a leaf jump, a
 * navigation, a branch switch - the fresh window is the truth), the loaded window is empty, or
 * both windows start at the same row (there is nothing above to keep).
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
 * The page is ahead when its newest addressed row is missing from the read, and — when the
 * read's window ends exactly at that row — when the page carries unaddressed tail slots (`""`
 * from an optimistic send or a claim) on top of it: the file has not moved, the read predates
 * those rows. Once the file moves past the page's addressed tail, the read applies again (its
 * window carries the injected rows), so an unaddressed row can never poison the page's reads.
 * A leaf jump whose live tail legitimately leaves the window goes through the leaf-scoped read,
 * not through this rule.
 */
export function liveTailAheadOfRead(loadedIds: string[], freshIds: string[]): boolean {
  if (loadedIds.length === 0 || freshIds.length === 0) return false;
  const freshLast = freshIds[freshIds.length - 1];
  let realTail: string | null = null;
  for (let i = loadedIds.length - 1; i >= 0; i -= 1) {
    const id = loadedIds[i];
    if (id) {
      realTail = id;
      break;
    }
  }
  if (realTail === null) return false;
  // The page's newest addressed row is beyond this read: the read predates it.
  if (realTail !== freshLast) return !freshIds.includes(realTail);
  // The file has not moved past the page's tail and the page carries unaddressed
  // rows on top of it (a claim, an optimistic send): this read predates them.
  return loadedIds[loadedIds.length - 1] === "";
}
