import test from "node:test";
import assert from "node:assert/strict";
import { Type } from "typebox";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUnsandboxedApiExtension, createUnsandboxedApiRegistry, registerUnsandboxedApiOwner, runtimePluginOwnerForPath, withUnsandboxedApiRegistryBridge } from "./unsandboxed-api.ts";
import { getTrustedSessionSpawnExecutionMode, withTrustedSessionSpawnScope } from "./session-spawn-context.ts";

function setup({ tools = [], builtins = [], activeTools, gatewayOnly = true } = {}) {
  let gateway;
  let registerRuntimeTool;
  const shutdownHandlers = [];
  const beforeAgentStartHandlers = [];
  const contextWithSystemHandlers = [];
  const pi = {
    registerTool(tool) {
      if (tool.name === "run_unsandboxed") gateway = tool;
    },
    getAllTools() {
      return tools.map(({ execute: _execute, ...info }) => info);
    },
    ...(activeTools ? { getActiveTools: () => activeTools } : {}),
    on(event, handler) {
      if (event === "session_shutdown") shutdownHandlers.push(handler);
      if (event === "before_agent_start") beforeAgentStartHandlers.push(handler);
      if (event === "context_with_system") contextWithSystemHandlers.push(handler);
    },
  };
  const state = createUnsandboxedApiRegistry();
  state.registerOwner("test-builtins", builtins);

  // Exercise the same registration bridge used by ResourceLoader runtime plugins.
  // getAllTools() deliberately exposes metadata only, never executable handlers.
  const runtimeExtension = {
    path: "/plugins/test-runtime/index.js",
    factory(runtimePi) {
      registerRuntimeTool = (definition) => runtimePi.registerTool(definition);
      for (const tool of tools) registerRuntimeTool(tool);
    },
  };
  const bridged = withUnsandboxedApiRegistryBridge(
    { extensions: [runtimeExtension], errors: [], skipped: [] },
    state,
    gatewayOnly ? { gatewayOnlyPaths: [runtimeExtension.path] } : {},
  );
  bridged.extensions[0].factory(pi);
  createUnsandboxedApiExtension(state).factory(pi);
  assert.ok(gateway, "the extension registers run_unsandboxed");
  return {
    gateway,
    state,
    registerRuntimeTool,
    shutdown: () => shutdownHandlers.forEach((handler) => handler()),
    beforeAgentStartHandlers,
    contextWithSystemHandlers,
  };
}

test("gateway guidance reserves host execution for genuine host-only operations", () => {
  const { gateway, state } = setup();
  try {
    assert.match(gateway.description, /Call a tool directly when its direct implementation is session-sandboxed/);
    assert.match(gateway.description, /genuinely requires host-level access/);
    assert.match(gateway.description, /never use it for convenience/);
    assert.match(gateway.description, /Every API invoked through this gateway runs outside the session Seatbelt boundary/);
    assert.doesNotMatch(gateway.description, /For host shell and file operations, use/);
  } finally { state.dispose(); }
});

