import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
// The .ts specifiers are what let this module's own test file load under
// `node --experimental-strip-types` (extensionless siblings die at resolution).
import { writePrivateFileAtomicSync } from "./atomic-file.ts";
import { isRecord } from "./is-record.ts";
import type { PendingComposerMessage } from "./composer-queue-types.ts";

/**
 * The composer's outbox on disk: the queued prompts and the steering / follow-up rows that
 * belonged to the last run, keyed by session.
 *
 * Both queues were process memory only — the outbox in the runtime's `globalThis` registry, the
 * steering rows in pi's in-memory `AgentSession` queues. Restarting pi-desk ended the runtime
 * process, and the reader who reopened the session met an empty tray: the prompt they had queued
 * and the steer they had sent mid-run were gone, with nothing in the transcript to show for them.
 *
 * So the outbox is written beside pi-desk's other own state (`<agentDir>/pi-desk/`), the same
 * shape as `lib/supervisor-evaluator-store.ts`: memory answers the fast path, the file answers
 * the process that lost it. The runtime enables the store at boot; steering rows recorded for a
 * session are adopted into its composer queue on the next open, where every existing control
 * (`Send now`, `Recall to input`, edit, delete) already reaches them.
 *
 * The file is a restart-safety copy, bounded: the newest sessions survive, and the in-memory
 * queue stays authoritative (a queue over the disk budget keeps living in the tray for the
 * session's life, it just does not outlive a restart).
 */

export interface ComposerOutboxSteeringEntry {
  id: string;
  message: string;
  images?: Array<{ type: "image"; data: string; mimeType: string }>;
}

export interface ComposerOutboxSteeringSnapshot {
  steering: ComposerOutboxSteeringEntry[];
  followUp: ComposerOutboxSteeringEntry[];
}

type SessionOutboxRecord = {
  updatedAt: number;
  queue: PendingComposerMessage[];
  steering: ComposerOutboxSteeringEntry[];
  followUp: ComposerOutboxSteeringEntry[];
};

/** The store's whole life is bounded: sessions are cheap rows, images are not. */
export const MAX_COMPOSER_OUTBOX_SESSIONS = 200;
/** Serialized budget for one session's record; the oldest rows are the first to fall off disk. */
export const MAX_COMPOSER_OUTBOX_SESSION_BYTES = 8 * 1024 * 1024;
/** Serialized budget for the file; the oldest sessions are the first to fall off disk. */
export const MAX_COMPOSER_OUTBOX_FILE_BYTES = 24 * 1024 * 1024;

const SAVE_DEBOUNCE_MS = 150;

const registry = globalThis as typeof globalThis & { __piComposerOutboxStore?: StoreState };

type StoreState = {
  file: string | null;
  records: Map<string, SessionOutboxRecord>;
  timer: ReturnType<typeof setTimeout> | null;
  exitHookInstalled: boolean;
};

function store(): StoreState {
  const state = registry.__piComposerOutboxStore ??= {
    file: null,
    records: new Map(),
    timer: null,
    exitHookInstalled: false,
  };
  return state;
}

export function getComposerOutboxStoreFile(agentDir: string): string {
  return join(agentDir, "pi-desk", "composer-outbox.json");
}

function parseImages(value: unknown): ComposerOutboxSteeringEntry["images"] {
  if (!Array.isArray(value)) return undefined;
  const images: Array<{ type: "image"; data: string; mimeType: string }> = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    if (item.type !== "image" || typeof item.data !== "string" || typeof item.mimeType !== "string") continue;
    images.push({ type: "image", data: item.data, mimeType: item.mimeType });
  }
  return images.length ? images : undefined;
}

function parseEntry(value: unknown): ComposerOutboxSteeringEntry | null {
  if (!isRecord(value)) return null;
  const message = typeof value.message === "string" ? value.message : "";
  if (!message.trim()) return null;
  const id = typeof value.id === "string" && value.id.trim() ? value.id : randomUUID();
  const images = parseImages(value.images);
  return { id, message, ...(images ? { images } : {}) };
}

