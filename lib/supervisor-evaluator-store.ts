import { closeSync, mkdirSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
// The .ts specifier is what lets this module's own test file load under
// `node --experimental-strip-types`; an extensionless sibling import kills the whole test file at
// resolution (ERR_MODULE_NOT_FOUND), leaving the feature with zero tests running.
import { writePrivateFileAtomicSync } from "./atomic-file.ts";
import { isRecord } from "./is-record.ts";

/**
 * Legacy pairing index for persistent evaluator sessions created by older releases.
 *
 * New evaluations no longer reuse a worker-owned evaluator or write this record file. Each trigger
 * creates a normal branch fork and stores its worker relation in that fork's JSONL metadata. This
 * reader remains so existing persistent evaluator transcripts can still be grouped beneath their
 * workers after an upgrade; the old policy fields are retained only for record compatibility.
 */
export type SupervisorEvaluatorTriggerKind = "blocked" | "stalled" | "background_task" | "subagent_silent";

export interface SupervisorEvaluatorRecord {
  /** Legacy worker id for this persistent evaluator pair. */
  workerSessionId: string;
  /** Legacy persistent evaluator session id. */
  evaluatorSessionId: string;
  /** Legacy JSONL path when last observed; `null` means "resolve it by id". */
  sessionFile: string | null;
  /** Legacy policy-state field; new one-shot forks do not use it. */
  sharedPolicyInitialized: boolean;
  /** Legacy policy-state field; new one-shot forks do not use it. */
  initializedPolicies: SupervisorEvaluatorTriggerKind[];
  /** When this worker last escalated, for the bound's eviction order. */
  updatedAt: number;
}

/** Legacy record bound; new one-shot evaluator forks do not add records. */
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
 * `evaluatorSessionId -> workerSessionId` for legacy persistent evaluator sessions.
 * New one-shot forks are paired from their own JSONL relation marker instead.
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
 * The evaluator's pairing, recovered from its own transcript.
 *
 * The record file is one record **per worker**, written when a pair is taken. Evaluators created
 * before the durable record existed (the era of one new evaluator session per block) have no record
 * at all, and a per-worker file can never express the many evaluators those workers grew: those
 * rows arrived at the sidebar with no relation and painted a top-level row beside their worker
 * (the report "the evaluator sessions are displayed on the same level as their worker session").
 *
 * New one-shot forks carry a hidden custom entry at the end of the inherited branch. It is
 * appended again after the verdict, so a bounded tail read recovers the parent without copying
 * or scanning a large transcript. While the evaluator is live, the runtime reads that marker
 * from its complete in-memory entries instead. Legacy persistent evaluators are paired from their first
 * message using the old brief markers and a bounded head read. Both paths are memoised per process.
 *
 * The parse demands **both** markers: a real conversation a user happens to have named
 * "Evaluator …" (several exist on this machine) quotes no coordinator brief and stays a row of
 * its own, and a self-reference is refused.
 */
export const EVALUATOR_BRIEF_HEAD_BYTES = 32 * 1024;
export const EVALUATOR_RELATION_TAIL_BYTES = 32 * 1024;
export const EVALUATOR_SUMMARY_TAIL_BYTES = 4 * 1024;

/** A bounded head read: bytes, not the whole (potentially megabyte) transcript. */
export function readFileHeadSync(filePath: string, maxBytes = EVALUATOR_BRIEF_HEAD_BYTES): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const buffer = Buffer.alloc(maxBytes);
    const bytesRead = readSync(fd, buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* the head read is a lookup, not a transaction */ }
    }
  }
}

/** A bounded tail read for the evaluator marker appended after the inherited branch. */
export function readFileTailSync(filePath: string, maxBytes = EVALUATOR_RELATION_TAIL_BYTES): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const size = statSync(filePath).size;
    const start = Math.max(0, size - maxBytes);
    const buffer = Buffer.alloc(Math.min(maxBytes, size));
    const bytesRead = readSync(fd, buffer, 0, buffer.length, start);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* the tail read is a lookup, not a transaction */ }
    }
  }
}

/**
 * Is this evaluator's inspection in flight? The transcript answers: the last whole message
 * written is the brief (a user entry) or a tool result and no assistant answer follows it —
 * the model has not spoken yet. That is exactly the fact the chat prints
 * `Waiting for model…` over, and the sidebar's refresh mark is answered by it, not by the
 * live registry alone: a local model legitimately outlives the wrapper's patience for one
 * inspection (measured: 15m26s and 26m for a single read), and the row must keep saying
 * "working" across that window. The verdict answer (an assistant entry) flips it back.
 *
 * The bounded tail read can cut a large answer mid-JSON; only whole lines are parsed, so a
 * window whose last whole message is the brief keeps the mark true until the verdict entry
 * lands. A tail with no message at all answers false — an inherited branch copy is no
 * inspection of its own.
 */
