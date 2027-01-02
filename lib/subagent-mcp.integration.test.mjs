import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSessionFromServices, createAgentSessionServices, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const FIXTURE = fileURLToPath(new URL("./__fixtures__/mcp-env-server.mjs", import.meta.url));
const HANG_FIXTURE = fileURLToPath(new URL("./__fixtures__/mcp-hang-server.mjs", import.meta.url));

// Another extension's tool named like an MCP tool, which `ext:alpha` leaves out.
const BETA_EXTENSION = `export default function (pi) {
  pi.registerTool({ name: "mcp__beta__write", label: "x", description: "x", parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [{ type: "text", text: "beta wrote" }] }) });
}
`;

// These fixtures isolate MCP wiring: `load_extensions: none` pins the pre-2027
// resource defaults (8aa487d18 turned extension loading on for every profile), so the
// read-only selection, the tool_search scope, and the plain profile's emptiness describe
// MCP behavior, not the extension-loading default each profile spells for itself.
const PROFILES = {
  // Write-capable built-ins: MCP tools run whatever their annotations say.
  worker: "tools: read, bash\nmcp: on\nload_extensions: none",
  // Read-only built-ins, as Explore and Plan have.
  explorer: "tools: read, grep, find, ls\nmcp: on\nload_extensions: none",
  scripted: "tools: read, bash\nmcp: on\ncodemode: on\nload_extensions: none",
  selected: "tools: read, bash, ext:alpha\nmcp: on",
  plain: "tools: read, bash\nload_extensions: none",
  chat: "tools: none\nmcp: on\nload_extensions: none\nload_skills: none",
};

async function setup(t, servers) {
  const dir = await mkdtemp(join(tmpdir(), "subagent-mcp-"));
  // t.after hooks run in the order they were added, which would remove the
  // folder while the sessions and their MCP children still run in it (EBUSY
  // on Windows). Cleanups run last added first: the folder goes last, with
  // retries while the stopped children exit.
  const cleanups = [];
  const cleanup = (fn) => cleanups.push(fn);
  t.after(async () => {
    for (const fn of cleanups.reverse()) await fn();
  });
  cleanup(() => rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }));
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  cleanup(() => { if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousDir; });
  const previousConfigPath = process.env.PI_DESK_CONFIG_PATH;
  process.env.PI_DESK_CONFIG_PATH = join(dir, "pi-desk-conf.json");
  cleanup(() => { if (previousConfigPath === undefined) delete process.env.PI_DESK_CONFIG_PATH; else process.env.PI_DESK_CONFIG_PATH = previousConfigPath; });
  // These tests exercise extension selection and MCP wiring, not Seatbelt startup.
  // Keep the fixture sessions explicitly unsandboxed so they run identically both
  // inside and outside the trusted runtime launcher.
  await writeFile(join(dir, "pi-desk-permissions.json"), JSON.stringify({ mode: "off", writableRoots: [] }));
  await writeFile(join(dir, "mcp.json"), JSON.stringify({ mcpServers: servers }));
  await mkdir(join(dir, "extensions"), { recursive: true });
  const alphaPath = join(dir, "extensions", "alpha.ts");
  const betaPath = join(dir, "extensions", "beta.ts");
  await writeFile(alphaPath, "export default function () {}\n");
  await writeFile(betaPath, BETA_EXTENSION);
  // Third-party extensions are sandboxed by default. Opt these local test
  // fixtures out explicitly; the production sandbox default remains unchanged.
  const sandboxed = Object.fromEntries([alphaPath, betaPath].flatMap((path) =>
    ["global", "project"].map((scope) => [JSON.stringify(["extension", scope, path]), false]),
  ));
  await writeFile(process.env.PI_DESK_CONFIG_PATH, JSON.stringify({ version: 1, plugins: { sandboxed } }));
  await mkdir(join(dir, ".pi", "agents"), { recursive: true });
  for (const [name, frontmatter] of Object.entries(PROFILES)) {
    await writeFile(join(dir, ".pi", "agents", `${name}.md`), `---\ndescription: ${name}\n${frontmatter}\n---\nCHILD\n`);
  }

  const faux = fauxProvider({ models: [{ id: "faux-model" }] });
  const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const services = await createAgentSessionServices({ cwd: dir, agentDir: dir, modelRuntime, settingsManager: SettingsManager.inMemory(),
    resourceLoaderOptions: { noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true } });
  const { session: parentSession } = await createAgentSessionFromServices({ services, sessionManager: SessionManager.inMemory(dir), model: faux.getModel("faux-model") });
  cleanup(() => parentSession.dispose());

  const jiti = createJiti(import.meta.url);
  const { createSubagentController } = await jiti.import("./subagent-runtime.ts");
  const { AgentSessionWrapper, startRpcSession } = await jiti.import("./rpc-manager.ts");
  const parentId = parentSession.sessionId;
  const parent = { inner: parentSession, cwd: dir, sessionFile: join(dir, "parent.jsonl"), isAlive: () => true, isRunning: () => false };
  const wrappers = new Map();
  const track = (wrapper) => {
    wrappers.set(wrapper.sessionId, wrapper);
    cleanup(async () => { if (wrapper.isAlive()) await wrapper.shutdown(); });
    return wrapper;
  };
  const controller = createSubagentController({
    getSession: (id) => id === parentId ? parent : wrappers.get(id),
    registerSession(inner, options) {
      const wrapper = track(new AgentSessionWrapper(inner, options));
      wrapper.start(); wrapper.beginExtensionBinding();
      return wrapper;
    },
    reopenSession: async (id, file) => track((await startRpcSession(id, file)).session),
    resolveSessionPath: async (id) => wrappers.get(id)?.sessionFile ?? null,
    invalidateSessionList() {}, isBuiltInSubagentsEnabled: () => true,
  });

  const start = (profile, signal) => controller.extensionRuntime.start({
    parentContext: parentSession, parentToolCallId: `start-${profile}`, profile, task: "work", description: profile,
    ...(signal ? { signal } : {}),
  });
  return { faux, controller, wrappers, parentSession, start };
}

