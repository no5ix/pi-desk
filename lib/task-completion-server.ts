import { backgroundTasksObservedIn, runWokeByBackgroundTask } from "./background-tasks/completion-gate";
import { COMPLETION_NOTICE_MAX_AGE_MS } from "./notification-tags";
import { backgroundTasksRunningCount } from "./background-tasks/running-index";
import { raiseMacNotificationWithDetail, readLocalNotificationSettings, type MacRaiseResult } from "./local-notification";
import { publishNtfyMessage, type NtfyPublishResult } from "./ntfy-publish";
import { resolveSessionPath } from "./session-reader";
import { readLastRunTimes } from "./session-last-run";
import { readPromptTitle } from "./session-prompt-title";
import { readSessionUiState } from "./session-ui-state";
import { conversationSupervisorEnabled } from "./session-ui-state-shared";
import {
  completionAnnouncement,
  notifySessionEvent,
  PUSH_MAX_FAIL_STREAK,
  PUSH_SEND_BUDGET_MS,
  sessionPushPayload,
  type PushDelivery,
  type SessionPushEvent,
} from "./web-push";

/** The push service's answer for one send; the type lives in `lib/web-push.ts`. */
export type { PushDelivery };

/**
 * The one place a finished run is announced **by the server**.
 *
 * A finished task is news the moment this process says it is finished, and the page used
 * to be the sender for every channel except the phone push. That is where the two
 * complaints came from:
 *
 *  - *nothing arrives.* A task started from a phone over the relay, a queued prompt, a
 *    run that settles while the chat page is closed, navigated away, discarded by the
 *    browser, or suspended on iOS has no page left to run the notification code, and the
 *    ntfy message and the Mac's Notification Center row were that page's job. The server
 *    owns the run, its span, its name and its outcome, and it is awake; it sends.
 *  - *things arrive that are not news.* One run announces once: the dedupe key is the run
 *    itself, so the several paths that settle a run (`agent_settled`, the prompt promise,
 *    a wrapper re-created mid-run, a restart that settles a restored run) cannot repeat
 *    it, and a run that ended while this process was not watching is dropped rather than
 *    announced as breaking news.
 *  - *a notification must name its task.* Every channel speaks the same format: the title
 *    is the session's name, and the content is the run's one sentence ("The task lasted
 *    0h18m13s, started at 10:04:34, and ended at 10:22:47. This notification pops up at
 *    10:22:47."). A run with no name, or with no span, is silent: "Session complete" and
 *    "Task finished." say nothing about which task finished, and the user asked never to
 *    be shown that format. `completionAnnouncement` in lib/web-push.ts is the one judge.
 *
 * The page raises no notification for a finished run any more. It used to show its own
 * banner next to these channels (the Notification API, a per-browser switch), and a task
 * that arrived twice — the second one only while the tab was in the background — read as a
 * bug. What the page keeps is the completion sound and the extension UI's "needs you"
 * notice (lib/browser-notifications.ts).
 *
 * A background task is not a finished run, and this is the module that says so. A prompt that
 * starts three shell tasks answers in fifteen seconds while the tasks run for two minutes, and
 * every task that settles wakes a turn of the agent's about its result. **Nothing is announced
 * when a task finishes** — the card is where a finished task is read. The announcement is the
 * **conversation** finishing: a run that ends with tasks of this conversation running is kept
 * (`holdRunEnd`), the settlement of a task only re-arms the quiet timer
 * (`noteBackgroundTasksSettled`), and the run that ends with the conversation quiet is announced
 * with the kept run's start and its own end — one sentence about the whole job, once, on every
 * channel. `quietTick` and `CONVERSATION_QUIET_MS` are the waiting, `DEFERRED_NOTICE_MAX_WAIT_MS`
 * the cap that never swallows a notice.
 *
 * Every channel is asked in parallel and every failure is swallowed: this runs at the end
 * of a task, next to the completion sound, and a notification problem must never reach the
 * chat. What is not swallowed is the knowledge of it: `reportAnnouncement` writes one line
 * per notice with each channel's answer, because three silently-swallowed channels and no
 * notification are indistinguishable from the sofa.
 */

/** How a run ended, as `lib/rpc-manager.ts` reports it. */
export interface AnnounceRunOutcome {
  status: "done" | "failed" | "aborted";
  error?: string;
  startedAt?: number;
  endedAt?: number;
}

export interface CompletionAnnounceRequest {
  sessionId: string;
  sessionName: string | null;
  outcome: AnnounceRunOutcome;
  /**
   * When this conversation last asked the server for work (a prompt, a queue, steering, a retry, a
   * command, a fork, a navigation). A run that starts after a task settled with no request behind
   * it is the extension handing in its result, and it announces nothing on its own
   * (background-tasks/completion-gate.ts). The session's own gate applies it first; this is the
   * same judge for the paths that reach the announcer before the extension's frame lands.
   */
  requestedAt?: number;
  /**
   * Whether this run started a background task of its own — the session saw the extension's task
   * tool execute. The running index reports news, and the extension's first frame reports an empty
   * registry, so at the moment a fast answer settles neither says that the run has work in flight.
   * The tool call does, with no race: a run that started a task is never announced on its own end.
   */
  backgroundWorkStarted?: boolean;
  /**
   * Whether this conversation still has composer work waiting: a run that ends while a queued
   * prompt sits in the server's tray has not finished — the queue's claim starts the next run
   * moments later — and "the task ended" spoken at that instant is the notification the user
   * reads as announced mid-job. The wrapper answers from its live queue and pending-prompt
   * count, and noteComposerWorkPending moves the mark when the queue drains by deletion, so a
   * held notice is never stranded behind a phantom.
   */
  composerWorkPending?: boolean;
}

export interface AttentionAnnounceRequest {
  sessionId: string;
  sessionName: string | null;
  prompt: string;
  /** The dialog's own id: one dialog announces once, however often its request is replayed. */
  requestId?: string;
}

export type AnnounceSkip =
  | "aborted"
  | "failed"
  | "stale"
  | "announced"
  | "cooldown"
    /** The run ended while the conversation's background work was still going. */
  | "background-tasks"
  /** The run is the turn a finished task woke, and nothing of the user's is waiting on it. */
  | "machine-woken"
  /** The conversation's own supervisor switch (its header dot) is switched off. */
  | "supervisor-off"
  | "unnamed"
  | "no-span"
  /** A newer SDK run started while the async completion checks were in flight. */
  | "session-running"
  /** The supervisor owes this conversation a check, a follow-up, an evaluation or a continuation. */
  | "supervision-pending";

export interface AnnounceOutcome {
  skipped?: AnnounceSkip;
  /** The key this announcement was booked under, so a caller can recognise it in a log. */
  key: string;
  sent: { push: boolean; ntfy: boolean; local: boolean };
  title?: string;
  body?: string;
}

