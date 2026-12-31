import assert from "node:assert/strict";
import { withoutHostLaunchCoordinates } from "./test-host-coordinates.mjs";

// The Pi app's shell exports the runtime's launch coordinates; this file owns its
// spawn path and assumes no host launcher. See the helper for why that matters.
withoutHostLaunchCoordinates();
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { createPluginWorkerHost } from "../sandbox/plugin-worker-host.mjs";
import { createPluginWorkerProxyExtension } from "../sandbox/plugin-worker-extension.ts";
import { resolveSessionPluginExtensionPaths } from "../sandbox/plugin-worker-plan.ts";
import { SettingsManager } from "@earendil-works/pi-coding-agent";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { BackgroundTaskHostClient } = await jiti.import("./host-client.ts");

const until = async (read, label) => {
  const deadline = Date.now() + 10000;
  let value;
  while (Date.now() < deadline) {
    value = await read();
    if (value?.done) return value.value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(label + ": " + JSON.stringify(value));
};

test("real background extension is authoritative in the worker and readable by the host client", async () => {
  const discovery = await resolveSessionPluginExtensionPaths(process.cwd(), process.cwd(), SettingsManager.inMemory(), process.cwd());
  const entry = discovery.unsandboxedPaths.find((path) => path.includes("pi-background-tasks") && path.endsWith("background-tasks.js"));
  if (!entry) return;
  const root = await mkdtemp(join(tmpdir(), "pi-bg-dual-"));
  let client;
  let host;
  try {
    const rawBus = createEventBus();
    let actionHandler;
    host = createPluginWorkerHost({ sendEvent: (frame) => { void actionHandler?.({ method: "host.event", args: frame }); } });
    const registry = {
      ensureSession: async () => {}, getGeneration: () => 1,
      setPluginActionHandler: (_id, handler) => { actionHandler = handler; },
      callPluginWorker: async (_id, op, payload, options = {}) => {
        const requestHost = (method, args) => options.onHostRequest?.({ method, args });
        if (op === "plugins.init") return host.initialize(payload);
        if (op === "plugins.settings") return host.setSettings(payload.settings);
        if (op === "plugins.event") return host.emit(payload, undefined, requestHost);
        if (op === "plugins.bus") return host.emitBus(payload, undefined, requestHost);
        if (op === "plugins.call") return host.call(payload, undefined, undefined, requestHost);
        throw new Error("unexpected operation " + op);
      },
    };
    const sessionContext = {
      cwd: root,
      sessionManager: { getSessionId: () => "dual-session", getLeafId: () => undefined, getEntries: () => [], getBranch: () => [] },
      isProjectTrusted: () => true, hasUI: false, isIdle: () => true,
    };
    const extension = createPluginWorkerProxyExtension({
      ownerSessionId: "dual-session", registry, paths: [entry], cwd: root,
      allowedRoots: [root, join(process.cwd(), "packages", "pi-background-tasks")], projectTrusted: true,
      eventBus: rawBus, prepareSessionStart: true, sessionStartContext: sessionContext,
    });
    const bus = extension.eventBus;
    const tools = new Map();
    const pi = {
      events: { emit: (channel, payload) => bus.emit(channel, payload), on: (channel, handler) => bus.on(channel, handler) },
      on: (channel, handler) => bus.on(channel, handler),
      getActiveTools: () => [], getAllTools: () => [], getCommands: () => [], getSettings: () => ({}),
      registerTool: (definition) => tools.set(definition.name, definition), registerCommand() {}, registerShortcut() {}, refreshTools() {},
    };
    await extension(pi);
    assert.ok(tools.has("bg_run"), "worker did not register bg_run");
    client = new BackgroundTaskHostClient(bus, { clientId: "dual-test", requestTimeoutMs: 3000, logRequestTimeoutMs: 3000 });
    assert.ok(await client.ensureLease(), "host client could not lease the worker registry");
    const ctx = { ...sessionContext, ui: { notify() {} } };
    const started = await tools.get("bg_run").execute("call-1", {
      name: "dual instance", command: "printf dual-output; sleep 5", isAgent: false, notifyOnCompletion: false,
    }, undefined, undefined, ctx);
    const taskId = started.details?.task?.id;
    assert.ok(taskId, "bg_run returned no task id");
    const listed = await until(async () => {
      const result = await client.list();
      return { done: result.tasks.some((item) => item.task.id === taskId && item.task.status === "running"), value: result };
    }, "running task was not visible to the host client");
    assert.ok(listed.tasks.some((item) => item.task.id === taskId));
    const logs = await client.logs(taskId);
    assert.match(logs.text, /dual-output|output/i);
    await client.stop(taskId);
    const stopped = await until(async () => {
      const result = await client.detail(taskId);
      return { done: result.task.task.status === "killed", value: result };
    }, "stop did not reach the authoritative registry");
    assert.equal(stopped.task.task.status, "killed");

    const rerun = await client.rerun(taskId);
    assert.ok(rerun.task.id && rerun.task.id !== taskId, "rerun did not create a new task");
    await client.stop(rerun.task.id);
    await until(async () => {
      const result = await client.detail(rerun.task.id);
      return { done: result.task.task.status === "killed", value: result };
    }, "rerun cleanup did not settle");

    const start = async (name, command, callId) => {
      const result = await tools.get("bg_run").execute(callId, { name, command, isAgent: false, notifyOnCompletion: false }, undefined, undefined, ctx);
      return result.details.task.id;
    };
    const successfulId = await start("dual success", "printf success", "call-2");
    await until(async () => {
      const result = await client.detail(successfulId);
      return { done: result.task.task.status === "completed", value: result };
    }, "successful completion did not reach the host client");
    assert.equal((await client.list()).counts.running, 0, "running count did not decrease after completion");

    const failedId = await start("dual failure", "exit 7", "call-3");
    await until(async () => {
      const result = await client.detail(failedId);
      return { done: result.task.task.status === "failed", value: result };
    }, "failure did not reach the host client");
    const beforeSeen = await client.list();
    assert.ok(beforeSeen.counts.unseenFailed >= 1, "failure did not increase unseen failures");
    await client.markSeen([failedId]);
    const afterSeen = await client.list();
    assert.equal(afterSeen.counts.unseenFailed, beforeSeen.counts.unseenFailed - 1);
    assert.equal((await client.detail(failedId)).task.seen, true);

    const first = await start("dual stop all one", "sleep 5", "call-4");
    const second = await start("dual stop all two", "sleep 5", "call-5");
    await client.stopAll([first, second]);
    for (const id of [first, second]) {
      await until(async () => {
        const result = await client.detail(id);
        return { done: result.task.task.status === "killed", value: result };
      }, "stop-all did not reach the authoritative registry");
    }
  } finally {
    client?.dispose();
    await host?.shutdown();
    // The extension settles durable metadata writes asynchronously during shutdown.
    await new Promise((resolve) => setTimeout(resolve, 250));
    await rm(root, { recursive: true, force: true });
  }
});