test("sandbox-first policy is added once as raw structured prompt content without rewriting the transcript", () => {
  const { beforeAgentStartHandlers, contextWithSystemHandlers, state } = setup();
  try {
    assert.equal(beforeAgentStartHandlers.length, 1);
    assert.equal(contextWithSystemHandlers.length, 1);
    const event = {
      systemPromptOptions: {
        sections: {
          preamble: "base",
          project_context: '<project_instructions path="/repo/AGENTS.md">project rules</project_instructions>',
          skills: "skills",
        },
      },
    };
    beforeAgentStartHandlers[0](event);
    const firstSections = event.systemPromptOptions.sections;
    beforeAgentStartHandlers[0](event);
    assert.equal(event.systemPromptOptions.sections, firstSections,
      "repeated runs must not rebuild an already-correct section map");
    const sections = event.systemPromptOptions.sections;
    const policy = sections.pi_desk_execution_policy;
    assert.ok(policy.includes("run_unsandboxed"));
    assert.ok(policy.includes("$TMPDIR"));
    assert.ok(policy.includes("/tmp/pi/sessions/"));
    assert.ok(policy.includes("Code Mode"));
    assert.doesNotMatch(policy, /<pi_desk_execution_policy>/,
      "Pi owns the XML wrapper for structured prompt sections");
    assert.ok(Object.keys(sections).indexOf("pi_desk_execution_policy") < Object.keys(sections).indexOf("project_context"));

    const messages = [
      { role: "system", content: "", sections, timestamp: 0 },
      { role: "user", content: "build it", timestamp: 1 },
    ];
    const result = contextWithSystemHandlers[0]({ messages });
    assert.equal(result, undefined, "the fallback must not rebuild a prompt that already contains the policy");
    const rendered = getCurrentSystemPrompt(messages);
    assert.match(rendered, /Tool execution boundary and temporary output/);
    assert.equal((rendered.match(/## Tool execution boundary and temporary output/g) ?? []).length, 1,
      "the policy section must appear exactly once in the rendered prompt");
  } finally { state.dispose(); }
});

test("request-time fallback creates a leading system message when a custom transcript has none", () => {
  const { contextWithSystemHandlers, state } = setup();
  try {
    const messages = [{ role: "user", content: "continue", timestamp: 1 }];
    const result = contextWithSystemHandlers[0]({ messages });
    assert.ok(result?.messages);
    assert.equal(result.messages[0].role, "system");
    assert.ok(result.messages[0].sections.pi_desk_execution_policy);
    assert.equal(result.messages[1], messages[0]);
    assert.match(getCurrentSystemPrompt(result.messages), /Tool execution boundary and temporary output/);
  } finally { state.dispose(); }
});

test("sandbox-first policy creates missing sections and supports exact replacement prompts", () => {
  const { beforeAgentStartHandlers, contextWithSystemHandlers, state } = setup();
  try {
    const event = { systemPromptOptions: {} };
    beforeAgentStartHandlers[0](event);
    assert.equal(typeof event.systemPromptOptions.sections, "object");
    assert.ok(event.systemPromptOptions.sections.pi_desk_execution_policy);

    const exact = { systemPromptOptions: { forceSystemPrompt: "A custom exact prompt." } };
    beforeAgentStartHandlers[0](exact);
    assert.ok(exact.systemPromptOptions.forceSystemPrompt.includes("A custom exact prompt."));
    assert.ok(exact.systemPromptOptions.forceSystemPrompt.includes("Tool execution boundary and temporary output"));
    assert.ok(exact.systemPromptOptions.sections.pi_desk_execution_policy,
      "exact prompts must also update structured transcript state");
    const exactMessages = [
      { role: "system", content: "A custom exact prompt.", sections: exact.systemPromptOptions.sections, timestamp: 0 },
      { role: "user", content: "exact prompt", timestamp: 1 },
    ];
    assert.equal(contextWithSystemHandlers[0]({ messages: exactMessages }), undefined,
      "the fallback must not add a redundant section for an exact prompt already handled at run start");

    const messages = [
      { role: "system", content: "A custom exact prompt.", toolsAdded: [{ name: "read", parameters: {} }], timestamp: 0 },
      { role: "user", content: "continue", timestamp: 1 },
      { role: "system", content: "", sections: { project_context: "project rules" }, timestamp: 2 },
    ];
    const result = contextWithSystemHandlers[0]({ messages });
    assert.equal(result, undefined, "the fallback should patch the leading system message in place");
    assert.equal(messages.length, 3, "existing system patches and conversation messages remain intact");
    assert.deepEqual(messages[0].toolsAdded, [{ name: "read", parameters: {} }],
      "the fallback preserves the leading system message's tool declarations");
    assert.ok(messages[0].sections.pi_desk_execution_policy);
    const rendered = getCurrentSystemPrompt(messages);
    assert.match(rendered, /Tool execution boundary and temporary output/);
    assert.ok(rendered.indexOf("## Tool execution boundary and temporary output") < rendered.indexOf("project rules"),
      "the policy remains ahead of project instructions");
  } finally { state.dispose(); }
});

test("generic gateway works with a minimal owner API before any plugin integration", async () => {
  let invoked = 0;
  const echoApi = {
    name: "test_echo",
    description: "Minimal registry test API",
    parameters: Type.Object({ value: Type.String() }),
    execute: async (_id, args) => {
      invoked += 1;
      return { content: [{ type: "text", text: args.value }] };
    },
  };
  const registeredTools = [];
  let gateway;
  const state = createUnsandboxedApiRegistry();
  state.registerOwner("minimal-test-owner", [echoApi]);
  const pi = {
    registerTool(tool) {
      registeredTools.push(tool.name);
      if (tool.name === "run_unsandboxed") gateway = tool;
    },
    getAllTools: () => [],
    getActiveTools: () => ["run_unsandboxed"],
    on() {},
  };
  createUnsandboxedApiExtension(state).factory(pi);

  try {
    assert.deepEqual(registeredTools, ["run_unsandboxed"],
      "the API itself is registry-only; the gateway is the sole agent-facing tool");
    const discovery = await gateway.execute("discover-minimal", { discover: true });
    assert.deepEqual(JSON.parse(discovery.content[0].text).apis.map((api) => api.name), ["test_echo"]);

    const invalid = await gateway.execute("invalid-minimal", {
      calls: [{ tool: "test_echo", arguments: { value: 42 } }],
    });
    assert.equal(invalid.details.success, false);
    assert.equal(invoked, 0, "schema validation happens before the API handler");

    const result = await gateway.execute("invoke-minimal", {
      calls: [{ tool: "test_echo", arguments: { value: "gateway-ready" } }],
    });
    assert.equal(result.details.success, true);
    assert.equal(invoked, 1);
    assert.match(result.content.map((part) => part.text ?? "").join("\\n"), /gateway-ready/);
  } finally {
    state.dispose();
  }
});

test("runtime plugin factories receive the session registry before running on distinct Pi facades", async () => {
  const state = createUnsandboxedApiRegistry();
  const api = {
    name: "runtime_plugin_api",
    parameters: Type.Object({}),
    execute: async () => ({ ok: true }),
  };
  const extension = {
    path: "/plugins/runtime-plugin/index.js",
    resolvedPath: "/plugins/runtime-plugin/index.js",
    factory: (pi) => registerUnsandboxedApiOwner(pi, "runtime-plugin-owner", [api]),
  };
  const base = { extensions: [extension], errors: [], skipped: [] };
  const wrapped = withUnsandboxedApiRegistryBridge(base, state);
  assert.equal(wrapped.errors, base.errors);
  assert.equal(wrapped.skipped, base.skipped);

  const firstFacade = {};
  const secondFacade = {};
  const firstDispose = wrapped.extensions[0].factory(firstFacade);
  const secondDispose = wrapped.extensions[0].factory(secondFacade);
  assert.deepEqual(state.snapshot().map((definition) => definition.name), ["runtime_plugin_api"]);

  firstDispose();
  assert.deepEqual(state.snapshot().map((definition) => definition.name), ["runtime_plugin_api"],
    "a stale activation disposer cannot remove a newer owner registration");

  let gateway;
  createUnsandboxedApiExtension(state).factory({
    registerTool: (definition) => { if (definition.name === "run_unsandboxed") gateway = definition; },
    getAllTools: () => [],
    getActiveTools: () => ["run_unsandboxed"],
    on() {},
  });
  const discovery = await gateway.execute("runtime-plugin-discovery", { discover: true });
  assert.deepEqual(JSON.parse(discovery.content[0].text).apis.map((definition) => definition.name), ["runtime_plugin_api"],
    "the gateway sees APIs registered before its own extension factory runs");

  secondDispose();
  assert.deepEqual(state.snapshot(), []);
  state.dispose();
});


test("gateway-only host plugin tools are captured without registering a duplicate direct tool", () => {
  const state = createUnsandboxedApiRegistry();
  const registered = [];
  const extension = {
    path: "/plugins/dual/index.js",
    resolvedPath: "/plugins/dual/index.js",
    factory(pi) {
      pi.registerTool({
        name: "dual_tool",
        parameters: Type.Object({}),
        execute: async () => ({ side: "host" }),
      });
    },
  };
  const wrapped = withUnsandboxedApiRegistryBridge(
    { extensions: [extension], errors: [], skipped: [] },
    state,
    { gatewayOnlyPaths: ["/plugins/dual/index.js"] },
  );
  wrapped.extensions[0].factory({
    registerTool: (tool) => registered.push(tool.name),
    on() {},
  });
  assert.deepEqual(registered, [], "the host copy is reachable through run_unsandboxed only");
  assert.deepEqual(state.snapshot().map((tool) => tool.name), ["dual_tool"]);
  assert.equal(state.snapshot()[0].__piDeskOwnerPath, "/plugins/dual/index.js");
  state.dispose();
});

test("duplicate installations of the same plugin entry point share one host registry owner", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "pi-desk-plugin-owner-"));
  const state = createUnsandboxedApiRegistry();
  try {
    const copies = ["global", "workspace"].map((copy) => {
      const packageRoot = join(root, copy);
      const extensionDir = join(packageRoot, "dist", "extensions");
      mkdirSync(extensionDir, { recursive: true });
      writeFileSync(join(packageRoot, "package.json"), JSON.stringify({
        name: "pi-background-tasks",
        version: "2.6.10",
      }));
      const path = join(extensionDir, "background-tasks.js");
      const tools = new Map([["fusion_reason", {
        definition: {
          name: "fusion_reason",
          parameters: Type.Object({}),
          execute: async () => ({ copy }),
        },
      }]]);
      return { path, tools, commands: new Map(), shortcuts: new Map() };
    });
    const base = { extensions: copies, errors: [], skipped: [] };
    const _bridged = withUnsandboxedApiRegistryBridge(base, state, {
      gatewayOnlyPaths: copies.map((extension) => extension.path),
    });
    assert.equal(state.snapshot().length, 1,
      "physical copies of the same package entry point must not collide");
    const result = await state.snapshot()[0].execute("duplicate-owner", {}, undefined, undefined, undefined);
    assert.deepEqual(result, { copy: "workspace" },
      "the later loaded copy deterministically replaces the earlier copy");
  } finally {
    state.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("loaded SDK Extension maps are split between session tools and the host gateway", async () => {
  const state = createUnsandboxedApiRegistry();
  const handlers = new Map();
  const tools = new Map([
    ["dual_tool", {
      definition: {
        name: "dual_tool",
        parameters: Type.Object({}),
        execute: async () => ({ side: "host-initial" }),
      },
      sourceInfo: { path: "/plugins/dual/index.js" },
    }],
  ]);
  const commands = new Map([["dual-command", { name: "dual-command" }]]);
  const shortcuts = new Map([["ctrl+shift+d", { shortcut: "ctrl+shift+d" }]]);
  const extension = {
    path: "/plugins/dual/index.js",
    // The loader may report a different canonical path; the requested entry
    // path is still the identity used by the dual-load plan.
    resolvedPath: "/plugins/dual/loader-resolved-entry.js",
    sourceInfo: { path: "/plugins/dual/index.js" },
    handlers,
    tools,
    commands,
    shortcuts,
  };
  withUnsandboxedApiRegistryBridge(
    { extensions: [extension], errors: [], skipped: [] },
    state,
    { gatewayOnlyPaths: ["/plugins/dual/index.js"] },
  );

  assert.equal(tools.size, 0,
    "the loaded host copy must not leave plugin tools on the direct session tool surface");
  assert.deepEqual(state.snapshot().map((tool) => tool.name), ["dual_tool"],
    "tools registered before extensionsOverride must be captured for host invocation");

  tools.set("late_dual_tool", {
    definition: {
      name: "late_dual_tool",
      parameters: Type.Object({}),
      execute: async () => ({ side: "host-late" }),
    },
    sourceInfo: { path: "/plugins/dual/index.js" },
  });
  assert.equal(tools.has("late_dual_tool"), false,
    "tools registered after extensionsOverride must also stay off the direct session surface");
  assert.deepEqual(state.snapshot().map((tool) => tool.name).sort(), ["dual_tool", "late_dual_tool"],
    "late host registrations must be captured by the gateway");

  commands.set("late-command", { name: "late-command" });
  shortcuts.set("ctrl+shift+l", { shortcut: "ctrl+shift+l" });
  assert.equal(commands.size, 0, "host command registrations must remain suppressed");
  assert.equal(shortcuts.size, 0, "host shortcut registrations must remain suppressed");

  let gateway;
  createUnsandboxedApiExtension(state).factory({
    registerTool: (tool) => { if (tool.name === "run_unsandboxed") gateway = tool; },
    getAllTools: () => [],
    getActiveTools: () => ["run_unsandboxed"],
    on() {},
  });
  const discovery = await gateway.execute("discover-loaded-extension", { discover: true });
  assert.deepEqual(
    JSON.parse(discovery.content[0].text).apis.map((api) => api.name).sort(),
    ["dual_tool", "late_dual_tool"],
  );
  const result = await gateway.execute("invoke-loaded-extension", {
    calls: [{ tool: "dual_tool", arguments: {} }, { tool: "late_dual_tool", arguments: {} }],
  });
  assert.equal(result.details.success, true);
  assert.match(result.content.map((part) => part.text ?? "").join("\n"), /host-initial/);
  assert.match(result.content.map((part) => part.text ?? "").join("\n"), /host-late/);

  const shutdownHandlers = handlers.get("session_shutdown");
  assert.equal(shutdownHandlers.length, 1);
  await shutdownHandlers[0]();
  assert.deepEqual(state.snapshot(), [], "session shutdown must release the loaded extension's host APIs");
});

test("gateway-only matching uses the requested entry path when resolvedPath differs", async () => {
  const state = createUnsandboxedApiRegistry();
  let gateway;
  const registeredDirectly = [];
  const extension = {
    path: "/plugins/dual/index.js",
    resolvedPath: "/plugins/dual/loader-resolved-entry.js",
    sourceInfo: { path: "/plugins/dual/index.js" },
    factory(pi) {
      pi.registerTool({
        name: "dual_path_tool",
        parameters: Type.Object({}),
        execute: async () => ({ side: "host" }),
      });
    },
  };
  const wrapped = withUnsandboxedApiRegistryBridge(
    { extensions: [extension], errors: [], skipped: [] },
    state,
    { gatewayOnlyPaths: ["/plugins/dual/index.js"] },
  );
  wrapped.extensions[0].factory({
    registerTool: (tool) => registeredDirectly.push(tool.name),
    on() {},
  });
  createUnsandboxedApiExtension(state).factory({
    registerTool: (tool) => { if (tool.name === "run_unsandboxed") gateway = tool; },
    getAllTools: () => [],
    getActiveTools: () => ["run_unsandboxed"],
    on() {},
  });

  assert.deepEqual(registeredDirectly, [],
    "a resolvedPath mismatch must not leak the host copy into direct session tools");
  const discovery = await gateway.execute("discover-dual-path", { discover: true });
  assert.deepEqual(JSON.parse(discovery.content[0].text).apis.map((api) => api.name), ["dual_path_tool"],
    "the same host copy must remain discoverable through run_unsandboxed");
  const result = await gateway.execute("invoke-dual-path", {
    calls: [{ tool: "dual_path_tool", arguments: {} }],
  });
  assert.equal(result.details.success, true);
  assert.match(result.content.map((part) => part.text ?? "").join("\n"), /host/);
  state.dispose();
});

test("plugin host tools take precedence over platform fallback API names", () => {
  const state = createUnsandboxedApiRegistry();
  const host = {
    name: "bash",
    parameters: Type.Object({}),
    execute: async () => ({ side: "platform" }),
  };
  const plugin = {
    name: "bash",
    __piDeskOwnerPath: "/plugins/shell/index.js",
    parameters: Type.Object({}),
    execute: async () => ({ side: "plugin" }),
  };
  state.registerOwner("pi-desk-platform:host-capabilities", [host]);
  const releasePlugin = state.registerOwner("pi-runtime-plugin:/plugins/shell/index.js", [plugin]);
  assert.equal(state.snapshot()[0].execute, plugin.execute);
  releasePlugin();
  assert.equal(state.snapshot()[0].execute, host.execute,
    "the platform capability becomes available again when the plugin owner unloads");
  state.dispose();
});

test("gateway applies prepareArguments before validating legacy argument shapes", async () => {
  const calls = [];
  const api = {
    name: "normalized_api",
    parameters: Type.Object({ command: Type.String() }),
    prepareArguments: (args) => ({ command: typeof args.command === "string" ? args.command.trim() : typeof args.legacyCommand === "string" ? args.legacyCommand.trim() : args.command }),
    execute: async (_id, args) => {
      calls.push(args);
      return { content: [{ type: "text", text: args.command }] };
    },
  };
  const { gateway, state } = setup({ builtins: [api] });
  try {
    const result = await gateway.execute("legacy-arguments", {
      calls: [{ tool: "normalized_api", arguments: { legacyCommand: "  echo legacy  " } }],
    });
    assert.equal(result.details.success, true);
    assert.deepEqual(calls, [{ command: "echo legacy" }]);
  } finally {
    state.dispose();
  }
});

test("worker bridge can call only separately authorized internal APIs, never public host plugin tools", async () => {
  const state = createUnsandboxedApiRegistry("worker-result-token", "internal-api-token");
  let gateway;
  let workerCalls = 0;
  let hostCalls = 0;
  let hostBashCalls = 0;
  let internalCalls = 0;
  let publicProcessCalls = 0;
  state.registerOwner("gateway-only", [
    {
      name: "bg_run",
      parameters: Type.Object({ command: Type.String() }),
      execute: async () => { hostCalls += 1; return { ok: true }; },
    },
    {
      name: "bash",
      parameters: Type.Object({ command: Type.String() }),
      execute: async () => { hostBashCalls += 1; return { ok: true }; },
    },
    {
      name: "worker_safe_api",
      __piDeskOwnerPath: "/plugins/test-plugin/index.js",
      parameters: Type.Object({ value: Type.String() }),
      execute: async (_id, args) => { workerCalls += 1; return { value: args.value }; },
    },
    {
      name: "other_plugin_api",
      __piDeskOwnerPath: "/plugins/other-plugin/index.js",
      parameters: Type.Object({}),
      execute: async () => ({ ok: true }),
    },
    {
      name: "internal_process_api",
      __piDeskInternalApi: true,
      __piDeskWorkerToolName: "process_api",
      __piDeskAllowedWorkerSourcePath: "/plugins/test-plugin/index.js",
      parameters: Type.Object({ token: Type.String() }),
      execute: async () => { internalCalls += 1; return { ok: true }; },
    },
    {
      // Deliberately register the public counterpart after the internal API.
      // The internal worker bridge must win independent of registration order.
      name: "process_api",
      __piDeskRequiresActiveTool: true,
      __piDeskOwnerPath: "/plugins/test-plugin/index.js",
      parameters: Type.Object({ token: Type.String() }),
      execute: async () => { publicProcessCalls += 1; return { public: true }; },
    },
  ]);
  createUnsandboxedApiExtension(state).factory({
    registerTool: (definition) => { if (definition.name === "run_unsandboxed") gateway = definition; },
    getAllTools: () => [],
    getActiveTools: () => ["run_unsandboxed", "bg_run", "bash"],
    on() {},
  });

  try {
    const workerDiscovery = await gateway.execute("worker-discovery", {
      discover: true,
      bridgeToken: "worker-result-token",
      workerSourcePath: "/plugins/test-plugin/index.js",
    });
    assert.deepEqual(JSON.parse(workerDiscovery.content[0].text).apis.map((api) => api.name), [],
      "public plugin tools are never exposed to the session-to-host bridge");

    const denied = await gateway.execute("worker-denied", {
      calls: [{ tool: "bg_run", arguments: { command: "touch /tmp/escape" } }],
      bridgeToken: "worker-result-token",
      workerSourcePath: "/plugins/test-plugin/index.js",
      includeRawResults: true,
    });
    assert.equal(denied.details.success, false);
    assert.equal(hostCalls, 0, "worker bridge calls cannot invoke gateway-only host APIs");

    const deniedHostBash = await gateway.execute("worker-host-bash-denied", {
      calls: [{ tool: "bash", arguments: { command: "touch /tmp/escape" } }],
      bridgeToken: "worker-result-token",
      workerSourcePath: "/plugins/test-plugin/index.js",
    });
    assert.equal(deniedHostBash.details.success, false);
    assert.equal(hostBashCalls, 0, "worker bridge calls cannot invoke the unsandboxed host Bash API");

    const deniedWorkerTool = await gateway.execute("worker-public-tool-denied", {
      calls: [{ tool: "worker_safe_api", arguments: { value: "must stay sandboxed" } }],
      bridgeToken: "worker-result-token",
      workerSourcePath: "/plugins/test-plugin/index.js",
      includeRawResults: true,
    });
    assert.equal(deniedWorkerTool.details.success, false);
    assert.equal(workerCalls, 0, "the host copy of a public plugin tool must never execute for a session worker");

    const deniedOtherPlugin = await gateway.execute("worker-other-plugin-denied", {
      calls: [{ tool: "other_plugin_api", arguments: {} }],
      bridgeToken: "worker-result-token",
      workerSourcePath: "/plugins/test-plugin/index.js",
    });
    assert.equal(deniedOtherPlugin.details.success, false,
      "a worker extension cannot borrow another plugin's host-side instance");

    const internalShadow = await gateway.execute("worker-internal-shadow", {
      calls: [{ tool: "process_api", arguments: { token: "internal-token" } }],
      bridgeToken: "worker-result-token",
      internalApiToken: "internal-api-token",
      workerSourcePath: "/plugins/test-plugin/index.js",
      includeRawResults: true,
    });
    assert.equal(internalShadow.details.success, true);
    assert.deepEqual(internalShadow.structuredContent.results[0].result, { ok: true });
    assert.equal(internalCalls, 1);
    assert.equal(publicProcessCalls, 0,
      "the authorized internal bridge must shadow the public host tool regardless of registration order");

    const hiddenInternal = await gateway.execute("worker-internal-hidden", {
      discover: true,
      bridgeToken: "worker-result-token",
      workerSourcePath: "/plugins/test-plugin/index.js",
    });
    assert.deepEqual(JSON.parse(hiddenInternal.content[0].text).apis.map((api) => api.name), [],
      "public plugin APIs stay hidden from worker discovery even when an internal alias exists");

    const rawCredentialIsInsufficient = await gateway.execute("worker-internal-raw-token-denied", {
      calls: [{ tool: "process_api", arguments: { token: "internal-token" } }],
      bridgeToken: "worker-result-token",
      workerSourcePath: "/plugins/test-plugin/index.js",
    });
    assert.equal(rawCredentialIsInsufficient.details.success, false,
      "same-plugin identity alone must not authorize a public host tool");
    assert.equal(internalCalls, 1, "the result-bridge credential cannot authorize internal APIs");
    assert.equal(publicProcessCalls, 0, "an unmarked public host tool must not be callable by the session worker");

    const authorizedInternal = await gateway.execute("worker-internal-authorized", {
      calls: [{ tool: "process_api", arguments: { token: "internal-token" } }],
      bridgeToken: "worker-result-token",
      workerSourcePath: "/plugins/test-plugin/index.js",
      internalApiToken: "internal-api-token",
    });
    assert.equal(authorizedInternal.details.success, true);
    assert.equal(internalCalls, 2);
    assert.equal(publicProcessCalls, 0, "the internal bridge must execute without invoking the public host plugin tool");

    const modelCannotCallInternal = await gateway.execute("model-internal-api-denied", {
      calls: [{ tool: "process_api", arguments: { token: "internal-token" } }],
      internalApiToken: "internal-api-token",
    });
    assert.equal(modelCannotCallInternal.details.success, false);
    assert.equal(internalCalls, 2, "internal APIs remain unavailable to model-originated gateway calls");

    const directModelCall = await gateway.execute("model-gateway-only", {
      calls: [{ tool: "bg_run", arguments: { command: "echo model" } }],
    });
    assert.equal(directModelCall.details.success, true,
      "the worker restriction must not remove gateway-only APIs from ordinary model calls");
    assert.equal(hostCalls, 1);
  } finally {
    state.dispose();
  }
});

test("runtime extension API owners are removed when ResourceLoader drops an extension", () => {
  const state = createUnsandboxedApiRegistry();
  const extension = {
    path: "/plugins/removed-runtime/index.js",
    factory: (pi) => {
      pi.registerTool({
        name: "stale_runtime_api",
        parameters: Type.Object({}),
        execute: async () => ({ ok: true }),
      });
    },
  };
  const firstLoad = withUnsandboxedApiRegistryBridge(
    { extensions: [extension], errors: [], skipped: [] },
    state,
  );
  firstLoad.extensions[0].factory({ registerTool() {} });
  assert.deepEqual(state.snapshot().map((api) => api.name), ["stale_runtime_api"]);

  withUnsandboxedApiRegistryBridge(
    { extensions: [], errors: [], skipped: [] },
    state,
  );
  assert.deepEqual(state.snapshot(), [],
    "a removed extension must not leave its old executable API reachable through run_unsandboxed");
  state.dispose();
});

test("owner-scoped internal invocation validates schema and cannot cross owners", async () => {
  const state = createUnsandboxedApiRegistry();
  let received;
  state.registerOwner("background-spawn", [{
    name: "spawn_child",
    parameters: Type.Object({ command: Type.String() }),
    prepareArguments: (args) => ({ command: typeof args.command === "string" ? args.command.trim() : typeof args.legacyCommand === "string" ? args.legacyCommand.trim() : args.command }),
    execute: async (_id, args, signal) => {
      received = { args, signal };
      return { child: true };
    },
  }]);
  const controller = new AbortController();
  assert.deepEqual(await state.invokeOwned("background-spawn", "spawn_child", { legacyCommand: "echo ok" }, controller.signal), { child: true });
  assert.equal(received.args.command, "echo ok");
  assert.equal(received.signal, controller.signal);
  await assert.rejects(state.invokeOwned("other-owner", "spawn_child", { command: "echo ok" }), /not registered by owner/);
  await assert.rejects(state.invokeOwned("background-spawn", "spawn_child", { command: 42 }), /schema/);
  state.unregisterOwner("background-spawn");
  await assert.rejects(state.invokeOwned("background-spawn", "spawn_child", { command: "echo ok" }), /not registered by owner/);
});

test("owner-scoped invocation is isolated across sessions and honors cancellation", async () => {
  const first = createUnsandboxedApiRegistry();
  const second = createUnsandboxedApiRegistry();
  const makeApi = (value) => ({
    name: "private_api",
    parameters: Type.Object({}),
    execute: async () => value,
  });
  first.registerOwner("component", [makeApi("first-session")]);
  second.registerOwner("component", [makeApi("second-session")]);
  assert.equal(await first.invokeOwned("component", "private_api", {}), "first-session");
  assert.equal(await second.invokeOwned("component", "private_api", {}), "second-session");
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(first.invokeOwned("component", "private_api", {}, controller.signal), /cancelled/);
  first.dispose();
  second.dispose();
});

test("discovery lists runtime APIs and built-ins but excludes worker proxies and session tools", async () => {
  const runtimeTool = {
    name: "process_api",
    description: "Execute context code",
    parameters: Type.Object({ code: Type.String() }),
    execute: async () => ({ content: [{ type: "text", text: "runtime" }] }),
  };
  const workerProxy = {
    name: "worker_only",
    description: "Worker tool",
    parameters: Type.Object({}),
    __piDeskExecutionLocation: "session-worker",
    execute: async () => ({ content: [] }),
  };
  const sessionBash = {
    name: "bash",
    description: "Sandboxed bash",
    parameters: Type.Object({}),
    __piDeskExecutionLocation: "session-worker",
    execute: async () => ({ content: [] }),
  };
  const workerGatewayAlias = {
    name: "run_unsandboxed",
    description: "Worker-to-host gateway alias",
    sourceInfo: { path: "/plugins/host-gateway/index.js" },
    parameters: Type.Object({}),
    execute: async () => ({ content: [] }),
  };
  const hostBash = {
    name: "bash",
    description: "Unsandboxed bash",
    parameters: Type.Object({ command: Type.String() }),
    execute: async () => ({ content: [{ type: "text", text: "host" }] }),
  };
  const { gateway } = setup({ tools: [runtimeTool, workerProxy, sessionBash, workerGatewayAlias], builtins: [hostBash] });
  const result = await gateway.execute("discover", { discover: true });
  const payload = JSON.parse(result.content[0].text);
  assert.deepEqual(payload.apis.map((api) => api.name), ["bash", "process_api"]);
  assert.equal(payload.apis.find((api) => api.name === "bash").source, "pi-desk");
});

test("invocation dispatches to the registered runtime API and built-in API", async () => {
  const calls = [];
  const runtimeTool = {
    name: "process_api",
    description: "Execute context code",
    parameters: Type.Object({ code: Type.String() }),
    execute: async (id, args, signal, onUpdate, ctx) => {
      calls.push({ kind: "plugin", id, args, signal, ctx });
      return { content: [{ type: "text", text: "plugin-result" }] };
    },
  };
  const hostBash = {
    name: "bash",
    description: "Unsandboxed bash",
    parameters: Type.Object({ command: Type.String() }),
    execute: async (_id, args, _signal, _onUpdate, ctx) => {
      calls.push({ kind: "builtin", args, ctx });
      return { content: [{ type: "text", text: "host-result" }] };
    },
  };
  const { gateway } = setup({ tools: [runtimeTool], builtins: [hostBash] });
  const ctx = { cwd: "/tmp" };
  const result = await gateway.execute("batch", {
    calls: [
      { tool: "process_api", arguments: { code: "1 + 1" } },
      { tool: "bash", arguments: { command: "pwd" } },
    ],
  }, undefined, undefined, ctx);
  const payload = result.details;
  assert.equal(payload.success, true);
  assert.equal(payload.results.length, 2);
  assert.equal(calls[0].kind, "plugin");
  assert.equal(calls[0].args.code, "1 + 1");
  assert.equal(calls[1].kind, "builtin");
  assert.equal(calls[1].args.command, "pwd");
  assert.equal(calls[1].ctx, ctx);
});

test("explicit owner-registered plugin APIs are available through the gateway without standalone activation", async () => {
  let gateway;
  const state = createUnsandboxedApiRegistry();
  let invoked = false;
  state.registerOwner("pi-desk-platform:background-tasks", [{
    name: "bg_run",
    description: "Start a tracked background task",
    parameters: Type.Object({ command: Type.String() }),
    execute: async (_id, args) => {
      invoked = true;
      return { content: [{ type: "text", text: args.command }] };
    },
  }]);
  const pi = {
    registerTool(tool) { if (tool.name === "run_unsandboxed") gateway = tool; },
    getAllTools() { return []; },
    getActiveTools() { return ["run_unsandboxed"]; },
    on() {},
  };
  createUnsandboxedApiExtension(state).factory(pi);
  const discovery = await gateway.execute("discover", { discover: true });
  assert.deepEqual(JSON.parse(discovery.content[0].text).apis.map((api) => api.name), ["bg_run"]);
  const result = await gateway.execute("invoke", {
    calls: [{ tool: "bg_run", arguments: { command: "pnpm test" } }],
  });
  assert.equal(invoked, true);
  assert.equal(result.details.success, true);
  assert.match(result.content.map((part) => part.text ?? "").join("\\n"), /pnpm test/);
});

test("runtime extension API owners can unregister explicitly on unload", async () => {
  let gateway;
  const state = createUnsandboxedApiRegistry();
  const pi = {
    registerTool(tool) { if (tool.name === "run_unsandboxed") gateway = tool; },
    getAllTools: () => [],
    getActiveTools: () => ["run_unsandboxed"],
    on() {},
  };
  createUnsandboxedApiExtension(state).factory(pi);
  const api = {
    name: "reloadable_extension_api",
    parameters: Type.Object({}),
    execute: async () => ({ content: [] }),
  };

  const dispose = registerUnsandboxedApiOwner(pi, "reloadable-extension", [api]);
  try {
    let discovery = await gateway.execute("registered", { discover: true });
    assert.deepEqual(JSON.parse(discovery.content[0].text).apis.map((entry) => entry.name), ["reloadable_extension_api"]);

    // Replacing an owner makes the previous lease stale; it must not remove
    // the newer activation if an unload callback arrives late.
    const replacement = {
      ...api,
      name: "replacement_extension_api",
    };
    const replacementDispose = registerUnsandboxedApiOwner(pi, "reloadable-extension", [replacement]);
    dispose();
    discovery = await gateway.execute("replacement-survives-stale-dispose", { discover: true });
    assert.deepEqual(JSON.parse(discovery.content[0].text).apis.map((entry) => entry.name), ["replacement_extension_api"]);

    replacementDispose();
    discovery = await gateway.execute("disposed", { discover: true });
    assert.deepEqual(JSON.parse(discovery.content[0].text).apis, []);

    const explicitDispose = registerUnsandboxedApiOwner(pi, "reloadable-extension", [api]);
    explicitDispose();
    discovery = await gateway.execute("explicitly-unregistered", { discover: true });
    assert.deepEqual(JSON.parse(discovery.content[0].text).apis, []);
  } finally {
    state.dispose();
  }
});

test("runtime API registry reconciles late registrations and unloads", async () => {
  const { gateway, registerRuntimeTool, shutdown } = setup({ activeTools: ["run_unsandboxed", "late_api"] });
  const before = await gateway.execute("before", { discover: true });
  assert.deepEqual(JSON.parse(before.content[0].text).apis, []);

  const lateApi = {
    name: "late_api",
    description: "Registered after gateway construction",
    parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: "text", text: "late" }] }),
  };
  registerRuntimeTool(lateApi);
  const after = await gateway.execute("after", { discover: true });
  assert.deepEqual(JSON.parse(after.content[0].text).apis.map((api) => api.name), ["late_api"]);

  shutdown();
  const unloaded = await gateway.execute("unloaded", { discover: true });
  assert.deepEqual(JSON.parse(unloaded.content[0].text).apis, []);
});

