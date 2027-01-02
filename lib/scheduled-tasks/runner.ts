import { getToolNamesForPreset } from "../tool-presets";
import { isBlockingExtensionUiRequest } from "../browser-notifications";
import { isSendLaterTask } from "../send-later.ts";
import type { ExtensionUiRequest } from "../types";
import type { MessageParams, RunErrorCode, RunStatus, RunTrigger, ScheduledTask } from "./types";
import { errorMessage } from "../errors.ts";

/** Custom session entry that marks a session as the output of a scheduled run. */
export const SCHEDULED_RUN_ENTRY_TYPE = "pi-web:scheduled-run";

/**
 * The head start a timer-dispatched Send Later run gives the browser between the
 * `run_preparing` frame and the prompt admission, so a connected page can play the
 * Send Now entrance before the transcript starts filling. It covers the entrance
 * itself (`prompt-entrance.ts` measures 420 ms) plus a frame round trip and paint;
 * with no page connected the unattended run proceeds after this bounded grace.
 */
export const SEND_LATER_PRESENTATION_GRACE_MS = 900;

/** What the runner needs from an AgentSessionWrapper; tests substitute a stub. */
export interface RunnerSession {
  send(command: Record<string, unknown>): Promise<unknown>;
  /**
   * The conversation's own answer to "is a run in flight". The live seams carry it (the
   * registry wrapper, the runtime proxy's mirror); a test stub without it is treated as idle.
   */
  isRunning?(): boolean;
  onEvent(listener: (event: Record<string, unknown>) => void): () => void;
  /** Appends a custom entry through the runtime (the live proxy has this, not `inner`). */
  appendCustomEntry?(customType: string, data: unknown): Promise<unknown> | unknown;
  /** The in-process session (test stubs); the runtime proxy does not carry it. */
  inner?: { sessionManager: { appendCustomEntry(customType: string, data: unknown): unknown } };
  /** Closes a session the run no longer needs. */
  destroy?(): void;
}

/**
 * Move a targeted conversation to the branch its prompt replaces, before the prompt is handed
 * over. Only a Send Later made from "Edit from here" carries a leaf; a plain Send Later has
 * none and lands at the conversation's end, which is what its card promises.
 *
 * This belongs to the seam that opens the session, not to the prompt: pi appends to the leaf
 * the session was opened at, and the leaf the composer moved is a fact about the **web**
 * process's wrapper, gone when that wrapper idled out. So the branch travels in the task and
 * is re-applied here, and a branch that cannot be applied ends the run with the prompt unsent.
 */
export async function branchTargetedSession(session: RunnerSession, task: ScheduledTask): Promise<void> {
  const targetLeafId = typeof task.targetLeafId === "string" ? task.targetLeafId.trim() : "";
  if (!targetLeafId) return;
  const result = await session.send({ type: "navigate_tree", targetId: targetLeafId }) as
    { cancelled?: boolean } | undefined;
  if (result?.cancelled) throw new Error(TARGET_SESSION_BRANCH_ERROR);
}

/**
 * Marks the session as the output of a scheduled run. Best-effort: the entry is a record of which
 * task produced the session, and a marker that cannot be written costs the record, never the run.
 * The live session is a runtime proxy (`appendCustomEntry` over the socket); a stub keeps the
 * in-process `inner.sessionManager` shape.
 */
async function appendRunEntry(session: RunnerSession, customType: string, data: unknown): Promise<void> {
  try {
    if (typeof session.appendCustomEntry === "function") {
      await session.appendCustomEntry(customType, data);
      return;
    }
    session.inner?.sessionManager.appendCustomEntry(customType, data);
  } catch {
    // The run continues; only the marker is missing.
  }
}

