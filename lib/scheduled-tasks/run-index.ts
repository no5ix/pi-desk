import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { isSendLaterTask } from "../send-later.ts";
import { subscribeScheduledTaskEvents } from "./events";
import { listAllRuns, listTasks } from "./store";
import type { ScheduledTaskEvent } from "./types";

export interface ScheduledSessionRun {
  taskId: string;
  runId: string;
}

/**
 * Which sessions were produced by a scheduled run. The sidebar needs this on
 * every session list, so it is built from the run files once and reused; the
 * session transcripts themselves are never opened (the incremental scanner
 * only reads entries for sessions with a parent).
 */

/** Another process can append runs without telling this one, so entries age out. */
const MAX_AGE_MS = 5_000;
const INDEX_KEY = Symbol.for("pi-web:scheduled-run-index");

interface IndexState {
  builtAt: number;
  /** Set by an event that says the run files changed. */
  stale: boolean;
  agentDir: string;
  bySession: Map<string, ScheduledSessionRun>;
  unsubscribe?: () => void;
}

function holder(): Record<symbol, IndexState | undefined> {
  return globalThis as unknown as Record<symbol, IndexState | undefined>;
}

const INVALIDATING = new Set<ScheduledTaskEvent["type"]>(["run_started", "run_finished", "task_changed"]);

export function invalidateScheduledRunIndex(): void {
  const state = holder()[INDEX_KEY];
  if (state) state.stale = true;
}

export function getScheduledSessionRuns(
  options: { agentDir?: string; now?: number } = {},
): ReadonlyMap<string, ScheduledSessionRun> {
  const agentDir = options.agentDir ?? getAgentDir();
  const now = options.now ?? Date.now();
  const existing = holder()[INDEX_KEY];
  if (existing && !existing.stale && existing.agentDir === agentDir && now - existing.builtAt < MAX_AGE_MS) {
    return existing.bySession;
  }

  const bySession = new Map<string, ScheduledSessionRun>();
  const tasks = new Map(listTasks(agentDir).map((task) => [task.id, task]));
  for (const run of listAllRuns(agentDir)) {
    if (!run.sessionId) continue;
    // A Send Later run *prompts* a conversation the reader already has; it produced nothing.
    // Filing that session as a run's output puts the reader's own chat under the Scheduled
    // relation (and mutes its completion news), so only the sessions a run created are indexed.
    // A targeted run never creates one: the seam that opens the target's file is the only session
    // it can start, and the runner refuses (before the prompt goes out) a file that names a
    // **different** conversation. So a targeted run's session — the target's id, or an id the
    // target's own file carries (a Send Later scheduled from a session not flushed yet, a session
    // replaced since the schedule) — is always the reader's conversation. Hiding the drifted id
    // was the report "my Send Later session never shows up in the sidebar, only its subagent":
    // the row wore the Scheduled relation, and the subagent's parent no longer existed in the
    // project tree, so the child surfaced alone.
    const task = tasks.get(run.taskId);
    // The same argument runs one step earlier for a Send Later task with no target: it is a
    // prompt the reader queued from a page that had no conversation, and the conversation the
    // moment opens is an ordinary one — its title is the prompt and its row is a normal
    // project-tree row. Filing it as a run's output deleted the row the reader queued the
    // prompt into (the report "its session title is automatically removed from the left
    // sidebar"): the Scheduled relation hides the row, and the page the prompt was sent from
    // has nothing to show.
    if (task && (task.targetSessionId || isSendLaterTask(task))) continue;
    bySession.set(run.sessionId, { taskId: run.taskId, runId: run.runId });
  }
  const state: IndexState = {
    builtAt: now,
    stale: false,
    agentDir,
    bySession,
    // Keep one subscription across rebuilds; tests that switch agentDir reuse it too.
    unsubscribe: existing?.unsubscribe ?? subscribeScheduledTaskEvents((event) => {
      if (INVALIDATING.has(event.type)) invalidateScheduledRunIndex();
    }),
  };
  holder()[INDEX_KEY] = state;
  return bySession;
}

/** Return `sessions` with the `scheduled` relation set on every session a run produced. */
export function attachScheduledRelations<T extends { id: string; relation?: unknown }>(
  sessions: readonly T[],
  runs: ReadonlyMap<string, ScheduledSessionRun> = getScheduledSessionRuns(),
): T[] {
  if (runs.size === 0) return sessions as T[];
  return sessions.map((session) => {
    const run = runs.get(session.id);
    if (!run) return session;
    return { ...session, relation: { kind: "scheduled" as const, taskId: run.taskId, runId: run.runId } };
  });
}