export interface CompletionAnnounceEnv {
  now: () => number;
  /**
   * What the push service answered for one send: how many subscriptions took the message and why the
   * rest did not, so "no notification in the browser" is a fact in the log and not a guess; a caller
   * that answers nothing is read as a send that worked.
   */
  notifyPush: (sessionId: string, event: SessionPushEvent, sessionName?: string | null) => Promise<PushDelivery | void>;
  publishNtfy: (message: { title: string; body: string; priority?: number }) => Promise<Pick<NtfyPublishResult, "sent" | "status"> & Partial<Pick<NtfyPublishResult, "error" | "statusCode">>>;
  /**
   * The Mac's row. A plain boolean is accepted (raised / not); the structured answer carries
   * osascript's own complaint, so the summary can say why Notification Center stayed empty.
   */
  raiseLocal: (options: { title: string; body: string }) => Promise<boolean | MacRaiseResult>;
  /** The installation's own notification settings: the switch and the language. */
  localSettings: () => { enabled: boolean; locale: string };
  /**
   * The last run recorded in a session's own file, for a run this process has no span for
   * (a queued prompt, a wrapper restored mid-run, a run started from another device).
   */
  lastRun: (sessionId: string) => Promise<{ startedAt: number; endedAt: number } | null>;
  /**
   * The session's own title for a run whose live session carries no name: its first prompt,
   * the way the sidebar names the row (`lib/session-prompt-title.ts`). Null when the file has
   * no prompt in it, which leaves the run with no title and therefore no announcement.
   */
  sessionTitle: (sessionId: string) => Promise<string | null>;
  /**
   * How many of this conversation's background tasks the extensions say are running. A run that ends
   * while one is running is kept, not announced; a conversation whose tasks are all settled and
   * whose runs are over is the one that announces.
   */
  backgroundTasksRunning: (sessionId: string) => number;
  /**
   * Whether the extensions have anything to say about this conversation: its own bridge reported
   * tasks of it, running or settled. The per-session cooldown applies to that conversation only — a
   * session whose background work is producing a run per finished task is the burst; a session with
   * no such work is owed a notice for every task it finishes, however quickly they follow.
   */
  backgroundTasksObserved: (sessionId: string) => boolean;
  /**
   * The registry asked directly, at the moment of the decision: a number is the answer, null
   * says the conversation has no bridge or the read failed, in which case the cached count
   * stands. The cache records what change frames said; this is the arbiter the announcer
   * consults before it speaks a run finished.
   */
  backgroundTasksFreshCount: (sessionId: string) => Promise<number | null>;
  /**
   * Whether this conversation's supervision still has work that can move it: an owed check, a
   * scheduled follow-up, an in-flight evaluator, an armed continuation, a delivery in flight, a
   * revive. Each of those starts another run of the conversation, so a run that ends while one
   * stands is not the end of the job and its notice is kept, not said. The probe is a function
   * on `globalThis` registered by `lib/agent-supervisor.ts` (the runtime process); its absence
   * is read as "no supervision", which is the truth in a process that hosts no sessions.
   */
  supervisionWorkPending: (sessionId: string) => boolean;
  /**
   * Whether the run that is ending is the turn a finished task woke. `false` for a run this
   * conversation asked for, always; the extension's own frames are the evidence.
   */
  runWokeByBackgroundTask: (sessionId: string, requestedAt: number) => boolean;
  /**
   * Whether this conversation's own supervisor switch is on. The conversation header's dot
   * is the switch and the server keeps its state (`lib/session-ui-state.ts`); off means the
   * app supervises nothing on this conversation's behalf, so no channel is asked about a
   * finished run and no "waiting for you" push goes out. On is the absence of a record.
   */
  supervisorEnabled: (sessionId: string) => boolean;
  /**
   * Whether a run of this conversation is live **right now**, as the open wrapper itself answers
   * (`isRunning()` on the registry `lib/rpc-manager.ts` keeps on `globalThis.__piSessions`).
   * The announcer's own `running` set is seeded by `agent_start`, and a wrapper restored
   * mid-run — a page opened, an idle-swept conversation revived, a start lock handed over —
   * never saw that event, so its streaming run is invisible to the set. This probe is the
   * second, live word: `quietTick` treats it as "the conversation is at work" even at the cap.
   * A conversation this process holds no wrapper for has no run here to announce.
   */
  conversationRunning: (sessionId: string) => boolean;
}

/** At most one "waiting for you" push per session in this window. */
export const ATTENTION_COOLDOWN_MS = 10 * 60_000;

/**
 * At most one finished-task notice per session in this window.
 *
 * A task manager that finishes three tasks settles three runs, and a long answer followed by a
 * queued prompt settles two. To the user that is one finished task, and Notification Center shows
 * three rows of the same sentence about it; a desktop that announced one finished run has nothing
 * new to say about the next one a moment later.
 */
export const COMPLETION_NOTICE_COOLDOWN_MS = 30_000;

/**
 * How long a finished run may wait for the conversation's composer tray and the coordinator's loop
 * before the app says so anyway. The two conditions are the ones the conversation's own running
 * signal does not count: a prompt queued in the tray that never drains, and a coordinator loop that
 * never settles.
 *
 * The cap answers exactly those, and never **the conversation's running signal**: a run this
 * conversation is streaming, and a background task of its own in flight. The Tasks page marks a
 * session Running while either is true, and the notice follows the same signal — it is due at the
 * moment the page moves the session to Recent. Speaking at the cap over a streaming run is the
 * report "the notification pops out earlier even if the session is still running, and it pops out
 * many times for one running session" (measured on 01a29988: the cap tick landed 4 seconds into a
 * run that had just started a new build task, the phone buzzed "the task ended at 00:45" mid-stream,
 * and every later run end re-armed a fresh cap); speaking at the cap with the tasks running is the
 * sibling report "when a session is still running or just waiting for a background task, the
 * notification pops out" — a never-ending task buzzed the user's finished prompt while the Tasks
 * tab still read "Running · Waiting for background tasks". `quietTick` re-arms the window at the
 * cap while the conversation's signal says it is running; a task that never settles keeps the
 * notice for the settlement, exactly as the card keeps the session in Running.
 */
export const DEFERRED_NOTICE_MAX_WAIT_MS = 10 * 60_000;

/**
 * How long the conversation must be quiet — no run of its own, no background task of its own —
 * before a kept notice is said.
 *
 * A finished task is not the end of the user's work, so the settlement never announces anything.
 * What announces is the conversation going quiet: the task manager starts a turn about the result
 * a moment after a task settles, that turn's end is the end of the job, and a notice kept past a
 * quiet window with nothing running has nothing left to arrive for it.
 */
export const CONVERSATION_QUIET_MS = 10_000;

/** The ntfy priority of a finished task: it is the message the user is waiting for. */
const NTFY_PRIORITY = 4;

/** How long the announce paths wait for the direct registry read before the cache answers. */
export const BACKGROUND_TASK_READ_DEADLINE_MS = 2_000;

interface NoticeLedger {
  /** Announced keys, oldest first, bounded. */
  announced: Map<string, number>;
  /** Last attention push per session. */
  attention: Map<string, number>;
  /** Last finished-task announcement per session, for the cooldown window. */
  completed: Map<string, number>;
  /** Request timestamp of the job that produced that notice, not its delayed delivery time. */
  completedRequestAt: Map<string, number>;
}