function parseRecord(value: unknown): SessionOutboxRecord | null {
  if (!isRecord(value)) return null;
  const queue = Array.isArray(value.queue)
    ? value.queue.map(parseEntry).filter((e): e is ComposerOutboxSteeringEntry => e !== null)
    : [];
  const steering = Array.isArray(value.steering)
    ? value.steering.map(parseEntry).filter((e): e is ComposerOutboxSteeringEntry => e !== null)
    : [];
  const followUp = Array.isArray(value.followUp)
    ? value.followUp.map(parseEntry).filter((e): e is ComposerOutboxSteeringEntry => e !== null)
    : [];
  if (queue.length === 0 && steering.length === 0 && followUp.length === 0) return null;
  const updatedAt = typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt) ? value.updatedAt : Date.now();
  return { updatedAt, queue, steering, followUp };
}

function loadRecords(file: string): Map<string, SessionOutboxRecord> {
  const records = new Map<string, SessionOutboxRecord>();
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return records;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !isRecord(parsed.sessions)) return records;
    for (const [sessionId, value] of Object.entries(parsed.sessions)) {
      if (!sessionId.trim()) continue;
      const record = parseRecord(value);
      if (record) records.set(sessionId, record);
    }
  } catch {
    // A corrupt file is an empty one, like every other pi-desk state file.
    return records;
  }
  evictRecords(records);
  return records;
}

function evictRecords(records: Map<string, SessionOutboxRecord>): void {
  while (records.size > MAX_COMPOSER_OUTBOX_SESSIONS) {
    let oldestKey: string | null = null;
    let oldestAt = Infinity;
    for (const [key, record] of records) {
      if (record.updatedAt < oldestAt) { oldestAt = record.updatedAt; oldestKey = key; }
    }
    if (oldestKey === null) break;
    records.delete(oldestKey);
  }
}

/**
 * Enable the store, read the file, and become the writer for this process. The runtime host
 * calls this at boot; a process that never calls it keeps the old memory-only behaviour (the
 * web process's registry stays a mirror of nothing). Re-configuring re-reads from disk, which
 * is exactly the restart path the tests drive.
 */
export function configureComposerOutboxStore(agentDir: string, log?: (line: string) => void): void {
  const state = store();
  flushComposerOutboxSync();
  const file = getComposerOutboxStoreFile(agentDir);
  state.file = file;
  state.records = loadRecords(file);
  if (!state.exitHookInstalled) {
    state.exitHookInstalled = true;
    process.on("exit", () => flushComposerOutboxSync());
  }
  log?.(`composer outbox store: ${state.records.size} session(s) restored from ${file}`);
}

export function isComposerOutboxStoreEnabled(): boolean {
  return store().file !== null;
}

function saveSoon(state: StoreState): void {
  if (state.timer) return;
  state.timer = setTimeout(() => {
    state.timer = null;
    void saveNow(state);
  }, SAVE_DEBOUNCE_MS);
  state.timer.unref?.();
}

function serializeSession(record: SessionOutboxRecord): { json: string } {
  const trim = (rows: ComposerOutboxSteeringEntry[]) => {
    // Newest rows first: the reader's latest words are the ones worth a restart.
    const rowsOut = [...rows].reverse();
    let json = JSON.stringify(rowsOut);
    while (rowsOut.length > 1 && Buffer.byteLength(json, "utf8") > MAX_COMPOSER_OUTBOX_SESSION_BYTES) {
      rowsOut.pop();
      json = JSON.stringify(rowsOut);
    }
    return json;
  };
  const queue = trim(record.queue as unknown as ComposerOutboxSteeringEntry[]);
  const steering = trim(record.steering);
  const followUp = trim(record.followUp);
  const json = `{"updatedAt":${record.updatedAt},"queue":${queue},"steering":${steering},"followUp":${followUp}}`;
  return { json };
}

function saveNow(state: StoreState): boolean {
  const file = state.file;
  if (!file) return false;
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  evictRecords(state.records);
  // Newest first, each session inside its own budget, the whole file inside the global one.
  const ordered = [...state.records.entries()].sort((a, b) => b[1].updatedAt - a[1].updatedAt);
  const parts: string[] = [];
  let bytes = 0;
  for (const [sessionId, record] of ordered) {
    const { json } = serializeSession(record);
    const entryBytes = Buffer.byteLength(json, "utf8") + sessionId.length + 8;
    if (bytes + entryBytes > MAX_COMPOSER_OUTBOX_FILE_BYTES) break;
    bytes += entryBytes;
    parts.push(`${JSON.stringify(sessionId)}:${json}`);
  }
  const contents = `{"version":1,"sessions":{${parts.join(",")}}}`;
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writePrivateFileAtomicSync(file, contents);
    return true;
  } catch (error) {
    console.error("[pi-web] composer outbox store write failed:", error instanceof Error ? error.message : String(error));
    return false;
  }
}

