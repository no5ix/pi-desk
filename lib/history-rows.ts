import type { AgentMessage } from "./types";

export type HistoryRowsUpdate<T> = T[] | ((previous: T[]) => T[]);

export type HistoryRowsState = {
  messages: AgentMessage[];
  entryIds: string[];
  /** Raw transcript cursor before the retained window. */
  olderCursor?: string | null;
  hasOlder?: boolean;
  /** Raw transcript cursor after the retained window. */
  newerCursor?: string | null;
  hasNewer?: boolean;
  /** Last visible row before a retained forward gap (may differ from a raw hidden-entry cursor). */
  newerBoundaryEntryId?: string | null;
  /** Opaque identity of the active transcript branch. */
  branchToken?: string | null;
};

export type HistoryRowsAction =
  | { type: "messages"; update: HistoryRowsUpdate<AgentMessage> }
  | { type: "entryIds"; update: HistoryRowsUpdate<string> }
  | { type: "replace" | "prepend" | "append"; messages: AgentMessage[]; entryIds: string[] }
  | { type: "advance-branch"; branchToken: string }
  | {
      /** Commit a page's rows and every affected pagination boundary in one reducer transition. */
      type: "page";
      direction: "replace" | "older" | "newer";
      messages: AgentMessage[];
      entryIds: string[];
      olderCursor?: string | null;
      hasOlder?: boolean;
      newerCursor?: string | null;
      hasNewer?: boolean;
      branchToken?: string | null;
      /** Raw forward-page cursor; insert after this retained boundary, before any live suffix. */
      afterEntryId?: string | null;
      newerBoundaryEntryId?: string | null;
    };

/**
 * Keep transcript rows, their entry IDs, and the pagination boundaries that address them in one
 * reducer state. A page action commits its row pair and directional cursor metadata atomically;
 * streaming reconciliation retains the one-sided row actions because entry IDs arrive later.
 */
export function historyRowsReducer(state: HistoryRowsState, action: HistoryRowsAction): HistoryRowsState {
  switch (action.type) {
    case "messages":
      return {
        ...state,
        messages: typeof action.update === "function" ? action.update(state.messages) : action.update,
      };
    case "entryIds":
      return {
        ...state,
        entryIds: typeof action.update === "function" ? action.update(state.entryIds) : action.update,
      };
    case "replace":
      return { ...state, messages: action.messages, entryIds: action.entryIds };
    case "prepend":
      return {
        ...state,
        messages: [...action.messages, ...state.messages],
        entryIds: [...action.entryIds, ...state.entryIds],
      };
    case "append":
      return {
        ...state,
        messages: [...state.messages, ...action.messages],
        entryIds: [...state.entryIds, ...action.entryIds],
      };
    case "advance-branch":
      return action.branchToken ? { ...state, branchToken: action.branchToken } : state;
    case "page": {
      // A page is a single transcript transaction: reject malformed row pairs and pages
      // addressed to a branch that is no longer active. The request layer performs the same
      // checks before dispatch, but reducer-level validation closes the final race between
      // response validation and React processing queued updates after a branch switch.
      if (action.messages.length !== action.entryIds.length) return state;
      if (
        action.direction !== "replace"
        && action.branchToken !== undefined
        && state.branchToken != null
        && action.branchToken !== state.branchToken
      ) return state;

      // Availability is meaningful only with an addressable edge. Resolve omitted fields
      // against the current state so a directional update can preserve the opposite edge,
      // while a replacement cannot publish a dead sentinel or an unreachable forward claim.
      const nextOlderCursor = action.olderCursor !== undefined ? action.olderCursor : state.olderCursor;
      const nextHasOlder = action.hasOlder !== undefined ? action.hasOlder : state.hasOlder;
      const nextNewerCursor = action.newerCursor !== undefined ? action.newerCursor : state.newerCursor;
      const nextHasNewer = action.hasNewer !== undefined ? action.hasNewer : state.hasNewer;
      if (nextHasOlder && !nextOlderCursor) return state;
      if (nextHasNewer && !nextNewerCursor) return state;

      // Reconcile against the reducer's current state, not only the request callback's
      // render-time refs. A live append can be queued after the response was deduplicated but
      // before React processes this action; this final check closes that race at commit time.
      const pageRows = action.direction === "replace"
        ? { messages: action.messages, entryIds: action.entryIds }
        : deduplicateHistoryPageRows(action.messages, action.entryIds, state.entryIds);
      const rows = action.direction === "older"
        ? { messages: [...pageRows.messages, ...state.messages], entryIds: [...pageRows.entryIds, ...state.entryIds] }
        : action.direction === "newer"
          ? insertNewerHistoryPageRows(
              pageRows.messages,
              pageRows.entryIds,
              state.messages,
              state.entryIds,
              action.afterEntryId ?? null,
              state.newerBoundaryEntryId ?? null,
            )
          : pageRows;
      const requestedBoundary = action.newerBoundaryEntryId;
      const pageBoundary = action.direction === "newer" && action.hasNewer === true
        ? action.entryIds.slice().reverse().find((id) => id.length > 0 && rows.entryIds.includes(id)) ?? null
        : null;
      const retainedBoundary = requestedBoundary && rows.entryIds.includes(requestedBoundary)
        ? requestedBoundary
        : action.direction === "replace"
          ? nextHasNewer ? [...rows.entryIds].reverse().find((id) => id.length > 0) ?? null : null
          : pageBoundary
            ?? (state.newerBoundaryEntryId && rows.entryIds.includes(state.newerBoundaryEntryId)
              ? state.newerBoundaryEntryId
              : nextHasNewer
                ? [...rows.entryIds].reverse().find((id) => id.length > 0) ?? null
                : null);
      const nextNewerBoundaryEntryId = action.newerBoundaryEntryId !== undefined
        ? retainedBoundary
        : action.direction === "replace"
          ? retainedBoundary
          : action.direction === "newer" && action.hasNewer === true
            ? pageBoundary ?? retainedBoundary
            : action.direction === "newer" && action.hasNewer === false
              ? null
              : nextHasNewer
                ? state.newerBoundaryEntryId && rows.entryIds.includes(state.newerBoundaryEntryId)
                  ? state.newerBoundaryEntryId
                  : [...rows.entryIds].reverse().find((id) => id.length > 0) ?? null
                : null;
      return {
        ...state,
        ...rows,
        ...(action.olderCursor !== undefined ? { olderCursor: action.olderCursor } : {}),
        ...(action.hasOlder !== undefined ? { hasOlder: action.hasOlder } : {}),
        ...(action.newerCursor !== undefined ? { newerCursor: action.newerCursor } : {}),
        ...(action.hasNewer !== undefined ? { hasNewer: action.hasNewer } : {}),
        newerBoundaryEntryId: nextNewerBoundaryEntryId,
        ...(action.branchToken !== undefined ? { branchToken: action.branchToken } : {}),
      };
    }
  }
}

