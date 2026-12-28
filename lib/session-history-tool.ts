import { defineTool, type InlineExtension } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { getSessionHistoryDelta, retrieveActiveSessionHistory } from "./session-history-retrieval.ts";

export const SESSION_HISTORY_TOOL_NAME = "get_session_history";

/**
 * Register history retrieval as a session extension tool, not a one-time
 * createAgentSession customTool. Pi rebuilds extension tools on reload; a
 * customTool supplied only at session construction is not part of that
 * lifecycle and can disappear while the persisted prompt still advertises it.
 */
export function createSessionHistoryToolExtension(
  defaultSessionId: string,
  getLiveEntries?: (sessionId: string) => readonly unknown[] | undefined,
): InlineExtension {
  return {
    name: "pi-desk-session-history",
    hidden: true,
    factory: (pi) => {
      pi.registerTool(createSessionHistoryTool(defaultSessionId, getLiveEntries));
    },
  };
}

function validSessionId(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(value) && !value.includes("..");
}

export function boundedTextItems<T extends { id: string; text: string }>(
  items: T[],
  maxChars: number,
  maxItems = 32,
): { items: T[]; truncated: boolean; firstOmittedId?: string; firstOmittedChars?: number } {
  const result: T[] = [];
  let remaining = Math.max(0, maxChars);
  const itemLimit = Math.max(0, Math.floor(maxItems));
  for (const item of items) {
    if (result.length >= itemLimit) {
      return { items: result, truncated: true, firstOmittedId: item.id, firstOmittedChars: 0 };
    }
    if (remaining <= 0) {
      return { items: result, truncated: true, firstOmittedId: item.id, firstOmittedChars: 0 };
    }
    if (item.text.length <= remaining) {
      result.push(item);
      remaining -= item.text.length;
      continue;
    }
    const suffix = " […] [context truncated]";
    if (remaining >= suffix.length) {
      let includedChars = remaining - suffix.length;
      // Offsets are UTF-16 code units (matching String.slice); never split a
      // surrogate pair at the page boundary.
      if (includedChars > 0) {
        const last = item.text.charCodeAt(includedChars - 1);
        const next = item.text.charCodeAt(includedChars);
        if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) includedChars--;
      }
      result.push({ ...item, text: item.text.slice(0, includedChars) + suffix });
      return {
        items: result,
        truncated: true,
        firstOmittedId: item.id,
        firstOmittedChars: includedChars,
      };
    }
    return { items: result, truncated: true, firstOmittedId: item.id, firstOmittedChars: 0 };
  }
  return { items: result, truncated: false };
}

/**
 * Read-only, owner-scoped history retrieval for internal reviewers. A caller can
 * request only its owning worker session, never another session or a filesystem
 * path; the host catalogue and file header verify the session identity.
 */
