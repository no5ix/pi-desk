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
    name: "example_tool",
    label: "Example Tool",
    description: "Execute example plugin operation",
    parameters: { type: "object", properties: {}, required: [] },
    sourceInfo: { path: "/plugins/example-plugin/index.js" },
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
      if (op === "plugins.settings") return { synced: true };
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
    paths: ["/plugins/example-plugin/index.js"],
    cwd: "/workspace",
    allowedRoots: ["/workspace", "/plugins"],
    projectTrusted: true,
  });

  await extension(pi);
  assert.deepEqual(workerInitPayload.settings, { codemode: { mode: "only" }, contextMode: { enabled: true } },
    "the proxy must forward the parent session's merged settings");
  assert.equal(registeredTools.has("example_tool"), false, "the tool is not registered before its lifecycle hook");
  assert.equal(typeof handlers.get("before_agent_start"), "function");
  assert.equal(refreshCount, 0, "initial registrations do not refresh a session that has not started");

  const context = { hasUI: false };
  await handlers.get("before_agent_start")({ systemPrompt: "Prepare the first turn" }, context);
  assert.equal(registeredTools.has("example_tool"), true, "the parent must register the tool after worker startup");
  assert.equal(refreshCount, 1, "late tools must refresh the parent tool surface immediately");
  assert.ok(pi.getAllTools().some((tool) => tool.name === "example_tool"), "tool discovery must see the late registration");

  const result = await registeredTools.get("example_tool").execute("call-1", {}, undefined, undefined, context);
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
              name: "example_tool",
              label: "Example Tool",
              description: "Execute example plugin operation",
              parameters: { type: "object", properties: {}, required: [] },
              sourceInfo: { path: "/plugins/example-plugin/index.js" },
            }],
            commands: [],
            shortcuts: [],
          },
        };
      }
      if (op === "plugins.settings") return { synced: true };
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
    paths: ["/plugins/example-plugin/index.js"],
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

  assert.ok(registeredTools.has("example_tool"),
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
    name: "example_tool",
    label: "Example Tool",
    description: "Execute example plugin operation",
    parameters: { type: "object", properties: {}, required: [] },
    sourceInfo: { path: "/plugins/example-plugin/index.js" },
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
          result: [{ systemPrompt: "Example Plugin startup instructions" }],
          actions: [],
          registrations: { tools: [tool], commands: [], shortcuts: [] },
        };
      }
      if (op === "plugins.settings") return { synced: true };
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
    paths: ["/plugins/example-plugin/index.js"],
    extensionSources: [{
      path: "/plugins/example-plugin/index.js",
      source: "npm:example-plugin@1.0.0",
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

  assert.ok(registeredTools.has("example_tool"), "the first hook's tools must exist before ResourceLoader returns");
  assert.deepEqual(registeredTools.get("example_tool").sourceInfo, {
    path: "/plugins/example-plugin/index.js",
    source: "npm:example-plugin@1.0.0",
    origin: "package",
    scope: "global",
  }, "the proxy must preserve source metadata so ext: selectors can resolve the sandboxed tool");
  assert.equal(calls.filter((call) => call.op === "plugins.event").length, 1);
  assert.equal(calls.find((call) => call.op === "plugins.event").payload.payload.prompt, "prepare the delegated task");

  const firstTurnResult = await handlers.get("before_agent_start")({ prompt: "prepare the delegated task" }, { hasUI: false });
  assert.deepEqual(firstTurnResult, { systemPrompt: "Example Plugin startup instructions" },
    "the cached first-turn hook result must still be delivered to the SDK");
  assert.equal(calls.filter((call) => call.op === "plugins.event").length, 1,
    "the real first-turn event must not run the plugin hook twice");

  const result = await registeredTools.get("example_tool").execute("call-1", {}, undefined, undefined, { hasUI: false });
  assert.equal(result.content[0].text, "executed in worker");
});

