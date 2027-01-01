export const VISIBLE_PAGE_SIZE = 50;

/**
 * The whole-turn tail the first-paint read of a cold-opened session asks for.
 *
 * A cold open used to paint only when the standard 50-row read finished.
 * `wholeTurns` grows a 50-row tail to whole turns, and on a tool-heavy session
 * that window measured 289 rows / 502 KB (measured over an 18.1 MB session;
 * tail=12 answers 26 rows / 41 KB). A phone pays that window in transfer over
 * the network, in JSON parse + normalize, and in rendering ~290 message rows -
 * the 5 to 10 seconds of "Loading session...". The open effect asks the first
 * read for this small tail, paints, and the authoritative forced read follows
 * with the full window - the same two-stage shape as the snapshot fast path.
 */
export const FIRST_PAINT_TAIL_TURNS = 12;

export const CHAT_SCROLL_TAIL_TOLERANCE = 8;

export function getVisibleRenderWindow(totalCount: number, visibleCount: number): {
  startIndex: number;
  hasMore: boolean;
} {
  const requested = Math.min(Math.max(visibleCount, 0), Math.max(totalCount, 0));
  // A window shows at least one row. `visibleCount: 0` is not "show nothing": it is the transcript
  // painted as an empty area, and the older-history row cannot rescue it — that row promises rows
  // from *above* the window, not the rows the window already holds.
  const clampedVisibleCount = totalCount > 0 ? Math.max(requested, 1) : 0;
  const startIndex = Math.max(0, totalCount - clampedVisibleCount);
  return { startIndex, hasMore: startIndex > 0 };
}

export function getNextVisibleCount(currentVisibleCount: number, pageSize = VISIBLE_PAGE_SIZE): number {
  return currentVisibleCount + pageSize;
}
/**
 * How soon a "load earlier" cursor that made no progress can be asked again.
 *
 * A cursor is asked once, so a page that failed (a network error, a dev-server
 * restart, a request a concurrent reload made stale) leaves the cursor exactly
 * where it was and the reader's next scroll-up is answered by an instant return.
 * The latch has to expire: the reader's scroll is the ask, and a cooldown only
 * keeps a sentinel that stays in view from hammering one dead cursor.
 */
export const OLDER_PAGE_RETRY_MS = 1200;

/**
 * The most history one chat page holds *by default*. The rendered window follows
 * the loaded count (a prepend must land inside the window the reader is scrolling
 * in), so the loaded count is what the tab keeps: rows, their DOM, their
 * highlighted code. A five-year session is thousands of entries.
 *
 * Phase 6 made this a real bound and not only a pagination hint: the loaded
 * window **slides**. Past the cap, the rows that fall off the head are dropped
 * from React state and the history cursor moves with them, so "load earlier"
 * keeps working (the rows come back from the server on demand) while the page
 * never holds more than the window it renders plus `LOADED_WINDOW_SLACK`.
 *
 * The cap follows an explicit navigation: jumping to a row the reader searched
 * for loads the rows that contain it, up to `MAX_NAVIGATED_LOADED_MESSAGES`.
 * `trimLoadedWindow` is the policy; `lib/chat-lazy-load.test.mjs` pins it.
 */
export const MAX_LOADED_MESSAGES = 600;

/** Rows kept behind the rendered window, so scrolling down needs no refetch. */
export const LOADED_WINDOW_SLACK = 120;

/** The most rows one explicit navigation (a search jump, a scroll restore) loads. */
export const MAX_NAVIGATED_LOADED_MESSAGES = 2_400;

/**
 * How many rows a page may keep loaded: what it renders plus slack, at least
 * `max`, never past the navigation bound. A cap that follows the window is the
 * only kind that cannot evict a row the reader is looking at.
 */
export function loadedWindowCap(
  visibleCount: number,
  max = MAX_LOADED_MESSAGES,
  navigated = MAX_NAVIGATED_LOADED_MESSAGES,
): number {
  const floor = Math.max(max, 0);
  const windowed = Math.max(0, visibleCount) + LOADED_WINDOW_SLACK;
  return Math.min(Math.max(floor, windowed), Math.max(floor, navigated));
}

