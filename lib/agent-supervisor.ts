import { isRetryableAssistantError } from "@earendil-works/pi-ai/compat";
import {
  getSupervisorLimitsSync,
  getSupervisorTestSettingsSync,
  getSupervisorTimeoutsForTestSync,
  type SupervisorTestIntervention,
  type SupervisorTestMode,
} from "./supervisor-settings.ts";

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
 * **ending a run** (see `stopStalledRun`). A worker inside a command that will never finish is not
 * idle, it is *held*: pi consumes steering only between tool calls, so a steer parks behind the command
 * for its whole life and the conversation answers nothing — the reader sees a queued row and a composer
 * locked for the length of the command. The wire protocol offers no per-tool-call cancel
 * (`abort_bash` is the composer's `!` command, not a model tool call), so the only primitive is a
 * run-level abort. The evaluator never holds it: it stays a read-only judge whose
 * `intervention: "stop_run"` is a recommendation the coordinator may refuse. **The judge's confirmed
 * blocker, carrying its own next step, is what authorises the stop** — the coordinator no longer demands
 * proof that the command is boundless, because a hung script, a dead request and a tool waiting on input
 * that will never arrive all look bounded to anything that reads arguments, and that proof is what used to
 * leave the worker held forever. What the coordinator keeps for itself is the veto, the budget
 * (`maxAborts()` per conversation),
 * and the conversation's own grant of the stop. It never acts as the reader's Stop: no composer-queue
 * pause, no parked-prompt recall, no forced wrapper shutdown. The kill is half the fix; the instruction
 * armed behind it is the half that stops the worker re-issuing the same command into the next run.
 */

import { buildLongRunningCommandsSection, selectLongRunningCommandRecords } from "./long-running-command-collector.ts";
import type { LongRunningCommandRecord } from "./long-running-command-collector.ts";
export const SUPERVISOR_COMPLETE_MARKER = "[PI_SUPERVISOR_COMPLETE]";
export const SUPERVISOR_BLOCKED_MARKER = "[PI_SUPERVISOR_BLOCKED]";
export const DEFAULT_SUPERVISOR_MAX_ATTEMPTS = 38;
/** The ceiling the reader's Settings number and the environment kill switch are clamped into. */
const MAX_ATTEMPTS_SETTING = 1000;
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

/**
 * Watched work — a background task, a subagent run — the coordinator may stop per conversation.
 *
 * A separate budget from the run stop, because the violence is different: ending a worker's run takes the
 * conversation's turn away, and stopping the task it is waiting on releases the thing the reader's own
 * threshold called silent. Two: the first answers the threshold, the second is the same silence after the
 * worker was told, and the third is the reader's. `PI_WEB_SUPERVISOR_MAX_WORK_STOPS=0` takes the ability
 * away entirely.
 */
export const DEFAULT_SUPERVISOR_MAX_WORK_STOPS = 2;

export function supervisorMaxWorkStops(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.PI_WEB_SUPERVISOR_MAX_WORK_STOPS);
  return Number.isInteger(value) && value >= 0 && value <= 10 ? value : DEFAULT_SUPERVISOR_MAX_WORK_STOPS;
}

/**
 * The recovery prompts each conversation has been sent: the number printed in "attempt N of M"
 * and the budget `decideSupervision` peeks. Written at delivery, never at a judgement — a check
 * that was superseded, dropped, switched off or rejected consumed nothing.
 *
 * On `globalThis`, like every other store in this subsystem (the module map used to be a plain
 * `Map`: a hot reload replaced the module and silently zeroed "attempt N of M" while the
 * supervision entries survived, letting a conversation exceed `maxAttempts` interventions).
 */
const ATTEMPTS_KEY = "__piWebSupervisorAttempts";
function supervisorAttempts(): Map<string, number> {
  const globals = globalThis as Record<string, unknown>;
  const existing = globals[ATTEMPTS_KEY] as Map<string, number> | undefined;
  if (existing instanceof Map) return existing;
  const created = new Map<string, number>();
  globals[ATTEMPTS_KEY] = created;
  return created;
}
const MAX_TRACKED_SESSIONS = 200;

export function supervisorEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PI_WEB_SUPERVISOR !== "0" && env.PI_WEB_SUPERVISOR !== "false";
}

/**
 * The evaluator escalation budget: `PI_WEB_SUPERVISOR_MAX_ATTEMPTS` is the operator's kill switch, the
 * number saved in Settings › Pi Supervisor is the reader's, and the default is the shipped one. A
 * conversation whose model is served by a local model server is exempt from the budget in
 * `runSupervisorEvaluator`, so this answers the budget for the conversations it applies to.
 */
export function supervisorMaxAttempts(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.PI_WEB_SUPERVISOR_MAX_ATTEMPTS);
  if (Number.isInteger(value) && value > 0 && value <= MAX_ATTEMPTS_SETTING) return value;
  const saved = getSupervisorLimitsSync().maxAttempts;
  return Number.isInteger(saved) && saved > 0 && saved <= MAX_ATTEMPTS_SETTING
    ? saved
    : DEFAULT_SUPERVISOR_MAX_ATTEMPTS;
}

/**
 * The operator seam for the follow-up delay: `PI_WEB_SUPERVISOR_FOLLOW_UP_DELAY_MS` pins the beat at
 * which an owed check turns into the prompt, ahead of the reader's saved `turnFinishedMs`. The
 * process-local dispatches (the runtime's host answering `session.supervisorChanged`) take their env
 * from the machine's Settings file, and a test that drives the real dispatch through the real host
 * has no way to pass an override object — without this knob the check is scheduled on the reader's
 * clock (30 s by default) and every bounded wait in the test's process loses to it. Junk is ignored,
 * exactly as the other `PI_WEB_SUPERVISOR_*` numbers ignore junk.
 */
export function supervisorFollowUpDelayMs(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const value = Number(env.PI_WEB_SUPERVISOR_FOLLOW_UP_DELAY_MS);
  return Number.isInteger(value) && value >= 1 && value <= 600_000
    ? value
    : undefined;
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

/**
 * Whether the prompt the coordinator sent is now part of the conversation's transcript.
 *
 * The wrapper's prompt send resolves when the run is fully idle, and "resolved" is not
 * "appended". Measured on a supervised worker: the stopped child's report notification
 * (`triggerTurn: true`) started a run at the instant the coordinator delivered the evaluator's
 * instruction, the prompt was admitted into a conversation being born, the send resolved with
 * the run, and the transcript never carried the prompt — a `BLOCKED` verdict whose next step
 * the worker was never given, while the old coordinator notice incorrectly claimed `delivery: "sent"`.
 * So the coordinator measures the delivery by the thing it is owed — **the user entry the
 * prompt produces** — and an accepted send that appended nothing re-arms the instruction for
 * the next quiet checkpoint, while a checkpoint that finds the prompt already in the transcript
 * consumes the armed record instead of sending it again: the append can land after the accepted
 * send resolves, and the same instruction reaching the worker twice (measured on worker 01a27b67,
 * 10.2 s apart) is the other half of that same race. Only `user` entries count: an assistant
 * echoing the words is not the prompt landing.
 */
export function supervisorPromptInTranscript(entries: unknown[], prompt: string): boolean {
  const needle = prompt.trim();
  if (!needle) return true;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index] as {
      type?: unknown;
      message?: { role?: unknown; content?: unknown };
    } | null;
    if (entry?.type !== "message" || entry.message?.role !== "user") continue;
    const content = entry.message.content;
    if (typeof content === "string" && content.includes(needle)) return true;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (block && typeof block === "object"
          && (block as { type?: unknown }).type === "text"
          && typeof (block as { text?: unknown }).text === "string"
          && (block as { text: string }).text.includes(needle)) {
          return true;
        }
      }
    }
  }
  return false;
}

export type SupervisorDecision =
  | { kind: "complete" }
  | { kind: "blocked" }
  | { kind: "continue"; attempt: number }
  | { kind: "exhausted"; attempts: number }
  | { kind: "skip"; providerRefusal?: true };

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

/**
 * Failures of the machine the run executes on, not of the model's provider: Node/OS
 * filesystem codes (`EPERM: operation not permitted, open '…'`, `ENOSPC:`, `EROFS:`) and
 * their phrases. `isRetryableAssistantError` speaks only API errors, so it calls a local
 * denial "not retryable" - and a run killed by a sandbox write refusal, a full disk, or a
 * crashed extension is NOT a provider refusal: the next recovery prompt reaches the model
 * perfectly well, and the model is the party that can route around the environment (a
 * measured session died on `EPERM … pi-desk-conf.json.lock`, the coordinator read the
 * message as a terminal provider refusal, and the check was dropped with no intervention).
 * The provider-refusal gate must stay silent for these; they keep the recovery budget.
 */
const LOCAL_FAILURE_CODE_PATTERN = /^[A-Z][A-Z0-9_]*:\s/;
const LOCAL_FAILURE_PHRASES: readonly string[] = [
  "operation not permitted",
  "no space left on device",
  "read-only file system",
  "too many open files",
  "file name too long",
  "structural layout limit",
];

export function isLocalRunFailure(errorMessage: string): boolean {
  const message = errorMessage.trim();
  if (message === "") return false;
  // Node fs errors open with the bare code ("EPERM: …"); gRPC-style provider codes are
  // mixed case ("ResourceExhausted") and stay on the provider side of the line.
  if (LOCAL_FAILURE_CODE_PATTERN.test(message)) return true;
  const lower = message.toLowerCase();
  return LOCAL_FAILURE_PHRASES.some((phrase) => lower.includes(phrase));
}

