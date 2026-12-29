import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { createPluginWorkerHost } from "./plugin-worker-host.mjs";
import { createPluginWorkerProxyExtension } from "./plugin-worker-extension.ts";
import {
  createUnsandboxedApiExtension,
  createUnsandboxedApiRegistry,
  withUnsandboxedApiRegistryBridge,
} from "./unsandboxed-api.ts";

const sdkEntry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
const loaderPath = join(dirname(sdkEntry), "core", "extensions", "loader.js");
const { createExtensionRuntime, loadExtensions } = await import(pathToFileURL(loaderPath).href);

async function fixture(root) {
  const packageRoot = join(root, "packages", "fixture-plugin");
  await mkdir(join(packageRoot, "dist"), { recursive: true });
  const good = join(packageRoot, "dist", "good.js");
  const bad = join(packageRoot, "dist", "bad.js");
  await writeFile(join(packageRoot, "package.json"), JSON.stringify({
    name: "fixture-plugin",
    pi: { extensions: [{ name: "fixture", path: "./dist/good.js" }, "./dist/bad.js"] },
  }));
  await writeFile(good, `
export default function (pi) {
  pi.registerTool({
    name: "fixture_dual",
    description: "Fixture dual-instance tool",
    parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
    execute: async (_id, args, _signal, _update, ctx) => ({
      content: [{ type: "text", text: (ctx?.sessionManager?.getSessionId?.() ?? ctx?.sessionId ?? "host") + ":" + args.value }],
    }),
  });
  pi.on("session_start", () => {
    pi.registerTool({
      name: "fixture_late",
      parameters: { type: "object", properties: {} },
      execute: async () => ({ content: [{ type: "text", text: "late" }] }),
    });
  });
  pi.on("input", () => {
    pi.registerTool({
      name: "fixture_input",
      parameters: { type: "object", properties: {} },
      execute: async () => ({ content: [{ type: "text", text: "input" }] }),
    });
  });
}
`);
  await writeFile(bad, "export default function () { throw new Error(\"fixture load failure\"); }\n");
  return { packageRoot, good, bad };
}

function workerContext() {
  return {
    sessionManager: {
      getSessionId: () => "worker-session",
      getLeafId: () => undefined,
      getEntries: () => [],
      getBranch: () => [],
    },
    isProjectTrusted: () => true,
    hasUI: false,
    isIdle: () => true,
  };
}

async function workerProxy(host, paths, root, packageRoot) {
  const registered = new Map();
  const handlers = new Map();
  const pi = {
    getActiveTools: () => ["fixture_dual", "fixture_late", "fixture_input"],
    getAllTools: () => [...registered.values()].map((tool) => ({ name: tool.name, description: tool.description })),
    getCommands: () => [],
    getSettings: () => ({}),
    registerTool: (definition) => registered.set(definition.name, definition),
    registerCommand() {},
    registerShortcut() {},
    refreshTools() {},
    on: (event, handler) => handlers.set(event, handler),
  };
  const registry = {
    ensureSession: async () => {},
    getGeneration: () => 1,
    setPluginActionHandler() {},
    callPluginWorker: async (_sessionId, op, payload) => {
      if (op === "plugins.init") return host.initialize(payload);
      if (op === "plugins.settings") return host.setSettings(payload.settings);
      if (op === "plugins.event") return host.emit(payload);
      if (op === "plugins.call") return host.call(payload);
      throw new Error("unexpected worker operation: " + op);
    },
  };
  const extension = createPluginWorkerProxyExtension({
    ownerSessionId: "worker-session",
    registry,
    paths,
    cwd: root,
    allowedRoots: [root, packageRoot],
    projectTrusted: true,
    prepareSessionStart: true,
    sessionStartContext: workerContext(),
  });
  await extension(pi);
  return { registered, handlers, context: workerContext() };
}

async function hostGateway(paths, root) {
  const state = createUnsandboxedApiRegistry();
  const bus = createEventBus();
  const loaded = await loadExtensions(paths, root, bus, createExtensionRuntime());
  const bridged = withUnsandboxedApiRegistryBridge(loaded, state, { gatewayOnlyPaths: paths });
  let gateway;
  createUnsandboxedApiExtension(state).factory({
    registerTool: (definition) => { if (definition.name === "run_unsandboxed") gateway = definition; },
    getAllTools: () => [],
    getActiveTools: () => ["run_unsandboxed"],
    on() {},
  });
  assert.ok(gateway, "host gateway was registered");
  return { state, loaded, bus, gateway, bridged };
}

