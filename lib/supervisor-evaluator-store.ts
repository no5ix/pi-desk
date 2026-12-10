import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { writePrivateFileAtomicSync } from "./atomic-file";
import { isRecord } from "./is-record.ts";

/**
 * One evaluator session per worker session, kept across every restart.
 *
 * The worker's evaluator is reused: `lib/rpc-manager.ts` caches the live wrapper in this process, and
 * that cache alone was the report "every time the worker blocks there is a new evaluator session".
 * The wrapper is released with the worker (the idle timeout, the memory valve, a page's release on
 * switch) and the runtime process restarts, and a worker that blocks again afterwards met an empty
 * map — so it got a fresh evaluator session with a fresh random id, and the sidebar grew a
 * `Supervisor evaluator · blocked` row per block.
 *
 * So the pair is written beside Pi Web's other own state (`<agentDir>/pi-web/`), the same shape as
 * `lib/allowed-roots.ts`: the memory cache answers the fast path, the file answers the process that
 * lost it. A worker's record names the evaluator's session id and, while it is known, its file, so
 * the next escalation reopens **that transcript** instead of creating one, and the row the reader
 * already has is the row the next verdict is written into.
 */
export interface SupervisorEvaluatorRecord {
  /** The worker this evaluator belongs to — the one pair's other half. */
  workerSessionId: string;
  /** The evaluator session's real id, as pi named it. */
  evaluatorSessionId: string;
  /** Its JSONL path when the app last saw one; `null` means "resolve it by id". */
  sessionFile: string | null;
  /** When this worker last escalated, for the bound's eviction order. */
  updatedAt: number;
}

/** One record per worker, and workers live for ever: the file is bounded, oldest first. */
export const MAX_SUPERVISOR_EVALUATOR_RECORDS = 200;

export function getSupervisorEvaluatorRecordFile(agentDir = getAgentDir()): string {
  return join(agentDir, "pi-web", "supervisor-evaluators.json");
}

/** A record that names no session is no record at all, and a corrupt file is an empty one. */
function parseRecord(workerSessionId: string, value: unknown): SupervisorEvaluatorRecord | undefined {
  if (!isRecord(value)) return undefined;
  const evaluatorSessionId = typeof value.evaluatorSessionId === "string" ? value.evaluatorSessionId.trim() : "";
  if (!evaluatorSessionId) return undefined;
  const sessionFile = typeof value.sessionFile === "string" && value.sessionFile.trim()
    ? value.sessionFile.trim()
    : null;
  const updatedAt = typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt)
    ? value.updatedAt
    : 0;
  return { workerSessionId, evaluatorSessionId, sessionFile, updatedAt };
}

/**
 * Parse the record file. Anything unreadable or malformed answers an empty map: the file is a
 * convenience, and an escalation that cannot read it must still evaluate the worker.
 */
export function parseSupervisorEvaluatorRecords(text: string): Map<string, SupervisorEvaluatorRecord> {
  const records = new Map<string, SupervisorEvaluatorRecord>();
  if (!text.trim()) return records;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return records;
  }
  const stored = isRecord(parsed) && isRecord(parsed.evaluators) ? parsed.evaluators : undefined;
  if (!stored) return records;
  for (const [workerSessionId, value] of Object.entries(stored)) {
    const record = parseRecord(workerSessionId, value);
    if (record) records.set(workerSessionId, record);
  }
  return records;
}

export function serializeSupervisorEvaluatorRecords(records: ReadonlyMap<string, SupervisorEvaluatorRecord>): string {
  const evaluators: Record<string, { evaluatorSessionId: string; sessionFile: string | null; updatedAt: number }> = {};
  for (const [workerSessionId, record] of records) {
    evaluators[workerSessionId] = {
      evaluatorSessionId: record.evaluatorSessionId,
      sessionFile: record.sessionFile,
      updatedAt: record.updatedAt,
    };
  }
  return `${JSON.stringify({ version: 1, evaluators }, null, 2)}\n`;
}

/** Drop the oldest records until the map fits the bound; the writer never grows a file forever. */
export function evictSupervisorEvaluatorRecords(
  records: Map<string, SupervisorEvaluatorRecord>,
  maxRecords = MAX_SUPERVISOR_EVALUATOR_RECORDS,
): SupervisorEvaluatorRecord[] {
  if (records.size <= maxRecords) return [];
  const ordered = [...records.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt);
  const dropped: SupervisorEvaluatorRecord[] = [];
  for (const [workerSessionId, record] of ordered) {
    if (records.size <= maxRecords) break;
    records.delete(workerSessionId);
    dropped.push(record);
  }
  return dropped;
}