/**
 * Remove page rows already supplied by the live stream or another successful page.
 * Entry IDs remain parallel to messages, and the caller's existing array is not mutated.
 */
export function deduplicateHistoryPageRows(
  messages: AgentMessage[],
  entryIds: string[],
  existingEntryIds: readonly string[],
): { messages: AgentMessage[]; entryIds: string[] } {
  const existing = new Set(existingEntryIds.filter((id) => typeof id === "string" && id.length > 0));
  const uniqueMessages: AgentMessage[] = [];
  const uniqueEntryIds: string[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    const id = entryIds[index] ?? "";
    if (id && existing.has(id)) continue;
    if (id) existing.add(id);
    uniqueMessages.push(messages[index]);
    uniqueEntryIds.push(id);
  }
  return { messages: uniqueMessages, entryIds: uniqueEntryIds };
}

/**
 * Insert a forward page immediately after the cursor that requested it. A live stream may have
 * appended newer rows while the reader was looking at an older retained window; blindly
 * appending the page would put the missing middle of the transcript after that live suffix.
 * Deduplication is still against the whole current window, so overlap rows already delivered by
 * the stream are not rendered twice.
 */
export function insertNewerHistoryPageRows(
  messages: AgentMessage[],
  entryIds: string[],
  existingMessages: AgentMessage[],
  existingEntryIds: string[],
  afterEntryId: string | null,
  fallbackBoundaryEntryId: string | null = null,
): { messages: AgentMessage[]; entryIds: string[] } {
  const unique = deduplicateHistoryPageRows(messages, entryIds, existingEntryIds);
  if (unique.messages.length === 0) return { messages: existingMessages, entryIds: existingEntryIds };
  const pageIds = new Set(entryIds.filter((id) => id.length > 0));
  const boundaryId = afterEntryId && existingEntryIds.includes(afterEntryId)
    ? afterEntryId
    : fallbackBoundaryEntryId;
  const boundaryIndex = boundaryId ? existingEntryIds.lastIndexOf(boundaryId) : -1;
  // A concurrent retention pass may evict the exact boundary after the request starts. If the
  // page overlaps a live row, insert immediately before the first such row rather than placing
  // the missing middle after the live suffix.
  const firstOverlapIndex = boundaryIndex < 0
    ? existingEntryIds.findIndex((id) => id.length > 0 && pageIds.has(id))
    : -1;
  const insertionIndex = boundaryIndex >= 0 ? boundaryIndex + 1 : firstOverlapIndex;
  if (insertionIndex < 0) {
    return {
      messages: [...existingMessages, ...unique.messages],
      entryIds: [...existingEntryIds, ...unique.entryIds],
    };
  }
  return {
    messages: [
      ...existingMessages.slice(0, insertionIndex),
      ...unique.messages,
      ...existingMessages.slice(insertionIndex),
    ],
    entryIds: [
      ...existingEntryIds.slice(0, insertionIndex),
      ...unique.entryIds,
      ...existingEntryIds.slice(insertionIndex),
    ],
  };
}
