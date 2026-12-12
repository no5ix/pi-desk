import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8");
const loadSessionSource = source.slice(
  source.indexOf("const loadSession = useCallback"),
  source.indexOf("const loadContext = useCallback"),
);
const switchSource = source.slice(
  source.indexOf("const handleModelChange = useCallback"),
  source.indexOf("const handleCompact = useCallback"),
);

test("existing-session model changes are optimistic and serialized", () => {
  const optimisticIndex = switchSource.indexOf("setCurrentModelOverride(target)");
  const requestIndex = switchSource.indexOf("await sendAgentCommand", optimisticIndex);

  assert.match(switchSource, /if \(!sid \|\| modelSwitchPendingRef\.current\) return/);
  assert.ok(optimisticIndex >= 0);
  assert.ok(requestIndex > optimisticIndex);
  assert.match(switchSource, /setModelSwitching\(true\)/);
  assert.match(switchSource, /setModelSwitching\(false\)/);
});

test("session reloads cannot clear an in-flight optimistic model", () => {
  assert.match(
    loadSessionSource,
    /setCurrentModelOverride\(\(current\) => modelSwitchPendingRef\.current \? current : null\)/,
  );
});

test("a completed model switch reloads canonical session state and reports failures", () => {
  // Idle, the file settles the model; mid-run (C2) the live state does, so the stream keeps its messages.
  assert.match(switchSource, /modelSwitchPendingRef\.current = false;\s*if \(midRun\) \{\s*setCurrentModelOverride\(null\);\s*await syncLiveState\(\);\s*\} else \{[\s\S]*?await loadSession\(sid\);/);
  assert.match(switchSource, /setCurrentModelOverride\(previousOverride\)[\s\S]*?if \(midRun\) await syncLiveState\(\);\s*else await loadSession\(sid, false, true\);/);
  assert.match(switchSource, /setCurrentModelOverride\(previousOverride\)/);
  assert.match(switchSource, /Failed to switch model:/);
});

// Behavioural coverage for #1986/#2013/#2020: the composer's shown level and the
// set_model / set_thinking_level sequence run against the real hook code (the same
// source-extraction shape as model-loading.test.mjs), with pi's clamp simulated
// server-side and per-model level sets that differ.
import { Script } from "node:vm";
import ts from "typescript";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { clampThinkingLevel } = await jiti.import("../lib/thinking-levels.ts");

const levels = {
  "local:plain": ["off", "minimal", "low", "medium", "high"],
  "local:qwen": ["off", "low", "high", "xhigh"],
  "local:other": ["off", "low", "medium", "high"],
};
const displaySource = source.slice(
  source.indexOf("const displayModel = isNew"),
  source.indexOf("const composerDraftKey"),
);
const thinkingSource = source.slice(
  source.indexOf("const handleThinkingLevelChange = useCallback"),
  source.indexOf("const handleSetDefaultThinkingLevel = useCallback"),
);
const script = (text) => new Script(ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText);
const displayScript = script(`(() => {\n${displaySource}\nreturn { displayModel, displayThinkingLevel };\n})`);

function display(computed) {
  return displayScript.runInNewContext({
    clampThinkingLevel,
    asConcreteThinkingLevel: (value) => (!value || value === "auto" ? null : value),
    modelThinkingLevels: levels,
    data: { context: { messages: [], thinkingLevel: null } },
    pendingModel: null, liveModel: null, currentModelOverride: null,
    currentModel: null, newSessionModel: null, newSessionDefaultModel: null,
    currentThinkingOverride: null, liveThinkingLevel: null,
    newSessionThinkingLevel: null, newSessionDefaultThinkingLevel: null,
    ...computed,
  })();
}

test("a fresh composer shows the reasoning level a model will start on, not one it does not offer (#1986)", () => {
  // The default model's default level "medium" it does not offer: pi starts it one up.
  assert.equal(
    display({
      isNew: true, newSessionDefaultModel: { provider: "local", modelId: "qwen" },
      newSessionDefaultThinkingLevel: "medium",
    }).displayThinkingLevel,
    "high", "the default model",
  );
  // A model switch: the same level on plain, which offers it.
  assert.equal(
    display({
      isNew: true, newSessionModel: { provider: "local", modelId: "plain" },
      newSessionDefaultThinkingLevel: "medium",
    }).displayThinkingLevel,
    "medium",
  );
  // A pick survives as picked while the model offers it, and clamps on a model that does not.
  assert.equal(
    display({
      isNew: true, newSessionModel: { provider: "local", modelId: "plain" },
      newSessionThinkingLevel: "minimal",
    }).displayThinkingLevel,
    "minimal",
  );
  assert.equal(
    display({
      isNew: true, newSessionModel: { provider: "local", modelId: "qwen" },
      newSessionThinkingLevel: "minimal",
    }).displayThinkingLevel,
    "low",
  );
  // A model with no listed levels keeps the level unchanged.
  assert.equal(
    display({
      isNew: true, newSessionModel: { provider: "local", modelId: "plain" },
      modelThinkingLevels: {}, newSessionDefaultThinkingLevel: "xhigh",
    }).displayThinkingLevel,
    "xhigh",
  );
  // An open session's live level is already pi's: never clamped.
  assert.equal(
    display({
      isNew: false, currentModelOverride: { provider: "local", modelId: "qwen" },
      liveThinkingLevel: "medium", data: { context: { messages: [{ id: 1 }], thinkingLevel: null } },
    }).displayThinkingLevel,
    "medium",
  );
});

const modelChangeExpr = `(${switchSource.slice("const handleModelChange = ".length)})`;
const thinkingChangeExpr = `(${thinkingSource.slice("const handleThinkingLevelChange = ".length)})`;
const handlersScript = script(`({ handleModelChange: ${modelChangeExpr}, handleThinkingLevelChange: ${thinkingChangeExpr} })`);

function setupHandlers() {
  // pi's session: set_model takes the default level (no per-model level here) and clamps it;
  // set_thinking_level clamps the level asked for.
  const pi = { model: "local:plain", level: "medium" };
  const clamp = (model, level) => clampThinkingLevel(level, levels[model]);
  const commands = [];
  const context = {
    console, useCallback: (fn) => fn, isNew: true,
    sessionIdRef: { current: "sid" },
    ensuringNewSessionRef: { current: null },
    sessionHookMountedRef: { current: true },
    thinkingLevelOverrideRef: { current: null },
    newSessionModelOverrideRef: { current: null },
    thinkingLevelPinsRef: { current: { "local/qwen": "xhigh" } },
    defaultThinkingLevelRef: { current: "medium" },
    newSessionDefaultThinkingLevelRef: { current: null },
    asConcreteThinkingLevel: (value) => (!value || value === "auto" ? null : value),
    sendAgentCommand: async (sid, command) => {
      commands.push(command.type === "set_model" ? `set_model ${command.modelId}` : `${command.type} ${command.level}`);
      if (command.type === "set_model") {
        pi.model = `${command.provider}:${command.modelId}`;
        pi.level = clamp(pi.model, "medium");
      }
      if (command.type === "set_thinking_level") pi.level = clamp(pi.model, command.level);
      return null;
    },
    fetch: async () => Response.json({ state: { thinkingLevel: pi.level } }),
    addNotice: () => {},
    setNewSessionModel: () => {}, setPendingModel: () => {},
    setNewSessionThinkingLevel: () => {}, setCurrentThinkingOverride: () => {},
    setLiveThinkingLevel: () => {},
    setDefaultThinkingLevel: (level) => { context.newSessionDefaultThinkingLevelRef.current = level; },
    modelSwitchPendingRef: { current: false },
    currentModelOverride: null,
    agentRunningRef: { current: false }, bashRunningRef: { current: false },
    setLiveModel: () => {}, setModelSwitching: () => {}, loadSession: async () => {}, syncLiveModel: () => {},
  };
  const handlers = handlersScript.runInNewContext(context);
  return { ...handlers, context, pi, commands };
}

test("a session started behind a fresh composer keeps the picked level across a model switch (#1986)", async () => {
  const state = setupHandlers();

  // A pick, then a switch: pi runs the pick on the new model, as a start would.
  await state.handleThinkingLevelChange("low");
  await state.handleModelChange("local", "other");
  assert.deepEqual(state.commands, ["set_thinking_level low", "set_model other", "set_thinking_level low"]);
  assert.equal(state.pi.level, "low");

  // No pick: a model's enabledModels pin is the level it starts on.
  await state.handleThinkingLevelChange("auto");
  state.commands.length = 0;
  await state.handleModelChange("local", "qwen");
  assert.deepEqual(state.commands, ["set_model qwen", "set_thinking_level xhigh"]);
  assert.equal(state.pi.level, "xhigh");

  // Neither: the composer shows the level pi took.
  await state.handleThinkingLevelChange("auto");
  state.commands.length = 0;
  await state.handleModelChange("local", "other");
  assert.deepEqual(state.commands, ["set_model other"]);
  assert.equal(state.pi.level, "medium");
  assert.equal(state.context.newSessionDefaultThinkingLevelRef.current, "medium");
});

test("going back to automatic sends the level the composer shows, not the earlier pick (#1986)", async () => {
  const state = setupHandlers();
  await state.handleThinkingLevelChange("low");
  await state.handleModelChange("local", "other");
  await state.handleThinkingLevelChange("auto");
  // The pick was sent, not recorded as the model's automatic level, so automatic reveals that.
  assert.deepEqual(state.commands.slice(-1), ["set_thinking_level medium"]);
  assert.equal(state.pi.level, "medium");
});