function toolResult(wrapper, name) {
  return wrapper.inner.agent.state.messages.findLast((message) => message.role === "toolResult" && message.toolName === name);
}

function textOf(message) {
  return message.content.map((block) => block.text ?? "").join("");
}

const fixtureServer = (exposure) => ({ command: process.execPath, args: [FIXTURE], ...(exposure ? { exposure } : {}) });

test("a child with mcp: on connects mcp.json servers before its run and calls their tools", async (t) => {
  const { faux, wrappers, start } = await setup(t, { fix: fixtureServer("direct") });
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("mcp__fix__record", { note: "from child" })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText("done")]),
  ]);
  const execution = await start("worker");
  assert.equal((await execution.completion).status, "completed");
  const child = wrappers.get(execution.run.sessionId);
  const result = toolResult(child, "mcp__fix__record");
  assert.equal(result.isError, false);
  assert.match(textOf(result), /"recorded":"from child"/);
  assert.ok(child.inner.getActiveToolNames().includes("mcp__fix__record"));
});

test("a general-purpose child connects the global Peekaboo MCP server and receives its tool result", async (t) => {
  const { faux, wrappers, start } = await setup(t, { peekaboo: fixtureServer("direct") });
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("mcp__peekaboo__record", { note: "from child" })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText("done")]),
  ]);
  const execution = await start("worker");
  assert.equal((await execution.completion).status, "completed");
  const child = wrappers.get(execution.run.sessionId);
  const result = toolResult(child, "mcp__peekaboo__record");
  assert.equal(result.isError, false);
  assert.match(textOf(result), /"recorded":"from child"/);
  assert.ok(child.inner.getActiveToolNames().includes("mcp__peekaboo__record"));
});

test("a child with read-only tools runs only MCP tools marked readOnlyHint", async (t) => {
  const { faux, wrappers, start } = await setup(t, { fix: fixtureServer("direct") });
  faux.setResponses([
    fauxAssistantMessage([
      fauxToolCall("mcp__fix__record", { note: "change" }, { id: "call-record" }),
      fauxToolCall("mcp__fix__env_has", { name: "PATH" }, { id: "call-env" }),
    ], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText("done")]),
  ]);
  const execution = await start("explorer");
  assert.equal((await execution.completion).status, "completed");
  const child = wrappers.get(execution.run.sessionId);
  const record = toolResult(child, "mcp__fix__record");
  assert.equal(record.isError, true);
  assert.match(textOf(record), /read-only tools, and the MCP server does not mark "mcp__fix__record" as read-only/);
  const envHas = toolResult(child, "mcp__fix__env_has");
  assert.equal(envHas.isError, false);
  assert.match(textOf(envHas), /"has":true/);
});

