import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const states = await jiti.import("./agent-run-states.ts");
const liveness = await jiti.import("./agent-run-liveness.ts");

const { AGENT_PROGRESS_EVENT_TYPES, isAgentProgressEvent, AGENT_RUN_PHASES, isAgentRunPhase } = states;

test("the progress rule counts events, never the transport", () => {
  const moving = [
    "message_start", "message_update", "message_end",
    "tool_execution_start", "tool_execution_update", "tool_execution_end",
    "bash_execution_start", "bash_execution_update", "bash_execution_end",
    "turn_start", "turn_end",
    "compaction_start", "compaction_end",
    "branch_summary_start", "branch_summary_end",
    "auto_retry_start", "auto_retry_end",
    "summarization_retry_scheduled", "summarization_retry_attempt_start", "summarization_retry_finished",
    "queue_update",
  ];
  for (const type of moving) {
    assert.equal(isAgentProgressEvent({ type }), true, `${type} is evidence that work advanced`);
  }
  // A heartbeat is this app's own timer; the lifecycle events say a boundary happened, and
  // `agent_end` is followed by the post-run pipeline. None of them is a run moving.
  for (const type of ["heartbeat", "connected", "stream_gap", "agent_start", "agent_end",
    "agent_settled", "prompt_done", "session_info_changed", "extension_ui_request", "agent_stalled"]) {
    assert.equal(isAgentProgressEvent({ type }), false, `${type} is not evidence that work advanced`);
  }
  assert.equal(isAgentProgressEvent({}), false);
  assert.equal(isAgentProgressEvent({ type: 7 }), false);
});

test("the watchdog and the page answer the progress question with one set", () => {
  // Two rules is the bug: a page that counts progress its own way clears a silence the
  // server still stands behind, or keeps accusing a run the server has released.
  assert.equal(liveness.AGENT_PROGRESS_EVENT_TYPES, AGENT_PROGRESS_EVENT_TYPES);
  assert.equal(liveness.isAgentProgressEvent, isAgentProgressEvent);
  assert.equal(liveness.AGENT_RUN_PHASES, AGENT_RUN_PHASES);
  assert.equal(liveness.isAgentRunPhase, isAgentRunPhase);
});

test("every phase the watchdog answers is a phase the client can name", () => {
  const expected = ["idle", "awaiting_input", "bash", "tool", "compaction", "retry_backoff",
    "mcp_wait", "sentinel_wait", "waiting_model", "prompt_admission"];
  assert.deepEqual([...AGENT_RUN_PHASES], expected);
  for (const phase of expected) {
    assert.equal(isAgentRunPhase(phase), true, phase);
    assert.equal(liveness.agentRunPhase({
      running: phase !== "idle",
      streaming: phase === "waiting_model",
      promptRunning: phase !== "idle",
      bashRunning: phase === "bash",
      compacting: phase === "compaction",
      retrying: phase === "retry_backoff",
      runningTools: phase === "tool" ? 1 : 0,
      awaitingInput: phase === "awaiting_input",
      waitingForMcp: phase === "mcp_wait",
      waitingForSentinel: phase === "sentinel_wait",
    }), phase);
  }
  // A value from a wire this build does not know is not a phase, and the mirror falls back
  // to the bare clock rather than to a claim about the model.
  for (const value of [undefined, null, "quantum_flux", "", 7]) {
    assert.equal(isAgentRunPhase(value), false, String(value));
  }
});

test("the shared vocabulary reads no server environment", () => {
  // This is why the module exists: the page imports it, and a client bundle that loaded
  // lib/agent-run-liveness.ts would resolve the watchdog's thresholds from `process.env`.
  const source = readFileSync(new URL("./agent-run-states.ts", import.meta.url), "utf8");
  // Prose may name the variable; code may not read it.
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\/\/.*$/gm, "");
  assert.doesNotMatch(code, /process\.env/,
    "no server environment in a module the browser imports");
});
