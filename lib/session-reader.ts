import {
  CURRENT_SESSION_VERSION,
  SessionManager,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { closeSync, type Dirent, fstatSync, openSync, readSync, statSync } from "fs";
import { open, readdir } from "fs/promises";
import { isAbsolute, join, normalize as normalizePath, relative, resolve as resolvePath, sep } from "path";
import type { AgentMessage, SessionEntry, SessionHeader, SessionInfo, SessionContext } from "./types";
import { normalizeToolCalls } from "./normalize";
import { withoutMessageSignatures } from "./message-signatures";
import { isMessageGroupAnchor } from "./message-display";
import { BACKGROUND_TASK_NOTIFICATION_CUSTOM_TYPE } from "./background-tasks/notification.ts";
import { SUPERVISOR_NOTICE_CUSTOM_TYPE } from "./supervisor-notice.ts";
import { deferThinkingBlocks, deferToolResultBase64Images } from "./deferred-message-content";
import { capEventPayloadJson } from "./event-payload-limit.ts";
import { projectIdentityKey } from "./project-identity";
import { sessionPathKey } from "./session-path";
import { skillExpansionToCommand } from "./slash-display";
import { projectToolResultDetails, slimToolResultMessage } from "./tool-result-details";
import { openSlimSessionManager } from "./session-slim-load";
import { registerCachePruner } from "./cache-registry.ts";
import { resolveProject, type ProjectInfo } from "./worktree";
import { readSubagentRun, SUBAGENT_META_TYPE } from "./subagents";
import { readSideRelation } from "./side-session";
import { checkSessionMembership, listSessionsIncremental, scanSessionFileInfo, type ScannedSessionInfo } from "./session-list-scanner";
import { isChatFolderPath, isChatWorkspacePath } from "./chat-workspace";
import { SESSION_ID_PATTERN } from "./session-ui-state-shared";
import { isRecord } from "./is-record.ts";
import { normalizeEvaluatorRowName } from "./supervisor-evaluator-title.ts";

export { getAgentDir };

const SESSION_HEADER_MAX_BYTES = 64 * 1024;
const SESSION_RELATION_MAX_BYTES = 256 * 1024;
const SESSION_RELATION_MAX_LINES = 2;
const SESSION_RESULT_MAX_BYTES = 256 * 1024;
// Bounded probe for the newest entry id; never reads a whole session file.
const SESSION_TAIL_PROBE_MAX_BYTES = 64 * 1024;

function readBoundedLines(filePath: string, maxBytes: number, maxLines: number): string[] {
  const fd = openSync(filePath, "r");
  try {
    const chunks: Buffer[] = [];
    let position = 0;
    let newlineCount = 0;
    let reachedEof = false;

    while (position < maxBytes && newlineCount < maxLines) {
      const buffer = Buffer.allocUnsafe(Math.min(4096, maxBytes - position));
      const bytesRead = readSync(fd, buffer, 0, buffer.length, position);
      if (bytesRead === 0) {
        reachedEof = true;
        break;
      }
      position += bytesRead;
      const data = buffer.subarray(0, bytesRead);
      let end = data.length;
      for (let index = 0; index < data.length; index += 1) {
        if (data[index] !== 0x0a) continue;
        newlineCount += 1;
        if (newlineCount === maxLines) {
          end = index + 1;
          break;
        }
      }
      chunks.push(data.subarray(0, end));
    }

    const source = Buffer.concat(chunks).toString("utf8");
    const lines = source.split("\n");
    if (!reachedEof && !source.endsWith("\n")) lines.pop();
    if (lines.at(-1) === "") lines.pop();
    return lines.map((line) => line.endsWith("\r") ? line.slice(0, -1) : line);
  } finally {
    closeSync(fd);
  }
}

function readBoundedTailLines(filePath: string, maxBytes: number): string[] {
  const fd = openSync(filePath, "r");
  try {
    const fileSize = fstatSync(fd).size;
    const start = Math.max(0, fileSize - maxBytes);
    const buffer = Buffer.allocUnsafe(fileSize - start);
    const bytesRead = readSync(fd, buffer, 0, buffer.length, start);
    if (bytesRead === 0) return [];

    const lines = buffer.subarray(0, bytesRead).toString("utf8").split("\n");
    if (start > 0) {
      const previousByte = Buffer.allocUnsafe(1);
      readSync(fd, previousByte, 0, 1, start - 1);
      if (previousByte[0] !== 0x0a) lines.shift();
    }
    if (lines.at(-1) === "") lines.pop();
    return lines.map((line) => line.endsWith("\r") ? line.slice(0, -1) : line);
  } finally {
    closeSync(fd);
  }
}

function parseSessionEntries(lines: readonly string[]): SessionEntry[] {
  return lines.flatMap((line) => {
    try {
      const entry = JSON.parse(line) as SessionEntry;
      return [entry];
    } catch {
      return [];
    }
  });
}

/**
 * Entry id carried by one serialized JSONL line, or undefined when the line is
 * the session header, malformed, or a torn trailing write mid-append.
 *
 * The header carries the session id rather than an entry id, and the SDK's entry
 * index excludes it — treating it as an entry would evict a fresh wrapper.
 */
function readEntryId(line: string): string | undefined {
  try {
    const entry = JSON.parse(line) as { type?: unknown; id?: unknown };
    if (entry.type === "session") return undefined;
    return typeof entry.id === "string" && entry.id ? entry.id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Newest entry id recorded on disk, read from a bounded tail so large sessions
 * stay cheap. Undefined when the file is absent (a wrapper that has not flushed
 * its first message yet) or unreadable.
 *
 * Used only on ?force=1 session reads (mount / page refresh). An id the
 * in-memory wrapper never saw means another pi process appended to the file.
 */
export function readLatestSessionEntryId(filePath: string | undefined): string | undefined {
  if (!filePath) return undefined;
  let lines: string[];
  try {
    lines = readBoundedTailLines(filePath, SESSION_TAIL_PROBE_MAX_BYTES);
  } catch {
    return undefined;
  }
  // Walk backwards so a torn trailing line falls back to the previous entry.
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const entryId = readEntryId(lines[index]);
    if (entryId) return entryId;
  }
  return undefined;
}

function readSessionRelationEntries(filePath: string): SessionEntry[] {
  const prefixEntries = parseSessionEntries(
    readBoundedLines(filePath, SESSION_RELATION_MAX_BYTES, SESSION_RELATION_MAX_LINES).slice(1),
  );
  const isSubagent = prefixEntries.some((entry) => (
    entry.type === "custom" && entry.customType === SUBAGENT_META_TYPE
  ));
  if (!isSubagent) return prefixEntries;

  return [
    ...prefixEntries,
    ...parseSessionEntries(readBoundedTailLines(filePath, SESSION_RESULT_MAX_BYTES)),
  ];
}

export async function attachSessionProjectInfo(sessions: SessionInfo[]): Promise<SessionInfo[]> {
  const uniqueCwds = [...new Set(sessions.map((s) => s.cwd).filter(Boolean))];
  const projectByCwd = new Map<string, ProjectInfo>();
  await Promise.all(uniqueCwds.map(async (cwd) => {
    if (isChatWorkspacePath(cwd)) return;
    projectByCwd.set(cwd, await resolveProject(cwd));
  }));

  return sessions.map((session) => {
    if (isChatWorkspacePath(session.cwd)) {
      return {
        ...session,
        workspaceKind: "chat" as const,
        ...(isChatFolderPath(session.cwd) ? { chatFolder: true } : {}),
        projectRoot: undefined,
        projectKey: undefined,
        branch: undefined,
        isWorktree: undefined,
      };
    }
    const project = session.cwd ? projectByCwd.get(session.cwd) : undefined;
    const projectRoot = project?.projectRoot ?? session.cwd;
    return {
      ...session,
      workspaceKind: "project" as const,
      projectRoot,
      projectKey: projectIdentityKey(projectRoot),
      ...(project?.branch ? { branch: project.branch } : {}),
      ...(project?.isWorktree ? { isWorktree: true } : {}),
    };
  });
}

export function mergeSessionLists(
  persistedSessions: SessionInfo[],
  supplementalSessions: SessionInfo[],
): SessionInfo[] {
  const byId = new Map(supplementalSessions.map((session) => [session.id, session]));
  // A disk scan is authoritative once the JSONL exists. In particular, this
  // replaces a transient registry snapshot without briefly rendering two rows.
  for (const session of persistedSessions) byId.set(session.id, session);
  return [...byId.values()].sort((a, b) => b.modified.localeCompare(a.modified));
}

type ScannedSubagent = NonNullable<ReturnType<typeof readSubagentRun>>;
type ScannedSide = NonNullable<ReturnType<typeof readSideRelation>>;

/**
 * A subagent's run or a side chat's parent, read from its file, per scanned
 * row. The scanner hands back the same row object while the file's size and
 * mtime stay the same and a new one once they change, so the row is the cache
 * key: every list rebuild re-read ~140 subagent files synchronously (~36 ms of
 * blocked event loop) though only the session that just ran had changed.
 */
const scannedSubagentRuns = new WeakMap<ScannedSessionInfo, { subagent: ScannedSubagent | null; side: ScannedSide | null }>();

function resolveScannedSessionRelation(
  scanned: ScannedSessionInfo,
  pathToId: Map<string, string>,
): { originSessionId?: string; subagent: ScannedSubagent | null; side: ScannedSide | null } {
  const originSessionId = scanned.parentSessionPath
    ? pathToId.get(sessionPathKey(scanned.parentSessionPath))
    : undefined;
  if (!scanned.parentSessionPath) return { originSessionId, subagent: null, side: null };

  const cached = scannedSubagentRuns.get(scanned);
  if (cached !== undefined) return { originSessionId, ...cached };
  try {
    const relationEntries = readSessionRelationEntries(scanned.path);
    const subagent = readSubagentRun(relationEntries, scanned.id, scanned.path);
    const side = subagent ? null : readSideRelation(relationEntries);
    const resolved = { subagent, side };
    scannedSubagentRuns.set(scanned, resolved);
    return { originSessionId, ...resolved };
  } catch {
    // Malformed or concurrently removed session: read it again next time.
    return { originSessionId, subagent: null, side: null };
  }
}

/**
 * The list's first message is for the row title and the subagent filter, never
 * the whole prompt: a pasted document or an expanded skill made one row 300 KB
 * and the list several MB, fetched again by every open tab after each run. A
 * skill expansion goes as the /skill: command its row shows; any other text is
 * cut to CATALOG_FIRST_MESSAGE_MAX code units, never splitting a surrogate pair.
 */
const CATALOG_FIRST_MESSAGE_MAX = 500;

export function catalogFirstMessage(text: string): string {
  const display = skillExpansionToCommand(text) ?? text;
  if (display.length <= CATALOG_FIRST_MESSAGE_MAX) return display;
  const last = display.charCodeAt(CATALOG_FIRST_MESSAGE_MAX - 1);
  return display.slice(0, last >= 0xd800 && last <= 0xdbff ? CATALOG_FIRST_MESSAGE_MAX - 1 : CATALOG_FIRST_MESSAGE_MAX);
}

function mapScannedSession(
  scanned: ScannedSessionInfo,
  pathToId: Map<string, string>,
): SessionInfo {
  cacheSessionPath(scanned.id, scanned.path);
  const { originSessionId, subagent, side } = resolveScannedSessionRelation(scanned, pathToId);
  const detailsPending = scanned.detailsPending === true;
  return {
    path: scanned.path,
    id: scanned.id,
    cwd: scanned.cwd,
    name: normalizeEvaluatorRowName(scanned.name),
    created: scanned.created.toISOString(),
    modified: scanned.modified.toISOString(),
    messageCount: scanned.messageCount,
    ...(scanned.compactionCount ? { compactionCount: scanned.compactionCount } : {}),
    // A pending row has no first message yet; the placeholder would read as a
    // real "(no messages)" session until the details arrive.
    firstMessage: detailsPending && !scanned.firstMessage
      ? ""
      : catalogFirstMessage(scanned.firstMessage || "(no messages)"),
    parentSessionId: originSessionId,
    ...(subagent
      ? { relation: { kind: "subagent" as const, parentSessionId: subagent.parentSessionId, profile: subagent.profile, description: subagent.description, status: subagent.status } }
      : side
        ? { relation: { kind: "side" as const, ...side } }
        : scanned.parentSessionPath
          ? { relation: { kind: "fork" as const, ...(originSessionId ? { originSessionId } : {}) } }
          : {}),
    transient: false,
    ...(detailsPending ? { detailsPending: true } : {}),
  };
}

async function buildSessionList(scanned: ScannedSessionInfo[]): Promise<SessionInfo[]> {
  const pathToId = new Map<string, string>();
  for (const session of scanned) pathToId.set(sessionPathKey(session.path), session.id);
  return attachSessionProjectInfo(scanned.map((session) => mapScannedSession(session, pathToId)));
}

/**
 * One session's catalogue row, read the way listAllSessions() reads it
 * (project info, `modified` as the last message time), so the row a caller
 * shows at once is not moved by the next list refresh. Only the file itself
 * is scanned: a fork's `originSessionId` is the caller's to add.
 */
export async function readSessionInfo(filePath: string): Promise<SessionInfo | null> {
  const scanned = await scanSessionFileInfo(filePath);
  return scanned ? (await buildSessionList([scanned]))[0] ?? null : null;
}

async function loadAllSessions(): Promise<SessionInfo[]> {
  return buildSessionList(await listSessionsIncremental());
}

/**
 * Return a cheap catalogue for the first paint. Changed files contribute only
 * header/stat metadata; a normal listAllSessions() call hydrates the exact
 * counts, names, and first messages afterwards.
 */
export async function listSessionSummaries(): Promise<SessionInfo[]> {
  return buildSessionList(await listSessionsIncremental({ deferDetails: true }));
}

export async function listAllSessions(options: { force?: boolean; allowStale?: boolean } = {}): Promise<SessionInfo[]> {
  if (options.force) invalidateSessionListCache();
  const generation = globalThis.__piSessionListGeneration ?? 0;

  // Return cached result if still fresh (avoids re-scanning session files
  // and re-spawning git processes on every page load).
  const cache = globalThis.__piSessionListCache;
  if (cache && cache.generation === generation && Date.now() - cache.ts < SESSION_LIST_CACHE_TTL_MS) {
    return cache.data;
  }

  // Callers that only need session metadata — mapping search hits onto sidebar
  // rows, for example — can take the previous scan and let the rebuild happen in
  // the background. A rebuild costs hundreds of milliseconds because it re-reads
  // every forked and subagent session, and it is triggered by ordinary agent
  // activity rather than by anything the caller did.
  if (options.allowStale && cache) {
    void listAllSessions().catch(() => undefined);
    return cache.data;
  }

  // Coalescing dedup: concurrent callers share the same in-flight promise
  // only while it belongs to the current cache generation.
  if (globalThis.__piSessionListPromise && globalThis.__piSessionListPromiseGeneration === generation) {
    return globalThis.__piSessionListPromise;
  }

  const loadPromise = loadAllSessions().then((data) => {
    // If a mutation invalidated this scan, make this caller join (or start) a
    // scan for the current generation. Returning the stale result here made a
    // refresh race indistinguishable from a successful refresh.
    if ((globalThis.__piSessionListGeneration ?? 0) !== generation) {
      return listAllSessions();
    }
    globalThis.__piSessionListCache = { data, ts: Date.now(), generation };
    return data;
  });
  const trackedPromise = loadPromise.finally(() => {
    if (globalThis.__piSessionListPromise === trackedPromise) {
      globalThis.__piSessionListPromise = undefined;
      globalThis.__piSessionListPromiseGeneration = undefined;
    }
  });

  globalThis.__piSessionListPromise = trackedPromise;
  globalThis.__piSessionListPromiseGeneration = generation;
  return trackedPromise;
}

// ============================================================================
// Session path caches, stored in globalThis for hot-reload safety.
// ============================================================================
declare global {
  var __piSessionPathCache: Map<string, string> | undefined;
  var __piPathToSessionIdCache: Map<string, string> | undefined;
  var __piSessionListPromise: Promise<SessionInfo[]> | undefined;
  var __piSessionListPromiseGeneration: number | undefined;
  var __piSessionListGeneration: number | undefined;
  var __piSessionListCache: { data: SessionInfo[]; ts: number; generation: number } | undefined;
}

const SESSION_LIST_CACHE_TTL_MS = 30_000;

function defaultSessionsDir(): string {
  return join(getAgentDir(), "sessions");
}

function resolvePathWithinDefaultSessions(
  filePath: string,
  sessionsDir = resolvePath(defaultSessionsDir()),
): string | null {
  const candidatePath = resolvePath(filePath);
  const relativePath = relative(sessionsDir, candidatePath);
  return relativePath !== ""
    && relativePath !== ".."
    && !relativePath.startsWith(`..${sep}`)
    && !isAbsolute(relativePath)
    ? candidatePath
    : null;
}

async function findSessionPathById(sessionId: string): Promise<string | null> {
  // The filename is only a candidate hint; the bounded header check remains
  // authoritative so future layouts and malformed files use the full fallback.
  if (!SESSION_ID_PATTERN.test(sessionId)) return null;

  let projectDirs: Dirent[];
  const sessionsDir = resolvePath(defaultSessionsDir());
  try {
    projectDirs = await readdir(sessionsDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const suffix = `_${sessionId}.jsonl`;
  let match: string | undefined;
  for (const projectDir of projectDirs) {
    if (!projectDir.isDirectory() && !projectDir.isSymbolicLink()) continue;
    const projectPath = resolvePathWithinDefaultSessions(
      join(sessionsDir, projectDir.name),
      sessionsDir,
    );
    if (!projectPath) continue;

    let files: string[];
    try {
      files = await readdir(projectPath);
    } catch {
      continue;
    }

    for (const file of files) {
      if (!file.endsWith(suffix)) continue;
      const candidate = resolvePathWithinDefaultSessions(
        join(projectPath, file),
        sessionsDir,
      );
      if (!candidate) continue;
      try {
        if (readSessionHeader(candidate)?.id !== sessionId) continue;
      } catch {
        continue;
      }
      // Do not choose between duplicate candidates; retain the existing
      // catalogue fallback for its current resolution semantics.
      if (match && match !== candidate) return null;
      match = candidate;
    }
  }

  return match ?? null;
}

function findSessionIdByPath(filePath: string): string | undefined {
  if (!filePath.endsWith(".jsonl")) return undefined;
  const candidate = resolvePathWithinDefaultSessions(filePath);
  if (!candidate) return undefined;
  try {
    const sessionId = readSessionHeader(candidate)?.id;
    if (!sessionId) return undefined;
    cacheSessionPath(sessionId, candidate);
    return sessionId;
  } catch {
    return undefined;
  }
}

export function invalidateSessionListCache(): void {
  globalThis.__piSessionListGeneration = (globalThis.__piSessionListGeneration ?? 0) + 1;
  // The previous scan is kept, not discarded: it is no longer fresh, but it is
  // still a complete catalogue apart from sessions created moments ago. Callers
  // that pass `allowStale` read it instead of paying for a rebuild.
}

export function getSessionListVersion(): number {
  // Session files another process (the pi CLI) creates or deletes bump no
  // version. Every poll of the version may start a filename check instead.
  void checkSessionMembership(defaultSessionsDir(), invalidateSessionListCache);
  return globalThis.__piSessionListGeneration ?? 0;
}

function getPathCache(): Map<string, string> {
  if (!globalThis.__piSessionPathCache) globalThis.__piSessionPathCache = new Map();
  return globalThis.__piSessionPathCache;
}

function getPathToIdCache(): Map<string, string> {
  if (!globalThis.__piPathToSessionIdCache) globalThis.__piPathToSessionIdCache = new Map();
  return globalThis.__piPathToSessionIdCache;
}

/**
 * The path caches join the pruner contract (lib/cache-registry.ts). They are small —
 * one id→path pair per session the process has ever resolved — but they outlive every
 * session, and a runtime that serves a person for months resolves thousands of them.
 * The bytes are the strings themselves (2 per character, the UTF-16 rule every bound
 * in this app counts by); the drop is oldest-insertion-first, and a dropped pair costs
 * one targeted file scan to re-resolve, which is what `resolveSessionPath` does on a
 * miss today.
 */
registerCachePruner({
  name: "session-path-cache",
  bytes() {
    let total = 0;
    for (const [id, filePath] of getPathCache()) total += (id.length + filePath.length) * 2;
    for (const [pathKey, id] of getPathToIdCache()) total += (pathKey.length + id.length) * 2;
    return total;
  },
  prune(targetBytes: number): number {
    let current = this.bytes();
    if (current <= targetBytes) return 0;
    const pathCache = getPathCache();
    const reverseCache = getPathToIdCache();
    let freed = 0;
    for (const [id, filePath] of pathCache) {
      if (current <= targetBytes) break;
      pathCache.delete(id);
      const pathKey = sessionPathKey(filePath);
      if (reverseCache.get(pathKey) === id) reverseCache.delete(pathKey);
      const cost = (id.length + filePath.length) * 2;
      current -= cost;
      freed += cost;
    }
    return freed;
  },
});

// ---------------------------------------------------------------------------
// Read-only SessionManager cache.
//
// Opening a large session (SessionManager.open -> full JSONL parse + index
// build) costs 150ms for a small session and ~1.1s for an 82MB one. Detail/
// context/pagination routes re-open the same file on every request whenever no
// live runtime wrapper exists, so a fingerprint-validated cache turns repeat
// opens into ~1ms map hits.
//
// Budget: a count cap alone is not enough. Parsed entries retain roughly the
// file's own size in heap (measured: an 82MB session holds ~94MB), so twelve
// large sessions would pin ~1.1GB. Entries are therefore also capped by the
// summed on-disk size of the cached files, and a single session larger than
// SM_CACHE_LIMITS.maxFileBytes is served fresh instead of being cached — one
// oversize session must not evict every useful entry.
//
// Safety: cached managers are READ-ONLY views. Any write path must go through
// a live wrapper or SessionManager.open directly — call openSessionManager
// with { mutable: true } (bypasses the cache) for those. The fingerprint
// (size + mtimeMs) invalidates on external appends (TUI writes), and
// invalidateSessionManagerCache(filePath) is called on delete/rename.
// ---------------------------------------------------------------------------

interface SmCacheEntry {
  sm: unknown;
  fingerprint: string;
  /** On-disk size, the proxy for this entry's retained heap. */
  bytes: number;
}

declare global {
  var __piSmCache: Map<string, SmCacheEntry> | undefined;
}

/**
 * Cache budget. Exported so tests can shrink it to values they can actually
 * produce on disk; production never reassigns these.
 */
export const SM_CACHE_LIMITS = {
  /** Most sessions held at once. */
  maxEntries: 8,
  /**
   * Summed on-disk size of cached sessions. The budget is a heap decision, not a
   * count: at the measured 1.15–1.2x ratio this is ~115 MB of heap for the
   * sessions a person is reading, on a server whose heap ceiling is
   * bin/server-flags.js's, next to the loaded transcripts (lib/rpc-manager.ts)
   * and the SSE backlogs. The old 256 MB was set before anything in the app
   * measured a heap, and a measured browsing run pinned 158.9 MB here alone
   * (scripts/memory-bench.mjs).
   */
  maxTotalBytes: 96 * 1024 * 1024,
  /** A session larger than this is never cached — it would evict everything else. */
  maxFileBytes: 32 * 1024 * 1024,
};

function getSmCache(): Map<string, SmCacheEntry> {
  if (!globalThis.__piSmCache) globalThis.__piSmCache = new Map();
  return globalThis.__piSmCache;
}

function sessionFileStats(filePath: string): { fingerprint: string; bytes: number } | null {
  try {
    const stats = statSync(filePath);
    return { fingerprint: `${stats.size}:${stats.mtimeMs}`, bytes: stats.size };
  } catch {
    return null;
  }
}

/** Evict least-recently-used entries until both the count and byte caps hold. */
function evictSmCache(cache: Map<string, SmCacheEntry>): void {
  let total = 0;
  for (const entry of cache.values()) total += entry.bytes;
  while (cache.size > SM_CACHE_LIMITS.maxEntries || total > SM_CACHE_LIMITS.maxTotalBytes) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    total -= cache.get(oldestKey)?.bytes ?? 0;
    cache.delete(oldestKey);
  }
}

/** What the read-only view cache holds, in session-file bytes. */
export function sessionManagerCacheBytes(): number {
  let total = 0;
  for (const entry of getSmCache().values()) total += entry.bytes;
  return total;
}

/**
 * Give the read-only view cache back down to `targetBytes`, oldest file first.
 * The pressure valve calls this (lib/server-memory.ts); nothing is lost that the
 * next read cannot refetch from disk, which is what a cache is for.
 */
export function shrinkSessionManagerCache(targetBytes: number): number {
  const cache = getSmCache();
  const before = sessionManagerCacheBytes();
  let total = before;
  while (total > Math.max(0, targetBytes)) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    total -= cache.get(oldestKey)?.bytes ?? 0;
    cache.delete(oldestKey);
  }
  return Math.max(0, before - total);
}

registerCachePruner({
  name: "read-only session views",
  bytes: sessionManagerCacheBytes,
  prune: shrinkSessionManagerCache,
});

/**
 * Project every tool result's details in place (see lib/tool-result-details.ts).
 * Mutating is safe only because the manager is a cached read-only view whose
 * entries are never written back. Returns whether anything was dropped.
 */
function slimCachedEntries(sm: SessionManager): boolean {
  let slimmed = false;
  for (const entry of sm.getEntries()) {
    if (entry.type !== "message") continue;
    const message = entry.message as unknown as { role?: unknown; details?: unknown };
    if (message.role !== "toolResult" || message.details === undefined) continue;
    const projected = projectToolResultDetails(message.details);
    if (projected === message.details) continue;
    if (projected === undefined) delete message.details;
    else message.details = projected;
    slimmed = true;
  }
  return slimmed;
}

/** Retained size after slimming: the file size is no longer a fair proxy. */
function estimateRetainedBytes(sm: SessionManager, fileBytes: number): number {
  try {
    let bytes = 0;
    for (const entry of sm.getEntries()) bytes += JSON.stringify(entry).length;
    return Math.min(bytes, fileBytes);
  } catch {
    return fileBytes;
  }
}

export function invalidateSessionManagerCache(filePath?: string): void {
  const cache = getSmCache();
  if (filePath === undefined) {
    cache.clear();
    return;
  }
  cache.delete(sessionPathKey(filePath));
}

/**
 * Open a session file, reusing a cached read-only SessionManager when the
 * on-disk fingerprint is unchanged. Pass { mutable: true } when the caller
 * intends to append/branch/rewrite — that path always opens fresh.
 */
export function openSessionManager(
  filePath: string,
  options: { mutable?: boolean } = {},
): SessionManager {
  if (options.mutable) return SessionManager.open(filePath, undefined);

  const cache = getSmCache();
  const pathKey = sessionPathKey(filePath);
  const stats = sessionFileStats(filePath);
  if (stats === null) {
    cache.delete(pathKey);
    return SessionManager.open(filePath, undefined);
  }

  const cached = cache.get(pathKey);
  if (cached && cached.fingerprint === stats.fingerprint) {
    // LRU touch.
    cache.delete(pathKey);
    cache.set(pathKey, cached);
    return cached.sm as SessionManager;
  }

  const sm = openSlimSessionManager(filePath) ?? SessionManager.open(filePath, undefined);
  // Cached managers are read-only views, and nothing reads a cached entry's
  // tool-result details beyond what the UI renders, so drop the rest before
  // the entry is retained. Extension payloads (browser DOM outlines) can be
  // 97% of a file; without this a 140MB session was never cacheable and paid
  // a full re-parse on every open.
  const bytes = slimCachedEntries(sm) ? estimateRetainedBytes(sm, stats.bytes) : stats.bytes;
  if (bytes > SM_CACHE_LIMITS.maxFileBytes) {
    // Too large to hold: drop any stale entry for this path and serve fresh.
    cache.delete(pathKey);
    return sm;
  }
  cache.set(pathKey, { sm, fingerprint: stats.fingerprint, bytes });
  evictSmCache(cache);
  return sm;
}

export async function resolveSessionPath(sessionId: string): Promise<string | null> {
  const cached = getPathCache().get(sessionId);
  if (cached) return cached;

  const targetedPath = await findSessionPathById(sessionId);
  if (targetedPath) {
    cacheSessionPath(sessionId, targetedPath);
    return getPathCache().get(sessionId) ?? null;
  }

  // Unknown layouts, malformed candidates, and duplicate IDs retain the
  // existing authoritative catalogue scan instead of negative-caching a miss.
  await listAllSessions();
  return getPathCache().get(sessionId) ?? null;
}

export async function resolveSessionIdByPath(filePath: string): Promise<string | undefined> {
  const pathKey = sessionPathKey(filePath);
  const cached = getPathToIdCache().get(pathKey);
  if (cached) return cached;

  const targetedId = findSessionIdByPath(filePath);
  if (targetedId) return targetedId;

  await listAllSessions();
  return getPathToIdCache().get(pathKey);
}

export function cacheSessionPath(sessionId: string, filePath: string): void {
  const normalizedPath = normalizePath(filePath);
  const pathKey = sessionPathKey(normalizedPath);
  const pathCache = getPathCache();
  const reverseCache = getPathToIdCache();
  const previousPath = pathCache.get(sessionId);
  const previousPathKey = previousPath ? sessionPathKey(previousPath) : undefined;
  const previousSessionId = reverseCache.get(pathKey);
  const previousOwnerPath = previousSessionId ? pathCache.get(previousSessionId) : undefined;
  if (previousPathKey && previousPathKey !== pathKey && reverseCache.get(previousPathKey) === sessionId) {
    reverseCache.delete(previousPathKey);
  }
  if (
    previousSessionId &&
    previousSessionId !== sessionId &&
    previousOwnerPath &&
    sessionPathKey(previousOwnerPath) === pathKey
  ) {
    pathCache.delete(previousSessionId);
  }
  pathCache.set(sessionId, normalizedPath);
  reverseCache.set(pathKey, sessionId);
}

export function invalidateSessionPathCache(sessionId: string): void {
  const pathCache = getPathCache();
  const reverseCache = getPathToIdCache();
  const filePath = pathCache.get(sessionId);
  pathCache.delete(sessionId);
  const pathKey = filePath ? sessionPathKey(filePath) : undefined;
  if (pathKey && reverseCache.get(pathKey) === sessionId) {
    reverseCache.delete(pathKey);
  }
}

export function readSessionHeader(filePath: string): SessionHeader | null {
  const firstLine = readBoundedLines(filePath, SESSION_HEADER_MAX_BYTES, 1)[0]?.trimEnd();
  if (!firstLine) return null;
  try {
    const header = JSON.parse(firstLine) as SessionHeader;
    return header.type === "session" ? header : null;
  } catch {
    return null;
  }
}

export function getSessionEntries(filePath: string): SessionEntry[] {
  const entries = openSessionManager(filePath).getEntries();
  return entries as unknown as SessionEntry[];
}

const SESSION_ENTRY_SCAN_CHUNK_BYTES = 1024 * 1024;

/**
 * One entry of a session file by id, for routes that answer from a single entry (a deferred
 * thinking block or tool-result image).
 *
 * A file the read-only cache can hold goes through it, as every other read does. A larger one
 * is never cached, so opening it again for each lazy image re-parsed the whole file into the heap
 * (#1812); it is scanned line by line instead and only a line that contains the id as a JSON
 * string is parsed. A legacy file (header version below pi's current one) still goes through
 * `SessionManager`, whose migration gives entries their ids and rewrites the file.
 */
export async function readSessionEntry(filePath: string, entryId: string): Promise<SessionEntry | undefined> {
  if (!entryId) return undefined;
  const stats = sessionFileStats(filePath);
  if (stats === null || stats.bytes <= SM_CACHE_LIMITS.maxFileBytes) {
    return openSessionManager(filePath).getEntry(entryId) as SessionEntry | undefined;
  }
  const header = readSessionHeader(filePath);
  if (!header || (header.version ?? 1) < CURRENT_SESSION_VERSION) {
    return openSessionManager(filePath).getEntry(entryId) as SessionEntry | undefined;
  }
  return scanSessionEntry(filePath, entryId);
}

async function scanSessionEntry(filePath: string, entryId: string): Promise<SessionEntry | undefined> {
  // pi writes each entry with JSON.stringify, so its id appears as exactly this literal. Other
  // lines may hold it too (a child's parentId, a label's targetId, text): the parse decides.
  const needle = Buffer.from(JSON.stringify(entryId));
  const handle = await open(filePath, "r");
  try {
    const chunk = Buffer.allocUnsafe(SESSION_ENTRY_SCAN_CHUNK_BYTES);
    // Copies of the current line's earlier pieces when it spans reads (the next read reuses `chunk`).
    let pending: Buffer[] = [];
    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      const data = chunk.subarray(0, bytesRead);
      let lineStart = 0;
      for (let newline = data.indexOf(0x0a); newline !== -1; newline = data.indexOf(0x0a, lineStart)) {
        const entry = matchSessionEntryLine(pending, data.subarray(lineStart, newline), needle, entryId);
        if (entry) return entry;
        pending = [];
        lineStart = newline + 1;
      }
      if (lineStart < data.length) pending.push(Buffer.from(data.subarray(lineStart)));
    }
    return matchSessionEntryLine(pending, Buffer.alloc(0), needle, entryId);
  } finally {
    await handle.close();
  }
}

function matchSessionEntryLine(
  pending: readonly Buffer[],
  rest: Buffer,
  needle: Buffer,
  entryId: string,
): SessionEntry | undefined {
  const line = pending.length === 0 ? rest : Buffer.concat([...pending, rest]);
  if (line.indexOf(needle) === -1) return undefined;
  try {
    // Malformed lines are skipped, as pi's loader skips them.
    const entry: unknown = JSON.parse(line.toString("utf8"));
    return isRecord(entry) && entry.type !== "session" && entry.id === entryId
      ? entry as unknown as SessionEntry
      : undefined;
  } catch {
    return undefined;
  }
}

export function getLatestModelChange(entries: SessionEntry[]): SessionContext["model"] {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type === "model_change") {
      return { provider: entry.provider, modelId: entry.modelId };
    }
  }
  return null;
}

