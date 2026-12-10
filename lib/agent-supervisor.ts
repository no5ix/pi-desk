import { getSupervisorTimeoutsSync } from "./supervisor-settings.ts";

/**
 * Lightweight same-session task supervision.
 *
 * The supervisor never loads a second model or copies a transcript into another session.
 * It asks the existing session to audit its own task and continue until it emits an explicit
 * completion or blocked marker. State is deliberately bounded and process-local: session
 * history remains the durable source of truth.
 *
 * Three things decide when it acts, and all three are the conversation's own (`SupervisorHost` below,
 * wired in `lib/rpc-manager.ts`):
 *  - the header's **supervisor switch**, read live at every decision, so a flip during a running
 *    conversation takes effect on that conversation's next decision and cancels a check already
 *    scheduled for it;
 *  - whether the conversation is **finished**: a run that ends while its subagents or background
 *    tasks are at work, or that started background tasks of its own, owes a check that is taken when
 *    the work settles — never in the middle of it;
 *  - and, ahead of both, **what the run that ended declared**: a `[PI_SUPERVISOR_COMPLETE]` /
 *    `[PI_SUPERVISOR_BLOCKED]` final line is a fact about that run, and the worker has stopped, so the
 *    completion is recorded and the blocked marker opens the reader's window (`blockedWaitMs`) and then
 *    the independent evaluator at that run's end. A task count is published only while a lease is live,
 *    so a count left non-zero by a dead lease is never taken back — a blocked escalation deferred to a
 *    checkpoint that can never arrive is a blocked worker nobody ever evaluates.
 */

export const SUPERVISOR_COMPLETE_MARKER = "[PI_SUPERVISOR_COMPLETE]";
export const SUPERVISOR_BLOCKED_MARKER = "[PI_SUPERVISOR_BLOCKED]";
export const DEFAULT_SUPERVISOR_MAX_ATTEMPTS = 8;

const attempts = new Map<string, number>();
const MAX_TRACKED_SESSIONS = 200;

export function supervisorEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PI_WEB_SUPERVISOR !== "0" && env.PI_WEB_SUPERVISOR !== "false";
}

export function supervisorMaxAttempts(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.PI_WEB_SUPERVISOR_MAX_ATTEMPTS);
  return Number.isInteger(value) && value > 0 && value <= 20
    ? value
    : DEFAULT_SUPERVISOR_MAX_ATTEMPTS;
}

export function lastAssistantText(entries: unknown[]): string {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index] as {
      type?: unknown;
      message?: { role?: unknown; content?: unknown };
    } | null;
    if (entry?.type !== "message" || entry.message?.role !== "assistant") continue;
    const content = entry.message.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .filter((block): block is { type: string; text: string } =>
          Boolean(block && typeof block === "object"
            && (block as { type?: unknown }).type === "text"
            && typeof (block as { text?: unknown }).text === "string"))
        .map((block) => block.text)
        .join("\n");
    }
  }
  return "";
}

export type SupervisorDecision =
  | { kind: "complete" }
  | { kind: "blocked" }
  | { kind: "continue"; attempt: number }
  | { kind: "exhausted"; attempts: number }
  | { kind: "skip" };

/**
 * What the run's own final reply declares, before any attempt budget is touched: a verified
 * completion, a blocked marker, an abort, or nothing at all.
 *
 * The coordinator asks this at the instant a run ends, because a marker is a fact about **that run** —
 * the worker stopped, said what it thinks, and put a marker on its last line. Whatever the conversation
 * is doing afterwards (a background task's frame, a quiet moment) cannot change what that run declared,
 * so a marker is never deferred to a later checkpoint. Only a continuation — a prompt the supervisor
 * sends back into the conversation — has to wait for the conversation to be able to take it.
 */
export function supervisorMarker(
  outcome: "done" | "failed" | "aborted",
  assistantText: string,
): "complete" | "blocked" | "skip" | null {
  if (outcome === "aborted") return "skip";
  if (assistantText.includes(SUPERVISOR_COMPLETE_MARKER)) return "complete";
  if (assistantText.includes(SUPERVISOR_BLOCKED_MARKER)) return "blocked";
  return null;
}