export function decideSupervision(
  sessionId: string,
  outcome: "done" | "failed" | "aborted",
  assistantText: string,
  maxAttempts = DEFAULT_SUPERVISOR_MAX_ATTEMPTS,
  providerError?: string,
): SupervisorDecision {
  const marker = supervisorMarker(outcome, assistantText);
  if (marker === "skip") {
    supervisorAttempts().delete(sessionId);
    return { kind: "skip" };
  }
  if (marker === "complete") {
    supervisorAttempts().delete(sessionId);
    return { kind: "complete" };
  }
  if (marker === "blocked") {
    supervisorAttempts().delete(sessionId);
    return { kind: "blocked" };
  }
  // A run the provider refused hard - `404 model_not_found`, a request the API rejected - is not a
  // worker that stopped early: there is nothing for a recovery prompt to recover. pi's own retry
  // classifier is the one judge of transient vs terminal (`isRetryableAssistantError`): transient
  // failures (429/5xx, overloaded, network) keep the recovery budget, a terminal refusal ends the
  // episode at once. Without this gate the coordinator re-prompted a missing model eight times -
  // each recovery prompt meeting the same 404 - printing its own row and a red error box every
  // minute and leaving the conversation looking "still running" long after the model call had
  // failed (the user: "the session should stop automatically immediately").
  //
  // "Not API-retryable" is not the same question as "the provider refused": the classifier
  // answers nothing about local failures, and a run killed by `EPERM` (a sandbox write denial),
  // `ENOSPC` (a full disk), or a crashed extension is an environment failure the model can be
  // told about. Only a message that is neither transient-retryable nor a local failure is the
  // terminal provider refusal that drops the check (`isLocalRunFailure`).
  if (outcome === "failed" && typeof providerError === "string" && providerError.trim() !== ""
    && !isLocalRunFailure(providerError)
    && !isRetryableAssistantError({ stopReason: "error", errorMessage: providerError } as never)) {
    supervisorAttempts().delete(sessionId);
    return { kind: "skip", providerRefusal: true };
  }
  // A peek, never a burn: the attempt number and the budget count the recovery prompts this
  // conversation has actually been sent, and the only writer is `noteSupervisorAttemptDelivery`,
  // called by `deliverSupervisorFollowUp` as the send is taken. The old shape incremented here —
  // at the moment a run *ended* — and never gave the increment back, so every marker-less run-end
  // burned a number: a subagent's report run, a background task's woken run, a scheduled check
  // superseded by the next worker turn, a check dropped by `finishSupervision`, a send that got
  // rejected. The worker's FIRST delivered prompt then read "attempt 4 of 8" in a conversation
  // that had received nothing. The number the reader sees is the number of interventions.
  const attempt = (supervisorAttempts().get(sessionId) ?? 0) + 1;
  if (attempt > maxAttempts) {
    supervisorAttempts().delete(sessionId);
    return { kind: "exhausted", attempts: maxAttempts };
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
export type SupervisorSendBlockReason = "ready" | "wrapper-unavailable" | "run-active" | "awaiting-input";

export interface SupervisorHost {
  sessionId: string;
  /**
   * The wiring's label for a session the app started for its own machinery. The coordinator never
   * re-opens one for a worker's owed check: the evaluator's life belongs to
   * `lib/supervisor-evaluator-run.ts`, and a worker's due check waking its own judge is the supervisor
   * supervising the supervisor.
   */
  internalRole?: "supervisor-evaluator" | "sentinel";
  /** The conversation's supervisor switch, read live from the server's state. */
  supervisorOn: () => boolean;
  /** Background tasks the extension says this conversation is running right now. */
  backgroundTasksRunning: () => number;
  /** Subagent runs under this conversation that can still start a turn in it. */
  subagentsRunning: () => boolean;
  /** True when the conversation can take a prompt: alive, idle, not parked on a dialog. */
  canSend: () => boolean;
  /** Why a prompt cannot be admitted; lets the coordinator wait for the owning lifecycle event. */
  sendBlockReason?: () => SupervisorSendBlockReason;
  /** The conversation's latest assistant text, the thing a check is judged from. */
  assistantText: () => string;
  /** Ask the conversation to continue: the supervisor's own prompt. */
  send: (prompt: string) => void | Promise<unknown>;
  /**
   * True when the prompt the host's `send` was asked to deliver is in the conversation's
   * transcript as a user entry. The coordinator asks **after** the send resolves: a send that
   * resolves with the prompt appended nowhere is not a delivery, and the armed instruction
   * survives for the next quiet checkpoint instead of being spent. A host that does not
   * answer keeps the old accept-as-sent contract.
   */
  promptAccepted?: (prompt: string) => boolean;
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
   * The background tasks this conversation is waiting on, as the extension's task registry reports them.
   *
   * A host may answer asynchronously: the registry lives in the session's extension runtime and is reached
   * over the task host's leased `list`, so the answer is a round-trip, and the watch is a tick, not a
   * keystroke. A host that does not answer is a conversation whose background work the coordinator cannot
   * observe, so no threshold of the reader's is ever applied to it — the ability is granted by the wiring in
   * `lib/background-tasks/bridges.ts`, never assumed here.
   */
  /** Long-running shell executions collected this session, for the completion prompt's learning section. */
  longRunningCommands?: () => LongRunningCommandRecord[];
  /** Resolved canonical Pi-desk config path; supplied by the trusted host, never inferred from session cwd. */
  piDeskConfigPath?: () => string;
  /** Acknowledge exactly the record ids from the learning batch just completed (not later records). */
  acknowledgeLongRunningCommands?: (ids: string[]) => void;
  backgroundTaskProgress?: () => SupervisorBackgroundTaskFacts | null | Promise<SupervisorBackgroundTaskFacts | null>;
  /**
   * The subagent runs this conversation is waiting on, and how long the oldest has been silent.
   *
   * Synchronous because the run tables are in this process (`lib/subagent-runtime.ts`): the same maps
   * `subagentsRunning()` reads, read one level deeper for the ages. A host that does not answer is a
   * conversation whose subagent waits the coordinator cannot measure.
   */
  subagentProgress?: () => SupervisorSubagentFacts | null;
  /**
   * Re-open this conversation in this process. The start's own host registration hands the coordinator
   * the live host (`registerSupervisedHost` reclaims the owed check); true when a live conversation was
   * re-started.
   *
   * The seam exists because the release of a page (the five-second grace, the idle timeout, the memory
   * valve) takes the wrapper and leaves the **owed check and its timer** on the entry
   * (`releaseSupervisedSession`); the timer then fires against a host that cannot take a prompt, and the
   * only checkpoint that ever arrives is the reader opening the page again. Measured: a run that ended at
   * 20:29 with the 60-second "Worker finishes a turn" delay, and the follow-up delivered at 20:44 — the
   * instant of the reader's click, fifteen minutes late and tied to their gesture. A host that omits
   * `revive` is a conversation the coordinator leaves closed: the owed check survives and is reclaimed
   * at the reopen, exactly as before the seam existed.
   */
  revive?: () => Promise<boolean>;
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
  /**
   * Whether **this conversation's** model is served by a model server the operator runs (loopback,
   * private/Tailscale, a known local server). Granted by the wiring in `lib/rpc-manager.ts` from the
   * session's own model endpoint, and never assumed: a host that omits it is treated as remote, so the
   * evaluator escalation budget applies. A local server spends minutes on one evaluator inspection, so
   * the budget is exempt there — see `isLocalProviderModel`.
   */
  isLocalModel?: () => boolean;
  /**
   * Stop **this conversation's background task**, by the exact id the trigger named.
   *
   * This is the other half of a work threshold. A silent task leaves the worker with no run of its own — it
   * handed the work to the extension's task manager and is waiting — so ending the worker's run is never the
   * surgery, and the only thing the verdict can act on is the task. The task is not the app's to kill
   * directly: its registry lives in this conversation's own extension activation, so the host asks the
   * bridge the panel's Stop button asks, and the extension's answer is the fact.
   *
   * Resolves to `null` only when the extension actually stopped a running task. An already-terminal task
   * is a race, not a successful intervention, and returns a refusal sentence so no stop budget or notice is
   * charged. A host that omits this leaves the watched work running, named in the log.
   */
  stopBackgroundTask?: (taskId: string) => void | string | null | Promise<void | string | null>;
  /**
   * Stop **this conversation's subagent run**, by the child's session id — the same id the panel's Stop and
   * `POST /api/subagents/<id>` take.
   *
   * The stop is the controller's, never a raw abort: it has to leave a terminal result on the child, free
   * the run table so the parent stops counting it as unsettled, and let the parent's report arrive, because
   * a stopped child whose report never lands is a worker held forever by the thing the supervisor intervened
   * for. Only a child that is still running is stoppable: `report_pending` is a child that finished, and
   * the useful instruction there is the one that tells the worker to read the result that exists.
   */
  stopSubagent?: (subagentSessionId: string) => void | string | null | Promise<void | string | null>;
}

/**
 * What a conversation's task manager says about the background work it is waiting on.
 *
 * The shape is the extension's (`BgTaskSnapshot`), narrowed to the facts a stall decision reads, and built
 * by `lib/background-tasks/bridges.ts` from a leased `list`. The extension is the only source: pi-desk keeps
 * no task list of its own, and a watch that invented one would escalate on a task that does not exist.
 */
export interface SupervisorBackgroundTaskFacts {
  /** Tasks the extension reports as running for this conversation. `0`: nothing is being waited on. */
  running: number;
  /** When the extension said it, the timestamp of the observation the silence is measured against. */
  observedAt: number;
  /** The oldest running task's start, the clock a long task has been running on. */
  oldestStartAt: number | null;
  /** Output bytes every running task has written, summed: the progress counter. */
  bytesWritten: number;
  /** The running tasks' ids. A new id is progress; the same ids with more bytes is progress too. */
  taskIds: string[];
  /** The oldest running task, named so the evaluator and the log can say what is being waited on. */
  task: {
    id: string;
    name: string | null;
    command: string | null;
    status: string;
    isAgent: boolean;
    timeoutSeconds: number | null;
  } | null;
}

/**
 * What a conversation's subagent runs look like from the parent's side, ages included.
 *
 * Built by `lib/subagent-runtime.ts` from the run tables `hasUnsettledSubagentRun()` already reads: the same
 * unsettled runs, with the time each has been outstanding. `signature` is that set as a string, so the
 * coordinator can tell "the same runs are still outstanding" (silence) from "the set changed" (progress).
 */
export interface SupervisorSubagentRunFact {
  subagentSessionId: string;
  startAt: number | null;
  waitingMs: number | null;
  reportPending: boolean;
  profile: string | null;
  description: string | null;
}

export interface SupervisorSubagentFacts {
  /** Every outstanding child, each retaining its own dispatch clock. */
  runs: SupervisorSubagentRunFact[];
  /** Unsettled runs under this conversation, at any depth. */
  pending: number;
  /** When the run tables were read; the instant every age in here was measured at. */
  observedAt: number;
  /** The oldest outstanding run's dispatch. `null`: unknown (a run stored before a hot reload). */
  oldestStartAt: number | null;
  /** The oldest outstanding thing is a finished child whose report the worker has not taken. */
  reportPending: boolean;
  /** The outstanding set, as a string. Equal signatures are the same runs, waiting longer. */
  signature: string;
  subagentSessionId: string | null;
  profile: string | null;
  description: string | null;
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
      /** How many runs had ended when this stall was observed. The stop is the **stalled run's**:
       *  an evaluator verdict lands minutes later, and if a run ended and a new one started in the
       *  meantime — the reader's next prompt, a report run, a woken task — the run in flight is not
       *  the one this trigger named. The count moves at every run end, so the coordinator can tell. */
      runEnds?: number;
    }
  /**
   * A background task of this conversation has said nothing for the reader's threshold
   * (`backgroundTaskNoProgressMs`, Settings › Supervisor).
   *
   * The worker's run is not the thing that is held: it handed the work to the extension's task manager and
   * is idle (or in a turn of its own) while the task runs. So this trigger is **never** a coordinator stop —
   * a background task is not the run, and the coordinator has no business ending a build the reader asked
   * for. What it can do is what a blocked verdict does: put the evaluator's read in the conversation as a
   * row, and give the worker the evaluator's instruction as its next prompt, which is how a worker sitting
   * behind a silent task gets told to stop it, re-run it bounded, or read its log.
   *
   * `noProgressMs` is the silence of the *task* (no new task, no more output), not of a model request, and
   * `runningMs` is how long the conversation has been waiting on background work at all — the two answers
   * the evaluator needs to tell a hung task from one doing real work.
   */
  | {
      kind: "background_task";
      /** The oldest running task, the one the conversation is waiting on. */
      taskId: string | null;
      taskName: string | null;
      command: string | null;
      status: string;
      isAgent: boolean;
      /** The task's own timeout, when the reader gave it one. `null`: nothing will stop it. */
      timeoutSeconds: number | null;
      /** Output bytes the task has written — the app's only progress evidence for a shell task. */
      bytesWritten: number;
      runningMs: number;
      noProgressMs: number;
      runningTasks: number;
    }
  /**
   * A subagent of this conversation has sent no report back for the reader's threshold
   * (`subagentNoReportMs`, Settings › Supervisor).
   *
   * `phase` is the fact that decides what the evaluator is being asked. `running`: the child has not
   * finished, so the question is whether its work is alive. `report_pending`: the child **has** finished and
   * its result has not reached the worker, so the worker is waiting on a report that already exists, and the
   * useful instruction is usually "read the result". Like a background task, the child is not the worker's
   * run, so this trigger never ends a run.
   */
  | {
      kind: "subagent_silent";
      subagentSessionId: string | null;
      profile: string | null;
      description: string | null;
      phase: "running" | "report_pending";
      /** How long the worker has waited for this report, from the run's dispatch. */
      waitingMs: number;
      pendingRuns: number;
    };

export type SupervisorEvaluationResult =
  /** CONTINUE is a decision only; its human-readable explanation remains in the evaluator's own response. */
  | { kind: "continue"; explanation?: string }
  /** BLOCKED carries only the evaluator-authored worker instruction and the coordinator's stop request. */
  | { kind: "blocked"; instruction: string | null; intervention?: "stop_run" | "none"; explanation?: string }
  /** No machine-readable verdict: the coordinator sends nothing and ends nothing. */
  | { kind: "none"; reason: string };

/** The run that has just ended, as the supervisor needs it. */
export interface SupervisorRunEnd {
  host: SupervisorHost;
  outcome: "done" | "failed" | "aborted";
  /**
   * The provider's refusal text when the run ended on a model/API error (`stopReason === "error"`).
   * The coordinator classifies it with pi's own retryability rule: a transient failure keeps the
   * recovery budget, a hard refusal (404 model_not_found, invalid_request_error, auth) skips the
   * recovery - a recovery prompt would meet the same refusal.
   */
  providerError?: string;
  /** The run called the extension's task tool, so work is in flight whatever the frames say yet. */
  backgroundWorkStarted: boolean;
  /**
   * The ended run's own final assistant text, read at the moment it ended. The marker is a fact
   * about the run that printed it, and a marker read from the *session* at checkpoint time is a
   * fact about whatever reply was newest then: a `failed` run that wrote no text inherits an
   * older run's `[PI_SUPERVISOR_COMPLETE]` and its verified-completion skip is a lie about a
   * request nobody finished. The wrapper reads the text at the run's end, where the identity of
   * the reply is not a question; the coordinator reads it from the owed record.
   */
  assistantText?: string;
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
  /** Watched work (a task, a child) this conversation may have stopped by the coordinator. `0`: never. */
  maxWorkStops: () => number;
  /** The pause between a run's end and the check it owed, as the old inline timer had. */
  followUpDelayMs: number;
  /** How long a owed check survives a conversation that never goes quiet. */
  maxWaitMs: number;
  blockedWaitMs: number;
  /**
   * Silence from a running background task that opens the evaluator. `0`: never. The clock is the task's own
   * evidence of movement (its running ids, its output bytes), not the wall clock of a long build.
   */
  backgroundTaskNoProgressMs: number;
  /** How long a subagent may go without reporting back before the evaluator is opened. `0`: never. */
  subagentNoReportMs: number;
  /** The shortest gap a work watch re-checks on. The shipped floor is the task card's poll; Test Mode's is
   *  a second, because its threshold is shorter than the shipped floor. */
  workWatchMinTickMs: number;
  /**
   * The reader's **Test Mode** (see lib/supervisor-settings.ts): "off" is the shipped supervisor,
   * "standin" answers the evaluator's brief with a forced verdict inside a real evaluator session, and
   * "judge" asks the real evaluator with a brief that says this is a test.
   *
   * It is carried in the env because every decision the coordinator takes reads live settings, and one
   * intervention must be decided by one value: a mode that flipped mid-intervention would stamp a real stop
   * as a test, which is a fact the reader carries away wrong.
   */
  testMode: () => SupervisorTestMode;
  /** What a Test Mode verdict asks for: "stop" ends the stalled run / task / child, "steer" only sends. */
  testIntervention: () => SupervisorTestIntervention;
  /** Let a Test Mode stop past the gates that would refuse it — the budgets, and the app's own proofs. */
  testOverrideRefusals: () => boolean;
  schedule: (delayMs: number, run: () => void) => SupervisorTimer;
  log: (line: string) => void;
}

export type SupervisorEnvOverrides = Partial<SupervisorEnv>;

export const SUPERVISION_FOLLOW_UP_DELAY_MS = 30_000;
/**
 * How long a stalled run whose evaluation produced no verdict waits before the evaluator is asked again.
 * The stall notice fires once per run, so without this a single timed-out or unread evaluation leaves a
 * hung run unsupervised for the rest of its life (measured: a model request silent for 3h12m, the
 * evaluator's BLOCKED verdict written and never read). The retry is bounded by the same escalation limit
 * as every other evaluation, so a conversation whose evaluator never answers is asked finitely often.
 */
export const STALL_EVALUATION_RETRY_MS = 60_000;
/** A check owed to a conversation whose work never settles is nobody's business after half an hour. */
export const SUPERVISION_MAX_WAIT_MS = 30 * 60_000;
/**
 * The floor for a work-watch tick.
 *
 * A watch re-checks the work at the moment its threshold falls due, and re-arms for the rest of the window
 * when the work has moved. A reader who sets one second must not put the app into a spin of task-registry
 * reads, and the app's established cadence for asking the task manager what is running is the liveness tick
 * (`RUN_LIVENESS_TICK_MS`, 15s) — the same interval the task card polls at.
 */
export const WORK_WATCH_MIN_TICK_MS = 15_000;

/**
 * The floor while **Test Mode** is on: the shipped floor is the task card's own 15-second poll, which is
 * longer than Test Mode's five-second threshold, so a silent task watched on the shipped cadence would
 * never be seen. A one-second re-check of a task registry, for the length of a five-second window, is a
 * handful of reads of a table the app already reads on every task-card tick.
 */
export const WORK_WATCH_TEST_MODE_MIN_TICK_MS = 1_000;
const MAX_SUPERVISED_SESSIONS = 200;
const SUPERVISION_KEY = "__piWebAgentSupervision";

const SUPERVISION_ENV_DEFAULTS: SupervisorEnv = {
  now: () => Date.now(),
  enabled: () => supervisorEnabled(),
  maxAttempts: () => supervisorMaxAttempts(),
  maxAborts: () => supervisorMaxAborts(),
  maxWorkStops: () => supervisorMaxWorkStops(),
  followUpDelayMs: SUPERVISION_FOLLOW_UP_DELAY_MS,
  maxWaitMs: SUPERVISION_MAX_WAIT_MS,
  blockedWaitMs: 0,
  backgroundTaskNoProgressMs: 0,
  subagentNoReportMs: 0,
  workWatchMinTickMs: WORK_WATCH_MIN_TICK_MS,
  testMode: () => "off",
  testIntervention: () => "stop",
  testOverrideRefusals: () => false,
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
  // One read of the settings file for every threshold this env carries, and the read is the **effective**
  // one: Test Mode's five-second overlay on top of the reader's saved numbers, never in place of them. The
  // work-watch floor moves with the same switch, because a five-second window watched on a fifteen-second
  // clock is a test that never runs.
  const timeouts = getSupervisorTimeoutsForTestSync();
  const test = getSupervisorTestSettingsSync();
  return {
    now: overrides.now ?? SUPERVISION_ENV_DEFAULTS.now,
    enabled: overrides.enabled ?? SUPERVISION_ENV_DEFAULTS.enabled,
    maxAttempts: overrides.maxAttempts ?? SUPERVISION_ENV_DEFAULTS.maxAttempts,
    maxAborts: overrides.maxAborts ?? SUPERVISION_ENV_DEFAULTS.maxAborts,
    maxWorkStops: overrides.maxWorkStops ?? SUPERVISION_ENV_DEFAULTS.maxWorkStops,
    followUpDelayMs: overrides.followUpDelayMs ?? supervisorFollowUpDelayMs() ?? timeouts.turnFinishedMs,
    maxWaitMs: overrides.maxWaitMs ?? SUPERVISION_ENV_DEFAULTS.maxWaitMs,
    blockedWaitMs: overrides.blockedWaitMs ?? timeouts.blockedWaitMs,
    backgroundTaskNoProgressMs: overrides.backgroundTaskNoProgressMs ?? timeouts.backgroundTaskNoProgressMs,
    subagentNoReportMs: overrides.subagentNoReportMs ?? timeouts.subagentNoReportMs,
    workWatchMinTickMs: overrides.workWatchMinTickMs
      ?? (test.mode === "off" ? WORK_WATCH_MIN_TICK_MS : WORK_WATCH_TEST_MODE_MIN_TICK_MS),
    testMode: overrides.testMode ?? (() => test.mode),
    testIntervention: overrides.testIntervention ?? (() => test.intervention),
    testOverrideRefusals: overrides.testOverrideRefusals ?? (() => test.overrideRefusals),
    schedule: overrides.schedule ?? SUPERVISION_ENV_DEFAULTS.schedule,
    log: overrides.log ?? SUPERVISION_ENV_DEFAULTS.log,
  };
}

interface SupervisionEntry {
  host: SupervisorHost;
  /** Record ids from the most recently delivered learning batch, acknowledged only on verified completion. */
  learningBatchIds: string[];
  /** The check a finished run owes, kept while the conversation is at work or a prompt is unavailable.
   *  `reviveAttempted` marks the owed episode that already asked its closed conversation to re-open and
   *  was refused: one revive attempt per episode, never repeated while waiting for a reopen.
   *  `text` is the ended run's own final assistant text, pinned at the run's end — the marker is judged on
   *  that text, never on whatever reply the session happens to hold at the checkpoint. */
  owed: { outcome: "done" | "failed" | "aborted"; at: number; ready?: boolean; attempt?: number; reviveAttempted?: true; text?: string; providerError?: string; blockedReason?: SupervisorSendBlockReason } | null;
  /** A check scheduled and not yet sent. */
  timer: SupervisorTimer | null;
  /** One maximum-wait deadline while an owed check is deferred by active work. */
  workWaitTimer: SupervisorTimer | null;
  /** Prevent a quiet event and a retry timer from sending the same follow-up concurrently. */
  followUpSending: boolean;
  blockedTimer: SupervisorTimer | null;
  /** A stalled evaluation that produced no verdict re-asks the evaluator on this timer. */
  stallRetryTimer: SupervisorTimer | null;
  blockedAt: number | null;
  /** Prevent overlapping evaluator sessions for one worker. */
  evaluatorRunning: boolean;
  blockedGeneration: number;
  evaluationGeneration: number;
  pendingEvaluations: SupervisorEvaluationTrigger[];
  /**
   * The conversation's wrapper is gone while its evaluator is still reading it, so this entry outlives the
   * wrapper for exactly the length of that evaluation (the protocol in `lib/supervisor-evaluator-run.ts` is
   * bounded). A live wrapper re-registering takes the entry back and clears this.
   */
  closing: boolean;
  /**
   * A revive of this closed conversation is in flight (or has been spent for a live registration's
   * episode). The guard prevents concurrent starts, and the spent marker prevents another start attempt
   * after a refusal; the owed check remains bounded by its one maximum-wait deadline.
   */
  reviveInFlight?: boolean;
  /** Bound evaluator escalations independently of the existing recovery-attempt counter. */
  evaluatorAttempts: number;
  /** Runs the coordinator has ended itself. The budget is what stops a kill loop. */
  supervisorAborts: number;
  /** Watched work (a background task, a subagent run) the coordinator has stopped. */
  workStops: number;
  /**
   * The reader's "No progress during a Background Task" watch: the last facts the task manager gave, the
   * signature of the observation that last moved, and the timer that falls due at the threshold.
   *
   * `escalated` is the one-shot for one silence: the threshold crossing opens one evaluator, and only a
   * **change** in the work (a new task, more output) re-arms it. Without it, a task that stays silent for an
   * hour would open an evaluator every tick of its own watchdog — a supervisor that spams itself, and a
   * queue of evaluations of the same unchanged state.
   */
  backgroundTaskWatch: SupervisorWorkWatch<SupervisorBackgroundTaskFacts> | null;
  backgroundTaskReadSequence?: number;
  /** The reader's "No report from a Subagent" watch, in the same shape. */
  subagentWatch: SupervisorWorkWatch<SupervisorSubagentFacts> | null;
  /** Independent watchdog clocks keyed by child session id. */
  subagentWatches: Map<string, SupervisorWorkWatch<SupervisorSubagentRunFact>>;
  /**
   * The instruction the coordinator armed for this conversation when it ended a run held by an unbounded
   * command. It is *armed*, never sent at the kill: the run has to unwind first, and a conversation is not
   * able to take a prompt while it does (see `deliverPendingContinuation`).
   *
   * `claimed` marks the aborted run that was the coordinator's own. The first run end after the arming is
   * the killed run — the abort the coordinator issued is what makes it — and a *later* aborted run end is
   * the reader's Stop, which takes the instruction back.
   */
  pendingContinuation: { prompt: string; reason: string; at: number; claimed: boolean; sending?: boolean; watchTrigger?: SupervisorEvaluationTrigger } | null;
  /** How many of this conversation's runs have ended in this process. The stalled trigger stamps
   *  the number it saw; a stop whose number moved is ending a run the trigger never observed. */
  runEnds: number;
  /**
   * The last run's outcome and final text, kept past the life of the owed record.
   *
   * The run-end checkpoint consumes the owed record and hands the check to the follow-up
   * timer; the switch-on path rebuilds one from nothing. Every such rebuild used to
   * manufacture `done` and judge the session's NEWEST reply — which can be an older run's
   * marker. The marker of a run belongs to that run's text for the whole supervision, not
   * for the length of one record.
   */
  lastRun?: { outcome: "done" | "failed" | "aborted"; text?: string; providerError?: string };
  /** The expiry of the continuation the coordinator armed (see `armContinuationExpiry`). */
  continuationTimer: SupervisorTimer | null;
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

/**
 * The announcer's seam: does this conversation's supervision have work that can still move it?
 *
 * A finished run of a supervised conversation is not the end of the conversation while the
 * coordinator owes a check, schedules a follow-up, arms an evaluator instruction, sends a
 * continuation, or revives the conversation to run one — each of those starts another run, and a
 * notification spoken at the run's end is the premature news the user reads mid-job. Measured on
 * session 01a29402: the worker run ended, the check went owed, the notification fired, sixty
 * seconds later the coordinator's recovery prompt ran and its end fired the notification again.
 *
 * The shape mirrors the evaluator store: a function on `globalThis`, read by name, never a Map.
 * The module is loaded only in the runtime process (the one that hosts sessions and announces
 * runs); in a web process the probe is simply absent and the announcer reads "no supervision
 * work", which is the truth there — the web process announces nothing.
 *
 * A run ending on its own completion marker is **not** pending: `noteSupervisedRunEnd` consumes
 * the marker synchronously and takes the owed record with it, so the gate never delays the
 * ordinary "the worker said it is done and the coordinator confirmed" notification.
 */
export function supervisionWorkPending(sessionId: string): boolean {
  const entry = supervisionStore().sessions.get(sessionId);
  if (!entry) return false;
  return (entry.owed !== null)
    || (entry.timer !== null)
    || (entry.workWaitTimer !== null)
    || entry.followUpSending === true
    || (entry.blockedTimer !== null)
    || (entry.pendingContinuation !== null)
    || entry.evaluatorRunning === true
    || (entry.pendingEvaluations?.length ?? 0) > 0
    || entry.reviveInFlight === true;
}

/** The `globalThis` name the announcer looks the probe up under. */
export const SUPERVISION_WORK_PENDING_KEY = Symbol.for("pi-web:supervision-work-pending");

(globalThis as Record<symbol, unknown>)[SUPERVISION_WORK_PENDING_KEY] = supervisionWorkPending;

/** Registers the conversation, or takes its entry and hands it the host that asked last. */
function supervise(host: SupervisorHost): SupervisionEntry {
  const store = supervisionStore();
  const existing = store.sessions.get(host.sessionId);
  if (existing) {
    existing.backgroundTaskReadSequence = (existing.backgroundTaskReadSequence ?? 0) + 1;
    existing.host = host;
    // Hot reload can carry entries created by the previous module shape.
    existing.learningBatchIds ??= [];
    existing.blockedTimer ??= null;
    existing.stallRetryTimer ??= null;
    existing.workWaitTimer ??= null;
    existing.followUpSending ??= false;
    existing.blockedAt ??= null;
    existing.evaluatorRunning ??= false;
    existing.blockedGeneration ??= 0;
    existing.evaluationGeneration ??= 0;
    existing.pendingEvaluations ??= [];
    existing.evaluatorAttempts ??= 0;
    existing.supervisorAborts ??= 0;
    existing.workStops ??= 0;
    existing.pendingContinuation ??= null;
    existing.closing ??= false;
    existing.backgroundTaskWatch ??= null;
    existing.backgroundTaskReadSequence ??= 0;
    existing.subagentWatch ??= null;
    existing.subagentWatches ??= new Map();
    existing.runEnds ??= 0;
    existing.continuationTimer ??= null;
    existing.lastRun ??= undefined;
    // A live wrapper asked for this id: the conversation is in this process again, and any pending
    // evaluator prompt goes to it, not to the released wrapper the entry was keeping itself alive for. A revive
    // that got here is over — the start's registration *is* the arrival — and a later owed episode may
    // ask for a new one.
    existing.closing = false;
    existing.reviveInFlight = false;
    return existing;
  }
  const entry: SupervisionEntry = { host, learningBatchIds: [], owed: null, timer: null, workWaitTimer: null, followUpSending: false, blockedTimer: null, stallRetryTimer: null, blockedAt: null, evaluatorRunning: false, blockedGeneration: 0, evaluationGeneration: 0, pendingEvaluations: [], evaluatorAttempts: 0, supervisorAborts: 0, workStops: 0, pendingContinuation: null, closing: false, backgroundTaskWatch: null, backgroundTaskReadSequence: 0, subagentWatch: null, subagentWatches: new Map(), runEnds: 0, continuationTimer: null };
  store.sessions.set(host.sessionId, entry);
  while (store.sessions.size > MAX_SUPERVISED_SESSIONS) {
    const oldest = store.sessions.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    const evicted = store.sessions.get(oldest);
    if (evicted) {
      cancelFollowUp(evicted);
      cancelWorkWait(evicted);
      cancelWorkWatches(evicted);
      // The blocked timer lives on the entry. Leaving it armed is leaving a closure that
      // opens an evaluator for a conversation the store has given up on: its verdict then
      // re-resolves to a *fresh* entry and mutates state it does not own. Eviction tears
      // down every clock the entry holds — the blocked window is one of them.
      cancelBlockedWait(evicted);
    }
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

function sendBlockReason(host: SupervisorHost): SupervisorSendBlockReason {
  try {
    const reported = host.sendBlockReason?.();
    if (reported) return reported;
  } catch {
    return "wrapper-unavailable";
  }
  if (canSend(host)) return "ready";
  try {
    return host.isRunning() ? "run-active" : "wrapper-unavailable";
  } catch {
    return "wrapper-unavailable";
  }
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
/** The local-model exemption, read defensively: no capability, a throwing host, a chat with no model — all remote. */
function isLocalModelHost(host: SupervisorHost): boolean {
  if (!host.isLocalModel) return false;
  try { return host.isLocalModel() === true; } catch { return false; }
}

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

/** Cancel the single safety deadline for an owed check deferred by active work. */
function cancelWorkWait(entry: SupervisionEntry): void {
  entry.workWaitTimer?.cancel();
  entry.workWaitTimer = null;
}

function cancelBlockedWait(entry: SupervisionEntry): void {
  entry.blockedTimer?.cancel();
  entry.blockedTimer = null;
  entry.blockedAt = null;
}

function cancelStallRetry(entry: SupervisionEntry): void {
  entry.stallRetryTimer?.cancel();
  entry.stallRetryTimer = null;
}

/**
 * Re-ask the evaluator about a stalled run whose evaluation produced no verdict. The stall notice is a
 * one-shot per run, so this timer is the only path that can escalate the same silence again; without it a
 * timed-out inspection (or a verdict written just past the wait) strands the run until the reader presses
 * Stop. Bounded by `evaluatorAttempts` inside `runSupervisorEvaluator`, like every escalation.
 */
function scheduleStallRetry(entry: SupervisionEntry, trigger: SupervisorEvaluationTrigger, env: SupervisorEnv): void {
  cancelStallRetry(entry);
  entry.stallRetryTimer = env.schedule(STALL_EVALUATION_RETRY_MS, () => {
    entry.stallRetryTimer = null;
    if (!entry.host.isRunning()) return;
    if (entry.pendingContinuation?.reason === "the evaluator's instruction") return;
    if (entry.evaluatorRunning) return;
    env.log(`[supervisor] ${shortSession(entry.host.sessionId)}: re-asking the evaluator about the stalled run (the previous evaluation produced no verdict).`);
    runSupervisorEvaluator(entry, trigger, env);
  });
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
  if (entry.pendingContinuation?.reason === "the evaluator's instruction") {
    const pending = entry.pendingContinuation;
    entry.pendingContinuation = null;
    // The reader has taken the evaluator's queued instruction back. Their response is now
    // the intervention; keep watching the child/task instead of leaving its watchdog disarmed.
    resumeWorkWatchAfterIntervention(entry, resolveSupervisorEnv(), pending.watchTrigger);
  }
  if (hadBlockedWork) console.info(`[supervisor] ${shortSession(sessionId)}: user response invalidated the blocked escalation and any stale evaluator instruction.`);
}

/** Nothing is owed and nothing is scheduled for this conversation any more. */
function finishSupervision(entry: SupervisionEntry, env: SupervisorEnv, reason: string): void {
  const had = entry.owed !== null || entry.timer !== null || entry.workWaitTimer !== null || entry.blockedTimer !== null
    || entry.backgroundTaskWatch?.timer != null || (entry.subagentWatches?.size ?? 0) > 0;
  cancelFollowUp(entry);
  cancelWorkWait(entry);
  cancelBlockedWait(entry);
  cancelStallRetry(entry);
  cancelWorkWatches(entry);
  entry.evaluationGeneration = (entry.evaluationGeneration ?? 0) + 1;
  entry.pendingEvaluations = [];
  entry.owed = null;
  // Nothing is owed, so nothing can be revived: the guard belongs to an owed episode, and this one is over.
  entry.reviveInFlight = false;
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
  // A run of this conversation just ended. The stalled trigger stamps the count it saw, so the
  // coordinator can tell the stalled run's end from a replacement run started after the verdict.
  entry.runEnds = (entry.runEnds ?? 0) + 1;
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
    // (`lib/task-completion-server.ts`) logs its own `supervisor-off` skip for a dialog push of
    // the same conversation; a finished run announces regardless.
    // `finishSupervision` is the same teardown every other off-signal uses — a run-end off-signal
    // that cleared only the follow-up timer left the blocked window, the watches and an armed
    // continuation to self-heal through later gates, each with its own log sentence, for a
    // conversation the reader has switched off. It speaks only when something was taken back, so
    // the nothing-owed case keeps its own sentence.
    const hadAnything = entry.owed !== null || entry.timer !== null || entry.blockedTimer !== null
      || entry.backgroundTaskWatch?.timer != null || (entry.subagentWatches?.size ?? 0) > 0
      || entry.pendingContinuation !== null;
    finishSupervision(entry, env, "the switch is off, a finished run asks for nothing");
    if (!hadAnything) env.log(`[supervisor] ${shortSession(run.host.sessionId)}: the switch is off, a finished run asks for nothing.`);
    return;
  }
  // A queued evaluator prompt (armed while the worker was still running) is delivered at this
  // run-end checkpoint, before the owed check is set: evaluateSupervision below would deliver it
  // too, but only through its pendingContinuation branch, and a run-end that sets owed first must
  // not let the owed path win the checkpoint and leave the prompt armed for a quiet moment that
  // may never come. deliverPendingContinuation's `sending` guard keeps this a single send.
  if (entry.pendingContinuation) void deliverPendingContinuation(entry, env, "the run just ended");
  // A new worker turn supersedes an older not-yet-due timer. If the older check was already due, however,
  // preserve that readiness and take it as soon as this new turn settles rather than restarting the delay.
  const previousOwed = entry.owed;
  const previousCheckWasDue = previousOwed?.ready === true && !entry.followUpSending;
  cancelFollowUp(entry);
  cancelWorkWait(entry);
  entry.lastRun = { outcome: run.outcome, ...(run.assistantText !== undefined ? { text: run.assistantText } : {}), ...(run.providerError !== undefined && run.providerError !== "" ? { providerError: run.providerError } : {}) };
  entry.owed = {
    outcome: run.outcome,
    at: previousCheckWasDue && previousOwed ? previousOwed.at : env.now(),
    ...(run.assistantText !== undefined ? { text: run.assistantText } : {}),
    ...(run.providerError !== undefined && run.providerError !== "" ? { providerError: run.providerError } : {}),
    ...(previousCheckWasDue && previousOwed
      ? { ready: true, ...(previousOwed.attempt === undefined ? {} : { attempt: previousOwed.attempt }) }
      : {}),
  };
  // The reader's work thresholds are armed for the work this run left outstanding, from the same facts the
  // deferral reads. No frame arrives for a background task that keeps saying nothing, and no event marks a
  // subagent that never reports, so the checkpoint that knows the conversation is at work is the moment the
  // watches have to be armed — the timer takes them from there.
  armWorkWatches(entry, env);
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
export function registerSupervisedHost(host: SupervisorHost, overrides: SupervisorEnvOverrides = {}): void {
  const entry = supervise(host);
  // The thresholds are read from the machine's Settings at every decision, which is the whole point in the
  // app — and the reason a test that registers a conversation it is about to drive on its own clock gets a
  // second watch armed on the real one, from the reader's own `backgroundTaskNoProgressMs`. A caller that
  // owns the clock names the thresholds here; the app passes nothing and reads the reader's Settings.
  const env = resolveSupervisorEnv(overrides);
  armWorkWatches(entry, env);
  void deliverPendingContinuation(entry, env, "the conversation reopened");
  // A finished run's owed check outlived the release that cancelled its follow-up timer, and the
  // reopened conversation is the checkpoint that reclaims it — the same right `deliverPendingContinuation`
  // exercises above. Without this the check died with the released wrapper and the reopened conversation
  // owed nothing: "the supervisor didn't come out in this session".
  if (entry.owed) evaluateSupervision(entry, env, "the conversation reopened");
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
  cancelFollowUp(entry);
  cancelWorkWait(entry);
  // Keep the outcome the owed episode carries. Overwriting `failed` with `done` made the follow-up
  // prompt tell the worker its finished run succeeded — the switch moving is a new checkpoint, not
  // a new verdict about the old run. The pinned text follows the same rule: it belongs to the ended
  // run, and a rebuild that falls back to the session's newest reply judges an older run's marker.
  entry.owed = {
    outcome: entry.owed?.outcome ?? entry.lastRun?.outcome ?? "done",
    at: env.now(),
    ...(() => {
      const pinnedText = entry.owed?.text ?? entry.lastRun?.text;
      return pinnedText !== undefined ? { text: pinnedText } : {};
    })(),
  };
  armWorkWatches(entry, env);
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
 * its transcript from its session file (`runSupervisorEvaluator` in `lib/rpc-manager.ts`). The evaluator's
 * own session remains the place where the reader can inspect its explanation and decision.
 */
export function releaseSupervisedSession(sessionId: string): boolean {
  const store = supervisionStore();
  const entry = store.sessions.get(sessionId);
  if (!entry) return false;
  // Leaving the page is not a user response and must not accelerate or cancel the blocked grace period.
  // Retain the entry so the timer/evaluator can finish against the session file and a reopened wrapper can
  // reclaim any prompt that could not be delivered while this wrapper was closed.
  // A finished run's owed check and its scheduled follow-up are retained for the same reason: deleting the
  // entry here used to take the check with it — the conversation reopened with nothing owed and the
  // supervisor never came out ("the switch is on, the session finished, and nothing was ever asked"). A
  // fired timer against a closed conversation re-arms the owed check (its host cannot take a prompt), and
  // `registerSupervisedHost` is the checkpoint that reclaims what remains.
  if (entry.blockedTimer || entry.stallRetryTimer || entry.workWaitTimer || entry.evaluatorRunning || entry.pendingContinuation || entry.pendingEvaluations.length
    || entry.backgroundTaskWatch?.timer || (entry.subagentWatches?.size ?? 0) > 0 || entry.owed !== null || entry.timer !== null) {
    entry.closing = true;
    return true;
  }
  cancelFollowUp(entry);
  cancelWorkWait(entry);
  cancelWorkWatches(entry);
  store.sessions.delete(sessionId);
  return true;
}

/** Take back the entry a released conversation left behind for its verdict. */
/**
 * Take back the entry a released conversation left behind for its verdict, its blocked
 * window, its armed instruction, its owed check. The entry is kept while any of
 * that state lives (`releaseSupervisedSession`); this closes it once the last of
 * the state settles, so no entry outlives the episode it was kept for.
 */
function closeClosingEntry(entry: SupervisionEntry): void {
  if (!entry.closing) return;
  if (entry.pendingContinuation || entry.blockedTimer || entry.stallRetryTimer || entry.workWaitTimer || entry.evaluatorRunning || entry.pendingEvaluations.length
    || entry.backgroundTaskWatch?.timer || (entry.subagentWatches?.size ?? 0) > 0 || entry.owed !== null || entry.timer !== null) return;
  entry.closing = false;
  const store = supervisionStore();
  if (store.sessions.get(entry.host.sessionId) === entry) store.sessions.delete(entry.host.sessionId);
}

/** Every supervised conversation: for the debug view and the tests, states and ages only. */
export function supervisionSnapshot(now = Date.now()): Record<string, {
  owed: boolean;
  owedForMs: number | null;
  scheduled: boolean;
  supervisorAborts: number;
  workStops: number;
  pendingContinuation: boolean;
  /** The reader's work watches: the silence each is measuring, and whether it has already escalated. */
  backgroundTaskSilenceMs: number | null;
  subagentSilenceMs: number | null;
  backgroundTaskEscalated: boolean;
  subagentEscalated: boolean;
}> {
  const out: Record<string, {
    owed: boolean;
    owedForMs: number | null;
    scheduled: boolean;
    supervisorAborts: number;
    workStops: number;
    pendingContinuation: boolean;
    backgroundTaskSilenceMs: number | null;
    subagentSilenceMs: number | null;
    backgroundTaskEscalated: boolean;
    subagentEscalated: boolean;
  }> = {};
  for (const [sessionId, entry] of supervisionStore().sessions) {
    out[sessionId] = {
      owed: entry.owed !== null,
      owedForMs: entry.owed ? Math.max(0, now - entry.owed.at) : null,
      scheduled: entry.timer !== null || entry.workWaitTimer !== null || entry.blockedTimer !== null
        || entry.backgroundTaskWatch?.timer != null
        || [...(entry.subagentWatches?.values() ?? [])].some((watch) => watch.timer !== null),
      supervisorAborts: entry.supervisorAborts,
      workStops: entry.workStops,
      pendingContinuation: entry.pendingContinuation !== null,
      backgroundTaskSilenceMs: entry.backgroundTaskWatch ? Math.max(0, now - entry.backgroundTaskWatch.lastProgressAt) : null,
      subagentSilenceMs: entry.subagentWatch ? Math.max(0, now - entry.subagentWatch.lastProgressAt) : null,
      backgroundTaskEscalated: entry.backgroundTaskWatch?.escalated === true,
      subagentEscalated: entry.subagentWatch?.escalated === true,
    };
  }
  return out;
}

/**
 * Whether this conversation is supervised in this process.
 *
 * A caller that has expensive facts to gather for a watch (a task-registry round-trip, a run-table read)
 * asks this first: a chat, a side chat, a subagent run and an evaluator are deliberately never registered,
 * so feeding their watch would cost real work and decide nothing. Registration is the wrapper's act
 * (`registerSupervisedHost`), so this answers from the moment a conversation is alive, not from its first
 * run's end.
 */
export function isSupervisedSession(sessionId: string): boolean {
  return supervisionStore().sessions.has(sessionId);
}

/** Drop every entry. For tests and for a process that stops supervising. */
export function clearAllSupervision(): number {
  const store = supervisionStore();
  const count = store.sessions.size;
  for (const entry of store.sessions.values()) {
    entry.evaluationGeneration = (entry.evaluationGeneration ?? 0) + 1;
    entry.pendingEvaluations = [];
    cancelFollowUp(entry);
    cancelWorkWait(entry);
    cancelBlockedWait(entry);
    cancelWorkWatches(entry);
  }
  store.sessions.clear();
  supervisorAttempts().clear();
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
  _trigger: Extract<SupervisorEvaluationTrigger, { kind: "stalled" }>,
): string {
  return result.instruction?.trim() ?? "";
}

/** The watched work a confirmed blocker can stop, named by the id the stop takes. */
type StoppableWork =
  | { kind: "background_task"; id: string; label: string }
  | { kind: "subagent"; id: string; label: string };

/**
 * The watched work this trigger is about, when there is a piece of it left to stop.
 *
 * The work threshold is the only escalation whose subject is not the worker's own run, and that is the
 * whole reason this exists: a conversation waiting on a silent task, or on a child that will not report,
 * has **no run to end** — it is idle, waiting. Ending the worker would be surgery on the wrong organ; the
 * thing the reader's threshold called silent is the task, or the child. So the verdict acts on that.
 *
 * Two cases have nothing left to stop. A background-task trigger whose facts named no id (the registry
 * answered a count, not a task) is a fact the coordinator cannot act on, and `report_pending` is a child
 * that **already finished** — its result exists and the worker never took it, so the instruction that
 * helps is "read the result", not a stop.
 */
function stoppableWork(trigger: SupervisorEvaluationTrigger): StoppableWork | null {
  if (trigger.kind === "background_task") {
    if (!trigger.taskId) return null;
    return { kind: "background_task", id: trigger.taskId, label: trigger.taskName || trigger.command || trigger.taskId };
  }
  if (trigger.kind === "subagent_silent") {
    if (trigger.phase !== "running" || !trigger.subagentSessionId) return null;
    return {
      kind: "subagent",
      id: trigger.subagentSessionId,
      label: trigger.profile || trigger.description || trigger.subagentSessionId.slice(0, 8),
    };
  }
  return null;
}

/**
 * Stop the watched work a threshold was set for, on the evaluator's confirmed blocker.
 *
 * The authority is the same as the run stop's — a `BLOCKED` carrying its own next step — and so is the
 * veto: `CONTINUE` means the judge read the task or the child and found it working, and nothing is stopped.
 * The coordinator's own gates are the per-conversation work-stop budget and the host's grant of the stop,
 * because the ability belongs to the wiring: the task's registry is the extension's, and the child's run
 * table is the subagent controller's. Every refusal is a named log sentence, and a refusal never swallows
 * the evaluator's prompt: it is delivered or queued through the normal continuation path.
 *
 * Returns whether the work was stopped. The evaluator's own response remains available to the reader
 * for the reason behind the decision.
 */
async function stopWatchedWork(
  entry: SupervisionEntry,
  env: SupervisorEnv,
  work: StoppableWork,
): Promise<boolean> {
  const host = entry.host;
  const short = shortSession(host.sessionId);
  const label = work.kind === "background_task" ? "background task" : "subagent";
  const test = env.testMode() !== "off";
  // The machine-wide kill switch is the operator's: `PI_WEB_SUPERVISOR_MAX_WORK_STOPS=0` means "this app
  // never stops watched work", and Test Mode is a reader's setting, not an operator's override.
  if (env.maxWorkStops() <= 0) {
    env.log(`[supervisor] ${short}: the evaluator confirmed a blocker in the watched ${label} and the coordinator's work stop is switched off (PI_WEB_SUPERVISOR_MAX_WORK_STOPS=0); nothing is stopped.`);
    return false;
  }
  const budgetSpent = entry.workStops >= env.maxWorkStops();
  if (budgetSpent && !(test && env.testOverrideRefusals())) {
    env.log(`[supervisor] ${short}: the coordinator's work-stop budget is used (${String(entry.workStops)}/${String(env.maxWorkStops())}); the ${label} is the reader's to stop.`);
    return false;
  }
  const stop = work.kind === "background_task" ? host.stopBackgroundTask : host.stopSubagent;
  if (!stop) {
    env.log(`[supervisor] ${short}: the evaluator confirmed a blocker in the watched ${label} and this conversation grants no stop of it; nothing is stopped.`);
    return false;
  }
  // The trigger's id is stale by the time the verdict lands: the evaluator takes minutes, and in
  // those minutes the watched task can end on its own (its stop then answers "already terminal")
  // while a newer task under the same name keeps running. Re-read the facts at verdict time and
  // stop every still-running task id they name — never only the oldest id the trigger was built from.
  let ids: string[] = [work.id];
  if (work.kind === "background_task" && host.backgroundTaskProgress) {
    try {
      const fresh = await host.backgroundTaskProgress();
      if (fresh && Array.isArray(fresh.taskIds) && fresh.taskIds.length > 0) ids = [...new Set(fresh.taskIds)];
    } catch { /* a failed re-read keeps the trigger's id; the stop below still acts on it */ }
  }
  for (const id of ids) {
    try {
      const refusal = await stop(id);
      if (typeof refusal === "string" && refusal.trim()) {
        env.log(`[supervisor] ${short}: the ${label} stop was refused: ${refusal.trim()}`);
        return false;
      }
    } catch (error) {
      env.log(`[supervisor] ${short}: the ${label} stop failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }
  entry.workStops += 1;
  env.log(`[supervisor] ${short}: stopped the ${label} \`${work.label}\` on the evaluator's verdict (${String(entry.workStops)}/${String(env.maxWorkStops())} work stop(s) used)${budgetSpent ? ", past the budget, allowed by Test Mode" : ""}${testStamp(env)}.`);
  return true;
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
/**
 * The armed continuation gets the reader's max wait, and nothing more.
 *
 * The arming sites park an instruction the conversation could not take, and the rule "the
 * coordinator sends on a checkpoint, never on a timer of its own" keeps it out of the middle of
 * work — with one consequence the rule did not name: a conversation that closes without ever
 * taking a prompt has no checkpoint, and the entry holding only this armed instruction is kept
 * alive by `releaseSupervisedSession` and refused by `closeClosingEntry` forever. The one timer
 * is an **expiry, not a delivery**: it never sends anything; it says the instruction found no
 * conversation able to take it, takes it back, and lets the entry close. The coordinator does
 * not interrupt work — an armed instruction whose conversation is running is a normal state the
 * checkpoints deliver, and the expiry only ever drops the armed record at its deadline.
 */
function armContinuationExpiry(
  entry: SupervisionEntry,
  env: SupervisorEnv,
  pending: NonNullable<SupervisionEntry["pendingContinuation"]>,
): void {
  entry.continuationTimer?.cancel();
  entry.continuationTimer = env.schedule(env.maxWaitMs, () => {
    entry.continuationTimer = null;
    // Identity, not truthiness: delivered, taken back, replaced by a newer arming — in every
    // case the armed moment has passed and this timer is spent. No cancel is needed at those
    // sites; a spent timer that fires reads the identity and does nothing.
    if (entry.pendingContinuation !== pending) return;
    entry.pendingContinuation = null;
    resumeWorkWatchAfterIntervention(entry, env, pending.watchTrigger);
    env.log(`[supervisor] ${shortSession(entry.host.sessionId)}: the continuation the coordinator armed reached its expiry with no conversation able to take it; it is taken back, and the conversation is the reader's.`);
    // Taking an armed instruction back is the right end for a conversation the reader closed. It is the
    // wrong end for a conversation that is still hung: an armed instruction is the evaluator's next step
    // for exactly that hang, and a hung run produces no quiet checkpoint, so dropping the instruction on
    // the expiry ended the supervision of the one conversation that needed it (measured: an evaluator's
    // BLOCKED verdict taken back at the 30-minute expiry while the worker sat in a model request for the
    // rest of the afternoon). Hand the condition back to the evaluator on the retry clock - and only for a conversation that is
    // still live here: a released wrapper is the conversation the reader took back (`releaseSupervisedSession` keeps the
    // entry for exactly the length of the armed record, and `closeClosingEntry` must be able to close it).
    if (pending.watchTrigger?.kind === "stalled" && !entry.closing && entry.host.isRunning()) {
      scheduleStallRetry(entry, pending.watchTrigger, env);
    }
    closeClosingEntry(entry);
  });
}

function resumeWorkWatchAfterIntervention(
  entry: SupervisionEntry,
  env: SupervisorEnv,
  trigger: SupervisorEvaluationTrigger | undefined,
): void {
  if (!trigger) return;
  if (trigger.kind === "background_task" && entry.backgroundTaskWatch) {
    entry.backgroundTaskWatch.escalated = false;
    entry.backgroundTaskWatch.lastProgressAt = env.now();
  }
  if (trigger.kind === "subagent_silent" && trigger.subagentSessionId) {
    const watch = entry.subagentWatches.get(trigger.subagentSessionId);
    if (watch) {
      watch.escalated = false;
      watch.lastProgressAt = env.now();
    }
  }
  // Other work sources keep their own clocks. They may have continued progressing while
  // this instruction was queued; observing again re-arms only the clocks that were paused.
  if (entry.backgroundTaskWatch) {
    noteWorkObservation(entry, env, BACKGROUND_TASK_WATCH, entry.backgroundTaskWatch.facts);
  }
  observeSubagentProgress(entry, env);
  drainQueuedEvaluations(entry, env);
}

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
  // A send resolves at prompt admission, and the user entry it creates lands in the transcript
  // milliseconds later. When that append lands late, the post-send check below answers "not in the
  // conversation" and re-arms an instruction the conversation already carries, and the next quiet
  // checkpoint hands the worker the same prompt twice — measured on worker 01a27b67: the evaluator's
  // instruction landed at 11:08:10.493 and again, byte-identical, at 11:08:20.699, the second copy 21
  // ms after the end of the run the first one woke. So a checkpoint that finds an armed instruction
  // asks the transcript **before** sending. The pending record contains the evaluator's exact prompt,
  // so a matching user entry can only be an earlier accepted send of this same record — the record is
  // consumed, not sent. A conversation that already has the prompt is never sent it a second time.
  if (host.promptAccepted?.(pending.prompt)) {
    if (entry.pendingContinuation === pending) entry.pendingContinuation = null;
    if (pending.reason === "the evaluator's instruction") {
      resumeWorkWatchAfterIntervention(entry, env, pending.watchTrigger);
    }
    env.log(`[supervisor] ${shortSession(host.sessionId)}: the instruction armed for ${pending.reason} is already in the conversation — an accepted send appended it after the transcript check, so it is not sent again.`);
    return true;
  }
  pending.sending = true;
  try {
    await host.send(pending.prompt);
    if (host.promptAccepted && !host.promptAccepted(pending.prompt)) {
      // An accepted send that appended nothing is the measured outage: the prompt went into a
      // conversation mid-birth (a stopped child's report starting the run in the same instant)
      // and was never appended. The armed record is kept, so the next quiet checkpoint sends
      // it again; the log says plainly that this send delivered nothing. When the transcript
      // answers late instead — the prompt lands after this check — the next checkpoint's
      // pre-send transcript check consumes the record, so this re-arm cannot become a duplicate.
      pending.sending = false;
      env.log(`[supervisor] ${shortSession(host.sessionId)}: the send resolved and the prompt is not in the conversation — accepted is not appended; the instruction is armed again for the next quiet checkpoint: ${pending.reason}.`);
      return false;
    }
    if (entry.pendingContinuation === pending) entry.pendingContinuation = null;
    if (pending.reason === "the evaluator's instruction") {
      resumeWorkWatchAfterIntervention(entry, env, pending.watchTrigger);
    }
    env.log(`[supervisor] ${shortSession(host.sessionId)}: the conversation accepted the instruction armed for ${pending.reason}.`);
    return true;
  } catch (error) {
    pending.sending = false;
    env.log(`[supervisor] ${shortSession(host.sessionId)}: the pending instruction was not accepted and remains queued: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

/**
 * End a stalled run on the strength of the evaluator's confirmed blocker, and arm the prompt it wrote.
 *
 * **The verdict is the authority.** On this trigger the worker's own run is what is stuck, and nothing can
 * reach it while the run lasts: a steer parks behind the tool call for the call's whole life, so the only
 * thing that can deliver the judge's instruction to that worker is the end of the run. The coordinator used
 * to demand its own proof first — `unboundedCommand`, read out of the call's arguments by
 * `lib/command-timeout.ts` — and that proof is exactly what a hung script, a request that never returns, or a
 * tool waiting on input that will never come does not give: all of them look *bounded* to the app. So the
 * judge said blocked, but the old coordinator notice path could not deliver the instruction while the run
 * remained in flight — the case the supervisor exists for.
 *
 * What keeps the kill bounded is the coordinator's own, and none of it is the judge's vocabulary: the
 * `CONTINUE` veto (a considered "this command is working" ends nothing), the requirement that the verdict
 * carry **its own next step**, the one-stop budget per conversation, a run that must still be in flight,
 * and the conversation's own grant of the stop (`canAbort`), which is where the wrapper's safety on the kill
 * lives. Every refusal is a named log sentence.
 *
 * **A refusal never swallows the verdict.** The return says whether the run was ended; on `false` the
 * caller arms the evaluator's prompt exactly as it does for a verdict that asked for no stop. The
 * explanation remains visible in the evaluator's own response.
 */
/**
 * The log's Test Mode stamp. A test's stop must never read as the supervisor's own decision: the reader who
 * pressed the switch knows, the transcript and the log are read later by someone who does not, and a run
 * that ended "because the supervisor killed it" is a fact that leaves the building wrong.
 */
function testStamp(env: SupervisorEnv): string {
  const mode = env.testMode();
  if (mode === "off") return "";
  return mode === "standin" ? " [test mode: stand-in judge]" : " [test mode: real judge, forced brief]";
}

async function stopStalledRun(
  entry: SupervisionEntry,
  env: SupervisorEnv,
  trigger: Extract<SupervisorEvaluationTrigger, { kind: "stalled" }>,
  result: Extract<SupervisorEvaluationResult, { kind: "blocked" }>,
): Promise<boolean> {
  const host = entry.host;
  const short = shortSession(host.sessionId);
  const test = env.testMode() !== "off";
  // The machine-wide kill switch is the operator's, not the conversation's: Test Mode never lifts it.
  if (env.maxAborts() <= 0) {
    env.log(`[supervisor] ${short}: the evaluator confirmed a blocker and the coordinator's stop is switched off (PI_WEB_SUPERVISOR_MAX_ABORTS=0); nothing is ended.`);
    return false;
  }
  const budgetSpent = entry.supervisorAborts >= env.maxAborts();
  if (budgetSpent && !(test && env.testOverrideRefusals())) {
    env.log(`[supervisor] ${short}: the coordinator's stop budget is used (${String(entry.supervisorAborts)}/${String(env.maxAborts())}); the run is the reader's to stop.`);
    return false;
  }
  if (!host.isRunning()) {
    // The run ended while the evaluator was reading it. There is nothing to end, and the worker's own
    // next state decides what happens; a stop of a finished run would only recall the reader's queue.
    env.log(`[supervisor] ${short}: the evaluator confirmed a blocker and the run has already ended; nothing is ended (${stopGates(entry, env, host)}).`);
    return false;
  }
  if (trigger.runEnds !== undefined && (entry.runEnds ?? 0) !== trigger.runEnds) {
    // A run ended between the stall and this verdict, and the conversation is running again: the run
    // in flight is a **replacement** — the reader's next prompt, a report run, a woken task — and its
    // only shared property with the stalled one is that it runs. Ending it is ending a run this
    // trigger never observed; the evaluator read the silence it was given, not this work. A *negative*
    // count is a re-opened entry (its count starts over), which moved past the stall the same way.
    const endedSinceStall = (entry.runEnds ?? 0) - trigger.runEnds;
    env.log(`[supervisor] ${short}: the evaluator confirmed a blocker, and the stalled run is over — the conversation is in a replacement run now (${String(endedSinceStall)} run end(s) counted since the stall${endedSinceStall < 0 ? ", on a re-opened entry" : ""}); nothing is ended.`);
    return false;
  }
  if (!canAbort(host)) {
    // Every reason this fires is a wiring fact, so the sentence names the state: a host that grants
    // `canAbort` without `abort`, a wrapper that has stopped running, a run that is no longer killable.
    // "The coordinator didn't come out" is answered here.
    env.log(`[supervisor] ${short}: the evaluator confirmed a blocker and this conversation grants no stop; nothing is ended (${stopGates(entry, env, host)}).`);
    return false;
  }
  const nextAbortCount = entry.supervisorAborts + 1;
  entry.pendingContinuation = {
    prompt: buildStallStopContinuation(result, trigger),
    reason: "the evaluator's instruction",
    at: env.now(),
    claimed: false,
  };
  armContinuationExpiry(entry, env, entry.pendingContinuation);
  env.log(`[supervisor] ${short}: ending the run — ${describeHeldCall(trigger)} went quiet past the reader's threshold and the evaluator confirmed the worker is blocked with a next step of its own (${String(nextAbortCount)}/${String(env.maxAborts())} stop(s) used)${budgetSpent ? ", past the budget, allowed by Test Mode" : ""}${testStamp(env)}.`);
  try {
    // Called directly, never optional-chained: `canAbort` has already proved `abort` exists, and a host
    // that lies about it must fail into the catch below, not vanish.
    await host.abort!(`${describeHeldCall(trigger)} went quiet past the supervisor's threshold; the evaluator confirmed the worker is blocked and the supervisor ended the run`);
  } catch (error) {
    entry.pendingContinuation = null;
    env.log(`[supervisor] ${short}: the coordinator's stop failed: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
  entry.supervisorAborts = nextAbortCount;
  // The wrapper's own run-end and quiet reports are the checkpoints that deliver the instruction. Tried
  // here as well because a run that was never really in flight can settle before either report arrives.
  await deliverPendingContinuation(entry, env, "the coordinator ended the run");
  return true;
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
  // Every checkpoint re-reads the subagent run tables. A report lands at exactly one of these moments (the
  // turn it starts, or the quiet one that follows), and a watch left armed for a child that has delivered is
  // an evaluator opened over a conversation that is waiting on nothing.
  observeSubagentProgress(entry, env);
  // A continuation armed by the coordinator's stop is what this checkpoint owes first. It is a fact about
  // a run that has already been ended, so it never waits behind the check another run is owed, and it is
  // released by exactly the checkpoints that mean "this conversation can take a prompt".
  //
  // It also **owns** the checkpoint when it sends. `host.send` marks the wrapper running only once prompt
  // admission resolves, so a fire-and-forget continuation left the owed path's synchronous `canSend`
  // re-read below seeing an idle conversation: both prompts were admitted at one checkpoint (the second
  // lands in the SDK's follow-up queue) and the attempt counter burns a number for a prompt the reader
  // never read. When the continuation is accepted, the owed check waits for the next checkpoint — the
  // run that continuation starts is the next checkpoint.
  if (entry.pendingContinuation && !entry.pendingContinuation.sending) {
    void deliverPendingContinuation(entry, env, why).then((sent) => {
      if (!sent) evaluateSupervisionOwed(entry, env, why, workInFlight);
    });
    return;
  }
  evaluateSupervisionOwed(entry, env, why, workInFlight);
}

function evaluateSupervisionOwed(
  entry: SupervisionEntry,
  env: SupervisorEnv,
  why?: string,
  workInFlight = false,
): void {
  const owed = entry.owed;
  if (!owed) return;
  if (entry.followUpSending) return;
  if (!env.enabled()) return;
  const host = entry.host;
  if (!supervisorOn(host)) {
    finishSupervision(entry, env, "the supervisor is off for this conversation");
    return;
  }
  // The marker is judged on the text the ended run itself wrote (pinned at the run's end); a
  // host with no pinned text — a switch flipped onto an old reply, a check inherited across a
  // reopen — is judged on the newest reply, which is the only text that episode can mean.
  const text = owed.text ?? readAssistantText(host);
  if (supervisorMarker(owed.outcome, text)) {
    // The marker is consumed by this checkpoint, so no later checkpoint judges the same reply twice.
    entry.owed = null;
    cancelWorkWait(entry);
    const decision = decideSupervision(host.sessionId, owed.outcome, text, env.maxAttempts(), owed.providerError);
    if (decision.kind === "complete") {
      host.acknowledgeLongRunningCommands?.(entry.learningBatchIds);
      entry.learningBatchIds = [];
      entry.evaluatorAttempts = 0;
      cancelBlockedWait(entry);
      env.log(`[supervisor] ${shortSession(host.sessionId)} reported verified completion.`);
    } else if (decision.kind === "blocked") {
      scheduleBlockedEscalation(entry, env);
    }
    return;
  }
  if (env.now() - owed.at >= env.maxWaitMs) {
    finishSupervision(entry, env, "the wait for the conversation to finish ran out");
    return;
  }
  // A quiet/work frame can arrive during the configured delay. It must not restart that delay; the
  // timer already owns the next decision unless the check has become ready.
  if (!owed.ready && entry.timer) return;
  if (workInFlight || conversationAtWork(host)) {
    // The same checkpoint that defers the check is where the reader's work thresholds get their facts: the
    // conversation is at work, so the work is what a threshold can be armed against.
    armWorkWatches(entry, env);
    if (why) {
      env.log(workInFlight
        ? `[supervisor] ${shortSession(host.sessionId)} started background work, the check waits for it.`
        : `[supervisor] ${shortSession(host.sessionId)} is at work (${String(backgroundTasksRunning(host))} background task(s), subagents ${subagentsRunning(host) ? "running" : "quiet"}) after ${why}, the check stays owed.`);
    }
    // Work completion/progress events are the checkpoints that can make this check actionable. A
    // recurring five-second retry cannot change whether the task or child is still running; it only
    // repeats the same log line. Keep one deadline for the whole owed episode instead. Its callback
    // re-enters the normal decision path, where the maximum-wait gate expires the check if work remains.
    if (!entry.workWaitTimer) {
      const timerRef: { current: SupervisorTimer | null } = { current: null };
      const remaining = Math.max(1, env.maxWaitMs - Math.max(0, env.now() - owed.at));
      const timer = env.schedule(remaining, () => {
        if (entry.workWaitTimer !== timerRef.current || entry.owed !== owed) return;
        entry.workWaitTimer = null;
        const live = supervisionStore().sessions.get(host.sessionId) ?? entry;
        if (live.owed !== owed) return;
        evaluateSupervision(live, env, "the maximum wait for active work elapsed", workInFlight);
      });
      timerRef.current = timer;
      entry.workWaitTimer = timer;
    }
    return;
  }
  // The work settled before its safety deadline. Completion is event-driven from here; cancel the
  // deadline so the ordinary follow-up delay (or immediate ready check) can proceed.
  cancelWorkWait(entry);
  // Once the configured delay has elapsed, a quiet event can deliver the check immediately. If the
  // wrapper cannot accept it, wait for its lifecycle checkpoint and retain one max-wait safety timer.
  if (!canSend(host)) {
    const reason = sendBlockReason(host);
    let blockedOwed = owed;
    if (owed.blockedReason !== reason) {
      env.log(`[supervisor] ${shortSession(host.sessionId)} cannot take a prompt (${reason}) after ${why ?? "a supervision checkpoint"}; the check stays owed until the conversation becomes quiet or reopens.`);
      blockedOwed = { ...owed, blockedReason: reason };
      entry.owed = blockedOwed;
    }
    if (owed.ready) {
      // A live run (including one parked on an extension dialog) owns its own completion/input
      // lifecycle. Its settle/quiet callback is the next delivery checkpoint; polling every five
      // seconds cannot make it idle. A released wrapper is likewise event-driven: try revival once,
      // then let registerSupervisedHost reclaim the owed check. Keep one bounded expiry timer as a
      // safety net for a lifecycle event that never arrives, not a recurring retry loop.
      if (entry.closing
        && host.revive
        && host.internalRole !== "supervisor-evaluator"
        && !entry.reviveInFlight
        && !owed.reviveAttempted) {
        reviveClosedConversation(entry, env, blockedOwed);
      }
      const remaining = Math.max(1, env.maxWaitMs - Math.max(0, env.now() - owed.at));
      scheduleSupervisorFollowUp(entry, owed.outcome, owed.attempt ?? 1, env, remaining);
    } else {
      const decision = decideSupervision(host.sessionId, owed.outcome, text, env.maxAttempts(), owed.providerError);
      if (decision.kind === "continue") {
        entry.owed = { ...blockedOwed, attempt: decision.attempt };
        scheduleSupervisorFollowUp(entry, owed.outcome, decision.attempt, env);
      } else {
        entry.owed = null;
        if (decision.kind === "exhausted") env.log(`[supervisor] ${shortSession(host.sessionId)} reached the recovery limit (${String(decision.attempts)}).`);
        if (decision.kind === "skip" && decision.providerRefusal) env.log(`[supervisor] ${shortSession(host.sessionId)}: the model/provider refused the request and pi's retry rule calls the failure terminal; recovery prompts would meet the same refusal, the check is dropped.`);
      }
    }
    return;
  }
  if (owed.ready) {
    deliverSupervisorFollowUp(entry, env, owed);
    return;
  }
  entry.owed = null;
  const decision = decideSupervision(host.sessionId, owed.outcome, text, env.maxAttempts(), owed.providerError);
  if (decision.kind === "continue") {
    scheduleSupervisorFollowUp(entry, owed.outcome, decision.attempt, env);
    return;
  }
  if (decision.kind === "exhausted") env.log(`[supervisor] ${shortSession(host.sessionId)} reached the recovery limit (${String(decision.attempts)}).`);
  if (decision.kind === "skip" && decision.providerRefusal) env.log(`[supervisor] ${shortSession(host.sessionId)}: the model/provider refused the request and pi's retry rule calls the failure terminal; recovery prompts would meet the same refusal, the check is dropped.`);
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
  const generation = ++entry.blockedGeneration;
  if (env.blockedWaitMs <= 0) {
    env.log(`[supervisor] ${shortSession(host.sessionId)} is blocked; automatic evaluator assistance is disabled (blockedWaitMs=0).`);
    return;
  }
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
 * One reader's work watch: the facts of the last observation, the silence of the work, and the timer that
 * falls due at the reader's threshold.
 *
 * The shape is shared by the two work thresholds of Settings › Supervisor — "No progress during a Background
 * Task" and "No report from a Subagent". Both measure the same thing: a conversation waiting on work it
 * cannot see inside, whose only progress evidence is the work's own state changing. Both must therefore
 * behave the same way about it — the clock restarts when the work moves, the threshold crossing opens
 * **one** evaluator, and the work settling takes the watch away.
 */
interface SupervisorWorkWatch<Facts> {
  /** When the work last showed evidence of moving; every silence is measured from here. */
  lastProgressAt: number;
  /** The signature of the observation that last moved. The same signature is the same silence, longer. */
  signature: string;
  /** What the last observation carried — the facts an escalation names to the evaluator. */
  facts: Facts | null;
  /** True once this silence has crossed the threshold: one evaluator per silence, never one per tick. */
  escalated: boolean;
  observationSequence?: number;
  timer: SupervisorTimer | null;
}

/** One work source: the subject of one threshold, in the coordinator's own terms. */
interface WorkWatchSource<Facts> {
  key: "backgroundTaskWatch" | "subagentWatch";
  get: (entry: SupervisionEntry) => SupervisorWorkWatch<Facts> | null;
  set: (entry: SupervisionEntry, watch: SupervisorWorkWatch<Facts> | null) => void;
  /** The reader's threshold for this source. `0`: the reader asked to be left alone. */
  threshold: (env: SupervisorEnv) => number;
  /**
   * The work as it is now. `null` means the host grants no read: the last observation stands, because a
   * conversation that cannot be asked is not a conversation whose work has settled.
   */
  read: (host: SupervisorHost) => Facts | null | Promise<Facts | null>;
  /** What an observation means as progress. Equal signatures are the same work, waiting longer. */
  signature: (facts: Facts) => string;
  /** False when the conversation is waiting on nothing. */
  outstanding: (facts: Facts) => boolean;
  /** The log sentence naming what the threshold saw, so "why did an evaluator open?" is answerable. */
  describe: (facts: Facts, noProgressMs: number) => string;
  /** The brief handed to the evaluator. */
  trigger: (facts: Facts, noProgressMs: number) => SupervisorEvaluationTrigger;
}

/** The signature of a background-task observation: the tasks running, and how much they have written. */
export function backgroundTaskProgressSignature(facts: SupervisorBackgroundTaskFacts): string {
  const ids = facts.taskIds.filter((id) => typeof id === "string" && id.length > 0).slice().sort().join(",");
  const bytes = Number.isFinite(facts.bytesWritten) ? Math.max(0, Math.floor(facts.bytesWritten)) : 0;
  return `${ids}|${String(bytes)}|${facts.running > 0 ? "running" : "idle"}`;
}

function cancelWorkWatch(entry: SupervisionEntry, key: "backgroundTaskWatch" | "subagentWatch"): void {
  const watch = key === "backgroundTaskWatch" ? entry.backgroundTaskWatch : entry.subagentWatch;
  if (key === "backgroundTaskWatch") entry.backgroundTaskReadSequence = (entry.backgroundTaskReadSequence ?? 0) + 1;
  watch?.timer?.cancel();
  if (key === "backgroundTaskWatch") entry.backgroundTaskWatch = null;
  else entry.subagentWatch = null;
}

function cancelWorkWatches(entry: SupervisionEntry): void {
  cancelWorkWatch(entry, "backgroundTaskWatch");
  cancelWorkWatch(entry, "subagentWatch");
  for (const watch of entry.subagentWatches?.values() ?? []) watch.timer?.cancel();
  entry.subagentWatches?.clear();
}

/**
 * The background-task watch: the reader's "No progress during a Background Task" threshold.
 *
 * A background task is work the conversation handed to the extension's task manager, and the app's only
 * evidence that it is moving is the registry's own state: which tasks are running and how many bytes of
 * output they have written. That is what the signature carries, and it is why a twenty-minute build that
 * keeps publishing costs nothing while a task that wrote nothing for the whole window does.
 *
 * The trigger is **never** a coordinator stop: the task is not the worker's run, and the coordinator has no
 * business ending a build the reader asked for. What the verdict can do is reach the worker through the
 * evaluator's prompt — which tells a worker parked behind a silent task to read its log, stop it, or re-run
 * it with a bound.
 */
const BACKGROUND_TASK_WATCH: WorkWatchSource<SupervisorBackgroundTaskFacts> = {
  key: "backgroundTaskWatch",
  get: (entry) => entry.backgroundTaskWatch,
  set: (entry, watch) => { entry.backgroundTaskWatch = watch; },
  threshold: (env) => env.backgroundTaskNoProgressMs,
  read: (host) => host.backgroundTaskProgress?.() ?? null,
  signature: backgroundTaskProgressSignature,
  outstanding: (facts) => facts.running > 0,
  describe: (facts, noProgressMs) => {
    const name = facts.task?.name || facts.task?.command || facts.task?.id || "a task";
    const bound = facts.task?.timeoutSeconds ? `a ${String(facts.task.timeoutSeconds)}s timeout` : "no timeout of its own";
    return `${String(Math.round(noProgressMs / 1000))}s with no progress from the background task \`${name}\` (${bound}); opening the evaluator.`;
  },
  trigger: (facts, noProgressMs) => ({
    kind: "background_task",
    taskId: facts.task?.id ?? null,
    taskName: facts.task?.name ?? null,
    command: facts.task?.command ?? null,
    status: facts.task?.status ?? "running",
    isAgent: facts.task?.isAgent === true,
    timeoutSeconds: facts.task?.timeoutSeconds ?? null,
    bytesWritten: facts.bytesWritten,
    runningMs: facts.oldestStartAt === null ? noProgressMs : Math.max(noProgressMs, facts.observedAt - facts.oldestStartAt),
    noProgressMs,
    runningTasks: facts.running,
  }),
};

/**
 * The subagent watch: the reader's "No report from a Subagent" threshold.
 *
 * The clock runs from the child's dispatch to the report reaching the worker, and it keeps running past the
 * child's own end: a run whose result the parent has not taken is a worker waiting on a report that already
 * exists — the case `phase: "report_pending"` names, and the one where the instruction that helps is usually
 * "read the result and finish the task". The run tables `hasUnsettledSubagentRun()` reads are the source, so
 * a nested chain is watched through its parents exactly as the supervision deferral already counts it.
 */
/** Remove queued escalations whose watched work has settled or materially changed. */
function discardQueuedWorkEvaluation(entry: SupervisionEntry, source: "backgroundTaskWatch" | "subagentWatch"): void {
  const kind = source === "backgroundTaskWatch" ? "background_task" : "subagent_silent";
  const before = entry.pendingEvaluations.length;
  entry.pendingEvaluations = entry.pendingEvaluations.filter((trigger) => trigger.kind !== kind);
  if (entry.pendingEvaluations.length !== before) {
    console.info(`[supervisor] ${shortSession(entry.host.sessionId)}: discarded an obsolete queued ${kind} escalation because its work changed or settled.`);
  }
}

/**
 * One observation of the work a conversation is waiting on, and the timer it owns.
 *
 * The order is the whole rule:
 *
 *  1. **The work settled, the reader set the threshold to 0, or the conversation is unsupervised**: the watch
 *     is over and its timer goes with it. A timer left armed for work that ended is an evaluator opened for a
 *     conversation waiting on nothing — the report "the evaluator came out for no reason".
 *  2. **The work moved** (a new task, more output, a child settled): the clock restarts and the one-shot is
 *     armed again. A task that keeps publishing is working, however long it takes; the reader's threshold is a
 *     rule about *silence*, not about duration.
 *  3. **Already past the threshold**: escalate at once. A frame that reports a task four hundred seconds old
 *     on first sight must not wait for a timer to notice it.
 *  4. **Not yet**: arm the timer for what is left, floored at `WORK_WATCH_MIN_TICK_MS` so a one-second
 *     threshold is a threshold and not a poll loop.
 *
 * An escalation is one-shot per silence (`escalated`): unchanged work opens one evaluator, and only new
 * evidence of movement asks again.
 */
function noteWorkObservation<Facts>(
  entry: SupervisionEntry,
  env: SupervisorEnv,
  source: WorkWatchSource<Facts>,
  facts: Facts | null,
): void {
  const short = shortSession(entry.host.sessionId);
  const label = source.key === "backgroundTaskWatch" ? "background-task" : "subagent";
  const watch = source.get(entry);
  const thresholdMs = source.threshold(env);
  const settled = facts === null || !source.outstanding(facts);
  if (settled || thresholdMs <= 0 || !env.enabled() || !supervisorOn(entry.host)) {
    discardQueuedWorkEvaluation(entry, source.key);
    if (watch?.timer) {
      const why = settled ? "the work settled" : thresholdMs <= 0 ? "the threshold is 0" : "supervision is off";
      env.log(`[supervisor] ${short}: the ${label} watch is taken back: ${why}.`);
    }
    watch?.timer?.cancel();
    source.set(entry, null);
    return;
  }
  const signature = source.signature(facts);
  const current: SupervisorWorkWatch<Facts> = watch ?? {
    lastProgressAt: env.now(),
    signature,
    facts,
    escalated: false,
    observationSequence: 0,
    timer: null,
  };
  current.observationSequence = (current.observationSequence ?? 0) + 1;
  if (signature !== current.signature) {
    discardQueuedWorkEvaluation(entry, source.key);
    current.signature = signature;
    current.lastProgressAt = env.now();
    current.escalated = false;
    current.timer?.cancel();
    current.timer = null;
  }
  current.facts = facts;
  source.set(entry, current);
  if (entry.pendingContinuation?.reason === "the evaluator's instruction") {
    current.timer?.cancel();
    current.timer = null;
    return;
  }
  if (current.escalated) return;
  const silenceMs = Math.max(0, env.now() - current.lastProgressAt);
  if (silenceMs >= thresholdMs) {
    escalateWorkWatch(entry, env, source, facts, silenceMs);
    return;
  }
  current.timer?.cancel();
  current.timer = null;
  const timerRef: { current: SupervisorTimer | null } = { current: null };
  const timer = env.schedule(Math.max(env.workWatchMinTickMs, thresholdMs - silenceMs), () => {
    if (source.get(entry) !== current || current.timer !== timerRef.current) return;
    current.timer = null;
    void recheckWorkWatch(entry, env, source);
  });
  timerRef.current = timer;
  current.timer = timer;
}

/**
 * The tick of a work watch: read the work as it is now and hand the observation to the same rules.
 *
 * Reading is the point. A background task that keeps writing publishes nothing the app can see, so a timer
 * that only re-checked its own arithmetic would escalate a build that is working — the one accusation the
 * reader's threshold must never become. A `null` read is not "settled": a host that cannot be asked keeps the
 * last observation, and that silence keeps growing.
 */
async function recheckWorkWatch<Facts>(
  entry: SupervisionEntry,
  env: SupervisorEnv,
  source: WorkWatchSource<Facts>,
): Promise<void> {
  const watch = source.get(entry);
  if (!watch) return;
  const observationSequence = watch.observationSequence ?? 0;
  const sessionId = entry.host.sessionId;
  const backgroundReadSequence = source.key === "backgroundTaskWatch"
    ? (entry.backgroundTaskReadSequence = (entry.backgroundTaskReadSequence ?? 0) + 1)
    : null;
  const short = shortSession(sessionId);
  // The entry this tick acts on, by session id: the wrapper a watch was armed for can be released and
  // reopened while the work keeps running, and what a conversation is waiting on is its own business.
  let facts: Facts | null = null;
  try {
    facts = await Promise.resolve(source.read(entry.host));
  } catch (error) {
    env.log(`[supervisor] ${short}: the ${source.key === "backgroundTaskWatch" ? "background-task" : "subagent"} watch could not read the work: ${error instanceof Error ? error.message : String(error)}`);
  }
  const live = supervisionStore().sessions.get(sessionId) ?? entry;
  const current = source.get(live);
  if (current !== watch || (current.observationSequence ?? 0) !== observationSequence) return;
  if (backgroundReadSequence !== null && live.backgroundTaskReadSequence !== backgroundReadSequence) return;
  noteWorkObservation(live, env, source, facts ?? watch.facts);
}

/** Open the evaluator for a work threshold, once for this silence, saying in the log what was seen. */
function escalateWorkWatch<Facts>(
  entry: SupervisionEntry,
  env: SupervisorEnv,
  source: WorkWatchSource<Facts>,
  facts: Facts,
  noProgressMs: number,
): void {
  const watch = source.get(entry);
  if (watch) {
    watch.escalated = true;
    watch.timer?.cancel();
    watch.timer = null;
  }
  env.log(`[supervisor] ${shortSession(entry.host.sessionId)}: ${source.describe(facts, noProgressMs)}`);
  runSupervisorEvaluator(entry, source.trigger(facts, noProgressMs), env);
}

/**
 * Ask the work watches for their facts: at a run's end, a quiet moment, a registration.
 *
 * A threshold has to be armed while the work is outstanding, and no frame arrives for work that keeps doing
 * nothing — so the coordinator arms it at the checkpoints it already has and lets the timer take it from
 * there. The background read is a leased round-trip into the session's extension runtime, so it is awaited
 * and re-resolved by session id: the wrapper it started on can be gone by the answer, and a verdict belongs
 * to the conversation, not to a wrapper the memory valve already released.
 */
function armWorkWatches(entry: SupervisionEntry, env: SupervisorEnv): void {
  const sessionId = entry.host.sessionId;
  if (env.backgroundTaskNoProgressMs > 0 && entry.host.backgroundTaskProgress) {
    const readSequence = entry.backgroundTaskReadSequence = (entry.backgroundTaskReadSequence ?? 0) + 1;
    void Promise.resolve(entry.host.backgroundTaskProgress())
      .then((facts) => {
        const live = supervisionStore().sessions.get(sessionId) ?? entry;
        if (live.backgroundTaskReadSequence !== readSequence) return;
        noteWorkObservation(live, env, BACKGROUND_TASK_WATCH, facts ?? null);
      })
      .catch((error: unknown) => env.log(`[supervisor] ${shortSession(sessionId)}: the background-task watch could not read the task manager: ${error instanceof Error ? error.message : String(error)}`));
  }
  if (env.subagentNoReportMs > 0 && entry.host.subagentProgress) {
    observeSubagentProgress(entry, env);
  }
}

/**
 * The task manager reported what this conversation's background work looks like.
 *
 * `lib/background-tasks/bridges.ts` is the caller: it owns the leased task client, and the extension is the
 * only source of task state. A conversation the coordinator does not supervise is not watched, and a
 * `running: 0` report takes the watch away — the frame that says nothing is running is the frame that says
 * nothing is being waited on.
 */
export function noteSupervisedBackgroundTaskProgress(
  sessionId: string,
  facts: SupervisorBackgroundTaskFacts,
  overrides: SupervisorEnvOverrides = {},
): void {
  const entry = supervisionStore().sessions.get(sessionId);
  if (!entry) return;
  entry.backgroundTaskReadSequence = (entry.backgroundTaskReadSequence ?? 0) + 1;
  noteWorkObservation(entry, resolveSupervisorEnv(overrides), BACKGROUND_TASK_WATCH, facts);
}

/**
 * A subagent run of this conversation started, settled, or its report reached the worker.
 *
 * The facts are read from the run tables, so any caller that knows only that something changed (a run's end,
 * a quiet moment, the subagent runtime's own report) asks the same question and gets the same answer.
 */
export function noteSupervisedSubagentProgress(
  sessionId: string,
  overrides: SupervisorEnvOverrides = {},
): void {
  const entry = supervisionStore().sessions.get(sessionId);
  if (!entry) return;
  observeSubagentProgress(entry, resolveSupervisorEnv(overrides));
}

/**
 * Read the subagent run tables and apply the reader's threshold.
 *
 * Every supervision checkpoint asks, because the checkpoint that reports the conversation quiet is also the
 * checkpoint at which a report has landed: the watch has to be taken back at the moment nothing is
 * outstanding, not left to fire on a child that already delivered.
 */
function observeSubagentProgress(entry: SupervisionEntry, env: SupervisorEnv): void {
  let facts: SupervisorSubagentFacts | null;
  try {
    facts = entry.host.subagentProgress?.() ?? null;
  } catch {
    // An unavailable run-table read is not evidence that a child settled.
    facts = entry.subagentWatch?.facts ?? null;
  }
  const rows = facts?.runs ?? (facts?.pending && facts.subagentSessionId ? [{
    subagentSessionId: facts.subagentSessionId,
    startAt: facts.oldestStartAt,
    waitingMs: facts.oldestStartAt === null ? null : Math.max(0, facts.observedAt - facts.oldestStartAt),
    reportPending: facts.reportPending,
    profile: facts.profile,
    description: facts.description,
  }] : []);
  const activeIds = new Set(rows.map((row) => row.subagentSessionId));
  for (const [id, watch] of entry.subagentWatches) {
    if (activeIds.has(id)) continue;
    watch.timer?.cancel();
    entry.subagentWatches.delete(id);
    entry.pendingEvaluations = entry.pendingEvaluations.filter(
      (trigger) => trigger.kind !== "subagent_silent" || trigger.subagentSessionId !== id,
    );
  }
  if (!facts || rows.length === 0 || env.subagentNoReportMs <= 0 || !env.enabled() || !supervisorOn(entry.host)) {
    for (const watch of entry.subagentWatches.values()) watch.timer?.cancel();
    entry.subagentWatches.clear();
    entry.subagentWatch = null;
    return;
  }
  for (const row of rows) {
    const id = row.subagentSessionId;
    const signature = `${id}:${String(row.startAt ?? "unknown")}:${row.reportPending ? "report" : "running"}`;
    let watch = entry.subagentWatches.get(id);
    if (!watch) {
      watch = {
        // The first observation is the dispatch checkpoint in the live runtime. Keep a
        // process-local clock per child rather than deriving all children from the oldest run.
        lastProgressAt: env.now(),
        signature,
        facts: row,
        escalated: false,
        timer: null,
      };
      entry.subagentWatches.set(id, watch);
    } else if (watch.signature !== signature) {
      watch.timer?.cancel();
      watch.signature = signature;
      watch.lastProgressAt = env.now();
      watch.escalated = false;
      watch.timer = null;
    }
    watch.facts = row;
    if (entry.pendingContinuation?.reason === "the evaluator's instruction") {
      watch.timer?.cancel();
      watch.timer = null;
      continue;
    }
    if (watch.escalated) continue;
    const silenceMs = Math.max(0, env.now() - watch.lastProgressAt);
    if (silenceMs >= env.subagentNoReportMs) {
      watch.escalated = true;
      watch.timer?.cancel();
      watch.timer = null;
      env.log(`[supervisor] ${shortSession(entry.host.sessionId)}: ${Math.round(silenceMs / 1000)}s with no report from subagent \`${row.profile || row.description || id.slice(0, 8)}\` (${row.reportPending ? "report pending" : "still running"}); opening its independent evaluator check.`);
      runSupervisorEvaluator(entry, {
        kind: "subagent_silent",
        subagentSessionId: id,
        profile: row.profile,
        description: row.description,
        phase: row.reportPending ? "report_pending" : "running",
        waitingMs: row.waitingMs || silenceMs,
        pendingRuns: rows.length,
      }, env);
      continue;
    }
    watch.timer?.cancel();
    const timerRef: { current: SupervisorTimer | null } = { current: null };
    const timer = env.schedule(Math.max(env.workWatchMinTickMs, env.subagentNoReportMs - silenceMs), () => {
      if (entry.subagentWatches.get(id) !== watch || watch!.timer !== timerRef.current) return;
      watch!.timer = null;
      observeSubagentProgress(entry, env);
    });
    timerRef.current = timer;
    watch.timer = timer;
  }
  // Preserve the aggregate snapshot consumed by the existing diagnostics/UI while the actual clocks
  // above remain independent for every child.
  const oldest = [...entry.subagentWatches.values()].sort((left, right) => left.lastProgressAt - right.lastProgressAt)[0];
  entry.subagentWatch = oldest ? {
    lastProgressAt: oldest.lastProgressAt,
    signature: facts.signature,
    facts,
    escalated: [...entry.subagentWatches.values()].every((watch) => watch.escalated),
    timer: oldest.timer,
  } : null;
}

/** The task manager went away with this conversation's bridge: its watch goes with it. */
export function clearSupervisedBackgroundTaskWatch(sessionId: string): void {
  const entry = supervisionStore().sessions.get(sessionId);
  if (!entry) return;
  discardQueuedWorkEvaluation(entry, "backgroundTaskWatch");
  cancelWorkWatch(entry, "backgroundTaskWatch");
}

/**
 * A running worker has exceeded the existing liveness notice threshold. The liveness watchdog
 * already distinguishes silent model/MCP waits from tools and commands; the evaluator gets that
 * phase information and decides what the worker should do next.
 *
 * This is the only trigger that can end the worker's **own run**: the run is in flight, and while it
 * lasts nothing can reach the worker — a steer parks behind the call that holds it. `stopStalledRun` is
 * where that decision is made and gated, and its authority is the evaluator's confirmed blocker carrying
 * its own next step. The two work thresholds end the work they watch (a task, a child), never this run.
 *
 * The verdict arrives only at the end of the evaluator's own run (`lib/supervisor-evaluator-run.ts`), so
 * every branch below reads an answer that was really written. That is what makes `kind: "none"` mean what
 * it says: an escalation whose evaluation failed, timed out, or printed nothing is a non-event — nothing is
 * sent, nothing is ended — and never a blocker wearing the coordinator's advice.
 */
/** Whether an asynchronous stalled evaluation still belongs to the worker's current run. */
export function isSupervisedStallCurrent(sessionId: string, runEnds?: number): boolean {
  const entry = supervisionStore().sessions.get(sessionId);
  if (!entry || (runEnds !== undefined && runEnds !== (entry.runEnds ?? 0))) return false;
  try {
    return entry.host.isRunning();
  } catch {
    return false;
  }
}

export function noteSupervisedStall(
  sessionId: string,
  details: Omit<Extract<SupervisorEvaluationTrigger, { kind: "stalled" }>, "kind">,
  overrides: SupervisorEnvOverrides = {},
): void {
  // An Agent call is the parent worker waiting for its child, not a stalled foreground tool.
  // The child's subagentNoReportMs watch owns this silence and escalates it as subagent_silent.
  // Keep this escalation silent: running a second evaluator here races the child-specific one and
  // can incorrectly judge the parent while it is doing exactly what delegation asked it to do.
  if (details.runningTool?.name === "Agent") return;

  const env = resolveSupervisorEnv(overrides);
  const entry = supervisionStore().sessions.get(sessionId);
  if (!entry || !env.enabled() || !supervisorOn(entry.host)) return;
  if (!entry.host.isRunning()) {
    env.log(`[supervisor] ${shortSession(sessionId)}: ignored a stale stalled-run notification because the worker is no longer running.`);
    return;
  }
  entry.evaluatorRunning ??= false;
  entry.evaluatorAttempts ??= 0;
  runSupervisorEvaluator(entry, { kind: "stalled", ...details, runEnds: entry.runEnds ?? 0 }, env);
}

/**
 * Run one evaluator at a time for this worker. It never contacts the worker itself. On a blocked trigger,
 * both decisions produce an actionable next instruction: CONTINUE tells the stopped worker how to proceed
 * autonomously, while BLOCKED tells it what independent work remains and which concise question to ask.
 * On a stalled trigger, CONTINUE leaves the active run alone. BLOCKED can release only a stalled run held
 * by an unbounded command, and the coordinator—not the evaluator—owns that stop.
 */
function queuedEvaluationIsCurrent(entry: SupervisionEntry, trigger: SupervisorEvaluationTrigger): boolean {
  if (trigger.kind === "background_task") return entry.backgroundTaskWatch?.escalated === true;
  if (trigger.kind === "subagent_silent") return trigger.subagentSessionId
    ? entry.subagentWatches.get(trigger.subagentSessionId)?.escalated === true
    : entry.subagentWatch?.escalated === true;
  if (trigger.kind === "stalled") {
    return entry.host.isRunning()
      && (trigger.runEnds === undefined || trigger.runEnds === (entry.runEnds ?? 0));
  }
  return true;
}

function drainQueuedEvaluations(entry: SupervisionEntry, env: SupervisorEnv): void {
  if (entry.evaluatorRunning || entry.pendingContinuation?.reason === "the evaluator's instruction") return;
  let next = entry.pendingEvaluations.shift();
  while (next && !queuedEvaluationIsCurrent(entry, next)) {
    env.log(`[supervisor] ${shortSession(entry.host.sessionId)}: discarded an obsolete queued ${next.kind} escalation before opening its evaluator.`);
    next = entry.pendingEvaluations.shift();
  }
  if (next) runSupervisorEvaluator(entry, next, env);
}

function runSupervisorEvaluator(
  entry: SupervisionEntry,
  trigger: SupervisorEvaluationTrigger,
  env: SupervisorEnv,
): void {
  if (!env.enabled() || !supervisorOn(entry.host)) return;
  if (trigger.kind === "stalled"
    && (!entry.host.isRunning()
      || (trigger.runEnds !== undefined && trigger.runEnds !== (entry.runEnds ?? 0)))) {
    env.log(`[supervisor] ${shortSession(entry.host.sessionId)}: discarded a stale stalled escalation before opening its evaluator.`);
    return;
  }
  if (entry.pendingContinuation?.reason === "the evaluator's instruction" && !entry.evaluatorRunning) {
    entry.pendingEvaluations ??= [];
    const duplicate = entry.pendingEvaluations.some((pending) => pending.kind === trigger.kind
      && (trigger.kind !== "subagent_silent"
        || (pending.kind === "subagent_silent" && pending.subagentSessionId === trigger.subagentSessionId)));
    if (!duplicate) {
      entry.pendingEvaluations.push(trigger);
      env.log(`[supervisor] ${shortSession(entry.host.sessionId)}: deferred the ${trigger.kind} escalation until the queued evaluator instruction is delivered.`);
    }
    return;
  }
  if (entry.evaluatorRunning) {
    entry.pendingEvaluations ??= [];
    const duplicate = entry.pendingEvaluations.some((pending) => pending.kind === trigger.kind
      && (trigger.kind !== "subagent_silent"
        || (pending.kind === "subagent_silent" && pending.subagentSessionId === trigger.subagentSessionId)));
    if (duplicate) {
      env.log(`[supervisor] ${shortSession(entry.host.sessionId)}: an equivalent ${trigger.kind} escalation is already queued; the duplicate was ignored.`);
    } else if (trigger.kind === "subagent_silent" || entry.pendingEvaluations.length < 8) {
      // Every child owns a separate clock and therefore a separate escalation. Never collapse
      // or refuse a due child merely because another child's evaluator is still running.
      entry.pendingEvaluations.push(trigger);
      env.log(`[supervisor] ${shortSession(entry.host.sessionId)}: an evaluator is already running; queued the ${trigger.kind} escalation.`);
    } else {
      env.log(`[supervisor] ${shortSession(entry.host.sessionId)}: evaluator queue is full; the ${trigger.kind} escalation was refused.`);
    }
    return;
  }
  const recurringWorkTrigger = trigger.kind === "background_task" || trigger.kind === "subagent_silent";
  // The escalation budget counts evaluator round-trips, and a round-trip is seconds on a hosted API. On
  // a model server the operator runs it is minutes (measured: 15m26s and 26m for one inspection of a
  // 3.9 MB transcript), so the budget is spent by the clock and the supervisor goes silent on a worker
  // that is still stuck. A conversation served locally is exempt; a hosted one keeps the budget.
  const budgetApplies = !recurringWorkTrigger && !isLocalModelHost(entry.host);
  if (budgetApplies && entry.evaluatorAttempts >= env.maxAttempts()) {
    env.log(`[supervisor] ${shortSession(entry.host.sessionId)} reached the evaluator escalation limit (${String(env.maxAttempts())}).`);
    return;
  }
  if (!recurringWorkTrigger) entry.evaluatorAttempts += 1;
  if (!recurringWorkTrigger && isLocalModelHost(entry.host) && entry.evaluatorAttempts >= env.maxAttempts()) {
    // Past the budget and still escalating: the log says why, so the runtime log never reads as a loop
    // that ignores its own limit.
    env.log(`[supervisor] ${shortSession(entry.host.sessionId)}: the conversation runs on a local model server, so the evaluator escalation limit (${String(env.maxAttempts())}) does not apply — attempt ${String(entry.evaluatorAttempts)}.`);
  }
  entry.evaluatorRunning = true;
  const evaluationGeneration = entry.evaluationGeneration;
  const host = entry.host;
  const blockedGeneration = trigger.kind === "blocked" ? entry.blockedGeneration : null;
  env.log(`[supervisor] ${shortSession(host.sessionId)}: starting evaluator (${trigger.kind}).`);

  let target: SupervisionEntry = entry;
  void Promise.resolve()
    .then(() => host.evaluate(trigger))
    .then(async (result) => {
      // Re-resolve the current entry so a reopened conversation receives the instruction through its live host.
      const current = supervisionStore().sessions.get(host.sessionId);
      const live = current ?? entry;
      if (current && current !== entry) {
        env.log(`[supervisor] ${shortSession(host.sessionId)}: its conversation was reopened during the evaluation; the verdict goes to the live conversation.`);
      }
      target = live;
      const targetHost = live.host;
      if (entry.evaluationGeneration !== evaluationGeneration) {
        env.log(`[supervisor] ${shortSession(host.sessionId)}: discarded an evaluator verdict from an expired supervision window.`);
        return;
      }
      if (blockedGeneration !== null && entry.blockedGeneration !== blockedGeneration) {
        env.log(`[supervisor] ${shortSession(host.sessionId)}: discarded a stale blocked-evaluator verdict because the reader responded.`);
        return;
      }
      if (!env.enabled() || !supervisorOn(targetHost)) {
        env.log(`[supervisor] ${shortSession(host.sessionId)}: ${env.enabled() ? "the conversation's switch is off" : "the installation's switch is off"}, so the evaluator's ${trigger.kind} verdict is not acted on.`);
        return;
      }
      // A verdict belongs to the run that opened the evaluator, not whichever run happens
      // to be active when the evaluator finishes. A user Stop or a replacement run makes it stale.
      if (trigger.kind === "stalled"
        && (!targetHost.isRunning()
          || (trigger.runEnds !== undefined && trigger.runEnds !== (live.runEnds ?? 0)))) {
        const replacementRun = targetHost.isRunning()
          && trigger.runEnds !== undefined
          && trigger.runEnds !== (live.runEnds ?? 0);
        env.log(replacementRun
          ? `[supervisor] ${shortSession(host.sessionId)}: discarded the stalled evaluator verdict because a replacement run is active; nothing is ended.`
          : `[supervisor] ${shortSession(host.sessionId)}: discarded a stalled evaluator verdict because the run it inspected is no longer current.`);
        return;
      }
      if (result.kind === "none") {
        // No verdict. The coordinator has nothing to act on and invents nothing: the worker keeps its run,
        // no prompt goes to it, and the reader's question ("the coordinator sent a prompt the evaluator
        // never wrote") is answered here in the log, with the evaluator's own session beside it. A stalled
        // run is different from every other trigger in one respect: its notice fires once per run, so a
        // no-verdict here would otherwise end supervision of a run that is still hung. Re-ask on a timer;
        // the escalation limit bounds how often.
        env.log(`[supervisor] ${shortSession(host.sessionId)}: the evaluation produced no verdict (${result.reason}); nothing is sent to the worker and nothing is ended.`);
        if (trigger.kind === "stalled" && target.host.isRunning()) scheduleStallRetry(target, trigger, env);
        return;
      }
      if (result.kind === "continue") {
        // CONTINUE is the veto, and the veto is silent: it never sends, steers, queues, stops — and
        // it writes no coordinator notice. The worker reads only its own transcript; the explanation
        // remains in the evaluator's own response and does not become worker context.
        // The verdict lives in the runtime log and in the evaluator's own session, beside the worker.
        env.log(`[supervisor] ${shortSession(host.sessionId)}: CONTINUE — no worker message or intervention was sent.`);
        return;
      }
      // **The judge's verdict is the stop's authority.** The coordinator acts on the verdict. On a stalled escalation the worker's own run is what is stuck and the reader cannot be reached
      // while it lasts — a steer parks behind the tool call for the call's whole life — so the only thing
      // that can carry the evaluator's instruction to that worker is the end of the run. A confirmed
      // blocker that wrote its own next step is therefore a stop, on every stalled run, not only on a shell
      // command the app can prove has no bound. The old gate demanded that proof and left the case the
      // supervisor exists for untouched: a hung script, a request that never returns, a tool waiting on
      // input that will never come all look bounded to the app, so the judge said blocked but the worker
      // remained stuck inside the run.
      //
      // What protects a quiet build is the evaluator's own veto, not the app's guess about the command:
      // `CONTINUE` — its considered verdict that the command is doing useful work — ends nothing. And the
      // stop needs the evaluator's words: a blocker that named no next step ends nothing, because the
      // coordinator has no sentence of its own to put in the judge's mouth and no business killing a run to
      // deliver advice nobody wrote. `intervention` stays what it always was — the judge's request, never
      // the unlock (it is a model copying a JSON shape, and a missing field must not strand a locked
      // worker). The rest of the safety is the coordinator's: the one-stop budget, a run still in flight,
      // and the conversation's own grant of the stop.
      const judgeConfirmedBlocker = result.kind === "blocked" && Boolean(result.instruction?.trim());
      const wantsStop = trigger.kind === "stalled" && judgeConfirmedBlocker;
      if (wantsStop && await stopStalledRun(live, env, trigger, result)) return;
      // `false` is a refused stop (no grant, no budget, the run ended, the wrapper rejected). The verdict is
      // still actionable, so it falls through to the armed instruction below — the same
      // path a verdict that asked for nothing takes. A refused stop that swallowed its evaluation would be
      // the report "the coordinator didn't come out", wearing the log of a stop that never happened.
      //
      // The watched work is the other half. On a work threshold the worker has no run to end, so the piece of
      // the conversation the reader's threshold called silent is the task, or the child — and the same
      // authority, the same veto and the same "the verdict is never swallowed" rule decide what happens to it.
      const work = judgeConfirmedBlocker ? stoppableWork(trigger) : null;
      if (work) await stopWatchedWork(live, env, work);
      const refusedStop = result.intervention === "stop_run";
      if (refusedStop) {
        // The evaluator asked for a stop the coordinator does not give on this trigger. Named, because the
        // reader's next question is why a worker that looked stuck kept running.
        const whyStopRefused = trigger.kind === "stalled"
          // A stop without a prompt cannot deliver anything; a stop with a prompt is subject to the coordinator's safety gates.
          ? (result.instruction?.trim()
            ? "the evaluator requested a stop, but the coordinator's stop gates did not authorize ending this run"
            : "the evaluator wrote no prompt, and the coordinator ends a stalled run only to deliver a prompt the evaluator wrote")
          // The blocked marker is a worker that stopped and asked: there is no run in flight to end.
          : trigger.kind === "blocked"
            ? "the worker stopped by itself and asked the reader, so there is no run in flight to end"
            // A work threshold watches a task or a child. The worker's run is never what it ends; the stop
            // it can reach is the watched work, and only when the verdict names the work.
            : `the ${trigger.kind} escalation watches work that is not the worker's run, so the worker's own run is never what it ends`;
        env.log(`[supervisor] ${shortSession(host.sessionId)}: the evaluator asked for the run to be ended and the coordinator keeps it: ${whyStopRefused} (verdict ${result.kind}).`);
      }
      if (blockedGeneration !== null && entry.blockedGeneration !== blockedGeneration) {
        env.log(`[supervisor] ${shortSession(host.sessionId)}: discarded a stale blocked-evaluator verdict because the reader responded before the evaluator prompt was delivered.`);
        return;
      }
      if (trigger.kind === "blocked" || result.instruction?.trim()) {
        await deliverEvaluatorInstruction(live, env, result, trigger);
      }
    })
    .catch((error: unknown) => {
      env.log(`[supervisor] ${shortSession(host.sessionId)}: evaluator failed: ${error instanceof Error ? error.message : String(error)}`);
    })
    .finally(() => {
      // The running slot is cleared on **this** evaluation's entry, never on the
      // conversation-resolved target: a reopened conversation starts its own evaluation, and
      // an older verdict landing now would clear the new entry's flag mid-flight and admit a
      // second evaluator over the one evaluator session. The queue pops stay aimed at the
      // target: a queue left on a released entry has no other drain, and if the target is
      // already evaluating, `runSupervisorEvaluator`'s own gate puts the trigger back in its
      // queue — the hand-off cannot bypass the one-at-a-time invariant.
      entry.evaluatorRunning = false;
      // A work threshold is a recurring watchdog, not a one-shot alert. Once the evaluator has
      // finished (and any BLOCKED instruction has either been delivered or left queued), begin
      // a fresh silence window. A queued instruction owns the next checkpoint; do not evaluate
      // the same unresolved condition repeatedly while it is waiting to be delivered.
      if (!target.pendingContinuation || target.pendingContinuation.reason !== "the evaluator's instruction") {
        if (trigger.kind === "background_task" && target.backgroundTaskWatch) {
          target.backgroundTaskWatch.escalated = false;
          target.backgroundTaskWatch.lastProgressAt = env.now();
          noteWorkObservation(target, env, BACKGROUND_TASK_WATCH, target.backgroundTaskWatch.facts);
        } else if (trigger.kind === "subagent_silent" && trigger.subagentSessionId) {
          const childWatch = target.subagentWatches.get(trigger.subagentSessionId);
          if (childWatch) {
            childWatch.escalated = false;
            childWatch.lastProgressAt = env.now();
            observeSubagentProgress(target, env);
          }
        }
      }
      if (target.pendingContinuation?.reason !== "the evaluator's instruction") {
        let next = entry.pendingEvaluations.shift() ?? target.pendingEvaluations.shift();
        while (next && !queuedEvaluationIsCurrent(target, next)) {
          env.log(`[supervisor] ${shortSession(host.sessionId)}: discarded an obsolete queued ${next.kind} escalation before opening its evaluator.`);
          next = entry.pendingEvaluations.shift() ?? target.pendingEvaluations.shift();
        }
        if (next) runSupervisorEvaluator(target, next, env);
      }
      closeClosingEntry(entry);
      closeClosingEntry(target);
    });
}

/**
 * The evaluator's prompt is the complete worker-facing continuation. Its explanation stays in
 * the evaluator's own response and is never copied into the worker conversation.
 */
export function buildEvaluatorContinuation(
  result: Extract<SupervisorEvaluationResult, { kind: "blocked" }>,
): string {
  return result.instruction?.trim() ?? "";
}

/**
 * Send the evaluator's own instruction to the worker, at the moment the conversation can take it.
 *
 * The reader can inspect the evaluator's own response for its reasoning; the worker receives only the
 * evaluator's next step. A verdict with no prompt sends nothing — the coordinator does not invent one.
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
  trigger?: SupervisorEvaluationTrigger,
): Promise<void> {
  const short = shortSession(entry.host.sessionId);
  const instruction = result.instruction?.trim();
  if (!instruction) {
    env.log(`[supervisor] ${short}: the evaluator wrote no prompt, so the worker is sent nothing.`);
    return;
  }
  entry.pendingContinuation = {
    prompt: buildEvaluatorContinuation(result),
    reason: "the evaluator's instruction",
    at: env.now(),
    // The reader's next Stop is theirs: an aborted run end after this takes the instruction back, exactly as
    // it takes back the instruction armed by the coordinator's stop.
    claimed: true,
    watchTrigger: trigger,
  };
  armContinuationExpiry(entry, env, entry.pendingContinuation);
  const sent = await deliverPendingContinuation(entry, env, "the evaluator's instruction");
  env.log(`[supervisor] ${short}: ${sent ? "sent the evaluator prompt to the worker" : "queued the evaluator prompt for the next quiet moment"}.`);
}

/**
 * Retry a follow-up whose asynchronous delivery was rejected. Active background work does not use
 * this retry: its lifecycle events own the next checkpoint, and a separate one-shot work deadline
 * enforces maxWaitMs.
 */
const SUPERVISOR_FOLLOW_UP_RETRY_MS = 5_000;

/**
 * Re-open the closed conversation a due check is owed, so the follow-up is sent on schedule.
 *
 * The coordinator runs in the Pi SDK runtime process, the process that owns `globalThis.__piSessions`,
 * so a due check can ask for the conversation to be re-started there: the `revive` seam calls the same
 * start the evaluator's record uses (`startRpcSession` in `lib/rpc-manager.ts`), and that start's own
 * `registerSupervisedHost` hands the coordinator a live host and delivers the owed check — the reader's
 * click stops being the checkpoint. The revived wrapper is an ordinary conversation afterwards (its idle
 * timeout, the memory valve and a page's release all apply unchanged); the revive borrows the
 * conversation for one prompt, it does not exempt it.
 *
 * One attempt per owed episode. `reviveInFlight` prevents concurrent starts; a refusal stamps the owed
 * check (`reviveAttempted`) so the same episode never asks again — a session the wiring cannot start
 * (no file, no project, a start that throws) is not fixed by repeating the start. On refusal the owed check
 * remains pending under its one maximum-wait deadline, and `registerSupervisedHost` reclaims it if the
 * conversation reopens first.
 */
function reviveClosedConversation(
  entry: SupervisionEntry,
  env: SupervisorEnv,
  owed: NonNullable<SupervisionEntry["owed"]>,
): void {
  const host = entry.host;
  const short = shortSession(host.sessionId);
  entry.reviveInFlight = true;
  void Promise.resolve()
    .then(() => host.revive!())
    .then(
      (reopened) => {
        entry.reviveInFlight = false;
        if (reopened) {
          // The start's registration ran **before** this resolves, and it is the checkpoint: it took the
          // entry off `closing`, handed the coordinator the live host and delivered the owed check. The
          // sentence is the only trace that the conversation on screen was woken by the supervisor.
          env.log(`[supervisor] ${short}: the finished run's check found the conversation closed; the conversation was re-opened to send the follow-up.`);
          return;
        }
        // The refusal belongs to this owed episode: stamp it so a later checkpoint never repeats the start.
        if (entry.owed === owed) entry.owed = { ...owed, reviveAttempted: true };
        env.log(`[supervisor] ${short}: the finished run's check found the conversation closed, and re-opening it was refused; the check stays owed until the conversation reopens.`);
      },
      (error: unknown) => {
        entry.reviveInFlight = false;
        if (entry.owed === owed) entry.owed = { ...owed, reviveAttempted: true };
        env.log(`[supervisor] ${short}: the finished run's check found the conversation closed, and re-opening it failed: ${error instanceof Error ? error.message : String(error)}; the check stays owed until the conversation reopens.`);
      },
    );
}

function scheduleSupervisorFollowUp(
  entry: SupervisionEntry,
  outcome: "done" | "failed" | "aborted",
  attempt: number,
  env: SupervisorEnv,
  delayMs = env.followUpDelayMs,
): void {
  cancelFollowUp(entry);
  const sessionId = entry.host.sessionId;
  // The ended run's own text, read when the check is handed to the timer: the rebuild below
  // may run with no owed record left (the run-end checkpoint consumed it), and a rebuild that
  // falls back to the session's newest reply judges the wrong run.
  const pinnedText = entry.owed?.text ?? entry.lastRun?.text;
  entry.timer = env.schedule(delayMs, () => {
    entry.timer = null;
    const live = supervisionStore().sessions.get(sessionId) ?? entry;
    if (!env.enabled()) {
      finishSupervision(live, env, "the installation's switch is off, the scheduled check was dropped");
      return;
    }
    if (!supervisorOn(live.host)) {
      finishSupervision(live, env, "the conversation's switch is off, the scheduled check was dropped");
      return;
    }
    const previous = live.owed;
    live.owed = {
      outcome: previous?.outcome ?? outcome,
      at: previous?.at ?? env.now(),
      ready: true,
      attempt: previous?.attempt ?? attempt,
      // A refused revive is spent for this episode; the retry rebuilds the owed record, so the stamp has
      // to survive the rebuild or every 5s tick would revive a conversation the wiring already refused.
      ...(previous?.reviveAttempted ? { reviveAttempted: true as const } : {}),
      ...(previous?.blockedReason ? { blockedReason: previous.blockedReason } : {}),
      // Same rule for the pinned reply: the rebuild that marks the check ready must not send it
      // back to reading the session's newest reply — the ended run's own text is the marker's
      // identity, and the retry rebuilds the record many times over a long owed episode.
      ...((previous?.text ?? pinnedText) !== undefined ? { text: previous?.text ?? pinnedText } : {}),
    };
    evaluateSupervision(live, env, "the follow-up delay or retry elapsed");
  });
}

/**
 * Take the attempt number the moment its prompt is sent, and hand it back when the send is
 * rejected. A judgement that decided a prompt is not the prompt: only the conversation receiving
 * it is an intervention, so a conversation whose follow-ups never landed is on attempt 1, and the
 * retry re-sends the number the rejected send gave back.
 */
export function noteSupervisorAttemptDelivery(sessionId: string, attempt: number): void {
  supervisorAttempts().set(sessionId, attempt);
  while (supervisorAttempts().size > MAX_TRACKED_SESSIONS) {
    supervisorAttempts().delete(supervisorAttempts().keys().next().value as string);
  }
}

function releaseSupervisorAttemptDelivery(sessionId: string, attempt: number): void {
  if (supervisorAttempts().get(sessionId) !== attempt) return; // a later delivery owns the counter
  if (attempt <= 1) supervisorAttempts().delete(sessionId);
  else supervisorAttempts().set(sessionId, attempt - 1);
}

/** Deliver a due follow-up exactly once, retaining it and retrying if the host rejects asynchronously. */
function deliverSupervisorFollowUp(
  entry: SupervisionEntry,
  env: SupervisorEnv,
  owed: NonNullable<SupervisionEntry["owed"]>,
): void {
  if (entry.followUpSending) return;
  cancelFollowUp(entry);
  const host = entry.host;
  const generation = entry.evaluationGeneration;
  const attempt = owed.attempt ?? 1;
  const learningSnapshot = host.longRunningCommands?.() ?? [];
  const deliveredLearningBatch = selectLongRunningCommandRecords(learningSnapshot);
  entry.learningBatchIds = deliveredLearningBatch.map((record) => record.id);
  const prompt = buildSupervisorPrompt(attempt, env.maxAttempts(), learningSnapshot, host.piDeskConfigPath?.());
  // The send is the intervention: take the number now, and the catch below hands it back
  // when the host refuses the prompt.
  noteSupervisorAttemptDelivery(host.sessionId, attempt);
  entry.followUpSending = true;
  let sending: void | Promise<unknown>;
  try {
    // Invoke synchronously so the host can atomically admit the prompt in the same turn as the
    // coordinator's decision. Promise rejection is handled below; a surrounding try/catch alone
    // would miss the asynchronous failures that previously lost follow-ups.
    sending = host.send(prompt);
  } catch (error) {
    sending = Promise.reject(error);
  }
  void Promise.resolve(sending)
    .then(() => {
      if (entry.evaluationGeneration !== generation) return;
      if (entry.owed === owed) entry.owed = null;
      env.log(`[supervisor] ${shortSession(host.sessionId)} is being checked (attempt ${String(attempt)}/${String(env.maxAttempts())}).`);
    })
    .catch((error: unknown) => {
      // The prompt was never taken, so it is not an intervention this conversation received.
      releaseSupervisorAttemptDelivery(host.sessionId, attempt);
      if (entry.evaluationGeneration !== generation) {
        env.log(`[supervisor] ${shortSession(host.sessionId)}: the follow-up delivery failed after its supervision window was cancelled; no retry is armed.`);
        return;
      }
      env.log(`[supervisor] ${shortSession(host.sessionId)} could not deliver the follow-up prompt; it remains owed and will retry: ${error instanceof Error ? error.message : String(error)}`);
      if (!entry.owed) entry.owed = { ...owed, ready: true };
      if (env.enabled() && supervisorOn(entry.host)) {
        scheduleSupervisorFollowUp(entry, owed.outcome, attempt, env, SUPERVISOR_FOLLOW_UP_RETRY_MS);
      } else {
        finishSupervision(entry, env, "supervision was switched off after follow-up delivery failed");
      }
    })
    .finally(() => {
      entry.followUpSending = false;
      // The host's prompt promise settles only after the worker's turn ends. That turn may itself have
      // produced a new owed check while this delivery guard was held; its run-end and quiet callbacks
      // deliberately did not race the still-pending send, so resume that newer obligation now.
      if (entry.owed && entry.owed !== owed) {
        evaluateSupervision(entry, env, "the follow-up turn finished");
      }
    });
}

/**
 * Ordinary coordinator follow-ups retain the "Pi Supervisor" prefix. Evaluator prompts are delivered
 * verbatim, so the predicate also recognizes an exact match against the pending continuation record.
 * The task tracker and input gate use this to distinguish a coordinator continuation from a reader's
 * new request.
 */
export function isSupervisorContinuationPrompt(sessionId: string, prompt: unknown): boolean {
  if (typeof prompt !== "string") return false;
  const text = prompt.trim();
  // Legacy coordinator follow-ups carry this prefix. Evaluator prompts are delivered verbatim,
  // so match the exact continuation armed for this conversation only.
  if (text.startsWith("Pi Supervisor")) return true;
  return supervisionStore().sessions.get(sessionId)?.pendingContinuation?.prompt.trim() === text;
}

export function buildSupervisorPrompt(attempt: number, maxAttempts: number, longRunningCommands: LongRunningCommandRecord[] = [], piDeskConfigPath?: string): string {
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
    ...(longRunningCommands.length > 0 ? [buildLongRunningCommandsSection(longRunningCommands, piDeskConfigPath)] : []),
  ].join("\n\n");
}