/**
 * What one pass of the retention policy left behind. */
export interface LoadedWindow<T> {
  messages: T[];
  entryIds: string[];
  /** Rows evicted from the navigation-opposite edge; 0 when the window still fits. */
  evicted: number;
  /**
   * The oldest row this page has ever fetched, kept across eviction: a **watermark**.
   *
   * It is *not* a cursor the client may fetch from. `before=<entry>` asks for the ancestors
   * strictly before that entry, so once eviction has dropped the rows sitting between the
   * watermark and the kept head, fetching from the watermark skips them: that span of history
   * can never be asked for again, and the server answers `hasMore: false` at the true start of
   * the branch. "The earliest turns and the first prompt never load, and scrolling up many
   * times does nothing" is that pair seen from the chat. Publish
   * {@link keptOldestEntryId} to the reader's row instead.
   */
  oldestEntryId: string | null;
  /**
   * The oldest row the window **holds** after eviction: the cursor the client publishes.
   *
   * It names a row that is on the page, so the sentinel's next fetch reaches every row the
   * trim dropped — a page the reader scrolled up for can be dropped and fetched back, never
   * skipped over.
   */
  keptOldestEntryId: string | null;
}

/**
 * How many rows of a page that just landed the rendered window takes.
 *
 * The reader scrolled up for these rows, so an ordinary page is rendered whole: the retention
 * policy evicts from the head, and after a prepend the head *is* the page that arrived, so a
 * window that grows later (a later commit) watches the trim drop the page it fetched. That was
 * the report "the earliest turns and the first prompt never load, it jitters, nothing arrives".
 *
 * A page whose payload is over the window's byte budget lands only the rows that fit. The byte
 * bound is the whole point of `LOADED_WINDOW_MAX_BYTES` — image-bearing sessions put 23 MB in 588
 * rows — and the byte trim's floor is the rendered window, so rendering such a page whole would
 * turn that budget into a rule that never fires. The rows that do not fit stay fetchable: the
 * published cursor names the retained head, so the sentinel's next ask reaches them.
 */
export function landedRowsToRender(
  rows: number,
  pageBytes: number,
  maxBytes = LOADED_WINDOW_MAX_BYTES,
  floor = VISIBLE_PAGE_SIZE,
): number {
  if (rows <= 0) return 0;
  if (pageBytes <= 0 || pageBytes <= maxBytes) return rows;
  const fits = Math.floor((rows * maxBytes) / pageBytes);
  return Math.max(Math.min(rows, floor), Math.min(rows, fits));
}

/**
 * The oldest row a window holds, skipping the slots the live-append path pads.
 *
 * A published cursor must name a row that is on the page, and `entryIds[0]` is the empty
 * string for a row the live append created before its entry id arrived.
 */
export function oldestRetainedEntryId(entryIds: readonly (string | null | undefined)[]): string | null {
  for (const id of entryIds) {
    if (typeof id === "string" && id) return id;
  }
  return null;
}

/** The newest addressed row, skipping optimistic live-append slots. */
export function newestRetainedEntryId(entryIds: readonly (string | null | undefined)[]): string | null {
  for (let index = entryIds.length - 1; index >= 0; index -= 1) {
    const id = entryIds[index];
    if (typeof id === "string" && id) return id;
  }
  return null;
}

/**
 * The loaded-window retention policy (Phase 6).
 *
 * The default direction evicts from the head so the rendered tail and streaming end survive.
 * Older-page navigation reverses that direction and evicts from the newer edge, preserving the
 * page the reader just reached. Rows named by `keepEntryIds` (a viewport anchor or search
 * target) are protected, so retention cannot evict the row a navigation is attached to.
 *
 * A row that leaves the window is not lost: the session file is the store, the
 * history cursor names where to fetch from, and the sentinel keeps offering the
 * page. This is a window, not a ring buffer of the visible part: nothing is
 * dropped that the page is rendering.
 */
