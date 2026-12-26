import { lastAssistantText } from "./agent-supervisor.ts";
import { parseSupervisorEvaluation } from "./supervisor-evaluation.ts";
import type { SupervisorEvaluationResult } from "./agent-supervisor.ts";

/**
 * The protocol between the coordinator and one evaluator turn.
 *
 * It owns exactly one thing, and that thing was the whole bug: **when the coordinator is allowed to read
 * the evaluator's answer.** The evaluator is a session like any other, so its answer is written by a run.
 * `send()` resolves when a prompt is *admitted*, not when the run that answers it is over (the wrapper's
 * own words: "a prompt admitted as a steer settles its promise in the middle of the run that is
 * streaming"), so a coordinator that reads the transcript after `await send(...)` reads a transcript whose
 * answer has not happened yet. Measured on a real escalation: the coordinator prompt reached the worker
 * 0.107 s after the evaluator's session was created, carrying `The evaluator printed no answer.` as its
 * account of the verdict, and the evaluator's real BLOCKED verdict — with its own prompt — was written two
 * minutes thirty-two seconds later, never read.
 *
 * The rule, in the order the code enforces it:
 *
 *  1. **An inspection already in flight is finished first.** The evaluator session is the worker's one
 *     session, reused for every escalation, and a run in flight is deliberately never aborted
 *     (`armDeferredEvaluatorClose` in `lib/rpc-manager.ts` — closing a running evaluator aborts its
 *     verdict). Sending the new brief into that run as a steer, and reading the last assistant message
 *     afterwards, hands the coordinator the *previous* escalation's verdict — an instruction for a trigger
 *     that is not the one in front of it. So the brief is a **prompt**, and only a prompt, and only once
 *     the previous run has settled.
 *  2. **The answer is read after the settle report, from the entries this turn wrote.** The boundary is the
 *     transcript's length before the brief: an evaluator session carries its earlier inspections, and a
 *     verdict for an old trigger is not this escalation's answer.
 *  3. **A turn that never ends is no verdict.** The settle report is bounded; a bound that runs out is
 *     `{ kind: "none" }` — the coordinator sends nothing and ends nothing, and says so in the log.
 *
 * Kept apart from `lib/rpc-manager.ts` because the whole thing is a sequence of awaits with three exits,
 * and it is testable against a session whose run ends whenever the test says it does.
 */

/** The evaluator session, in the only terms this protocol needs. */
export interface SupervisorEvaluatorSession {
  readonly sessionId: string;
  /** Whether the evaluator's own run is in flight. */
  isRunning: () => boolean;
  /** The evaluator's transcript, oldest first — its whole session, earlier inspections included. */
  entries: () => unknown[];
  /** Start this escalation's inspection as a fresh turn. A prompt, never a steer. */
  sendPrompt: (brief: string) => void | Promise<unknown>;
}

/** The next settle report of this evaluator's run. */
export interface SupervisorEvaluatorSettle {
  /** Resolves at the settle report of the run the evaluator is in, or of the next one it starts. */
  promise: Promise<void>;
  /** Take the arm back. Every exit of the protocol releases it, so the registry never grows. */
  cancel: () => void;
}

export interface SupervisorEvaluatorRunDeps {
  /** Arm the settle report of this evaluator's run. Armed **before** the brief is sent, so a run that ends
   *  while the prompt is being admitted is not missed. */
  runSettles: (session: SupervisorEvaluatorSession) => SupervisorEvaluatorSettle;
  /** How long one round of waiting for a settle report may take before the wait is re-armed. */
  timeoutMs?: number;
  /**
   * How long one phase (a run already in flight, the inspection) may take in total. An inspection is a
   * session like any other: a slow local model reading a large worker transcript legitimately outlives
   * one round (measured: 26 minutes for six reads), so a round that runs out re-arms the wait instead of
   * discarding the escalation. Only the total cap is a bound that ends in no verdict. Defaults to six
   * rounds of `timeoutMs`.
   */
  maxWaitMs?: number;
  /** Called once the fresh evaluation prompt has been admitted by the evaluator session. */
  onPromptSent?: () => void;
  /** Reject a verdict unless this turn completed its required host-owned context retrieval. */
  validateTurn?: (turnEntries: unknown[], allEntries: unknown[], boundary: number) => boolean;
  log?: (line: string) => void;
}