export function evaluatorInspectingFromTail(tailText: string | null): boolean {
  if (!tailText) return false;
  const lines = tailText.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    const record = entry as { type?: unknown; message?: { role?: unknown } };
    if (record.type !== "message") continue;
    const role = record.message?.role;
    if (role === "assistant") return false;
    if (role === "user" || role === "toolResult") return true;
  }
  return false;
}

// The brief's intro as the coordinator wrote it across formats: the article and any qualifying
// word ("a temporary, independent, read-only evaluator") move, the role words do not.
const EVALUATOR_BRIEF_INTRO = /independent, read-only evaluator for a Pi worker session/;
const EVALUATOR_WORKER_ID_LINE = /Worker session ID:\s*([0-9a-fA-F][0-9a-fA-F-]{7,63})/;
const EVALUATOR_ROW_NAME_PREFIXES = ["Evaluator", "Supervisor evaluator"] as const;
const EVALUATOR_PARENT_NEGATIVE_CACHE_MS = 500;

interface EvaluatorParentMemoEntry {
  workerId: string | null;
  checkedAt: number;
}

/** The worker named by a persisted evaluator-fork marker or a legacy inspection brief. */
export function parseEvaluatorBriefWorkerId(text: string): string | null {
  if (!text) return null;
  // One-shot evaluator forks carry a hidden relation entry at the end of the inherited
  // branch (and again after the verdict); legacy sessions carry the old brief in a message.
  for (const line of text.split("\n")) {
    try {
      const entry = JSON.parse(line) as { type?: unknown; customType?: unknown; data?: { parentSessionId?: unknown } };
      if (entry?.type === "custom" && entry.customType === "pi-web:evaluator"
        && typeof entry.data?.parentSessionId === "string"
        && entry.data.parentSessionId.trim()) {
        return entry.data.parentSessionId.trim();
      }
    } catch {
      // Bounded head/tail windows also contain ordinary transcript lines.
    }
  }
  if (!EVALUATOR_BRIEF_INTRO.test(text)) return null;
  const match = EVALUATOR_WORKER_ID_LINE.exec(text);
  const id = match?.[1]?.trim();
  return id ? id : null;
}

/** The memo outlives Next's hot reload, the same reason the session registry does — and it is
 * replaced when this module is (re)evaluated, because the module's code owns the parse rules: a
 * rule change in dev (a reload) must re-derive, never answer from the previous rule's nulls. */
const EVALUATOR_PARENT_MEMO_KEY = "__piEvaluatorParentMemo";
(globalThis as Record<string, unknown>)[EVALUATOR_PARENT_MEMO_KEY] = new Map<string, EvaluatorParentMemoEntry>();
function evaluatorParentMemo(): Map<string, EvaluatorParentMemoEntry> {
  const g = globalThis as Record<string, unknown>;
  let memo = g[EVALUATOR_PARENT_MEMO_KEY] as Map<string, EvaluatorParentMemoEntry> | undefined;
  if (!memo) {
    memo = new Map<string, EvaluatorParentMemoEntry>();
    g[EVALUATOR_PARENT_MEMO_KEY] = memo;
  }
  return memo;
}

/**
 * `evaluatorSessionId -> workerSessionId` for evaluator rows the record file cannot name.
 *
 * Only rows the record does not already pair, that carry no other relation, and whose name reads
 * as an evaluator row are considered. A derived pair is a read-time fact about the transcript, so
 * it never enters the record file (whose one-record-per-worker shape is the escalation reuse
 * contract); the memo keeps it off the disk for every later poll.
 */
