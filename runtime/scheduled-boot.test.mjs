import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

import {
  REPO_ROOT,
  RUNTIME_START_ARGS,
  probeEndpoint,
  readEndpointRecord,
  runtimeLogPath,
  stopRuntime,
} from "../bin/runtime.mjs";
import { providerFreeEnv } from "../scripts/test-platform.mjs";

const jiti = createJiti(import.meta.url);
const store = await jiti.import("../lib/scheduled-tasks/store.ts");

const TASK_ID = "00000000-0000-4000-8000-0000000000b1";

/**
 * The acceptance criterion, measured in a process: **a scheduled task fires while no web server is
 * running.**
 *
 * There is no Next process in this test at all. A real runtime is spawned for a throwaway state
 * directory, the store holds one `once` task whose moment has already passed, and the runtime's own
 * scheduler has to notice it. The provider environment is scrubbed (`providerFreeEnv`), so the run
 * cannot reach a model: the point is not what the conversation says, it is that a *run record with
 * the runtime's pid as its owner exists* in a store no web process ever opened. The announcement is
 * switched off here (`PI_RUNTIME_SCHEDULER_ANNOUNCE=0`) so a test never raises a notification on the
 * user's machine; the claim-and-deliver path is measured in `lib/scheduled-tasks/announce.test.mjs`.
 *
 * The runtime is stopped the user's way, over its own socket, by `stopRuntime`. Nothing is signalled
 * and no socket is unlinked (AGENTS §7).
 */

const BOOT_TIMEOUT_MS = 90_000;
const RUN_TIMEOUT_MS = 120_000;

function envFor(agentDir, cwd) {
  const env = providerFreeEnv();
  // The coordinates this shell may export belong to another checkout. Left in place, a test runtime
  // would answer the user's endpoint record - the socket-keying trap `lib/runtime-endpoint.ts` names.
  for (const name of [
    "PI_RUNTIME_CWD",
    "PI_RUNTIME_PROJECT_ROOT",
    "PI_RUNTIME_LOG",
    "PI_RUNTIME_ENDPOINT_FILE",
    "PI_RUNTIME_STATE_DIR",
    "PI_RUNTIME_SOCKET_DIR",
    "PI_RUNTIME_TRANSPORT",
    "PI_WEB_DISABLE_SCHEDULER",
    "PI_SCHEDULER_OWNER",
    "PI_RUNTIME_SCHEDULER_ANNOUNCE",
  ]) {
    delete env[name];
  }
  return {
    ...env,
    PI_CODING_AGENT_DIR: agentDir,
    PI_RUNTIME_STATE_DIR: agentDir,
    PI_RUNTIME_SOCKET_DIR: agentDir,
    PI_RUNTIME_CWD: cwd,
    PI_RUNTIME_PROJECT_ROOT: REPO_ROOT,
    PI_SCHEDULER_OWNER: "runtime",
    PI_RUNTIME_SCHEDULER_ANNOUNCE: "0",
  };
}

async function waitFor(predicate, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await predicate();
    if (last) return last;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`timed out after ${String(timeoutMs)}ms waiting for ${what}`);
}

test("a scheduled task fires in the runtime process with no web server running", async (t) => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-desk-headless-agent-"));
  const cwd = mkdtempSync(join(tmpdir(), "pi-desk-headless-cwd-"));
  const lease = await jiti.import("../lib/scheduled-tasks/lease.ts");
  const leaseInfo = () => lease.readLeaseInfo(store.scheduledTasksDir(agentDir), { now: new Date(), alive: () => true });
  const env = envFor(agentDir, cwd);
  const logPath = runtimeLogPath(cwd, env);

  // A moment that has already passed: the runtime's scheduler must take it on its first pass.
  store.mutateTasks((tasks) => {
    tasks.push({
      id: TASK_ID,
      name: "headless",
      prompt: "say nothing",
      cwd,
      schedule: { kind: "once", at: new Date(Date.now() - 60_000).toISOString() },
      toolPreset: "read-only",
      maxDurationMin: 5,
      enabled: true,
      createdAt: new Date(Date.now() - 120_000).toISOString(),
      updatedAt: new Date(Date.now() - 120_000).toISOString(),
      consecutiveFailures: 0,
    });
    return { tasks, result: null };
  }, agentDir);

  const child = spawn(process.execPath, RUNTIME_START_ARGS, {
    cwd: REPO_ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const output = [];
  child.stdout.on("data", (chunk) => output.push(String(chunk)));
  child.stderr.on("data", (chunk) => output.push(String(chunk)));
  const text = () => output.join("");

  t.after(async () => {
    // The user's way: over the socket, with its own token. Never a signal, never a socket unlink.
    await stopRuntime({ cwd, env }).catch(() => undefined);
    await waitFor(() => (child.exitCode !== null || child.signalCode !== null ? true : null), 30_000, "the runtime to exit")
      .catch(() => child.kill("SIGTERM"));
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  const record = await waitFor(async () => {
    const candidate = readEndpointRecord(cwd, env);
    const probe = await probeEndpoint(candidate);
    return probe.live ? candidate : null;
  }, BOOT_TIMEOUT_MS, `the runtime endpoint record (log: ${logPath}; output: ${text().slice(-400)})`);

  assert.equal(record.pid, child.pid, "the endpoint record names the runtime this test started");

  // The clock is this process's, and the lease says so by pid: that is the fact the web process's
  // fallback rule reads, and the reason the page can promise a 03:00 run with the server shut.
  const owner = await waitFor(() => {
    const info = leaseInfo();
    return info && info.pid === child.pid ? info : null;
  }, RUN_TIMEOUT_MS, `the scheduler lease owned by pid ${String(child.pid)}`);
  assert.equal(owner.alive, true);
  assert.equal(owner.fresh, true);

  // The run record exists in a store no web process ever opened. Its outcome is not the point - with
  // the provider environment scrubbed there is no model, so it ends failed - and that is the proof
  // the runner ran: a real attempt, recorded, headlessly.
  const runs = await waitFor(() => {
    const list = store.listRuns(TASK_ID, agentDir);
    const finished = list.find((run) => run.status !== "running");
    return finished ? list : null;
  }, RUN_TIMEOUT_MS, `a finished run record for ${TASK_ID}; runtime output: ${text().slice(-600)}`);
  const run = runs[runs.length - 1];
  assert.equal(run.taskId, TASK_ID);
  assert.ok(["failed", "succeeded", "aborted"].includes(run.status), `the run settled (${run.status})`);
  const task = store.getTask(TASK_ID, agentDir);
  // The slot is claimed in the task record before the run starts, so a second owner (the web
  // fallback, a restart) cannot fire the same moment a second time.
  assert.equal(task.lastScheduledFor, run.scheduledFor, "the task records the moment it ran");

  // The boot line says the scheduler is running, because a silent owner is indistinguishable from a
  // missing one when the user is reading a log at 03:00.
  assert.match(text(), /scheduler/i);
});