export function trimLoadedWindow<T>(
  messages: readonly T[],
  entryIds: readonly string[],
  options: {
    visibleCount: number;
    max?: number;
    navigated?: number;
    keepEntryIds?: Iterable<string>;
    direction?: "older" | "newer";
  },
): LoadedWindow<T> {
  const cap = loadedWindowCap(options.visibleCount, options.max, options.navigated);
  const kept = [...messages];
  const keptIds = [...entryIds];
  // The watermark is the oldest entry this page has asked the server for; the published
  // cursor is the oldest entry that survives the trim. The two are reported apart because
  // only the second can be fetched from — see `LoadedWindow`.
  const fetchedOldestEntryId = entryIds.length ? entryIds[0] : null;
  if (kept.length !== keptIds.length) {
    return { messages: kept, entryIds: keptIds, evicted: 0, oldestEntryId: fetchedOldestEntryId, keptOldestEntryId: oldestRetainedEntryId(keptIds) };
  }
  let evict = Math.max(0, kept.length - cap);
  const direction = options.direction ?? "newer";
  if (evict > 0) {
    const keep = options.keepEntryIds ? new Set(options.keepEntryIds) : null;
    if (keep && keep.size > 0) {
      if (direction === "newer") {
        for (let index = 0; index < keptIds.length; index += 1) {
          if (keptIds[index] && keep.has(keptIds[index])) { evict = Math.min(evict, index); break; }
        }
      } else {
        for (let index = keptIds.length - 1; index >= 0; index -= 1) {
          if (keptIds[index] && keep.has(keptIds[index])) { evict = Math.min(evict, keptIds.length - index - 1); break; }
        }
      }
    }
  }
  if (evict > 0) {
    if (direction === "newer") {
      kept.splice(0, evict);
      keptIds.splice(0, evict);
    } else {
      kept.splice(kept.length - evict, evict);
      keptIds.splice(keptIds.length - evict, evict);
    }
  }
  return {
    messages: kept, entryIds: keptIds, evicted: evict,
    oldestEntryId: fetchedOldestEntryId, keptOldestEntryId: oldestRetainedEntryId(keptIds),
  };
}

// ------------------------------------------------------------------ the payload budget
//
// The count cap is not the whole rule, and the session files say so. Measured over 604
// real session files (164,986 messages, 831 MB of payload): the newest-600-messages window
// is 1.5 MB at the median, 4.7 MB at p90 and 21 MB at p99, and the newest-2400 window a
// search jump can load reaches 23 MB. Across the sessions where the count cap binds, the
// bytes per message spread from 10.7 KB to 40.9 KB — 3.8× — so "600 rows" is not a fixed
// amount of anything.
//
// What carries the bytes is not the tool output the cap was feared for. Of every message
// on disk, 59.7 % of the payload is base64 image blocks (median 113 KB, max 4.56 MB each);
// text is 18.6 %, thinking 11.7 %, tool calls 10.0 %. Text is intrinsically bounded — the
// biggest single toolResult of text on this machine is 105 KB, and no message on disk is
// over 500 KB of text — while the three sessions whose 600-row window is over 20 MB are
// 92–98 % images. A screenshot pasted into a prompt, or read off the screen by a tool, is
// the megabyte-per-message case, and it is exactly what the row count cannot see: a
// 588-message session of screenshots sits **under** the 600 cap and puts 23 MB of base64
// in React state, in the DOM, and through every re-render.

/**
 * The payload one loaded window may hold, in estimated bytes.
 *
 * 6 MB is the count cap's own p90 with room, so ordinary sessions never feel it: the count
 * cap binds on 72 of the 604 files, and a 5 MB byte budget reproduces today's window on 66
 * of those 72 (8 MB on 68) while clipping the image-heavy tail the rows say nothing about.
 * A 20 MB budget would be a rule that never fires — 3 files in 604 exceed it.
 */
export const LOADED_WINDOW_MAX_BYTES = 6 * 1024 * 1024;

/**
 * The payload an explicit navigation may load: twice the steady budget.
 *
 * A search jump asks for the rows that contain the row the reader clicked, up to
 * `MAX_NAVIGATED_LOADED_MESSAGES` of them, and it is a deliberate act whose rows come back
 * from the session file. Measured, the newest-2400 window is 4.1 MB at the median and 11 MB
 * at p90, so a budget that did not rise for a navigation would evict the rows the jump
 * loaded and turn the search into a fetch loop.
 */