export function decideSupervision(
  sessionId: string,
  outcome: "done" | "failed" | "aborted",
  assistantText: string,
  maxAttempts = DEFAULT_SUPERVISOR_MAX_ATTEMPTS,
): SupervisorDecision {
  const marker = supervisorMarker(outcome, assistantText);
  if (marker === "skip") {
    attempts.delete(sessionId);
    return { kind: "skip" };
  }
  if (marker === "complete") {
    attempts.delete(sessionId);
    return { kind: "complete" };
  }
  if (marker === "blocked") {
    attempts.delete(sessionId);
    return { kind: "blocked" };
  }
  const attempt = (attempts.get(sessionId) ?? 0) + 1;
  if (attempt > maxAttempts) {
    attempts.delete(sessionId);
    return { kind: "exhausted", attempts: maxAttempts };
  }
  attempts.delete(sessionId);
  attempts.set(sessionId, attempt);
  while (attempts.size > MAX_TRACKED_SESSIONS) {
    attempts.delete(attempts.keys().next().value as string);
  }
  return { kind: "continue", attempt };
}

/**
 * Which conversations are supervised, what a finished run is owed, and the moment it falls due.
 *
 * Two rules the user asked for, and the reason each one existed as a bug:
 *
 * 1. **The header's switch is read at the moment of every decision, never remembered.** The dot in
 *    front of the session title (`components/TopbarSupervisorSwitch.tsx`, `set-supervisor` in
 *    `lib/session-ui-state.ts`) is the conversation's own supervisor switch. Flipping it off must
 *    stop the next supervision round of a conversation that is *already running*, and flipping it on
 *    must start supervising that same run. A value captured at session start, or at run start, is
 *    the bug: the switch then answers for a moment that has already passed. So `supervisorOn` is a
 *    function the host reads live (the server's state file, stat-keyed: `readSessionUiState`), asked
 *    again when a scheduled check fires and again when a deferred one is evaluated.
 *  - **A flip creates a decision; it does not only change one.** Reading the switch live is what makes
 *    a flip change the conversation's *next* decision, and a conversation that has already finished has
 *    no next decision waiting: the coordinator only ever acts at a checkpoint another event made. So a
 *    flip on is also an event — `noteSupervisorSwitchChanged` arms the check the conversation owes right
 *    now — and the web process, which owns the state file, says so over `session.supervisorChanged`
 *    (`runtime/host.ts`). Without it the dot goes green over a conversation nobody will ever ask.
 * 2. **A conversation that is still at work is not finished.** A run that ends while its subagents
 *    are running, while its background tasks are running, or that started background tasks of its
 *    own, has not finished the job — it has only reached the end of one turn. Supervising that turn
 *    is what made the supervisor "come out" in the middle of work the user can watch in the task
 *    card. So the run's end records that a supervision check is **owed**, and the check is taken
 *    when the conversation is over: the extension's frames (`background-tasks/bridges.ts`) and the
 *    settlement of the last subagent report (`lib/subagent-runtime.ts`) are the checkpoints that ask
 *    again. This mirrors the announcer's quiet window (`lib/task-completion-server.ts`): the same
 *    question — "is this the end of what the user asked for?" — answered in the same shape.
 *
 * State is process-local and bounded, like the other long-lived server maps: it lives on `globalThis`
 * because Next's hot reload replaces the module, not the process, and it holds one small entry per
 * live conversation, released with the session's wrapper.
 */

/** A live conversation the supervisor can act on, described by the session that owns it. */
export interface SupervisorHost {
  sessionId: string;
  /** The conversation's supervisor switch, read live from the server's state. */
  supervisorOn: () => boolean;
  /** Background tasks the extension says this conversation is running right now. */
  backgroundTasksRunning: () => number;
  /** Subagent runs under this conversation that can still start a turn in it. */
  subagentsRunning: () => boolean;
  /** True when the conversation can take a prompt: alive, idle, not parked on a dialog. */
  canSend: () => boolean;
  /** The conversation's latest assistant text, the thing a check is judged from. */
  assistantText: () => string;
  /** Ask the conversation to continue: the supervisor's own prompt. */
  send: (prompt: string) => void;
  /** Whether the worker is currently running (a stalled worker needs a steer, not a new prompt). */
  isRunning: () => boolean;
  /** Queue a continuation into a running worker. */
  steer: (prompt: string) => void;
  /** Start a temporary, independent read-only evaluator for this worker. */
  evaluate: (trigger: SupervisorEvaluationTrigger) => Promise<SupervisorEvaluationResult>;
}

export type SupervisorEvaluationTrigger =
  | { kind: "blocked" }
  | {
      kind: "stalled";
      phase: string;
      noProgressMs: number;
      waitingForMcp: boolean;
      runningTool: { name: string; bounded: boolean | undefined } | null;
      unboundedCommand: boolean;
    };

export type SupervisorEvaluationResult =
  /** The worker can finish the original task on its own: the supervisor sends it **nothing**.
   *  `note` is the evaluator's own one-sentence account, for the log. */
  | { kind: "continue"; note: string }
  /** A genuine blocker, confirmed by the evaluator: its reason, and the instruction the worker is sent. */
  | { kind: "blocked"; reason: string; instruction: string };