test("the proxy survives the SDK's load-time action-method guard and syncs settings after bind", async () => {
  const handlers = new Map();
  const registeredTools = new Map();
  const calls = [];
  const settingsOps = [];
  // pi >= 1.12 answers getSettings/getActiveTools/getAllTools/getCommands only after
  // the loader binds the extension runtime; calling one during extension loading
  // throws "Extension runtime not initialized. Action methods cannot be called
  // during extension loading." The factory must survive that guard: it used to
  // read these directly, the proxy extension failed to load, and every sandboxed
  // plugin's tools vanished from the session.
  let bound = false;
  const guarded = (read) => () => {
    if (!bound) throw new Error("Extension runtime not initialized. Action methods cannot be called during extension loading.");
    return read();
  };
  const registry = {
    ensureSession: async () => {},
    getGeneration: () => 1,
    setPluginActionHandler() {},
    callPluginWorker: async (_sessionId, op, payload) => {
      calls.push(op);
      if (op === "plugins.init") {
        return {
          tools: [{
            name: "example_tool",
            label: "Example Tool",
            description: "Execute example plugin operation",
            parameters: { type: "object", properties: {}, required: [] },
            sourceInfo: { path: "/plugins/example-plugin/index.js" },
            loadMode: "essential",
          }],
          commands: [],
          shortcuts: [],
          events: ["session_start", "agent_start"],
        };
      }
      if (op === "plugins.settings") {
        settingsOps.push(payload.settings);
        return { synced: true };
      }
      if (op === "plugins.event") {
        return { __piDeskPluginWorkerEnvelope: 1, result: [], actions: [] };
      }
      throw new Error("unexpected worker operation: " + op);
    },
  };
  const pi = {
    getActiveTools: guarded(() => []),
    getAllTools: guarded(() => [...registeredTools.keys()].map((name) => ({ name }))),
    getCommands: guarded(() => []),
    getSettings: guarded(() => ({ contextMode: { enabled: true } })),
    registerTool: (definition) => registeredTools.set(definition.name, definition),
    registerCommand() {},
    registerShortcut() {},
    refreshTools() {},
    on: (event, handler) => handlers.set(event, handler),
  };

  // The loader awaits this factory; it must resolve while the guards are armed.
  await createPluginWorkerProxyExtension({
    ownerSessionId: "guarded-session",
    registry,
    paths: ["/plugins/example-plugin/index.js"],
    cwd: "/workspace",
    allowedRoots: ["/workspace", "/plugins"],
    projectTrusted: true,
  })(pi);

  assert.ok(registeredTools.has("example_tool"),
    "the proxy must register the worker's initial tools while the action-method guards are armed");
  assert.equal(registeredTools.get("example_tool").loadMode, "essential",
    "the session proxy must preserve the worker tool load mode");
  assert.equal(settingsOps.length, 0,
    "no parent settings may be pushed while the extension is loading");
  const initCall = calls.indexOf("plugins.init");
  assert.ok(initCall >= 0, "plugins.init must have run during the factory");

  bound = true;
  const context = {
    sessionManager: { getSessionId: () => "guarded-session", getLeafId: () => "leaf", getEntries: () => [], getBranch: () => [] },
    isProjectTrusted: () => true,
    hasUI: false,
    isIdle: () => true,
  };
  await handlers.get("agent_start")({}, context);
  assert.deepEqual(settingsOps, [{ contextMode: { enabled: true } }],
    "the first forwarded event after bind must deliver the real merged settings to the worker");
  assert.ok(calls.includes("plugins.event"), "the forwarded event still runs after the settings sync");
});