export const LOADED_WINDOW_NAVIGATED_MAX_BYTES = 12 * 1024 * 1024;

/**
 * How far the payload estimator walks a value, in nodes.
 *
 * A bound, not a guess: the estimator runs as messages arrive, and a streamed tool call's
 * `input` grows while it streams. Walking the whole structure of a five-megabyte argument
 * object on every event is quadratic in the message and shows up as a UI that stutters
 * while a big write runs. Strings are counted whole in one node — the bytes the page holds
 * are the strings — and a structure deeper than the budget is counted to the budget: it
 * under-counts the rare deep object and never blocks a frame.
 */
export const PAYLOAD_ESTIMATE_NODE_BUDGET = 400;

/**
 * How much of a string is read to decide how wide it is, in characters.
 *
 * One character over U+00FF makes the whole string two-byte, so the answer only has to be
 * found, not counted, and the scan stays bounded: a 40 MB tool result is not walked
 * character by character on every streamed event.
 */
const PAYLOAD_STRING_WIDE_WINDOW = 4_096;

/**
 * The bytes one string of a loaded row costs, in this budget's own unit.
 *
 * `LOADED_WINDOW_MAX_BYTES` was measured over session files (164,986 messages, 831 MB of
 * payload; the newest-600 window 1.5 MB at the median, 4.7 MB at p90), so its unit is the
 * message's text: one byte per character for a string the engine keeps one byte wide, two
 * for a string carrying a character over U+00FF.
 *
 * It is deliberately **not** `lib/byte-estimate.ts`, which answers a different question.
 * That estimator bounds the runtime's heap and charges every string longer than its 4096
 * character sample window the wide representation, whatever the sample found
 * (`v8StringBytes`, byte-estimate.ts:94-101 — "over-counting a 40 MB ASCII string by two
 * is bounded and cheap"). For a frame ceiling that is the right direction; used as this
 * budget's unit it doubles every text-heavy window, so the 6 MB cap holds half the history
 * the measurement sized it for. Measured on `01a28610-673b-729c-9e31-7cade8f2bed4`
 * (1,200 entries, 5 MB): a 5,000 character reply estimated as 10,000 bytes, and the loaded
 * window hit its byte ceiling around row 750 of 1,200 — the reader's scroll stopped at a
 * compaction with 204 rows of real history behind it.
 */
function payloadStringBytes(value: string): number {
  const length = value.length;
  const window = Math.min(length, PAYLOAD_STRING_WIDE_WINDOW);
  const starts = length <= window
    ? [0]
    : [0, Math.floor((length - window) / 2), length - window];
  for (const start of starts) {
    const end = Math.min(length, start + window);
    for (let index = start; index < end; index += 1) {
      if (value.charCodeAt(index) > 0xff) return length * 2;
    }
  }
  return length;
}

interface WalkBudget {
  nodes: number;
  sampledLeafBytes: number;
  sampledLeaves: number;
  pending: number;
}

/**
 * The walk behind `estimateMessageBytes`: linear in the value, bounded in the nodes.
 *
 * Every visited value spends one node of `PAYLOAD_ESTIMATE_NODE_BUDGET`; strings cost
 * `payloadStringBytes`. A wide array's unread tail is priced at the mean of the bounded leaf
 * sample, while an object with unread properties is conservatively under-counted. This bounds
 * per-event work without making a large flat array disappear from the retained-byte estimate.
 */