/** The run that has just ended, as the supervisor needs it. */
export interface SupervisorRunEnd {
  host: SupervisorHost;
  outcome: "done" | "failed" | "aborted";
  /** The run called the extension's task tool, so work is in flight whatever the frames say yet. */
  backgroundWorkStarted: boolean;
}

/** A follow-up waiting to be sent, with the way to take it back. */
export interface SupervisorTimer {
  cancel: () => void;
}

/** Everything the coordinator asks the process for, so the rules are testable on a fake clock. */
export interface SupervisorEnv {
  now: () => number;
  /** The installation's master switch (`PI_WEB_SUPERVISOR=0` turns supervision off everywhere). */
  enabled: () => boolean;
  maxAttempts: () => number;
  /** The pause between a run's end and the check it owed, as the old inline timer had. */
  followUpDelayMs: number;
  /** How long a owed check survives a conversation that never goes quiet. */
  maxWaitMs: number;
  blockedWaitMs: number;
  schedule: (delayMs: number, run: () => void) => SupervisorTimer;
  log: (line: string) => void;
}

export type SupervisorEnvOverrides = Partial<SupervisorEnv>;

export const SUPERVISION_FOLLOW_UP_DELAY_MS = 30_000;
/** A check owed to a conversation whose work never settles is nobody's business after half an hour. */
export const SUPERVISION_MAX_WAIT_MS = 30 * 60_000;
const MAX_SUPERVISED_SESSIONS = 200;
const SUPERVISION_KEY = "__piWebAgentSupervision";

const SUPERVISION_ENV_DEFAULTS: SupervisorEnv = {
  now: () => Date.now(),
  enabled: () => supervisorEnabled(),
  maxAttempts: () => supervisorMaxAttempts(),
  followUpDelayMs: SUPERVISION_FOLLOW_UP_DELAY_MS,
  maxWaitMs: SUPERVISION_MAX_WAIT_MS,
  blockedWaitMs: 5 * 60_000,
  schedule: (delayMs, run) => {
    const timer = setTimeout(run, delayMs);
    timer.unref?.();
    return { cancel: () => clearTimeout(timer) };
  },
  log: (line) => console.info(line),
};

/** Callers override one part (a test's clock, a caller's log), so every part is merged, never read
 *  straight off the caller's object — the same shape `lib/task-completion-server.ts` resolves in. */
export function resolveSupervisorEnv(overrides: SupervisorEnvOverrides = {}): SupervisorEnv {
  return {
    now: overrides.now ?? SUPERVISION_ENV_DEFAULTS.now,
    enabled: overrides.enabled ?? SUPERVISION_ENV_DEFAULTS.enabled,
    maxAttempts: overrides.maxAttempts ?? SUPERVISION_ENV_DEFAULTS.maxAttempts,
    followUpDelayMs: overrides.followUpDelayMs ?? getSupervisorTimeoutsSync().turnFinishedMs,
    maxWaitMs: overrides.maxWaitMs ?? SUPERVISION_ENV_DEFAULTS.maxWaitMs,
    blockedWaitMs: overrides.blockedWaitMs ?? getSupervisorTimeoutsSync().blockedWaitMs,
    schedule: overrides.schedule ?? SUPERVISION_ENV_DEFAULTS.schedule,
    log: overrides.log ?? SUPERVISION_ENV_DEFAULTS.log,
  };
}

interface SupervisionEntry {
  host: SupervisorHost;
  /** The check a finished run owes, kept while the conversation is at work. */
  owed: { outcome: "done" | "failed" | "aborted"; at: number } | null;
  /** A check scheduled and not yet sent. */
  timer: SupervisorTimer | null;
  blockedTimer: SupervisorTimer | null;
  blockedAt: number | null;
  /** Prevent overlapping evaluator sessions for one worker. */
  evaluatorRunning: boolean;
  /** Bound evaluator escalations independently of the existing recovery-attempt counter. */
  evaluatorAttempts: number;
}

interface SupervisionStore {
  sessions: Map<string, SupervisionEntry>;
}

function supervisionStore(): SupervisionStore {
  const globals = globalThis as Record<string, unknown>;
  const existing = globals[SUPERVISION_KEY] as SupervisionStore | undefined;
  if (existing && existing.sessions instanceof Map) return existing;
  const created: SupervisionStore = { sessions: new Map() };
  globals[SUPERVISION_KEY] = created;
  return created;
}

