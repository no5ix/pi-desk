/**
 * Cap on warm sessions nobody is using. Opening a session to read it starts a
 * wrapper that stays loaded for the idle timeout: on a real ~/.pi, opening one
 * 135 MB transcript held ~160 MB of heap for that long, and every further large
 * session browsed in that window added its own.
 *
 * Only wrappers that are not running, have no SSE listener and have been
 * unwatched for IDLE_SESSION_CAP_GRACE_MS count; the most recently left one is
 * always kept, so going back to the session just left is still instant.
 *
 * Only bytes are capped, never the number of sessions: small transcripts cost
 * little heap, and 0.8.1's count of 4 evicted ordinary 1-5 MB sessions while the
 * user switched among a handful, so every switch back cold-started a wrapper
 * (re-parsing the transcript and rebinding extensions). The idle timeout still
 * releases them all. That is why the byte budget is small and the count is
 * unlimited: bytes is the axis that measures a 5 MB session and a 135 MB one
 * alike.
 *
 * The budget is 64 MiB, not the 256 MiB it started at. A capped heap and a
 * measured 1.15-1.2x file-to-heap ratio (lib/session-slim-load.ts,
 * lib/session-reader.ts's cache comment) mean 64 MiB of session files is
 * roughly 80 MB of heap for the sessions a person is not looking at, and the
 * read-only view cache (lib/session-reader.ts) makes the reopen of a browsed
 * session a map hit, which is what makes releasing them cheap.
 */
/** Session-file bytes, a proxy for the heap a loaded transcript holds. */
export const IDLE_SESSION_CAP_MAX_BYTES = 64 * 1024 * 1024;
/** An EventSource reconnect or a session switch briefly leaves zero listeners. */
export const IDLE_SESSION_CAP_GRACE_MS = 15_000;
const MIN_CAP_BYTES = 4 * 1024 * 1024;
const MAX_CAP_BYTES = 4 * 1024 * 1024 * 1024;

/** PI_WEB_IDLE_CAP_BYTES: the byte budget, in MB. 0 leaves warm sessions uncapped. */
export function resolveIdleSessionCapBytes(
  rawValue: string | undefined = process.env.PI_WEB_IDLE_CAP_BYTES,
): number {
  const raw = (rawValue ?? "").trim();
  if (raw === "") return IDLE_SESSION_CAP_MAX_BYTES;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    console.warn(`[pi-web] invalid PI_WEB_IDLE_CAP_BYTES "${raw}", using ${IDLE_SESSION_CAP_MAX_BYTES / 1024 / 1024} MB`);
    return IDLE_SESSION_CAP_MAX_BYTES;
  }
  if (parsed === 0) return Number.MAX_SAFE_INTEGER;
  const bytes = Math.round(parsed * 1024 * 1024);
  return Math.min(MAX_CAP_BYTES, Math.max(MIN_CAP_BYTES, bytes));
}

/** PI_WEB_IDLE_CAP_GRACE_MS: how long a just-left session counts as just-left. */
export function resolveIdleSessionCapGraceMs(
  rawValue: string | undefined = process.env.PI_WEB_IDLE_CAP_GRACE_MS,
): number {
  const raw = (rawValue ?? "").trim();
  if (raw === "") return IDLE_SESSION_CAP_GRACE_MS;
  const parsed = Number(raw);
  if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  console.warn(`[pi-web] invalid PI_WEB_IDLE_CAP_GRACE_MS "${raw}", using ${IDLE_SESSION_CAP_GRACE_MS} ms`);
  return IDLE_SESSION_CAP_GRACE_MS;
}

export interface IdleSessionCandidate {
  id: string;
  /** When the session last had a listener or a command (ms epoch). */
  idleSince: number;
  bytes: number;
  /** True when no prompt ever ran through it: a session only read, not used. */
  viewer?: boolean;
  /**
   * Why the wrapper is a candidate. `eligible` is the normal value; `session_file_gone` marks the
   * one case that is a candidate for a reason a reader should see (the transcript's file is deleted,
   * so releasing it loses nothing and is the only way it gets released at all).
   */
  reason?: IdleRetentionReason;
}

/**
 * Every reason the idle valve keeps a session loaded, as a code.
 *
 * The valve refuses for several reasons and a report that only says "not evictable" answers nothing:
 * the question a person with a 4 GB runtime is asking is *which* condition is holding *how many*
 * sessions. The codes are the predicate's own clauses, in the predicate's own order, so the count
 * cannot drift from the rule.
 */
