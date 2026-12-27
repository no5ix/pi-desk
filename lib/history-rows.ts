import type { AgentMessage } from "./types";

export type HistoryRowsUpdate<T> = T[] | ((previous: T[]) => T[]);
export type HistoryValueUpdate<T> = T | ((previous: T) => T);

export type HistoryRowsState = {
  messages: AgentMessage[];
  entryIds: string[];
  /** Raw transcript cursor before the retained window. */
  olderCursor?: string | null;
  hasOlder?: boolean;
  /** Raw transcript cursor after the retained window. */
  newerCursor?: string | null;
  hasNewer?: boolean;
  /** Opaque identity of the active transcript branch. */
  branchToken?: string | null;
};

export type HistoryRowsAction =
  | { type: "messages"; update: HistoryRowsUpdate<AgentMessage> }
  | { type: "entryIds"; update: HistoryRowsUpdate<string> }
  | { type: "replace" | "prepend" | "append"; messages: AgentMessage[]; entryIds: string[] }
  | { type: "olderCursor"; value: HistoryValueUpdate<string | null> }
  | { type: "hasOlder"; value: HistoryValueUpdate<boolean> }
  | { type: "newerCursor"; value: HistoryValueUpdate<string | null> }
  | { type: "hasNewer"; value: HistoryValueUpdate<boolean> }
  | { type: "branchToken"; value: HistoryValueUpdate<string | null> }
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
    case "olderCursor":
      return { ...state, olderCursor: typeof action.value === "function" ? action.value(state.olderCursor ?? null) : action.value };
    case "hasOlder":
      return { ...state, hasOlder: typeof action.value === "function" ? action.value(state.hasOlder ?? false) : action.value };
    case "newerCursor":
      return { ...state, newerCursor: typeof action.value === "function" ? action.value(state.newerCursor ?? null) : action.value };
    case "hasNewer":
      return { ...state, hasNewer: typeof action.value === "function" ? action.value(state.hasNewer ?? false) : action.value };
    case "branchToken":
      return { ...state, branchToken: typeof action.value === "function" ? action.value(state.branchToken ?? null) : action.value };
    case "page": {
      const rows = action.direction === "older"
        ? { messages: [...action.messages, ...state.messages], entryIds: [...action.entryIds, ...state.entryIds] }
        : action.direction === "newer"
          ? { messages: [...state.messages, ...action.messages], entryIds: [...state.entryIds, ...action.entryIds] }
          : { messages: action.messages, entryIds: action.entryIds };
      return {
        ...state,
        ...rows,
        ...(action.olderCursor !== undefined ? { olderCursor: action.olderCursor } : {}),
        ...(action.hasOlder !== undefined ? { hasOlder: action.hasOlder } : {}),
        ...(action.newerCursor !== undefined ? { newerCursor: action.newerCursor } : {}),
        ...(action.hasNewer !== undefined ? { hasNewer: action.hasNewer } : {}),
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