/** Registers the conversation, or takes its entry and hands it the host that asked last. */
function supervise(host: SupervisorHost): SupervisionEntry {
  const store = supervisionStore();
  const existing = store.sessions.get(host.sessionId);
  if (existing) {
    existing.host = host;
    // Hot reload can carry entries created by the previous module shape.
    existing.blockedTimer ??= null;
    existing.blockedAt ??= null;
    existing.evaluatorRunning ??= false;
    existing.evaluatorAttempts ??= 0;
    return existing;
  }
  const entry: SupervisionEntry = { host, owed: null, timer: null, blockedTimer: null, blockedAt: null, evaluatorRunning: false, evaluatorAttempts: 0 };
  store.sessions.set(host.sessionId, entry);
  while (store.sessions.size > MAX_SUPERVISED_SESSIONS) {
    const oldest = store.sessions.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    store.sessions.get(oldest)?.timer?.cancel();
    store.sessions.delete(oldest);
  }
  return entry;
}

/** The switch, read live. A state file that cannot be read is no reason to stop watching: on is the
 *  default, and the announcer (`lib/task-completion-server.ts`) reads it the same way. */
function supervisorOn(host: SupervisorHost): boolean {
  try {
    return host.supervisorOn();
  } catch {
    return true;
  }
}

/** Background tasks of this conversation, as the extension's frames reported them. */
function backgroundTasksRunning(host: SupervisorHost): number {
  try {
    return Math.max(0, host.backgroundTasksRunning());
  } catch {
    return 0;
  }
}

function subagentsRunning(host: SupervisorHost): boolean {
  try {
    return host.subagentsRunning();
  } catch {
    return false;
  }
}

/** The conversation is still at work: the run that ended was not the end of the job. */
export function conversationAtWork(host: SupervisorHost): boolean {
  return backgroundTasksRunning(host) > 0 || subagentsRunning(host);
}

function canSend(host: SupervisorHost): boolean {
  try {
    return host.canSend();
  } catch {
    return false;
  }
}

function readAssistantText(host: SupervisorHost): string {
  try {
    return host.assistantText();
  } catch {
    return "";
  }
}

function shortSession(sessionId: string): string {
  return sessionId.slice(0, 8);
}

function cancelFollowUp(entry: SupervisionEntry): void {
  entry.timer?.cancel();
  entry.timer = null;
}

function cancelBlockedWait(entry: SupervisionEntry): void {
  entry.blockedTimer?.cancel();
  entry.blockedTimer = null;
  entry.blockedAt = null;
}

export function noteSupervisedUserInput(sessionId: string): void {
  const entry = supervisionStore().sessions.get(sessionId);
  if (!entry || !entry.blockedTimer) return;
  cancelBlockedWait(entry);
  console.info(`[supervisor] ${shortSession(sessionId)}: user input received; blocked escalation cancelled.`);
}

/** Nothing is owed and nothing is scheduled for this conversation any more. */
function finishSupervision(entry: SupervisionEntry, env: SupervisorEnv, reason: string): void {
  const had = entry.owed !== null || entry.timer !== null || entry.blockedTimer !== null;
  cancelFollowUp(entry);
  cancelBlockedWait(entry);
  entry.owed = null;
  if (had) env.log(`[supervisor] ${shortSession(entry.host.sessionId)}: ${reason}.`);
}

/**
 * A run of this conversation has ended.
 *
 * The switch is asked first, so a conversation switched off mid-run is supervised no more — including
 * this run, whose end is what this call is about. Then the check is recorded as owed for this run and
 * evaluated at once when the conversation is over, or kept while its subagents and background tasks
 * work.
 */
export function noteSupervisedRunEnd(run: SupervisorRunEnd, overrides: SupervisorEnvOverrides = {}): void {
  const env = resolveSupervisorEnv(overrides);
  const entry = supervise(run.host);
  if (!env.enabled()) return;
  // Stop is the user taking the conversation back: nothing is owed for a run they interrupted, and a
  // check scheduled for one is taken back (the same rule `decideSupervision` applies to an abort).
  if (run.outcome === "aborted") {
    finishSupervision(entry, env, "the run was stopped");
    return;
  }
  if (!supervisorOn(run.host)) {
    // Say it even when nothing was owed: this is the whole reason a conversation gets no check, and a
    // silent no-op is how "why didn't the supervisor come out?" became unauditable. The announcer
    // (`lib/task-completion-server.ts`) logs its own `supervisor-off` skip for the same reason.
    cancelFollowUp(entry);
    entry.owed = null;
    env.log(`[supervisor] ${shortSession(run.host.sessionId)}: the switch is off, a finished run asks for nothing.`);
    return;
  }
  entry.owed = { outcome: run.outcome, at: env.now() };
  // The run's own markers are decided now, whatever the task manager has to say (see
  // `evaluateSupervision`); only a continuation is kept for the moment the tasks settle. A run that
  // called the extension's task tool has work in flight whatever its frames have reported yet, and only
  // the extension's frames know a task settled — the same signal the announcer's quiet window waits for.
  evaluateSupervision(entry, env, "the run just ended", run.backgroundWorkStarted);
}