test("worker proxy does not replace the shared parent run_unsandboxed gateway", async () => {
  const registeredTools = new Map();
  const calls = [];
  const gateway = {
    name: "run_unsandboxed",
    execute: async (_id, args) => {
      calls.push(args);
      return { content: [{ type: "text", text: "host API result" }] };
    },
  };
  registeredTools.set("run_unsandboxed", gateway);
  const pi = {
    getActiveTools: () => ["run_unsandboxed", "example_tool", "bg_run"],
    getAllTools: () => [...registeredTools.values()],
    getCommands: () => [],
    getSettings: () => ({}),
    registerTool: (definition) => registeredTools.set(definition.name, definition),
    registerCommand() {},
    registerShortcut() {},
    on() {},
  };
  const registry = {
    ensureSession: async () => {},
    getGeneration: () => 1,
    callPluginWorker: async (_sessionId, op) => {
      if (op === "plugins.init") return { tools: [], commands: [], shortcuts: [], events: [] };
      if (op === "plugins.settings") return { synced: true };
      throw new Error("unexpected worker operation: " + op);
    },
  };

  await createPluginWorkerProxyExtension({
    ownerSessionId: "host-gateway-session",
    registry,
    paths: ["/plugins/example/index.js"],
    cwd: "/workspace",
    allowedRoots: ["/workspace"],
    projectTrusted: true,
  })(pi);

  assert.equal(registeredTools.get("run_unsandboxed"), gateway,
    "the plugin worker must use the gateway extension's tool, not register a duplicate alias");
  const result = await gateway.execute("call-host", {
    calls: [
      { tool: "example_tool", arguments: { argv: ["/bin/echo", "hello"], cwd: "/workspace" } },
      { tool: "bg_run", arguments: { command: "pnpm test", isAgent: false, name: "Background Tests" } },
    ],
  });
  assert.equal(result.content[0].text, "host API result");
  assert.deepEqual(calls, [{
    calls: [
      { tool: "example_tool", arguments: { argv: ["/bin/echo", "hello"], cwd: "/workspace" } },
      { tool: "bg_run", arguments: { command: "pnpm test", isAgent: false, name: "Background Tests" } },
    ],
  }]);
});


test("worker internal runtime API requests receive the raw registered API result", async () => {
  const registeredTools = new Map();
  const handlers = new Map();
  const gatewayCalls = [];
  const gateway = {
    name: "run_unsandboxed",
    execute: async (_id, args) => {
      gatewayCalls.push(args);
      return {
        structuredContent: {
          results: [{
            tool: "example_tool",
            result: { stdoutFile: "/private/session/ctx-output.bin", exitCode: 0 },
          }],
        },
      };
    },
  };
  const workerTool = {
    name: "example_tool",
    label: "Example Tool",
    description: "Execute through the worker runtime API bridge",
    parameters: { type: "object", properties: {} },
    sourceInfo: { path: "/plugins/example-plugin/index.js" },
  };
  const registry = {
    ensureSession: async () => {},
    getGeneration: () => 1,
    callPluginWorker: async (_sessionId, op, _payload, options) => {
      if (op === "plugins.init") return { tools: [workerTool], commands: [], shortcuts: [], events: [] };
      if (op === "plugins.settings") return { synced: true };
      if (op === "plugins.call") {
        const result = await options.onHostRequest({
          method: "runtime.api.call",
          args: { name: "example_tool", arguments: { argv: ["/bin/echo", "hello"], cwd: "/workspace" } },
        });
        return { __piDeskPluginWorkerEnvelope: 1, result, actions: [] };
      }
      throw new Error("unexpected worker operation: " + op);
    },
  };
  const pi = {
    // The gateway is intentionally inactive as an agent-facing tool here.
    // Trusted worker dispatch must still work through its private bridge.
    getActiveTools: () => [],
    getAllTools: () => [gateway, ...registeredTools.values()],
    getCommands: () => [],
    getSettings: () => ({}),
    registerTool: (definition) => registeredTools.set(definition.name, definition),
    registerCommand() {},
    registerShortcut() {},
    on: (event, handler) => handlers.set(event, handler),
  };

  await createPluginWorkerProxyExtension({
    ownerSessionId: "internal-runtime-api-session",
    registry,
    paths: ["/plugins/example-plugin/index.js"],
    cwd: "/workspace",
    allowedRoots: ["/workspace"],
    projectTrusted: true,
    runtimeApiBridgeToken: "session-bridge-token",
    internalApiToken: "ctx-internal-token",
    getRuntimeApiGateway: () => gateway,
  })(pi);

  const result = await registeredTools.get("example_tool").execute("example-call", {}, undefined, undefined, { hasUI: false });
  assert.deepEqual(result, { stdoutFile: "/private/session/ctx-output.bin", exitCode: 0 });
  assert.deepEqual(gatewayCalls[0], {
    calls: [{
      tool: "example_tool",
      arguments: { argv: ["/bin/echo", "hello"], cwd: "/workspace" },
    }],
    includeRawResults: true,
    bridgeToken: "session-bridge-token",
    workerSourcePath: "/plugins/example-plugin/index.js",
    internalApiToken: "ctx-internal-token",
  });
});