test("one ordinary plugin registers and executes independently in worker and host", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-dual-instance-"));
  const worker = createPluginWorkerHost();
  let host;
  try {
    const { packageRoot, good } = await fixture(root);
    const proxy = await workerProxy(worker, [good], root, packageRoot);
    assert.ok(proxy.registered.has("fixture_dual"));
    assert.ok(proxy.registered.has("fixture_late"), "session_start registration reaches the parent proxy");
    assert.equal(proxy.registered.get("fixture_dual").__piDeskExecutionLocation, "session-worker");

    const workerResult = await proxy.registered.get("fixture_dual").execute(
      "worker-call", { value: "worker" }, undefined, undefined, proxy.context,
    );
    assert.equal(workerResult.content[0].text, "worker-session:worker");

    await proxy.handlers.get("input")({ prompt: "refresh" }, proxy.context);
    assert.ok(proxy.registered.has("fixture_input"), "lifecycle refresh preserves and adds tools");
    const inputResult = await proxy.registered.get("fixture_input").execute(
      "input-call", {}, undefined, undefined, proxy.context,
    );
    assert.equal(inputResult.content[0].text, "input");

    host = await hostGateway([good], root);
    assert.deepEqual(host.state.snapshot().map((tool) => tool.name), ["fixture_dual"]);
    const hostExtension = host.loaded.extensions.find((extension) => extension.path === good);
    assert.equal(hostExtension.tools.size, 0, "host copy is not leaked into direct session tools");
    const hostResult = await host.gateway.execute("host-call", {
      calls: [{ tool: "fixture_dual", arguments: { value: "host" } }],
    }, undefined, undefined, { sessionId: "host-session" });
    assert.ok(hostResult.content.some((block) => block.text === "host-session:host"));

    for (const handler of hostExtension.handlers.get("session_start") ?? []) {
      await handler({ type: "session_start" }, {});
    }
    assert.ok(host.state.snapshot().some((tool) => tool.name === "fixture_late"),
      "host lifecycle registration refreshes only the host registry");
  } finally {
    if (host) host.state.dispose();
    await worker.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

test("a failed extension does not discard successful worker or host registrations", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-dual-failure-"));
  const worker = createPluginWorkerHost();
  let host;
  try {
    const { packageRoot, good, bad } = await fixture(root);
    const initialized = await worker.initialize({
      paths: [good, bad], cwd: root, allowedRoots: [root, packageRoot], projectTrusted: true, settings: {},
    });
    assert.equal(initialized.errors.length, 1);
    assert.ok(initialized.tools.some((tool) => tool.name === "fixture_dual"));
    const workerResult = await worker.call({
      tool: "fixture_dual", args: { value: "still-working" }, context: { sessionId: "worker-session" },
    });
    assert.equal(workerResult.result.content[0].text, "worker-session:still-working");

    host = await hostGateway([good, bad], root);
    assert.equal(host.loaded.errors.length, 1);
    assert.ok(host.state.snapshot().some((tool) => tool.name === "fixture_dual"));
    const hostResult = await host.gateway.execute("host-after-failure", {
      calls: [{ tool: "fixture_dual", arguments: { value: "host-ok" } }],
    }, undefined, undefined, { sessionId: "host-session" });
    assert.ok(hostResult.content.some((block) => block.text === "host-session:host-ok"));
  } finally {
    if (host) host.state.dispose();
    await worker.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

test("duplicate worker registrations are diagnosed without replacing the owner", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-dual-collision-"));
  const worker = createPluginWorkerHost();
  try {
    const { packageRoot, good } = await fixture(root);
    const duplicate = join(packageRoot, "dist", "duplicate.js");
    await writeFile(duplicate, await readFile(good, "utf8"));
    const initialized = await worker.initialize({
      paths: [good, duplicate], cwd: root, allowedRoots: [root, packageRoot], projectTrusted: true, settings: {},
    });
    assert.equal(initialized.tools.filter((tool) => tool.name === "fixture_dual").length, 1);
    assert.equal(initialized.tools.find((tool) => tool.name === "fixture_dual").sourceInfo.path, good);
    assert.ok(initialized.errors.some((error) => /duplicate tool name: fixture_dual/.test(error.error)));
    const result = await worker.call({
      tool: "fixture_dual", args: { value: "owner" }, context: { sessionId: "worker-session" },
    });
    assert.equal(result.result.content[0].text, "worker-session:owner");
  } finally {
    await worker.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});