/**
 * The extension reported what this conversation's task manager is running.
 *
 * The frames are the only thing that knows a background task stopped, so this is the checkpoint that
 * lets a check owed by a run that ended mid-work finally fall due.
 */
export function noteSupervisedBackgroundTasks(
  sessionId: string,
  running: number,
  overrides: SupervisorEnvOverrides = {},
): void {
  if (running > 0) return;
  const entry = supervisionStore().sessions.get(sessionId);
  if (!entry) return;
  evaluateSupervision(entry, resolveSupervisorEnv(overrides));
}

/** A run of the conversation settled and started nothing: the conversation may be over. */
export function noteSupervisedConversationQuiet(sessionId: string, overrides: SupervisorEnvOverrides = {}): void {
  const entry = supervisionStore().sessions.get(sessionId);
  if (!entry) return;
  evaluateSupervision(entry, resolveSupervisorEnv(overrides));
}

/**
 * The conversation is live in this process, whether or not anything has happened in it yet.
 *
 * A supervision entry used to be born at a run's end, so a conversation this process had not run was
 * invisible to the coordinator: the reader could flip its switch and there was no entry to arm, no
 * host to ask and no prompt to send. The wrapper registers its host the moment it exists, so "is this
 * conversation supervised, and what would happen to it?" has an answer from the moment the conversation
 * is open. The entry still leaves with the wrapper (`releaseSupervisedSession`).
 */
export function registerSupervisedHost(host: SupervisorHost): void {
  supervise(host);
}

/**
 * The conversation's switch changed, as the reader's click says it did.
 *
 * Only one of the two directions was ever a no-op, and it is the one the switch exists for.
 *
 *  - **Off** takes back a check already scheduled for the conversation, now, instead of leaving it to
 *    fire on its delay.
 *  - **On** has to *create* the decision, because none exists. The coordinator only ever acts at a
 *    checkpoint another event made — a run's end, a background task's frame, a quiet moment — and a
 *    conversation that has already finished has made none. Reading the switch live is what makes a
 *    flip change the *next* decision; it cannot make a decision the reader is waiting for. That is
 *    the report "I turned the supervisor on and the supervisor didn't come out": the dot is green,
 *    the record is right, and nothing is owed, scheduled or even registered.
 *
 * So turning it on arms the check this conversation owes right now, through every gate every other
 * check passes — the installation's switch, the conversation's own switch read live again, whether it
 * is at work, whether it can take a prompt, and whether its latest reply already carries a marker. A
 * conversation with no reply to audit yet owes nothing, and its next run's end arms the check as usual.
 *
 * The caller is the web process, which owns the state file. It has to say so, because the runtime is
 * the process that supervises and a flip is the one change to that file no run, frame or quiet moment
 * would otherwise carry to it.
 */
export function noteSupervisorSwitchChanged(
  sessionId: string,
  on: boolean,
  overrides: SupervisorEnvOverrides = {},
): void {
  const env = resolveSupervisorEnv(overrides);
  const entry = supervisionStore().sessions.get(sessionId);
  if (!entry) {
    // This process holds no conversation it can supervise, so no prompt can reach it whatever the
    // record says. Named, because this is the exact moment a reader asks why nothing came out.
    if (on) env.log(`[supervisor] ${shortSession(sessionId)}: the switch is on, but this process holds no conversation it can supervise.`);
    return;
  }
  if (!on) {
    finishSupervision(entry, env, "switched off, the scheduled check was dropped");
    return;
  }
  if (!env.enabled()) return;
  if (readAssistantText(entry.host).trim() === "") {
    env.log(`[supervisor] ${shortSession(sessionId)}: the switch is on, and there is no reply to audit yet.`);
    return;
  }
  entry.owed = { outcome: "done", at: env.now() };
  evaluateSupervision(entry, env, "the switch was turned on");
}

/** The conversation's wrapper is gone: its entry and its timer go with it. */
export function releaseSupervisedSession(sessionId: string): boolean {
  const store = supervisionStore();
  const entry = store.sessions.get(sessionId);
  if (!entry) return false;
  cancelFollowUp(entry);
  cancelBlockedWait(entry);
  store.sessions.delete(sessionId);
  return true;
}