function walkPayload(value: unknown, budget: WalkBudget): number {
  // Every visited value spends budget, including primitive leaves. Spending only on containers
  // left wide arrays/objects effectively unbounded: a million short strings still meant a million
  // iterations and string reads on every streamed event.
  if (budget.nodes <= 0) {
    budget.pending += 1;
    return 0;
  }
  budget.nodes -= 1;
  if (value === null || value === undefined) {
    budget.sampledLeafBytes += 8;
    budget.sampledLeaves += 1;
    return 8;
  }
  if (typeof value === "string") {
    const bytes = payloadStringBytes(value);
    budget.sampledLeafBytes += bytes;
    budget.sampledLeaves += 1;
    return bytes;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    budget.sampledLeafBytes += 8;
    budget.sampledLeaves += 1;
    return 8;
  }
  if (Array.isArray(value)) {
    let total = 0;
    let index = 0;
    for (const item of value) {
      if (budget.nodes <= 0) {
        // Array length is known without walking the unread tail. Price the remaining items at
        // the mean of the bounded sample instead of making the cost of this estimator O(n).
        budget.pending += value.length - index;
        break;
      }
      total += walkPayload(item, budget);
      index += 1;
    }
    return total;
  }
  if (typeof value === "object") {
    let total = 0;
    for (const key in value as Record<string, unknown>) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      if (budget.nodes <= 0) {
        // We cannot know the remaining property count without enumerating the object; account
        // for at least one unread branch and keep the walk bounded.
        budget.pending += 1;
        break;
      }
      total += payloadStringBytes(key) + walkPayload((value as Record<string, unknown>)[key], budget);
    }
    return total;
  }
  budget.sampledLeafBytes += 8;
  budget.sampledLeaves += 1;
  return 8;
}

/**
 * A message's payload, estimated by walking the shapes the app renders.
 *
 * An image counts its base64 whole, because that string is what the page holds: the row
 * renders it as the image's data, and the string lives in the message object for as long
 * as the row is loaded. A deep tool argument counts to the node budget, and the difference
 * is noise next to a screenshot.
 */
export function estimateMessageBytes(message: unknown): number {
  const budget: WalkBudget = {
    nodes: PAYLOAD_ESTIMATE_NODE_BUDGET,
    sampledLeafBytes: 0,
    sampledLeaves: 0,
    pending: 0,
  };
  const measured = walkPayload(message, budget);
  const estimatedUnread = budget.pending > 0 && budget.sampledLeaves > 0
    ? Math.ceil((budget.sampledLeafBytes / budget.sampledLeaves) * budget.pending)
    : 0;
  return measured + estimatedUnread;
}

/**
 * A payload estimator that never walks a message twice.
 *
 * The window is re-measured whenever the row list changes, which is every streamed event,
 * while 599 of its rows are objects that have not moved. Keyed by object identity, the
 * estimate is paid once per message version and the whole window is a walk of map lookups.
 */
export function createPayloadEstimator(): (message: unknown) => number {
  const cache = new WeakMap<object, number>();
  return (message) => {
    if (message === null || typeof message !== "object") return estimateMessageBytes(message);
    const known = cache.get(message);
    if (known !== undefined) return known;
    const bytes = estimateMessageBytes(message);
    cache.set(message, bytes);
    return bytes;
  };
}

/**
 * The byte budget for the window the page is rendering.
 *
 * `navigated` raises it while an explicit navigation is in flight, for the same reason
 * `loadedWindowCap` raises the row cap: the rows the reader jumped to must survive the
 * jump.
 */
export function loadedWindowByteCap(
  navigated = false,
  max = LOADED_WINDOW_MAX_BYTES,
  navigatedMax = LOADED_WINDOW_NAVIGATED_MAX_BYTES,
): number {
  return navigated ? navigatedMax : max;
}

/**
 * The payload half of the retention policy: the same sliding window, bounded in bytes.
 *
 * Eviction follows the requested direction, exactly as `trimLoadedWindow` does: newer/live
 * navigation evicts from the head; older navigation evicts from the tail. Three floors stop
 * the byte budget becoming a way to evict what is on screen:
 *
 *  - the row floor: never fewer than `visibleCount + LOADED_WINDOW_SLACK` rows, so a page
 *    of a hundred 100 KB screenshots still shows the page the reader is looking at;
 *  - the protected rows: an anchor the viewport is attached to, a search target, are the
 *    eviction's stop line, as they are for the count policy;
 *  - the published cursor: `keptOldestEntryId` is the oldest row that survives, so the
 *    sentinel's next fetch reaches the rows this trim dropped. `oldestEntryId` stays the
 *    fetch watermark, and is not fetchable from once a trim has taken rows.
 *
 * A row that leaves is not lost: the session file is the store, and the sentinel keeps
 * offering the page.
 */
