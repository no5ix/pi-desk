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
  assert.deepEqual(workerInitPayload.settings, { codemode: { mode: "only" }, contextMode: { enabled: true } },
    "the proxy must forward the parent session's merged settings");
  assert.equal(registeredTools.has("ctx_execute"), true,
    "the first before_agent_start hook must register its tools before the ResourceLoader returns");
  assert.equal(typeof handlers.get("before_agent_start"), "function");
  assert.equal(refreshCount, 0, "first-turn registrations happen during loading, before the AgentSession exists");
  assert.deepEqual(registeredTools.get("ctx_execute").sourceInfo, {
    path: "/plugins/context-mode/pi/index.js",
    source: "npm:context-mode@2.2.25",
    origin: "package",
    scope: "global",
  }, "sandboxed tools must retain their package identity for ext: selectors");

  const context = { hasUI: false };
  const firstTurnResult = await handlers.get("before_agent_start")({ prompt: "prepare the delegated task" }, context);
  assert.deepEqual(firstTurnResult, { systemPrompt: "Context Mode startup instructions" },
    "the cached first-turn hook result must still be delivered to the child session");
  assert.equal(registeredTools.has("ctx_execute"), true, "the parent keeps the preloaded tool");
  assert.equal(refreshCount, 0, "the cached first-turn hook must not register the tool twice");
  assert.ok(pi.getAllTools().some((tool) => tool.name === "ctx_execute"), "tool discovery must see the preloaded registration");

  const result = await registeredTools.get("ctx_execute").execute("call-1", {}, undefined, undefined, context);
  assert.equal(result.content[0].text, "executed in worker");
});