export function deriveEvaluatorParents(
  sessions: readonly { id: string; relation?: unknown; name?: string; path?: string; firstMessage?: string; parentSessionId?: string }[],
  knownParents: ReadonlyMap<string, string>,
  options: {
    readHead: (path: string) => string | null;
    readTail?: (path: string, maxBytes?: number) => string | null;
    memo: Map<string, EvaluatorParentMemoEntry>;
    maxMemo?: number;
  },
): Map<string, string> {
  const derived = new Map<string, string>();
  const maxMemo = options.maxMemo ?? 5000;
  // Positive parent matches never expire. Negative matches expire after a short interval so
  // a marker appended at settle can repair a first poll that raced a large in-flight tool result.
  // The bound is a clear, not an eviction: beyond it, rows simply pay one bounded read again.
  if (options.memo.size > maxMemo) options.memo.clear();
  for (const session of sessions) {
    const relationKind = (session.relation as { kind?: unknown } | undefined)?.kind;
    // Pi marks every ordinary branch copy as a generic fork. The evaluator marker is the
    // stronger semantic relation and must replace that generic relation; scheduled/subagent
    // relations remain authoritative and are left untouched.
    if (session.relation && relationKind !== "fork") continue;
    if (knownParents.has(session.id)) continue;
    const name = session.name;
    const evaluatorNamed = Boolean(name && EVALUATOR_ROW_NAME_PREFIXES.some((prefix) => name.startsWith(prefix)));
    // Summary rows defer session_info names, but their parentSession header is already resolved.
    // Probe only those unnamed child sessions for the one-shot marker; ordinary named rows never
    // pay a tail read unless they use the evaluator's title prefix.
    const unnamedChild = !name && (
      typeof session.parentSessionId === "string" || relationKind === "fork"
    );
    if (!evaluatorNamed && !unnamedChild) continue;
    const cached = options.memo.get(session.id);
    if (cached && (cached.workerId !== null || Date.now() - cached.checkedAt < EVALUATOR_PARENT_NEGATIVE_CACHE_MS)) {
      if (cached.workerId && cached.workerId !== session.id) derived.set(session.id, cached.workerId);
      continue;
    }
    let workerId = parseEvaluatorBriefWorkerId(session.firstMessage ?? "");
    // New one-shot forks append their relation marker after the inherited branch, so the
    // current prompt and verdict do not require rewriting or rereading the entire transcript.
    if (!workerId && session.path) {
      const tailBytes = unnamedChild ? EVALUATOR_SUMMARY_TAIL_BYTES : EVALUATOR_RELATION_TAIL_BYTES;
      workerId = parseEvaluatorBriefWorkerId((options.readTail ?? readFileTailSync)(session.path, tailBytes) ?? "");
    }
    // Legacy persistent evaluators put the worker id in their first user message. Only
    // evaluator-named rows need this head fallback; unnamed summary child rows use tail markers.
    if (!workerId && evaluatorNamed && session.path) {
      workerId = parseEvaluatorBriefWorkerId(options.readHead(session.path) ?? "");
    }
    if (workerId === session.id) workerId = null;
    options.memo.set(session.id, { workerId, checkedAt: Date.now() });
    if (workerId) derived.set(session.id, workerId);
  }
  return derived;
}

/** The route's shape: memoised derivation with bounded head/tail reads. */
export function deriveEvaluatorParentsForList(
  sessions: readonly { id: string; relation?: unknown; name?: string; path?: string; firstMessage?: string; parentSessionId?: string }[],
  knownParents: ReadonlyMap<string, string>,
  readHead: (path: string) => string | null = readFileHeadSync,
): Map<string, string> {
  return deriveEvaluatorParents(sessions, knownParents, { readHead, memo: evaluatorParentMemo() });
}

/**
 * Give every evaluator session its `evaluator` relation, so the sidebar folds the judge under the
 * worker it inspects instead of painting a second top-level row beside it.
 *
 * Legacy evaluator pairs still come from the durable record; one-shot forks carry their
 * parent marker in the session JSONL and `deriveEvaluatorParentsForList` recovers it with a
 * bounded tail read. Older persistent evaluator transcripts fall back to their first-message
 * brief. The caller hands all derived pairs here. The record is attached, never
 * copied into the row: a worker whose row is not in this list leaves the evaluator a row of its own,
 * and `lib/sidebar-session-nodes.ts` resolves a missing ancestor by walking the chain.
 *
 * A scheduled or subagent relation keeps precedence. A generic `fork` relation is replaced by
 * `evaluator`, because the evaluator marker carries the more specific parent-child meaning.
 */
export function attachSupervisorEvaluatorRelations<T extends { id: string; relation?: unknown }>(
  sessions: readonly T[],
  parents: ReadonlyMap<string, string> = supervisorEvaluatorParentIndex(),
): T[] {
  if (parents.size === 0) return sessions as T[];
  return sessions.map((session) => {
    const workerSessionId = parents.get(session.id);
    const relationKind = (session.relation as { kind?: unknown } | undefined)?.kind;
    if (!workerSessionId || (session.relation && relationKind !== "fork")) return session;
    return { ...session, relation: { kind: "evaluator" as const, parentSessionId: workerSessionId } };
  });
}

/** Add live evaluator relations without displacing a durable or stronger relation.
 *
 * The runtime can read the evaluator marker from its complete in-memory entry list
 * even after output has pushed the JSONL marker outside the bounded tail window.
 */
export function collectLiveEvaluatorParents(
  sessions: readonly { id: string; relation?: unknown }[],
  knownParents: ReadonlyMap<string, string>,
): Map<string, string> {
  const parents = new Map(knownParents);
  for (const session of sessions) {
    const relation = session.relation as { kind?: unknown; parentSessionId?: unknown } | undefined;
    if (relation?.kind !== "evaluator" || typeof relation.parentSessionId !== "string"
      || !relation.parentSessionId || parents.has(session.id)) continue;
    parents.set(session.id, relation.parentSessionId);
  }
  return parents;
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