/** Model from the newest assistant response metadata — the fallback the
 *  pre-wrapper UI displays when a session has no model_change entries. */
export function getLatestResponseModel(entries: SessionEntry[]): SessionContext["model"] {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type === "message" && entry.message.role === "assistant") {
      const message = entry.message as { provider?: unknown; model?: unknown };
      if (typeof message.provider === "string" && typeof message.model === "string") {
        return { provider: message.provider, modelId: message.model };
      }
    }
  }
  return null;
}

export function getSessionSettings(entries: SessionEntry[], leafId?: string | null): Pick<SessionContext, "thinkingLevel" | "model"> {
  if (leafId === null) return { thinkingLevel: "off", model: null };
  const branch = sliceActiveBranch(entries, leafId ?? null, entries.length);
  let thinkingLevel: string | undefined;

  for (let i = branch.length - 1; i >= 0 && thinkingLevel === undefined; i--) {
    const entry = branch[i];
    if (entry.type === "thinking_level_change") {
      thinkingLevel = entry.thinkingLevel;
    }
  }

  return {
    thinkingLevel: thinkingLevel ?? "off",
    model: getLatestModelChange(branch) ?? getLatestResponseModel(branch),
  };
}

export interface BuildSessionContextOptions {
  deferThinking?: boolean;
  deferToolResultImages?: boolean;
  tail?: number;
  excludeLeaf?: boolean;
  /**
   * Let a page run past `tail` to open on a whole turn (its leading user
   * message) instead of cutting a turn in half. Chat-view loads set this so a
   * window that stops mid-turn does not render that turn's leading messages
   * flat. API callers leave it unset: for them `tail` is an exact cap on the
   * ancestor chain (the documented route contract, pinned by e2e).
   */
  wholeTurns?: boolean;
  /**
   * Cap each toolResult in the window to this serialized byte budget (2026-02, by request:
   * "sometimes when i switch to a session, it would take about 10 seconds to load"). A full
   * suite run leaves single bash results of several megabytes, and the chat page that opens
   * that session shipped them whole — the window's transfer over the reader's connection is
   * the whole load. A capped row carries the live path's `payloadTruncated` marker and the
   * same entry-scoped block URL, so the card prints its note and fetches the full text on
   * demand (`lib/event-payload-limit.ts`, `tool-result-content`). The chat-view callers pass
   * the `PI_WEB_MAX_EVENT_PAYLOAD_BYTES` budget; callers that read the entries' content
   * (file-diff, references) pass nothing and get the entries untouched.
   */
  payloadLimitBytes?: number;
  /** Active leaf used to fingerprint the branch when `leafId` is a before cursor. */
  branchLeafId?: string | null;
  /** Session id used to build lazy URLs for historical tool-result images. */
  sessionId?: string;
}