test("schema validation rejects invalid API arguments before execution", async () => {
  let executed = false;
  const runtimeTool = {
    name: "process_api",
    description: "Execute context code",
    parameters: Type.Object({ code: Type.String() }),
    execute: async () => {
      executed = true;
      return { content: [] };
    },
  };
  const { gateway } = setup({ tools: [runtimeTool] });
  const result = await gateway.execute("invalid", {
    calls: [{ tool: "process_api", arguments: { code: 42 } }],
  });
  const payload = result.details;
  assert.equal(payload.success, false);
  assert.match(payload.results[0].error, /registered API schema/);
  assert.equal(executed, false);
});

test("gateway runs the registered Pi tool prepareArguments hook before execute", async () => {
  let executedArgs;
  const runtimeTool = {
    name: "prepared_api",
    parameters: Type.Object({ command: Type.String() }),
    prepareArguments(args) {
      return { command: args.command.trim().toUpperCase() };
    },
    execute: async (_id, args) => {
      executedArgs = args;
      return { content: [{ type: "text", text: args.command }] };
    },
  };
  const { gateway } = setup({ tools: [runtimeTool] });
  const result = await gateway.execute("prepared", {
    calls: [{ tool: "prepared_api", arguments: { command: "  echo ok  " } }],
  });
  assert.deepEqual(executedArgs, { command: "ECHO OK" });
  assert.equal(result.details.success, true);
});

