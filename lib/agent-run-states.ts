/**
 * The shared vocabulary of a running conversation: the phases a run answers with, and which
 * SDK events prove it moved.
 *
 * Two consumers, one answer. The watchdog (lib/agent-run-liveness.ts) decides a stall from
 * these; the page mirrors that stall and must clear it by the *same* progress rule, and name
 * it by the same phase list, or a browser clears a silence the server still stands behind,
 * keeps one the server has dropped, or reads a phase it was never told.
 *
 * This is its own module because the watchdog resolves its thresholds from `process.env` at
 * load, and a client bundle has no business reading the server's environment to answer a
 * question about an event it is already holding. The watchdog re-exports everything here, so
 * every server import stays where it is.
 */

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
  | "sentinel_wait"
  | "waiting_model"
  | "prompt_admission";

/** Every phase, in the order `agentRunPhase` answers them. */
export const AGENT_RUN_PHASES: readonly AgentRunPhase[] = [
  "idle",
  "awaiting_input",
  "bash",
  "tool",
  "compaction",
  "retry_backoff",
  "mcp_wait",
  "sentinel_wait",
  "waiting_model",
  "prompt_admission",
];

/**
 * Whether a value from the wire is one of the phases.
 *
 * The client mirrors a phase it is told, and a phase it does not know must not become a
 * sentence: `chat.stalledModel` is chosen by the phase, so an unknown one falls back to the
 * generic "no progress for…" words rather than to a claim about the model.
 */
export function isAgentRunPhase(value: unknown): value is AgentRunPhase {
  return typeof value === "string" && (AGENT_RUN_PHASES as readonly string[]).includes(value);
}

/**
 * SDK events that prove a run moved. Lifecycle events (`agent_start`, `agent_end`,
 * `agent_settled`, `prompt_done`) are not here: they say a boundary happened, not that work
 * advanced, and `agent_end` in particular is followed by the post-run pipeline.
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
