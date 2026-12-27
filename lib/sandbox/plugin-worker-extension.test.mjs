import test from "node:test";
import assert from "node:assert/strict";
import { createPluginWorkerProxyExtension } from "./plugin-worker-extension.ts";

test("plugin worker proxy registers tools added by asynchronous lifecycle hooks", async () => {
  const handlers = new Map();
  const registeredTools = new Map();
  const registeredCommands = new Map();
  const registeredShortcuts = new Map();
  let workerInitPayload;
  let refreshCount = 0;
  const tool = {
    name: "ctx_execute",
    label: "Context Execute",
    description: "Execute a command through Context Mode",
    parameters: { type: "object", properties: {}, required: [] },
    sourceInfo: { path: "/plugins/context-mode/pi/index.js" },
  };
  const registry = {
    ensureSession: async () => {},
    getGeneration: () => 1,
    callPluginWorker: async (_sessionId, op, payload) => {
      if (op === "plugins.init") workerInitPayload = payload;
      if (op === "plugins.init") {
        return { tools: [], commands: [], shortcuts: [], events: ["before_agent_start"] };
      }
      if (op === "plugins.event") {
        return {
          __piDeskPluginWorkerEnvelope: 1,
          result: [],
          actions: [],
          registrations: { tools: [tool], commands: [], shortcuts: [] },
        };
      }
      if (op === "plugins.call") {
        return {
          __piDeskPluginWorkerEnvelope: 1,
          result: { content: [{ type: "text", text: "executed in worker" }] },
          actions: [],
        };
      }
      throw new Error("unexpected worker operation: " + op);
    },
  };
  const pi = {
    getActiveTools: () => [],
    getAllTools: () => [...registeredTools.keys()].map((name) => ({ name })),
    getCommands: () => [],
    getSettings: () => ({ codemode: { mode: "only" }, contextMode: { enabled: true } }),
    registerTool: (definition) => registeredTools.set(definition.name, definition),
    registerCommand: (name, definition) => registeredCommands.set(name, definition),
    registerShortcut: (key, definition) => registeredShortcuts.set(key, definition),
    refreshTools: () => { refreshCount += 1; },
    on: (event, handler) => handlers.set(event, handler),
  };
  const extension = createPluginWorkerProxyExtension({
    ownerSessionId: "session-1",
    registry,
    paths: ["/plugins/context-mode/pi/index.js"],
    cwd: "/workspace",
    allowedRoots: ["/workspace", "/plugins"],
    projectTrusted: true,
  });

  await extension(pi);
  assert.deepEqual(workerInitPayload.settings, { codemode: { mode: "only" }, contextMode: { enabled: true } },
    "the proxy must forward the parent session's merged settings");
  assert.equal(registeredTools.has("ctx_execute"), false, "the tool is not registered before its lifecycle hook");
  assert.equal(typeof handlers.get("before_agent_start"), "function");
  assert.equal(refreshCount, 0, "initial registrations do not refresh a session that has not started");

  const context = { hasUI: false };
  await handlers.get("before_agent_start")({ systemPrompt: "Prepare the first turn" }, context);
  assert.equal(registeredTools.has("ctx_execute"), true, "the parent must register the tool after worker startup");
  assert.equal(refreshCount, 1, "late tools must refresh the parent tool surface immediately");
  assert.ok(pi.getAllTools().some((tool) => tool.name === "ctx_execute"), "tool discovery must see the late registration");

  const result = await registeredTools.get("ctx_execute").execute("call-1", {}, undefined, undefined, context);
  assert.equal(result.content[0].text, "executed in worker");
});

test("normal-session proxy preloads session_start-created plugin tools", async () => {
  const handlers = new Map();
  const registeredTools = new Map();
  const calls = [];
  const registry = {
    ensureSession: async () => {},
    getGeneration: () => 1,
    setPluginActionHandler() {},
    callPluginWorker: async (_sessionId, op, payload) => {
      calls.push({ op, payload });
      if (op === "plugins.init") {
        return { tools: [], commands: [], shortcuts: [], events: ["session_start"] };
      }
      if (op === "plugins.event" && payload.event === "session_start") {
        return {
          __piDeskPluginWorkerEnvelope: 1,
          result: [],
          actions: [],
          registrations: {
            tools: [{
              name: "ctx_execute",
              label: "Context Execute",
              description: "Execute code through Context Mode",
              parameters: { type: "object", properties: {}, required: [] },
              sourceInfo: { path: "/plugins/context-mode/pi/index.js" },
            }],
            commands: [],
            shortcuts: [],
          },
        };
      }
      throw new Error("unexpected worker operation: " + op);
    },
  };
  const pi = {
    getActiveTools: () => [],
    getAllTools: () => [...registeredTools.keys()].map((name) => ({ name })),
    getCommands: () => [],
    getSettings: () => ({}),
    registerTool: (definition) => registeredTools.set(definition.name, definition),
    registerCommand() {},
    registerShortcut() {},
    refreshTools() {},
    on: (event, handler) => handlers.set(event, handler),
  };

  await createPluginWorkerProxyExtension({
    ownerSessionId: "normal-session",
    registry,
    paths: ["/plugins/context-mode/pi/index.js"],
    cwd: "/workspace",
    allowedRoots: ["/workspace", "/plugins"],
    projectTrusted: true,
    prepareSessionStart: true,
    sessionStartContext: {
      sessionManager: {
        getSessionId: () => "normal-session",
        getLeafId: () => "leaf",
        getEntries: () => [],
        getBranch: () => [],
      },
      isProjectTrusted: () => true,
      hasUI: false,
      isIdle: () => true,
    },
  })(pi);

  assert.ok(registeredTools.has("ctx_execute"),
    "normal sessions must register session_start-created tools before ResourceLoader returns");
  assert.equal(calls.filter((call) => call.op === "plugins.event" && call.payload.event === "session_start").length, 1);
  const startupHandler = handlers.get("session_start");
  assert.equal(typeof startupHandler, "function");
  await startupHandler({ type: "session_start", reason: "startup" }, {
    sessionManager: { getSessionId: () => "normal-session", getLeafId: () => "leaf", getEntries: () => [], getBranch: () => [] },
    isProjectTrusted: () => true,
    hasUI: false,
    isIdle: () => true,
  });
  assert.equal(calls.filter((call) => call.op === "plugins.event" && call.payload.event === "session_start").length, 1,
    "the SDK's real session_start must consume the preplayed result rather than run the hook twice");
});

