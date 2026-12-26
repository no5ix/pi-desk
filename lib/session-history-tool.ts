import { SessionManager, defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { readSessionHeader, resolveSessionPath } from "./session-reader.ts";
import { getSessionHistoryDelta, retrieveActiveSessionHistory } from "./session-history-retrieval.ts";

export const SESSION_HISTORY_TOOL_NAME = "get_session_history";

function validSessionId(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(value) && !value.includes("..");
}

export function boundedTextItems<T extends { id: string; text: string }>(
  items: T[],
  maxChars: number,
): { items: T[]; truncated: boolean; firstOmittedId?: string } {
  const result: T[] = [];
  let remaining = maxChars;
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    if (remaining <= 0) return { items: result, truncated: true, firstOmittedId: item.id };
    if (item.text.length <= remaining) {
      result.push(item);
      remaining -= item.text.length;
      continue;
    }
    const suffix = " […] [context truncated]";
    if (remaining >= suffix.length) {
      result.push({ ...item, text: item.text.slice(0, remaining - suffix.length) + suffix });
      return {
        items: result,
        truncated: true,
        ...(items[index + 1] ? { firstOmittedId: items[index + 1].id } : {}),
      };
    }
    return { items: result, truncated: true, firstOmittedId: item.id };
  }
  return { items: result, truncated: false };
}

/**
 * Read-only, ID-addressed history retrieval for internal reviewers. The caller can
 * request a known session ID, never a filesystem path; paths are resolved by the
 * host session catalogue and the file header must confirm the requested identity.
 */
export function createSessionHistoryTool(
  defaultSessionId: string,
  getLiveEntries?: (sessionId: string) => readonly unknown[] | undefined,
) {
  return defineTool({
    name: SESSION_HISTORY_TOOL_NAME,
    label: "Get Session History",
    description: "Retrieve human-authored user requests, follow-ups, and derived compaction summaries from a session's active branch. Omit session_id to read the worker session being reviewed. For incremental updates, pass next_cursor.known_branch_version and next_cursor.after_entry_id. If truncated, continue from the returned cursor; it never advances past omitted entries. If the branch lineage changed or the cursor is no longer present on the active branch, the tool returns a full snapshot with reset=true. This tool is read-only and accepts session IDs, never file paths.",
    promptSnippet: "Retrieve the active-branch user request history for the current or another known session",
    parameters: Type.Object({
      session_id: Type.Optional(Type.String({ description: "Known Pi session ID. Defaults to the worker session being reviewed." })),
      known_branch_version: Type.Optional(Type.String({ description: "branch_version returned by the previous call." })),
      after_entry_id: Type.Optional(Type.Union([Type.String(), Type.Null()], { description: "next_cursor.after_entry_id returned by the previous call; pass null when no cursor was returned." })),
      max_chars: Type.Optional(Type.Integer({ minimum: 256, maximum: 16_000, description: "Maximum combined user-message characters to return. Defaults to 12,000." })),
    }),
    async execute(_toolCallId, params) {
      const targetSessionId = (params.session_id?.trim() || defaultSessionId).trim();
      if (!validSessionId(targetSessionId)) {
        return { content: [{ type: "text", text: "Invalid session ID. No session was read." }], isError: true };
      }
      const liveEntries = getLiveEntries?.(targetSessionId);
      let entries: readonly unknown[];
      if (liveEntries !== undefined) {
        // The host's live registry lookup is keyed by the exact session ID, so
        // no path resolution or second SessionManager parse is needed.
        entries = liveEntries;
      } else {
        const filePath = await resolveSessionPath(targetSessionId);
        if (!filePath) {
          return { content: [{ type: "text", text: "The requested session ID was not found in the session catalogue." }], isError: true };
        }
        const header = readSessionHeader(filePath);
        if (!header || header.id !== targetSessionId) {
          return { content: [{ type: "text", text: "The session identity could not be verified. No history was returned." }], isError: true };
        }
        entries = SessionManager.open(filePath, undefined).getBranch();
      }
      const snapshot = retrieveActiveSessionHistory(entries, { sessionId: targetSessionId });
      const delta = getSessionHistoryDelta(snapshot, {
        branchVersion: params.known_branch_version,
        afterEntryId: params.after_entry_id ?? undefined,
      });
      const maxChars = Math.max(256, Math.min(16_000, params.max_chars ?? 12_000));
      const boundedSummaries = boundedTextItems(delta.summaries, Math.min(4_000, Math.floor(maxChars / 2)));
      const summaryChars = boundedSummaries.items.reduce((total, item) => total + item.text.length, 0);
      const boundedMessages = boundedTextItems(delta.messages, Math.max(0, maxChars - summaryChars));
      const truncated = boundedSummaries.truncated || boundedMessages.truncated;
      const omittedIds = [boundedSummaries.firstOmittedId, boundedMessages.firstOmittedId].filter((id): id is string => Boolean(id));
      const firstOmittedId = omittedIds.sort((left, right) => snapshot.entryIds.indexOf(left) - snapshot.entryIds.indexOf(right))[0];
      const cursorIndex = firstOmittedId
        ? snapshot.entryIds.indexOf(firstOmittedId) - 1
        : snapshot.entryIds.length - 1;
      const nextCursorId = truncated
        ? cursorIndex >= 0 ? snapshot.entryIds[cursorIndex] : null
        : delta.leafId;
      // The two arrays are budgeted independently. Trim any later items past the
      // earliest omission so a page never returns entries beyond its next cursor.
      const pageSummaries = truncated
        ? boundedSummaries.items.filter((item) => snapshot.entryIds.indexOf(item.id) <= cursorIndex)
        : boundedSummaries.items;
      const pageMessages = truncated
        ? boundedMessages.items.filter((item) => snapshot.entryIds.indexOf(item.id) <= cursorIndex)
        : boundedMessages.items;
      const payload = {
        session_id: targetSessionId,
        branch_version: delta.branchVersion,
        leaf_id: delta.leafId,
        reset: delta.reset,
        unchanged: !delta.reset && pageMessages.length === 0 && pageSummaries.length === 0 && !truncated,
        truncated,
        summaries: pageSummaries,
        messages: pageMessages,
        next_cursor: {
          known_branch_version: delta.branchVersion,
          after_entry_id: nextCursorId,
        },
      };
      return { content: [{ type: "text", text: JSON.stringify(payload) }], details: payload };
    },
  });
}
