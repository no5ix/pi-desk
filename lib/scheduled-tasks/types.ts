import type { ConcreteToolPreset } from "../tool-presets";

/** Shortest allowed gap between two runs of one cron task (LLM cost guard). */
export const MIN_INTERVAL_MINUTES = 5;
export const DEFAULT_MAX_DURATION_MINUTES = 30;
export const MAX_DURATION_MINUTES = 24 * 60;
/** A task that fails this many runs in a row is paused. */
export const MAX_CONSECUTIVE_FAILURES = 5;
/** Scheduled and catch-up runs started at once; manual runs are not capped. */
export const MAX_CONCURRENT_RUNS = 2;
/** A slot this recent still counts as on time rather than a catch-up. */
export const ON_TIME_GRACE_MS = 2 * 60_000;
/** Slots older than this are dropped instead of caught up. */
export const CATCH_UP_WINDOW_MS = 7 * 24 * 60 * 60_000;
export const MAX_RUNS_PER_TASK = 200;
export const MAX_PROMPT_LENGTH = 100_000;
export const MAX_NAME_LENGTH = 120;

export type ScheduledThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type TaskSchedule =
  | { kind: "manual" }
  | { kind: "cron"; expr: string; timezone: string }
  | { kind: "once"; at: string };

export interface ScheduledTaskImage {
  /** Base64 without a data-URL prefix, as the composer carries a pasted image. */
  data: string;
  mimeType: string;
}

export interface ScheduledTask {
  id: string;
  name: string;
  description?: string;
  /** Sent as the first user message of every run. */
  prompt: string;
  /** Images sent with the prompt, the composer's own attachments. */
  images?: ScheduledTaskImage[];
  cwd: string;
  schedule: TaskSchedule;
  /**
   * The conversation the prompt belongs to. Set by the composer's Send Later: the run
   * prompts **that** session instead of opening a new one, and leaves its name and its
   * session file alone. Absent is the Scheduled page's shape: each run makes its own session.
   */
  targetSessionId?: string;
  /**
   * The entry the run moves the conversation's branch to **before** it prompts: the prompt a
   * "Edit from here" rewrite replaced. pi keeps the leaf in memory only, so a session opened
   * fresh for the run lands on its newest entry, and a scheduled rewrite sent at that leaf
   * appends below the very reply the rewrite removed — the report "Send Later did not replace
   * the prompt I edited". The branch is therefore carried with the prompt, not left to the
   * leaf the composer happened to leave behind hours earlier.
   */
  targetLeafId?: string;
  model?: { provider: string; modelId: string };
  thinkingLevel?: ScheduledThinkingLevel;
  toolPreset: ConcreteToolPreset;
  maxDurationMin: number;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  /** Newest schedule slot already handled; the catch-up logic starts after it. */
  lastScheduledFor?: string;
  consecutiveFailures: number;
  /** Set when repeated failures switched the task off: the error of the run that did. */
  autoPausedReason?: string;
}

export type RunTrigger = "schedule" | "catch-up" | "manual";
export type RunStatus = "running" | "succeeded" | "failed" | "aborted" | "skipped";
export type RunSkipReason = "app-asleep" | "overlap";
/**
 * Why a run ended the way it did, for the errors this module produces itself.
 * The UI turns the code into the reader's language; `error` stays English as
 * the fallback (and for errors that come from the model provider, which have no code).
 */
export type RunErrorCode = "time-limit" | "interrupted" | "stopped" | "cwd-missing";
export type MessageParams = Record<string, string | number>;