/** A local model took 2m32s for one inspection; the bound is generous, and it is a bound. */
export const DEFAULT_SUPERVISOR_EVALUATOR_RUN_TIMEOUT_MS = 10 * 60_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * The window that confirms the `isRunning()` transition after a settle report. The wrapper writes the
 * run's answer and fires the report, and the flip follows within an event-loop turn, so this is a race
 * to observe, not a long wait: the first slice is chased at the loop's own pace (`setImmediate`, because
 * a timer cannot see a transition that lands inside a single flush), then a 10 ms poll carries the rest
 * of the grace. A session observably running when the window closes has started a new run inside its own
 * settle report — that is a run of its own, and chasing the transition for the whole phase would bury
 * it under a “never settled” cap.
 */
const IDLE_CONFIRM_SPIN_MS = 50;
const IDLE_CONFIRM_GRACE_MS = 250;

function resolveTimerDelay(value: number | undefined, fallback: number): number {
  return typeof value === "number"
    && Number.isSafeInteger(value)
    && value > 0
    && value <= MAX_TIMER_DELAY_MS
    ? value
    : fallback;
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A bound a reader will read: seconds above a second, milliseconds below one — never `0s`. */
function formatBound(timeoutMs: number): string {
  return timeoutMs < 1_000 ? `${String(timeoutMs)}ms` : `${String(Math.round(timeoutMs / 1_000))}s`;
}

function withDeadline<T>(work: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${formatBound(timeoutMs)} waiting for ${label}`)), timeoutMs);
    timer.unref?.();
  });
  return Promise.race([work, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/** One round of waiting for an armed settle report. */
async function awaitSettleRound(
  arm: SupervisorEvaluatorSettle,
  timeoutMs: number,
  label: string,
  log: (line: string) => void,
): Promise<boolean> {
  try {
    await withDeadline(arm.promise, timeoutMs, label);
    return true;
  } catch (error) {
    log(`[supervisor] the evaluator's run did not settle: ${reason(error)}`);
    return false;
  } finally {
    arm.cancel();
  }
}

/**
 * Wait for the evaluator's run to settle, re-arming the settle report as often as the run outlives one
 * round. A round that runs out while the run is still in flight is not a verdict and not an ending: the
 * inspection is still the one this escalation is waiting on, so the wait continues. `true` means the
 * phase's report arrived — the run is over (idle confirmed, or it ended just past a round's bound and
 * the caller reads the verdict it wrote), and with `requireIdle` also when the report fired and the
 * session is observably running again: the run restarted inside its own settle report, and the caller's
 * `isRunning()` check turns that into a verdict of its own. `false` only when the run is still in
 * flight at the total cap.
 */
