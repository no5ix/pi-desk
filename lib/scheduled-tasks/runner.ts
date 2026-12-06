import { getToolNamesForPreset } from "../tool-presets";
import { isBlockingExtensionUiRequest } from "../browser-notifications";
import type { ExtensionUiRequest } from "../types";
import type { MessageParams, RunErrorCode, RunStatus, RunTrigger, ScheduledTask } from "./types";
import { errorMessage } from "../errors.ts";

/** Custom session entry that marks a session as the output of a scheduled run. */
export const SCHEDULED_RUN_ENTRY_TYPE = "pi-web:scheduled-run";

/** What the runner needs from an AgentSessionWrapper; tests substitute a stub. */
export interface RunnerSession {
  send(command: Record<string, unknown>): Promise<unknown>;
  onEvent(listener: (event: Record<string, unknown>) => void): () => void;
  /** Appends a custom entry through the runtime (the live proxy has this, not `inner`). */
  appendCustomEntry?(customType: string, data: unknown): Promise<unknown> | unknown;
  /** The in-process session (test stubs); the runtime proxy does not carry it. */
  inner?: { sessionManager: { appendCustomEntry(customType: string, data: unknown): unknown } };
  /** Closes a session the run no longer needs. */
  destroy?(): void;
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
   * nothing else. Absent, a task with a `targetSessionId` runs in a new session, the
   * older shape, so a runner without this seam never misdirects a prompt.
   */
  startTargetSession?(task: ScheduledTask): Promise<{ session: RunnerSession; sessionId: string }>;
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
): Promise<RunOutcome> {
  const toolNames = getToolNamesForPreset(task.toolPreset) ?? [];
  // A Send Later run belongs to a conversation the reader already has; a Scheduled page
  // task opens a session of its own. The two differ in everything a run writes around the
  // prompt — the marker, the session's name — and in nothing the prompt itself does.
  const targetSessionId = typeof task.targetSessionId === "string" && task.targetSessionId
    ? task.targetSessionId
    : null;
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
  const durationMs = deps.durationMs ?? task.maxDurationMin * 60_000;
  const gaveUp = new Promise<void>((resolve) => {
    abortTimer = setTimeout(() => {
      timedOut = true;
      if (!session) return resolve();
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

    if (!targetSessionId) {
      // Only a run that made the session may mark it and name it. A Send Later run joins a
      // conversation the reader named themselves, so it leaves both alone.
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
    onSessionReady?.(sessionId);

    let resolveDone!: () => void;
    const promptDone = new Promise<void>((resolve) => { resolveDone = resolve; });
    let lastAssistant: Record<string, unknown> | undefined;
    let promptError: string | undefined;
    const askedFor = new Set<string>();
    unsubscribe = session.onEvent((event) => {
      if (event.type === "extension_ui_request") {
        const request = event as unknown as ExtensionUiRequest;
        if (isBlockingExtensionUiRequest(request) && !askedFor.has(request.id)) {
          askedFor.add(request.id);
          onAttention?.();
        }
      } else if (event.type === "message_end") {
        const message = event.message as Record<string, unknown> | undefined;
        if (message?.role === "assistant") lastAssistant = message;
      } else if (event.type === "prompt_error") {
        promptError = typeof event.errorMessage === "string" ? event.errorMessage : "Prompt failed";
      } else if (event.type === "prompt_done") {
        resolveDone();
      }
    });

    // send() resolves once the prompt is accepted; the run itself ends with prompt_done.
    const admitted = await Promise.race([
      session.send({
        type: "prompt",
        message: task.prompt,
        ...(promptImages ? { images: promptImages } : {}),
      }).then(() => true),
      gaveUp.then(() => false),
    ]);
    if (timedOut) {
      // The abort went out while the prompt was still being admitted, so it may have missed the run.
      if (admitted) void session.send({ type: "abort" }).catch(() => undefined);
      return timeLimit();
    }

    await Promise.race([promptDone, gaveUp]);
    if (timedOut) return timeLimit();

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
