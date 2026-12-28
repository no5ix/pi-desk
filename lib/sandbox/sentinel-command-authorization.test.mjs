import assert from "node:assert/strict";
import test from "node:test";
import { authorizeSentinelCommand } from "./sentinel-command-authorization.mjs";

test("shared command authorization forwards the full analysis and execution context", async () => {
  const controller = new AbortController();
  let request;
  const result = await authorizeSentinelCommand({
    command: "touch /tmp/outside.txt",
    cwd: "/workspace",
    env: { PATH: process.env.PATH ?? "" },
    signal: controller.signal,
    workspaceRoots: ["/workspace"],
    executionBoundary: "host-approved-background-task",
    requestSentinelApproval: async (value) => {
      request = value;
      return { decision: "approve", requestId: "sentinel-request-1" };
    },
  });
  assert.equal(result.approval.requestId, "sentinel-request-1");
  assert.equal(result.analysis.requiresSentinel, true);
  assert.equal(request.command, "touch /tmp/outside.txt");
  assert.equal(request.analysis, result.analysis);
  assert.equal(request.signal, controller.signal);
  assert.equal(request.executionBoundary, "host-approved-background-task");
});

test("shared command authorization fails closed on denial and on a missing required reviewer", async () => {
  await assert.rejects(
    authorizeSentinelCommand({
      command: "touch /tmp/outside.txt",
      cwd: "/workspace",
      workspaceRoots: ["/workspace"],
      requestSentinelApproval: async () => ({ decision: "deny", reason: "policy denied", requestId: "denied" }),
    }),
    /policy denied/,
  );
  await assert.rejects(
    authorizeSentinelCommand({
      command: "touch /tmp/outside.txt",
      cwd: "/workspace",
      workspaceRoots: ["/workspace"],
      requireApprovalWhenMissing: true,
    }),
    /Sentinel approval is unavailable/,
  );
});

test("non-sensitive commands do not invoke Sentinel", async () => {
  let calls = 0;
  const result = await authorizeSentinelCommand({
    command: "printf hello",
    cwd: "/workspace",
    workspaceRoots: ["/workspace"],
    requestSentinelApproval: async () => {
      calls += 1;
      return { decision: "approve", requestId: "unused" };
    },
  });
  assert.equal(calls, 0);
  assert.equal(result.approval, undefined);
  assert.equal(result.cancelled, false);
});