async function awaitSettle(
  session: SupervisorEvaluatorSession,
  deps: SupervisorEvaluatorRunDeps,
  timeoutMs: number,
  maxWaitMs: number,
  label: string,
  log: (line: string) => void,
  firstArm?: SupervisorEvaluatorSettle,
  requireIdle = false,
): Promise<boolean> {
  const startedAt = Date.now();
  let nextArm = firstArm;
  for (;;) {
    const remainingMs = maxWaitMs - (Date.now() - startedAt);
    if (remainingMs <= 0) return !session.isRunning();
    const arm = nextArm ?? deps.runSettles(session);
    nextArm = undefined;
    // A configured total cap may be shorter than one settle round. Bound the
    // round by the remaining budget so maxWaitMs is a real upper limit.
    const settled = await awaitSettleRound(arm, Math.min(timeoutMs, remainingMs), label, log);
    if (settled && !requireIdle) return true;
    if (settled && requireIdle) {
      // A settle callback can precede the SDK's isRunning() transition. Confirm the transition in a
      // short bounded window — the flip follows within an event-loop turn — instead of waiting for a
      // second settle event from the same run, which may never be emitted.
      log(`[supervisor] the evaluator reported a settle for ${label}; confirming the session is idle.`);
      const spinUntil = Date.now() + IDLE_CONFIRM_SPIN_MS;
      const confirmBy = Math.min(Date.now() + IDLE_CONFIRM_GRACE_MS, startedAt + maxWaitMs);
      while (session.isRunning() && Date.now() < confirmBy) {
        if (Date.now() < spinUntil) {
          await new Promise((resolve) => setImmediate(resolve));
        } else {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
      // The report arrived. Idle confirms the run is over; still running at the window's close means
      // the run restarted inside its own settle report (an auto-retry), which is also the end of this
      // phase: the caller reads isRunning() and leaves the escalation to that run.
      return true;
    }
    if (!session.isRunning()) return true;
    if (Date.now() - startedAt >= maxWaitMs) return false;
    log(`[supervisor] the evaluator is still inspecting (${label}); waiting again.`);
  }
}

/**
 * Run one evaluation and answer with the verdict the evaluator wrote.
 *
 * `brief` is the inspection request; the result is what the evaluator's settled run printed, parsed by
 * `lib/supervisor-evaluation.ts`. Every exit is a verdict the evaluator produced, or `{ kind: "none" }` —
 * the coordinator is never handed a sentence of the protocol's own invention.
 */
async function runSupervisorEvaluationTurnOnce(
  session: SupervisorEvaluatorSession,
  brief: string,
  deps: SupervisorEvaluatorRunDeps,
): Promise<SupervisorEvaluationResult> {
  const log = deps.log ?? (() => undefined);
  const timeoutMs = resolveTimerDelay(deps.timeoutMs, DEFAULT_SUPERVISOR_EVALUATOR_RUN_TIMEOUT_MS);
  const maxWaitMs = resolveTimerDelay(deps.maxWaitMs, Math.min(MAX_TIMER_DELAY_MS, timeoutMs * 6));

  // 1. A run in flight belongs to an earlier escalation, and its answer is not this one's.
  if (session.isRunning()) {
    if (!await awaitSettle(session, deps, timeoutMs, maxWaitMs, "the inspection already in flight", log, undefined, true)) {
      return { kind: "none", reason: `The evaluator's inspection that was already running never settled within ${formatBound(maxWaitMs)}, so this escalation got no verdict.` };
    }
    if (session.isRunning()) {
      // A run that starts inside its own settle report is a retry of that inspection. It answers the same
      // worker; this escalation is served by it, and a second brief steered into it is a verdict crossed.
      return { kind: "none", reason: "The evaluator started an inspection of its own; this escalation is left to that run." };
    }
  }

  // 2. The boundary: only text written from here on is this escalation's answer.
  const boundary = Math.max(0, session.entries().length);

  // 3. The brief as a fresh turn, armed for its settle report first.
  const arm = deps.runSettles(session);
  try {
    await withDeadline(Promise.resolve(session.sendPrompt(brief)), timeoutMs, "the evaluator's inspection to start");
    deps.onPromptSent?.();
  } catch (error) {
    arm.cancel();
    return { kind: "none", reason: `The evaluator's inspection could not be started: ${reason(error)}` };
  }

  if (!await awaitSettle(session, deps, timeoutMs, maxWaitMs, "the inspection to end", log, arm, true)) {
    return {
      kind: "none",
      reason: `The evaluator's inspection never ended within ${formatBound(maxWaitMs)}, so its answer was not read.`,
    };
  }

  const all = session.entries();
  const turnEntries = all.slice(Math.min(boundary, all.length));
  if (deps.validateTurn && !deps.validateTurn(turnEntries, all, boundary)) {
    return { kind: "none", reason: "The evaluator did not successfully retrieve the worker's active task history, so no verdict was accepted." };
  }
  const answer = lastAssistantText(turnEntries);
  return parseSupervisorEvaluation(answer);
}


const EVALUATOR_TURN_QUEUES_KEY = "__piDeskSupervisorEvaluatorTurnQueues";

function evaluatorTurnQueues(): Map<string, Promise<unknown>> {
  const globals = globalThis as Record<string, unknown>;
  const existing = globals[EVALUATOR_TURN_QUEUES_KEY];
  if (existing instanceof Map) return existing as Map<string, Promise<unknown>>;
  const created = new Map<string, Promise<unknown>>();
  globals[EVALUATOR_TURN_QUEUES_KEY] = created;
  return created;
}

/**
 * A persistent evaluator transcript is shared by all triggers for one worker.
 * Serialize at this boundary as well as waiting for an already-running SDK
 * turn: two callers can otherwise both observe idle, send competing prompts,
 * and read the same verdict for different triggers.
 */
export function runSupervisorEvaluationTurn(
  session: SupervisorEvaluatorSession,
  brief: string,
  deps: SupervisorEvaluatorRunDeps,
): Promise<SupervisorEvaluationResult> {
  const queues = evaluatorTurnQueues();
  const previous = queues.get(session.sessionId) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(
    () => runSupervisorEvaluationTurnOnce(session, brief, deps),
  );
  queues.set(session.sessionId, next);
  const cleanup = () => {
    if (queues.get(session.sessionId) === next) queues.delete(session.sessionId);
  };
  void next.then(cleanup, cleanup);
  return next;
}