/** Every supervised conversation: for the debug view and the tests, states and ages only. */
export function supervisionSnapshot(now = Date.now()): Record<string, { owed: boolean; owedForMs: number | null; scheduled: boolean }> {
  const out: Record<string, { owed: boolean; owedForMs: number | null; scheduled: boolean }> = {};
  for (const [sessionId, entry] of supervisionStore().sessions) {
    out[sessionId] = {
      owed: entry.owed !== null,
      owedForMs: entry.owed ? Math.max(0, now - entry.owed.at) : null,
      scheduled: entry.timer !== null || entry.blockedTimer !== null,
    };
  }
  return out;
}

/** Drop every entry. For tests and for a process that stops supervising. */
export function clearAllSupervision(): number {
  const store = supervisionStore();
  const count = store.sessions.size;
  for (const entry of store.sessions.values()) { cancelFollowUp(entry); cancelBlockedWait(entry); }
  store.sessions.clear();
  return count;
}

/**
 * Take the check a run owes.
 *
 * The order is the whole point, and it has two halves.
 *
 * **A marker is decided at this instant.** A marker is a fact about the run that ended, stated by that
 * run's own final reply: the worker stopped and declared itself done, or declared itself blocked and
 * asked for a human. Nothing that happens afterwards changes what that run said, so a marker never waits
 * for the conversation to settle. The deferral below waits for the conversation's background tasks and
 * subagents to settle, and a conversation's task count is reported by the extension only while a lease
 * is live (`lib/background-tasks/bridges.ts`) — a count left non-zero by a lease that died is never taken
 * back. A blocked worker whose escalation was deferred to a frame that can never arrive is a blocked
 * worker nobody ever evaluates, and the reader who set "Blocked marker: wait for user" sees no evaluator
 * session at all, with nothing in the log to say why.
 *
 * **A continuation waits.** A prompt the supervisor sends back into the conversation has to land where
 * it can be taken: not in the middle of its subagents' work, not while a run is still settling. So the
 * marker-less path keeps the deferral, and the next checkpoint (a task's frame, the last subagent
 * report, the next run's end) asks again.
 *
 * `why` names the checkpoint that asked, and only the checkpoints a reader can be waiting on pass it: a
 * run's end says why nothing came out, while the extension's frames — which arrive continuously — stay
 * quiet and just keep the check owed.
 */
function evaluateSupervision(
  entry: SupervisionEntry,
  env: SupervisorEnv,
  why?: string,
  workInFlight = false,
): void {
  const owed = entry.owed;
  if (!owed) return;
  if (!env.enabled()) return;
  const host = entry.host;
  if (!supervisorOn(host)) {
    finishSupervision(entry, env, "the supervisor is off for this conversation");
    return;
  }
  const text = readAssistantText(host);
  if (supervisorMarker(owed.outcome, text)) {
    // The marker is consumed by this checkpoint, so no later checkpoint judges the same reply twice.
    entry.owed = null;
    const decision = decideSupervision(host.sessionId, owed.outcome, text, env.maxAttempts());
    if (decision.kind === "complete") {
      entry.evaluatorAttempts = 0;
      cancelBlockedWait(entry);
      env.log(`[supervisor] ${shortSession(host.sessionId)} reported verified completion.`);
    } else if (decision.kind === "blocked") {
      if (entry.evaluatorAttempts > 0) {
        env.log(`[supervisor] ${shortSession(host.sessionId)} reported blocked again; reusing its evaluator.`);
        runSupervisorEvaluator(entry, { kind: "blocked" }, env);
      } else {
        scheduleBlockedEscalation(entry, env);
      }
    }
    return;
  }
  if (env.now() - owed.at > env.maxWaitMs) {
    finishSupervision(entry, env, "the wait for the conversation to finish ran out");
    return;
  }
  if (workInFlight || conversationAtWork(host)) {
    if (why) {
      env.log(workInFlight
        ? `[supervisor] ${shortSession(host.sessionId)} started background work, the check waits for it.`
        : `[supervisor] ${shortSession(host.sessionId)} is at work (${String(backgroundTasksRunning(host))} background task(s), subagents ${subagentsRunning(host) ? "running" : "quiet"}) after ${why}, the check stays owed.`);
    }
    return;
  }
  // A continuation needs the conversation able to take a prompt; the follow-up timer asks again when it
  // fires, and a conversation that became busy in the delay keeps what it owes.
  if (!canSend(host)) {
    if (why) env.log(`[supervisor] ${shortSession(host.sessionId)} cannot take a prompt after ${why}, the check stays owed.`);
    return;
  }
  entry.owed = null;
  const decision = decideSupervision(host.sessionId, owed.outcome, text, env.maxAttempts());
  if (decision.kind === "continue") {
    scheduleSupervisorFollowUp(entry, owed.outcome, decision.attempt, env);
    return;
  }
  if (decision.kind === "exhausted") env.log(`[supervisor] ${shortSession(host.sessionId)} reached the recovery limit (${String(decision.attempts)}).`);
}

