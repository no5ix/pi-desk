import assert from "node:assert/strict";
import { withoutHostLaunchCoordinates } from "./test-host-coordinates.mjs";

// The Pi app's shell exports the runtime's launch coordinates; this file owns its
// spawn path and assumes no host launcher. See the helper for why that matters.
withoutHostLaunchCoordinates();
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createJiti } from "jiti";
import { createEventBus, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createPluginWorkerHost } from "../sandbox/plugin-worker-host.mjs";
import { getSessionExecutorRegistry } from "../sandbox/session-executor-registry.mjs";
import { createPluginWorkerProxyExtension } from "../sandbox/plugin-worker-extension.ts";
import { resolveSessionPluginExtensionPaths } from "../sandbox/plugin-worker-plan.ts";
import { createUnsandboxedApiRegistry, runtimePluginOwnerForPath, withUnsandboxedApiRegistryBridge } from "../sandbox/unsandboxed-api.ts";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { BackgroundTaskHostClient } = await jiti.import("./host-client.ts");
const { readBackgroundTasksSnapshot, readBackgroundTaskLogs, runBackgroundTasksAction } = await jiti.import("./service.ts");
const { attachBackgroundTasksBridge, releaseBackgroundTasksBridge } = await jiti.import("./bridges.ts");
const sdkEntry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
const { createExtensionRuntime, loadExtensions } = await import(pathToFileURL(join(dirname(sdkEntry), "core", "extensions", "loader.js")).href);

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

