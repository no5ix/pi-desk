/**
 * The row the **coordinator** writes into the worker's own conversation when its evaluator has
 * finished and confirmed a blocker.
 *
 * The rule this file exists for: a confirmed BLOCKED verdict must be visible **in the conversation it
 * describes**, and a prompt is not how. A prompt restarts a conversation whose only honest state is
 * "waiting on the user" — that was the report "this coordinator prompt is unnecessary, remove it, don't
 * send it" — and sending nothing at all is the report "the evaluator's decision is `blocked`, and the
 * coordinator didn't come out in the worker session": the evaluator's row exists in the sidebar, the
 * runtime's log holds the verdict, and the conversation the reader is looking at says nothing at all,
 * so a supervision that ran looks exactly like a supervision that never ran.
 *
 * So the coordinator appends a `custom_message` with `display: true` and **`triggerTurn: false`**. In
 * pi's `sendCustomMessage` that combination is the one branch that commits the entry to the session and
 * emits its `message_start`/`message_end` without starting a run: the card appears on the page that is
 * open, and on every page after it, and the worker keeps its idle state. `isMessageGroupAnchor()` treats
 * the row as a turn anchor so the worker's blocked reply stays the report of its own turn and the notice
 * opens a displayed row of its own, exactly as a subagent report and a finished background task do.
 *
 * Kept apart from `lib/agent-supervisor.ts` because the chat (`lib/message-display.ts`,
 * `components/MessageView.tsx`) and the session reader import it, and neither may import the
 * coordinator's process state.
 */
import type { CustomMessage } from "./types.ts";

/** The one custom type a coordinator notice is written under. */
export const SUPERVISOR_NOTICE_CUSTOM_TYPE = "pi-web:supervisor-notice";

/** What the coordinator knows when it writes the row: its own trigger and the evaluator's own words. */
export interface SupervisorNoticePayload {
  /** The escalation this verdict answers. A blocked marker and a stalled run read differently in the card. */
  trigger: "blocked" | "stalled";
  /** The evaluator's reason, in its words, bounded by `lib/supervisor-evaluation.ts`. */
  reason: string;
  /** The evaluator's own advice, verbatim, or `null` when it wrote none — the card says so. */
  instruction: string | null;
  /** The evaluator asked for the run to be ended and the coordinator kept it running. */
  refusedStop: boolean;
  /** The worker's one evaluator session, so the card can open the full read. */
  evaluatorSessionId: string | null;
}

/** The shape of the notice's `details`, as stored in the session entry and read by the card. */
export interface SupervisorNoticeDetails extends SupervisorNoticePayload {
  version: 1;
}

/**
 * What the coordinator hands the host. The evaluator session's id is **not** the coordinator's
 * knowledge — the pair is the host's record (`lib/supervisor-evaluator-store.ts`), so the host names the
 * session the card links to and the coordinator never carries an id it cannot verify.
 */
export type SupervisorNoticeInput = Omit<SupervisorNoticePayload, "evaluatorSessionId">;

/** True for the coordinator's own notice, false for every other custom message. */
export function isSupervisorNotice(customType: string | undefined): boolean {
  return customType === SUPERVISOR_NOTICE_CUSTOM_TYPE;
}

/** Read a notice's `details` back, defensively: a foreign payload renders the text alone, never a crash. */
export function readSupervisorNoticeDetails(details: unknown): SupervisorNoticeDetails | null {
  if (typeof details !== "object" || details === null) return null;
  const candidate = details as Partial<SupervisorNoticeDetails>;
  if (candidate.version !== 1) return null;
  if (typeof candidate.reason !== "string") return null;
  if (candidate.trigger !== "blocked" && candidate.trigger !== "stalled") return null;
  return {
    version: 1,
    trigger: candidate.trigger,
    reason: candidate.reason,
    instruction: typeof candidate.instruction === "string" && candidate.instruction.trim()
      ? candidate.instruction
      : null,
    refusedStop: candidate.refusedStop === true,
    evaluatorSessionId: typeof candidate.evaluatorSessionId === "string" && candidate.evaluatorSessionId
      ? candidate.evaluatorSessionId
      : null,
  };
}

/** Read the notice out of a message the chat is rendering. */
export function supervisorNoticeFromMessage(message: CustomMessage): SupervisorNoticeDetails | null {
  if (!isSupervisorNotice(message.customType)) return null;
  return readSupervisorNoticeDetails(message.details);
}

/**
 * The text of the row — what the model reads at its next turn, what an exported transcript shows, and
 * what the card falls back to when a `details` payload it does not recognise arrives.
 *
 * The last paragraph is the load-bearing one. Every other sentence is the evaluator's; this one is the
 * coordinator's account of what it did, and it is the sentence that answers the reader's question
 * ("it said blocked — did anything happen?") without a prompt.
 */
export function supervisorNoticeText(payload: SupervisorNoticePayload): string {
  const lines = [
    "Pi Supervisor: an independent read-only evaluator inspected this conversation and confirmed a genuine blocker.",
    "",
    `The evaluator's read of the blocker: ${payload.reason}`,
    "",
    payload.instruction
      ? `The evaluator's advice for what to do next: ${payload.instruction}`
      : "The evaluator wrote no advice.",
    "",
  ];
  if (payload.trigger === "stalled") {
    lines.push(payload.refusedStop
      // The evaluator asked for the run to be ended. The coordinator ends a run only when a shell command
      // with no bound is holding it, so on every other stalled run the answer is a named refusal.
      ? "The evaluator asked for the run to be ended and the coordinator kept it: a coordinator stop belongs to a run a shell command with no bound is holding. Nothing was sent to the worker."
      : "The coordinator did not end the run: a coordinator stop belongs to a run a shell command with no bound is holding. Nothing was sent to the worker.");
  } else {
    lines.push("Nothing was sent to the worker and no run was started: its own last reply already named the input it is waiting on, so the conversation is waiting for the user. Answer it and the worker continues.");
  }
  return lines.join("\n");
}

/** The message to hand the worker's session, in the shape `sendCustomMessage` takes. */
export function supervisorNoticeMessage(payload: SupervisorNoticePayload): {
  customType: string;
  content: string;
  display: true;
  details: SupervisorNoticeDetails;
} {
  const details: SupervisorNoticeDetails = {
    version: 1,
    trigger: payload.trigger,
    reason: payload.reason,
    instruction: payload.instruction,
    refusedStop: payload.refusedStop === true,
    evaluatorSessionId: payload.evaluatorSessionId,
  };
  return {
    customType: SUPERVISOR_NOTICE_CUSTOM_TYPE,
    content: supervisorNoticeText(details),
    display: true,
    details,
  };
}