/**
 * Give the user time to resolve a blocked worker before opening the evaluator.
 *
 * The window is the reader's own threshold (`blockedWaitMs`, Settings › Supervisor), and the moment it
 * runs out is a decision the log has to answer for: a reader who set it and watched the clock asks
 * "why is there no evaluator session?", and a window that closes in silence is the report that the
 * threshold does nothing.
 */
function scheduleBlockedEscalation(entry: SupervisionEntry, env: SupervisorEnv): void {
  const host = entry.host;
  if (entry.blockedTimer) {
    env.log(`[supervisor] ${shortSession(host.sessionId)} reported blocked again inside the open window; the window stands.`);
    return;
  }
  entry.blockedAt = env.now();
  env.log(`[supervisor] ${shortSession(host.sessionId)} is blocked; waiting ${Math.round(env.blockedWaitMs / 1000)}s for user input.`);
  entry.blockedTimer = env.schedule(env.blockedWaitMs, () => {
    entry.blockedTimer = null;
    entry.blockedAt = null;
    if (!env.enabled()) {
      env.log(`[supervisor] ${shortSession(host.sessionId)}: the blocked window ran out and the installation's switch is off, no evaluator.`);
      return;
    }
    if (!supervisorOn(host)) {
      env.log(`[supervisor] ${shortSession(host.sessionId)}: the blocked window ran out and the switch is off, no evaluator.`);
      return;
    }
    if (!readAssistantText(host).includes(SUPERVISOR_BLOCKED_MARKER)) {
      env.log(`[supervisor] ${shortSession(host.sessionId)}: the blocked window ran out, the latest reply no longer carries the blocked marker, no evaluator.`);
      return;
    }
    env.log(`[supervisor] ${shortSession(host.sessionId)}: the blocked window ran out, opening the evaluator.`);
    runSupervisorEvaluator(entry, { kind: "blocked" }, env);
  });
}

/**
 * A running worker has exceeded the existing liveness notice threshold. The liveness watchdog
 * already distinguishes silent model/MCP waits from tools and commands; the evaluator gets that
 * phase information and decides what the worker should do next.
 */
export function noteSupervisedStall(
  sessionId: string,
  details: Omit<Extract<SupervisorEvaluationTrigger, { kind: "stalled" }>, "kind">,
  overrides: SupervisorEnvOverrides = {},
): void {
  const env = resolveSupervisorEnv(overrides);
  const entry = supervisionStore().sessions.get(sessionId);
  if (!entry || !env.enabled() || !supervisorOn(entry.host)) return;
  entry.evaluatorRunning ??= false;
  entry.evaluatorAttempts ??= 0;
  runSupervisorEvaluator(entry, { kind: "stalled", ...details }, env);
}

/**
 * Run one evaluator at a time for this worker. It never contacts the worker itself: the coordinator
 * reads the decision and acts on it through the worker's own host - **CONTINUE sends nothing at all**
 * (a worker the evaluator finds able to finish needs no prompt, and steering it is talking over it),
 * and **BLOCKED is delivered to the worker** (the confirmed reason plus the evaluator's instruction),
 * which is the half that used to stop at the log line and leave the worker untouched.
 */
