/**
 * Run liveness: what a running agent is doing, and whether it is still moving.
 *
 * A session can report itself busy forever. The SDK keeps `isStreaming` true, and the
 * wrapper's prompt promise outstanding, while the provider request that was supposed to
 * answer never does — a TCP socket the provider stopped feeding, a stdio MCP server that
 * hangs mid `before_agent_start`, an extension that awaits a promise nobody resolves. SSE
 * heartbeats keep flowing (they are this app's own timer, not the model's), so the browser
 * sees a live connection, reconciles against `get_state`, is told "busy", and prints
 * `Waiting for model…` for hours. Nothing in the stack distinguishes that from a slow
 * request, because the only signals available are the SDK's flags.
 *
 * The signals that *do* separate them are the run's own events: a model that answers
 * streams `message_update`, a tool publishes `tool_execution_update`, a retry announces
 * `auto_retry_start`. This module turns those into a phase and a "no progress for…"
 * duration, and decides what to do about it. Rules it is built to keep:
 *
 *  - Heartbeats are never progress. They are counted nowhere here.
 *  - A watchdog never touches a phase whose duration is the user's, or a tool's own
 *    business: an unanswered extension dialog, a running command (bounded by its own
 *    timeout, lib/command-timeout.ts), a compaction, a retry backoff, a subagent report.
 *  - A phase that is demonstrably moving is never touched, however long it lasts: the
 *    clock is the last progress event, not the start of the run.
 *  - Noticing is safe, so it is on by default. Killing is not, so the abort is opt-in
 *    (`PI_WEB_RUN_STALL_ABORT_MS`); 0 — the default — only tells the user.
 *  - A tool and a command are **said out loud** and never stopped by the stall rule: a
 *    long build is a normal thing to wait for, and the run is not the place to decide it
 *    is hung. They are, however, visible now — the silence used to be reported as a bare
 *    "Waiting for model…" and the window had no way to tell a 6-hour command from a
 *    request that answers in six seconds.
 *  - A shell command **with no bound at all** is the one tool case the wrapper does end,
 *    because a command nothing will ever stop is not a long build, it is a held app. That
 *    is not a stall abort and never travels the `abortMs` path: it has its own threshold
 *    (`PI_WEB_RUN_UNBOUNDED_COMMAND_MS`, above the command default so it can never
 *    preempt a bounded command), it is decided from the tool call's own arguments, and it
 *    is enforced outside the tool implementation, so it holds for pi's built-in shell
 *    tool, for the fork's, and for a user extension that owns the `bash` name and
 *    replaces both (preferUserBashExtension in lib/project-command-env.ts).
 */

/** How often the running watchdog looks at the clock while a run is active. */
export const RUN_LIVENESS_TICK_MS = 15_000;

/** 5 minutes of a model request with no event at all is worth saying out loud. */
export const DEFAULT_RUN_STALL_NOTICE_MS = 5 * 60_000;

/**
 * 10 minutes of a running tool or command that has published no event at all is worth
 * saying out loud. It is twice the model's threshold on purpose: a compile, a test run
 * and a migration are all silent for minutes and are not hangs, so the clock has to be
 * patient before it is allowed to look like an accusation.
 */
export const DEFAULT_TOOL_STALL_NOTICE_MS = 10 * 60_000;

/**
 * 45 minutes of silence from a shell command that has no bound: the wrapper ends the run.
 * It sits above the 30-minute command default (lib/command-timeout.ts) for a reason — the
 * default is the first net and this is the second one, and a net that fires before the one
 * above it would be a shorter timeout wearing a disguise. `0` never ends the run.
 */
export const DEFAULT_UNBOUNDED_COMMAND_MS = 45 * 60_000;

/** Aborting a run the user is watching is never the default. */
export const DEFAULT_RUN_STALL_ABORT_MS = 0;

/** Node's `setTimeout`/`setInterval` ceiling; beyond it a timer fires immediately. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * SDK events that prove a run moved. Lifecycle events (`agent_start`, `agent_end`,
 * `agent_settled`, `prompt_done`) are not here: they say a boundary happened, not that
 * work advanced, and `agent_end` in particular is followed by the post-run pipeline.
 * `heartbeat` is a transport keep-alive and is not an SDK event at all.
 */
export const AGENT_PROGRESS_EVENT_TYPES: ReadonlySet<string> = new Set([
  "message_start",
  "message_update",
  "message_end",
  "tool_execution_start",
  "tool_execution_update",
  "tool_execution_end",
  "bash_execution_start",
  "bash_execution_update",
  "bash_execution_end",
  "turn_start",
  "turn_end",
  "compaction_start",
  "compaction_end",
  "branch_summary_start",
  "branch_summary_end",
  "auto_retry_start",
  "auto_retry_end",
  "summarization_retry_scheduled",
  "summarization_retry_attempt_start",
  "summarization_retry_finished",
  "queue_update",
]);

