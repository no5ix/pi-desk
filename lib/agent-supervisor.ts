import { getSupervisorTimeoutsSync } from "./supervisor-settings.ts";
import type { SupervisorNoticeDelivery, SupervisorNoticeInput } from "./supervisor-notice.ts";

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
 *
 * The coordinator owns one more thing, and it is the one part of it that touches the worker's work:
 * **ending a run** (see `stopUnboundedRun`). A worker inside a shell command that nothing will ever
 * stop is not idle, it is *held*: pi consumes steering only between tool calls, so a steer parks behind
 * the command for its whole life and the conversation answers nothing — the reader sees a queued row and
 * a composer locked for the length of the command. The wire protocol offers no per-tool-call cancel
 * (`abort_bash` is the composer's `!` command, not a model tool call), so the only primitive is a
 * run-level abort. The evaluator never holds it: it stays a read-only judge whose
 * `intervention: "stop_run"` is a recommendation the coordinator may refuse. The coordinator acts only
 * on a command its own liveness read can see is unbounded, at most `maxAborts()` times per conversation,
 * and never as the reader's Stop: no composer-queue pause, no parked-prompt recall, no forced wrapper
 * shutdown. The kill is half the fix; the instruction armed behind it is the half that stops the worker
 * re-issuing the same command into the next run.
 */

export const SUPERVISOR_COMPLETE_MARKER = "[PI_SUPERVISOR_COMPLETE]";
export const SUPERVISOR_BLOCKED_MARKER = "[PI_SUPERVISOR_BLOCKED]";
export const DEFAULT_SUPERVISOR_MAX_ATTEMPTS = 8;
/**
 * Runs the coordinator may end per conversation. One: a kill that did not unstick the worker is the
 * reader's problem, not a second kill, and a loop that keeps re-ending a re-issued command is worse than
 * the hang it started from. `PI_WEB_SUPERVISOR_MAX_ABORTS=0` takes the ability away entirely.
 */
export const DEFAULT_SUPERVISOR_MAX_ABORTS = 1;

/** Resolved like the attempt budget: a reader can turn the coordinator's kill off, and cap it at five. */
export function supervisorMaxAborts(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.PI_WEB_SUPERVISOR_MAX_ABORTS);
  return Number.isInteger(value) && value >= 0 && value <= 5 ? value : DEFAULT_SUPERVISOR_MAX_ABORTS;
}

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
  const finalLine = assistantText.trim().split(/\r?\n/).at(-1)?.trim();
  if (finalLine === SUPERVISOR_COMPLETE_MARKER) return "complete";
  if (finalLine === SUPERVISOR_BLOCKED_MARKER) return "blocked";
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
  send: (prompt: string) => void | Promise<unknown>;
  /** Whether the worker is running. The follow-up check never asks it (a check reaches an idle
   *  conversation only); the coordinator's **stop** does, because a run to end is a run in flight. */
  isRunning: () => boolean;
  /** Queue a continuation into a running worker. Nothing steers today - a confirmed blocker is logged,
   *  never delivered - so this is the host's capability, not a coordinator prompt path. */
  steer: (prompt: string) => void;
  /** Ask this worker's evaluator — the **one** session the worker owns, reused for every escalation
   *  (`lib/supervisor-evaluator-store.ts`) — for an independent read-only verdict.
   *
   *  The contract is the evaluator's own lifecycle, and `lib/supervisor-evaluator-run.ts` is what keeps it:
   *  the promise resolves **only after that evaluator's run has settled**, and what it resolves with is the
   *  answer written after the brief was sent. A verdict is never read out of a transcript the evaluator has
   *  not finished writing, so a `blocked` verdict always carries text the evaluator really produced. */
  evaluate: (trigger: SupervisorEvaluationTrigger) => Promise<SupervisorEvaluationResult>;
  /**
   * Write the coordinator's own row into the **worker's conversation**: a display-only custom message that
   * names the verdict, the evaluator's reason, its advice, and what the coordinator did.
   *
   * This is not a prompt and it is not a steer. The host appends it with `triggerTurn: false`, which in
   * pi's `sendCustomMessage` is the one branch that commits the entry and emits its message events without
   * starting a run — so the reader sees the supervision happen in the conversation they are looking at.
   * When the conversation's wrapper is gone, the host writes the same entry into the conversation's **file**:
   * the conversation outlives the wrapper, and a row that lands on the reader's next page load is a verdict
   * delivered, while a verdict dropped because the reader navigated away is the report "the coordinator
   * didn't come out in the worker session". A host that omits `postNotice` is a conversation the coordinator
   * can only describe in its own log, which is the same report.
   */
  postNotice?: (notice: SupervisorNoticeInput) => void | Promise<void>;
  /**
   * Whether the coordinator may end this run: a run is in flight, the wrapper is alive, and what holds it
   * is something nothing will ever stop. A host that does not answer is a host the coordinator never
   * kills — the ability is granted by the wiring in `lib/rpc-manager.ts`, never assumed here.
   */
  canAbort?: () => boolean;
  /**
   * End the running run as the coordinator's intervention, not as the reader's Stop. Resolves once the run
   * has unwound; a rejection goes to the log and the armed continuation is taken back.
   */
  abort?: (reason: string) => void | Promise<void>;
}

export type SupervisorEvaluationTrigger =
  | { kind: "blocked" }
  | {
      kind: "stalled";
      phase: string;
      noProgressMs: number;
      waitingForMcp: boolean;
      /** The call holding the run. `command` is the shell command text when there is one, truncated: it
       *  is what a coordinator stop names to the worker, so the worker knows which call disappeared. */
      runningTool: { name: string; bounded: boolean | undefined; command?: string } | null;
      /** The ids of the calls the run holds, oldest first. The newest is the one a stop names. */
      toolCallIds: string[];
      unboundedCommand: boolean;
    };