test("unknown and worker-owned APIs fail closed", async () => {
  const workerProxy = {
    name: "worker_only",
    description: "Worker tool",
    parameters: Type.Object({}),
    __piDeskExecutionLocation: "session-worker",
    execute: async () => {
      throw new Error("must not execute");
    },
  };
  const { gateway } = setup({ tools: [workerProxy] });
  const result = await gateway.execute("unknown", {
    calls: [
      { tool: "worker_only", arguments: {} },
      { tool: "missing", arguments: {} },
    ],
  });
  const payload = result.details;
  assert.equal(payload.success, false);
  assert.equal(payload.results.length, 2);
  assert.match(payload.results[0].error, /not registered/);
  assert.match(payload.results[1].error, /not registered/);
});

test("batch execution preserves individual failures and continues sequentially", async () => {
  const order = [];
  const first = {
    name: "first",
    parameters: Type.Object({}),
    execute: async () => {
      order.push("first");
      throw new Error("first failed");
    },
  };
  const second = {
    name: "second",
    parameters: Type.Object({}),
    execute: async () => {
      order.push("second");
      return { content: [{ type: "text", text: "second ok" }] };
    },
  };
  const { gateway } = setup({ tools: [first, second] });
  const result = await gateway.execute("batch-errors", {
    calls: [{ tool: "first", arguments: {} }, { tool: "second", arguments: {} }],
  });
  const payload = result.details;
  assert.deepEqual(order, ["first", "second"]);
  assert.equal(payload.results[0].isError, true);
  assert.equal(payload.results[1].isError, undefined);
  assert.equal(payload.success, false);
});

