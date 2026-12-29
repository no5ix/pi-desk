import test from "node:test";
import { realpathSync } from "node:fs";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPluginWorkerHost } from "./plugin-worker-host.mjs";
import { createJiti } from "jiti";

const { createPluginWorkerProxyExtension } = await createJiti(import.meta.url).import("./plugin-worker-extension.ts");

test("plugin worker bridges nested tools, host actions, UI prompts, commands, shortcuts, and events", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-desk-plugin-worker-"));
  const entry = join(root, "integration-extension.mjs");
  const typeboxUrl = import.meta.resolve("typebox");
  await writeFile(entry, `
import Type from ${JSON.stringify(typeboxUrl)};
export default function (pi) {
  const startupSnapshot = {
    tools: pi.getAllTools().map((tool) => tool.name),
    commands: pi.getCommands().map((command) => command.name),
    activeTools: pi.getActiveTools(),
  };
  pi.registerTool({ name: "worker_snapshot", label: "Snapshot", description: "Returns the parent session snapshot at worker initialization",
    loadMode: "essential", parameters: Type.Object({}),
    execute: async () => startupSnapshot });
  pi.registerTool({ name: "worker_settings", label: "Settings", description: "Reads merged host settings",
    parameters: Type.Object({}),
    execute: async () => pi.getSettings() });
  pi.registerTool({ name: "worker_branch", label: "Branch", description: "Reads the active session branch",
    parameters: Type.Object({}),
    execute: async (_id, _args, _signal, _update, ctx) => ({
      branch: ctx.sessionManager.getBranch(),
      idle: ctx.isIdle(),
    }) });
  pi.registerTool({ name: "worker_inner", label: "Inner", description: "Nested worker tool",
    parameters: Type.Object({ value: Type.String() }),
    execute: async (_id, args) => ({ content: [{ type: "text", text: args.value }] }) });
  pi.registerTool({ name: "worker_outer", label: "Outer", description: "Calls another worker tool",
    parameters: Type.Object({ value: Type.String() }),
    execute: async (_id, args, _signal, _update, ctx) => {
      const result = await ctx.executeTool("worker_inner", { value: args.value });
      ctx.ui.notify("nested tool completed", "info");
      pi.sendMessage({ customType: "worker-integration", content: "sent", display: true }, { triggerTurn: false });
      pi.setActiveTools([...pi.getActiveTools(), "worker_inner"]);
      return result;
    } });
  pi.registerTool({ name: "worker_model", label: "Model", description: "Uses the trusted host model bridge",
    parameters: Type.Object({}),
    execute: async (_id, _args, _signal, _update, ctx) => {
      const model = ctx.modelRegistry.find("provider", "model-id");
      const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
      const result = await ctx.modelRegistry.streamSimple(model, { messages: [] }, {}).result();
      return { authOk: auth.ok, result };
    } });
  pi.registerTool({ name: "worker_async", label: "Async", description: "Sends an action after the tool returns",
    parameters: Type.Object({ marker: Type.String() }),
    execute: async (_id, args) => {
      setTimeout(() => pi.sendMessage({ customType: "worker-late-action", content: args.marker, display: true }), 10);
      return { content: [{ type: "text", text: "scheduled" }] };
    } });
  // Some plugins register tools during session_start; others register them later
  // from before_agent_start.
  pi.on("session_start", async () => {
    pi.registerTool({ name: "worker_session_start", label: "Startup", description: "Registered during session_start",
      parameters: Type.Object({}),
      execute: async () => ({ ready: true }) });
  });
  pi.on("before_agent_start", async () => {
    pi.registerTool({ name: "worker_late", label: "Late", description: "Registered after session startup",
      parameters: Type.Object({}),
      execute: async () => ({ ready: true }) });
  });
  pi.registerCommand("worker-prompt", { description: "Requests a host UI choice",
    handler: async (_args, ctx) => {
      const choice = await ctx.ui.select("Choose", ["yes", "no"]);
      ctx.ui.notify("choice: " + choice, "info");
    } });
  pi.registerShortcut("ctrl+shift+k", { description: "Test shortcut",
    handler: async (ctx) => ctx.ui.notify("shortcut invoked", "info") });
  pi.on("agent_start", async (_event, ctx) => {
    ctx.ui.setStatus("worker-test", ctx.ui.theme.fg("accent", "ready"));
    ctx.ui.setWidget("worker-widget", ["line one", "line two"]);
    ctx.ui.setEditorComponent(() => ({
      setAutocompleteProvider(baseProvider) {
        this.autocompleteProvider = {
          getSuggestions: async () => ({ prefix: "@", items: [{ value: "@src/", label: "src/", description: "directory" }] }),
          applyCompletion: (...args) => baseProvider.applyCompletion(...args),
        };
      },
    }));
  });
}
`);
  const host = createPluginWorkerHost();
  try {
    const initialized = await host.initialize({
      paths: [entry], cwd: root, allowedRoots: [root], projectTrusted: true,
      activeTools: ["read"], toolNames: ["read", "write"], commandNames: ["existing-command"],
      settings: { codemode: { mode: "only" }, contextMode: { enabled: true } },
    });
    assert.deepEqual(initialized.tools.map((tool) => tool.name).sort(), ["worker_async", "worker_branch", "worker_inner", "worker_model", "worker_outer", "worker_settings", "worker_snapshot"]);
    assert.equal(initialized.tools.find((tool) => tool.name === "worker_snapshot")?.loadMode, "essential",
      "the worker must preserve SDK tool-load metadata when serializing registrations");
    assert.ok(initialized.tools.every((tool) => tool.sourceInfo?.path === entry), "tool metadata must retain its owning extension path");
    assert.ok(!initialized.tools.some((tool) => tool.name === "worker_late"), "before_agent_start tools must not appear during initialization");
    assert.ok(!initialized.tools.some((tool) => tool.name === "worker_session_start"), "session_start tools must not appear before startup");
    const startup = await host.emit({ event: "session_start", payload: { reason: "startup" }, context: {} }, new AbortController().signal);
    assert.ok(startup.registrations?.tools.some((tool) => tool.name === "worker_session_start"),
      "tools registered by session_start must be synchronized to the parent");
    const startupCall = await host.call({ tool: "worker_session_start", args: {}, toolCallId: "startup-1", context: {} }, new AbortController().signal);
    assert.deepEqual(startupCall.result, { ready: true });
    const started = await host.emit({ event: "before_agent_start", payload: { systemPrompt: "prepare" }, context: {} }, new AbortController().signal);
    assert.ok(started.registrations?.tools.some((tool) => tool.name === "worker_late"),
      "tools registered by before_agent_start must be synchronized to the parent");
    const lateCall = await host.call({ tool: "worker_late", args: {}, toolCallId: "late-1", context: {} }, new AbortController().signal);
    assert.deepEqual(lateCall.result, { ready: true });
    const snapshot = await host.call({
      tool: "worker_snapshot", args: {}, toolCallId: "snapshot-1", context: {},
    }, new AbortController().signal);
    assert.deepEqual(snapshot.result.tools, ["read", "write"]);
    assert.deepEqual(snapshot.result.commands, ["existing-command"]);
    assert.deepEqual(snapshot.result.activeTools, ["read"]);
    const settingsCall = await host.call({
      tool: "worker_settings", args: {}, toolCallId: "settings-1", context: {},
    }, new AbortController().signal);
    assert.deepEqual(settingsCall.result, { codemode: { mode: "only" }, contextMode: { enabled: true } },
      "extensions must receive the same merged settings as the parent session");
    await host.setSettings({ codemode: { mode: "full" }, contextMode: { enabled: false } });
    const resyncedSettings = await host.call({
      tool: "worker_settings", args: {}, toolCallId: "settings-2", context: {},
    }, new AbortController().signal);
    assert.deepEqual(resyncedSettings.result, { codemode: { mode: "full" }, contextMode: { enabled: false } },
      "a plugins.settings push after bind must replace the load-time settings snapshot the extension reads");
    const branchCall = await host.call({
      tool: "worker_branch", args: {}, toolCallId: "branch-1",
      context: { sessionEntries: [{ id: "old-entry" }], sessionBranch: [{ id: "branch-entry" }], isIdle: false },
    }, new AbortController().signal);
    assert.deepEqual(branchCall.result.branch, [{ id: "branch-entry" }]);
    assert.equal(branchCall.result.idle, false);
    assert.equal(initialized.commands[0]?.name, "worker-prompt");
    assert.equal(initialized.shortcuts[0]?.key, "ctrl+shift+k");

    const signal = new AbortController().signal;
    const call = await host.call({
      tool: "worker_outer", args: { value: "nested result" }, toolCallId: "outer-1",
      context: { hasUI: true, projectTrusted: true },
    }, signal);
    assert.equal(call.__piDeskPluginWorkerEnvelope, 1);
    assert.equal(call.result.content[0].text, "nested result");
    assert.ok(call.actions.some((action) => action.type === "notify" && action.message === "nested tool completed"));
    assert.ok(call.actions.some((action) => action.type === "sendMessage"));
    assert.deepEqual(call.actions.find((action) => action.type === "setActiveTools")?.baseTools, ["read"]);
    assert.deepEqual(call.actions.find((action) => action.type === "setActiveTools")?.tools, ["read", "worker_inner"]);

    const lateActions = [];
    const asyncCall = await host.call({
      tool: "worker_async", args: { marker: "late" }, toolCallId: "async-1", context: { hasUI: true },
    }, signal, undefined, async (method, args) => {
      lateActions.push({ method, args });
      return true;
    });
    assert.equal(asyncCall.result.content[0].text, "scheduled");
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(lateActions.some((request) => request.method === "host.action"
      && request.args.type === "sendMessage" && request.args.message.customType === "worker-late-action"));

    // Each async callback must retain the host-request channel of its originating call.
    const routed = { first: [], second: [] };
    await Promise.all(["first", "second"].map(async (marker) => {
      await host.call({
        tool: "worker_async", args: { marker }, toolCallId: "async-" + marker, context: { hasUI: true },
      }, signal, undefined, async (method, args) => {
        routed[marker].push({ method, args });
        return true;
      });
    }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    for (const marker of ["first", "second"]) {
      assert.ok(routed[marker].some((request) => request.method === "host.action"
        && request.args.message?.content === marker), "late action should return to its originating call: " + marker);
    }

    const modelRequests = [];
    const modelCall = await host.call({
      tool: "worker_model", args: {}, toolCallId: "model-1",
      context: {
        models: [{ provider: "provider", id: "model-id" }],
        availableModels: [{ provider: "provider", id: "model-id" }],
        scopedModels: [{ model: { provider: "provider", id: "model-id" } }],
      },
    }, signal, undefined, async (method, args) => {
      modelRequests.push({ method, args });
      if (method === "model.hasAuth") return { ok: true };
      if (method === "model.streamSimple") return { role: "assistant", content: [{ type: "text", text: "host-generated summary" }] };
      throw new Error("unexpected host request: " + method);
    });
    assert.equal(modelCall.result.authOk, true);
    assert.equal(modelCall.result.result.content[0].text, "host-generated summary");
    assert.deepEqual(modelRequests.map((request) => request.method), ["model.hasAuth", "model.streamSimple"]);

    const hostRequests = [];
    const command = await host.call({
      kind: "command", tool: "worker-prompt", args: { args: "" }, context: { hasUI: true },
    }, signal, undefined, async (method, args) => {
      hostRequests.push({ method, args });
      return "yes";
    });
    assert.equal(command.__piDeskPluginWorkerEnvelope, 1);
    assert.equal(hostRequests[0]?.method, "ui.select");
    assert.deepEqual(hostRequests[0]?.args.options, ["yes", "no"]);
    assert.ok(hostRequests.some((request) => request.method === "host.action"
      && request.args.type === "notify" && request.args.message === "choice: yes"));

    const shortcut = await host.call({
      kind: "shortcut", tool: "ctrl+shift+k", args: {}, context: { hasUI: true },
    }, signal);
    assert.ok(shortcut.actions.some((action) => action.type === "notify" && action.message === "shortcut invoked"));

    const event = await host.emit({ event: "agent_start", payload: {}, context: { hasUI: false } }, signal);
    assert.equal(event.__piDeskPluginWorkerEnvelope, 1);
    assert.ok(event.actions.some((action) => action.type === "setStatus" && action.key === "worker-test"));
    assert.ok(event.actions.some((action) => action.type === "setWidget" && action.key === "worker-widget"
      && action.content[0] === "line one"));
    assert.ok(event.actions.some((action) => action.type === "registerAutocompleteProvider"));

    const suggestions = await host.call({
      kind: "autocomplete", tool: "autocomplete",
      args: { method: "getSuggestions", lines: ["@"], cursorLine: 0, cursorCol: 1 },
      context: {},
    }, signal);
    assert.equal(suggestions.result.items[0].value, "@src/");
    const completion = await host.call({
      kind: "autocomplete", tool: "autocomplete",
      args: { method: "applyCompletion", lines: ["@"], cursorLine: 0, cursorCol: 1, item: { value: "@src/", label: "src/" }, prefix: "@" },
      context: {},
    }, signal);
    assert.deepEqual(completion.result.lines, ["@src/"]);
  } finally {
    await host.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});


test("lifecycle hooks retain their owning extension identity for host requests", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-desk-plugin-worker-event-owner-"));
  const entry = join(root, "event-owner.mjs");
  await writeFile(entry, `
export default function (pi) {
  pi.registerCommand("owner-command", {
    handler: async (_args, ctx) => {
      await ctx.ui.confirm("Command owner check", "Confirm command owner identity");
    },
  });
  pi.on("agent_start", async (_event, ctx) => {
    await ctx.ui.confirm("Owner check", "Confirm owner identity");
  });
}
`);
  const host = createPluginWorkerHost();
  const signal = new AbortController().signal;
  try {
    await host.initialize({ paths: [entry], cwd: root, allowedRoots: [root], projectTrusted: false });
    const requests = [];
    await host.emit({
      event: "agent_start",
      payload: {},
      context: { hasUI: true },
    }, signal, async (method, args) => {
      requests.push({ method, args });
      return true;
    });
    const request = requests.find((item) => item.method === "ui.confirm");
    assert.ok(request, "the lifecycle hook should reach the parent UI bridge");
    assert.equal(request.args.__piDeskWorkerSourcePath, entry,
      "the worker host should attach the executing extension path");

    requests.length = 0;
    await host.call({
      kind: "command",
      tool: "owner-command",
      args: { args: "" },
      context: { hasUI: true },
    }, signal, undefined, async (method, args) => {
      requests.push({ method, args });
      return true;
    });
    const commandRequest = requests.find((item) => item.method === "ui.confirm");
    assert.ok(commandRequest, "the plugin command should reach the parent UI bridge");
    assert.equal(commandRequest.args.__piDeskWorkerSourcePath, entry,
      "commands must retain their registered extension identity");
  } finally {
    await host.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

test("provider-registering plugins can load their session-side instance", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-desk-plugin-worker-provider-"));
  const entry = join(root, "provider-extension.mjs");
  const marker = "__piDeskPluginWorkerProviderShutdown";
  delete globalThis[marker];
  await writeFile(entry, `
export default function (pi) {
  pi.on("session_shutdown", () => { globalThis.${marker} = true; });
  pi.registerProvider("host-owned-provider", {}, "provider-extension.mjs");
}
`);
  const host = createPluginWorkerHost();
  try {
    const loaded = await host.initialize({
      paths: [entry], cwd: root, allowedRoots: [root], projectTrusted: false,
    });
    assert.deepEqual(loaded.tools, [],
      "provider registration remains owned by the host instance; the worker copy can still load");
    await host.shutdown();
    assert.equal(globalThis[marker], true, "loaded worker extensions receive shutdown");
  } finally {
    await host.shutdown();
    delete globalThis[marker];
    await rm(root, { recursive: true, force: true });
  }
});


test("subagent proxy preloads session_start-created plugin tools before tool selection", async () => {
  const calls = [];
  const listeners = new Map();
  const tools = new Map();
  const sessionManager = {
    getSessionId: () => "child-session",
    getLeafId: () => "leaf",
    getEntries: () => [{ type: "session", id: "child-entry" }],
    getBranch: () => [{ type: "session", id: "child-entry" }],
  };
  const registry = {
    async ensureSession() {},
    getGeneration: () => 1,
    setPluginActionHandler() {},
    async callPluginWorker(_id, operation, payload) {
      calls.push({ operation, payload });
      if (operation === "plugins.init") {
        return { tools: [], commands: [], shortcuts: [], events: ["session_start"] };
      }
      if (operation === "plugins.event" && payload.event === "session_start") {
        return {
          __piDeskPluginWorkerEnvelope: 1,
          result: [],
          actions: [],
          registrations: {
            tools: [{
              name: "example_tool",
              label: "Example Tool",
              description: "Execute an example plugin operation",
              parameters: { type: "object", properties: {} },
              sourceInfo: { path: "/plugins/example-plugin/index.js" },
            }],
          },
        };
      }
      if (operation === "plugins.settings") return { synced: true };
      throw new Error("unexpected plugin worker operation: " + operation);
    },
  };
  const pi = {
    getActiveTools: () => ["read"],
    getAllTools: () => [...tools.values()].map(({ name }) => ({ name })),
    getCommands: () => [],
    getSettings: () => ({}),
    registerTool(definition) { tools.set(definition.name, definition); },
    registerCommand() {},
    registerShortcut() {},
    on(event, handler) { listeners.set(event, handler); },
    refreshTools() {},
  };
  const extension = createPluginWorkerProxyExtension({
    ownerSessionId: "child-session",
    registry,
    paths: ["/plugins/example-plugin/index.js"],
    cwd: "/workspace",
    allowedRoots: ["/workspace", "/plugins"],
    projectTrusted: false,
    prepareSessionStart: true,
    sessionStartContext: {
      sessionManager,
      isProjectTrusted: () => false,
      hasUI: false,
      isIdle: () => true,
    },
  });

  await extension(pi);

  assert.ok(tools.has("example_tool"), "session_start registrations must exist before ResourceLoader returns");
  const startupEvents = () => calls.filter(
    (call) => call.operation === "plugins.event" && call.payload.event === "session_start",
  );
  assert.equal(startupEvents().length, 1);
  const startupHandler = listeners.get("session_start");
  assert.equal(typeof startupHandler, "function");
  await startupHandler({ type: "session_start", reason: "startup" }, {
    sessionManager,
    isProjectTrusted: () => false,
    hasUI: false,
    isIdle: () => true,
  });
  assert.equal(startupEvents().length, 1, "the real SDK startup event must not run the plugin hook twice");

});




  
test("worker subscriptions are reference-counted and late host API subscriptions are detected", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-desk-plugin-subscriptions-"));
  const entry = join(root, "subscription-extension.mjs");
  const typeboxUrl = import.meta.resolve("typebox");
  const channel = "example:shared-event";
  const hostChannel = "example:host:request:v1";
  await writeFile(entry, `
import Type from ${JSON.stringify(typeboxUrl)};
export default function (pi) {
  let calls = 0;
  const removeFirst = pi.on(${JSON.stringify(channel)}, () => { calls += 1; });
  const removeSecond = pi.on(${JSON.stringify(channel)}, () => { calls += 10; });
  pi.registerTool({
    name: "subscription_count",
    label: "Subscription count",
    description: "Read event handler count",
    parameters: Type.Object({}),
    execute: async () => ({ calls }),
  });
  pi.registerTool({
    name: "remove_first_subscription",
    label: "Remove first subscription",
    description: "Remove one of two listeners",
    parameters: Type.Object({}),
    execute: async () => { removeFirst(); return { removed: true }; },
  });
  pi.registerTool({
    name: "remove_second_subscription",
    label: "Remove second subscription",
    description: "Remove the remaining listener",
    parameters: Type.Object({}),
    execute: async () => { removeSecond(); return { removed: true }; },
  });
  const lateHostUnsubscribers = [];
  pi.registerTool({
    name: "subscribe_late_host_api",
    label: "Subscribe late host API",
    description: "Register a host API channel after initialization",
    parameters: Type.Object({}),
    execute: async () => {
      lateHostUnsubscribers.push(pi.on(${JSON.stringify(hostChannel)}, () => {}));
      return { subscribed: true };
    },
  });
  pi.registerTool({
    name: "remove_one_late_host_api",
    label: "Remove one late host API subscription",
    description: "Keep the host owner active while another listener remains",
    parameters: Type.Object({}),
    execute: async () => {
      lateHostUnsubscribers.shift()?.();
      return { removed: true };
    },
  });
  let removeLateWorkerEvent;
  pi.registerTool({
    name: "subscribe_late_worker_event",
    label: "Subscribe late worker event",
    description: "Subscribe to a non-host event after host ownership changes",
    parameters: Type.Object({}),
    execute: async () => {
      removeLateWorkerEvent = pi.on("example:late-event", () => {});
      return { subscribed: true };
    },
  });
  pi.registerTool({
    name: "remove_late_worker_event",
    label: "Remove late worker event",
    description: "Release the remaining subscription owned by the extension",
    parameters: Type.Object({}),
    execute: async () => {
      removeLateWorkerEvent?.();
      return { removed: true };
    },
  });
}
`);
  const frames = [];
  const host = createPluginWorkerHost({ sendEvent: (frame) => frames.push(frame) });
  try {
    const initialized = await host.initialize({
      paths: [entry], cwd: root, allowedRoots: [root],
      projectTrusted: true, hostRouting: true,
    });
    const initialSubscription = initialized.subscriptions.find((item) =>
      item.channel === channel && item.sourcePath === realpathSync(entry));
    assert.deepEqual(
      { hostOwnedCount: initialSubscription?.hostOwnedCount, workerCount: initialSubscription?.workerCount },
      { hostOwnedCount: 0, workerCount: 2 },
      "plugins.init returns exact per-listener counts for the initial snapshot",
    );
    assert.equal(frames.filter((frame) =>
      frame.event === "__piDeskPluginSubscription" && frame.payload?.channel === channel).length, 0,
      "initial subscriptions are represented by the snapshot, not duplicate streaming deltas");
    const signal = new AbortController().signal;
    const emit = () => host.emitBus({ event: channel, payload: {}, context: {} }, signal);
    const count = async () => (await host.call({
      tool: "subscription_count", args: {}, toolCallId: "count", context: {},
    }, signal)).result.calls;

    await emit();
    assert.equal(await count(), 11, "both registered listeners receive the first event");

    await host.call({ tool: "remove_first_subscription", args: {}, toolCallId: "remove-1", context: {} }, signal);
    await emit();
    assert.equal(await count(), 21, "removing one listener must leave the other listener active");

    await host.call({ tool: "remove_second_subscription", args: {}, toolCallId: "remove-2", context: {} }, signal);
    await emit();
    assert.equal(await count(), 21, "removing the final listener stops delivery");

    await host.call({ tool: "subscribe_late_host_api", args: {}, toolCallId: "late-host-1", context: {} }, signal);
    await host.call({ tool: "subscribe_late_host_api", args: {}, toolCallId: "late-host-2", context: {} }, signal);
    const lateSubscriptions = frames.filter((frame) =>
      frame.event === "__piDeskPluginSubscription"
      && frame.payload?.channel === hostChannel
      && frame.payload?.removed === false);
    assert.equal(lateSubscriptions.length, 2, "both late host API listeners are tracked independently");
    assert.ok(lateSubscriptions.every((frame) => frame.payload.hostOwned === true),
      "host API protocol channels remain host-owned after initialization has completed");

    await host.call({ tool: "remove_one_late_host_api", args: {}, toolCallId: "late-host-remove-1", context: {} }, signal);
    await host.call({ tool: "subscribe_late_worker_event", args: {}, toolCallId: "late-worker-1", context: {} }, signal);
    const lateWorkerSubscriptions = frames.filter((frame) =>
      frame.event === "__piDeskPluginSubscription"
      && frame.payload?.channel === "example:late-event"
      && frame.payload?.removed === false);
    assert.equal(lateWorkerSubscriptions.at(-1)?.payload.hostOwned, true,
      "one remaining host API listener keeps the whole extension host-owned");

    await host.call({ tool: "remove_one_late_host_api", args: {}, toolCallId: "late-host-remove-2", context: {} }, signal);
    await host.call({ tool: "remove_late_worker_event", args: {}, toolCallId: "late-worker-remove", context: {} }, signal);
    await host.call({ tool: "subscribe_late_worker_event", args: {}, toolCallId: "late-worker-2", context: {} }, signal);
    const finalLateWorkerSubscription = frames.filter((frame) =>
      frame.event === "__piDeskPluginSubscription"
      && frame.payload?.channel === "example:late-event"
      && frame.payload?.removed === false).at(-1);
    assert.equal(finalLateWorkerSubscription?.payload.hostOwned, false,
      "the final host API unsubscribe releases host ownership");
  } finally {
    await host.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});