async function harness(root, entry, sessionId = "host-owned-session") {
  const rawBus = createEventBus();
  const hostState = createUnsandboxedApiRegistry();
  const hostOwnedPaths = new Set();
  const hostCommands = new Map();
  const hostShortcuts = new Map();
  let actionHandler;
  let generation = 1;
  const makeHost = () => createPluginWorkerHost({ sendEvent: (frame) => { void actionHandler?.({ method: "host.event", args: frame }); } });
  let host = makeHost();
  const registry = {
    ensureSession: async () => {}, getGeneration: () => generation,
    setPluginActionHandler: (_id, handler) => { actionHandler = handler; },
    callPluginWorker: async (_id, op, payload, options = {}) => {
      const requestHost = (method, args) => options.onHostRequest?.({ method, args });
      if (op === "plugins.init") return host.initialize({ ...payload, hostRouting: true });
      if (op === "plugins.settings") return host.setSettings(payload.settings);
      if (op === "plugins.event") return host.emit(payload, undefined, requestHost);
      if (op === "plugins.bus") return host.emitBus(payload, undefined, requestHost);
      if (op === "plugins.call") return host.call(payload, undefined, undefined, requestHost);
      throw new Error("unexpected operation " + op);
    },
  };
  const extension = createPluginWorkerProxyExtension({
    ownerSessionId: sessionId, registry, paths: [entry], cwd: root,
    allowedRoots: [root, join(process.cwd(), "packages", "pi-background-tasks")], projectTrusted: true,
    eventBus: rawBus, hostOwnedPaths,
    invokeHostTool: (sourcePath, name, args, signal, onUpdate, ctx, activeTools) =>
      hostState.invokePublicOwned(runtimePluginOwnerForPath(sourcePath), name, args, signal, ctx, onUpdate, activeTools),
    invokeHostCommand: async (sourcePath, name, args, ctx) => {
      const handler = hostCommands.get(runtimePluginOwnerForPath(sourcePath))?.get(name);
      if (!handler) throw new Error("missing host command " + name);
      return await handler(args, ctx);
    },
    invokeHostShortcut: async (sourcePath, key, ctx) => {
      const handler = hostShortcuts.get(runtimePluginOwnerForPath(sourcePath))?.get(key);
      if (!handler) throw new Error("missing host shortcut " + key);
      return await handler(ctx);
    },
  });
  const bus = extension.eventBus;
  const tools = new Map();
  const commands = new Map();
  const pi = {
    events: { emit: (channel, payload) => bus.emit(channel, payload), on: (channel, handler) => bus.on(channel, handler) },
    on: (channel, handler) => bus.on(channel, handler),
    getActiveTools: () => [...tools.keys()],
    getAllTools: () => [...tools.values()].map((tool) => ({ name: tool.name, description: tool.description })),
    getCommands: () => [...commands.values()].map((command) => ({ name: command.name, description: command.description })),
    getSettings: () => ({}),
    registerTool: (definition) => tools.set(definition.name, definition),
    registerCommand: (name, definition) => commands.set(name, { name, ...definition }),
    registerShortcut() {}, refreshTools() {},
  };
  await extension(pi);
  assert.ok(hostOwnedPaths.has(entry), "real host API entrypoint was not detected");
  const loaded = await loadExtensions([entry], root, rawBus, createExtensionRuntime());
  const bridged = withUnsandboxedApiRegistryBridge(loaded, hostState, {
    gatewayOnlyPaths: [entry], hostOwnedPaths, hostCommands, hostShortcuts,
  });
  Object.assign(loaded.runtime, {
    getActiveTools: () => [], getAllTools: () => [], getCommands: () => [], getSettings: () => ({}),
    getSessionName: () => undefined, setSessionName() {}, setActiveTools() {}, refreshTools() {},
    sendMessage() {}, sendUserMessage() {}, appendEntry() {}, appendUsage() {}, setLabel() {},
    getPendingNamespaces: () => new Map(), getFlag: () => undefined, getThinkingLevel: () => "medium",
    setThinkingLevel() {}, getModel: () => undefined, setModel: async () => false,
  });
  const hostExtension = bridged.extensions.find((item) => item.path.includes("pi-background-tasks"));
  assert.ok(hostExtension, "host extension did not load");
  const ctx = {
    cwd: root,
    sessionManager: { getSessionId: () => sessionId, getLeafId: () => undefined, getEntries: () => [], getBranch: () => [] },
    modelRegistry: { getAll: () => [], getAvailable: () => [], find: () => undefined },
    model: undefined, scopedModels: [], hasUI: false, isIdle: () => true, isProjectTrusted: () => true,
    signal: undefined,
    ui: {
      notify() {}, setWidget() {}, setStatus() {}, setWorkingMessage() {}, setWorkingVisible() {},
      setWorkingIndicator() {}, setHiddenThinkingLabel() {}, setTitle() {}, setFooter() {}, setHeader() {},
    },
  };
  for (const handler of hostExtension.handlers.get("session_start") ?? []) {
    await handler({ type: "session_start", reason: "startup" }, ctx);
  }
  let closed = false;
  return {
    bus, tools, commands, hostState, hostOwnedPaths, hostCommands, hostShortcuts, hostExtension, ctx,
    restart: async () => { await host.shutdown(); host = makeHost(); generation += 1; },
    shutdown: async () => {
      if (closed) return;
      closed = true;
      await host.shutdown();
      for (const handler of [...(hostExtension.handlers.get("session_shutdown") ?? [])].reverse()) {
        await handler({ type: "session_shutdown", reason: "quit" }, ctx);
      }
      hostState.dispose();
      await new Promise((resolve) => setTimeout(resolve, 250));
    },
  };
}

