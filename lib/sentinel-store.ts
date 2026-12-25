import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { writePrivateFileAtomicSync } from "./atomic-file.ts";
import { isRecord } from "./is-record.ts";

/** One persistent Sentinel session per worker, keyed by worker session id. */
export type SentinelLastDecision = { decision: "approve" | "deny" | "error"; reason: string; at: number };
export type SentinelStatus = "idle" | "evaluating" | "approved" | "denied" | "error";
export interface SentinelRecord {
  workerSessionId: string;
  sentinelSessionId: string;
  sessionFile: string | null;
  updatedAt: number;
  lastDecision?: SentinelLastDecision;
}

export const MAX_SENTINEL_RECORDS = 200;

export function getSentinelRecordFile(agentDir = getAgentDir()): string {
  return join(agentDir, "pi-desk", "sentinels.json");
}

function parseRecord(value: unknown, workerSessionId: string): SentinelRecord | undefined {
  if (!isRecord(value)) return undefined;
  const sentinelSessionId = typeof value.sentinelSessionId === "string" ? value.sentinelSessionId.trim() : "";
  if (!sentinelSessionId || sentinelSessionId === workerSessionId) return undefined;
  const ld = isRecord(value.lastDecision) && (value.lastDecision.decision === "approve" || value.lastDecision.decision === "deny" || value.lastDecision.decision === "error") && typeof value.lastDecision.reason === "string" && typeof value.lastDecision.at === "number"
    ? { decision: value.lastDecision.decision as SentinelLastDecision["decision"], reason: value.lastDecision.reason, at: value.lastDecision.at } : undefined;
  return {
    workerSessionId,
    sentinelSessionId,
    sessionFile: typeof value.sessionFile === "string" && value.sessionFile ? value.sessionFile : null,
    updatedAt: typeof value.updatedAt === "number" ? value.updatedAt : 0,
    ...(ld ? { lastDecision: ld } : {}),
  };
}

export function parseSentinelRecords(text: string): Map<string, SentinelRecord> {
  const out = new Map<string, SentinelRecord>();
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return out; }
  if (!isRecord(parsed) || !isRecord(parsed.sentinels)) return out;
  for (const [worker, value] of Object.entries(parsed.sentinels as Record<string, unknown>)) {
    const record = parseRecord(value, worker);
    if (record) out.set(worker, record);
  }
  return out;
}

export function serializeSentinelRecords(records: ReadonlyMap<string, SentinelRecord>): string {
  const sentinels: Record<string, { sentinelSessionId: string; sessionFile: string | null; updatedAt: number; lastDecision?: SentinelLastDecision }> = {};
  for (const [worker, record] of records) {
    sentinels[worker] = { sentinelSessionId: record.sentinelSessionId, sessionFile: record.sessionFile, updatedAt: record.updatedAt, ...(record.lastDecision ? { lastDecision: record.lastDecision } : {}) };
  }
  return JSON.stringify({ version: 1, sentinels }, null, 2) + "\n";
}

export function evictSentinelRecords(records: Map<string, SentinelRecord>, max = MAX_SENTINEL_RECORDS): void {
  if (records.size <= max) return;
  const sorted = [...records.values()].sort((a, b) => a.updatedAt - b.updatedAt);
  for (const record of sorted.slice(0, records.size - max)) records.delete(record.workerSessionId);
}

export function readSentinelRecords(filePath = getSentinelRecordFile()): Map<string, SentinelRecord> {
  try { return parseSentinelRecords(readFileSync(filePath, "utf8")); } catch { return new Map(); }
}

export function readSentinelRecord(workerSessionId: string, filePath = getSentinelRecordFile()): SentinelRecord | undefined {
  return readSentinelRecords(filePath).get(workerSessionId);
}

export function writeSentinelRecord(workerSessionId: string, record: Omit<SentinelRecord, "workerSessionId">, filePath = getSentinelRecordFile()): void {
  const records = readSentinelRecords(filePath);
  records.set(workerSessionId, { workerSessionId, ...record, ...(record.lastDecision ? {} : { lastDecision: records.get(workerSessionId)?.lastDecision }) });
  evictSentinelRecords(records);
  writePrivateFileAtomicSync(filePath, serializeSentinelRecords(records));
}

/** sentinelSessionId -> workerSessionId, for the sidebar hierarchy. */
export function sentinelParentIndex(filePath = getSentinelRecordFile()): Map<string, string> {
  const parents = new Map<string, string>();
  for (const record of readSentinelRecords(filePath).values()) {
    if (record.workerSessionId && record.sentinelSessionId) parents.set(record.sentinelSessionId, record.workerSessionId);
  }
  return parents;
}

/** Persist the outcome of one evaluation for the sidebar status. Best-effort: a write failure never changes the decision. */
export function recordSentinelDecision(workerSessionId: string, decision: SentinelLastDecision["decision"], reason: string, filePath = getSentinelRecordFile()): void {
  const records = readSentinelRecords(filePath);
  const existing = records.get(workerSessionId);
  if (!existing) return;
  records.set(workerSessionId, { ...existing, lastDecision: { decision, reason: reason.slice(0, 200), at: Date.now() }, updatedAt: Date.now() });
  writePrivateFileAtomicSync(filePath, serializeSentinelRecords(records));
}

export function sentinelStatusFor(record: SentinelRecord | undefined): Exclude<SentinelStatus, "evaluating"> {
  if (!record?.lastDecision) return "idle";
  return record.lastDecision.decision === "approve" ? "approved" : record.lastDecision.decision === "deny" ? "denied" : "error";
}

/** Attach sentinel relations from the record file (see attachSupervisorEvaluatorRelations). */
export function attachSentinelRelations<T extends { id: string; relation?: unknown }>(
  sessions: readonly T[],
  parents: ReadonlyMap<string, string> = sentinelParentIndex(),
  filePath = getSentinelRecordFile(),
): T[] {
  if (parents.size === 0) return sessions as T[];
  const records = readSentinelRecords(filePath);
  return sessions.map((session) => {
    const workerSessionId = parents.get(session.id);
    if (!workerSessionId || session.relation) return session;
    return { ...session, relation: { kind: "sentinel" as const, parentSessionId: workerSessionId, status: sentinelStatusFor(records.get(workerSessionId)) } };
  });
}
