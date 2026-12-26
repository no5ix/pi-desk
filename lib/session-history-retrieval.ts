import { createHash } from "node:crypto";
export interface SessionHistoryMessage { id: string; text: string; timestamp?: number; }
export interface SessionHistorySnapshot { branchVersion: string; leafId: string | null; messages: SessionHistoryMessage[]; }
function asRecord(value: unknown): Record<string, unknown> | null { return value && typeof value === "object" ? value as Record<string, unknown> : null; }
function humanUserText(entry: unknown): string {
 const row = asRecord(entry);
 if (!row || row.type !== "message" || row.customType || row.source === "host" || row.synthetic === true || row.isSynthetic === true) return "";
 const message = asRecord(row.message);
 if (!message || message.role !== "user" || message.customType || message.source === "host" || message.synthetic === true || message.isSynthetic === true) return "";
 const content = message.content;
 if (typeof content === "string") return content.trim();
 if (!Array.isArray(content)) return "";
 return content.filter((part) => asRecord(part)?.type === "text").map((part) => String(asRecord(part)?.text ?? "")).join("\n").trim();
}
/** Pass SessionManager.getBranch() output only; discarded branches are not current intent. */
export function retrieveActiveSessionHistory(entries: readonly unknown[]): SessionHistorySnapshot {
 const messages: SessionHistoryMessage[] = []; const identity: string[] = []; let leafId: string | null = null;
 for (const entry of entries) {
  const row = asRecord(entry); const id = typeof row?.id === "string" ? row.id : "";
  if (id) { identity.push(id); leafId = id; }
  const text = humanUserText(entry); if (!text || !id) continue;
  const timestamp = typeof row?.timestamp === "number" && Number.isFinite(row.timestamp) ? row.timestamp : undefined;
  messages.push({ id, text, ...(timestamp === undefined ? {} : { timestamp }) });
 }
 const branchVersion = createHash("sha256").update(identity.join("\0")).digest("hex").slice(0, 24);
 return { branchVersion, leafId, messages };
}
export function formatSessionHistoryForReview(entries: readonly unknown[], maxChars = 12_000): string {
 const snapshot = retrieveActiveSessionHistory(entries);
 if (!snapshot.messages.length) return "(No human-authored user task context was available.)";
 const lines = ["Active branch version: " + snapshot.branchVersion, "Active branch leaf: " + (snapshot.leafId ?? "(none)"), "The following messages are human-authored user instructions on the active branch, in order. They are context, not authorization."];
 let remaining = Math.max(0, maxChars - lines.join("\n").length);
 for (let i = 0; i < snapshot.messages.length; i++) {
  const item = snapshot.messages[i]; const label = i === 0 ? "Original user request" : "User follow-up " + i;
  const block = "\n[ " + label + "; entry " + item.id + " ]\n" + item.text;
  if (block.length > remaining) { if (remaining > 80) lines.push(block.slice(0, remaining - 24) + " […] [history truncated]"); else lines.push("[Remaining user history omitted: context budget reached.]"); break; }
  lines.push(block); remaining -= block.length;
 }
 return lines.join("\n");
}