/** True when an SDK event is evidence of progress. */
export function isAgentProgressEvent(event: { type?: unknown }): boolean {
  return typeof event.type === "string" && AGENT_PROGRESS_EVENT_TYPES.has(event.type);
}

/**
 * What a run is busy with, in the order the app reads it. The order matters: a tool call
 * runs *inside* a streaming model turn, so `tool` must win over `waiting_model`, and an
 * unanswered extension dialog parks the run on a promise only a person can settle.
 */
export type AgentRunPhase =
  | "idle"
  | "awaiting_input"
  | "bash"
  | "tool"
  | "compaction"
  | "retry_backoff"
  | "mcp_wait"
  | "waiting_model"
  | "prompt_admission";

export interface AgentRunFlags {
  running: boolean;
  streaming: boolean;
  promptRunning: boolean;
  bashRunning: boolean;
  compacting: boolean;
  retrying: boolean;
  runningTools: number;
  awaitingInput: boolean;
  /** A prompt is waiting for its MCP servers to connect (lib/mcp-host.ts). */
  waitingForMcp: boolean;
}

/** The phase a set of wrapper flags describes. */
export function agentRunPhase(flags: AgentRunFlags): AgentRunPhase {
  if (!flags.running) return "idle";
  if (flags.awaitingInput) return "awaiting_input";
  if (flags.bashRunning) return "bash";
  if (flags.runningTools > 0) return "tool";
  if (flags.compacting) return "compaction";
  if (flags.retrying) return "retry_backoff";
  if (flags.waitingForMcp) return "mcp_wait";
  if (flags.streaming) return "waiting_model";
  return "prompt_admission";
}

/**
 * The phases a stall may be declared in: the run is waiting on a request the app cannot
 * see inside, and nothing the user is doing can explain the silence.
 * * `prompt_admission` is included because that is where a prompt sits while an extension's
 * `before_agent_start` or the SDK's preflight is still deciding — a hung extension shows
 * there. Every other phase is deliberately absent: a command has its own bounded timeout,
 * a compaction and a retry announce themselves, and an extension dialog is the user's.
 */
export const STALL_ELIGIBLE_PHASES: ReadonlySet<AgentRunPhase> = new Set<AgentRunPhase>([
  "waiting_model",
  "mcp_wait",
  "prompt_admission",
]);

export function isStallEligiblePhase(phase: AgentRunPhase): boolean {
  return STALL_ELIGIBLE_PHASES.has(phase);
}

/**
 * The phases that may be **noticed** and are never aborted by the stall rule: a running
 * tool and a running command. Their length is not evidence of a hang — the silence is,
 * and the silence is what the notice says. They were absent from the notice list for the
 * same reason they are absent from the abort list, and that is the half that left a
 * session holding a process for 7h41m reading "Waiting for model…" with no clock: the
 * app knew `phase: "tool"`, the client was told to print a sentence about the model, and
 * nobody said how long.
 *
 * The one thing that ends a run in these phases is the bound rule below, which is not a
 * stall abort: it fires only for a shell command with no bound, on its own threshold.
 */
export const STALL_NOTICE_ONLY_PHASES: ReadonlySet<AgentRunPhase> = new Set<AgentRunPhase>([
  "tool",
  "bash",
]);

export function isStallNoticeOnlyPhase(phase: AgentRunPhase): boolean {
  return STALL_NOTICE_ONLY_PHASES.has(phase);
}

export interface AgentStallThresholds {
  /** Silence that earns a visible notice. `0`: never. */
  noticeMs: number;
  /** Silence that ends the run. `0`: never (the default). */
  abortMs: number;
  /**
   * Silence that earns a notice in a phase that may only be noticed (`tool`, `bash`).
   * `0`: never. Omitted means never, so a caller that has not thought about tools keeps
   * the old behaviour exactly.
   */
  toolNoticeMs?: number;
  /**
   * Silence after which a shell command with **no bound** ends the run. `0`: never.
   * Only consulted with `unboundedCommand: true`.
   */
  unboundedCommandMs?: number;
}