export function trimLoadedWindowByBytes<T>(
  messages: readonly T[],
  entryIds: readonly string[],
  bytesOf: (message: T) => number,
  options: {
    visibleCount: number;
    bytes?: number;
    keepEntryIds?: Iterable<string>;
    slack?: number;
    direction?: "older" | "newer";
  },
): LoadedWindow<T> & { bytes: number; over: boolean } {
  const cap = options.bytes ?? LOADED_WINDOW_MAX_BYTES;
  const slack = options.slack ?? LOADED_WINDOW_SLACK;
  const kept = [...messages];
  const keptIds = [...entryIds];
  const fetchedOldestEntryId = entryIds.length ? entryIds[0] : null;
  const bytes = kept.map(bytesOf);
  let total = bytes.reduce((sum, value) => sum + value, 0);
  if (kept.length !== keptIds.length) {
    return { messages: kept, entryIds: keptIds, evicted: 0, oldestEntryId: fetchedOldestEntryId, keptOldestEntryId: oldestRetainedEntryId(keptIds), bytes: total, over: true };
  }
  if (total <= cap) {
    return {
      messages: kept, entryIds: keptIds, evicted: 0,
      oldestEntryId: fetchedOldestEntryId, keptOldestEntryId: oldestRetainedEntryId(keptIds),
      bytes: total, over: false,
    };
  }

  // The floor is the rendered window plus the slack, in rows: the byte budget may never
  // empty the page the reader is looking at, however heavy those rows are.
  const floor = Math.max(0, Math.max(0, options.visibleCount) + slack);
  const rowLimit = Math.max(0, kept.length - floor);
  const keep = options.keepEntryIds ? new Set(options.keepEntryIds) : null;
  let evict = 0;
  const direction = options.direction ?? "newer";
  while (total > cap && evict < rowLimit) {
    const index = direction === "newer" ? evict : kept.length - evict - 1;
    // A protected row is the stop line: the eviction that would take it is the eviction
    // that pulls a navigation out from under the reader.
    if (keep && keptIds[index] && keep.has(keptIds[index])) break;
    total -= bytes[index];
    evict += 1;
  }
  if (evict <= 0) {
    return {
      messages: kept, entryIds: keptIds, evicted: 0,
      oldestEntryId: fetchedOldestEntryId, keptOldestEntryId: oldestRetainedEntryId(keptIds),
      bytes: total, over: total > cap,
    };
  }
  if (direction === "newer") { kept.splice(0, evict); keptIds.splice(0, evict); }
  else { kept.splice(kept.length - evict, evict); keptIds.splice(keptIds.length - evict, evict); }
  return {
    messages: kept, entryIds: keptIds, evicted: evict,
    oldestEntryId: fetchedOldestEntryId, keptOldestEntryId: oldestRetainedEntryId(keptIds),
    bytes: total, over: total > cap,
  };
}

/**
 * Whether "load earlier" is still offered after a page lands.
 *
 * Since Phase 6 the loaded window slides (rows past the cap are evicted and the
 * cursor moves with them), so the cap does not end the reader's reach: the
 * sentinel stays while the server has more. Kept as a named rule because the
 * page's sentinel is the affordance, and a spinner at the top of a list that
 * never moves is the failure this function exists to prevent.
 */
export function hasEarlierAfterPrepend(
  loadedCount: number,
  serverHasMore: boolean,
  max = MAX_LOADED_MESSAGES,
): boolean {
  void max;
  void loadedCount;
  return serverHasMore;
}

/**
 * How long a prepend keeps re-attaching the viewport to its anchor row. Sized to
 * outlast what grows the content *above* after the page lands: the highlight queue
 * hands a long reply to Prism, an image reports its intrinsic size, a Mermaid block
 * renders. Measured live, a 600 ms window left a 90px drift on a page whose content
 * grew around the second mark.
 */
export const CHAT_SCROLL_ANCHOR_WINDOW_MS = 1500;

/** One rendered message row, measured against the scroller's own box. */
export interface ChatScrollRow {
  entryId: string;
  /** Distance from the scroller's top edge to the row's top. */
  top: number;
  bottom: number;
}