/**
 * A finished run whose conversation is not over yet, kept for the moment it is.
 *
 * The run that started the tasks ends first, and its end is the end of what the user asked for only
 * once the tasks — and the turns those tasks woke — are done. So the announcement waits, and the
 * sentence carries the whole job: the kept run's start, the last settle's end. "The task lasted
 * 0h2m37s, started at 22:09:45, and ended at 22:12:22" is the number the user is waiting for, said
 * once, on every channel at once, when the conversation goes quiet.
 */
interface HeldCompletion {
  /** The run whose notice this is: its name, its request, its sentence. */
  request: CompletionAnnounceRequest;
  /** The start of the oldest kept run: the prompt that started the work. */
  startedAt: number | null;
  /** When the last of this conversation's activity settled — a run's end, or the last task. */
  settledAt: number;
  /** When the notice was first kept, for the cap that never swallows one. */
  heldSince: number;
  quietTimer: ReturnType<typeof setTimeout> | null;
  /**
   * The channels the caller chose, carried for the timers: the quiet window fires in the module's
   * own time, and it must send through the same sender the conversation's announcement uses — a
   * test's fakes, and never a second path to the real push service.
   */
  overrides: Partial<CompletionAnnounceEnv>;
}

interface HeldStore {
  held: Map<string, HeldCompletion>;
  /** The conversations with a run in flight, as the session reports it. */
  running: Set<string>;
}

const HELD_KEY = Symbol.for("pi-web:completion-notices-held");

function heldStore(): HeldStore {
  const store = globalThis as unknown as Record<symbol, HeldStore | undefined>;
  const existing = store[HELD_KEY];
  if (existing) return existing;
  const created: HeldStore = { held: new Map(), running: new Set() };
  store[HELD_KEY] = created;
  return created;
}

const LEDGER_LIMIT = 500;
const LEDGER_KEY = Symbol.for("pi-web:completion-notices");

function ledger(): NoticeLedger {
  const store = globalThis as unknown as Record<symbol, NoticeLedger | undefined>;
  const existing = store[LEDGER_KEY];
  if (existing) return existing;
  const created: NoticeLedger = {
    announced: new Map(),
    attention: new Map(),
    completed: new Map(),
    completedRequestAt: new Map(),
  };
  store[LEDGER_KEY] = created;
  return created;
}

/** Forget every announcement (tests; a restart of the process does the same). */
export function resetCompletionAnnouncements(): void {
  const book = ledger();
  book.announced.clear();
  book.attention.clear();
  book.completed.clear();
  book.completedRequestAt.clear();
  const store = heldStore();
  for (const sessionId of [...store.held.keys()]) releaseConversationCompletion(sessionId);
  store.running.clear();
}

function claim(book: NoticeLedger, key: string, now: number): boolean {
  if (book.announced.has(key)) return false;
  book.announced.set(key, now);
  while (book.announced.size > LEDGER_LIMIT) {
    const oldest = book.announced.keys().next().value as string;
    book.announced.delete(oldest);
  }
  return true;
}

/**
 * The key that identifies one finished run.
 *
 * The span is the run's fingerprint. A run this process never saw begin has no span, so
 * the clock it settled on is used, bucketed: two paths settling the same run a second
 * apart get one key, and a genuinely new run gets a new one.
 */
export function runAnnounceKey(
  sessionId: string,
  kind: "complete" | "failed",
  outcome: AnnounceRunOutcome,
  now: number,
): string {
  const { startedAt, endedAt } = outcome;
  if (typeof startedAt === "number" && typeof endedAt === "number" && endedAt >= startedAt) {
    return `${sessionId}|${kind}|${startedAt}|${endedAt}`;
  }
  return `${sessionId}|${kind}|bucket:${Math.floor(now / 30_000)}`;
}

/** The push event for a run's end, shared by the push payload and the sentence. */
export function runEndEvent(outcome: AnnounceRunOutcome): SessionPushEvent {
  if (outcome.status === "failed") return { kind: "failed", detail: outcome.error };
  return { kind: "complete", startedAt: outcome.startedAt, endedAt: outcome.endedAt };
}

/**
 * The outcome with a span filled in from the session file when the caller had none. Never
 * throws: a run keeps its announcement when the file cannot be read.
 */
async function withSpan(
  outcome: AnnounceRunOutcome,
  sessionId: string,
  env: Required<CompletionAnnounceEnv>,
): Promise<AnnounceRunOutcome> {
  const { startedAt, endedAt } = outcome;
  if (typeof startedAt === "number" && typeof endedAt === "number" && endedAt >= startedAt) return outcome;
  const fromFile = await env.lastRun(sessionId).catch(() => null);
  if (!fromFile) return outcome;
  return { ...outcome, startedAt: fromFile.startedAt, endedAt: fromFile.endedAt };
}

const ENV_DEFAULTS: CompletionAnnounceEnv = {
  now: () => Date.now(),
  notifyPush: (sessionId, event, sessionName) => notifySessionEvent(sessionId, event, sessionName),
  publishNtfy: (message) => publishNtfyMessage(message),
  raiseLocal: (options) => raiseMacNotificationWithDetail(options),
  localSettings: () => readLocalNotificationSettings(),
  lastRun: async (sessionId) => {
    const filePath = await resolveSessionPath(sessionId).catch(() => null);
    if (!filePath) return null;
    const last = await readLastRunTimes(filePath).catch(() => null);
    if (!last || typeof last.startedAt !== "number" || typeof last.endedAt !== "number" || last.endedAt < last.startedAt) {
      return null;
    }
    return { startedAt: last.startedAt, endedAt: last.endedAt };
  },
  sessionTitle: async (sessionId) => {
    const filePath = await resolveSessionPath(sessionId).catch(() => null);
    if (!filePath) return null;
    return readPromptTitle(filePath).catch(() => null);
  },
  backgroundTasksRunning: (sessionId) => backgroundTasksRunningCount(sessionId),
  backgroundTasksFreshCount: async (sessionId) => {
    // The running index caches what change frames said; a stale lease answer, a dropped frame
    // or a bridge that never leased leaves it saying "nothing running" while a task runs, and
    // the announcer must never speak a run finished on that word alone. Ask the extension's
    // registry directly (the read repairs the index as it records). Bounded: one round-trip
    // into the session's extension runtime; a late answer is answered by the cached count,
    // never by a hung notification.
    try {
      const { readBackgroundTaskCountsFresh } = await import("./background-tasks/bridges.ts");
      const fresh = await Promise.race([
        readBackgroundTaskCountsFresh(sessionId),
        new Promise<null>((resolve) => {
          const timer = setTimeout(() => resolve(null), BACKGROUND_TASK_READ_DEADLINE_MS);
          timer.unref?.();
        }),
      ]);
      return typeof fresh === "number" ? fresh : backgroundTasksRunningCount(sessionId);
    } catch {
      return backgroundTasksRunningCount(sessionId);
    }
  },
  supervisionWorkPending: (sessionId) => {
    // The coordinator's seam, read by name off `globalThis` (the evaluator-store shape). A
    // static import of `lib/agent-supervisor.ts` here would drag the supervisor, the bridges
    // and their whole chain into the web bundle for a probe the web process never answers
    // with; absence is the honest "no supervision work".
    const probe = (globalThis as Record<symbol, unknown>)[Symbol.for("pi-web:supervision-work-pending")];
    if (typeof probe !== "function") return false;
    try {
      return (probe as (sessionId: string) => boolean)(sessionId) === true;
    } catch {
      return false;
    }
  },
  backgroundTasksObserved: (sessionId) => backgroundTasksObservedIn(sessionId),
  runWokeByBackgroundTask: (sessionId, requestedAt) => runWokeByBackgroundTask(sessionId, requestedAt),
  supervisorEnabled: (sessionId) => {
    try {
      return conversationSupervisorEnabled(readSessionUiState(), sessionId);
    } catch {
      // A state file that cannot be read is no reason to silence a finished run: on is the
      // default, and the announcement path swallows nothing that reaches the chat.
      return true;
    }
  },
  conversationRunning: (sessionId) => {
    // Read by name off `globalThis` (the same seam as the supervision probe): a static import
    // of `lib/rpc-manager.ts` here would drag the whole session host into this module for one
    // boolean. Absence of the wrapper is "no run" — the truth for a conversation this process
    // does not hold, and the safe answer for a wrapper that is being destroyed.
    const sessions = (globalThis as Record<string, unknown>)["__piSessions"] as
      | Map<string, { isRunning?: () => boolean }>
      | undefined;
    try {
      return sessions?.get(sessionId)?.isRunning?.() === true;
    } catch {
      return false;
    }
  },
};