/**
 * The active leaf ID is stable while paging a fixed snapshot and changes when the
 * active branch advances. Cursor membership is validated separately against its ancestry.
 */
function activeBranchToken(entries: SessionEntry[], leafId?: string | null): string {
  if (leafId === null) return "empty";
  return leafId ?? entries[entries.length - 1]?.id ?? "empty";
}

export function buildSessionContext(
  entries: SessionEntry[],
  leafId?: string | null,
  options: BuildSessionContextOptions = {},
): SessionContext {
  const { tail, excludeLeaf, wholeTurns } = options;
  const branchLeafId = options.branchLeafId !== undefined
    ? options.branchLeafId
    : leafId ?? entries[entries.length - 1]?.id ?? null;
  // One index serves branch-membership validation, the bounded page walk, and turn counting.
  // Building a full active-branch array just to call .some() allocated O(history) rows on every
  // page, then sliceActiveBranch and countTurnsBefore each rebuilt the same index.
  const byId = indexSessionEntries(entries);
  const cursorTarget = excludeLeaf ? leafId : branchLeafId;
  let cursorFound = cursorTarget === null ? entries.length === 0 : false;
  if (cursorTarget !== null && branchLeafId !== null) {
    let current = byId.get(branchLeafId);
    while (current) {
      if (current.id === cursorTarget) {
        cursorFound = true;
        break;
      }
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }
  }
  // History pages retain the original branch order, including compacted messages.
  // SDK context filtering can drop a page's messages when firstKeptEntryId is outside it.
  const sliced = leafId === null || !cursorFound ? [] : sliceActiveBranch(
    entries, leafId ?? null, tail && tail > 0 ? tail : entries.length, excludeLeaf, wholeTurns, byId,
  );
  const hasMore = Boolean(tail && tail > 0 && sliced[0]?.parentId);
  const turnsBefore = hasMore ? countTurnsBefore(entries, sliced[0], byId) : 0;
  const settingsLeafId = branchLeafId;

  // Convert messages and their IDs together to keep fork/navigation targets aligned.
  const messages: AgentMessage[] = [];
  const entryIds: string[] = [];
  const payloadLimitBytes = options.payloadLimitBytes ?? 0;
  for (const entry of sliced) {
    const m = entryToUiMessage(entry, options);
    if (m) {
      messages.push(capToolResultMessagePayload(m, entry.id, options.sessionId, payloadLimitBytes));
      entryIds.push(entry.id);
    }
  }

  return {
    messages,
    entryIds,
    oldestEntryId: sliced[0]?.id ?? null,
    hasMore,
    cursorFound,
    branchToken: activeBranchToken(entries, branchLeafId),
    turnsBefore,
    ...getSessionSettings(entries, settingsLeafId),
  };
}