export function readSupervisorEvaluatorRecords(filePath = getSupervisorEvaluatorRecordFile()): Map<string, SupervisorEvaluatorRecord> {
  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch {
    return new Map();
  }
  return parseSupervisorEvaluatorRecords(text);
}

export function readSupervisorEvaluatorRecord(
  workerSessionId: string,
  filePath = getSupervisorEvaluatorRecordFile(),
): SupervisorEvaluatorRecord | undefined {
  if (!workerSessionId) return undefined;
  return readSupervisorEvaluatorRecords(filePath).get(workerSessionId);
}

/**
 * Record the pair. Written straight away (an escalation is a rare event, not a burst), atomically and
 * privately: the file names session ids and paths in the user's own state directory.
 */
export function writeSupervisorEvaluatorRecord(
  workerSessionId: string,
  record: { evaluatorSessionId: string; sessionFile?: string | null; updatedAt: number },
  filePath = getSupervisorEvaluatorRecordFile(),
): void {
  if (!workerSessionId || !record.evaluatorSessionId) return;
  const records = readSupervisorEvaluatorRecords(filePath);
  records.set(workerSessionId, {
    workerSessionId,
    evaluatorSessionId: record.evaluatorSessionId,
    sessionFile: record.sessionFile ?? null,
    updatedAt: record.updatedAt,
  });
  evictSupervisorEvaluatorRecords(records);
  mkdirSync(dirname(filePath), { recursive: true });
  writePrivateFileAtomicSync(filePath, serializeSupervisorEvaluatorRecords(records));
}

/**
 * The worker's evaluator session file, when its record still points at a transcript on disk.
 * The id is asked first (the session scanner knows where pi wrote it); the path in the record is
 * the fast path and the fallback for a layout the scanner does not read. `null` means the record
 * is stale — the reader deleted the evaluator's session, and the worker gets its own new one.
 * Injected dependencies so the rule is testable without a session scanner.
 */
export async function resolveSupervisorEvaluatorFile(
  record: SupervisorEvaluatorRecord | undefined,
  options: {
    exists: (filePath: string) => boolean;
    resolveById: (sessionId: string) => string | null | Promise<string | null>;
  },
): Promise<string | null> {
  if (!record) return null;
  const byId = await options.resolveById(record.evaluatorSessionId);
  if (byId && options.exists(byId)) return byId;
  const stored = record.sessionFile;
  return stored && options.exists(stored) ? stored : null;
}

/**
 * Forget the pairs for deleted workers, and return what they named so the caller can take the
 * evaluator's transcript with its worker. Deleting a conversation must not leave its evaluator's row
 * pointing at a worker that no longer exists.
 */
export function deleteSupervisorEvaluatorRecords(
  workerSessionIds: Iterable<string>,
  filePath = getSupervisorEvaluatorRecordFile(),
): SupervisorEvaluatorRecord[] {
  const ids = [...new Set(workerSessionIds)].filter(Boolean);
  if (ids.length === 0) return [];
  const records = readSupervisorEvaluatorRecords(filePath);
  const removed: SupervisorEvaluatorRecord[] = [];
  for (const id of ids) {
    const record = records.get(id);
    if (record) {
      records.delete(id);
      removed.push(record);
    }
  }
  if (removed.length === 0) return removed;
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    writePrivateFileAtomicSync(filePath, serializeSupervisorEvaluatorRecords(records));
  } catch { /* the record is a cache of the pair; the files are the truth */ }
  return removed;
}

/**
 * Note the evaluator's JSONL path once the session has one. The record is written at creation with
 * `sessionFile: null` because pi names the file; the path is the fast path on the next escalation,
 * and `null` stays correct (the id is resolved through the session scanner).
 */
export function rememberSupervisorEvaluatorSessionFile(
  workerSessionId: string,
  sessionFile: string,
  filePath = getSupervisorEvaluatorRecordFile(),
): void {
  const existing = readSupervisorEvaluatorRecord(workerSessionId, filePath);
  if (!existing || existing.sessionFile === sessionFile) return;
  writeSupervisorEvaluatorRecord(workerSessionId, { ...existing, sessionFile }, filePath);
}