/**
 * Callers override one part (a test fakes the push, a caller supplies its own clock), so
 * every part is merged over the defaults and never read straight off the caller's object.
 */
function resolveEnv(overrides: Partial<CompletionAnnounceEnv> = {}): Required<CompletionAnnounceEnv> {
  const merged = { ...ENV_DEFAULTS } as Required<CompletionAnnounceEnv>;
  for (const [name, value] of Object.entries(overrides)) {
    if (value !== undefined) Object.assign(merged, { [name]: value });
  }
  return merged;
}

/**
 * A finished run that announces nothing says why, once, on the log — naming the session and
 * the key the announcement was booked under. This is the diagnostics for the report "the task
 * finished and no notification came": every gate names its reason (`skipped: AnnounceSkip`),
 * and nothing about the conversation itself is written — no prompt, no reply, no title.
 */
function skipAnnouncement(reason: AnnounceSkip, sessionId: string, key: string, signals?: string): void {
  console.log(
    `[pi-web] finished run in ${sessionId.slice(0, 8)}: skipped ${reason} (${key})${signals ? ` — signals: ${signals}` : ""}`,
  );
}

/**
 * Announce one run's end: the phone push, the ntfy message, and the Mac's Notification
 * Center row, each in the words the app uses, each asked once per run.
 */
export async function announceRunEnd(
  request: CompletionAnnounceRequest,
  overrides: Partial<CompletionAnnounceEnv> = {},
): Promise<AnnounceOutcome> {
  const env = resolveEnv(overrides);
  const { sessionId } = request;
  const sent = { push: false, ntfy: false, local: false };
  const now = env.now();
  // This call is a run of the conversation ending: its own work is over, whatever else is in flight.
  heldStore().running.delete(sessionId);
  if (request.outcome.status === "aborted") {
    skipAnnouncement("aborted", sessionId, `${sessionId}|aborted`);
    quietIfConversationIdle(sessionId, env, overrides);
    return { skipped: "aborted", key: `${sessionId}|aborted`, sent };
  }
  // A run that ended in an error says nothing out loud. The sentence the phone, the topic
  // and Notification Center would carry is the provider's own failure text (a 400, a
  // quota, an offline proxy), and the user asked not to be shown it: the failure is in
  // the chat, and it stays in the session file. Only a run that finished is announced.
  if (request.outcome.status === "failed") {
    skipAnnouncement("failed", sessionId, `${sessionId}|failed`);
    quietIfConversationIdle(sessionId, env, overrides);
    return { skipped: "failed", key: `${sessionId}|failed`, sent };
  }

  // Nothing is announced while the conversation is still at work, and a finished background task
  // announces nothing on its own.
  //
  // A background task changes what "the task finished" means. The run that started three tasks ends
  // in fifteen seconds while the tasks run for two more minutes, and each task that settles wakes a
  // turn of the agent's about its result. A notification for any of those is news about a task the
  // user can read in the card, in the words "The task lasted 0h0m15s" — not their task at all. So:
  //
  //  - a run that ends with tasks of this conversation still running is **kept**, not said;
  //  - so is a run of a conversation the extensions have background work for, even when its own
  //    tasks have settled: the task manager is about to wake a turn about each result, and the race
  //    between the extension's frame and the run's end is exactly how a settlement announcement got
  //    said at all. For a conversation with background work, the quiet window is the announcement;
  //  - the settlement of a task is not an announcement moment (see `noteBackgroundTasksSettled`);
  //  - the conversation going quiet is: the run that ends with nothing of this conversation running
  //    is the end of the job, and it is announced with the **kept run's start** and **this run's
  //    end** — the whole job in one sentence, on every channel, once.
  //
  // A run that ends with nothing running and nothing kept is an ordinary finished task, and it
  // announces straight away: a conversation with no background work is never made to wait.
  const cachedRunning = env.backgroundTasksRunning(sessionId);
  const freshRunning = await env.backgroundTasksFreshCount(sessionId);
  const runningNow = Math.max(cachedRunning, freshRunning ?? 0);
  const observed = env.backgroundTasksObserved(sessionId);
  const startedWork = request.backgroundWorkStarted === true;
  const queued = request.composerWorkPending === true;
  // The fresh registry read above is asynchronous. A queued prompt or continuation may start
  // while it is in flight; noteConversationRunStart() records that transition. Re-check the
  // session after the await, otherwise this older run can announce while the next run is live.
  const sessionRunStillActive = heldStore().running.has(sessionId);
  // The supervisor is asked at the same instant: `onAgentRunComplete` records this run's facts
  // with the coordinator (noteSupervisedRunEnd) **before** it reaches this announcer, so an owed
  // check, a follow-up on its timer, an evaluator, an armed continuation, a delivery in flight
  // and a revive are all already facts here. Each of them starts another run of this
  // conversation — measured on session 01a29402: the run ended, the check went owed, the
  // notification fired, a minute later the coordinator's recovery prompt ran and its end fired
  // the notification a second time. The conversation is at work; keep the notice.
  const supervised = env.supervisionWorkPending(sessionId);
  if (
    runningNow > 0
    || observed
    || startedWork
    || queued
    || sessionRunStillActive
    || supervised
  ) {
    const nothingElse = runningNow === 0 && !observed && !startedWork && !queued;
    const reason: AnnounceSkip = sessionRunStillActive && nothingElse && !supervised
      ? "session-running"
      : supervised && nothingElse && !sessionRunStillActive
        ? "supervision-pending"
        : "background-tasks";
    skipAnnouncement(
      reason,
      sessionId,
      `${sessionId}|${reason}`,
      `running ${runningNow} (cached ${cachedRunning}, read ${freshRunning ?? "unanswered"}), observed ${observed}, task started ${startedWork}, queued ${queued}, session run active ${sessionRunStillActive}, supervision pending ${supervised}`,
    );
    holdRunEnd(request, env, overrides);
    return { skipped: reason, key: `${sessionId}|${reason}`, sent };
  }
  const held = heldStore().held.get(sessionId);
  if (held) {
    const merged: CompletionAnnounceRequest = {
      // The kept run is the one the user asked for: its name and its request carry over, and its
      // start opens the sentence. This run's end closes it.
      ...held.request,
      requestedAt: request.requestedAt ?? held.request.requestedAt,
      outcome: {
        ...request.outcome,
        startedAt: earliest(held.startedAt, request.outcome.startedAt),
        endedAt: request.outcome.endedAt ?? now,
      },
    };
    releaseConversationCompletion(sessionId);
    return announceFinishedRun(merged, env);
  }
  // The turn a finished task woke, with nothing of the user's waiting behind it: the card is the
  // announcer (the row moves, a failure wears its mark), and this run says nothing on the desktop,
  // over push, or over ntfy.
  if (typeof request.requestedAt === "number" && env.runWokeByBackgroundTask(sessionId, request.requestedAt)) {
    skipAnnouncement("machine-woken", sessionId, `${sessionId}|machine-woken`);
    return { skipped: "machine-woken", key: `${sessionId}|machine-woken`, sent };
  }
  return announceFinishedRun(request, env);
}