/**
 * Build a forward page on the selected active branch, strictly after a retained entry.
 * The active branch is walked once and the returned page is bounded by the same visible
 * message and raw-entry limits as older paging.
 */
export function buildSessionContextAfter(
  entries: SessionEntry[],
  leafId: string | null,
  afterEntryId: string,
  options: BuildSessionContextOptions = {},
): SessionContext {
  const byId = indexSessionEntries(entries);
  const tail = Math.max(1, Math.floor(options.tail ?? 50));
  const rawCap = rawWindowCap(tail);
  // Only the first page-sized segment after the cursor can be returned. While walking backward
  // from the leaf, retain a bounded reverse window; reversing it yields the earliest descendants
  // after the cursor without allocating a second array for the entire active branch.
  const bufferLimit = rawCap + MAX_TURN_EXTENSION_ENTRIES + 1;
  const reverseAfter: SessionEntry[] = [];
  let reverseWriteIndex = 0;
  let skippedAfterCursor = false;
  let current = leafId ? byId.get(leafId) : entries[entries.length - 1];
  let cursorFound = false;
  while (current) {
    if (current.id === afterEntryId) {
      cursorFound = true;
      break;
    }
    if (reverseAfter.length < bufferLimit) {
      reverseAfter.push(current);
    } else {
      // Ring-buffer replacement keeps the walk O(history) without O(history * pageSize)
      // array shifts once the bounded page window has filled.
      reverseAfter[reverseWriteIndex] = current;
      reverseWriteIndex = (reverseWriteIndex + 1) % bufferLimit;
      skippedAfterCursor = true;
    }
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  if (!cursorFound) {
    return {
      messages: [], entryIds: [], oldestEntryId: null, hasMore: false,
      hasLater: false, newestEntryId: null, cursorFound: false, branchToken: activeBranchToken(entries, leafId), turnsBefore: 0,
      ...getSessionSettings(entries, leafId),
    };
  }

  const afterBranch = skippedAfterCursor
    ? [...reverseAfter.slice(reverseWriteIndex), ...reverseAfter.slice(0, reverseWriteIndex)].reverse()
    : reverseAfter.reverse();
  const selected: SessionEntry[] = [];
  let visible = 0;
  let index = 0;
  while (index < afterBranch.length && selected.length < rawCap) {
    const entry = afterBranch[index];
    selected.push(entry);
    if (countsTowardTail(entry)) visible += 1;
    index += 1;
    if (visible >= tail) break;
  }

  if (options.wholeTurns && selected.length > 0) {
    let extension = 0;
    while (index < afterBranch.length && extension < MAX_TURN_EXTENSION_ENTRIES) {
      const entry = afterBranch[index];
      if (startsTurn(entry)) break;
      selected.push(entry);
      index += 1;
      extension += 1;
    }
  }

  const messages: AgentMessage[] = [];
  const entryIds: string[] = [];
  const payloadLimitBytes = options.payloadLimitBytes ?? 0;
  for (const entry of selected) {
    const message = entryToUiMessage(entry, options);
    if (!message) continue;
    messages.push(capToolResultMessagePayload(message, entry.id, options.sessionId, payloadLimitBytes));
    entryIds.push(entry.id);
  }

  // The forward cursor is the last raw entry consumed, not merely the last visible message.
  // A page can contain a long run of hidden tool/meta entries; if the cursor stopped at the last
  // visible row, the next request would replay that hidden-only span forever.
  const newestEntryId = selected[selected.length - 1]?.id ?? afterEntryId;
  const hasLater = skippedAfterCursor || index < afterBranch.length;
  return {
    messages,
    entryIds,
    oldestEntryId: entryIds[0] ?? null,
    hasMore: false,
    hasLater,
    newestEntryId,
    cursorFound: true,
    branchToken: activeBranchToken(entries, leafId),
    turnsBefore: selected.length ? countTurnsBefore(entries, selected[0], byId) : 0,
    ...getSessionSettings(entries, leafId),
  };
}

/**
 * The history-side twin of the stream's per-event payload limit: one toolResult over the
 * budget is cut in the same structure, with the same marker and the same entry-scoped fetch
 * URL, so a session page never re-ships megabytes of test-suite output the collapsed card
 * cannot show. Returns the message untouched when it fits, is not a toolResult, or has no
 * budget. See `BuildSessionContextOptions.payloadLimitBytes`.
 */
function capToolResultMessagePayload(
  message: AgentMessage,
  entryId: string,
  sessionId: string | undefined,
  limitBytes: number,
): AgentMessage {
  if (!limitBytes || (message as { role?: string }).role !== "toolResult") return message;
  let json: string;
  try {
    json = JSON.stringify(message);
  } catch {
    return message;
  }
  if (json.length <= limitBytes) return message;
  const capped = capEventPayloadJson(message, json, {
    limitBytes,
    ...(sessionId ? { sessionId } : {}),
    ...(entryId ? { entryId } : {}),
  });
  if (!capped) return message;
  try {
    return JSON.parse(capped.json) as AgentMessage;
  } catch {
    return message;
  }
}

/**
 * The fields of entryToUiMessage()'s result that isMessageGroupAnchor() reads,
 * without converting the entry's body.
 */
function turnAnchorShape(entry: SessionEntry): Parameters<typeof isMessageGroupAnchor>[0] | null {
  switch (entry.type) {
    case "message":
      return entry.message.role === "system" ? null : entry.message as AgentMessage;
    case "compaction":
      return { role: "custom", customType: "compaction", display: true };
    case "branch_summary":
      return entry.summary ? { role: "user" } : null;
    case "custom_message":
      return { role: "custom", customType: entry.customType, display: entry.display };
    default:
      return null;
  }
}

/** Build one request-local transcript index; callers share it across branch walks. */
function indexSessionEntries(entries: SessionEntry[]): Map<string, SessionEntry> {
  const byId = new Map<string, SessionEntry>();
  for (const entry of entries) byId.set(entry.id, entry);
  return byId;
}

/**
 * Turns on the branch above `oldest`, the first entry of a page: the anchors
 * the chat would group by (#791). The minimap numbers loaded turns from it, so
 * a turn keeps its number as older pages load.
 */
function countTurnsBefore(
  entries: SessionEntry[],
  oldest: SessionEntry,
  entryIndex?: ReadonlyMap<string, SessionEntry>,
): number {
  const byId = entryIndex ?? indexSessionEntries(entries);
  let turns = 0;
  let current = oldest.parentId ? byId.get(oldest.parentId) : undefined;
  while (current) {
    const shape = turnAnchorShape(current);
    if (shape && isMessageGroupAnchor(shape)) turns++;
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return turns;
}

/**
 * Entry that renders as a standalone visible message in the chat window:
 * user / assistant messages plus the compaction divider. toolResult entries,
 * hidden custom messages and session meta render as attachments or nothing,
 * so they must not consume the `tail` budget — counting raw entries starves
 * user messages out of the window in agent-heavy sessions (a 50-entry window
 * over a tool-heavy session can hold a single user message).
 */
function countsTowardTail(entry: SessionEntry): boolean {
  if (entry.type === "compaction") return true;
  if (entry.type === "branch_summary") return Boolean((entry as { summary?: string }).summary);
  if (entry.type !== "message") return false;
  const role = (entry as { message?: { role?: string } }).message?.role;
  return role === "user" || role === "assistant";
}

/**
 * Raw-entry ceiling for one page, so a span of tool traffic with few visible
 * anchors cannot balloon the payload. Scaled with `tail`; older history still
 * pages in via `before`.
 */
const MIN_RAW_WINDOW_ENTRIES = 200;
const rawWindowCap = (tail: number) => Math.max(MIN_RAW_WINDOW_ENTRIES, tail * 6);

/**
 * Extract the ancestor chain from `leafId` back toward the root, capped at
 * `tail` visible entries (most-recent first after the final reverse).
 * Iterative: a linear session's chain length equals its entry count, so a
 * recursive walk would overflow the stack. The result is still a valid prefix
 * of the active branch — older history is loaded on demand via pagination.
 */
export function sliceActiveBranch(
  entries: SessionEntry[],
  leafId: string | null,
  tail: number,
  excludeLeaf = false,
  wholeTurns = false,
  entryIndex?: ReadonlyMap<string, SessionEntry>,
): SessionEntry[] {
  if (tail <= 0) return entries;
  const byId = entryIndex ?? indexSessionEntries(entries);

  let leaf = leafId ? byId.get(leafId) : entries[entries.length - 1];
  // Pagination: `before` is the oldest entry already loaded, so the next page
  // must start at its parent to avoid duplicating `before` when prepended.
  if (excludeLeaf) leaf = leaf?.parentId ? byId.get(leaf.parentId) : undefined;
  if (!leaf) return [];
  const chain: SessionEntry[] = [];
  let current: SessionEntry | undefined = leaf;
  let visible = 0;
  const rawCap = rawWindowCap(tail);
  while (current) {
    chain.push(current);
    if (countsTowardTail(current)) visible++;
    if (visible >= tail || chain.length >= rawCap) break;
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  // A window that stops mid-turn renders that turn's leading messages flat —
  // ChatWindow can only fold a turn into "Process details" from its anchor —
  // until the older page arrives and they collapse. Walk back to the anchor
  // so the page opens on whole turns; a turn too long to reach is left cut.
  // `wholeTurns` is opt-in: without it `tail` is an exact cap (API contract).
  if (wholeTurns && current && !startsTurn(current)) {
    const extension: SessionEntry[] = [];
    let cursor = current.parentId ? byId.get(current.parentId) : undefined;
    while (cursor && extension.length < MAX_TURN_EXTENSION_ENTRIES) {
      extension.push(cursor);
      if (startsTurn(cursor)) {
        chain.push(...extension);
        break;
      }
      cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
    }
  }
  chain.reverse();
  return chain;
}

/** Extra raw entries a page may take to reach the start of the turn it cut into. */
const MAX_TURN_EXTENSION_ENTRIES = 1500;

/** Entries that `isMessageGroupAnchor()` treats as the start of a displayed turn. */
function startsTurn(entry: SessionEntry): boolean {
  if (entry.type === "compaction") return true;
  if (entry.type === "custom_message") {
    const custom = entry as { customType?: string; display?: boolean };
    if (custom.customType === "pi-web:subagent-notification") return true;
    // The coordinator's verdict row opens a displayed turn, exactly as `isMessageGroupAnchor()` says, so a
    // page cut at the notice walks back to it and the blocked reply above stays with its own turn.
    if (custom.customType === SUPERVISOR_NOTICE_CUSTOM_TYPE) return Boolean(custom.display);
    // A finished background task opens the run it woke, so a page cut at that notice must walk
    // back to it: the report before the notice belongs to the turn before, and a page starting
    // below it would fold that report with no anchor above it.
    return custom.customType === BACKGROUND_TASK_NOTIFICATION_CUSTOM_TYPE && custom.display !== false;
  }
  if (entry.type === "branch_summary") return Boolean((entry as { summary?: string }).summary);
  return entry.type === "message" && (entry as { message?: { role?: string } }).message?.role === "user";
}
function parseEntryTimestamp(timestamp: string): number | undefined {
  const parsed = Date.parse(timestamp);
  return Number.isNaN(parsed) ? undefined : parsed;
}

// Convert a session entry on the active branch into a UI message.
// Returns null for entries that do not map to chat history (metadata, non-message types).
function entryToUiMessage(
  entry: SessionEntry,
  options: BuildSessionContextOptions,
): AgentMessage | null {
  // Supported message roles: user, assistant, toolResult, bashExecution.
  // bashExecution messages enter the case "message" branch (entry.type === "message").
  // The early return at line below ("!options.deferThinking || message.role !== "assistant"")
  // passes non-assistant messages — including bashExecution — through unchanged.
  // normalizeToolCalls is a secondary guard (returns non-assistant messages as-is).
  switch (entry.type) {
    case "message": {
      // Transcript system messages carry the prompt and tool loadout (Pi >= 0.86).
      // They are provider input, not conversation, so they never render.
      if (entry.message.role === "system") return null;
      // Tool-result details are projected to the fields the UI renders:
      // extensions can persist megabytes there (see lib/tool-result-details.ts).
      // Provider signatures are dropped too: the browser never needs them (upstream #1193).
      const normalized = slimToolResultMessage(normalizeToolCalls(withoutMessageSignatures(entry.message)));
      let message = options.deferToolResultImages
        ? deferToolResultBase64Images(normalized, options.sessionId, entry.id)
        : normalized;
      const legacyContent = message.role === "assistant" ? (message as { content: unknown }).content : undefined;
      if (typeof legacyContent === "string") {
        message = { ...message, content: [{ type: "text", text: legacyContent }] } as AgentMessage;
      }
      if (!options.deferThinking || message.role !== "assistant") return message;
      // The same projection the live append path applies (lib/deferred-message-content.ts),
      // so a message read from the file and a message watched live retain the same thing.
      return deferThinkingBlocks(message);
    }
    case "compaction":
      return {
        role: "custom",
        customType: "compaction",
        content: entry.summary,
        display: true,
        details: {
          tokensBefore: entry.tokensBefore,
          firstKeptEntryId: entry.firstKeptEntryId,
        },
        timestamp: parseEntryTimestamp(entry.timestamp),
      };
    case "branch_summary":
      if (!entry.summary) return null;
      // A divider like compaction, not a user bubble: it was never typed, so it must not
      // offer Edit / Fork or be counted as the user's turn.
      return {
        role: "custom",
        customType: "branch_summary",
        content: entry.summary,
        display: true,
        details: entry.details,
        timestamp: parseEntryTimestamp(entry.timestamp),
      };
    case "custom_message":
      return {
        role: "custom",
        customType: entry.customType,
        content: entry.content,
        display: entry.display,
        details: entry.details,
        timestamp: parseEntryTimestamp(entry.timestamp),
      };
    default:
      return null;
  }
}