test("host-owned registry survives worker replacement and session /bg-tasks delegates to it", async () => {
  const discovery = await resolveSessionPluginExtensionPaths(process.cwd(), process.cwd(), SettingsManager.inMemory(), process.cwd());
  const entry = discovery.unsandboxedPaths.find((path) => path.includes("pi-background-tasks") && path.endsWith("background-tasks.js"));
  if (!entry) return;
  const root = await mkdtemp(join(tmpdir(), "pi-bg-host-owned-"));
  let h;
  let client;
  let previousSessions;
  try {
    h = await harness(root, entry);
    previousSessions = globalThis.__piSessions;
    globalThis.__piSessions = new Map([["host-owned-session", { isAlive: () => true, destroy() {} }]]);
    // Production registers a conversation's spawn policy beside the wrapper
    // (rpc-manager's registerUnrestrictedSession); the harness session declares
    // its own so the trusted spawn guard routes its task children under "off".
    getSessionExecutorRegistry().registerUnrestrictedSession("host-owned-session");
    attachBackgroundTasksBridge("host-owned-session", root, h.bus);
    client = (await jiti.import("./bridges.ts")).getBackgroundTasksBridge("host-owned-session").client;
    assert.ok(await client.ensureLease(), "host registry did not become ready");
    assert.ok(h.tools.has("bg_run"), "session proxy did not expose bg_run");
    assert.ok(h.commands.has("bg-tasks"), "session proxy did not expose /bg-tasks");
    assert.equal(h.hostExtension.commands.has("bg-tasks"), false, "host command was registered twice");
    const started = await h.tools.get("bg_run").execute("call-1", {
      name: "host owned", command: "printf host-output; sleep 5", isAgent: false, notifyOnCompletion: false,
    }, undefined, undefined, h.ctx);
    const taskId = started.details.task.id;
    await until(async () => {
      const result = await client.list();
      return { done: result.tasks.some((item) => item.task.id === taskId && item.task.status === "running"), value: result };
    }, "host-owned task was not visible");
    const panelSnapshot = await readBackgroundTasksSnapshot("host-owned-session");
    assert.equal(panelSnapshot.available, true);
    assert.ok(panelSnapshot.tasks.some((item) => item.task.id === taskId), "panel snapshot did not return the host task");
    const panelLogs = await readBackgroundTaskLogs("host-owned-session", taskId);
    assert.equal(panelLogs.ok, true, JSON.stringify(panelLogs).slice(0, 400));
    assert.match(panelLogs.result.text, /host-output/);
    await h.restart();
    const afterRestart = await client.list();
    assert.equal(afterRestart.tasks.filter((item) => item.task.id === taskId).length, 1, "worker restart duplicated or lost the host task");
    const second = await h.tools.get("bg_run").execute("call-2", {
      name: "after restart", command: "printf second", isAgent: false, notifyOnCompletion: false,
    }, undefined, undefined, h.ctx);
    await until(async () => {
      const result = await client.detail(second.details.task.id);
      return { done: result.task.task.status === "completed", value: result };
    }, "new event after worker restart did not arrive");
    await client.stop(taskId);
    await until(async () => {
      const result = await client.detail(taskId);
      return { done: result.task.task.status === "killed", value: result };
    }, "host task stop failed after worker restart");
    assert.ok((await readBackgroundTasksSnapshot("host-owned-session")).tasks.some((item) => item.task.id === taskId), "panel lost the task after worker restart");

    const rerun = await runBackgroundTasksAction("host-owned-session", { kind: "rerun", taskId });
    assert.equal(rerun.ok, true, JSON.stringify(rerun));
    const rerunId = rerun.result.task.id;
    assert.notEqual(rerunId, taskId);
    await client.stop(rerunId);

    const failed = await h.tools.get("bg_run").execute("call-failure", {
      name: "host failure", command: "exit 7", isAgent: false, notifyOnCompletion: false,
    }, undefined, undefined, h.ctx);
    const failedId = failed.details.task.id;
    await until(async () => {
      const result = await client.detail(failedId);
      return { done: result.task.task.status === "failed", value: result };
    }, "host failure did not reach the panel");
    const beforeSeen = await client.list();
    assert.ok(beforeSeen.counts.unseenFailed >= 1);
    const acknowledged = await runBackgroundTasksAction("host-owned-session", { kind: "mark-seen", taskIds: [failedId] });
    assert.equal(acknowledged.ok, true);
    assert.equal((await client.list()).counts.unseenFailed, beforeSeen.counts.unseenFailed - 1);

    const stopAllA = await h.tools.get("bg_run").execute("call-stop-a", { name: "stop all a", command: "sleep 5", isAgent: false, notifyOnCompletion: false }, undefined, undefined, h.ctx);
    const stopAllB = await h.tools.get("bg_run").execute("call-stop-b", { name: "stop all b", command: "sleep 5", isAgent: false, notifyOnCompletion: false }, undefined, undefined, h.ctx);
    const stopAll = await runBackgroundTasksAction("host-owned-session", { kind: "stop-all", taskIds: [stopAllA.details.task.id, stopAllB.details.task.id] });
    assert.equal(stopAll.ok, true);
    for (const id of [stopAllA.details.task.id, stopAllB.details.task.id]) {
      await until(async () => {
        const result = await client.detail(id);
        return { done: result.task.task.status === "killed", value: result };
      }, "panel stop-all did not reach the host registry");
    }

    const uiCtx = {
      ...h.ctx, hasUI: true,
      ui: { notify() {}, setWidget() {}, setStatus() {}, setWorkingMessage() {}, setWorkingVisible() {}, setWorkingIndicator() {}, setHiddenThinkingLabel() {}, setTitle() {} },
    };
    let component;
    let resolveDone;
    const done = new Promise((resolve) => { resolveDone = resolve; });
    uiCtx.ui.custom = async (factory) => {
      const tui = { requestRender() {} };
      const theme = { fg: (_color, value) => String(value ?? "") };
      component = await factory(tui, theme, {}, (result) => { component?.dispose?.(); resolveDone(result); });
      return done;
    };
    const runningUi = h.commands.get("bg-tasks").handler("", uiCtx);
    await until(() => ({ done: Boolean(component), value: component }), "session /bg-tasks did not open");
    await until(() => ({ done: component.render(80).length > 0, value: component.render(80) }), "task UI did not render");
    component.handleInput("h");
    component.invalidate();
    component.handleInput("q");
    assert.equal(await done, "closed");
    await runningUi;
  } finally {
    client?.dispose();
    releaseBackgroundTasksBridge("host-owned-session");
    globalThis.__piSessions = previousSessions;
    await h?.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

test("host-owned task registries and shutdown remain isolated per session", async () => {
  const discovery = await resolveSessionPluginExtensionPaths(process.cwd(), process.cwd(), SettingsManager.inMemory(), process.cwd());
  const entry = discovery.unsandboxedPaths.find((path) => path.includes("pi-background-tasks") && path.endsWith("background-tasks.js"));
  if (!entry) return;
  const rootA = await mkdtemp(join(tmpdir(), "pi-bg-host-a-"));
  const rootB = await mkdtemp(join(tmpdir(), "pi-bg-host-b-"));
  let a;
  let b;
  let clientA;
  let clientB;
  try {
    a = await harness(rootA, entry, "host-owned-a");
    b = await harness(rootB, entry, "host-owned-b");
    clientA = new BackgroundTaskHostClient(a.bus, { clientId: "host-a", requestTimeoutMs: 3000, logRequestTimeoutMs: 3000 });
    clientB = new BackgroundTaskHostClient(b.bus, { clientId: "host-b", requestTimeoutMs: 3000, logRequestTimeoutMs: 3000 });
    assert.ok(await clientA.ensureLease());
    assert.ok(await clientB.ensureLease());
    const taskA = await a.tools.get("bg_run").execute("a-1", { name: "session a", command: "sleep 5", isAgent: false, notifyOnCompletion: false }, undefined, undefined, a.ctx);
    const taskB = await b.tools.get("bg_run").execute("b-1", { name: "session b", command: "sleep 5", isAgent: false, notifyOnCompletion: false }, undefined, undefined, b.ctx);
    const idA = taskA.details.task.id;
    const idB = taskB.details.task.id;
    assert.equal((await clientA.list()).tasks.some((item) => item.task.id === idB), false);
    assert.equal((await clientB.list()).tasks.some((item) => item.task.id === idA), false);
    await clientA.stop(idA);
    await until(async () => {
      const result = await clientA.detail(idA);
      return { done: result.task.task.status === "killed", value: result };
    }, "session A stop failed");
    assert.equal((await clientB.detail(idB)).task.task.status, "running");
    await a.shutdown();
    assert.equal((await clientB.list()).tasks.some((item) => item.task.id === idB), true, "closing session A removed session B's bridge");
    await clientB.stop(idB);
  } finally {
    clientA?.dispose();
    clientB?.dispose();
    await a?.shutdown();
    await b?.shutdown();
    await rm(rootA, { recursive: true, force: true });
    await rm(rootB, { recursive: true, force: true });
  }
});