test("subagent proxy preloads first-turn tools and retains the originating package identity", async () => {
  const handlers = new Map();
  const registeredTools = new Map();
  const calls = [];
  const tool = {
    name: "ctx_execute",
    label: "Context Execute",
    description: "Execute a command through Context Mode",
    parameters: { type: "object", properties: {}, required: [] },
    sourceInfo: { path: "/plugins/context-mode/pi/index.js" },
  };
  const registry = {
    ensureSession: async () => {},
    getGeneration: () => 1,
    callPluginWorker: async (_sessionId, op, payload) => {
      calls.push({ op, payload });
      if (op === "plugins.init") {
        return { tools: [], commands: [], shortcuts: [], events: ["before_agent_start"] };
      }
      if (op === "plugins.event") {
        return {
          __piDeskPluginWorkerEnvelope: 1,
          result: [{ systemPrompt: "Context Mode startup instructions" }],
          actions: [],
          registrations: { tools: [tool], commands: [], shortcuts: [] },
        };
      }
      if (op === "plugins.call") {
        return {
          __piDeskPluginWorkerEnvelope: 1,
          result: { content: [{ type: "text", text: "executed in worker" }] },
          actions: [],
        };
      }
      throw new Error("unexpected worker operation: " + op);
    },
  };
  const pi = {
    getActiveTools: () => ["read"],
    getAllTools: () => [...registeredTools.keys()].map((name) => ({ name })),
    getCommands: () => [],
    getSettings: () => ({}),
    registerTool: (definition) => registeredTools.set(definition.name, definition),
    registerCommand() {},
    registerShortcut() {},
    refreshTools() { throw new Error("preloaded tools must not refresh an unconstructed session"); },
    on: (event, handler) => handlers.set(event, handler),
  };
  const extension = createPluginWorkerProxyExtension({
    ownerSessionId: "child-session",
    registry,
    paths: ["/plugins/context-mode/pi/index.js"],
    extensionSources: [{
      path: "/plugins/context-mode/pi/index.js",
      source: "npm:context-mode@2.2.25",
      origin: "package",
      scope: "global",
    }],
    cwd: "/workspace",
    allowedRoots: ["/workspace", "/plugins"],
    projectTrusted: true,
    prepareBeforeAgentStart: true,
    firstPrompt: "prepare the delegated task",
  });

  await extension(pi);

  assert.ok(registeredTools.has("ctx_execute"), "the first hook's tools must exist before ResourceLoader returns");
  assert.deepEqual(registeredTools.get("ctx_execute").sourceInfo, {
    path: "/plugins/context-mode/pi/index.js",
    source: "npm:context-mode@2.2.25",
    origin: "package",
    scope: "global",
  }, "the proxy must preserve source metadata so ext: selectors can resolve the sandboxed tool");
  assert.equal(calls.filter((call) => call.op === "plugins.event").length, 1);
  assert.equal(calls.find((call) => call.op === "plugins.event").payload.payload.prompt, "prepare the delegated task");

  const firstTurnResult = await handlers.get("before_agent_start")({ prompt: "prepare the delegated task" }, { hasUI: false });
  assert.deepEqual(firstTurnResult, { systemPrompt: "Context Mode startup instructions" },
    "the cached first-turn hook result must still be delivered to the SDK");
  assert.equal(calls.filter((call) => call.op === "plugins.event").length, 1,
    "the real first-turn event must not run the plugin hook twice");

  const result = await registeredTools.get("ctx_execute").execute("call-1", {}, undefined, undefined, { hasUI: false });
  assert.equal(result.content[0].text, "executed in worker");
});