export interface RunnerDeps {
  startSession(
    cwd: string,
    options: {
      toolNames: string[];
      initialModel?: { provider: string; modelId: string };
      thinkingLevel?: string;
      allowInitialModelFallback: boolean;
    },
  ): Promise<{ session: RunnerSession; sessionId: string }>;
  /**
   * Open an existing conversation so the run can prompt it — the composer's Send Later.
   * The session keeps its own tools, name and history: the run adds one prompt to it and
   * nothing else. Absent, a task with a `targetSessionId` **fails**: the prompt is not sent
   * anywhere. It is never run in a session of the runner's own — a Send Later prompt belongs
   * to one conversation the reader named, and a runner that cannot reach it has no right to
   * choose a different one. The shared scheduler lease makes that real: whichever build owns
   * the lease runs every task, so an older checkout's server (which has no such seam) fires
   * a newer checkout's task, and the silent fallback there printed the reader's prompt in a
   * brand-new sidebar row instead of their chat.
   */
  /**
   * Open the conversation `task.targetSessionId` names and prompt it.
   *
   * `targetConfirmed` says the conversation opened **is** that conversation when the id that came
   * back differs: the seam resolved the target id to a session file, opened that file, and the id
   * the registry reports for that very file is what it returns. A new session whose file was not
   * flushed when the prompt was scheduled, and a conversation whose id was re-minted on disk, both
   * answer with an id the task never stored — the conversation is the same one, and the prompt is
   * owed to it. An id that resolves to a **different** file leaves this flag false and the run
   * stays unsent, which is what the guard is for.
   */
  startTargetSession?(task: ScheduledTask): Promise<{ session: RunnerSession; sessionId: string; targetConfirmed?: boolean }>;
  now(): Date;
  /** Override of task.maxDurationMin, for tests. */
  durationMs?: number;
  /** How long to wait for the run to wind down after an abort. */
  abortGraceMs?: number;
}

export interface RunOutcome {
  status: Extract<RunStatus, "succeeded" | "failed" | "aborted">;
  error?: string;
  errorCode?: RunErrorCode;
  errorParams?: MessageParams;
  sessionId?: string;
  /** False when the failure says nothing about the task itself. */
  countsAsFailure: boolean;
}

const DEFAULT_ABORT_GRACE_MS = 30_000;

/**
 * The two sentences a targeted run says when it cannot reach its conversation. Both end the
 * run with the prompt **unsent**: the reader's words never go to a session they did not pick,
 * and the run's record says why. Kept here so the wording is one thing, and so the chat's
 * waiting card (which stays up while nothing landed in the conversation, `pendingSendLaterTasks`)
 * and the Scheduled page's run row describe the same event. Neither carries a `RunErrorCode`: a
 * sentence this specific is shown as it is written, the way a deleted target is already reported.
 */
export const TARGET_SESSION_UNSEAMABLE_ERROR =
  "This build of the app cannot send a prompt into an existing conversation, so the prompt was not sent. "
  + "The scheduler is likely owned by an older build (another checkout, or a server started before this "
  + "feature): restart the app and schedule the prompt again.";
export const TARGET_SESSION_MISMATCH_ERROR =
  "Opening the conversation this prompt was scheduled for returned a different session, so the prompt "
  + "was not sent.";

/**
 * Said when a scheduled **rewrite** cannot move its conversation to the branch it replaces.
 * The prompt is a rewrite of one specific prompt, and pi's leaf is memory-only: a conversation
 * opened fresh for the run stands at its newest entry, so a rewrite that cannot branch would
 * print the reader's words under the very reply their edit removed. The run ends with the
 * prompt unsent and the chat keeps its waiting card, which is the honest state — the words are
 * still the reader's, and the Scheduled page's run row carries this sentence.
 */
export const TARGET_SESSION_BRANCH_ERROR =
  "The conversation this prompt was scheduled for could not be moved to the prompt it replaces, "
  + "so the prompt was not sent. The waiting prompt is still in the conversation, ready to schedule again.";

/**
 * Said when a Send Later prompt was queued behind the target conversation's own run and the
 * run's watching limit ended before the queue drained. The prompt **is** in the conversation's
 * queue — the reader's words are not lost — so this is not a failure of the task; it says the
 * run stopped watching. The scheduler's clock is never allowed to abort the reader's run.
 */
export const QUEUED_FOLLOWUP_LIMIT_ERROR =
  "The conversation was still working, so the prompt was queued as a follow-up in it; the run's "
  + "time limit ended before the queue drained. The prompt stays in the conversation's queue.";

/**
 * True when a user transcript row is the run's prompt. The queued row can carry the prompt plus
 * serialized attachments, so the test is prefix-shaped after trimming, not byte-equal.
 */
