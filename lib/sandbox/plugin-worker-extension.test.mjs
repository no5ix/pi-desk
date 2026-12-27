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
  assert.equal(registeredTools.has("ctx_execute"), false, "the tool is not registered before session_start");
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
