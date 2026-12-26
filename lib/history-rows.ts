import type { AgentMessage } from "./types";

export type HistoryRowsUpdate<T> = T[] | ((previous: T[]) => T[]);

export type HistoryRowsState = {
  messages: AgentMessage[];
  entryIds: string[];
};

export type HistoryRowsAction =
  | { type: "messages"; update: HistoryRowsUpdate<AgentMessage> }
  | { type: "entryIds"; update: HistoryRowsUpdate<string> }
  | { type: "replace" | "prepend" | "append"; messages: AgentMessage[]; entryIds: string[] };

/**
 * Keep the transcript rows and their entry IDs in one reducer state. Pagination uses
 * replace/prepend/append actions so a page can never render with its IDs from another page.
 * The one-sided actions remain for streaming reconciliation, which assigns IDs asynchronously.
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
      return { messages: action.messages, entryIds: action.entryIds };
    case "prepend":
      return {
        messages: [...action.messages, ...state.messages],
        entryIds: [...action.entryIds, ...state.entryIds],
      };
    case "append":
      return {
        messages: [...state.messages, ...action.messages],
        entryIds: [...state.entryIds, ...action.entryIds],
      };
  }
}
