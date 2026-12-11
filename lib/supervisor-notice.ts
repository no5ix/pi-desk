/**
 * The row the **coordinator** writes into the worker's own conversation when its evaluator has
 * finished and supplied a verdict and next-step guidance.
 *
 * The rule this file exists for: a confirmed BLOCKED verdict must be visible **in the conversation it
 * describes**. The evaluator's row sits in the sidebar and the verdict sits in the runtime's log, and the
 * conversation the reader is looking at says nothing at all — that is the report "the evaluator's decision
 * is `blocked`, and the coordinator didn't come out in the worker session", and it made a supervision that
 * ran look exactly like a supervision that never ran.
 *
 * So the coordinator appends a `custom_message` with `display: true` and **`triggerTurn: false`**. In
 * pi's `sendCustomMessage` that combination is the one branch that commits the entry to the session and
 * emits its `message_start`/`message_end` without starting a run: the card appears on the page that is
 * open, and on every page after it. This row is the coordinator's report, never a prompt — the evaluator's
 * instruction reaches the worker as a prompt of its own (`deliverEvaluatorInstruction` in
 * `lib/agent-supervisor.ts`), so the row never carries advice the evaluator did not write.
 *
 * A conversation whose wrapper is gone gets the same entry written into its **file**
 * (`appendSupervisorNoticeToFile` in `lib/rpc-manager.ts`): the conversation outlives the wrapper, and the
 * reader who walked away mid-evaluation is the reader who comes back looking for this row.
 *
 * `isMessageGroupAnchor()` treats the row as a turn anchor so the worker's blocked reply stays the report of
 * its own turn and the notice opens a displayed row of its own, exactly as a subagent report and a finished
 * background task do.
 *
 * Kept apart from `lib/agent-supervisor.ts` because the chat (`lib/message-display.ts`,
 * `components/MessageView.tsx`) and the session reader import it, and neither may import the
 * coordinator's process state.
 */
import type { SupervisorTestMode } from "./supervisor-settings.ts";
import type { CustomMessage } from "./types.ts";

/** The one custom type a coordinator notice is written under. */
export const SUPERVISOR_NOTICE_CUSTOM_TYPE = "pi-web:supervisor-notice";

/** What the coordinator knows when it writes the row: its own trigger and the evaluator's own words. */
export interface SupervisorNoticePayload {
  /** The escalation this verdict answers. A blocked marker, a stalled run, a silent background task and a
   *  subagent that never report read differently in the card, and the reader set the last two themselves. */
  trigger: SupervisorNoticeTrigger;
  /** The evaluator's assessment, in its words, bounded by `lib/supervisor-evaluation.ts`. */
  reason: string;
  /** The evaluator's own advice, verbatim, or `null` when it wrote none — the card says so. */
  instruction: string | null;
  /** The evaluator asked for the run to be ended and the coordinator kept it running. */
  refusedStop: boolean;
  /**
   * The work the coordinator **ended** on this verdict, or nothing.
   *
   * The row's last sentence is the coordinator's account of what it did, and "it ended the worker's run" is
   * a fact the reader cannot recover any other way: the run is gone, the evaluator's row sits in the sidebar,
   * and the log lives in a process the reader is not looking at. Absent (and every row written before this
   * field) means the coordinator ended nothing.
   */
  stopped?: SupervisorNoticeStopped | null;
  /**
   * What the coordinator did with the evaluator's instruction, decided **before** the row is written so the
   * row cannot claim more than the coordinator did: `"sent"` (the conversation could take a prompt, and the
   * instruction went out as its next prompt), `"queued"` (it is armed and arrives at the conversation's next
   * quiet moment), `"none"` (the evaluator wrote no instruction, so the worker is sent nothing).
   */
  delivery: SupervisorNoticeDelivery;
  /** The worker's one evaluator session, so the card can open the full read. */
  evaluatorSessionId: string | null;
  /**
   * Test Mode, when the reader's switch produced this row (`"standin"` / `"judge"`).
   *
   * A row that stops a run, a task or a child is a fact about the conversation, and a rehearsal produces the
   * same facts. The stamp is the difference between "the supervisor decided this" and "the reader rehearsed
   * the supervisor deciding this" — the card, the text the worker reads at its next turn, and the runtime log
   * all say it, because a reader of the transcript later has nothing else to tell them.
   */
  testMode?: SupervisorTestMode | null;
}