export type SupervisorEvaluationResult =
  /** The worker can finish the original task on its own: the supervisor sends it **nothing**.
   *  `note` is the evaluator's own one-sentence account, for the log. */
  | { kind: "continue"; note: string; instruction: string | null }
  /** A genuine blocker, confirmed by the evaluator: its reason and the instruction it proposed.
   *
   *  `instruction` is the evaluator's own next step, in its words, or `null` when it named none. It is the
   *  **only** text the coordinator ever puts in a worker's prompt as the evaluator's advice, so a verdict
   *  with no instruction sends no advice and no prompt — the coordinator has no sentence of its own to put
   *  in its place. On a confirmed blocker the coordinator writes its row in the worker's conversation **and**
   *  gives the worker this instruction as its next prompt (`deliverEvaluatorInstruction`), except on a
   *  stalled run a command with no bound is holding, where the run is ended first and the instruction
   *  follows it (`stopUnboundedRun`).
   *
   *  `intervention` is the evaluator's **request about the run**: `"stop_run"` asks the coordinator to end
   *  a run a command with no bound is holding, `"none"` declines to ask, and absent means it named no
   *  opinion. It is never what unlocks the ability — the coordinator acts on a stalled run whose liveness
   *  read says `unboundedCommand` and whose verdict is BLOCKED, because the evaluator is a model copying a
   *  JSON example and a missing field must not strand a locked worker. What the evaluator decides, and
   *  alone, is `CONTINUE`: the command is doing useful work, so nothing is ended and nothing is sent. The
   *  evaluator is never handed the stop itself — a read-only judge is what makes its verdict usable as
   *  evidence, and every gate (bounded call, budget, the host's granted stop) lives in `stopUnboundedRun`. */
  | { kind: "blocked"; reason: string; instruction: string | null; intervention?: "stop_run" | "none" }
  /** **No verdict.** The evaluator wrote nothing the coordinator can read as a decision — an empty answer,
   *  a run that never ended, a session that could not be opened, an inspection that failed. The coordinator
   *  sends the worker nothing and ends nothing: an absence of evidence is not a blocker, and it is never
   *  answered with advice nobody wrote. */
  | { kind: "none"; reason: string };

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
  /** Runs this conversation may have ended by the coordinator. `0`: never end one. */
  maxAborts: () => number;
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
  maxAborts: () => supervisorMaxAborts(),
  followUpDelayMs: SUPERVISION_FOLLOW_UP_DELAY_MS,
  maxWaitMs: SUPERVISION_MAX_WAIT_MS,
  blockedWaitMs: 0,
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
    maxAborts: overrides.maxAborts ?? SUPERVISION_ENV_DEFAULTS.maxAborts,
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
  blockedGeneration: number;
  pendingEvaluations: SupervisorEvaluationTrigger[];
  /**
   * The conversation's wrapper is gone while its evaluator is still reading it, so this entry outlives the
   * wrapper for exactly the length of that evaluation (the protocol in `lib/supervisor-evaluator-run.ts` is
   * bounded), and the verdict that lands is written into the conversation's **file** (`postNotice` on a
   * released host). A live wrapper re-registering takes the entry back and clears this.
   */
  closing: boolean;
  /** Bound evaluator escalations independently of the existing recovery-attempt counter. */
  evaluatorAttempts: number;
  /** Runs the coordinator has ended itself. The budget is what stops a kill loop. */
  supervisorAborts: number;
  /**
   * The instruction the coordinator armed for this conversation when it ended a run held by an unbounded
   * command. It is *armed*, never sent at the kill: the run has to unwind first, and a conversation is not
   * able to take a prompt while it does (see `deliverPendingContinuation`).
   *
   * `claimed` marks the aborted run that was the coordinator's own. The first run end after the arming is
   * the killed run — the abort the coordinator issued is what makes it — and a *later* aborted run end is
   * the reader's Stop, which takes the instruction back.
   */
  pendingContinuation: { prompt: string; reason: string; at: number; claimed: boolean; sending?: boolean } | null;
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
    existing.blockedGeneration ??= 0;
    existing.pendingEvaluations ??= [];
    existing.evaluatorAttempts ??= 0;
    existing.supervisorAborts ??= 0;
    existing.pendingContinuation ??= null;
    existing.closing ??= false;
    // A live wrapper asked for this id: the conversation is in this process again, and the verdict's
    // notice goes to it, not to the released wrapper the entry was keeping itself alive for.
    existing.closing = false;
    return existing;
  }
  const entry: SupervisionEntry = { host, owed: null, timer: null, blockedTimer: null, blockedAt: null, evaluatorRunning: false, blockedGeneration: 0, pendingEvaluations: [], evaluatorAttempts: 0, supervisorAborts: 0, pendingContinuation: null, closing: false };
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

/**
 * Whether this conversation's run may be ended by the coordinator.
 *
 * Both halves are required. A host that answers `canAbort` and ships no `abort` is a wiring bug that used
 * to fail silently — the coordinator optional-chained the call, logged a stop it had not made, armed an
 * instruction for a run that was never released, and the reader saw exactly one thing: nothing. A host
 * with no `canAbort` at all is a conversation the wiring has not armed (a chat, a side chat, a subagent
 * run, a test host), and the coordinator never stops it.
 */
function canAbort(host: SupervisorHost): boolean {
  if (!host.canAbort || !host.abort) return false;
  try {
    return host.canAbort();
  } catch {
    return false;
  }
}

/** The gate state, in the sentence a reader reads when a stop did not happen. */
function stopGates(entry: SupervisionEntry, env: SupervisorEnv, host: SupervisorHost): string {
  let running = false;
  try { running = host.isRunning(); } catch { /* reported as not running */ }
  let abordable = false;
  try { abordable = canAbort(host); } catch { /* reported as not abordable */ }
  return `running=${String(running)} abordable=${String(abordable)} budget=${String(entry.supervisorAborts)}/${String(env.maxAborts())}`;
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
  if (!entry) return;
  entry.blockedGeneration += 1;
  const hadBlockedWork = entry.blockedTimer !== null
    || entry.pendingEvaluations.some((trigger) => trigger.kind === "blocked")
    || entry.pendingContinuation?.reason === "the evaluator's instruction";
  cancelBlockedWait(entry);
  entry.pendingEvaluations = entry.pendingEvaluations.filter((trigger) => trigger.kind !== "blocked");
  if (entry.pendingContinuation?.reason === "the evaluator's instruction") entry.pendingContinuation = null;
  if (hadBlockedWork) console.info(`[supervisor] ${shortSession(sessionId)}: user response invalidated the blocked escalation and any stale evaluator instruction.`);
}