/** The tool call a run is holding, in the shape the liveness report carries. */
export interface AgentRunningTool {
  name: string;
  /**
   * Whether something will stop this command on its own. `false` is the case the bound
   * rule exists for; `undefined` means the question does not apply (a non-shell tool).
   *
   * Answered from the call's arguments alone: a default the tool imposes on its own side is
   * not observable here, and reporting it as a bound is how a built-in-bash command that
   * nothing will stop came to be called bounded (lib/command-timeout.ts).
   */
  bounded: boolean | undefined;
  /**
   * The shell command the call is running, truncated to `MAX_LIVENESS_COMMAND_CHARS`.
   *
   * Read from the call's own arguments for the same reason `bounded` is. It exists so a sentence can
   * name the call it ended: the coordinator's stop tells the worker which command disappeared, and
   * "the `bash` call" is not a fact the worker can act on when it has four of them in the transcript.
   */
  command?: string;
}

export interface AgentToolWatch {
  /** The tool call the run is holding, newest first, or null while none is running. */
  runningTool: AgentRunningTool | null;
  /** The ids of the calls the run holds, in event order, bounded by `MAX_LIVENESS_TOOL_IDS`
   * with the newest kept. */
  toolCallIds: string[];
  /** A shell command is running that nothing will ever stop. */
  unboundedCommand: boolean;
}

export type AgentStallVerdict =
  | { kind: "none"; phase: AgentRunPhase; noProgressMs: number }
  | { kind: "notice"; phase: AgentRunPhase; noProgressMs: number }
  | { kind: "abort"; phase: AgentRunPhase; noProgressMs: number }
  /**
   * A shell command with no bound has been silent past the bound threshold, so the run
   * ends. Distinct from `abort` on purpose: `abort` is the opt-in verdict for a phase
   * where the app cannot see inside a request, and it must never reach a tool or a
   * command. Conflating them would put every long build on the killer's list.
   */
  | { kind: "bound"; phase: AgentRunPhase; noProgressMs: number };

/**
 * One tick of the watchdog.
 *
 * `lastProgressAt` is the clock and `notifiedMs` is the silence of the notice already sent
 * for this run (0 for none), `aborted` says an ending already went out — so repeated ticks
 * of the same stall escalate exactly once and never twice. A run that is not running, in
 * a phase that is neither stall-eligible nor notice-only, or that produced an event inside
 * the window, is `none`.
 *
 * `unboundedCommand: true` says a shell command is running that nothing will stop (the
 * caller decides that from the tool call's own arguments, because no bound the tool
 * implementation refuses can be enforced by the tool implementation). It is the only way
 * a `tool` or `bash` phase ends a run, and it is checked before the abort rule so the
 * stall abort can never be the thing that stops a build.
 */
export function decideAgentRunStall(
  flags: AgentRunFlags,
  options: {
    now: number;
    lastProgressAt: number | null;
    thresholds: AgentStallThresholds;
    unboundedCommand?: boolean;
    notifiedMs?: number;
    aborted?: boolean;
  },
): AgentStallVerdict {
  const phase = agentRunPhase(flags);
  if (!flags.running) return { kind: "none", phase, noProgressMs: 0 };
  const eligible = isStallEligiblePhase(phase);
  const noticeOnly = isStallNoticeOnlyPhase(phase);
  if (!eligible && !noticeOnly) return { kind: "none", phase, noProgressMs: 0 };
  const noProgressMs = options.lastProgressAt === null
    ? 0
    : Math.max(0, options.now - options.lastProgressAt);
  const { noticeMs, abortMs, toolNoticeMs = 0, unboundedCommandMs = 0 } = options.thresholds;
  if (noticeOnly && options.unboundedCommand === true
    && unboundedCommandMs > 0 && noProgressMs >= unboundedCommandMs && options.aborted !== true) {
    return { kind: "bound", phase, noProgressMs };
  }
  // Only the stall-eligible phases reach this line, so a tool or a command can never be
  // aborted by the stall rule however `abortMs` is configured.
  if (eligible && abortMs > 0 && noProgressMs >= abortMs && options.aborted !== true) {
    return { kind: "abort", phase, noProgressMs };
  }
  const noticeThreshold = eligible ? noticeMs : toolNoticeMs;
  if (noticeThreshold > 0 && noProgressMs >= noticeThreshold && (options.notifiedMs ?? 0) < noticeThreshold) {
    return { kind: "notice", phase, noProgressMs };
  }
  return { kind: "none", phase, noProgressMs };
}

/**
 * Parses a liveness environment variable: unset/blank is `fallback`, `0` turns the rule
 * off, and anything over Node's timer ceiling falls back with a warning (a timer that
 * fires instantly is worse than the default).
 */