/**
 * The announcement itself: the span, the title, the format, the dedupe, and the three channels.
 *
 * This is what `quietTick` and `noteConversationRunSettled` call directly. The conversation has
 * already been decided to be over by the time they ask, and a task of it that never settles must
 * not send the notice back into the hold that has been waiting for it — that is how a finished task
 * ends up with no notification at all.
 */
async function announceFinishedRun(
  request: CompletionAnnounceRequest,
  env: Required<CompletionAnnounceEnv>,
): Promise<AnnounceOutcome> {
  const { sessionId, sessionName } = request;
  const sent = { push: false, ntfy: false, local: false };
  const now = env.now();

  // The conversation's own supervisor switch, its header dot, is the first gate on every
  // channel: a reader who switched it off asked for this conversation to be quiet, and a
  // run of it announces nothing on the phone, over ntfy, or in Notification Center. The
  // ledger is not touched, so switching it back on does not swallow the next finished run.
  if (!env.supervisorEnabled(sessionId)) {
    skipAnnouncement("supervisor-off", sessionId, `${sessionId}|supervisor-off`);
    return { skipped: "supervisor-off", key: `${sessionId}|supervisor-off`, sent };
  }

  // A run this process has no numbers for asks the session's own file, so the phone and
  // the Mac read "the task lasted 0h18m13s …" instead of the short sentence. Best effort:
  // a run with no span anywhere is still announced.
  const outcome = await withSpan(request.outcome, sessionId, env);
  const kind = outcome.status === "failed" ? "failed" : "complete" as const;
  const key = runAnnounceKey(sessionId, kind, outcome, now);
  // A run whose end is older than the window is a run this process is catching up on
  // (a wrapper restored mid-run, a restart that settles what had already finished).
  if (typeof outcome.endedAt === "number" && now - outcome.endedAt > COMPLETION_NOTICE_MAX_AGE_MS) {
    skipAnnouncement("stale", sessionId, key);
    return { skipped: "stale", key, sent };
  }
  // The format is fixed, on every channel: the **title** is the session's name, and the
  // **content** is the run's one sentence ("The task lasted 0h18m13s, started at 10:04:34,
  // and ended at 10:22:47. This notification pops up at 10:22:47.").
  //
  // The title is the session's name, and a session that has none yet (nobody renamed it and
  // auto-naming has not named it) is titled the way the sidebar titles its row: its first
  // prompt. "Session complete" is the wrong format — it cannot say which task ended — and
  // silence for every session with auto-naming off is not a better answer. A session with no
  // prompt at all in its file is the only one left untitled, and it announces nothing.
  const title = sessionName?.trim()
    || (await env.sessionTitle(sessionId).catch(() => null))?.trim()
    || null;
  // The span is the other half: a run with no numbers can only say "Task finished.", which
  // is the same wrong format, so it is skipped too (`withSpan` already asked the file).
  const parts = completionAnnouncement(title, outcome);
  if (!parts) {
    const skipped: AnnounceSkip = title ? "no-span" : "unnamed";
    skipAnnouncement(skipped, sessionId, key);
    return { skipped, key, sent };
  }
  // quietTick() and the held-run path also perform async span/title reads. A new run can start
  // during either read, after their earlier idle check. Re-arm the notice instead of sending it
  // over the top of that run; the next settled run or quiet window will own delivery.
  if (heldStore().running.has(sessionId)) {
    skipAnnouncement("session-running", sessionId, `${sessionId}|session-running`);
    holdRunEnd(request, env, env);
    return { skipped: "session-running", key: `${sessionId}|session-running`, sent };
  }
  const book = ledger();
  // A logical user request can span several SDK runs (retry, continuation, report handling).
  // The run-span key only deduplicates the same SDK run, so also reserve the originating
  // request timestamp as the task-level idempotency key. New user requests update requestedAt;
  // machine continuations keep it, so they cannot emit another notification for the same task.
  const taskKey = typeof request.requestedAt === "number"
    && Number.isFinite(request.requestedAt)
    && request.requestedAt > 0
    ? `${sessionId}|task|${request.requestedAt}`
    : null;
  if (book.announced.has(key) || (taskKey !== null && book.announced.has(taskKey))) {
    skipAnnouncement("announced", sessionId, key);
    return { skipped: "announced", key, sent };
  }
  // One notice per session per window, where a window of background work is producing the runs.
  // A task manager that finishes three tasks settles a run for each of them, and Notification
  // Center gets three rows of the same sentence about one job the user asked for once. A session
  // with no background work is not in that situation, and every finished task of it is news.
  // A prompt the reader sent **after** the last notice is a new job, and it announces: its
  // request stamp is later than the notice, and suppressing it is the report "a task that
  // finished right after the last one said nothing on any channel". The cooldown only coalesces
  // runs whose request predates the last notice — the turns one job's finished tasks woke.
  if (env.backgroundTasksObserved(sessionId)) {
    const lastCompletion = book.completed.get(sessionId);
    // Compare request-to-request, not request-to-delivery. A background job's notice is
    // intentionally delayed until the conversation is quiet; a genuinely new prompt can
    // arrive during that quiet window and must not be mistaken for another run of the old job.
    const previousRequestAt = book.completedRequestAt.get(sessionId) ?? lastCompletion;
    const freshRequest = typeof request.requestedAt === "number"
      && typeof previousRequestAt === "number"
      && request.requestedAt > previousRequestAt;
    if (typeof lastCompletion === "number" && now - lastCompletion < COMPLETION_NOTICE_COOLDOWN_MS && !freshRequest) {
      skipAnnouncement("cooldown", sessionId, key);
      return { skipped: "cooldown", key, sent };
    }
  }

  // Claim both identities synchronously, after async title/span reads and policy gates. This
  // closes the race where two distinct SDK run completions for one request both attempt to send.
  if (!claim(book, key, now)) {
    skipAnnouncement("announced", sessionId, key);
    return { skipped: "announced", key, sent };
  }
  if (taskKey !== null) claim(book, taskKey, now);

  const event = runEndEvent(outcome);
  const settings = env.localSettings();
  // One payload builder for every channel, so the phone, the topic and Notification
  // Center read exactly the same sentence about one finished task.
  const message = sessionPushPayload(sessionId, parts.title, event, settings.locale);

  const [pushResult, ntfyResult, localResult] = await Promise.all([
    env.notifyPush(sessionId, event, parts.title)
      .then((delivery) => ({ ok: delivery === undefined || delivery.sent > 0, delivery: delivery ?? null }),
        () => ({ ok: false, delivery: null as PushDelivery | null })),
    env.publishNtfy({ title: message.title, body: message.body, priority: NTFY_PRIORITY })
      .then((result) => ({ ok: result.sent, status: result.status, error: result.error, statusCode: result.statusCode }),
        (error: unknown) => ({ ok: false, status: "failed" as const, error: error instanceof Error ? error.message : String(error), statusCode: 0 })),
    // The Mac's own row is the installation's switch; the push has none, because a
    // subscription is a device opting in, and ntfy has its own server-side switch.
    settings.enabled
      ? env.raiseLocal({ title: message.title, body: message.body }).then((result) => {
          const raised = typeof result === "boolean" ? result : result.raised === true;
          return { ok: raised, detail: typeof result === "boolean" ? null : (result.detail ?? null) };
        }, () => ({ ok: false, detail: "the local raise threw" }))
      : Promise.resolve({ ok: false, detail: null as string | null }),
  ]);
  sent.push = pushResult.ok;
  sent.ntfy = ntfyResult.ok;
  sent.local = localResult.ok;
  if (env.backgroundTasksObserved(sessionId)) {
    book.completed.set(sessionId, now);
    if (typeof request.requestedAt === "number" && Number.isFinite(request.requestedAt)) {
      book.completedRequestAt.set(sessionId, request.requestedAt);
    }
  }
  reportAnnouncement({ sessionId, sent, push: pushResult.delivery, ntfy: ntfyResult, local: localResult });
  return { sent, key, title: message.title, body: message.body };
}