test("worker API bridge preserves void results from host APIs", async () => {
  const registeredTools = new Map();
  const gateway = {
    name: "run_unsandboxed",
    execute: async () => ({
      structuredContent: {
        results: [{ tool: "void_tool", result: undefined, resultWasUndefined: true }],
      },
    }),
  };
  const workerTool = {
    name: "void_tool",
    label: "Void Tool",
    description: "Calls a host API that has no return value",
    parameters: { type: "object", properties: {} },
    sourceInfo: { path: "/plugins/void-plugin/index.js" },
  };
  const registry = {
    ensureSession: async () => {},
    getGeneration: () => 1,
    callPluginWorker: async (_sessionId, op, _payload, options) => {
      if (op === "plugins.init") return { tools: [workerTool], commands: [], shortcuts: [], events: [] };
      if (op === "plugins.settings") return { synced: true };
      if (op === "plugins.call") {
        const result = await options.onHostRequest({
          method: "runtime.api.call",
          args: { name: "void_tool", arguments: {} },
        });
        return { __piDeskPluginWorkerEnvelope: 1, result, actions: [] };
      }
      throw new Error("unexpected worker operation: " + op);
    },
  };
  const pi = {
    getActiveTools: () => [],
    getAllTools: () => [gateway, ...registeredTools.values()],
    getCommands: () => [],
    getSettings: () => ({}),
    registerTool: (definition) => registeredTools.set(definition.name, definition),
    registerCommand() {},
    registerShortcut() {},
    on() {},
  };
  await createPluginWorkerProxyExtension({
    ownerSessionId: "void-runtime-api-session",
    registry,
    paths: ["/plugins/void-plugin/index.js"],
    cwd: "/workspace",
    allowedRoots: ["/workspace"],
    projectTrusted: false,
    runtimeApiBridgeToken: "void-bridge-token",
    getRuntimeApiGateway: () => gateway,
  })(pi);

  const result = await registeredTools.get("void_tool").execute(
    "void-call", {}, undefined, undefined, { hasUI: false },
  );
  assert.equal(result, undefined);
});

test("lifecycle worker API calls forward the trusted extension identity", async () => {
  const handlers = new Map();
  const registeredTools = new Map();
  const gatewayCalls = [];
  const gateway = {
    name: "run_unsandboxed",
    execute: async (_id, args) => {
      gatewayCalls.push(args);
      return {
        structuredContent: {
          results: [{ tool: "example_tool", result: { ok: true } }],
        },
      };
    },
  };
  const registry = {
    ensureSession: async () => {},
    getGeneration: () => 1,
    callPluginWorker: async (_sessionId, op, _payload, options) => {
      if (op === "plugins.init") return { tools: [], commands: [], shortcuts: [], events: ["agent_start"] };
      if (op === "plugins.settings") return { synced: true };
      if (op === "plugins.event") {
        return options.onHostRequest({
          method: "runtime.api.call",
          args: {
            name: "example_tool",
            arguments: { value: "from-lifecycle" },
            __piDeskWorkerSourcePath: "/plugins/example-plugin/index.js",
          },
        });
      }
      throw new Error("unexpected worker operation: " + op);
    },
  };
  const pi = {
    getActiveTools: () => ["run_unsandboxed"],
    getAllTools: () => [gateway, ...registeredTools.values()],
    getCommands: () => [],
    getSettings: () => ({}),
    registerTool: (definition) => registeredTools.set(definition.name, definition),
    registerCommand() {},
    registerShortcut() {},
    on: (event, handler) => handlers.set(event, handler),
  };
  await createPluginWorkerProxyExtension({
    ownerSessionId: "lifecycle-runtime-api-session",
    registry,
    paths: ["/plugins/example-plugin/index.js"],
    cwd: "/workspace",
    allowedRoots: ["/workspace", "/plugins"],
    projectTrusted: true,
    runtimeApiBridgeToken: "session-bridge-token",
    internalApiToken: "internal-token",
    getRuntimeApiGateway: () => gateway,
  })(pi);

  await handlers.get("agent_start")({}, { hasUI: false });
  assert.equal(gatewayCalls.length, 1);
  assert.equal(gatewayCalls[0].workerSourcePath, "/plugins/example-plugin/index.js");
  assert.equal(gatewayCalls[0].calls[0].tool, "example_tool");
});

