import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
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
const { appendSessionToolSelection } = await jiti.import("./session-tool-selection.ts");

/**
 * A session pinned to the Read-only preset keeps the `Agent` tool, and the built-in
 * `general-purpose` profile gives the child `bash`, `edit` and `write`. The child would
 * change files the pin keeps the parent from changing, so the call is refused before the
 * child exists. Explore and Plan also expose `bash`, so they are refused by this pin; a custom
 * profile with no write-capable tools and extensions disabled still runs (#1953).
 */
test("a Read-only session refuses write-capable subagents and runs a genuinely read-only profile (#1953)", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-desk-subagent-read-only-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }));
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
  });

  const sessions = new Map();
  const faux = fauxProvider({ models: [{ id: "faux-model" }] });
  const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const services = await createAgentSessionServices({
    cwd: dir,
    agentDir: dir,
    modelRuntime,
    settingsManager: SettingsManager.inMemory(),
    resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true },
  });
  const { session: parent } = await createAgentSessionFromServices({
    services,
    sessionManager: SessionManager.create(dir, join(dir, "sessions")),
    model: faux.getModel("faux-model"),
  });
  appendSessionToolSelection(parent.sessionManager, ["read", "grep", "find", "ls"]);
  parent.setActiveToolsByName(["read", "grep", "find", "ls"]);

  const registerSession = (inner) => {
    const wrapper = {
      inner,
      cwd: dir,
      sessionFile: inner.sessionFile ?? "",
      isAlive: () => true,
      isRunning: () => inner.isStreaming,
      waitUntilReady: async () => {},
    };
    sessions.set(inner.sessionId, wrapper);
    t.after(() => inner.dispose());
    return wrapper;
  };
  registerSession(parent);

  const controller = createSubagentController({
    getSession: (id) => sessions.get(id),
    registerSession,
    resolveSessionPath: async (id) => sessions.get(id)?.sessionFile ?? null,
    reopenSession: async () => {
      throw new Error("The fixture must use its live session.");
    },
    invalidateSessionList() {},
    isBuiltInSubagentsEnabled: () => true,
  });

  const target = join(dir, "written-by-child.txt");
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("write", { path: target, content: "changed" })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText("DONE")]),
  ]);
  const execution = await controller.extensionRuntime.start({
    parentContext: { sessionManager: parent.sessionManager },
    parentToolCallId: "fixture-call",
    profile: "general-purpose",
    task: "Write the file.",
    description: "Read-only parent",
  }).catch((error) => ({ refused: error }));
  if (execution.completion) await execution.completion;
  assert.equal(existsSync(target), false, "the child of a Read-only session wrote a file");
  assert.match(String(execution.refused?.message), /read-only tool selection.*"general-purpose".*\(bash, edit, write\)/s);

  // Explore and Plan now have bash for inspection. Since bash can write, neither may
  // bypass a parent session pinned to the Read-only tool selection.
  for (const profile of ["explore", "plan"]) {
    await assert.rejects(controller.extensionRuntime.start({
      parentContext: { sessionManager: parent.sessionManager },
      parentToolCallId: "fixture-call-" + profile,
      profile,
      task: "Inspect the repository.",
      description: "Read-only parent launching " + profile,
    }), /read-only tool selection.*bash/s);
  }

  // A custom profile with no write-capable tools and extensions disabled remains eligible.
  await mkdir(join(dir, ".pi", "agents"), { recursive: true });
  await writeFile(join(dir, ".pi", "agents", "reader.md"), [
    "---",
    "description: Read-only inspection",
    "tools: read, grep, find, ls",
    "load_skills: true",
    "load_extensions: false",
    "---",
    "Inspect and report; do not modify files.",
    "",
  ].join("\n"));
  faux.setResponses([fauxAssistantMessage([fauxText("FOUND")])]);
  const reader = await controller.extensionRuntime.start({
    parentContext: { sessionManager: parent.sessionManager },
    parentToolCallId: "fixture-call-reader",
    profile: "reader",
    task: "Look around.",
    description: "Read-only child",
  });
  const result = await reader.completion;
  assert.equal(result.status, "completed", result.error);
  assert.equal(result.result, "FOUND");
});