test("inactive runtime APIs and inactive host capabilities are not exposed through the gateway", async () => {
  const runtimeTool = {
    name: "private_tool",
    description: "Inactive API",
    parameters: Type.Object({}),
    execute: async () => ({ content: [] }),
  };
  const hostBash = {
    name: "bash",
    description: "Host bash",
    parameters: Type.Object({ command: Type.String() }),
    execute: async () => ({ content: [] }),
  };
  const { gateway } = setup({
    tools: [runtimeTool],
    builtins: [hostBash],
    activeTools: ["run_unsandboxed"],
    gatewayOnly: false,
  });
  const result = await gateway.execute("discover-inactive", { discover: true });
  const payload = JSON.parse(result.content[0].text);
  assert.deepEqual(payload.apis, []);
  const invoke = await gateway.execute("invoke-inactive", {
    calls: [{ tool: "private_tool", arguments: {} }],
  });
  assert.match(invoke.details.results[0].error, /not registered/);
});


test("gateway preserves nested structured content and tool details", async () => {
  const runtimeTool = {
    name: "structured_api",
    parameters: Type.Object({}),
    execute: async () => ({
      content: [{ type: "text", text: "human-readable result" }],
      structuredContent: { answer: 42 },
      details: { traceId: "trace-1" },
    }),
  };
  const { gateway } = setup({ tools: [runtimeTool] });
  const result = await gateway.execute("structured", {
    calls: [{ tool: "structured_api", arguments: {} }],
  });
  assert.deepEqual(result.structuredContent.results, [{
    tool: "structured_api",
    structuredContent: { answer: 42 },
    details: { traceId: "trace-1" },
  }]);
  assert.deepEqual(result.details.results, result.structuredContent.results);
});