export const IDLE_RETENTION_REASONS = [
  /** Nothing keeps it: the valve may release it now. */
  "eligible",
  /** Its SDK session is closing or closed: the registry reaper owns it, not the valve. */
  "not_alive",
  /** A run is live - prompt, tool call, compaction, steering queue. Never released. */
  "running",
  /** The user pressed Stop and the forced cleanup is armed. */
  "forced_shutdown",
  /** A page's event stream is attached: a browser is watching this conversation. */
  "browser_listener",
  /** An extension dialog is waiting for an answer, and only the page can answer it. */
  "pending_extension_request",
  /** An extension widget is drawn in a page. */
  "active_custom_ui",
  /** The composer queue holds prompt text (and base64 images) for this session. */
  "queued_composer",
  /**
   * The extension reports a background task of this conversation as running.
   *
   * A running task belongs to the conversation, and pi-background-tasks SIGTERMs every running task
   * when its session shuts down (`Killed during Pi session shutdown (quit)`). Destroying a wrapper
   * whose task is mid-run — a full test suite the worker ended its turn to wait for — kills the
   * task, so a wrapper with running tasks is not idle. The running index clears on the task's
   * settle frame and on the activation's `closed` frame, so this clause cannot stick loaded.
   */
  "background_tasks",
  /** Idle, but inside the grace window that keeps a just-left conversation instant. */
  "grace",
  /** No session file yet: releasing it would lose the conversation. */
  "no_session_file",
  /** Its file is gone from disk: a candidate at zero bytes, reported so the case is visible. */
  "session_file_gone",
  /** An extension registered a liveness provider that says the session is alive. */
  "active_liveness_provider",
] as const;
export type IdleRetentionReason = (typeof IDLE_RETENTION_REASONS)[number];

export interface IdleSessionCapLimits {
  maxBytes?: number;
  /**
   * How long a session must have been unwatched to count. The pressure valve
   * passes 0: over budget, a session the page left five seconds ago is as warm
   * as one it left a minute ago.
   */
  graceMs?: number;
}

/**
 * Ids to shut down, oldest first. Walking from the most recently left session,
 * each one is kept if it still fits the byte budget; the newest is kept even
 * when it alone is over budget.
 */
export function selectIdleSessionsToEvict(
  candidates: readonly IdleSessionCandidate[],
  { maxBytes = IDLE_SESSION_CAP_MAX_BYTES }: IdleSessionCapLimits = {},
): string[] {
  const newestFirst = [...candidates].sort((a, b) => b.idleSince - a.idleSince);
  const evict: string[] = [];
  let keptAny = false;
  let keptBytes = 0;
  for (const candidate of newestFirst) {
    if (!keptAny || keptBytes + candidate.bytes <= maxBytes) {
      keptAny = true;
      keptBytes += candidate.bytes;
    } else {
      evict.push(candidate.id);
    }
  }
  return evict.reverse();
}

/**
 * Idle sessions to release when the **heap** is under pressure, oldest first.
 *
 * This is not a process-memory limit and must never be described as one. RSS is the axis that
 * lies: a process whose live heap is 200 MB and whose RSS is 2 GB is holding allocator pages, and
 * destroying sessions cannot give those pages back - it only destroys work. The caller triggers
 * this policy from measured heapUsed and supplies a per-sweep eviction count. Session-file bytes
 * may optionally be used for a separate idle-retention budget, but they are never compared with
 * heapUsed. Only genuinely idle wrappers are candidates, and the caller rechecks liveness before
 * shutdown.
 *
 * Heap hysteresis is separate: the runtime remains in pressure mode until measured heapUsed falls
 * below its clear mark. A bounded eviction count avoids clearing the warm-session set in one sweep.
 */
export function selectIdleSessionsUnderPressure(
  candidates: readonly IdleSessionCandidate[],
  options: {
    /**
     * Optional idle-session file-byte budget. Omit this when process heap pressure is the trigger:
     * heapUsed and transcript file sizes are different quantities and must never be compared.
     */
    targetBytes?: number;
    /** Hard bound on one sweep, so a bad setting sheds a few, not all. */
    maxEvictions?: number;
  },
): string[] {
  const { targetBytes, maxEvictions = 8 } = options;
  const oldestFirst = [...candidates].sort((a, b) => a.idleSince - b.idleSince);
  if (targetBytes === undefined) {
    return oldestFirst.slice(0, maxEvictions).map((candidate) => candidate.id);
  }
  let kept = candidates.reduce((total, candidate) => total + candidate.bytes, 0);
  const evict: string[] = [];
  for (const candidate of oldestFirst) {
    if (kept <= targetBytes || evict.length >= maxEvictions) break;
    evict.push(candidate.id);
    kept -= candidate.bytes;
  }
  return evict;
}
