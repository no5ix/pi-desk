import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { agentRunPhase, decideAgentRunStall, isStallEligiblePhase, isStallNoticeOnlyPhase } = await jiti.import("./agent-run-liveness.ts");
const base = { running: true, streaming: false, promptRunning: true, bashRunning: false, compacting: false, retrying: false, runningTools: 0, awaitingInput: false, waitingForMcp: false, waitingForSentinel: false };
test("sentinel_wait is its own phase and never stall-eligible or notice-only", () => {
  assert.equal(agentRunPhase({ ...base, waitingForSentinel: true }), "sentinel_wait");
  assert.equal(isStallEligiblePhase("sentinel_wait"), false);
  assert.equal(isStallNoticeOnlyPhase("sentinel_wait"), false);
  const verdict = decideAgentRunStall({ ...base, waitingForSentinel: true }, { noticeMs: 1000, abortMs: 1000, unboundedCommandMs: 1000 });
  assert.equal(verdict.kind, "none");
});
test("genuine mcp_wait remains stall-eligible", () => {
  assert.equal(agentRunPhase({ ...base, waitingForMcp: true }), "mcp_wait");
  assert.equal(isStallEligiblePhase("mcp_wait"), true);
});