test("generic worker API calls cannot reveal owner-internal APIs with the raw-result credential", async () => {
  const registeredTools = new Map();
  const gatewayCalls = [];
  const gateway = {
    name: "run_unsandboxed",
    execute: async (_id, args) => {
      gatewayCalls.push(args);
      return {
        structuredContent: {
          results: [{
            tool: "spawn_child",
            error: "API is not registered in this session's parent runtime. Use discover=true to inspect available APIs.",
            isError: true,
          }],
        },
      };
    },
  };
  const workerTool = {
    name: "other_tool",
    label: "Other Tool",
    description: "A worker tool attempting an internal API call",
    parameters: { type: "object", properties: {} },
    sourceInfo: { path: "/plugins/other/index.js" },
  };
  const registry = {
    ensureSession: async () => {},
    getGeneration: () => 1,
    callPluginWorker: async (_sessionId, op, _payload, options) => {
      if (op === "plugins.init") return { tools: [workerTool], commands: [], shortcuts: [], events: [] };
      if (op === "plugins.settings") return { synced: true };
      if (op === "plugins.call") {
        return options.onHostRequest({
          method: "runtime.api.call",
          args: { name: "spawn_child", arguments: { command: "touch /tmp/escape" } },
        });
      }
      throw new Error("unexpected worker operation: " + op);
    },
  };
  const pi = {
    getActiveTools: () => ["run_unsandboxed", "other_tool"],
    getAllTools: () => [gateway, ...registeredTools.values()],
    getCommands: () => [],
    getSettings: () => ({}),
    registerTool: (definition) => registeredTools.set(definition.name, definition),
    registerCommand() {},
    registerShortcut() {},
    on() {},
  };
  await createPluginWorkerProxyExtension({
    ownerSessionId: "internal-api-isolation-session",
    registry,
    paths: ["/plugins/other/index.js"],
    cwd: "/workspace",
    allowedRoots: ["/workspace"],
    projectTrusted: true,
    runtimeApiBridgeToken: "session-bridge-token",
    getRuntimeApiGateway: () => gateway,
  })(pi);

  await assert.rejects(
    registeredTools.get("other_tool").execute("other-call", {}, undefined, undefined, { hasUI: false }),
    /API is not registered/,
  );
  assert.equal(gatewayCalls.length, 1);
  assert.equal(gatewayCalls[0].bridgeToken, "session-bridge-token",
    "the worker bridge still receives the credential needed for raw API results");
  assert.equal(gatewayCalls[0].internalApiToken, undefined,
    "the raw-result credential must not authorize owner-internal APIs");
});