/** The shape of the notice's `details`, as stored in the session entry and read by the card. */
export interface SupervisorNoticeDetails extends SupervisorNoticePayload {
  version: 1;
}

/** The coordinator's own account of where the evaluator's instruction went. */
export type SupervisorNoticeDelivery = "sent" | "queued" | "none";

/** What a coordinator stop ended: the worker's own run, or the watched work it was waiting on. */
export type SupervisorNoticeStopped = "run" | "background_task" | "subagent";

const NOTICE_STOPPED: readonly SupervisorNoticeStopped[] = ["run", "background_task", "subagent"];

export function isSupervisorNoticeStopped(value: unknown): value is SupervisorNoticeStopped {
  return NOTICE_STOPPED.includes(value as SupervisorNoticeStopped);
}

/**
 * The escalation a coordinator row answers.
 *
 * `blocked` is the worker's own marker, `stalled` is the liveness watchdog's, and the last two are the
 * reader's work thresholds in Settings › Supervisor: a background task that stopped making progress, and a
 * subagent that sent no report back. The four are named because the row has to say what was watched — the
 * reader who set 300 seconds for a background task asks a different question of the row than the reader whose
 * worker printed a blocked marker.
 */
export type SupervisorNoticeTrigger = "blocked" | "stalled" | "background_task" | "subagent_silent";

/** The four a stored row may carry, as a check for a `details` payload read back from a session file. */
const NOTICE_TRIGGERS: readonly SupervisorNoticeTrigger[] = ["blocked", "stalled", "background_task", "subagent_silent"];

