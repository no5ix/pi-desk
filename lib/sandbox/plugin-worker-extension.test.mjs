import test from "node:test";
import assert from "node:assert/strict";
import { createPluginWorkerProxyExtension } from "./plugin-worker-extension.ts";

test("plugin worker proxy registers tools added by asynchronous lifecycle hooks", async () => {
  const handlers = new Map();
  const registeredTools = new Map();
  const registeredCommands = new Map();
  const registeredShortcuts = new Map();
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
    callPluginWorker: async (_sessionId, op) => {
      if (op === "plugins.init") {
        return { tools: [], commands: [], shortcuts: [], events: ["session_start"] };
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
    getAllTools: () => [],
    getCommands: () => [],
    registerTool: (definition) => registeredTools.set(definition.name, definition),
    registerCommand: (name, definition) => registeredCommands.set(name, definition),
    registerShortcut: (key, definition) => registeredShortcuts.set(key, definition),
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
  assert.equal(registeredTools.has("ctx_execute"), false, "the tool is not registered before session_start");
  assert.equal(typeof handlers.get("session_start"), "function");

  const context = { hasUI: false };
  await handlers.get("session_start")({}, context);
  assert.equal(registeredTools.has("ctx_execute"), true, "the parent must register the tool after worker startup");

  const result = await registeredTools.get("ctx_execute").execute("call-1", {}, undefined, undefined, context);
  assert.equal(result.content[0].text, "executed in worker");
});