export function createSessionHistoryTool(
  defaultSessionId: string,
  getLiveEntries?: (sessionId: string) => readonly unknown[] | undefined,
) {
  return defineTool({
    name: SESSION_HISTORY_TOOL_NAME,
    label: "Get Session History",
    description: "Retrieve human-authored user requests, follow-ups, and derived compaction summaries from the active branch of the worker session being reviewed. Omit session_id to read that worker session. This reviewer is authorized to read only its owning worker session; a different session_id is rejected. Each response is also capped at 32 summaries and 32 messages to bound metadata overhead. If truncated=true, continue with the returned next_cursor until truncated=false. For incremental updates, pass all fields from next_cursor. If truncated within an entry, pending_entry_id and pending_entry_offset resume at the exact character offset; otherwise after_entry_id marks the last fully consumed entry. If the branch lineage changed or the cursor is no longer present on the active branch, the tool returns a full snapshot with reset=true. This tool is read-only and accepts no filesystem paths.",
    promptSnippet: "Retrieve the active-branch user request history for the worker session being reviewed",
    parameters: Type.Object({
      session_id: Type.Optional(Type.String({ description: "The owning worker session ID. Defaults to the worker session being reviewed; other session IDs are not authorized." })),
      known_branch_version: Type.Optional(Type.String({ description: "branch_version returned by the previous call." })),
      after_entry_id: Type.Optional(Type.Union([Type.String(), Type.Null()], { description: "next_cursor.after_entry_id returned by the previous call." })),
      pending_entry_id: Type.Optional(Type.String({ description: "next_cursor.pending_entry_id when continuing a partially returned entry." })),
      pending_entry_offset: Type.Optional(Type.Integer({ minimum: 0, description: "UTF-16 code-unit offset from next_cursor.pending_entry_offset when continuing a partially returned entry." })),
      max_chars: Type.Optional(Type.Integer({ minimum: 256, maximum: 16_000, description: "Maximum combined compaction-summary and user-message characters to return. Defaults to 12,000." })),
    }),
    async execute(_toolCallId, params) {
      const targetSessionId = (params.session_id?.trim() || defaultSessionId).trim();
      if (!validSessionId(targetSessionId)) {
        return { content: [{ type: "text", text: "Invalid session ID. No session was read." }], details: undefined, isError: true };
      }
      if (targetSessionId !== defaultSessionId) {
        return { content: [{ type: "text", text: "This reviewer is only authorized to read its owning worker session. No other session was read." }], details: undefined, isError: true };
      }
      const liveEntries = getLiveEntries?.(targetSessionId);
      let entries: readonly unknown[];
      if (liveEntries !== undefined) {
        // The host's live registry lookup is keyed by the exact session ID, so
        // no path resolution or second SessionManager parse is needed.
        entries = liveEntries;
      } else {
        const { openSessionManager, readSessionHeader, resolveSessionPath } = await import("./session-reader.ts");
        const filePath = await resolveSessionPath(targetSessionId);
        if (!filePath) {
          return { content: [{ type: "text", text: "The requested session ID was not found in the session catalogue." }], details: undefined, isError: true };
        }
        const header = readSessionHeader(filePath);
        if (!header || header.id !== targetSessionId) {
          return { content: [{ type: "text", text: "The session identity could not be verified. No history was returned." }], details: undefined, isError: true };
        }
        // Reuse the bounded, fingerprinted read-only session-manager cache. Repeated
        // Sentinel/evaluator delta calls should not parse a large JSONL transcript again.
        entries = openSessionManager(filePath).getBranch();
      }
      const snapshot = retrieveActiveSessionHistory(entries, { sessionId: targetSessionId });
      const delta = getSessionHistoryDelta(snapshot, {
        branchVersion: params.known_branch_version,
        afterEntryId: params.after_entry_id,
        pendingEntryId: params.pending_entry_id,
        pendingEntryOffset: params.pending_entry_offset,
      });
      const maxChars = Math.max(256, Math.min(16_000, params.max_chars ?? 12_000));
      const boundedSummaries = boundedTextItems(delta.summaries, Math.min(4_000, Math.floor(maxChars / 2)));
      const summaryChars = boundedSummaries.items.reduce((total, item) => total + item.text.length, 0);
      const boundedMessages = boundedTextItems(delta.messages, Math.max(0, maxChars - summaryChars));
      const truncated = boundedSummaries.truncated || boundedMessages.truncated;
      const omissions = [
        { id: boundedSummaries.firstOmittedId, chars: boundedSummaries.firstOmittedChars ?? 0 },
        { id: boundedMessages.firstOmittedId, chars: boundedMessages.firstOmittedChars ?? 0 },
      ].filter((item): item is { id: string; chars: number } => Boolean(item.id));
      omissions.sort((left, right) => snapshot.entryIds.indexOf(left.id) - snapshot.entryIds.indexOf(right.id));
      const firstOmission = omissions[0];
      const pendingEntryId = truncated ? firstOmission?.id : undefined;
      const pendingEntryOffset = truncated
        ? (params.pending_entry_id === pendingEntryId ? params.pending_entry_offset ?? 0 : 0) + (firstOmission?.chars ?? 0)
        : 0;
      const pendingIndex = pendingEntryId ? snapshot.entryIds.indexOf(pendingEntryId) : -1;
      const afterEntryId = truncated
        ? pendingIndex > 0 ? snapshot.entryIds[pendingIndex - 1] : null
        : delta.leafId;
      // Preserve only entries at or before the first pending item. A partially
      // returned pending item is included, and the next call resumes at its offset.
      const pageSummaries = truncated
        ? boundedSummaries.items.filter((item) => snapshot.entryIds.indexOf(item.id) <= pendingIndex)
        : boundedSummaries.items;
      const pageMessages = truncated
        ? boundedMessages.items.filter((item) => snapshot.entryIds.indexOf(item.id) <= pendingIndex)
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
          after_entry_id: afterEntryId,
          ...(truncated && pendingEntryId ? {
            pending_entry_id: pendingEntryId,
            pending_entry_offset: pendingEntryOffset,
          } : {}),
        },
      };
      return { content: [{ type: "text", text: JSON.stringify(payload) }], details: payload };
    },
  });
}