/** Nothing is owed and nothing is scheduled for this conversation any more. */
function finishSupervision(entry: SupervisionEntry, env: SupervisorEnv, reason: string): void {
  const had = entry.owed !== null || entry.timer !== null || entry.blockedTimer !== null;
  cancelFollowUp(entry);
  cancelBlockedWait(entry);
  entry.owed = null;
  if (entry.pendingContinuation) {
    // The reader took the conversation back (or the switch went off, or the wait ran out): an instruction
    // the coordinator armed for a run it ended is no longer the coordinator's to send.
    entry.pendingContinuation = null;
    env.log(`[supervisor] ${shortSession(entry.host.sessionId)}: the continuation the coordinator armed is taken back: ${reason}.`);
  }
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
    if (entry.pendingContinuation && !entry.pendingContinuation.claimed) {
      // Not the reader's Stop. This is the coordinator's own abort landing: the run it ended to release a
      // command nothing would stop. Finishing supervision here is the bug the split exists for — the
      // killed run would owe nothing, the instruction armed beside it would be taken back as if the
      // reader had asked for the conversation, and the kill would leave the worker holding the same task
      // with no word about why its command disappeared. Claimed so a *later* aborted run end — the reader
      // pressing Stop on their own — is read as theirs and takes the instruction back.
      entry.pendingContinuation.claimed = true;
      void deliverPendingContinuation(entry, env, "the coordinator ended the run");
      return;
    }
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
  const entry = supervise(host);
  void deliverPendingContinuation(entry, resolveSupervisorEnv(), "the conversation reopened");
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

/**
 * The conversation's wrapper is gone: its entry and its timer go with it.
 *
 * One thing must not go with it: a **blocked escalation that is still pending**.
 *
 * The blocked window (`scheduleBlockedEscalation`) is a timer held by this entry, and the entry dies
 * with the wrapper: a page's release on switch (the five-second grace), the ten-minute idle timeout, the
 * memory valve. So the reader's "Blocked marker: wait for user" threshold was honoured only while they
 * kept the worker's page open. Leave the conversation mid-window and the window was cancelled in silence
 * — no evaluator session, no verdict, and not one log line to answer "why is there no evaluator session
 * for this worker?". Measured: a worker whose reply ended on the blocked marker at 20:45:49, the reader
 * opening another conversation at 20:46:05, and that worker never owning an evaluator row while the
 * conversation tested next did.
 *
 * The window cannot outlive the entry that owns it, because the evaluator is reached through this
 * conversation's host. So the moment the conversation closes is the last moment the escalation can be
 * honoured, and a reader who walked away is not the user input the window waits for — that signal is
 * `noteSupervisedUserInput`, taken when they send a prompt. The evaluator is therefore opened now, and
 * every reason not to open one is named in the log. A released worker is inspectable: the evaluator reads
 * its transcript from its session file (`runSupervisorEvaluator` in `lib/rpc-manager.ts`), and the
 * coordinator's row into a closed conversation is refused by the host's own alive check, so the verdict
 * stays in the evaluator's kept session — the row the reader came looking for.
 */
export function releaseSupervisedSession(sessionId: string): boolean {
  const store = supervisionStore();
  const entry = store.sessions.get(sessionId);
  if (!entry) return false;
  cancelFollowUp(entry);
  // Leaving the page is not a user response and must not accelerate or cancel the blocked grace period.
  // Retain the entry so the timer/evaluator can finish against the session file and a reopened wrapper can
  // reclaim any prompt that could not be delivered while this wrapper was closed.
  if (entry.blockedTimer || entry.evaluatorRunning || entry.pendingContinuation || entry.pendingEvaluations.length) {
    entry.closing = true;
    return true;
  }
  store.sessions.delete(sessionId);
  return true;
}

/** Take back the entry a released conversation left behind for its verdict. */
function closeClosingEntry(entry: SupervisionEntry): void {
  if (!entry.closing) return;
  if (entry.pendingContinuation || entry.blockedTimer || entry.evaluatorRunning || entry.pendingEvaluations.length) return;
  entry.closing = false;
  const store = supervisionStore();
  if (store.sessions.get(entry.host.sessionId) === entry) store.sessions.delete(entry.host.sessionId);
}

/**
 * Give a blocked worker its evaluator as its conversation closes, naming every reason it does not get one.
 *
 * This is the last checkpoint the escalation has, so it is also the last moment the reader's question can
 * be answered from the log alone.
 */
function escalateBlockedAtRelease(entry: SupervisionEntry): void {
  const env = resolveSupervisorEnv();
  const host = entry.host;
  const short = shortSession(host.sessionId);
  if (!env.enabled()) {
    env.log(`[supervisor] ${short}: the blocked window closed with the conversation and the installation's switch is off, no evaluator.`);
    return;
  }
  if (!supervisorOn(host)) {
    env.log(`[supervisor] ${short}: the blocked window closed with the conversation and its switch is off, no evaluator.`);
    return;
  }
  if (!readAssistantText(host).includes(SUPERVISOR_BLOCKED_MARKER)) {
    env.log(`[supervisor] ${short}: the blocked window closed with the conversation, the latest reply no longer carries the blocked marker, no evaluator.`);
    return;
  }
  env.log(`[supervisor] ${short}: the conversation closed with the blocked window open, opening the evaluator.`);
  runSupervisorEvaluator(entry, { kind: "blocked" }, env);
}

/** Every supervised conversation: for the debug view and the tests, states and ages only. */
export function supervisionSnapshot(now = Date.now()): Record<string, { owed: boolean; owedForMs: number | null; scheduled: boolean; supervisorAborts: number; pendingContinuation: boolean }> {
  const out: Record<string, { owed: boolean; owedForMs: number | null; scheduled: boolean; supervisorAborts: number; pendingContinuation: boolean }> = {};
  for (const [sessionId, entry] of supervisionStore().sessions) {
    out[sessionId] = {
      owed: entry.owed !== null,
      owedForMs: entry.owed ? Math.max(0, now - entry.owed.at) : null,
      scheduled: entry.timer !== null || entry.blockedTimer !== null,
      supervisorAborts: entry.supervisorAborts,
      pendingContinuation: entry.pendingContinuation !== null,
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

/** The call a coordinator stop names, in the worker's own words. */
function describeHeldCall(trigger: Extract<SupervisorEvaluationTrigger, { kind: "stalled" }>): string {
  const tool = trigger.runningTool?.name || "a tool";
  const command = trigger.runningTool?.command ? ` — \`${trigger.runningTool.command}\`` : "";
  const callId = trigger.toolCallIds.length > 0 ? ` (call \`${trigger.toolCallIds[trigger.toolCallIds.length - 1]}\`)` : "";
  return `the \`${tool}\` call${command}${callId}`;
}

/**
 * The prompt a coordinator stop sends after it ended the run.
 *
 * **The evaluator's instruction is the payload, and it is its own words, verbatim.** The coordinator's job
 * is to say what happened in one paragraph the worker can trust, then hand over the instruction an
 * independent read-only inspection of this conversation wrote. Two shapes this replaced, and both are the
 * report "the prompt provided by the evaluator is different from the prompt sent by the coordinator": a
 * long fixed template with the evaluator's advice as its tail, so the worker read boilerplate first and
 * only boilerplate when the advice was lost; and a default paragraph invented by the coordinator and
 * presented to the worker as the evaluator's, so the worker obeyed text that had never read its transcript.
 *
 * The one thing the coordinator always contributes is the fact the evaluator cannot see: which call it
 * ended, named by tool, command text and id. The bounded-re-issue rule is added only when the evaluator's
 * own instruction did not already say it, because repeating a rule the worker was just given is noise that
 * reads as two authorities. When the evaluator named no instruction at all, the coordinator gives its own
 * rule and says plainly that the evaluator wrote no advice — never advice in its place.
 *
 * This is also the half that closes the loop a bare kill would open: a worker whose command was ended from
 * under it re-issues the same command, because the task has not changed.
 */
export function buildStallStopContinuation(
  result: Extract<SupervisorEvaluationResult, { kind: "blocked" }>,
  trigger: Extract<SupervisorEvaluationTrigger, { kind: "stalled" }>,
): string {
  const instruction = result.instruction?.trim() ?? "";
  if (!instruction) {
    // The evaluator confirmed the lock and named no next step. The coordinator's own rule goes out, in the
    // coordinator's own words, because a worker whose command was ended from under it re-issues the command.
    // What never happens is a sentence of the coordinator's dressed up as the evaluator's advice.
    return [
      "Pi Supervisor coordinator: your run was ended by the supervisor, not by the user. It was holding "
        + `${describeHeldCall(trigger)}: a shell command with no timeout that nothing was ever going to stop, `
        + "so the conversation could not answer and a steering message could only park behind it.",
      "An independent read-only evaluator inspected this conversation and confirmed the run was locked. It wrote no instruction of its own, so follow the coordinator's: do not re-issue that command in the foreground. If the work it was for is still needed, run it in the background (`bg_run`) or give the call an explicit `timeout`, so the conversation stays able to answer while it runs.",
      `The evaluator's read of why the run needed ending: ${result.reason}`,
    ].join("\n\n");
  }
  const coversTheEndedCall = /foreground|bg_run|\bbackground\b|timeout/i.test(instruction);
  return [
    "Pi Supervisor coordinator: your run was ended by the supervisor, not by the user. It was holding "
      + `${describeHeldCall(trigger)}: a shell command with no timeout that nothing was ever going to stop, `
      + "so the conversation could not answer and a steering message could only park behind it.",
    "An independent read-only evaluator of this conversation read its transcript and wrote the instruction below. Its run had ended, and this is what it wrote. Follow it:",
    instruction,
    ...(coversTheEndedCall ? [] : [
      "The evaluator named no rule about the call that was ended, so take the coordinator's: do not re-issue that command in the foreground. If the work it was for is still needed, run it in the background (`bg_run`) or give the call an explicit `timeout`, so the conversation stays able to answer while it runs.",
    ]),
    `The evaluator's read of why the run needed ending: ${result.reason}`,
  ].join("\n\n");
}

/**
 * Release the instruction the coordinator armed when it ended a held run.
 *
 * Two rules the shape of the wire forces, and both are why this is an armed state and not a send:
 *
 *  - **After the run, never into it.** pi consumes steering only between tool calls, so a message queued
 *    before the kill is exactly the thing that cannot reach a run held by a tool call — and `abort`
 *    recalls parked prompts to the composer (`recallParkedPrompts` in `lib/rpc-manager.ts`), so a
 *    steer-then-abort order hands the evaluator's instruction back to the reader's composer. The stop
 *    arms the prompt; this function sends it as a fresh prompt once the conversation can take one.
 *  - **At a checkpoint, never on a timer of the coordinator's own.** Every other continuation the
 *    supervisor sends is taken at a moment the conversation became able to accept it (`noteConversationQuiet`,
 *    the extension's frames, a run's end). A kill's continuation obeys the same rule, so the wrapper's
 *    run-end report and its quiet report are what deliver it, with the switch re-read live at that instant.
 *
 * Returns whether the conversation was given the prompt. `false` keeps it armed for the next checkpoint.
 */
async function deliverPendingContinuation(
  entry: SupervisionEntry,
  env: SupervisorEnv,
  why?: string,
): Promise<boolean> {
  const pending = entry.pendingContinuation;
  if (!pending || pending.sending) return false;
  const host = entry.host;
  if (!env.enabled()) {
    entry.pendingContinuation = null;
    env.log(`[supervisor] ${shortSession(host.sessionId)}: the installation's switch is off, so the continuation armed by the coordinator's stop is dropped.`);
    return false;
  }
  if (!supervisorOn(host)) {
    entry.pendingContinuation = null;
    env.log(`[supervisor] ${shortSession(host.sessionId)}: the conversation's switch is off, so the continuation armed by the coordinator's stop is dropped.`);
    return false;
  }
  if (host.isRunning()) return false;
  if (!canSend(host)) {
    if (why) env.log(`[supervisor] ${shortSession(host.sessionId)}: the continuation the coordinator's stop armed cannot be sent after ${why}; it stays armed.`);
    return false;
  }
  pending.sending = true;
  try {
    await host.send(pending.prompt);
    if (entry.pendingContinuation === pending) entry.pendingContinuation = null;
    env.log(`[supervisor] ${shortSession(host.sessionId)}: the conversation accepted the instruction armed for ${pending.reason}.`);
    return true;
  } catch (error) {
    pending.sending = false;
    env.log(`[supervisor] ${shortSession(host.sessionId)}: the pending instruction was not accepted and remains queued: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

/**
 * End a run that a command nothing will stop is holding, and arm what the worker is told next.
 *
 * The gate is the whole safety of the ability, so it is the liveness layer's own fact and never the
 * evaluator's opinion: `unboundedCommand` comes from the call's arguments (`lib/command-timeout.ts`,
 * `lib/agent-run-liveness.ts`), and a **bounded** command is never ended however the evaluator answers —
 * a twenty-minute build is a build, and the existing watchdog rule says the same. The evaluator only
 * recommends; the coordinator decides, budgets, and logs the sentence the reader will ask for.
 *
 * The budget is the other half. One stop per conversation: a worker that re-issues the same command has
 * answered the instruction, and the second hang is the reader's to judge, not a second kill.
 */
async function stopUnboundedRun(
  entry: SupervisionEntry,
  env: SupervisorEnv,
  trigger: Extract<SupervisorEvaluationTrigger, { kind: "stalled" }>,
  result: Extract<SupervisorEvaluationResult, { kind: "blocked" }>,
): Promise<void> {
  const host = entry.host;
  const short = shortSession(host.sessionId);
  if (env.maxAborts() <= 0) {
    env.log(`[supervisor] ${short}: the evaluator asked for the run to be ended and the coordinator's stop is switched off (PI_WEB_SUPERVISOR_MAX_ABORTS=0); nothing is ended.`);
    return;
  }
  if (entry.supervisorAborts >= env.maxAborts()) {
    env.log(`[supervisor] ${short}: the coordinator's stop budget is used (${String(entry.supervisorAborts)}/${String(env.maxAborts())}); the run is the reader's to stop.`);
    return;
  }
  if (!host.isRunning()) {
    // The run ended while the evaluator was reading it. There is nothing to end, and the worker's own
    // next state decides what happens; a stop of a finished run would only recall the reader's queue.
    env.log(`[supervisor] ${short}: the evaluator asked for the run to be ended and the run has already ended; nothing is ended (${stopGates(entry, env, host)}).`);
    return;
  }
  if (!canAbort(host)) {
    // Every reason this fires is a wiring fact, so the sentence names the state: a host that grants
    // `canAbort` without `abort`, a wrapper that has stopped running, a conversation whose tool call the
    // liveness layer no longer reports as unbounded. "The coordinator didn't come out" is answered here.
    env.log(`[supervisor] ${short}: the evaluator asked for the run to be ended and this conversation grants no stop; nothing is ended (${stopGates(entry, env, host)}).`);
    return;
  }
  entry.supervisorAborts += 1;
  entry.pendingContinuation = {
    prompt: buildStallStopContinuation(result, trigger),
    reason: result.reason,
    at: env.now(),
    claimed: false,
  };
  env.log(`[supervisor] ${short}: ending the run — ${describeHeldCall(trigger)} has no bound and the evaluator confirmed the worker is stuck (${String(entry.supervisorAborts)}/${String(env.maxAborts())} stop(s) used).`);
  try {
    // Called directly, never optional-chained: `canAbort` has already proved `abort` exists, and a host
    // that lies about it must fail into the catch below, not vanish.
    await host.abort!(`${describeHeldCall(trigger)} had no bound; the supervisor ended the run`);
  } catch (error) {
    entry.pendingContinuation = null;
    env.log(`[supervisor] ${short}: the coordinator's stop failed: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  // The wrapper's own run-end and quiet reports are the checkpoints that deliver the instruction. Tried
  // here as well because a run that was never really in flight can settle before either report arrives.
  await deliverPendingContinuation(entry, env, "the coordinator ended the run");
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
  // A continuation armed by the coordinator's stop is what this checkpoint owes first. It is a fact about
  // a run that has already been ended, so it never waits behind the check another run is owed, and it is
  // released by exactly the checkpoints that mean "this conversation can take a prompt".
  void deliverPendingContinuation(entry, env, why);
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
      scheduleBlockedEscalation(entry, env);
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
  cancelBlockedWait(entry);
  if (env.blockedWaitMs <= 0) {
    env.log(`[supervisor] ${shortSession(host.sessionId)} is blocked; automatic evaluator assistance is disabled (blockedWaitMs=0).`);
    return;
  }
  const generation = ++entry.blockedGeneration;
  entry.blockedAt = env.now();
  env.log(`[supervisor] ${shortSession(host.sessionId)} is blocked; waiting ${Math.round(env.blockedWaitMs / 1000)}s for user input.`);
  entry.blockedTimer = env.schedule(env.blockedWaitMs, () => {
    entry.blockedTimer = null;
    if (entry.blockedGeneration !== generation) return;
    entry.blockedAt = null;
    if (!env.enabled()) {
      env.log(`[supervisor] ${shortSession(entry.host.sessionId)}: the blocked window ran out and the installation's switch is off, no evaluator.`);
      return;
    }
    if (!supervisorOn(entry.host)) {
      env.log(`[supervisor] ${shortSession(entry.host.sessionId)}: the blocked window ran out and the switch is off, no evaluator.`);
      return;
    }
    if (supervisorMarker("done", readAssistantText(entry.host)) !== "blocked") {
      env.log(`[supervisor] ${shortSession(entry.host.sessionId)}: the blocked window ran out, the latest reply no longer carries the blocked marker, no evaluator.`);
      return;
    }
    env.log(`[supervisor] ${shortSession(entry.host.sessionId)}: the blocked window ran out, opening the evaluator.`);
    runSupervisorEvaluator(entry, { kind: "blocked" }, env);
  });
}

/**
 * A running worker has exceeded the existing liveness notice threshold. The liveness watchdog
 * already distinguishes silent model/MCP waits from tools and commands; the evaluator gets that
 * phase information and decides what the worker should do next.
 *
 * This is the only trigger that can reach a coordinator **stop**: the run is in flight, and when what
 * holds it is a shell command with no bound, the conversation is not slow, it is locked. `stopUnboundedRun`
 * is where that decision is made and gated.
 *
 * The verdict arrives only at the end of the evaluator's own run (`lib/supervisor-evaluator-run.ts`), so
 * every branch below reads an answer that was really written. That is what makes `kind: "none"` mean what
 * it says: an escalation whose evaluation failed, timed out, or printed nothing is a non-event — nothing is
 * sent, nothing is ended — and never a blocker wearing the coordinator's advice.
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
 * Hand the verdict to the worker's conversation through the host, and say in the log which way it went.
 *
 * The coordinator never writes the row itself: appending to a session is the wrapper's act, and the host is
 * the session that owns the wrapper. A host with no `postNotice` (a fake in a test, a wiring that has not
 * granted the capability) is a named outcome in the log, never a silent one — "the coordinator came out"
 * has to be answerable from the log alone when the card is not on screen.
 */
async function postCoordinatorNotice(entry: SupervisionEntry, env: SupervisorEnv, notice: SupervisorNoticeInput): Promise<void> {
  const host = entry.host;
  if (!host.postNotice) {
    env.log(`[supervisor] ${shortSession(host.sessionId)}: this host has no conversation notice, so the verdict stays in the log and in the evaluator's session.`);
    return;
  }
  try {
    await host.postNotice(notice);
  } catch (error) {
    env.log(`[supervisor] ${shortSession(host.sessionId)}: the coordinator's row did not reach the conversation: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Run one evaluator at a time for this worker. It never contacts the worker itself, and neither
 * decision becomes a prompt on a **blocked** trigger: **CONTINUE sends nothing** (a worker the evaluator
 * finds able to finish needs no prompt, and steering it is talking over it), and **BLOCKED sends nothing
 * either** - the worker's blocked reply has already asked the user for exactly what it needs, so reading
 * the evaluator's confirmation and its generic instruction back at the worker is noise that restarts and
 * talks over a conversation whose only honest state is "waiting on the user". Both decisions are logged,
 * and the evaluator's kept session is where the reader opens its full reasoning.
 *
 * The stalled trigger is the one case with no reader inside the run, and it has one extra outcome: an
 * evaluator that answers `intervention: "stop_run"` about a run a command with no bound is holding gets
 * the run ended by the coordinator, with the instruction following it (`stopUnboundedRun`). The evaluator
 * is never given the stop itself - it stays the read-only judge whose answer is evidence.
 */
function runSupervisorEvaluator(
  entry: SupervisionEntry,
  trigger: SupervisorEvaluationTrigger,
  env: SupervisorEnv,
): void {
  if (!env.enabled() || !supervisorOn(entry.host)) return;
  if (entry.evaluatorRunning) {
    entry.pendingEvaluations ??= [];
    if (entry.pendingEvaluations.length < 8) {
      entry.pendingEvaluations.push(trigger);
      env.log(`[supervisor] ${shortSession(entry.host.sessionId)}: an evaluator is already running; queued the ${trigger.kind} escalation.`);
    } else {
      env.log(`[supervisor] ${shortSession(entry.host.sessionId)}: evaluator queue is full; the ${trigger.kind} escalation was refused.`);
    }
    return;
  }
  if (entry.evaluatorAttempts >= env.maxAttempts()) {
    env.log(`[supervisor] ${shortSession(entry.host.sessionId)} reached the evaluator escalation limit (${String(env.maxAttempts())}).`);
    return;
  }
  entry.evaluatorAttempts += 1;
  entry.evaluatorRunning = true;
  const host = entry.host;
  const blockedGeneration = trigger.kind === "blocked" ? entry.blockedGeneration : null;
  env.log(`[supervisor] ${shortSession(host.sessionId)}: starting evaluator (${trigger.kind}).`);

  let target: SupervisionEntry = entry;
  void Promise.resolve()
    .then(() => host.evaluate(trigger))
    .then(async (result) => {
      // **The verdict belongs to the conversation, and the conversation is not this wrapper.** Between the
      // escalation and the answer a reader leaves the worker's page (its release is a five-second grace) and
      // comes back, and the wrapper they return to is a different object with a fresh entry, while the
      // conversation's file is the same. Reading that as "the conversation closed" — which is what this
      // check did — dropped the verdict of every escalation the reader navigated away from: seven evaluator
      // rows on disk, not one coordinator row in a worker's conversation. So the entry is re-resolved by
      // session id: a conversation that is live again is answered by the host that lives now, and one that
      // is closed is answered in its own file (`postNotice` on a released host writes the row there).
      const current = supervisionStore().sessions.get(host.sessionId);
      // The entry this verdict is acted on: its host is the live wrapper when the conversation is open
      // again, and its `postNotice` writes the conversation's file when it is not.
      const live = current ?? entry;
      if (current && current !== entry) {
        env.log(`[supervisor] ${shortSession(host.sessionId)}: its conversation was reopened during the evaluation; the verdict goes to the live conversation.`);
      }
      if (!current) {
        env.log(`[supervisor] ${shortSession(host.sessionId)}: its conversation closed during the evaluation; the verdict is written into the conversation's own file.`);
      }
      target = live;
      const targetHost = live.host;
      if (blockedGeneration !== null && entry.blockedGeneration !== blockedGeneration) {
        env.log(`[supervisor] ${shortSession(host.sessionId)}: discarded a stale blocked-evaluator verdict because the reader responded.`);
        return;
      }
      if (!env.enabled() || !supervisorOn(targetHost)) {
        env.log(`[supervisor] ${shortSession(host.sessionId)}: ${env.enabled() ? "the conversation's switch is off" : "the installation's switch is off"}, so the evaluator's ${trigger.kind} verdict is not acted on.`);
        return;
      }
      if (result.kind === "none") {
        // No verdict. The coordinator has nothing to act on and invents nothing: the worker keeps its run,
        // no prompt goes to it, and the reader's question ("the coordinator sent a prompt the evaluator
        // never wrote") is answered here in the log, with the evaluator's own session beside it.
        env.log(`[supervisor] ${shortSession(host.sessionId)}: the evaluation produced no verdict (${result.reason}); nothing is sent to the worker and nothing is ended.`);
        return;
      }
      if (result.kind === "continue") {
        if (trigger.kind === "blocked") {
          const instruction = result.instruction?.trim() || result.note?.trim()
            || "Continue the original task autonomously. Make reasonable, reversible engineering decisions, document assumptions, and ask the user only if a genuine blocker remains.";
          const resumed = {
            kind: "blocked" as const,
            reason: result.note || "The evaluator found a viable path for the worker to continue autonomously.",
            instruction,
          };
          const delivery: SupervisorNoticeDelivery = canTakePromptNow(targetHost) ? "sent" : "queued";
          await postCoordinatorNotice(live, env, {
            trigger: "blocked",
            reason: resumed.reason,
            instruction: resumed.instruction,
            refusedStop: false,
            delivery,
          });
          if (blockedGeneration !== null && entry.blockedGeneration !== blockedGeneration) {
            env.log(`[supervisor] ${shortSession(host.sessionId)}: discarded a stale blocked-evaluator verdict because the reader responded while the notice was being written.`);
            return;
          }
          await deliverEvaluatorInstruction(live, env, resumed);
          return;
        }
        env.log(`[supervisor] ${shortSession(host.sessionId)}: the evaluator found no blocker${result.note ? `: ${result.note}` : ""}; the stalled run is left alone.`);
        return;
      }
      // A confirmed blocker is the evaluator's read of the conversation, and it stays the coordinator's
      // information. The worker is sent nothing on a **blocked** trigger: its blocked reply already named
      // the input it is waiting on, so the injected "you are blocked, do the rest and ask me one question"
      // prompt restated that reply to the worker and pushed a blocked conversation back into work. The
      // decision, the evaluator's reason and its instruction all go to the log; the evaluator's kept
      // session carries the full read.
      //
      // One case is not a report to the reader, because there is no reader inside the run: a **stalled**
      // trigger whose run a command nothing will stop is holding. Nothing can reach that worker while the
      // command runs — a steer parks behind the tool call for its whole life — so the coordinator ends the
      // run and the instruction follows it as a fresh prompt.
      //
      // The gate is the coordinator's own knowledge, never the evaluator's vocabulary. The evaluator is
      // asked for one JSON object and reports `intervention` when it wants the run ended, but it is a
      // model copying an example shape: answer it a `{"decision":"BLOCKED","reason":…, "prompt":…}` template
      // and `intervention` is often simply absent, which made a confirmed blocker on a locked run end
      // nothing — the report "I tested the unbounded command and the coordinator didn't come out". The
      // coordinator already knows the run is locked: `unboundedCommand` is the liveness layer's fact, read
      // from the call's arguments. So **a confirmed BLOCKED on a locked run is a stop**, and what the
      // evaluator keeps is the veto that matters: `CONTINUE` — its considered verdict that the command is
      // doing useful work — ends nothing, and a bounded command is never a stop at all.
      // A confirmed blocker is the evaluator's read of the conversation, and the coordinator is the one who
      // carries it. Two things happen, in this order, in the worker's own conversation:
      //
      //  - the coordinator appends a display-only row of its own: the verdict, the evaluator's reason in its
      //    words, its advice, and the sentence that says what the coordinator did. A confirmed blocker used
      //    to live only in the runtime's log and in the evaluator's kept session, and the worker's page — the
      //    one screen the reader is looking at — kept showing the blocked reply and nothing else, which is
      //    the report "the evaluator's decision is `blocked`, but the coordinator didn't come out in the
      //    worker session".
      //  - the evaluator's own instruction goes to the worker as its next prompt, framed by the coordinator
      //    and never rewritten by it. That is what a `prompt` field is for: the evaluator is asked for the
      //    step the worker can take and the one question to put to the user, and a coordinator that reads
      //    the answer and sends nothing leaves the evaluation with no effect at all.
      //
      // An instruction the evaluator did not write is never sent: a verdict with no `prompt` is the row
      // alone, because the worker's blocked reply already named the input it is waiting on and the
      // coordinator has no sentence of its own to put in the evaluator's mouth.
      //
      // One case is not a report to the reader at all, because there is no reader inside the run: a
      // **stalled** trigger whose run a command nothing will stop is holding. Nothing can reach that worker
      // while the command runs — a steer parks behind the tool call for its whole life — so the coordinator
      // ends the run and the instruction follows it as a fresh prompt (`stopUnboundedRun`).
      //
      // The stop gate is the coordinator's own knowledge, never the evaluator's vocabulary. The evaluator is
      // asked for one JSON object and reports `intervention` when it wants the run ended, but it is a
      // model copying an example shape: answer it a `{"decision":"BLOCKED","reason":…, "prompt":…}` template
      // and `intervention` is often simply absent, which made a confirmed blocker on a locked run end
      // nothing — the report "I tested the unbounded command and the coordinator didn't come out". The
      // coordinator already knows the run is locked: `unboundedCommand` is the liveness layer's fact, read
      // from the call's arguments. So **a confirmed BLOCKED on a locked run is a stop**, and what the
      // evaluator keeps is the veto that matters: `CONTINUE` — its considered verdict that the command is
      // doing useful work — ends nothing, and a bounded command is never a stop at all.
      const runIsLocked = trigger.kind === "stalled" && trigger.unboundedCommand === true;
      const wantsStop = runIsLocked && result.kind === "blocked";
      if (wantsStop) {
        await stopUnboundedRun(live, env, trigger, result);
        return;
      }
      const deliveryResult = trigger.kind === "blocked" && !result.instruction?.trim()
        ? {
            ...result,
            instruction: "Coordinator fallback (the evaluator omitted its required prompt): Continue any work independent of the blocker, record the exact decision or dependency that remains, and ask the user one concise question that resolves it. Do not wait idle when useful work remains.",
          }
        : result;
      const refusedStop = result.intervention === "stop_run";
      if (refusedStop) {
        // The evaluator asked for a stop the coordinator does not give on this trigger. Named, because the
        // reader's next question is why a worker that looked stuck kept running.
        env.log(`[supervisor] ${shortSession(host.sessionId)}: the evaluator recommended ending the run and the coordinator keeps it: the stop belongs to a stalled run a command with no bound is holding (trigger ${trigger.kind}, verdict ${result.kind}).`);
      }
      // **The coordinator comes out in the worker's conversation.** The row first, so the verdict is on the
      // page above the prompt the worker is about to run on.
      // The row is written **before** the prompt goes out, so the verdict is on the page above the reply the
      // worker is about to produce (a custom message appended while a run streams is deferred to that turn's
      // end by pi). What the row claims is therefore decided here, from the same gates
      // `deliverEvaluatorInstruction` obeys, and never after: a row that says the instruction was sent while
      // the worker was inside a run is a sentence the coordinator cannot honour.
      const delivery: SupervisorNoticeDelivery = !deliveryResult.instruction?.trim()
        ? "none"
        : (canTakePromptNow(live.host) ? "sent" : "queued");
      await postCoordinatorNotice(live, env, {
        trigger: trigger.kind,
        reason: result.reason,
        instruction: deliveryResult.instruction,
        refusedStop,
        delivery,
      });
      if (blockedGeneration !== null && entry.blockedGeneration !== blockedGeneration) {
        env.log(`[supervisor] ${shortSession(host.sessionId)}: discarded a stale blocked-evaluator verdict because the reader responded while the notice was being written.`);
        return;
      }
      if (trigger.kind === "blocked" || result.instruction?.trim()) {
        await deliverEvaluatorInstruction(live, env, deliveryResult);
      }
    })
    .catch((error: unknown) => {
      env.log(`[supervisor] ${shortSession(host.sessionId)}: evaluator failed: ${error instanceof Error ? error.message : String(error)}`);
    })
    .finally(() => {
      entry.evaluatorRunning = false;
      target.evaluatorRunning = false;
      const next = entry.pendingEvaluations.shift() ?? target.pendingEvaluations.shift();
      if (next) runSupervisorEvaluator(target, next, env);
      closeClosingEntry(entry);
      closeClosingEntry(target);
    });
}

/**
 * The prompt the coordinator puts to the worker for an evaluator instruction it did not write.
 *
 * The evaluator's paragraph is the payload, verbatim, and the coordinator adds only the sentence that names
 * where it came from — a worker told "an evaluator inspected this and confirmed the blocker" knows its own
 * reply was audited, and a coordinator's own advice dressed up as the evaluator's is the report "the prompt
 * provided by evaluator is different from the prompt sent by coordinator".
 */
export function buildEvaluatorContinuation(
  result: Extract<SupervisorEvaluationResult, { kind: "blocked" }>,
): string {
  const instruction = result.instruction?.trim() ?? "";
  return [
    "Pi Supervisor: an independent read-only evaluator inspected this conversation. The coordinator is forwarding its instruction below, or a clearly labeled fallback where it supplied none.",
    "",
    instruction,
    "",
    `The evaluator's read of the blocker: ${result.reason}`,
    "Take the step the evaluator named. Where it asks the user the one question, ask it and stop.",
  ].join("\n");
}

/**
 * The gates `deliverPendingContinuation` obeys, asked one turn before it is asked to send.
 *
 * The coordinator's row is written before the prompt, and the row states what the coordinator did, so the
 * state is read here: a conversation that is idle and able to take a prompt is about to be sent the
 * evaluator's instruction, and one inside a run is about to have it armed. Both readings are the same facts
 * the send checks, so the row cannot claim a delivery the send will not make.
 */
function canTakePromptNow(host: SupervisorHost): boolean {
  return !host.isRunning() && canSend(host);
}

/**
 * Send the evaluator's own instruction to the worker, at the moment the conversation can take it.
 *
 * This is the whole effect of a confirmed blocker: the row tells the reader what the evaluator found, and the
 * worker is given the evaluator's next step. A verdict with no instruction sends nothing — the coordinator
 * has no sentence of its own to put in the evaluator's mouth, and the worker's blocked reply already named
 * the input it is waiting on.
 *
 * The send is the armed continuation, so the rules the coordinator's stop already obeys are the rules here:
 * never into a run in flight, and a conversation that cannot take a prompt is given the instruction at its
 * next quiet checkpoint (the run's end report, the prompt's release, a task's frame), not on a timer of the
 * coordinator's own.
 */
async function deliverEvaluatorInstruction(
  entry: SupervisionEntry,
  env: SupervisorEnv,
  result: Extract<SupervisorEvaluationResult, { kind: "blocked" }>,
): Promise<void> {
  const short = shortSession(entry.host.sessionId);
  const instruction = result.instruction?.trim();
  if (!instruction) {
    env.log(`[supervisor] ${short}: the evaluator wrote no instruction, so the worker is sent nothing: ${result.reason}`);
    return;
  }
  entry.pendingContinuation = {
    prompt: buildEvaluatorContinuation(result),
    reason: "the evaluator's instruction",
    at: env.now(),
    // The reader's next Stop is theirs: an aborted run end after this takes the instruction back, exactly as
    // it takes back the instruction armed by the coordinator's stop.
    claimed: true,
  };
  const sent = await deliverPendingContinuation(entry, env, "the evaluator's instruction");
  env.log(`[supervisor] ${short}: the coordinator came out in the conversation and ${sent
    ? "sent the evaluator's instruction to the worker"
    : "armed the evaluator's instruction for the conversation's next quiet moment"}: ${result.reason}`);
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
