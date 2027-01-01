// The web process's side of the moved scheduler.
//
// `PI_CODING_AGENT_DIR` is pointed at a temporary directory before anything is imported: the web
// fallback scheduler takes the lease and writes run records, and a test must not do that to the
// user's real schedule.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const agentDir = mkdtempSync(join(tmpdir(), "pi-desk-bridge-agent-"));
process.env.PI_CODING_AGENT_DIR = agentDir;

const jiti = createJiti(import.meta.url);
const { setRuntimeRequestHandlerForTests } = await jiti.import("../runtime-client.ts");
const bridge = await jiti.import("./runtime-bridge.ts");
const { stopScheduler } = await jiti.import("./index.ts");

// The bridge's boot, pinned as the product needs it. The state initializer's `release` and
// `startScheduledTaskBridge`'s already-started guard must agree, or the very first call - the
// one `instrumentation-node.ts` makes at server boot - early-returns and the process is born
// with no frame forwarder, no owner probe and no fallback rule: the runtime fires a Send Later
// run and the web page never hears about it, so the sidebar's synthetic Send Later row sits
// beside the conversation's running row - the duplicated session. probeSeq is bumped
// synchronously at the top of probeRuntime, so the boot probe's presence is observable here.
test("a fresh process's startScheduledTaskBridge starts: the boot probe runs", () => {
  bridge.startScheduledTaskBridge();
  const state = (globalThis)[Symbol.for("pi-web:scheduled-task-runtime-bridge")];
  assert.ok(state, "the bridge state exists");
  assert.ok(state.probeSeq >= 1, "the boot probe ran - the guard let the first start through");
});

test.after(async () => {
  bridge.releaseScheduledTaskBridge();

  await stopScheduler();
  setRuntimeRequestHandlerForTests(null);
  delete process.env.PI_CODING_AGENT_DIR;
  rmSync(agentDir, { recursive: true, force: true });
});

/**
 * The page talks to a scheduler that lives in another process. What has to hold: the page is told
 * who owns the clock and why, the actions go to the owner, and a runtime that cannot schedule does
 * not leave the schedule with no owner.
 */

const runtimeStatusAnswer = {
  kind: "runtime",
  pid: 4242,
  owner: true,
  ownerInfo: { ownerPid: 4242, alive: true, fresh: true },
  activeRuns: 0,
  tickMs: 30_000,
  enabled: true,
  ownerMode: "auto",
};

test("the runtime owns the clock, so this process stays idle", async () => {
  const methods = [];
  setRuntimeRequestHandlerForTests(async (method, params) => {
    methods.push({ method, params });
    if (method === "scheduledTasks.status") return runtimeStatusAnswer;
    if (method === "scheduledTasks.tick") return runtimeStatusAnswer;
    throw new Error(`unexpected method ${String(method)}`);
  });
  bridge.startScheduledTaskBridge();
  const snapshot = await bridge.refreshSchedulerOwner();
  assert.equal(snapshot.ownerKind, "runtime", "the runtime answered, so the runtime owns it");
  assert.equal(snapshot.owner, true);
  assert.equal(snapshot.reason, "runtime-supported");
  assert.equal(snapshot.webSchedulerRunning, false, "this process ticks nothing");
  assert.ok(methods.some((call) => call.method === "scheduledTasks.status"));
});

test("run now and takeover travel to the runtime that owns the schedule", async () => {
  const calls = [];
  setRuntimeRequestHandlerForTests(async (method, params) => {
    calls.push({ method, params });
    if (method === "scheduledTasks.status") return runtimeStatusAnswer;
    if (method === "scheduledTasks.runNow") return { run: { id: "run-9", taskId: params.taskId, status: "running" } };
    if (method === "scheduledTasks.takeover") return false;
    throw new Error(`unexpected method ${String(method)}`);
  });
  const started = await bridge.runScheduledTaskNow("t-1");
  assert.equal(started.run.id, "run-9");
  assert.equal(await bridge.takeoverScheduledTaskScheduler(), false, "a refusal is the runtime's answer, passed through");
  assert.deepEqual(calls.map((call) => call.method), ["scheduledTasks.runNow", "scheduledTasks.takeover"]);
});

test("a runtime with no scheduler moves the clock to this process, and the reason is named", async () => {
  bridge.releaseScheduledTaskBridge();
  const error = new Error("unknown method scheduledTasks.status");
  error.code = "unknown_method";
  setRuntimeRequestHandlerForTests(async () => { throw error; });
  bridge.startScheduledTaskBridge();
  const snapshot = await bridge.refreshSchedulerOwner();
  assert.equal(snapshot.ownerKind, "web", "a runtime that cannot schedule does not get the clock");
  assert.equal(snapshot.webSchedulerRunning, true, "the fallback clock started in this process");
  assert.match(snapshot.reason, /runtime-absent|runtime-unsupported/, "and the page can say which case it is");
  await stopScheduler();
});