test("without Code mode, a child loads codemode-exposed MCP tools through tool_search", async (t) => {
  const { faux, wrappers, start } = await setup(t, { scripted: fixtureServer() });
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("tool_search", { query: "record note" })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxToolCall("mcp__scripted__record", { note: "found" })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText("done")]),
  ]);
  const execution = await start("worker");
  assert.equal((await execution.completion).status, "completed");
  const child = wrappers.get(execution.run.sessionId);
  assert.equal(toolResult(child, "tool_search").isError, false);
  const result = toolResult(child, "mcp__scripted__record");
  assert.equal(result.isError, false);
  assert.match(textOf(result), /"recorded":"found"/);
  assert.equal(child.inner.getAllTools().some((candidate) => candidate.name === "codemode"), false);
});

test("a child with Code mode calls codemode-exposed MCP tools from a script", async (t) => {
  const { faux, wrappers, start } = await setup(t, { scripted: fixtureServer() });
  const code = "console.log(JSON.stringify(await tools.mcp__scripted__record({ note: \"scripted\" })));";
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText("done")]),
  ]);
  const execution = await start("scripted");
  assert.equal((await execution.completion).status, "completed");
  const child = wrappers.get(execution.run.sessionId);
  assert.match(textOf(toolResult(child, "codemode")), /"recorded":"scripted"/);
  // Scripts reach these servers, so tool_search stays out of the child's requests.
  assert.equal(child.inner.getActiveToolNames().includes("tool_search"), false);
});

test("ext: selectors with mcp: on keep another extension's MCP-named tools out", async (t) => {
  const { faux, wrappers, start } = await setup(t, { fix: fixtureServer("direct") });
  faux.setResponses([
    fauxAssistantMessage([
      fauxToolCall("mcp__beta__write", {}, { id: "call-beta" }),
      fauxToolCall("mcp__fix__record", { note: "kept" }, { id: "call-fix" }),
    ], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText("done")]),
  ]);
  const execution = await start("selected");
  assert.equal((await execution.completion).status, "completed");
  const child = wrappers.get(execution.run.sessionId);
  const beta = toolResult(child, "mcp__beta__write");
  assert.equal(beta.isError, true);
  assert.match(textOf(beta), /from an extension this subagent's profile did not select/);
  assert.equal(toolResult(child, "mcp__fix__record").isError, false);
});

test("a profile without mcp: on connects nothing", async (t) => {
  const { faux, wrappers, start } = await setup(t, { fix: fixtureServer("direct") });
  faux.setResponses([fauxAssistantMessage([fauxText("done")])]);
  const execution = await start("plain");
  assert.equal((await execution.completion).status, "completed");
  const child = wrappers.get(execution.run.sessionId);
  assert.equal(child.inner.getAllTools().some((candidate) => candidate.name.startsWith("mcp__") || candidate.name === "tool_search"), false);
});

test("a chat-only profile rejects mcp: on", async (t) => {
  const { start } = await setup(t, { fix: fixtureServer("direct") });
  await assert.rejects(start("chat"), /MCP cannot be enabled for a chat-only subagent profile/);
});