/** Write every queued change at once (the process is leaving, or the test wants it now). */
export function flushComposerOutboxSync(): boolean {
  const state = store();
  return saveNow(state);
}

/** Items of the persisted composer queue, newest process wins; empty means "no record". */
export function getComposerOutboxQueueItems(sessionId: string): PendingComposerMessage[] {
  const state = store();
  if (!state.file) return [];
  const record = state.records.get(sessionId);
  if (!record || record.queue.length === 0) return [];
  return record.queue.map((item) => ({ ...item }));
}

export function setComposerOutboxQueueItems(sessionId: string, items: readonly PendingComposerMessage[]): void {
  const state = store();
  if (!state.file) return;
  if (items.length === 0) {
    const record = state.records.get(sessionId);
    if (!record) return;
    record.queue = [];
    record.updatedAt = Date.now();
    if (record.steering.length === 0 && record.followUp.length === 0) state.records.delete(sessionId);
  } else {
    const record = state.records.get(sessionId) ?? { updatedAt: Date.now(), queue: [], steering: [], followUp: [] };
    record.queue = items.map((item) => ({ ...item }));
    record.updatedAt = Date.now();
    state.records.set(sessionId, record);
  }
  saveSoon(state);
}

/** After the memory-pressure valve dropped whole queues: rewrite the file from the survivors. */
export function replaceComposerOutboxQueues(snapshot: Iterable<[string, readonly PendingComposerMessage[]]>): void {
  const state = store();
  if (!state.file) return;
  const seen = new Set<string>();
  for (const [sessionId, items] of snapshot) {
    seen.add(sessionId);
    setComposerOutboxQueueItems(sessionId, items);
  }
  // Records the snapshot does not name: their queues no longer exist in memory, so their disk
  // copies go with them (steering rows, if any, still await their next open).
  for (const [sessionId, record] of state.records) {
    if (seen.has(sessionId)) continue;
    record.queue = [];
    record.updatedAt = Date.now();
    if (record.steering.length === 0 && record.followUp.length === 0) state.records.delete(sessionId);
  }
  saveSoon(state);
}

/**
 * Record the steering / follow-up rows exactly as the tray shows them. Called on every
 * `queue_update` (a steer, a delivery, a recall): the last write before the process dies is
 * the state the next open restores. Both lists empty deletes the record.
 */
export function setComposerOutboxSteering(
  sessionId: string,
  steering: readonly ComposerOutboxSteeringEntry[],
  followUp: readonly ComposerOutboxSteeringEntry[],
): void {
  const state = store();
  if (!state.file) return;
  const record = state.records.get(sessionId);
  if (steering.length === 0 && followUp.length === 0) {
    if (!record) return;
    record.steering = [];
    record.followUp = [];
    record.updatedAt = Date.now();
    if (record.queue.length === 0) state.records.delete(sessionId);
  } else {
    const next = record ?? { updatedAt: Date.now(), queue: [], steering: [], followUp: [] };
    next.steering = steering.map((entry) => ({ ...entry }));
    next.followUp = followUp.map((entry) => ({ ...entry }));
    next.updatedAt = Date.now();
    state.records.set(sessionId, next);
  }
  saveSoon(state);
}

/** Take the steering record (it becomes composer rows); the record is gone after the take. */
export function takeComposerOutboxSteering(sessionId: string): ComposerOutboxSteeringSnapshot {
  const state = store();
  if (!state.file) return { steering: [], followUp: [] };
  const record = state.records.get(sessionId);
  if (!record || (record.steering.length === 0 && record.followUp.length === 0)) {
    return { steering: [], followUp: [] };
  }
  const taken = {
    steering: record.steering.map((entry) => ({ ...entry })),
    followUp: record.followUp.map((entry) => ({ ...entry })),
  };
  record.steering = [];
  record.followUp = [];
  record.updatedAt = Date.now();
  if (record.queue.length === 0) state.records.delete(sessionId);
  saveSoon(state);
  return taken;
}

/** Drop a session's whole record (the session file itself is going away). */
export function removeComposerOutboxRecord(sessionId: string): void {
  const state = store();
  if (!state.file) return;
  if (!state.records.delete(sessionId)) return;
  saveSoon(state);
}
