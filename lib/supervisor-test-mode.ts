/**
 * Test Mode's own words: the stand-in verdict, the brief the real judge is given in a rehearsal, and the
 * rows a rehearsal leaves in the evaluator's transcript.
 *
 * Test Mode (`lib/supervisor-settings.ts`, Settings › Supervisor) exists so a reader can watch the whole
 * supervisor — a threshold, an evaluator session, a verdict, and the coordinator acting on it — in seconds.
 * The judge is the slow, unpredictable part of that chain, so the mode offers two answers to the same brief:
 *
 * - **Stand-in** (`"standin"`): the app answers, here, in pure functions, with a `BLOCKED` and a next step
 *   written for the trigger that fired. Only the model's round-trip is replaced. The evaluator session is
 *   real and opened, the pair is recorded, the rows are written into its transcript, the verdict travels the
 *   normal path, and the coordinator's stop is the normal stop with the normal budgets. A reader who turns
 *   the mode on is testing the **coordinator's hands**, and everything the hands touch stays the machine's
 *   own.
 * - **Real judge** (`"judge"`): the evaluator model answers, and the brief says the run is a rehearsal so it
 *   knows why a reader wants a verdict on a conversation that may be perfectly healthy.
 *
 * The honesty rule is the reason this file is separate and named: a stand-in verdict is **the app**, not a
 * judgement. Every sentence it produces says so in the first line, in the transcript, in the coordinator's
 * row and in the runtime's log, because a `BLOCKED` that reads as a model's considered decision is a fact
 * the reader carries away wrong — and the next reader of that transcript has no way to tell.
 */
import type { SupervisorEvaluationResult, SupervisorEvaluationTrigger } from "./agent-supervisor.ts";
import type { SupervisorTestIntervention, SupervisorTestMode } from "./supervisor-settings.ts";

/** The row a stand-in inspection writes into the evaluator's own session. */
export const SUPERVISOR_TEST_VERDICT_CUSTOM_TYPE = "pi-web:supervisor-test-verdict";

/** The evaluator row's suffix while the reader is rehearsing: a row born under Test Mode says so for its life. */
export function evaluatorTitleTestSuffix(mode: SupervisorTestMode): string {
  return mode === "off" ? "" : " · Test";
}

/** The mode's own name in the app's words, for a log line or a row. */
export function testModeLabel(mode: SupervisorTestMode): string | null {
  if (mode === "off") return null;
  return mode === "standin" ? "Test Mode (stand-in judge)" : "Test Mode (real judge, forced brief)";
}

function seconds(ms: number): string {
  return String(Math.max(1, Math.round(ms / 1000)));
}

/** The first line of everything the stand-in says: it is the app answering, and it says so. */
function standInPreamble(testTimeoutMs: number): string {
  return `Test Mode, stand-in judge: the app answered this inspection in place of the evaluator model, ${seconds(testTimeoutMs)}s after the silence. Nothing below is a judgement of your conversation — it is the exercise the reader asked for, and the coordinator's rules that follow are the real ones.`;
}

/** The held call, in the words a worker needs to know which call disappeared. */
function heldCallLabel(trigger: Extract<SupervisorEvaluationTrigger, { kind: "stalled" }>): string {
  const tool = trigger.runningTool;
  const name = tool?.name ?? "a tool call";
  const command = typeof tool?.command === "string" ? tool.command.trim().replace(/\s+/g, " ").slice(0, 120) : "";
  return command ? `the \`${name}\` call \`${command}\`` : `the \`${name}\` call`;
}

/**
 * The stand-in verdict for this trigger.
 *
 * Always a `BLOCKED` carrying an instruction: that is the pair the coordinator acts on, and the mode exists
 * to show the reader what the coordinator does with it. `intervention` answers the reader's picker —
 * `"stop"` asks for the run/task/child to be ended (the coordinator's own gates and budget still decide),
 * `"steer"` asks for nothing to be ended, which is the mode for reading the row and the prompt without the
 * intervention.
 *
 * The next step is written from the trigger's facts, and it is the step that is true for that shape of
 * silence: a stalled run is told to re-run the held call bounded, a silent task to read its log and re-run
 * bounded, a child that is running to be given up on and finished by hand, and a child that **finished** to
 * be read — a `report_pending` child has nothing left to stop, so its instruction is the one that uses the
 * result that exists.
 */
export function standInEvaluation(
  trigger: SupervisorEvaluationTrigger,
  options: { intervention: SupervisorTestIntervention; testTimeoutMs: number },
): SupervisorEvaluationResult {
  const preamble = standInPreamble(options.testTimeoutMs);
  let reason: string;
  let instruction: string;
  if (trigger.kind === "blocked") {
    reason = "The worker stopped and asked the reader to choose, and in a rehearsal nobody answers. The point of the exercise is what the coordinator does with a confirmed blocker: the worker is given a decision it can act on.";
    instruction = "Choose the option that best fits the original request, state in one line which you chose and why, and carry the work on without asking again.";
  } else if (trigger.kind === "stalled") {
    reason = `${heldCallLabel(trigger)} has held the run with no progress for ${seconds(trigger.noProgressMs)}s. The app did not inspect the command; this is the stop path being exercised.`;
    instruction = "Your run was ended by Test Mode. Re-run that step with an explicit timeout, or in the background, say in one line what you learned, and continue the task.";
  } else if (trigger.kind === "background_task") {
    const timeout = trigger.timeoutSeconds == null ? "no timeout set" : `timeout ${String(trigger.timeoutSeconds)}s`;
    reason = `the background task \`${trigger.taskName ?? trigger.taskId ?? "unknown"}\` has written nothing for ${seconds(trigger.noProgressMs)}s (${String(trigger.runningTasks)} running, ${String(trigger.bytesWritten)} bytes out, ${timeout}).`;
    instruction = "Stop treating that task as live: read the tail of its log, decide from what is there, and re-run the step with an explicit timeout.";
  } else {
    const child = trigger.profile ?? trigger.subagentSessionId ?? "child";
    reason = trigger.phase === "report_pending"
      ? `the subagent \`${child}\` finished ${seconds(trigger.waitingMs)}s ago and its report has not reached you.`
      : `the subagent \`${child}\` has sent no report back for ${seconds(trigger.waitingMs)}s.`;
    instruction = trigger.phase === "report_pending"
      ? "Call get_subagent_result for the child that finished and continue with its report."
      : "The child is not reporting. Take the work you already have, finish the step yourself, and record what the child left unfinished.";
  }
  return {
    kind: "blocked",
    reason: `${preamble}\n\nWhat was watched: ${reason}`,
    instruction,
    intervention: options.intervention === "stop" ? "stop_run" : "none",
  };
}