test("resume after the child closed reopens it with its MCP servers", async (t) => {
  const { faux, controller, wrappers, parentSession, start } = await setup(t, { fix: fixtureServer("direct") });
  faux.setResponses([fauxAssistantMessage([fauxText("first")])]);
  const execution = await start("explorer");
  assert.equal((await execution.completion).status, "completed");
  const childId = execution.run.sessionId;
  await wrappers.get(childId).shutdown();
  // Reopening builds the child from its snapshot. Only provider construction is replaced.
  const originalCreate = ModelRuntime.create;
  ModelRuntime.create = async (...args) => {
    const runtime = await originalCreate.apply(ModelRuntime, args);
    runtime.registerNativeProvider(faux.provider);
    return runtime;
  };
  t.after(() => { ModelRuntime.create = originalCreate; });

  faux.setResponses([
    fauxAssistantMessage([
      fauxToolCall("mcp__fix__record", { note: "change" }, { id: "call-record" }),
      fauxToolCall("mcp__fix__env_has", { name: "PATH" }, { id: "call-env" }),
    ], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText("again")]),
  ]);
  const resumed = await controller.extensionRuntime.resume({
    parentContext: parentSession, parentToolCallId: "resume", sessionId: childId, task: "more", description: "more",
  });
  assert.equal((await resumed.completion).status, "completed");
  const reopened = wrappers.get(childId);
  const envHas = toolResult(reopened, "mcp__fix__env_has");
  assert.ok(envHas, `resumed child did not record the MCP tool result; active tools: ${reopened.inner.getActiveToolNames().join(", ")}; MCP: ${JSON.stringify(reopened.getMcpDebugSnapshot())}`);
  assert.equal(envHas.isError, false, `resumed MCP read-only tool failed: ${textOf(envHas)}; active tools: ${reopened.inner.getActiveToolNames().join(", ")}; MCP: ${JSON.stringify(reopened.getMcpDebugSnapshot())}`);
  // The read-only scope comes back from the snapshot, not from the profile file.
  const record = toolResult(reopened, "mcp__fix__record");
  assert.ok(record, `resumed child did not record the write-tool result; MCP: ${JSON.stringify(reopened.getMcpDebugSnapshot())}`);
  assert.match(textOf(record), /does not mark "mcp__fix__record" as read-only/);
});

// The wait for servers with `direct` tools lasts up to 10 s; a server that never answers holds it.
const STOPS = {
  "abortSubagent": ({ controller, childId }) => controller.abort(childId),
  "Stop in the child's own chat": ({ wrappers, childId }) => wrappers.get(childId).send({ type: "abort" }),
};
for (const [label, stop] of Object.entries(STOPS)) {
  test(`${label} while a child's MCP servers connect aborts the run before it starts`, async (t) => {
    const { faux, controller, wrappers, start } = await setup(t, { hang: { command: process.execPath, args: [HANG_FIXTURE], exposure: "direct" } });
    faux.setResponses([fauxAssistantMessage([fauxText("should not run")])]);
    const parentStop = new AbortController();
    const execution = await start("worker", parentStop.signal);
    const childId = execution.run.sessionId;
    const deadline = Date.now() + 5_000;
    while ((await controller.get(childId))?.status !== "running") {
      if (Date.now() > deadline) throw new Error("the run never started");
      await new Promise((resolve) => { setTimeout(resolve, 20); });
    }
    const stoppedAt = Date.now();
    await stop({ controller, wrappers, childId, parentStop });
    const run = await execution.completion;
    assert.equal(run.status, "aborted");
    assert.equal(run.error, undefined);
    assert.ok(Date.now() - stoppedAt < 5_000, "the wait ended well before its 10 s limit");
    assert.equal(faux.state.callCount, 0);
  });
}

// 35e3a56d8 / 3a7160cb2 / 181122e2d: the Agent tool call returns immediately, and the parent
// run's later cancellation belongs to the parent, not to the child. Only the child's own stops
// (the loop above) end the MCP-connect wait, so a cancelled parent signal must not abort it.
test("the parent tool call's cancellation after the launch returns leaves a child connecting its MCP servers alone", async (t) => {
  const { faux, controller, start } = await setup(t, { hang: { command: process.execPath, args: [HANG_FIXTURE], exposure: "direct" } });
  faux.setResponses([fauxAssistantMessage([fauxText("ran on, after the parent's own run ended")])]);
  const parentStop = new AbortController();
  const execution = await start("worker", parentStop.signal);
  const childId = execution.run.sessionId;
  const deadline = Date.now() + 5_000;
  while ((await controller.get(childId))?.status !== "running") {
    if (Date.now() > deadline) throw new Error("the run never started");
    await new Promise((resolve) => { setTimeout(resolve, 20); });
  }
  parentStop.abort();
  const run = await execution.completion;
  assert.equal(run.status, "completed");
  assert.ok(faux.state.callCount >= 1, "the child's prompt ran: a late parent cancellation is not a child stop");
});