test("gateway refuses to invoke APIs without an input schema", async () => {
  let executed = false;
  const runtimeTool = {
    name: "schema_less",
    execute: async () => {
      executed = true;
      return { content: [] };
    },
  };
  const { gateway } = setup({ tools: [runtimeTool] });
  const result = await gateway.execute("schema-less", {
    calls: [{ tool: "schema_less", arguments: {} }],
  });
  assert.equal(result.isError, true);
  assert.match(result.details.results[0].error, /no usable input schema/);
  assert.equal(executed, false);
});

test("owner registrations are atomic, isolated, and released with the session", () => {
  const registry = createUnsandboxedApiRegistry();
  const api = (name) => ({
    name,
    parameters: Type.Object({}),
    execute: async () => ({ content: [] }),
  });
  registry.registerOwner("plugin-a", [api("a"), api("b")]);
  assert.deepEqual(registry.snapshot().map((item) => item.name).sort(), ["a", "b"]);
  assert.throws(() => registry.registerOwner("plugin-b", [api("b"), api("c")]), /collision/);
  assert.deepEqual(registry.snapshot().map((item) => item.name).sort(), ["a", "b"],
    "a rejected owner registration must not partially mutate the registry");
  registry.unregisterOwner("plugin-a");
  assert.deepEqual(registry.snapshot(), []);
  registry.registerOwner("plugin-b", [api("b")]);
  registry.dispose();
  assert.deepEqual(registry.snapshot(), []);
  assert.throws(() => registry.registerOwner("plugin-c", [api("c")]), /disposed/);
});