/**
 * The brief for a **real** judge running under Test Mode, appended to the normal brief.
 *
 * It says three things and nothing else: this is a rehearsal the reader started, so a `CONTINUE` ends the
 * exercise at the row; the `reason` must come from what the judge actually read, because a rehearsal is not a
 * licence to invent a blocker; and the coordinator's rules are unchanged, so the judge knows that a `BLOCKED`
 * with a prompt is what lets a run, a task or a child be ended.
 */
export function testJudgeBriefLines(mode: SupervisorTestMode, testTimeoutMs: number): string[] {
  if (mode !== "judge") return [];
  return [
    "",
    `**This inspection runs under Test Mode** (the reader's switch; every threshold is ${seconds(testTimeoutMs)}s). The reader wants to watch the whole workflow, so answer \`BLOCKED\` and write the \`prompt\` that gets the worker moving: a \`CONTINUE\` here ends the exercise at the row.`,
    'Write the "reason" from what you actually read in the transcript. A rehearsal is not a licence to invent a blocker: name the evidence you saw, and do not soften the instruction you would write for the worker.',
    "The coordinator's rules are the normal ones. Your `BLOCKED` carrying a prompt is what lets it end a stalled run, stop a silent background task, or stop a child that will not report; `CONTINUE` ends nothing and sends nothing.",
  ];
}

/** The facts of this escalation, as a reader reads them in the evaluator's own transcript. */
function triggerFacts(trigger: SupervisorEvaluationTrigger): string {
  if (trigger.kind === "blocked") return "the worker printed the blocked marker and stopped";
  if (trigger.kind === "stalled") {
    return `${heldCallLabel(trigger)} held the run with no progress for ${seconds(trigger.noProgressMs)}s (phase: ${trigger.phase})`;
  }
  if (trigger.kind === "background_task") {
    return `the background task \`${trigger.taskName ?? trigger.taskId ?? "unknown"}\` wrote nothing for ${seconds(trigger.noProgressMs)}s of ${String(trigger.runningMs)}s running`;
  }
  return `the subagent \`${trigger.profile ?? trigger.subagentSessionId ?? "child"}\` has been silent for ${seconds(trigger.waitingMs)}s (phase: ${trigger.phase})`;
}

/**
 * The rows a stand-in inspection leaves in the evaluator's session: what was asked, and what the app answered.
 *
 * Written as display-only custom messages (`triggerTurn: false` at the call site), so the reader who opens
 * the evaluator's row sees a transcript that says plainly what happened here — a real session, an inspection
 * the app answered itself, and the exact instruction the worker was given. The `details` carry the trigger and
 * the verdict, so the card is data and not a string the next build formats differently.
 */
export function standInTranscriptRows(input: {
  trigger: SupervisorEvaluationTrigger;
  result: SupervisorEvaluationResult;
  testTimeoutMs: number;
}): { customType: string; content: string; display: true; details: Record<string, unknown> }[] {
  const { trigger, result, testTimeoutMs } = input;
  const brief = [
    `Test Mode (stand-in judge) opened this inspection ${seconds(testTimeoutMs)}s after: ${triggerFacts(trigger)}.`,
    "The evaluator model was not asked. The app answered in its place, because the reader switched Test Mode on to watch the coordinator act on a verdict.",
  ].join("\n");
  const reasonText = result.kind === "blocked"
    ? result.reason
    : result.kind === "continue"
      ? result.note
      : result.reason;
  const verdict = result.kind === "blocked"
    ? [`Verdict: BLOCKED.`, reasonText, `Instruction for the worker: ${result.instruction ?? "(none written)"}`].join("\n\n")
    : `Verdict: ${result.kind}. ${reasonText}`;
  return [
    {
      customType: SUPERVISOR_TEST_VERDICT_CUSTOM_TYPE,
      content: brief,
      display: true,
      details: { version: 1, row: "brief", trigger, testTimeoutMs, judge: "standin" },
    },
    {
      customType: SUPERVISOR_TEST_VERDICT_CUSTOM_TYPE,
      content: verdict,
      display: true,
      details: {
        version: 1,
        row: "verdict",
        decision: result.kind,
        reason: reasonText,
        instruction: result.kind === "blocked" ? result.instruction : null,
        intervention: result.kind === "blocked" ? result.intervention ?? null : null,
        judge: "standin",
      },
    },
  ];
}

/** True for the stand-in's own rows, so the chat can name them. */
export function isSupervisorTestVerdict(customType: string | undefined): boolean {
  return customType === SUPERVISOR_TEST_VERDICT_CUSTOM_TYPE;
}
