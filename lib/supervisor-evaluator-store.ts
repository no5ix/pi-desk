import { mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
// The .ts specifier is what lets this module's own test file load under
// `node --experimental-strip-types`; an extensionless sibling import kills the whole test file at
// resolution (ERR_MODULE_NOT_FOUND), leaving the feature with zero tests running.
import { writePrivateFileAtomicSync } from "./atomic-file.ts";
import { isRecord } from "./is-record.ts";

/**
 * One evaluator session per worker session, kept across every restart.
 *
 * The worker's evaluator is reused: `lib/rpc-manager.ts` caches the live wrapper in this process, and
 * that cache alone was the report "every time the worker blocks there is a new evaluator session".
 * The wrapper is released with the worker (the idle timeout, the memory valve, a page's release on
 * switch) and the runtime process restarts, and a worker that blocks again afterwards met an empty
 * map — so it got a fresh evaluator session with a fresh random id, and the sidebar grew a
 * `Evaluator · blocked` row per block.
 *
 * So the pair is written beside Pi Web's other own state (`<agentDir>/pi-desk/`), the same shape as
 * `lib/allowed-roots.ts`: the memory cache answers the fast path, the file answers the process that
 * lost it. A worker's record names the evaluator's session id and, while it is known, its file, so
 * the next escalation reopens **that transcript** instead of creating one, and the row the reader
 * already has is the row the next verdict is written into.
 */
export type SupervisorEvaluatorTriggerKind = "blocked" | "stalled" | "background_task" | "subagent_silent";

export interface SupervisorEvaluatorRecord {
  /** The worker this evaluator belongs to — the one pair's other half. */
  workerSessionId: string;
  /** The evaluator session's real id, as pi named it. */
  evaluatorSessionId: string;
  /** Its JSONL path when the app last saw one; `null` means "resolve it by id". */
  sessionFile: string | null;
  /** Whether the shared evaluator contract has been introduced into this transcript. */
  sharedPolicyInitialized: boolean;
  /** Trigger policies already introduced into this evaluator transcript. */
  initializedPolicies: SupervisorEvaluatorTriggerKind[];
  /** When this worker last escalated, for the bound's eviction order. */
  updatedAt: number;
}

/** One record per worker, and workers live for ever: the file is bounded, oldest first. */
export const MAX_SUPERVISOR_EVALUATOR_RECORDS = 200;

export function getSupervisorEvaluatorRecordFile(agentDir = getAgentDir()): string {
  return join(agentDir, "pi-desk", "supervisor-evaluators.json");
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
  const validKinds: SupervisorEvaluatorTriggerKind[] = ["blocked", "stalled", "background_task", "subagent_silent"];
  // Legacy evaluator transcripts already contain the shared core and all four trigger policies.
  const sharedPolicyInitialized = typeof value.sharedPolicyInitialized === "boolean" ? value.sharedPolicyInitialized : true;
  const initializedPolicies = Array.isArray(value.initializedPolicies)
    ? [...new Set(value.initializedPolicies.filter((kind): kind is SupervisorEvaluatorTriggerKind =>
        typeof kind === "string" && validKinds.includes(kind as SupervisorEvaluatorTriggerKind)))]
    : [...validKinds];
  return { workerSessionId, evaluatorSessionId, sessionFile, sharedPolicyInitialized, initializedPolicies, updatedAt };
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
  const evaluators: Record<string, { evaluatorSessionId: string; sessionFile: string | null; sharedPolicyInitialized: boolean; initializedPolicies: SupervisorEvaluatorTriggerKind[]; updatedAt: number }> = {};
  for (const [workerSessionId, record] of records) {
    evaluators[workerSessionId] = {
      evaluatorSessionId: record.evaluatorSessionId,
      sessionFile: record.sessionFile,
      sharedPolicyInitialized: record.sharedPolicyInitialized,
      initializedPolicies: record.initializedPolicies,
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
 * The record file, parsed once per change.
 *
 * `/api/sessions` asks for it on every sidebar poll, and an escalation asks for one worker. The file
 * is small (bounded at `MAX_SUPERVISOR_EVALUATOR_RECORDS`), so the parse is cheap; what is not cheap
 * is doing it per poll for a file that moves a few times a day. The identity is the inode plus its
 * size and mtime: `writePrivateFileAtomicSync` writes a temp file and renames it, so a write is a new
 * inode, and a re-read of unchanged bytes is free.
 */
let recordsCache: { ino: number; size: number; mtimeMs: number; records: Map<string, SupervisorEvaluatorRecord> } | undefined;

export function readSupervisorEvaluatorRecordsCached(
  filePath = getSupervisorEvaluatorRecordFile(),
): Map<string, SupervisorEvaluatorRecord> {
  try {
    const stat = statSync(filePath);
    const cached = recordsCache;
    if (cached && cached.ino === stat.ino && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
      return cached.records;
    }
    const records = readSupervisorEvaluatorRecords(filePath);
    recordsCache = { ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, records };
    return records;
  } catch {
    recordsCache = undefined;
    return new Map();
  }
}

/**
 * `evaluatorSessionId -> workerSessionId`, the record file read from the worker's side.
 * One evaluator per worker, so the map is one entry per pair.
 */
export function supervisorEvaluatorParentIndex(
  records: Iterable<SupervisorEvaluatorRecord> = readSupervisorEvaluatorRecordsCached().values(),
): Map<string, string> {
  const parents = new Map<string, string>();
  for (const record of records) {
    if (record.workerSessionId && record.evaluatorSessionId && record.workerSessionId !== record.evaluatorSessionId) {
      parents.set(record.evaluatorSessionId, record.workerSessionId);
    }
  }
  return parents;
}

/**
 * Give every evaluator session its `evaluator` relation, so the sidebar folds the judge under the
 * worker it inspects instead of painting a second top-level row beside it.
 *
 * The pair lives in `<agentDir>/pi-desk/supervisor-evaluators.json` (`lib/supervisor-evaluator-store.ts`),
 * not in the evaluator's own JSONL: pi names that file and writes no parent header, so the record is
 * the only place that knows which conversation a judge belongs to. The record is attached, never
 * copied into the row: a worker whose row is not in this list leaves the evaluator a row of its own,
 * and `lib/sidebar-session-nodes.ts` resolves a missing ancestor by walking the chain.
 *
 * A row that already has a relation keeps it: the record is a pairing, not a fact about how the
 * session was born, and the scheduled/subagent relation the scanner read is the stronger one.
 */
export function attachSupervisorEvaluatorRelations<T extends { id: string; relation?: unknown }>(
  sessions: readonly T[],
  parents: ReadonlyMap<string, string> = supervisorEvaluatorParentIndex(),
): T[] {
  if (parents.size === 0) return sessions as T[];
  return sessions.map((session) => {
    const workerSessionId = parents.get(session.id);
    if (!workerSessionId || session.relation) return session;
    return { ...session, relation: { kind: "evaluator" as const, parentSessionId: workerSessionId } };
  });
}

/**
 * Record the pair. Written straight away (an escalation is a rare event, not a burst), atomically and
 * privately: the file names session ids and paths in the user's own state directory.
 */
export function writeSupervisorEvaluatorRecord(
  workerSessionId: string,
  record: { evaluatorSessionId: string; sessionFile?: string | null; sharedPolicyInitialized?: boolean; initializedPolicies?: SupervisorEvaluatorTriggerKind[]; updatedAt: number },
  filePath = getSupervisorEvaluatorRecordFile(),
): void {
  if (!workerSessionId || !record.evaluatorSessionId) return;
  const records = readSupervisorEvaluatorRecords(filePath);
  const previous = records.get(workerSessionId);
  records.set(workerSessionId, {
    workerSessionId,
    evaluatorSessionId: record.evaluatorSessionId,
    sessionFile: record.sessionFile ?? null,
    sharedPolicyInitialized: record.sharedPolicyInitialized ?? previous?.sharedPolicyInitialized ?? false,
    initializedPolicies: record.initializedPolicies ?? previous?.initializedPolicies ?? [],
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


/** Persist policy only after the evaluator accepted the prompt that introduced it. */
export function markSupervisorEvaluatorPolicyInitialized(
  workerSessionId: string,
  input: { sharedPolicy: boolean; triggerKind: SupervisorEvaluatorTriggerKind },
  filePath = getSupervisorEvaluatorRecordFile(),
): void {
  const existing = readSupervisorEvaluatorRecord(workerSessionId, filePath);
  if (!existing) return;
  const initializedPolicies = existing.initializedPolicies.includes(input.triggerKind)
    ? existing.initializedPolicies
    : [...existing.initializedPolicies, input.triggerKind];
  if (existing.sharedPolicyInitialized && initializedPolicies === existing.initializedPolicies) return;
  writeSupervisorEvaluatorRecord(workerSessionId, {
    ...existing,
    sharedPolicyInitialized: existing.sharedPolicyInitialized || input.sharedPolicy,
    initializedPolicies,
    updatedAt: Date.now(),
  }, filePath);
}