function runSupervisorEvaluator(
  entry: SupervisionEntry,
  trigger: SupervisorEvaluationTrigger,
  env: SupervisorEnv,
): void {
  if (!env.enabled() || !supervisorOn(entry.host)) return;
  if (entry.evaluatorRunning) {
    // One evaluator per worker. Named, because a blocked worker that gets no evaluator looks identical
    // to a supervisor that never noticed the marker.
    env.log(`[supervisor] ${shortSession(entry.host.sessionId)}: an evaluator is already running, the ${trigger.kind} escalation waits for it.`);
    return;
  }
  if (entry.evaluatorAttempts >= env.maxAttempts()) {
    env.log(`[supervisor] ${shortSession(entry.host.sessionId)} reached the evaluator escalation limit (${String(env.maxAttempts())}).`);
    return;
  }
  entry.evaluatorAttempts += 1;
  entry.evaluatorRunning = true;
  const host = entry.host;
  env.log(`[supervisor] ${shortSession(host.sessionId)}: starting evaluator (${trigger.kind}).`);

  void Promise.resolve()
    .then(() => host.evaluate(trigger))
    .then((result) => {
      if (supervisionStore().sessions.get(host.sessionId) !== entry) return;
      if (!env.enabled() || !supervisorOn(host)) return;
      if (result.kind === "continue") {
        // The evaluator's whole answer is "this worker needs nothing". The conversation is neither
        // blocked nor at fault, so no prompt is built and nothing is steered. The attempt count is
        // deliberately left standing: a worker that keeps landing on the blocked marker cannot
        // re-open the evaluator forever.
        env.log(`[supervisor] ${shortSession(host.sessionId)}: the evaluator found no blocker${result.note ? `: ${result.note}` : ""}; nothing is sent to the worker.`);
        return;
      }
      // A confirmed blocker is the decision that reaches the worker, and it is not left in the log.
      // The report this pins: the evaluator answered BLOCKED and the worker got no steer at all.
      env.log(`[supervisor] ${shortSession(host.sessionId)}: evaluator confirmed a genuine blocker: ${result.reason}`);
      const prompt = [
        "Pi Supervisor coordinator: an independent evaluator inspected your task and confirmed you are blocked.",
        `The evaluator's read of the blocker: ${result.reason}`,
        "Do not stop at the blocker: do every part of the original request that does not depend on it, then end with one short sentence naming exactly what you need from the user.",
        "Evaluator instruction:",
        result.instruction,
      ].join("\n\n");
      try {
        if (host.isRunning()) {
          host.steer(prompt);
          env.log(`[supervisor] ${shortSession(host.sessionId)}: the blocker was steered to the running worker.`);
        } else if (canSend(host)) {
          host.send(prompt);
          env.log(`[supervisor] ${shortSession(host.sessionId)}: the blocker was sent to the worker as a continuation.`);
        } else {
          env.log(`[supervisor] ${shortSession(host.sessionId)}: the evaluator confirmed a blocker, but the worker cannot currently accept a prompt.`);
        }
      } catch (error) {
        env.log(`[supervisor] ${shortSession(host.sessionId)}: could not deliver the evaluator's blocker: ${error instanceof Error ? error.message : String(error)}`);
      }
    })
    .catch((error: unknown) => {
      env.log(`[supervisor] ${shortSession(host.sessionId)}: evaluator failed: ${error instanceof Error ? error.message : String(error)}`);
    })
    .finally(() => {
      entry.evaluatorRunning = false;
    });
}

/**
 * The short pause before a check, then the check.
 *
 * The delay is the old inline timer's, and the re-reads are the point: a switch flipped, a task
 * started, a prompt queued in the pause all land before the prompt goes out, because every part is
 * asked again when the timer fires. A conversation that became busy in the pause keeps what it owes.
 */
function scheduleSupervisorFollowUp(
  entry: SupervisionEntry,
  outcome: "done" | "failed" | "aborted",
  attempt: number,
  env: SupervisorEnv,
): void {
  cancelFollowUp(entry);
  const host = entry.host;
  entry.timer = env.schedule(env.followUpDelayMs, () => {
    entry.timer = null;
    if (!env.enabled()) return;
    if (!supervisorOn(host)) {
      env.log(`[supervisor] ${shortSession(host.sessionId)}: switched off, the scheduled check was dropped.`);
      return;
    }
    if (conversationAtWork(host) || !canSend(host)) {
      entry.owed = { outcome, at: env.now() };
      env.log(`[supervisor] ${shortSession(host.sessionId)} is at work, the check waits.`);
      return;
    }
    try {
      host.send(buildSupervisorPrompt(attempt, env.maxAttempts()));
    } catch (error) {
      console.error("[supervisor] continuation prompt failed:", error instanceof Error ? error.message : String(error));
      return;
    }
    env.log(`[supervisor] ${shortSession(host.sessionId)} is being checked (attempt ${String(attempt)}/${String(env.maxAttempts())}).`);
  });
}

export function buildSupervisorPrompt(attempt: number, maxAttempts: number): string {
  return [
    "Pi Supervisor: your previous turn ended, but the task has not yet been independently marked complete.",
    "Review the original user request and the work already present in this conversation.",
    "Inspect the actual files and Git state where relevant; do not rely only on your previous final message.",
    "Compare the work against every requirement. Preserve completed work and do not repeat or overwrite it.",
    "If requirements remain, implement them now. Run relevant focused checks and continue working rather than returning another plan.",
    "If every requirement is genuinely complete, finish with this exact marker on its own final line: " + SUPERVISOR_COMPLETE_MARKER,
    "If progress is impossible without a human decision, finish with this exact marker on its own final line: " + SUPERVISOR_BLOCKED_MARKER + " and explain what is needed.",
    "Do not emit either marker while any requirement remains unfinished.",
    "This is automatic recovery attempt " + String(attempt) + " of " + String(maxAttempts) + ".",
  ].join("\n\n");
}
