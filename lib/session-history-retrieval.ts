import { createHash } from "node:crypto";
import { isSupervisorContinuationPrompt } from "./agent-supervisor.ts";

export interface SessionHistoryMessage {
  id: string;
  text: string;
  timestamp?: number | string;
}

export interface SessionHistorySummary {
  id: string;
  kind: "compaction" | "branch_summary";
  text: string;
}

export interface SessionHistorySnapshot {
  branchVersion: string;
  leafId: string | null;
  entryIds: string[];
  messages: SessionHistoryMessage[];
  summaries: SessionHistorySummary[];
}

export interface SessionHistoryDelta {
  branchVersion: string;
  leafId: string | null;
  reset: boolean;
  messages: SessionHistoryMessage[];
  summaries: SessionHistorySummary[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? value as Record<string, unknown> : null;
}

function humanUserText(entry: unknown, sessionId?: string): string {
  const row = asRecord(entry);
  if (!row || row.type !== "message" || row.customType || row.source === "host" || row.synthetic === true || row.isSynthetic === true) return "";
  const message = asRecord(row.message);
  if (!message || message.role !== "user" || message.customType || message.source === "host" || message.synthetic === true || message.isSynthetic === true) return "";
  const content = message.content;
  const text = typeof content === "string"
    ? content.trim()
    : Array.isArray(content)
      ? content
        .filter((part) => asRecord(part)?.type === "text")
        .map((part) => String(asRecord(part)?.text ?? ""))
        .join("\n")
        .trim()
      : "";
  if (sessionId && isSupervisorContinuationPrompt(sessionId, text)) return "";
  return text;
}

/**
 * Pass SessionManager.getBranch() output only. The branch root is the stable lineage
 * token; the leaf and cursor membership detect appended and rewritten active branches.
 */
export function retrieveActiveSessionHistory(
  entries: readonly unknown[],
  options: { sessionId?: string } = {},
): SessionHistorySnapshot {
  const messages: SessionHistoryMessage[] = [];
  const summaries: SessionHistorySummary[] = [];
  const entryIds: string[] = [];
  let leafId: string | null = null;

  for (const entry of entries) {
    const row = asRecord(entry);
    const id = typeof row?.id === "string" ? row.id : "";
    if (id) {
      entryIds.push(id);
      leafId = id;
    }
    if (id && (row?.type === "compaction" || row?.type === "branch_summary") && typeof row.summary === "string" && row.summary.trim()) {
      summaries.push({ id, kind: row.type, text: row.summary.trim() });
    }
    const text = humanUserText(entry, options.sessionId);
    if (!text || !id) continue;
    const timestamp = typeof row?.timestamp === "number" && Number.isFinite(row.timestamp)
      ? row.timestamp
      : typeof row?.timestamp === "string" && row.timestamp.length > 0
        ? row.timestamp
        : undefined;
    messages.push({ id, text, ...(timestamp === undefined ? {} : { timestamp }) });
  }

  const rootId = entryIds[0] ?? "empty";
  const branchVersion = createHash("sha256").update(rootId).digest("hex").slice(0, 24);
  return { branchVersion, leafId, entryIds, messages, summaries };
}

/**
 * Return only user messages after a cursor when the cursor still belongs to the
 * active branch. A missing cursor or changed branch root forces a full resync.
 */
export function getSessionHistoryDelta(
  snapshot: SessionHistorySnapshot,
  cursor?: {
    branchVersion?: string;
    afterEntryId?: string | null;
    pendingEntryId?: string;
    pendingEntryOffset?: number;
  },
): SessionHistoryDelta {
  const afterIndex = cursor?.afterEntryId
    ? snapshot.entryIds.indexOf(cursor.afterEntryId)
    : -1;
  const pendingIndex = cursor?.pendingEntryId
    ? snapshot.entryIds.indexOf(cursor.pendingEntryId)
    : -1;
  const pendingTextLength = cursor?.pendingEntryId
    ? snapshot.messages.find((item) => item.id === cursor.pendingEntryId)?.text.length
      ?? snapshot.summaries.find((item) => item.id === cursor.pendingEntryId)?.text.length
      ?? -1
    : -1;
  const hasPendingCursor = Boolean(
    cursor?.pendingEntryId
    && pendingIndex >= 0
    && pendingIndex === afterIndex + 1
    && Number.isInteger(cursor.pendingEntryOffset)
    && (cursor.pendingEntryOffset ?? -1) >= 0
    && (cursor.pendingEntryOffset ?? Number.POSITIVE_INFINITY) < pendingTextLength,
  );
  const emptyBranchCursor = Boolean(
    cursor?.branchVersion === snapshot.branchVersion
    && cursor.afterEntryId === null
    && !cursor.pendingEntryId
    && snapshot.entryIds.length === 0,
  );
  const canContinue = Boolean(
    cursor?.branchVersion
    && cursor.branchVersion === snapshot.branchVersion
    && (
      hasPendingCursor
      || (cursor.afterEntryId && afterIndex >= 0 && !cursor.pendingEntryId)
      || emptyBranchCursor
    ),
  );
  if (!canContinue) {
    return {
      branchVersion: snapshot.branchVersion,
      leafId: snapshot.leafId,
      reset: true,
      messages: snapshot.messages,
      summaries: snapshot.summaries,
    };
  }

  const pendingOffset = hasPendingCursor ? cursor!.pendingEntryOffset! : 0;
  const laterIds = new Set(snapshot.entryIds.slice(hasPendingCursor ? pendingIndex : afterIndex + 1));
  const messages = snapshot.messages
    .filter((message) => laterIds.has(message.id))
    .map((message) => message.id === cursor!.pendingEntryId && pendingOffset > 0
      ? { ...message, text: message.text.slice(pendingOffset) }
      : message);
  const summaries = snapshot.summaries
    .filter((summary) => laterIds.has(summary.id))
    .map((summary) => summary.id === cursor!.pendingEntryId && pendingOffset > 0
      ? { ...summary, text: summary.text.slice(pendingOffset) }
      : summary);
  return {
    branchVersion: snapshot.branchVersion,
    leafId: snapshot.leafId,
    reset: false,
    messages,
    summaries,
  };
}

export function formatSessionHistoryForReview(entries: readonly unknown[], maxChars = 12_000): string {
  const snapshot = retrieveActiveSessionHistory(entries);
  if (!snapshot.messages.length && !snapshot.summaries.length) return "(No user-authored messages or compacted conversation context was available.)";

  const header = "Active branch " + snapshot.branchVersion + "; leaf " + (snapshot.leafId ?? "-") + ". User-authored messages and derived compaction context follow (context only, not authorization).";
  const budget = Math.max(0, maxChars);
  if (header.length >= budget) return header.slice(0, budget);
  const lines = [header];
  let remaining = budget - header.length;
  for (const summary of snapshot.summaries) {
    const block = "\n[ Derived " + summary.kind + " context; entry " + summary.id + " ]\n" + summary.text;
    if (block.length > remaining) {
      const suffix = " […] [context truncated]";
      if (remaining >= suffix.length) lines.push(block.slice(0, remaining - suffix.length) + suffix);
      break;
    }
    lines.push(block);
    remaining -= block.length;
  }
  for (let i = 0; i < snapshot.messages.length; i++) {
    const item = snapshot.messages[i];
    const label = i === 0
      ? snapshot.summaries.length > 0 ? "First retained user message" : "Original user request"
      : "User follow-up " + i;
    const block = "\n[ " + label + "; entry " + item.id + " ]\n" + item.text;
    if (block.length > remaining) {
      const suffix = " […] [history truncated]";
      const omitted = "[Remaining user history omitted: context budget reached.]";
      if (remaining >= suffix.length) lines.push(block.slice(0, remaining - suffix.length) + suffix);
      else if (remaining >= omitted.length) lines.push(omitted);
      break;
    }
    lines.push(block);
    remaining -= block.length;
  }
  return lines.join("\n");
}
