import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export interface SentinelRecord {
  workerSessionId: string;
  sentinelSessionId: string;
  sessionFile: string | null;
  updatedAt: number;
}

export function getSentinelRecordFile(agentDir = getAgentDir()): string {
  return join(agentDir, "pi-desk", "sentinels.json");
}

function validId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(value) && !value.includes("..");
}

export function readSentinelRecords(filePath = getSentinelRecordFile()): Map<string, SentinelRecord> {
  const records = new Map<string, SentinelRecord>();
  try {
    if (!existsSync(filePath)) return records;
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return records;
    for (const [workerSessionId, raw] of Object.entries(parsed)) {
      if (!validId(workerSessionId) || !raw || typeof raw !== "object") continue;
      const value = raw as Record<string, unknown>;
      if (!validId(value.sentinelSessionId)) continue;
      records.set(workerSessionId, {
        workerSessionId,
        sentinelSessionId: value.sentinelSessionId,
        sessionFile: typeof value.sessionFile === "string" ? value.sessionFile : null,
        updatedAt: typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt) ? value.updatedAt : 0,
      });
    }
  } catch { /* corrupt state fails closed; a fresh Sentinel session can be created */ }
  return records;
}

export function readSentinelRecord(workerSessionId: string, filePath = getSentinelRecordFile()): SentinelRecord | undefined {
  return readSentinelRecords(filePath).get(workerSessionId);
}

export function writeSentinelRecord(
  workerSessionId: string,
  record: Omit<SentinelRecord, "workerSessionId">,
  filePath = getSentinelRecordFile(),
): void {
  if (!validId(workerSessionId) || !validId(record.sentinelSessionId)) throw new Error("invalid Sentinel session relationship");
  const records = readSentinelRecords(filePath);
  records.set(workerSessionId, { workerSessionId, ...record, updatedAt: Date.now() });
  // Keep this index bounded. Session transcripts remain the durable history.
  while (records.size > 500) records.delete(records.keys().next().value as string);
  const directory = dirname(filePath);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = filePath + "." + randomBytes(8).toString("hex") + ".tmp";
  try {
    writeFileSync(temporary, JSON.stringify(Object.fromEntries(records)), { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(temporary, filePath);
  } finally {
    try { const { unlinkSync } = awaitlessFs(); unlinkSync(temporary); } catch {}
  }
}

function awaitlessFs() {
  // Kept as a tiny helper so the cleanup path does not add a second fs import.
  return { unlinkSync: requireUnlinkSync };
}
import { unlinkSync as requireUnlinkSync } from "node:fs";

/** Attach persisted Sentinel parentage without changing any stronger existing relation. */
export function attachSentinelRelations<T extends { id: string; relation?: unknown }>(
  sessions: readonly T[],
  records: ReadonlyMap<string, SentinelRecord> = readSentinelRecords(),
): T[] {
  if (records.size === 0) return sessions as T[];
  const parents = new Map<string, string>();
  for (const record of records.values()) parents.set(record.sentinelSessionId, record.workerSessionId);
  return sessions.map((session) => {
    const parentSessionId = parents.get(session.id);
    if (!parentSessionId || session.relation) return session;
    return { ...session, relation: { kind: "sentinel" as const, parentSessionId } };
  });
}
