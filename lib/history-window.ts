/**
 * A bounded, bidirectional transcript window.
 *
 * The reader's navigation direction determines which edge is disposable:
 * while paging older history, retain the older edge and evict the newest rows;
 * while paging newer history, retain the newest edge and evict the oldest rows.
 * The opposite edge is exposed as a cursor so the discarded range can be fetched
 * again when the reader reverses direction.
 *
 * Cursors always name retained rows. A server request with `before` or `after`
 * must therefore exclude that boundary row to avoid duplicates.
 */
export type HistoryWindowDirection = "older" | "newer";

export interface BoundedHistoryWindow<T> {
  messages: T[];
  entryIds: string[];
  beforeCursor: string | null;
  afterCursor: string | null;
  evictedFromHead: number;
  evictedFromTail: number;
  overCapacity: boolean;
}

export function trimBidirectionalHistoryWindow<T>(
  messages: readonly T[],
  entryIds: readonly string[],
  options: {
    maxRows: number;
    direction: HistoryWindowDirection;
    anchorEntryId?: string | null;
  },
): BoundedHistoryWindow<T> {
  const rows = [...messages];
  const ids = [...entryIds];
  const maxRows = Math.max(0, Math.floor(options.maxRows));

  if (rows.length !== ids.length || rows.length <= maxRows) {
    return {
      messages: rows,
      entryIds: ids,
      beforeCursor: firstAddressed(ids),
      afterCursor: lastAddressed(ids),
      evictedFromHead: 0,
      evictedFromTail: 0,
      overCapacity: rows.length !== ids.length || rows.length > maxRows,
    };
  }

  const overflow = rows.length - maxRows;
  const anchorIndex = options.anchorEntryId
    ? ids.indexOf(options.anchorEntryId)
    : -1;

  let evictHead = 0;
  let evictTail = 0;
  if (options.direction === "older") {
    // Keep the older page and discard from the newer edge. Never discard the
    // viewport anchor; if it lies in the requested eviction range, retain the
    // excess temporarily rather than moving the reader's anchor out from under it.
    evictTail = anchorIndex >= 0
      ? Math.min(overflow, Math.max(0, rows.length - anchorIndex - 1))
      : overflow;
  } else {
    // Keep the newer page and discard from the older edge.
    evictHead = anchorIndex >= 0
      ? Math.min(overflow, anchorIndex)
      : overflow;
  }

  if (evictHead > 0) {
    rows.splice(0, evictHead);
    ids.splice(0, evictHead);
  }
  if (evictTail > 0) {
    rows.splice(rows.length - evictTail, evictTail);
    ids.splice(ids.length - evictTail, evictTail);
  }

  return {
    messages: rows,
    entryIds: ids,
    beforeCursor: firstAddressed(ids),
    afterCursor: lastAddressed(ids),
    evictedFromHead: evictHead,
    evictedFromTail: evictTail,
    overCapacity: rows.length > maxRows,
  };
}

function firstAddressed(ids: readonly string[]): string | null {
  return ids.find((id) => typeof id === "string" && id.length > 0) ?? null;
}

function lastAddressed(ids: readonly string[]): string | null {
  for (let index = ids.length - 1; index >= 0; index -= 1) {
    if (typeof ids[index] === "string" && ids[index]) return ids[index];
  }
  return null;
}