export function isSupervisorNoticeTrigger(value: unknown): value is SupervisorNoticeTrigger {
  return NOTICE_TRIGGERS.includes(value as SupervisorNoticeTrigger);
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
  if (!isSupervisorNoticeTrigger(candidate.trigger)) return null;
  const instruction = typeof candidate.instruction === "string" && candidate.instruction.trim()
    ? candidate.instruction
    : null;
  // A row written before the delivery was recorded is read from what it does carry: an instruction means the
  // coordinator had one to carry, and the card says so.
  const delivery: SupervisorNoticeDelivery = candidate.delivery === "sent" || candidate.delivery === "queued" || candidate.delivery === "none"
    ? candidate.delivery
    : (instruction ? "sent" : "none");
  return {
    version: 1,
    trigger: candidate.trigger,
    reason: candidate.reason,
    instruction,
    delivery,
    refusedStop: candidate.refusedStop === true,
    stopped: isSupervisorNoticeStopped(candidate.stopped) ? candidate.stopped : null,
    testMode: candidate.testMode === "standin" || candidate.testMode === "judge" ? candidate.testMode : null,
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
    payload.testMode
      // The mode is named in the sentence the worker reads at its next turn: a rehearsal's row must not be
      // read as the supervisor's own judgement, least of all by the worker told to act on it.
      ? `Pi Supervisor, Test Mode (${payload.testMode === "standin" ? "the app answered in place of the evaluator" : "the reader's rehearsal switch"}): an inspection of this conversation produced a confirmed blocker with a next step below.`
      : "Pi Supervisor: an independent read-only evaluator inspected this conversation and recommends the next step below.",
    // What was watched, in one sentence, because the four escalations are four different questions and the
    // reader set two of these thresholds by hand.
    ...(payload.trigger === "background_task"
      ? ["It was opened because this conversation's background task had stopped making progress."]
      : payload.trigger === "subagent_silent"
        ? ["It was opened because a subagent of this conversation had sent no report back."]
        : []),
    "",
    `The evaluator's assessment: ${payload.reason}`,
    "",
    payload.instruction
      ? `The next instruction sent to the worker: ${payload.instruction}`
      : "The evaluator wrote no advice.",
    "",
  ];
  if (payload.stopped === "run") {
    // The stop happened, and this is the only record of it inside the conversation: the run the sentence
    // names is already gone.
    lines.push("The coordinator ended the run on the evaluator's verdict — a confirmed blocker carrying its own next step, on a worker nothing could reach mid-run. The evaluator's instruction is armed and goes to the worker as its next prompt the moment the conversation can take one.");
  } else if (payload.trigger === "stalled") {
    // The row is written only when no stop happened, so this sentence is always the named reason a stalled
    // run was kept: the coordinator ends one on the evaluator's confirmed blocker **carrying its own next
    // step**, and one of those two is missing here.
    lines.push(payload.refusedStop
      ? "The evaluator asked for the run to be ended and the coordinator kept it: a stop needs the evaluator's confirmed blocker and its own next step, and the evaluator wrote no next step."
      : "The coordinator did not end the run: the evaluator's verdict was not a confirmed blocker carrying a next step of its own.");
  } else if (payload.trigger === "background_task" || payload.trigger === "subagent_silent") {
    // A work threshold is the one escalation whose subject is not the worker's run: the conversation handed
    // the work away and is waiting, so the thing that can be stopped is the task, or the child. The row says
    // which happened, because a stopped task leaves nothing behind the reader can read.
    const work = payload.trigger === "background_task" ? "background task" : "subagent";
    const stoppedWork = payload.stopped === "background_task" || payload.stopped === "subagent";
    lines.push((stoppedWork
      ? `The coordinator stopped the ${work} on the evaluator's verdict`
      : `The coordinator left the ${work} running`)
      + (payload.delivery === "sent"
        ? ", and the evaluator's instruction went to the worker as its next prompt: read its next reply for what it did."
        : payload.delivery === "queued"
          ? ", and the worker was inside a run, so the evaluator's instruction is armed for the conversation's next quiet moment."
          : ", and the evaluator wrote no instruction, so the worker was sent nothing."));
  } else {
    lines.push(payload.delivery === "sent"
      // The evaluator wrote a next step and the conversation could take it, so the coordinator carried it:
      // this row is the verdict, and the worker's next prompt is the evaluator's own paragraph.
      ? "The coordinator sent the next instruction to the worker as its next prompt. Read the worker's next reply for what it did with it."
      : payload.delivery === "queued"
        // The worker was inside a run, and a prompt cannot be delivered into one. The instruction is armed,
        // and the conversation's next quiet moment is what releases it — the row says so rather than
        // claiming a delivery that has not happened.
        ? "The worker was inside a run, so the coordinator armed the next instruction for the conversation's next quiet moment; nothing is sent into a run in flight."
        // No instruction: the worker stays where its own reply put it. The coordinator has no sentence of its
        // own to send in the evaluator's place.
        : "No actionable instruction was available, so nothing was sent to the worker and no run was started: the worker keeps waiting for the user's answer.");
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
    delivery: payload.delivery,
    refusedStop: payload.refusedStop === true,
    // What the coordinator stopped, carried in the row: a stopped background task leaves nothing behind the
    // reader can read, so the row is the only record that the stop happened.
    stopped: isSupervisorNoticeStopped(payload.stopped) ? payload.stopped : null,
    evaluatorSessionId: payload.evaluatorSessionId,
    ...(payload.testMode && payload.testMode !== "off" ? { testMode: payload.testMode } : {}),
  };
  return {
    customType: SUPERVISOR_NOTICE_CUSTOM_TYPE,
    content: supervisorNoticeText(details),
    display: true,
    details,
  };
}