/** A push endpoint, short: it names a device to its own server, and a full URL is log noise. */
function shortEndpoint(endpoint: string): string {
  return endpoint.replace(/^https:\/\//, "").slice(0, 24);
}

/**
 * How many failed endpoints the summary line names by hand. The per-device line is the audit
 * (`lib/web-push.ts` warns one per failure, naming the endpoint, its login and its relay device), so
 * the summary carries a count and a sample: at 34 subscriptions the verbatim list was a 2.5 KB warn
 * per finished run, repeating 34 lines the log has already printed.
 */
const PUSH_FAILURE_DETAIL_LIMIT = 6;

/** The failed endpoints, sampled; every one of them is named in its own line above this one. */
function pushFailureWords(failures: { endpoint: string; statusCode?: number; code?: string }[]): string {
  const named = failures.slice(0, PUSH_FAILURE_DETAIL_LIMIT)
    .map((failure) => failure.statusCode === undefined
      ? `${shortEndpoint(failure.endpoint)} no HTTP response${failure.code ? ` (${failure.code})` : ""}`
      : `${shortEndpoint(failure.endpoint)} HTTP ${String(failure.statusCode)}`)
    .join(" ");
  const rest = failures.length > PUSH_FAILURE_DETAIL_LIMIT
    ? ` … and ${String(failures.length - PUSH_FAILURE_DETAIL_LIMIT)} more, each named in its own line above`
    : "";
  return `${named}${rest}`;
}

/**
 * One line in the server's log for every notice: which channels answered, and why one of them did
 * not. Each channel swallows its own failure — a notification must never reach the chat — so
 * without this line "the phone never buzzed" and "this browser has no subscription" and "Apple
 * refused the key" are the same silence. A finished run is announced a handful of times a day:
 * the line is the way to answer "did Safari get it?" without a debugger.
 *
 * A device the batch **never asked** (`skipped`: the send budget ran out on a network that cannot
 * reach the push service) is named as that, never as a refusal: the reader must be able to tell "the
 * network is down" from "Apple refused this key".
 */
function reportAnnouncement(facts: {
  sessionId: string;
  sent: AnnounceOutcome["sent"];
  push: PushDelivery | null;
  ntfy: { status: string; error?: string; statusCode?: number };
  local?: { ok: boolean; detail?: string | null };
}): void {
  const { sessionId, sent, push, ntfy } = facts;
  const pushWords = push
    ? `${push.attempted === 0
        ? "no device is subscribed"
        : `${String(push.sent)}/${String(push.attempted)} device${push.attempted === 1 ? "" : "s"}`}`
    : sent.push ? "accepted" : "failed";
  const clauses: string[] = [];
  const failureWords = pushFailureWords(push?.failures ?? []);
  if (failureWords) clauses.push(`push failures: ${failureWords}`);
  if (push && push.skipped > 0) {
    clauses.push(`${String(push.skipped)} not asked (the ${String(Math.round(PUSH_SEND_BUDGET_MS / 1000))}s send budget ran out)`);
  }
  if (push && push.droppedStreak > 0) {
    clauses.push(`${String(push.droppedStreak)} subscription${push.droppedStreak === 1 ? "" : "s"} dropped after ${String(PUSH_MAX_FAIL_STREAK)} silent failures`);
  }
  if (push && push.droppedCap > 0) {
    clauses.push(`${String(push.droppedCap)} evicted (the store passed its cap; Safari re-subscribes on the next page open)`);
  }
  const detail = clauses.join(" | ");
  const ntfyDetail = ntfy.error ? ` (${ntfy.error.slice(0, 300)})` : "";
  // Notification Center dropping a banner is a macOS decision (the host process is not allowed,
  // a Focus mode is on), and osascript's own complaint is the only news that says which.
  const macDetail = !sent.local && facts.local?.detail ? ` (${String(facts.local.detail).slice(0, 200)})` : "";
  const line = `[pi-web] finished run in ${sessionId.slice(0, 8)}: push ${pushWords}, ntfy ${ntfy.status}${ntfy.statusCode ? ` HTTP ${String(ntfy.statusCode)}` : ""}${ntfyDetail}, mac ${sent.local ? "raised" : "not raised"}${macDetail}`;
  if (!sent.push || !sent.ntfy) console.warn(`${line}${detail ? ` — ${detail}` : ""}`);
  else console.info(line);
}

/**
 * The conversation's background tasks have all settled. **This announces nothing.**
 *
 * The bridge calls it (the extension's own frames are the only thing that knows a task stopped).
 * A finished task is not the end of what the user asked for: the card already shows the task, its
 * status, its exit and its log, and the task manager's default is to ask the agent for a turn about
 * the result — and that turn's end is the end of the job. So the settlement only re-arms the quiet
 * timer. If the conversation stays quiet for `CONVERSATION_QUIET_MS` with no run of its own, the
 * kept notice is said; if a turn starts, the timer is disarmed and that run's end says it, carrying
 * the kept run's start so the sentence names the whole job.
 */
export function noteBackgroundTasksSettled(sessionId: string, at = Date.now()): void {
  const held = heldStore().held.get(sessionId);
  if (!held) return;
  held.settledAt = Math.max(held.settledAt, at);
  armQuiet(sessionId, held.overrides);
}

/**
 * A run of this conversation has started, so the conversation is at work and a kept notice is not
 * due. The session calls this at `agent_start`; the run's own end is the call to `announceRunEnd`,
 * and that is what announces.
 */
export function noteConversationRunStart(sessionId: string): void {
  const store = heldStore();
  store.running.add(sessionId);
  const held = store.held.get(sessionId);
  if (held?.quietTimer) {
    clearTimeout(held.quietTimer);
    held.quietTimer = null;
  }
}

/** The run the conversation finished while its own work went on, kept for the moment it is over. */
function holdRunEnd(
  request: CompletionAnnounceRequest,
  env: Required<CompletionAnnounceEnv>,
  overrides: Partial<CompletionAnnounceEnv>,
): void {
  const store = heldStore();
  const existing = store.held.get(request.sessionId);
  const at = env.now();
  // A prompt the reader sent **after** the held request is a new job: its sentence starts at
  // this run, not at the older job's start, and its cap clock is its own. The supervision gate
  // makes this common — a notice kept for a supervised run is replaced when the reader starts
  // the next task while the coordinator is still working on the previous one.
  const isNewJob = typeof request.requestedAt === "number"
    && Number.isFinite(request.requestedAt)
    && (typeof existing?.request.requestedAt !== "number"
      || request.requestedAt > existing.request.requestedAt);
  store.held.set(request.sessionId, {
    request,
    startedAt: (isNewJob ? null : existing?.startedAt) ?? request.outcome.startedAt ?? null,
    settledAt: at,
    heldSince: isNewJob ? at : existing?.heldSince ?? at,
    quietTimer: null,
    overrides,
  });
  armQuiet(request.sessionId, overrides);
}

function armQuiet(sessionId: string, overrides: Partial<CompletionAnnounceEnv> = {}): void {
  const held = heldStore().held.get(sessionId);
  if (!held) return;
  if (held.quietTimer) clearTimeout(held.quietTimer);
  const timer = setTimeout(() => {
    held.quietTimer = null;
    void quietTick(sessionId, overrides).catch((error: unknown) => {
      console.error("[pi-web] the quiet-window notice failed:", error instanceof Error ? error.message : String(error));
    });
  }, CONVERSATION_QUIET_MS);
  timer.unref?.();
  held.quietTimer = timer;
}

/**
 * The quiet window closed on a kept notice.
 *
 * A conversation with a run in flight, or with tasks of its own still running, is not over: the
 * timer is re-armed and says nothing. `DEFERRED_NOTICE_MAX_WAIT_MS` is the cap that stops a task
 * which never settles (a server a task started and left running) from swallowing the notice for the
 * work the user did ask for.
 */
export async function quietTick(
  sessionId: string,
  overrides: Partial<CompletionAnnounceEnv> = {},
): Promise<AnnounceOutcome | null> {
  const store = heldStore();
  const held = store.held.get(sessionId);
  if (!held) return null;
  // The kept notice carries the channels of the run that made it: the timer passes them back, and a
  // tick that names none (the bridge's re-arm, a caller with no env) must not fall through to this
  // process's real push, ntfy and Notification Center.
  const env = resolveEnv({ ...held.overrides, ...overrides });
  const now = env.now();
  const freshRunning = await env.backgroundTasksFreshCount(sessionId);
  // A run of this conversation, live right now: the announcer's own record (`agent_start`'s
  // noteConversationRunStart) plus the open wrapper's answer for a wrapper restored mid-run.
  const runActive = store.running.has(sessionId) || env.conversationRunning(sessionId);
  const tasksRunning = Math.max(freshRunning ?? 0, env.backgroundTasksRunning(sessionId)) > 0;
  const working =
    tasksRunning
    || runActive
    || held.request.composerWorkPending === true
    // The coordinator's loop is conversation work: the notice waits for the follow-up run it
    // starts, and `DEFERRED_NOTICE_MAX_WAIT_MS` is the cap that never lets a stuck supervisor
    // swallow it.
    || env.supervisionWorkPending(sessionId);
  const atTheCap = now - held.heldSince >= DEFERRED_NOTICE_MAX_WAIT_MS;
  // The cap answers a stuck composer tray or a stuck supervisor loop — the two things the
  // conversation's own running signal does not count. It never overrules that signal. The Tasks
  // page marks a session Running while an agent run is live **or** its background tasks are in
  // flight, and the notice follows the same signal: it is due at the moment the page moves the
  // session to Recent, never while the page reads Running. Measured twice on 01a29988: the cap
  // tick landed 4s into a run that had just started a new build task — "the notification pops out
  // earlier even if the session is still running, and it pops out many times for one running
  // session" — and at the cap with the tasks running it spoke a finished task while the page
  // still read "Running · Waiting for background tasks" (a never-ending task: the user's prompt
  // buzzed while the job they can see Running goes on). A task that never settles keeps the
  // notice, exactly as the card keeps the session in Running; the settlement is what speaks it.
  if (working && (!atTheCap || runActive || tasksRunning)) {
    armQuiet(sessionId, held.overrides);
    return null;
  }
  const request: CompletionAnnounceRequest = {
    ...held.request,
    outcome: {
      ...held.request.outcome,
      startedAt: held.startedAt ?? held.request.outcome.startedAt,
      // The sentence ends at the last thing that settled, not on the timer's own tick. At the cap
      // the conversation is still working, and the notice is being said now, so it ends now — a
      // number minutes old would be read as a run this process is catching up on and stay silent.
      endedAt: atTheCap ? now : Math.max(held.settledAt, held.request.outcome.endedAt ?? 0),
    },
  };
  releaseConversationCompletion(sessionId);
  return announceFinishedRun(request, env);
}

/**
 * A run of this conversation ended, and the run is not news on its own: it is the turn a finished
 * task woke to hand in its result.
 *
 * Its end is still the conversation going quiet, and it is very often the *last* thing the user's
 * prompt set in motion. So this says nothing about the wake-up turn, and announces the notice kept
 * for the work that woke it, with **this run's end** closing the sentence. The session calls it when
 * its own gate has marked a run as machine-woken, because the announcement decision and the notice
 * for the user's run are one question and must be answered in one place.
 */
export async function noteConversationRunSettled(
  sessionId: string,
  end: { startedAt?: number; endedAt?: number; backgroundWorkStarted?: boolean; composerWorkPending?: boolean } = {},
  overrides: Partial<CompletionAnnounceEnv> = {},
): Promise<AnnounceOutcome | null> {
  const store = heldStore();
  store.running.delete(sessionId);
  const held = store.held.get(sessionId);
  if (!held) return null;
  const env = resolveEnv(overrides);
  const now = env.now();
  const freshRunning = await env.backgroundTasksFreshCount(sessionId);
  // Something of this conversation is still running — a task the registry says is running now,
  // a task this very turn started, a queued prompt that will start the next one, or supervision
  // that owes this run a check / follow-up / evaluation: the notice waits, as it always does.
  // A continuation may start while the fresh task-registry read is pending. Do not let the
  // settled wake turn announce the held user task over the top of that newer live run.
  if (
    Math.max(freshRunning ?? 0, env.backgroundTasksRunning(sessionId)) > 0
    || store.running.has(sessionId)
    || end.backgroundWorkStarted === true
    || end.composerWorkPending === true
    || env.supervisionWorkPending(sessionId)
  ) {
    held.settledAt = now;
    armQuiet(sessionId, held.overrides);
    return null;
  }
  const request: CompletionAnnounceRequest = {
    ...held.request,
    outcome: {
      ...held.request.outcome,
      startedAt: earliest(held.startedAt, end.startedAt),
      endedAt: end.endedAt ?? Math.max(held.settledAt, held.request.outcome.endedAt ?? 0),
    },
  };
  releaseConversationCompletion(sessionId);
  return announceFinishedRun(request, env);
}

/** A conversation whose bridge is gone has nothing left to wait for: its kept notice goes with it. */
export function releaseConversationCompletion(sessionId: string): void {
  const store = heldStore();
  const held = store.held.get(sessionId);
  if (held?.quietTimer) clearTimeout(held.quietTimer);
  store.held.delete(sessionId);
  store.running.delete(sessionId);
}

/**
 * The conversation's bridge is being released: its wrapper — the page's, the idle sweep's, the
 * memory valve's — is going away, and the kept notice goes with it. Destroying the notice here is
 * the report "the session completed and no notification came": the revived conversation with no
 * page idles out exactly when its kept notice is waiting on the quiet window, and the destroy
 * annihilated it (the quiet window's 10 s tick re-armed on the latched `queued` mark; the 10-min
 * cap lost the race to the 10-min idle timeout, twice over).
 *
 * So the bridge's release **says** the kept notice when the conversation has nothing running
 * anymore: a wrapper this process no longer holds has no run, and a direct read answers for the
 * tasks. A conversation whose tasks are genuinely still running keeps today's rule — the notice
 * is nobody's news while the job goes on, and the settlement path owns that case.
 *
 * The clear happens synchronously, the send is fire-and-forget: this is a teardown, and the
 * announcement ledger claims the key, so a concurrent announce cannot say it twice.
 */
export function flushHeldCompletion(sessionId: string): Promise<void> {
  const store = heldStore();
  const held = store.held.get(sessionId);
  if (!held) {
    releaseConversationCompletion(sessionId);
    return Promise.resolve();
  }
  const env = resolveEnv(held.overrides);
  if (env.supervisionWorkPending(sessionId)) {
    // The coordinator owes this conversation a check, a follow-up, an evaluation or a
    // continuation, and every one of those starts another run of it — a wrapper teardown is not
    // the end of the job. Announcing here is the notification that pops out mid-job while the
    // coordinator revives the conversation to continue. The kept notice and its quiet window
    // stay armed: the coordinator's run says it at its end, and the cap never swallows it.
    return Promise.resolve();
  }
  const request: CompletionAnnounceRequest = {
    ...held.request,
    outcome: {
      ...held.request.outcome,
      startedAt: held.startedAt ?? held.request.outcome.startedAt,
      endedAt: Math.max(held.settledAt, held.request.outcome.endedAt ?? 0),
    },
  };
  releaseConversationCompletion(sessionId);
  return (async () => {
    const freshRunning = await env.backgroundTasksFreshCount(sessionId);
    if (Math.max(freshRunning ?? 0, env.backgroundTasksRunning(sessionId)) > 0) return;
    await announceFinishedRun(request, env);
  })().catch((error: unknown) => {
    console.error("[pi-web] the bridge-release notice failed:", error instanceof Error ? error.message : String(error));
  });
}

/**
 * The wrapper's composer queue moved while a finished run's notice was held: a queued prompt
 * deleted (not claimed by a new run) clears the mark that kept the notice waiting, and the
 * quiet window is armed from that moment. A claimed prompt starts a run, and that run's own
 * start already cancels the quiet timer — this is the deletion path, the only way the mark
 * can go stale.
 */
export function noteComposerWorkPending(sessionId: string, pending: boolean): void {
  const held = heldStore().held.get(sessionId);
  if (!held) return;
  held.request.composerWorkPending = pending;
  if (!pending && !held.quietTimer) armQuiet(sessionId, held.overrides);
}

/** An aborted or failed run has no sentence of its own, and it is the conversation going quiet. */
function quietIfConversationIdle(sessionId: string, env: Required<CompletionAnnounceEnv>, overrides: Partial<CompletionAnnounceEnv>): void {
  const store = heldStore();
  const held = store.held.get(sessionId);
  if (!held) return;
  if (env.backgroundTasksRunning(sessionId) > 0 || store.running.has(sessionId)) return;
  void quietTick(sessionId, overrides).catch((error: unknown) => {
    console.error("[pi-web] the quiet-window notice failed:", error instanceof Error ? error.message : String(error));
  });
}

/** The earlier of two run starts, ignoring a caller that has no number for its run. */
function earliest(a: number | null | undefined, b: number | null | undefined): number | undefined {
  const known = [a, b].filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  return known.length ? Math.min(...known) : undefined;
}

/**
 * Announce that a session is parked on a dialog the user has to answer.
 *
 * A dialog announces once (its own id), and a session gets at most one of these pushes per
 * `ATTENTION_COOLDOWN_MS`: the trust and permission dialogs an MCP server raises at session
 * start are the buzzes people hear with no task running.
 */
export async function announceAttention(
  request: AttentionAnnounceRequest,
  overrides: Partial<CompletionAnnounceEnv> = {},
): Promise<AnnounceOutcome> {
  const env = resolveEnv(overrides);
  const { sessionId, sessionName, prompt, requestId } = request;
  const sent = { push: false, ntfy: false, local: false };
  const now = env.now();
  // The same switch as a finished run's: a conversation whose supervisor is off is not
  // watched, so a dialog it is parked on pushes nothing. Nothing is booked, so the next
  // conversation switched on is not behind a cooldown it never heard about.
  if (!env.supervisorEnabled(sessionId)) {
    skipAnnouncement("supervisor-off", sessionId, `${sessionId}|supervisor-off`);
    return { skipped: "supervisor-off", key: `${sessionId}|supervisor-off`, sent };
  }
  const book = ledger();
  const key = requestId ? `attention|${sessionId}|${requestId}` : `attention|${sessionId}|bucket:${Math.floor(now / 30_000)}`;
  if (!claim(book, key, now)) {
    skipAnnouncement("announced", sessionId, key);
    return { skipped: "announced", key, sent };
  }
  const last = book.attention.get(sessionId);
  if (typeof last === "number" && now - last < ATTENTION_COOLDOWN_MS) {
    skipAnnouncement("cooldown", sessionId, key);
    return { skipped: "cooldown", key, sent };
  }
  book.attention.set(sessionId, now);
  sent.push = await env.notifyPush(sessionId, { kind: "attention", detail: prompt }, sessionName)
    .then(() => true, () => false);
  return { sent, key };
}

/** The title/body a finished run produces for one locale, for callers that show it themselves. */
export function runEndMessage(
  sessionId: string,
  sessionName: string | null,
  outcome: AnnounceRunOutcome,
  locale: string,
): { title: string; body: string; url: string; tag: string } {
  return sessionPushPayload(sessionId, sessionName ?? undefined, runEndEvent(outcome), locale);
}
