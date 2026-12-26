import { SessionManager, defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { readSessionHeader, resolveSessionPath } from "./session-reader.ts";
import { getSessionHistoryDelta, retrieveActiveSessionHistory } from "./session-history-retrieval.ts";

export const SESSION_HISTORY_TOOL_NAME = "get_session_history";

function validSessionId(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(value) && !value.includes("..");
}

function boundedMessages(
  messages: Array<{ id: string; text: string; timestamp?: number | string }>,
  maxChars: number,
): { messages: Array<{ id: string; text: string; timestamp?: number | string }>; truncated: boolean } {
  const result: Array<{ id: string; text: string; timestamp?: number | string }> = [];
  let remaining = maxChars;
  for (const message of messages) {
    if (remaining <= 0) return { messages: result, truncated: true };
    if (message.text.length <= remaining) {
      result.push(message);
      remaining -= message.text.length;
      continue;
    }
    if (remaining > 80) {
      result.push({ ...message, text: message.text.slice(0, remaining - 24) + " […] [message truncated]" });
    }
    return { messages: result, truncated: true };
  }
  return { messages: result, truncated: false };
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
    description: "Retrieve human-authored user requests and follow-ups from a session's active branch. Omit session_id to read the worker session being reviewed. For incremental updates, pass the previous branch_version and leaf_id as known_branch_version and after_entry_id. If the branch changed or the cursor is no longer present, the tool returns a full snapshot with reset=true. This tool is read-only and accepts session IDs, never file paths.",
    promptSnippet: "Retrieve the active-branch user request history for the current or another known session",
    parameters: Type.Object({
      session_id: Type.Optional(Type.String({ description: "Known Pi session ID. Defaults to the worker session being reviewed." })),
      known_branch_version: Type.Optional(Type.String({ description: "branch_version returned by the previous call." })),
      after_entry_id: Type.Optional(Type.String({ description: "leaf_id returned by the previous call." })),
      max_chars: Type.Optional(Type.Integer({ minimum: 256, maximum: 16_000, description: "Maximum combined user-message characters to return. Defaults to 8,000." })),
    }),
    async execute(_toolCallId, params) {
      const targetSessionId = (params.session_id?.trim() || defaultSessionId).trim();
      if (!validSessionId(targetSessionId)) {
        return { content: [{ type: "text", text: "Invalid session ID. No session was read." }], isError: true };
      }
      const filePath = await resolveSessionPath(targetSessionId);
      if (!filePath) {
        return { content: [{ type: "text", text: "The requested session ID was not found in the session catalogue." }], isError: true };
      }
      const header = readSessionHeader(filePath);
      if (!header || header.id !== targetSessionId) {
        return { content: [{ type: "text", text: "The session identity could not be verified. No history was returned." }], isError: true };
      }

      const liveEntries = getLiveEntries?.(targetSessionId);
      const entries = liveEntries ?? SessionManager.open(filePath, undefined).getBranch();
      const snapshot = retrieveActiveSessionHistory(entries, { sessionId: targetSessionId });
      const delta = getSessionHistoryDelta(snapshot, {
        branchVersion: params.known_branch_version,
        afterEntryId: params.after_entry_id,
      });
      const bounded = boundedMessages(delta.messages, Math.max(256, Math.min(16_000, params.max_chars ?? 8_000)));
      const payload = {
        session_id: targetSessionId,
        branch_version: delta.branchVersion,
        leaf_id: delta.leafId,
        reset: delta.reset,
        unchanged: !delta.reset && bounded.messages.length === 0 && !bounded.truncated,
        truncated: bounded.truncated,
        messages: bounded.messages,
        next_cursor: {
          known_branch_version: delta.branchVersion,
          after_entry_id: delta.leafId,
        },
      };
      return { content: [{ type: "text", text: JSON.stringify(payload) }], details: payload };
    },
  });
}