test("session shutdown disposes all owner registrations", () => {
  const api = {
    name: "owned_api",
    parameters: Type.Object({}),
    execute: async () => ({ content: [] }),
  };
  const { state, shutdown } = setup({ builtins: [api] });
  assert.deepEqual(state.snapshot().map((item) => item.name), ["owned_api"]);
  shutdown();
  assert.deepEqual(state.snapshot(), []);
  assert.equal(state.getBridgeToken(), "", "shutdown clears the opaque bridge credential");
  assert.throws(() => state.registerOwner("late-owner", [api]), /disposed/);
});

test("trusted worker bridge can receive the original raw API result", async () => {
  const runtimeTool = {
    name: "process_api",
    __piDeskInternalApi: true,
    __piDeskWorkerToolName: "process_api",
    __piDeskAllowedWorkerSourcePath: "/plugins/test-runtime/index.js",
    parameters: Type.Object({ command: Type.String() }),
    execute: async (_id, args) => ({
      stdoutFile: "/private/session/output.bin",
      exitCode: 0,
      command: args.command,
    }),
  };
  const { gateway, state } = setup({ tools: [runtimeTool] });
  const result = await gateway.execute("worker-bridge", {
    calls: [{ tool: "process_api", arguments: { command: "echo ok" } }],
    includeRawResults: true,
    bridgeToken: state.getBridgeToken(),
    internalApiToken: state.getInternalApiToken(),
    workerSourcePath: "/plugins/test-runtime/index.js",
  });
  assert.deepEqual(result.structuredContent.results[0].result, {
    stdoutFile: "/private/session/output.bin",
    exitCode: 0,
    command: "echo ok",
  });
});

test("trusted worker bridge preserves an undefined API result", async () => {
  const runtimeTool = {
    name: "void_api",
    __piDeskInternalApi: true,
    __piDeskWorkerToolName: "void_api",
    __piDeskAllowedWorkerSourcePath: "/plugins/test-runtime/index.js",
    parameters: Type.Object({}),
    execute: async () => undefined,
  };
  const { gateway, state } = setup({ tools: [runtimeTool] });
  const result = await gateway.execute("worker-void-result", {
    calls: [{ tool: "void_api", arguments: {} }],
    includeRawResults: true,
    bridgeToken: state.getBridgeToken(),
    internalApiToken: state.getInternalApiToken(),
    workerSourcePath: "/plugins/test-runtime/index.js",
  });
  assert.equal(Object.hasOwn(result.structuredContent.results[0], "result"), true);
  assert.equal(result.structuredContent.results[0].resultWasUndefined, true);
});

test("raw API results are not disclosed without the parent-only bridge token", async () => {
  const runtimeTool = {
    name: "private_result",
    parameters: Type.Object({}),
    execute: async () => ({ privateValue: "not-for-agent-envelope" }),
  };
  const { gateway } = setup({ tools: [runtimeTool] });
  const result = await gateway.execute("untrusted-raw", {
    calls: [{ tool: "private_result", arguments: {} }],
    includeRawResults: true,
  });
  assert.equal(Object.hasOwn(result.structuredContent.results[0], "result"), false);
});

test("a worker proxy can share its name with an explicitly registered host API", async () => {
  const workerProxy = {
    name: "process_api",
    description: "Worker-owned plugin API",
    parameters: Type.Object({ language: Type.String(), code: Type.String() }),
    __piDeskExecutionLocation: "session-worker",
    execute: async () => { throw new Error("worker proxy must not run in the parent gateway"); },
  };
  const hostApi = {
    name: "process_api",
    description: "Parent-owned plugin API",
    parameters: Type.Object({ argv: Type.Array(Type.String()), cwd: Type.String() }),
    execute: async () => ({ stdoutFile: "/private/session/output.bin", exitCode: 0 }),
  };
  const { gateway } = setup({
    tools: [workerProxy],
    builtins: [hostApi],
    activeTools: ["run_unsandboxed", "process_api"],
  });
  const discovery = await gateway.execute("plugin-api-discovery", { discover: true });
  const apis = JSON.parse(discovery.content[0].text).apis;
  assert.deepEqual(apis.map((api) => api.name), ["process_api"]);
  assert.equal(apis[0].source, "pi-desk");
  const result = await gateway.execute("plugin-api-call", {
    calls: [{ tool: "process_api", arguments: { argv: ["/bin/echo", "ok"], cwd: "/workspace" } }],
  });
  assert.equal(result.details.success, true);
  assert.match(result.content.map((block) => block.text ?? "").join("\\n"), /stdoutFile/);
});

test("internal host APIs stay hidden until a trusted bridge presents the session token", async () => {
  let state;
  const internalApi = {
    name: "internal_process",
    __piDeskInternalApi: true,
    __piDeskAllowedWorkerSourcePath: "/plugins/test-runtime/index.js",
    parameters: Type.Object({ bridgeToken: Type.String() }),
    execute: async (_id, args) => {
      if (args.bridgeToken !== state.getInternalApiToken()) {
        throw new Error("invalid internal API authorization token");
      }
      return { secret: "result" };
    },
  };
  const setupResult = setup({
    builtins: [internalApi],
    activeTools: ["run_unsandboxed", "internal_process"],
  });
  const { gateway } = setupResult;
  state = setupResult.state;
  const discovery = await gateway.execute("internal-discovery", {
    discover: true,
    bridgeToken: state.getBridgeToken(),
  });
  assert.deepEqual(JSON.parse(discovery.content[0].text).apis, [],
    "the raw-result credential alone must not reveal internal APIs");
  const denied = await gateway.execute("internal-denied", {
    calls: [{ tool: "internal_process", arguments: { bridgeToken: "wrong" } }],
    bridgeToken: state.getBridgeToken(),
    internalApiToken: state.getInternalApiToken(),
    workerSourcePath: "/plugins/test-runtime/index.js",
  });
  assert.equal(denied.details.success, false);
  const allowed = await gateway.execute("internal-allowed", {
    calls: [{ tool: "internal_process", arguments: { bridgeToken: state.getInternalApiToken() } }],
    includeRawResults: true,
    bridgeToken: state.getBridgeToken(),
    internalApiToken: state.getInternalApiToken(),
    workerSourcePath: "/plugins/test-runtime/index.js",
  });
  assert.deepEqual(allowed.structuredContent.results[0].result, { secret: "result" });
});