/**
 * The row the viewport is standing on: the first row with a visible part, kept
 * with its distance from the top edge.
 *
 * A prepend pushes rows down, so the position worth preserving is a row's
 * distance, not a scroll offset. `scrollHeight - scrollTop` (the distance
 * restore below) is only exact while the content above is final: a prepended
 * page arrives before deferred code highlighting, images, and a Mermaid render
 * have grown it, and each of those moves the viewport again.
 */
export function pickScrollAnchor(
  rows: readonly ChatScrollRow[],
  viewportHeight: number,
  tolerance = 2,
): { entryId: string; top: number } | null {
  for (const row of rows) {
    if (row.bottom > tolerance && row.top < viewportHeight - tolerance) {
      return { entryId: row.entryId, top: row.top };
    }
  }
  return null;
}

/**
 * The scrollTop that puts the anchored row back at the distance it had from the
 * top edge.
 *
 * The sign is the prepend: with `scrollTop` untouched, prepending content above
 * the anchor pushes its viewport-relative top down by exactly the prepended
 * height, so the offset has to grow by that same amount. `scrollTop + saved -
 * now` (the sign this first shipped with) asks for a negative scroll on the
 * common case — the user at the top of the window, the first row as the anchor —
 * gets clamped to 0, and the viewport shows the oldest loaded page instead of
 * the row they were reading. Clamped into the scroller, because content is still
 * arriving when the re-attach runs.
 */
export function scrollTopForAnchor(
  scrollTop: number,
  anchorTopNow: number,
  anchorTopSaved: number,
  scrollHeight: number,
  clientHeight: number,
): number {
  const max = Math.max(0, scrollHeight - clientHeight);
  return Math.max(0, Math.min(max, scrollTop + (anchorTopNow - anchorTopSaved)));
}

export function captureScrollDistance(scrollHeight: number, scrollTop: number): number {
  return scrollHeight - scrollTop;
}

export function restoreScrollTop(scrollHeight: number, savedDistance: number): number {
  return Math.max(0, scrollHeight - savedDistance);
}

export function isScrollAtTail(
  scrollTop: number,
  clientHeight: number,
  scrollHeight: number,
  tolerance = CHAT_SCROLL_TAIL_TOLERANCE,
): boolean {
  return scrollTop + clientHeight >= scrollHeight - tolerance;
}

/**
 * Whether the live stream follows the tail for the current viewport.
 *
 * Attached is the tail and only the tail (`CHAT_SCROLL_TAIL_TOLERANCE`): a view
 * at the tail stays attached through the stream's growth, a scroll up detaches,
 * and a detached view is never reclaimed by downward movement. The 96 px
 * downward-reattach window this shipped with yanked a reader who scrolled near
 * the bottom mid-run the last stretch to the bottom — a snap on desktop, a slow
 * glide on mobile, both a surprise. The scroll-to-latest button is the explicit
 * way back; the reader's own scroll to the tail re-attaches through the
 * at-tail check above.
 */
export function getLiveFollowAttached(
  wasAttached: boolean,
  previousScrollTop: number,
  scrollTop: number,
  clientHeight: number,
  scrollHeight: number,
): boolean {
  if (isScrollAtTail(scrollTop, clientHeight, scrollHeight)) return true;
  if (scrollTop < previousScrollTop) return false;
  return wasAttached;
}

export function shouldShowScrollToLatest(
  scrollTop: number,
  clientHeight: number,
  scrollHeight: number,
  tolerance = CHAT_SCROLL_TAIL_TOLERANCE,
): boolean {
  if (scrollHeight <= clientHeight) return false;
  return !isScrollAtTail(scrollTop, clientHeight, scrollHeight, tolerance);
}

export function getPromptAnchorSpacerHeight(
  targetTop: number,
  contentEnd: number,
  clientHeight: number,
  composerInset = 0,
): number {
  const clampedTargetTop = Math.max(0, targetTop);
  if (clampedTargetTop === 0) return 0;

  return Math.max(0, Math.ceil(
    // The separate composer spacer already contributes to scrollHeight.
    clampedTargetTop + clientHeight - Math.max(0, contentEnd) - Math.max(0, composerInset),
  ));
}
