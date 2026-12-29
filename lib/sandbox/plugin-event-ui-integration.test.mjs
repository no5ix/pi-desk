import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { createPluginWorkerHost } from "./plugin-worker-host.mjs";
import { createPluginWorkerProxyExtension } from "./plugin-worker-extension.ts";

const waitFor = async (predicate, message) => {
  for (let i = 0; i < 100; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(message);
};

async function fixture(root) {
  const entry = join(root, "fixture.mjs");
  const source = 'export default function (pi) {"use strict"; let next = 1; const tasks = new Map(); pi.events.on("fixture:host:request:v1", (frame) => { const task = tasks.get(String(frame.id)); if (frame.op === "finish" && task) { task.status = "completed"; pi.events.emit("fixture:host:changed:v1", { id: task.id, status: "completed" }); } if (frame.op === "stop" && task) { task.status = "killed"; pi.events.emit("fixture:host:changed:v1", { id: task.id, status: "killed" }); } }); pi.registerTool({ name: "fixture_start", parameters: { type: "object", properties: {} }, execute: async () => { const id = String(next++); tasks.set(id, { id, status: "running" }); pi.events.emit("fixture:host:changed:v1", { id, status: "running" }); return { id, status: "running" }; } }); pi.registerCommand("fixture_ui", { handler: async (_args, ctx) => { return ctx.ui.custom((tui, _theme, _keybindings, done) => { let value = 0; return { render: () => ["value=" + value], handleInput: (data) => { if (data === "x") { value += 1; tui.requestRender(); } if (data === "q") done("closed"); }, dispose: () => {} }; }, { overlay: true }); } }); }';
  await writeFile(entry, source);
  return entry;
}

async function harness(root, entry, sessionId = "session-a") {
  const rawBus = createEventBus();
  let actionHandler;
  let generation = 1;
  const makeHost = () => createPluginWorkerHost({ sendEvent: (frame) => { void actionHandler?.({ method: "host.event", args: frame }); } });
  let host = makeHost();
  const registry = {
    ensureSession: async () => {}, getGeneration: () => generation,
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
  const extension = createPluginWorkerProxyExtension({ ownerSessionId: sessionId, registry, paths: [entry], cwd: root, allowedRoots: [root], projectTrusted: true, eventBus: rawBus });
  const bus = extension.eventBus;
  const tools = new Map();
  const commands = new Map();
  const pi = {
    events: { emit: (channel, payload) => bus.emit(channel, payload), on: (channel, handler) => bus.on(channel, handler) },
    on: (channel, handler) => bus.on(channel, handler),
    getActiveTools: () => [], getAllTools: () => [], getCommands: () => [], getSettings: () => ({}),
    registerTool: (definition) => tools.set(definition.name, definition), registerCommand: (name, definition) => commands.set(name, definition), registerShortcut() {}, refreshTools() {},
  };
  await extension(pi);
  return {
    get host() { return host; }, bus, tools, commands,
    restart: async () => { await host.shutdown(); host = makeHost(); generation += 1; },
  };
}

function context(hasUI = false, sessionId = "session-a") {
  return { hasUI, sessionManager: { getSessionId: () => sessionId, getLeafId: () => undefined, getEntries: () => [], getBranch: () => [] }, isProjectTrusted: () => true, isIdle: () => true, ui: { notify() {} } };
}

test("worker event-bus state reaches the parent consumer without a second registry", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-plugin-event-"));
  try {
    const entry = await fixture(root);
    const { bus, tools } = await harness(root, entry);
    const changes = [];
    bus.on("fixture:host:changed:v1", (frame) => changes.push(frame));
    const started = await tools.get("fixture_start").execute("call", {}, undefined, undefined, context());
    assert.equal(started.id, "1");
    await waitFor(() => changes.some((frame) => frame.id === "1" && frame.status === "running"), "running frame did not cross the bus");
    bus.emit("fixture:host:request:v1", { op: "finish", id: "1" });
    await waitFor(() => changes.some((frame) => frame.id === "1" && frame.status === "completed"), "completion frame did not cross the bus");
    bus.emit("fixture:host:request:v1", { op: "stop", id: "1" });
    await waitFor(() => changes.some((frame) => frame.id === "1" && frame.status === "killed"), "stop frame did not cross the bus");
    assert.equal(changes.filter((frame) => frame.id === "1" && frame.status === "completed").length, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("session event buses and task actions remain isolated", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-plugin-isolation-"));
  try {
    const entry = await fixture(root);
    const a = await harness(root, entry, "session-a");
    const b = await harness(root, entry, "session-b");
    const changesA = [];
    const changesB = [];
    a.bus.on("fixture:host:changed:v1", (frame) => changesA.push(frame));
    b.bus.on("fixture:host:changed:v1", (frame) => changesB.push(frame));
    await a.tools.get("fixture_start").execute("a-1", {}, undefined, undefined, context(false, "session-a"));
    await b.tools.get("fixture_start").execute("b-1", {}, undefined, undefined, context(false, "session-b"));
    await waitFor(() => changesA.length === 1 && changesB.length === 1, "session frames crossed buses");
    a.bus.emit("fixture:host:request:v1", { op: "stop", id: "1" });
    await waitFor(() => changesA.some((frame) => frame.status === "killed"), "session A stop did not arrive");
    assert.equal(changesB.some((frame) => frame.status === "killed"), false);
    await a.host.shutdown();
    await b.tools.get("fixture_start").execute("b-2", {}, undefined, undefined, context(false, "session-b"));
    await waitFor(() => changesB.length === 2, "session B stopped receiving after session A closed");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("custom UI keeps its factory in the worker and routes render input and done", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-plugin-ui-"));
  try {
    const entry = await fixture(root);
    const { commands } = await harness(root, entry);
    let component;
    let resolveDone;
    const done = new Promise((resolve) => { resolveDone = resolve; });
    const ctx = context(true);
    ctx.ui.custom = async (factory) => {
      component = await factory({ requestRender() {} }, {}, {}, resolveDone);
      return done;
    };
    const running = commands.get("fixture_ui").handler("", ctx);
    await waitFor(() => component, "custom UI was not opened");
    await waitFor(() => component.render(80).length > 0, "custom UI did not render");
    assert.deepEqual(component.render(80), ["value=0"]);
    component.handleInput("x");
    await waitFor(() => component.render(80)[0] === "value=1", "custom UI input did not reach the worker");
    component.handleInput("q");
    assert.equal(await done, "closed");
    assert.deepEqual(await running, { completed: true });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("worker replacement routes a new activation without duplicate events", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-plugin-restart-"));
  try {
    const entry = await fixture(root);
    const h = await harness(root, entry);
    const changes = [];
    h.bus.on("fixture:host:changed:v1", (frame) => changes.push(frame));
    await h.tools.get("fixture_start").execute("before", {}, undefined, undefined, context());
    await waitFor(() => changes.length === 1, "initial task did not arrive");
    await h.restart();
    await h.tools.get("fixture_start").execute("after", {}, undefined, undefined, context());
    await waitFor(() => changes.length === 2, "new worker activation did not publish");
    assert.equal(changes.filter((frame) => frame.status === "running").length, 2);
    assert.equal(changes.at(-1).status, "running");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("worker disposal settles an open custom UI", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-plugin-ui-dispose-"));
  try {
    const entry = await fixture(root);
    const { commands, host } = await harness(root, entry);
    let component;
    let resolveDone;
    const done = new Promise((resolve) => { resolveDone = resolve; });
    const ctx = context(true);
    ctx.ui.custom = async (factory) => {
      component = await factory({ requestRender() {} }, {}, {}, resolveDone);
      return done;
    };
    const running = commands.get("fixture_ui").handler("", ctx);
    await waitFor(() => component, "custom UI was not opened");
    await host.shutdown();
    assert.equal(await done, "disposed");
    assert.deepEqual(await running, { completed: true });
  } finally { await rm(root, { recursive: true, force: true }); }
});
