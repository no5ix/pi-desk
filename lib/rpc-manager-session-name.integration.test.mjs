import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const agentDir = await mkdtemp(join(tmpdir(), "pi-web-session-name-agent-"));
process.env.PI_CODING_AGENT_DIR = agentDir;

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
const { writeAutoTitleEnabled } = await jiti.import("./session-title-settings.ts");

test.after(() => rm(agentDir, { recursive: true, force: true }));

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));
const sessionListVersion = () => globalThis.__piSessionListGeneration ?? 0;

// Extensions that name sessions (pi-autoname, pi's examples/extensions/session-name.ts)
// call pi.setSessionName() whenever their title is ready, often after the run's agent_end.
test("a session name an extension sets after its run refreshes the session list (#1237)", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-web-session-name-cwd-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  let finishTitle;
  const title = new Promise((resolve) => { finishTitle = resolve; });
  const autoTitle = (pi) => {
    pi.on("agent_end", () => {
      // Generated in the background: the run does not wait for it.
      void title.then((name) => pi.setSessionName(name));
    });
  };

  const faux = fauxProvider({ models: [{ id: "faux-session-name" }] });
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    extensionFactories: [autoTitle],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime,
    model: faux.getModel("faux-session-name"),
    sessionManager: SessionManager.inMemory(cwd),
    settingsManager,
    resourceLoader,
  });
  const wrapper = new AgentSessionWrapper(session);
  t.after(() => wrapper.destroy());
  wrapper.start();
  wrapper.beginExtensionBinding();
  await wrapper.waitUntilReady();

  faux.setResponses([fauxAssistantMessage([fauxText("done")])]);
  await session.prompt("fix the flaky login test");
  const afterRun = sessionListVersion();
  assert.equal(session.sessionManager.getSessionName(), undefined);

  finishTitle("Fix the flaky login test");
  await nextTurn();
  assert.equal(session.sessionManager.getSessionName(), "Fix the flaky login test");
  // The sidebar refetches its list when this version moves (GET /api/agent/running).
  assert.ok(sessionListVersion() > afterRun);
});

// "Name sessions automatically" promises the name "after its first reply" (Settings › General).
// The reader's report: the rename came only when the session completed — a run that spawns tools,
// subagents or background tasks stayed unnamed for its whole life. The naming request must go out
// at the FIRST assistant reply's message_end, while the run is still at work.
test("auto-title names the session after its first reply, while the run is still at work (#201)", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-web-autotitle-cwd-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const previousConfigPath = process.env.PI_DESK_CONFIG_PATH;
  process.env.PI_DESK_CONFIG_PATH = join(agentDir, "pi-desk-conf-autotitle.json");
  t.after(() => {
    if (previousConfigPath === undefined) delete process.env.PI_DESK_CONFIG_PATH;
    else process.env.PI_DESK_CONFIG_PATH = previousConfigPath;
  });
  writeAutoTitleEnabled(true, process.env.PI_DESK_CONFIG_PATH);

  // A tool that blocks until the test releases it: the run cannot pass its first reply until
  // the test says so, so a name observed before the release is provably the first reply's.
  let releaseTool;
  const gate = new Promise((resolve) => { releaseTool = resolve; });
  const gateTool = (pi) => {
    pi.registerTool({
      name: "gate",
      label: "gate",
      description: "blocks until the test releases it",
      parameters: { type: "object", properties: {} },
      async execute() {
        await gate;
        return { content: [{ type: "text", text: "released" }], details: undefined };
      },
    });
  };

  const faux = fauxProvider({ models: [{ id: "faux-autotitle" }] });
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    extensionFactories: [gateTool],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime,
    model: faux.getModel("faux-autotitle"),
    sessionManager: SessionManager.inMemory(cwd),
    settingsManager,
    resourceLoader,
  });
  const wrapper = new AgentSessionWrapper(session);
  t.after(() => wrapper.destroy());
  wrapper.start();
  wrapper.beginExtensionBinding();
  await wrapper.waitUntilReady();

  // The title request and the run's next turn are told apart by the request's own words (the
  // title prompt asks to "Create a concise title"), so the scripted answers do not depend on
  // the order the two requests arrive in.
  const allDone = () => fauxAssistantMessage(fauxText("All done."));
  faux.setResponses([
    fauxAssistantMessage([fauxText("Investigating the test."), fauxToolCall("gate", {}, { id: "gate-1" })]),
    (context) => JSON.stringify(context).includes("Create a concise title")
      ? fauxAssistantMessage(fauxText("Fix the flaky login test"))
      : allDone(),
    allDone(),
  ]);

  const promptRun = session.prompt("fix the flaky login test");
  let name;
  for (let i = 0; i < 400 && !name; i++) {
    name = session.sessionManager.getSessionName();
    if (!name) await nextTurn();
  }
  // The name landed while the tool was still gated — i.e. after the first reply, before the
  // run ended. A run-end-only trigger (the old behavior) leaves the name unset at this point.
  assert.equal(name, "Fix the flaky login test");
  releaseTool();
  await promptRun;
  assert.equal(session.sessionManager.getSessionName(), "Fix the flaky login test");
});

