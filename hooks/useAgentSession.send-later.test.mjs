import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Script } from "node:vm";
import ts from "typescript";

const source = ts.createSourceFile(
  "useAgentSession.ts",
  readFileSync(new URL("./useAgentSession.ts", import.meta.url), "utf8"),
  ts.ScriptTarget.Latest,
  true,
);

function findCallback(name) {
  let node;
  const visit = (candidate) => {
    if (ts.isVariableDeclaration(candidate) && candidate.name.getText(source) === name) {
      node = candidate.initializer.arguments[0];
    }
    ts.forEachChild(candidate, visit);
  };
  visit(source);
  assert.ok(node, name + " not found");
  return ts.transpileModule(node.getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2020 },
  }).outputText;
}

function makeHarness() {
  const calls = [];
  const createdInputs = [];
  let uuid = 0;
  const sessionIdRef = { current: null };
  const sessionPropIdRef = { current: null };
  const env = {
    Error,
    Date,
    Promise,
    console: { error() {}, warn() {} },
    crypto: { randomUUID: () => `optimistic-${++uuid}` },
    session: null,
    isNew: true,
    newSessionCwd: "/repo",
    sessionIdRef,
    sessionPropIdRef,
    branchSummarySessionIdRef: { current: null },
    agentRunningRef: { current: false },
    bashRunningRef: { current: false },
    activeLeafIdRef: { current: null },
    editEntryId: null,
    editDraftKey: undefined,
    composerDraftKey: "new:/repo",
    displayModel: { provider: "local", modelId: "model" },
    displayThinkingLevel: "high",
    toolPreset: "read-only",
    CONFIGURED_TOOL_PRESET: "configured",
    t: (key) => key,
    sendLaterTimeIsValid: () => true,
    armPromptEntrance: async (key) => { calls.push({ type: "entrance", key }); },
    setSendLaterOptimistic: (value) => calls.push({ type: "optimistic", value }),
    ensureNewSession: async () => {
      calls.push({ type: "reserve" });
      sessionIdRef.current = "reserved-session-1";
      return sessionIdRef.current;
    },
    buildSendLaterTaskInput: (input) => input,
    createSendLaterTask: async (input) => {
      createdInputs.push(input);
      return {
        task: {
          id: `task-${createdInputs.length}`,
          updatedAt: "2027-01-02T00:00:00.000Z",
          toolPreset: input.toolPreset ?? "read-only",
        },
      };
    },
    upsertScheduledTask: (task) => calls.push({ type: "upsert", task }),
    refreshScheduledTasks: async () => {},
    promoteNewSession: (sid, count, first) => {
      calls.push({ type: "promote", sid, count, first });
      // Model the page's next render after promotion: the provisional New page now
      // represents the reserved session, while the stable ref remains its identity.
      sessionPropIdRef.current = sid;
    },
    clearSentDraft: (key) => calls.push({ type: "clearDraft", key }),
    clearDeviceCopy: (key) => calls.push({ type: "clearDeviceCopy", key }),
    clearPromptEntrance: () => calls.push({ type: "clearEntrance" }),
    addNotice: (notice) => calls.push({ type: "notice", notice }),
    restoreSubmission: (...args) => calls.push({ type: "restore", args }),
    errorMessage: (error) => String(error?.message ?? error),
    setEdit: () => {},
    handleNavigateRef: { current: async () => true },
    movedLeafFrom: null,
    loadTools: async () => [],
    getPresetFromTools: () => null,
    scheduledApi: { update: async () => { throw new Error("unexpected metadata update"); } },
  };
  const run = new Script(findCallback("handleSendLater")).runInNewContext(env);
  return { run, calls, createdInputs, env };
}

test("repeated Send Later scheduling on one New Session page reuses its reserved session ID", async () => {
  const { run, calls, createdInputs, env } = makeHarness();
  const firstAt = "2027-02-01T09:00:00.000Z";
  const secondAt = "2027-02-01T09:05:00.000Z";

  assert.equal(await run("first scheduled message", undefined, firstAt, "dock"), true);
  assert.equal(await run("second scheduled message", undefined, secondAt, "dock"), true);

  assert.equal(calls.filter((call) => call.type === "reserve").length, 1,
    "the New Session page reserves one real conversation, not one per scheduled message");
  assert.deepEqual(createdInputs.map((input) => input.sessionId), [
    "reserved-session-1",
    "reserved-session-1",
  ], "every created Send Later task targets the same durable session ID");
  assert.deepEqual(createdInputs.map((input) => input.prompt), [
    "first scheduled message",
    "second scheduled message",
  ]);
  assert.equal(env.sessionIdRef.current, "reserved-session-1");
  assert.equal(calls.filter((call) => call.type === "promote").length, 1,
    "the first successful schedule promotes the page; later schedules reuse that identity");
});