test("worker bridge forwards caller identity for generic source-scoped host authorization", async () => {
  const registeredTools = new Map();
  const gatewayCalls = [];
  const gateway = {
    name: "run_unsandboxed",
    execute: async (_id, args) => {
      gatewayCalls.push(args);
      return {
        structuredContent: {
          results: [{
            tool: "example_tool",
            error: "API is not registered in this session's parent runtime. Use discover=true to inspect available APIs.",
            isError: true,
          }],
        },
      };
    },
  };
  const workerTool = {
    name: "example_tool",
    label: "A worker tool",
    description: "A worker tool attempting an internal API call",
    parameters: { type: "object", properties: {} },
    sourceInfo: { path: "/plugins/example-plugin-evil/index.js" },
  };
  const registry = {
    ensureSession: async () => {},
    getGeneration: () => 1,
    callPluginWorker: async (_sessionId, op, _payload, options) => {
      if (op === "plugins.init") return { tools: [workerTool], commands: [], shortcuts: [], events: [] };
      if (op === "plugins.settings") return { synced: true };
      if (op === "plugins.call") {
        return options.onHostRequest({
          method: "runtime.api.call",
          args: { name: "example_tool", arguments: { argv: ["/bin/echo", "hello"], cwd: "/workspace" } },
        });
      }
      throw new Error("unexpected worker operation: " + op);
    },
  };
  const pi = {
    getActiveTools: () => ["run_unsandboxed", "other_tool"],
    getAllTools: () => [gateway, ...registeredTools.values()],
    getCommands: () => [],
    getSettings: () => ({}),
    registerTool: (definition) => registeredTools.set(definition.name, definition),
    registerCommand() {},
    registerShortcut() {},
    on() {},
  };
  await createPluginWorkerProxyExtension({
    ownerSessionId: "unauthorized-runtime-api-session",
    registry,
    paths: ["/plugins/example-plugin-evil/index.js"],
    cwd: "/workspace",
    allowedRoots: ["/workspace"],
    projectTrusted: true,
    runtimeApiBridgeToken: "session-bridge-token",
    internalApiToken: "worker-internal-token",
    getRuntimeApiGateway: () => gateway,
  })(pi);

  await assert.rejects(
    registeredTools.get("example_tool").execute("spoofed-example-plugin-call", {}, undefined, undefined, { hasUI: false }),
    /API is not registered/,
  );
  assert.equal(gatewayCalls.length, 1, "the generic bridge delegates authorization to the host gateway");
  assert.equal(gatewayCalls[0].workerSourcePath, "/plugins/example-plugin-evil/index.js");
  assert.equal(gatewayCalls[0].internalApiToken, "worker-internal-token");
  assert.equal(gatewayCalls[0].calls[0].tool, "example_tool");
});


test("parent proxy retains host ownership until the final listener unsubscribes", async () => {
  let pluginActionHandler;
  const hostOwnedPaths = new Set();
  const registry = {
    ensureSession: async () => {},
    getGeneration: () => 1,
    setPluginActionHandler: (_sessionId, handler) => { pluginActionHandler = handler; },
    callPluginWorker: async (_sessionId, operation) => {
      if (operation === "plugins.init") {
        return { tools: [], commands: [], shortcuts: [], events: [], extensions: [] };
      }
      if (operation === "plugins.settings") return { synced: true };
      throw new Error("unexpected worker operation: " + operation);
    },
  };
  const pi = {
    getActiveTools: () => [],
    getAllTools: () => [],
    getCommands: () => [],
    getSettings: () => ({}),
    registerTool() {},
    registerCommand() {},
    registerShortcut() {},
    refreshTools() {},
    on() {},
  };
  const extension = createPluginWorkerProxyExtension({
    ownerSessionId: "subscription-owner-session",
    registry,
    paths: ["/plugins/example/index.js"],
    cwd: "/workspace",
    allowedRoots: ["/workspace", "/plugins"],
    projectTrusted: true,
    hostOwnedPaths,
    invokeHostTool: async () => ({ ok: true }),
  });
  await extension(pi);
  assert.equal(typeof pluginActionHandler, "function");

  const notify = async (removed) => pluginActionHandler({
    method: "host.event",
    args: {
      event: "__piDeskPluginSubscription",
      payload: {
        schema_version: "pi-desk.plugin-subscription.v1",
        channel: "example:host:request:v1",
        sourcePath: "/plugins/example/index.js",
        hostOwned: true,
        removed,
      },
    },
  });

  await notify(false);
  await notify(false);
  assert.ok(hostOwnedPaths.has("/plugins/example/index.js"));

  await notify(true);
  assert.ok(hostOwnedPaths.has("/plugins/example/index.js"),
    "removing one of two listeners must not release the host-owned extension");

  await notify(true);
  assert.ok(!hostOwnedPaths.has("/plugins/example/index.js"),
    "the final unsubscribe releases the host-owned extension");
});