export interface ScheduledRun {
  runId: string;
  taskId: string;
  trigger: RunTrigger;
  scheduledFor?: string;
  startedAt?: string;
  endedAt?: string;
  status: RunStatus;
  skipReason?: RunSkipReason;
  /** Earlier slots dropped because this run covers for them. */
  skippedSlots?: number;
  sessionId?: string;
  /** Intended conversation, persisted before the runner opens it to serialize distinct tasks. */
  targetSessionId?: string;
  /** False when a session opened but Pi rejected the prompt; true only after send() accepted it. */
  promptAccepted?: boolean;
  error?: string;
  errorCode?: RunErrorCode;
  errorParams?: MessageParams;
  /** Set once the user opens the run's session. */
  seenAt?: string;
  /**
   * Set once the finished run has been announced on the server's channels (push, ntfy, the Mac's
   * Notification Center). The claim itself is the exclusive marker in `store.claimRunNotice`; this
   * is the record's copy, so the run's row can say the task told the user about itself.
   */
  notifiedAt?: string;
  /** Durable per-channel outbox state; a retry skips channels that already completed. */
  notifiedChannels?: { push?: boolean; ntfy?: boolean; local?: boolean };
  /** Process that owns a `running` record, to tell it from an orphaned one. */
  pid?: number;
}

/** A task as the API returns it: stored fields plus what is derived on read. */
export interface ScheduledTaskView extends ScheduledTask {
  nextRunAt: string | null;
  lastRun: ScheduledRun | null;
  /**
   * The sessions any run of this task reached, newest first, capped.
   *
   * `lastRun` is a moving window and a task's history is longer than one record: a `Once` task
   * that delivered its prompt into a conversation and then gained a `skipped` slot (the app
   * asleep past the catch-up window) or a later failed run has a newest record with **no**
   * session, which reads as "nothing ever arrived". For a prompt the reader is waiting for that
   * is the loudest kind of wrong: the conversation's waiting card comes back under a prompt that
   * landed days ago. Arrival is a fact about the task's whole run history, so it is carried here.
   */
  deliveredSessionIds?: string[];
  /** Finished runs whose session the user has not opened yet. */
  unreadRuns: number;
}

export class ScheduledTaskValidationError extends Error {
  readonly code = "validation";
  readonly key?: string;
  readonly params?: MessageParams;

  /** i18n key (`scheduled.error.*`) and parameters for the reader's language; `message` is the English fallback. */
  constructor(message: string, key?: string, params?: MessageParams) {
    super(message);
    this.name = "ScheduledTaskValidationError";
    this.key = key;
    this.params = params;
  }
}

/**
 * Errors cross module graphs here: the scheduler is created by instrumentation
 * while route handlers are bundled separately, so each side has its own copy of
 * every class and `instanceof` is unreliable. Match on `name` instead.
 */
export function isNamedError(error: unknown, name: string): error is Error {
  return typeof error === "object" && error !== null && (error as { name?: unknown }).name === name;
}

export function isValidationError(error: unknown): error is ScheduledTaskValidationError {
  return isNamedError(error, "ScheduledTaskValidationError");
}

export type ScheduledTaskEvent =
  | { type: "task_changed"; taskId: string; /** Present on create/update events so tabs can register routing before refetch. */ targetSessionId?: string | null; isSendLater?: boolean }
  | { type: "run_preparing"; taskId: string; runId: string; sessionId: string; trigger: RunTrigger }
  | { type: "run_started"; taskId: string; taskName: string; runId: string; sessionId?: string; trigger: RunTrigger; announced?: true }
  | {
      type: "run_finished";
      taskId: string;
      taskName: string;
      runId: string;
      sessionId?: string;
      trigger: RunTrigger;
      status: RunStatus;
      error?: string;
      errorCode?: RunErrorCode;
      errorParams?: MessageParams;
      /** This run's failure was the one that paused the task. */
      autoPaused?: boolean;
      /**
       * The scheduler's own process already announced this run on every channel. A page that
       * receives this must not raise the notice again, and must not play the completion tone for
       * a notice it did not deliver.
       */
      announced?: true;
    }
  | { type: "run_skipped"; taskId: string; runId: string; skipReason: RunSkipReason }
  /** The run is waiting for an answer to an extension dialog that nobody is there to give. */
  | { type: "run_attention"; taskId: string; taskName: string; runId: string; sessionId?: string; announced?: true }
  | { type: "scheduler_owner"; owner: boolean };