function userRowMatchesPrompt(message: Record<string, unknown>, prompt: string): boolean {
  const content = message.content;
  const text = typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content
        .map((block) => {
          const b = block as Record<string, unknown> | null;
          return b && b.type === "text" ? String(b.text ?? "") : "";
        })
        .join("")
      : "";
  const want = prompt.trim();
  const got = text.trim();
  return want.length > 0 && (got === want || got.startsWith(want));
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

export function runSessionName(task: ScheduledTask, at: Date): string {
  return `${task.name} · ${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

function errorText(error: unknown): string {
  return errorMessage(error);
}

/**
 * Run one task in a brand-new session and report how it ended.
 *
 * `onSessionReady` fires as soon as the session exists, so the caller can show
 * the run (and link to its session) while it is still going.
 */
export async function executeRun(
  task: ScheduledTask,
  info: { runId: string; trigger: RunTrigger; scheduledFor?: string },
  deps: RunnerDeps,
  onSessionReady?: (sessionId: string) => void,
  /** Called once for each extension dialog that blocks the run until someone answers it. */
  onAttention?: () => void,
  onPromptPreparing?: (sessionId: string) => void,
): Promise<RunOutcome> {
  const toolNames = getToolNamesForPreset(task.toolPreset) ?? [];
  // A Send Later run belongs to a conversation the reader already has; a Scheduled page
  // task opens a session of its own. The two differ in everything a run writes around the
  // prompt — the marker, the session's name — and in nothing the prompt itself does.
  const targetSessionId = typeof task.targetSessionId === "string" && task.targetSessionId
    ? task.targetSessionId
    : null;
  const isTargetedSendLater = isSendLaterTask(task) && targetSessionId !== null;
  // Asked before any timer is armed and before a session is started: a run that cannot honour
  // the target starts nothing, so there is nothing to abort, name, mark, or clean up.
  if (targetSessionId && !deps.startTargetSession) {
    return { status: "failed", error: TARGET_SESSION_UNSEAMABLE_ERROR, countsAsFailure: true };
  }
  const promptImages = task.images?.length
    ? task.images.map((image) => ({ type: "image" as const, data: image.data, mimeType: image.mimeType }))
    : undefined;
  let sessionId: string | undefined;
  let unsubscribe: (() => void) | undefined;
  let abortTimer: ReturnType<typeof setTimeout> | undefined;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  let session: RunnerSession | undefined;

  // The limit covers the whole run: starting the session, naming it and handing
  // over the prompt count too, so a start that never settles still frees its slot.
  let timedOut = false;
  let promptAdmitted = false;
  let followUpQueued = false;
  let queuedBehindRun = false;
  let ourUserRowLanded = false;
  const durationMs = deps.durationMs ?? task.maxDurationMin * 60_000;
  const gaveUp = new Promise<void>((resolve) => {
    abortTimer = setTimeout(() => {
      timedOut = true;
      if (!session) return resolve();
      // A Send Later run shares the reader's own conversation. The scheduled limit is this
      // run's watch over the prompt, never a licence to end a run the reader started: a
      // targeted session is aborted only for the plain prompt this run itself admitted.
      if (targetSessionId && (isSendLaterTask(task) || followUpQueued || !promptAdmitted)) return resolve();
      void session.send({ type: "abort" }).catch(() => undefined);
      graceTimer = setTimeout(resolve, deps.abortGraceMs ?? DEFAULT_ABORT_GRACE_MS);
    }, durationMs);
  });
  const timeLimit = (): RunOutcome => ({
    status: "aborted",
    error: `Stopped after reaching the ${task.maxDurationMin} minute limit`,
    errorCode: "time-limit",
    errorParams: { minutes: task.maxDurationMin },
    ...(sessionId ? { sessionId } : {}),
    countsAsFailure: true,
  });

  try {
    const starting = targetSessionId && deps.startTargetSession
      ? deps.startTargetSession(task)
      : deps.startSession(task.cwd, {
        toolNames,
        ...(task.model ? { initialModel: task.model } : {}),
        ...(task.thinkingLevel ? { thinkingLevel: task.thinkingLevel } : {}),
        allowInitialModelFallback: true,
      });
    const started = await Promise.race([starting, gaveUp.then(() => undefined)]);
    if (!started) {
      // The session may still arrive; nothing will use it, so close it before it does anything.
      starting.then(({ session: late }) => late.destroy?.(), () => undefined);
      return timeLimit();
    }
    session = started.session;
    sessionId = started.sessionId;

    const targetConfirmed = "targetConfirmed" in started && started.targetConfirmed === true;
    if (targetSessionId && sessionId !== targetSessionId && !targetConfirmed) {
      // The id the seam came back with is the conversation the prompt is addressed to. A run
      // that opened anything else (a new session, a fork, an id that resolves to another
      // conversation's file) would answer in a chat the reader never chose, which is the failure
      // this guard exists for — so the session this run made is closed and the prompt stays
      // unsent. A seam that opened the target id's own session file and reports the id that file
      // carries (`targetConfirmed`) is not a different conversation: the id the composer stored
      // predates the file (a Send Later scheduled from a session not flushed yet), and refusing
      // that is what made a prompt the reader scheduled to itself come back unsent.
      session.destroy?.();
      return {
        status: "failed",
        error: TARGET_SESSION_MISMATCH_ERROR,
        sessionId,
        countsAsFailure: true,
      };
    }

    if (!targetSessionId && !isSendLaterTask(task)) {
      // Only a run that made the session may mark it and name it. A Send Later run joins a
      // conversation the reader named themselves, so it leaves both alone — and a Send Later
      // task with no target is that same prompt one step earlier: the conversation the moment
      // opens is an ordinary conversation, titled by its prompt, with a normal project-tree
      // row and no run stamp in its transcript. The store's run record keeps the task↔run link
      // the Tasks page reads; stamping the session itself hid the reader's new conversation
      // under the task (the report "its session title is automatically removed from the left
      // sidebar").
      await appendRunEntry(session, SCHEDULED_RUN_ENTRY_TYPE, {
        version: 1,
        taskId: task.id,
        runId: info.runId,
        taskName: task.name,
        trigger: info.trigger,
        ...(info.scheduledFor ? { scheduledFor: info.scheduledFor } : {}),
      });
      // A missing title only costs a less readable sidebar row.
      await Promise.race([
        session.send({ type: "set_session_name", name: runSessionName(task, deps.now()) }).catch(() => undefined),
        gaveUp,
      ]);
    }
    if (timedOut) return timeLimit();
    let resolveDone!: () => void;
    const promptDone = new Promise<void>((resolve) => { resolveDone = resolve; });
    let lastAssistant: Record<string, unknown> | undefined;
    let promptError: string | undefined;
    // A targeted follow-up is queued behind a run that already owns this session. Its
    // user row can be appended before that run emits agent_end, so the first agent_end
    // after admission is still the previous run's completion. Wait for the next
    // agent_start/agent_end pair before settling this scheduled run.
    let queuedPreviousRunEnded = false;
    let queuedFollowUpStarted = false;
    const askedFor = new Set<string>();
    unsubscribe = session.onEvent((event) => {
      if (event.type === "extension_ui_request") {
        const request = event as unknown as ExtensionUiRequest;
        if (isBlockingExtensionUiRequest(request) && !askedFor.has(request.id)) {
          askedFor.add(request.id);
          onAttention?.();
        }
      } else if (event.type === "message_start") {
        const message = event.message as Record<string, unknown> | undefined;
        if (message?.role === "user" && !ourUserRowLanded && userRowMatchesPrompt(message, task.prompt)) {
          ourUserRowLanded = true;
        }
      } else if (event.type === "message_end") {
        const message = event.message as Record<string, unknown> | undefined;
        if (message?.role === "assistant") lastAssistant = message;
      } else if (event.type === "prompt_error") {
        promptError = typeof event.errorMessage === "string" ? event.errorMessage : "Prompt failed";
      } else if (event.type === "agent_start") {
        // The queued follow-up only starts after the pre-existing run has ended. Requiring
        // this transition prevents that earlier run's agent_end from finishing the task.
        if (queuedBehindRun && queuedPreviousRunEnded && ourUserRowLanded) {
          queuedFollowUpStarted = true;
        }
      } else if (event.type === "agent_end") {
        if (queuedBehindRun) {
          if (!queuedPreviousRunEnded) {
            // This is the run that was already in progress when Send Later was admitted.
            queuedPreviousRunEnded = true;
          } else if (queuedFollowUpStarted && ourUserRowLanded && event.willRetry !== true) {
            // The follow-up's own agent_end (after any auto-retries) is its completion.
            resolveDone();
          }
        }
      } else if (event.type === "prompt_done") {
        // Only for the plain path. A queued-mode `prompt_done` is another submission's
        // (the conversation's own run, the composer's queue) — never this run's end.
        if (!queuedBehindRun) resolveDone();
      }
    });

    // A conversation with a run in flight refuses a bare prompt ("Agent is already
    // processing"); pi's own answer is to queue it. `streamingBehavior: "followUp"` is
    // exactly that: while streaming pi queues, while idle pi ignores the flag and starts
    // directly (agent-session.js passes the behaviour only `isStreaming`), so the flag is
    // safe by state and the pre-send read only chooses how the run watches for its end.
    let targetBusy = targetSessionId !== null
      && typeof session.isRunning === "function"
      && session.isRunning() === true;
    queuedBehindRun = targetBusy;
    // A live conversation page can now prepare the same optimistic row and entrance animation
    // used by Send Now. This is presentation only: the scheduler remains the sole sender.
    // Give the browser a short head start; with no page connected the unattended run still
    // proceeds normally after this bounded grace period.
    if (isSendLaterTask(task) && info.trigger !== "manual") {
      // Presentation is advisory only; a timer-expired prompt must be dispatched immediately.
      onPromptPreparing?.(sessionId);
    }
    // send() resolves once the prompt is accepted; the run itself ends with prompt_done.
    const admitted = await Promise.race([
      session.send({
        type: "prompt",
        message: task.prompt,
        ...(promptImages ? { images: promptImages } : {}),
        ...(isTargetedSendLater
          ? { streamingBehavior: "steer" as const }
          : targetBusy ? { streamingBehavior: "followUp" as const } : {}),
      }).then(() => {
        promptAdmitted = true;
        followUpQueued = targetBusy && !isTargetedSendLater;
        return true;
      }),
      gaveUp.then(() => false),
    ]);
    if (timedOut) {
      // A targeted Send Later is a user steer, never a run the scheduler may abort.
      if (isTargetedSendLater && admitted) {
        onSessionReady?.(sessionId);
        return { status: "succeeded", sessionId, countsAsFailure: false };
      }
      // The abort went out while the prompt was still being admitted, so it may have missed the run.
      if (admitted && followUpQueued) {
        return {
          status: "aborted",
          error: QUEUED_FOLLOWUP_LIMIT_ERROR,
          ...(sessionId ? { sessionId } : {}),
          countsAsFailure: false,
        };
      }
      if (admitted && !targetSessionId) void session.send({ type: "abort" }).catch(() => undefined);
      return timeLimit();
    }
    // Opening a session is not delivery. send() resolving is the point at which Pi accepted it.
    onSessionReady?.(sessionId);

    // Pi accepting the deferred steer is delivery. Do not hold the scheduler's target lock
    // while the assistant generates its response.
    if (isTargetedSendLater) {
      return { status: "succeeded", sessionId, countsAsFailure: false };
    }

    await Promise.race([promptDone, gaveUp]);
    if (timedOut) {
      if (followUpQueued) {
        // The prompt is queued **in the reader's conversation**; the scheduled watch ends, the
        // reader's run is not this run's to end, and the reader's words are not lost.
        return {
          status: "aborted",
          error: QUEUED_FOLLOWUP_LIMIT_ERROR,
          ...(sessionId ? { sessionId } : {}),
          countsAsFailure: false,
        };
      }
      return timeLimit();
    }

    if (promptError) return { status: "failed", error: promptError, sessionId, countsAsFailure: true };
    const stopReason = lastAssistant?.stopReason;
    if (stopReason === "error") {
      const message = typeof lastAssistant?.errorMessage === "string" ? lastAssistant.errorMessage : "Model request failed";
      return { status: "failed", error: message, sessionId, countsAsFailure: true };
    }
    if (stopReason === "aborted") {
      return { status: "aborted", error: "Stopped by the user", errorCode: "stopped", sessionId, countsAsFailure: false };
    }
    return { status: "succeeded", sessionId, countsAsFailure: false };
  } catch (error) {
    return { status: "failed", error: errorText(error), ...(sessionId ? { sessionId } : {}), countsAsFailure: true };
  } finally {
    if (abortTimer) clearTimeout(abortTimer);
    if (graceTimer) clearTimeout(graceTimer);
    unsubscribe?.();
  }
}