export function resolveLivenessTimeoutMs(
  settingName: string,
  rawValue: string | undefined,
  fallback: number,
): number {
  if (rawValue === undefined || rawValue.trim() === "") return fallback;
  const parsed = Number(rawValue);
  if (Number.isFinite(parsed) && parsed >= 0 && parsed <= MAX_TIMER_DELAY_MS) return Math.floor(parsed);
  console.warn(`[pi-web] invalid ${settingName} "${rawValue}", falling back to ${fallback} ms`);
  return fallback;
}

/** Silence that earns the "no progress for…" notice. `PI_WEB_RUN_STALL_NOTICE_MS`, `0` disables it. */
export const RUN_STALL_NOTICE_MS = resolveLivenessTimeoutMs(
  "PI_WEB_RUN_STALL_NOTICE_MS",
  process.env.PI_WEB_RUN_STALL_NOTICE_MS,
  DEFAULT_RUN_STALL_NOTICE_MS,
);

/** Silence after which a stalled run is stopped. `PI_WEB_RUN_STALL_ABORT_MS`; `0` (the default) never stops it. */
export const RUN_STALL_ABORT_MS = resolveLivenessTimeoutMs(
  "PI_WEB_RUN_STALL_ABORT_MS",
  process.env.PI_WEB_RUN_STALL_ABORT_MS,
  DEFAULT_RUN_STALL_ABORT_MS,
);

/**
 * Silence that earns the "no progress for…" notice while a tool or a command runs.
 * `PI_WEB_RUN_TOOL_NOTICE_MS`, `0` disables it. It never stops anything: see
 * `STALL_NOTICE_ONLY_PHASES`.
 */
export const RUN_TOOL_STALL_NOTICE_MS = resolveLivenessTimeoutMs(
  "PI_WEB_RUN_TOOL_NOTICE_MS",
  process.env.PI_WEB_RUN_TOOL_NOTICE_MS,
  DEFAULT_TOOL_STALL_NOTICE_MS,
);

/**
 * Silence after which a shell command that has no bound at all ends the run.
 * `PI_WEB_RUN_UNBOUNDED_COMMAND_MS`; `0` never ends it. Deliberately separate from
 * `RUN_STALL_ABORT_MS`, which is opt-in and must stay off: this one is a bound, not a
 * guess about a request, and it applies only to commands no timeout will ever reach.
 */
export const RUN_UNBOUNDED_COMMAND_MS = resolveLivenessTimeoutMs(
  "PI_WEB_RUN_UNBOUNDED_COMMAND_MS",
  process.env.PI_WEB_RUN_UNBOUNDED_COMMAND_MS,
  DEFAULT_UNBOUNDED_COMMAND_MS,
);

/** How many live tool call ids one liveness snapshot carries. The wrapper's tool-event map
 * is bounded by the run itself; this bounds what crosses the wire on every state read. The
 * newest ids are the ones kept: a page looks at the call it is watching, and a bound that cut
 * from the tail would hide that visible call while naming older ones, and its card would
 * conclude "cancelled" over a command the runtime is running. */
export const MAX_LIVENESS_TOOL_IDS = 16;
/**
 * How much of a running shell command the liveness report carries.
 *
 * A command preview exists to be *quoted* — in the coordinator's stop prompt and in its log line — so it
 * is a sentence's worth, not a transcript: a `yes | tee` one-liner or a base64 blob must not become the
 * body of a prompt the worker is sent.
 */
export const MAX_LIVENESS_COMMAND_CHARS = 240;

/** The stall report `get_state` carries, and the browser reconciles from. */
export interface AgentRunLiveness {
  phase: AgentRunPhase;
  /** The last progress event of the current run; null while nothing runs. */
  lastProgressAt: number | null;
  noProgressMs: number;
  /** The notice has been sent for this run, and said how much silence it saw. */
  stalledMs: number;
  noticeMs: number;
  abortMs: number;
  /** The notice threshold for a running tool or command. */
  toolNoticeMs?: number;
  /**
   * The tool call the runtime is holding right now, and whether anything will stop it.
   *
   * This is the client's answer to a tool card that has no result: the card used to
   * conclude "cancelled" from `!isStreaming && !result`, so a command the runtime is
   * still running painted a finished card over a live process. A row that has this knows
   * the call is held, not over.
   */
  runningTool?: AgentRunningTool | null;
  /**
   * The ids of the tool calls the run is holding, bounded to `MAX_LIVENESS_TOOL_IDS`.
   *
   * The client draws one card per tool call and paints a finished, resultless one as
   * "cancelled". A reload replays no events, so the only thing that can tell a reloaded
   * page that this card's call is **live under the run** is the server's own list.
   */
  runningToolCallIds?: string[];
  /** A shell command is running that nothing will stop on its own. */
  unboundedCommand?: boolean;
}