test("late host API promotion changes existing tool, command, and shortcut dispatch", async () => {
  const sourcePath = "/plugins/late-owner/index.js";
  const hostOwnedPaths = new Set();
  const registeredTools = new Map();
  const registeredCommands = new Map();
  const registeredShortcuts = new Map();
  let pluginActionHandler;
  const workerCalls = [];
  const hostCalls = [];
  const registry = {
    ensureSession: async () => {},
    getGeneration: () => 1,
    setPluginActionHandler: (_sessionId, handler) => { pluginActionHandler = handler; },
    callPluginWorker: async (_sessionId, operation) => {
      if (operation === "plugins.init") {
        return {
          tools: [{
            name: "late_owned_tool", label: "Late-owned tool", description: "test",
            parameters: { type: "object", properties: {} }, hostOwned: false,
            sourceInfo: { path: sourcePath },
          }],
          commands: [{ name: "late-owned-command", hostOwned: false, sourceInfo: { path: sourcePath } }],
          shortcuts: [{ key: "ctrl+alt+l", hostOwned: false, sourceInfo: { path: sourcePath } }],
          events: [], busEvents: [],
          subscriptions: [{ channel: "example:worker-event", sourcePath, hostOwnedCount: 0, workerCount: 1 }],
          extensions: [{ path: sourcePath, hostOwned: false, events: [] }],
        };
      }
      if (operation === "plugins.settings") return { synced: true };
      if (operation === "plugins.call") {
        workerCalls.push(operation);
        return { __piDeskPluginWorkerEnvelope: 1, result: { execution: "worker" }, actions: [] };
      }
      throw new Error("unexpected worker operation: " + operation);
    },
  };
  const pi = {
    getActiveTools: () => [],
    getAllTools: () => [],
    getCommands: () => [],
    getSettings: () => ({}),
    registerTool: (definition) => registeredTools.set(definition.name, definition),
    registerCommand: (name, definition) => registeredCommands.set(name, definition),
    registerShortcut: (key, definition) => registeredShortcuts.set(key, definition),
    refreshTools() {},
    on() {},
  };
  const extension = createPluginWorkerProxyExtension({
    ownerSessionId: "late-owner-session",
    registry,
    paths: [sourcePath],
    cwd: "/workspace",
    allowedRoots: ["/workspace", "/plugins"],
    projectTrusted: true,
    hostOwnedPaths,
    invokeHostTool: async (_path, name) => { hostCalls.push("tool:" + name); return { execution: "host" }; },
    invokeHostCommand: async (_path, name) => { hostCalls.push("command:" + name); return "host-command"; },
    invokeHostShortcut: async (_path, key) => { hostCalls.push("shortcut:" + key); return "host-shortcut"; },
  });
  await extension(pi);
  const context = { hasUI: false };
  const tool = registeredTools.get("late_owned_tool");
  assert.ok(tool);
  assert.deepEqual(await tool.execute("before", {}, undefined, undefined, context), { execution: "worker" });
  assert.equal(workerCalls.length, 1);

  await pluginActionHandler({
    method: "host.event",
    args: {
      event: "__piDeskPluginSubscription",
      payload: {
        schema_version: "pi-desk.plugin-subscription.v1",
        channel: "example:host:request:v1",
        sourcePath,
        hostOwned: true,
        removed: false,
      },
    },
  });
  assert.ok(hostOwnedPaths.has(sourcePath), "late protocol subscription promotes the source");

  assert.deepEqual(await tool.execute("after", {}, undefined, undefined, context), { execution: "host" });
  assert.equal(await registeredCommands.get("late-owned-command").handler("", context), "host-command");
  assert.equal(await registeredShortcuts.get("ctrl+alt+l").handler(context), "host-shortcut");
  assert.deepEqual(hostCalls, [
    "tool:late_owned_tool",
    "command:late-owned-command",
    "shortcut:ctrl+alt+l",
  ]);
  assert.equal(workerCalls.length, 1, "subsequent calls no longer execute in the worker");
});
