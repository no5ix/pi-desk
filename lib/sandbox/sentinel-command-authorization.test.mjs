import assert from "node:assert/strict";
import test from "node:test";
import { authorizeSentinelCommand, requestSentinelAuthorization } from "./sentinel-command-authorization.mjs";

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

test("shared Sentinel authorization validates structured operations and approval request identity", async () => {
  const operation = {
    kind: "file.write",
    path: "/tmp/outside.txt",
    content: "reviewed bytes",
  };
  let request;
  const result = await requestSentinelAuthorization({
    requestSentinelApproval: async (value) => {
      request = value;
      return { decision: "approve", requestId: "structured-request-1" };
    },
    request: {
      command: "Pi Desk structured file.write operation",
      cwd: "/workspace",
      analysis: { complete: true, reasons: ["outside writable roots"], paths: [operation.path] },
      operation,
      executionBoundary: "host-approved-file-operation",
    },
  });
  assert.equal(result.approval.requestId, "structured-request-1");
  assert.equal(request.operation, operation);
  assert.equal(request.executionBoundary, "host-approved-file-operation");
});

test("shared Sentinel authorization treats cancellation and malformed approvals as failures", async () => {
  const controller = new AbortController();
  const cancelled = requestSentinelAuthorization({
    signal: controller.signal,
    request: { command: "touch /tmp/outside.txt" },
    requestSentinelApproval: async () => {
      controller.abort();
      return { decision: "approve", requestId: "too-late" };
    },
  });
  await assert.rejects(cancelled, /cancelled|aborted/i).catch(async (error) => {
    // The helper reports cancellation as a result, not an approval. Verify the
    // cancellation state directly instead of treating it as a policy denial.
    assert.fail(error.message);
  });

  await assert.rejects(
    requestSentinelAuthorization({
      requestSentinelApproval: async () => ({ decision: "approve", requestId: "" }),
      request: { command: "touch /tmp/outside.txt" },
    }),
    /Sentinel denied this operation/,
  );
});