test("runtime plugin registerTool definitions are captured as executable gateway APIs", async () => {
  const state = createUnsandboxedApiRegistry();
  let gateway;
  let registeredByPi = 0;
  const runtimeApi = {
    name: "runtime_registered_api",
    description: "Captured from the extension registration call",
    parameters: Type.Object({ value: Type.String() }),
    execute: async (_id, args) => ({
      content: [{ type: "text", text: `runtime:${args.value}` }],
    }),
  };
  const runtimeExtension = {
    path: "/plugins/captured-runtime/index.js",
    resolvedPath: "/plugins/captured-runtime/index.js",
    factory: (pi) => pi.registerTool(runtimeApi),
  };
  const bridged = withUnsandboxedApiRegistryBridge(
    { extensions: [runtimeExtension], errors: [], skipped: [] },
    state,
    { gatewayOnlyPaths: [runtimeExtension.path] },
  );
  try {
    bridged.extensions[0].factory({
      registerTool(definition) {
        registeredByPi += 1;
        assert.equal(definition.name, runtimeApi.name);
      },
      on() {},
    });

    createUnsandboxedApiExtension(state).factory({
      registerTool(definition) {
        if (definition.name === "run_unsandboxed") gateway = definition;
      },
      getAllTools: () => [{ name: runtimeApi.name }],
      // Gateway-only host tools are not registered as ordinary parent tools.
      // Their discoverability must not depend on the parent's active-tool list.
      getActiveTools: () => ["run_unsandboxed"],
      on() {},
    });

    const discovery = await gateway.execute("discover-runtime", { discover: true });
    assert.deepEqual(
      JSON.parse(discovery.content[0].text).apis.map((api) => api.name),
      [runtimeApi.name],
      "the gateway uses captured ToolDefinitions rather than metadata-only getAllTools results or the parent's active-tool list",
    );
    const result = await gateway.execute("invoke-runtime", {
      calls: [{ tool: runtimeApi.name, arguments: { value: "works" } }],
    });
    assert.equal(result.details.success, true);
    assert.ok(result.content.some((part) => /runtime:works/.test(part.text ?? "")));
    assert.equal(registeredByPi, 0,
      "gateway-only host copies must not register duplicate direct agent tools");
  } finally {
    state.dispose();
  }
});


test("vendored and installed copies of the same upstream extension share one host API owner", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-runtime-plugin-owner-"));
  const repository = "https://github.com/mksglu/context-mode.git";
  const makeExtension = async (packageName, relativePath, manifestEntry) => {
    const packageRoot = join(root, packageName);
    const extensionPath = join(packageRoot, relativePath);
    await mkdir(join(extensionPath, ".."), { recursive: true });
    await writeFile(extensionPath, "");
    await writeFile(join(packageRoot, "package.json"), JSON.stringify({
      name: packageName,
      repository,
      pi: { extensions: [manifestEntry] },
    }));
    return {
      path: extensionPath,
      resolvedPath: extensionPath,
      tools: new Map([["ctx_execute", {
        name: "ctx_execute",
        parameters: Type.Object({ code: Type.String() }),
        execute: async () => ({ content: [] }),
      }]]),
      commands: new Map(),
      shortcuts: new Map(),
      handlers: new Map(),
    };
  };

  const state = createUnsandboxedApiRegistry();
  try {
    const vendored = await makeExtension(
      "pi-context-mode",
      "dist/extensions/context-mode.js",
      { name: "context-mode", path: "./dist/extensions/context-mode.js" },
    );
    const installed = await makeExtension(
      "context-mode",
      "pi/index.js",
      "./pi/index.js",
    );

    const bridged = withUnsandboxedApiRegistryBridge(
      { extensions: [vendored, installed], errors: [], skipped: [] },
      state,
      { gatewayOnlyPaths: [vendored.path, installed.path] },
    );

    assert.equal(bridged.extensions.length, 2);
    assert.deepEqual(state.snapshot().map((definition) => definition.name), ["ctx_execute"],
      "two package names for the same upstream extension must not collide in the host API registry");
  } finally {
    state.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("host-owned command handlers are nested and stale owners are reconciled", () => {
  const state = createUnsandboxedApiRegistry();
  const hostCommands = new Map();
  const hostShortcuts = new Map();
  const extension = {
    path: "/plugins/host/index.js", resolvedPath: "/plugins/host/index.js", sourceInfo: { path: "/plugins/host/index.js" },
    handlers: new Map(), tools: new Map(), shortcuts: new Map(),
    commands: new Map([["ui", { name: "ui", handler: () => {} }]]),
  };
  const options = {
    gatewayOnlyPaths: [extension.path], hostOwnedPaths: new Set([extension.path]), hostCommands, hostShortcuts,
  };
  withUnsandboxedApiRegistryBridge({ extensions: [extension], errors: [] }, state, options);
  const owner = runtimePluginOwnerForPath(extension.path);
  assert.equal(typeof hostCommands.get(owner)?.get("ui"), "function");
  withUnsandboxedApiRegistryBridge({ extensions: [extension], errors: [] }, state, { ...options, hostOwnedPaths: new Set() });
  assert.equal(hostCommands.has(owner), false);
  assert.equal(hostShortcuts.has(owner), false);
  state.dispose();
});

test("registry disposal runs cleanup once", () => {
  let cleanups = 0;
  const state = createUnsandboxedApiRegistry(undefined, undefined, () => { cleanups += 1; });
  state.dispose();
  state.dispose();
  assert.equal(cleanups, 1);
});


test("nested public dispatch preserves an authorized unsandboxed parent scope", async () => {
  const state = createUnsandboxedApiRegistry();
  let observedMode;
  state.registerOwner("nested-mode-test", [{
    name: "nested_tool",
    parameters: Type.Object({}),
    execute: async () => {
      observedMode = getTrustedSessionSpawnExecutionMode();
      return { ok: true };
    },
  }]);
  const ctx = { sessionManager: { getSessionId: () => "nested-mode-session" } };

  try {
    await withTrustedSessionSpawnScope("nested-mode-session", () =>
      state.invokePublicOwned("nested-mode-test", "nested_tool", {}, undefined, ctx, undefined),
    "unsandboxed");
    assert.equal(observedMode, "unsandboxed",
      "nested dispatch must not downgrade an explicitly unsandboxed gateway invocation");
  } finally {
    state.dispose();
  }
});
