import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const testAgentDir = await mkdtemp(join(tmpdir(), "pi-web-longrun-agent-"));
process.env.PI_CODING_AGENT_DIR = testAgentDir;
const jiti = createJiti(import.meta.url, { tsconfigPaths: true, moduleCache: false });
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
const { createLivenessHarness } = await jiti.import("./run-liveness-test-harness.mjs");
const { makeInner, watch } = createLivenessHarness(AgentSessionWrapper);
after(async () => {
  if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
  await rm(testAgentDir, { recursive: true, force: true });
});
function runCommand(inner, t, event) {
  inner.emit({ type: "tool_execution_start", ...event });
  t.mock.timers.tick(300_000);
  inner.emit({ type: "tool_execution_end", toolCallId: event.toolCallId, toolName: event.toolName, ...(event.parentToolCallId ? { parentToolCallId: event.parentToolCallId } : {}) });
}
test("only shell tools are collected; nested shell yes, nested non-shell no", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_000_000 });
  const inner = makeInner();
  const seen = watch(inner, t);
  runCommand(inner, t, { toolCallId: "c1", toolName: "bash", args: { command: "./build.sh" } });
  runCommand(inner, t, { toolCallId: "c2", toolName: "mcp_custom_tool", args: { command: "./should-not-collect.sh" } });

  // The SDK only emits nested execution events while their parent tool call is
  // active. Model a real non-shell parent (for example codemode) so the test
  // exercises nested-shell collection rather than an orphaned child frame.
  inner.emit({
    type: "tool_execution_start",
    toolCallId: "parent",
    toolName: "codemode",
    args: { code: "await tools.bash()" },
  });
  runCommand(inner, t, { toolCallId: "parent/1", parentToolCallId: "parent", toolName: "bash", args: { command: "./nested.sh" } });
  runCommand(inner, t, { toolCallId: "parent/2", parentToolCallId: "parent", toolName: "custom_tool", args: { command: "./nested-no.sh" } });
  inner.emit({ type: "tool_execution_end", toolCallId: "parent", toolName: "codemode" });

  const ids = seen.wrapper.longRunningCommandSnapshot().map((r) => r.id);
  assert.deepEqual(ids.sort(), ["foreground:c1", "foreground:parent/1"]);
  // Acknowledging one batch leaves the other record for the next cycle.
  seen.wrapper.acknowledgeLongRunningCommands(["foreground:c1"]);
  assert.deepEqual(seen.wrapper.longRunningCommandSnapshot().map((r) => r.id), ["foreground:parent/1"]);
});
