import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { createSubagentController } = await jiti.import("./subagent-runtime.ts");
const { AgentSessionWrapper, startRpcSession } = await jiti.import("./rpc-manager.ts");

/**
 * A child runs on its parent's model runtime: the parent's model may come from a provider only the
 * parent's extensions registered (the faux provider stands for one here), which a child that loads
 * no extensions cannot register for itself. A child reopened to resume it — its wrapper released by
 * the idle timer in the meantime — must find the same model, not build a runtime that lacks it.
 */
async function harness(t) {
  const dir = await mkdtemp(join(tmpdir(), "pi-desk-subagent-model-runtime-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }));
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  // Default the per-session OS sandbox off in the isolated agent dir: these tests do not
  // run the trusted macOS child launcher, and the strict gate refuses to start without it.
  await import("node:fs").then(({ writeFileSync }) => writeFileSync(join(dir, "pi-desk-permissions.json"), JSON.stringify({ mode: "off", writableRoots: [], denyRead: [] }) + "\n"));
  t.after(() => {
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
  });

  const faux = fauxProvider({ models: [{ id: "parent-only-model" }] });
  const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const services = await createAgentSessionServices({
    cwd: dir,
    agentDir: dir,
    modelRuntime,
    settingsManager: SettingsManager.inMemory(),
    resourceLoaderOptions: { noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true },
  });
  const { session: parentInner } = await createAgentSessionFromServices({
    services,
    sessionManager: SessionManager.create(dir, join(dir, "sessions")),
    model: faux.getModel("parent-only-model"),
  });
  t.after(() => parentInner.dispose());

  const parentId = parentInner.sessionId;
  const wrappers = new Map();
  const filePaths = new Map();
  const parent = {
    inner: parentInner,
    cwd: dir,
    sessionFile: parentInner.sessionFile ?? join(dir, "parent.jsonl"),
    isAlive: () => true,
    isRunning: () => false,
    waitUntilReady: async () => {},
  };
  wrappers.set(parentId, parent);

  const controller = createSubagentController({
    getSession: (id) => wrappers.get(id),
    registerSession(inner, wrapperOptions) {
      const wrapper = new AgentSessionWrapper(inner, wrapperOptions);
      wrapper.start();
      wrapper.beginExtensionBinding();
      wrappers.set(inner.sessionId, wrapper);
      if (wrapper.sessionFile) filePaths.set(inner.sessionId, wrapper.sessionFile);
      t.after(async () => {
        if (wrapper.isAlive()) await wrapper.shutdown();
      });
      return wrapper;
    },
    // As the server's own dependencies do (lib/rpc-manager.ts).
    reopenSession: async (id, sessionFile, options) => {
      const { session: reopened } = await startRpcSession(id, sessionFile, undefined, options ?? {});
      wrappers.set(id, reopened);
      t.after(async () => {
        if (reopened.isAlive()) await reopened.shutdown();
      });
      return reopened;
    },
    resolveSessionPath: async (id) => wrappers.get(id)?.sessionFile ?? filePaths.get(id) ?? null,
    invalidateSessionList() {},
    isBuiltInSubagentsEnabled: () => true,
  });

  const capture = (reply) => {
    faux.setResponses([fauxAssistantMessage([fauxText(reply)])]);
  };

  return { dir, faux, parentId, parent, parentInner, wrappers, controller, capture };
}

test("a resumed child whose wrapper was released keeps the parent's model (#1932)", async (t) => {
  const { parent, parentInner, wrappers, controller, capture } = await harness(t);

  capture("first");
  const execution = await controller.extensionRuntime.start({
    parentContext: parentInner,
    parentToolCallId: "start",
    profile: "general-purpose",
    task: "work",
    description: "work",
  });
  const spawned = await execution.completion;
  assert.equal(spawned.status, "completed", spawned.error);
  const child = wrappers.get(spawned.sessionId);
  assert.equal(child.inner.model?.id, "parent-only-model", "a spawned child runs on the parent's runtime");
  assert.equal(child.inner.modelRuntime, parent.inner.modelRuntime, "spawn shares the parent's model runtime");

  // Idle release (or a restart) closes the child's wrapper; `resume` reopens it from its file.
  await child.shutdown();
  capture("again");
  const resumed = await controller.extensionRuntime.resume({
    parentContext: parentInner,
    parentToolCallId: "resume",
    sessionId: execution.run.sessionId,
    task: "again",
    description: "again",
  });
  const result = await resumed.completion;
  assert.equal(result.status, "completed", result.error);
  assert.equal(result.result, "again");
  const reopened = wrappers.get(execution.run.sessionId);
  assert.equal(reopened.inner.model?.id, "parent-only-model", "a reopened child lost the model it was spawned with");
  assert.equal(reopened.inner.modelRuntime, parentInner.modelRuntime, "the reopened child is on the parent's model runtime, not a new one");
});

test("a child reopened by the session-restore path finds the open parent's model runtime (#1932)", async (t) => {
  const { parentId, parent, parentInner, wrappers, controller, capture, dir } = await harness(t);

  capture("first");
  const execution = await controller.extensionRuntime.start({
    parentContext: parentInner,
    parentToolCallId: "start",
    profile: "general-purpose",
    task: "work",
    description: "work",
  });
  const spawned = await execution.completion;
  const child = wrappers.get(spawned.sessionId);
  const sessionFile = child.sessionFile;
  assert.ok(sessionFile, "the child's session file is persisted");
  await child.shutdown();
  wrappers.delete(spawned.sessionId);

  // The parent's own wrapper is in the server's registry (the runtime process holds it), so the
  // restore path finds the runtime from the child's metadata alone — no caller passes one.
  const registry = globalThis.__piSessions;
  const previous = registry?.get(parentId);
  registry.set(parentId, { inner: parentInner, sessionFile: parent.sessionFile, cwd: dir, isAlive: () => true });
  t.after(() => {
    if (previous) registry.set(parentId, previous);
    else registry.delete(parentId);
  });

  capture("restored");
  const { session: restored } = await startRpcSession(spawned.sessionId, sessionFile, undefined, {});
  t.after(async () => {
    if (restored.isAlive()) await restored.shutdown();
  });
  try {
    assert.equal(restored.inner.modelRuntime, parentInner.modelRuntime, "the restored child reused the open parent's model runtime");
    assert.equal(restored.inner.model?.id, "parent-only-model", "the restored child kept a model only the parent's runtime serves");
  } finally {
    await restored.shutdown();
  }
});
