// The reader clicks Send on the new-session page; the mint (`/api/agent/new`), the entrance
// and the stream handshake are all in flight. If they click another session B during those
// seconds, none of the new session's stream, rows, model, thinking level or run state may
// land in B's view — the report was "the new session A's chat content displayed in session B".
// These cases drive the real `handleSend` / `ensureNewSession` bodies with the switch landing
// at each await boundary.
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
  const find = (candidate) => {
    if (ts.isVariableDeclaration(candidate) && candidate.name.getText(source) === name) {
      node = candidate.initializer.arguments[0];
    }
    ts.forEachChild(candidate, find);
  };
  find(source);
  assert.ok(node, name + " not found");
  return ts.transpileModule(node.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText;
}

function sendHarness(overrides = {}) {
  const calls = [];
  const env = {
    Error,
    TypeError,
    AbortController,
    errorMessage: (error) => (error instanceof Error ? error.message : String(error)),
    // The page starts on the new-session screen: no session prop, a real cwd.
    isNew: true,
    chatWorkspace: false,
    newSessionCwd: "/repo",
    newSessionModel: null,
    composerDraftKey: "new:1:/repo",
    editDraftKey: undefined,
    editEntryId: null,
    session: null,
    // Session identity refs: the switch flips sessionPropIdRef (the prop) and the
    // render-phase reset moves sessionIdRef to the new session, exactly as the hook does.
    sessionIdRef: { current: null },
    sessionPropIdRef: { current: null },
    sessionGenerationRef: { current: 0 },
    branchSummarySessionIdRef: { current: null },
    promptRunIdRef: { current: 0 },
    promptClientRequestIdRef: { current: null },
    promptPreparationAbortRef: { current: null },
    agentRunningRef: { current: false },
    bashRunningRef: { current: false },
    optimisticPendingMessageRef: { current: null },
    optimisticUserMessageKeyRef: { current: null },
    pendingScrollToUserRef: { current: false },
    promptAnchorActiveRef: { current: false },
    rpcPromptPendingRef: { current: false },
    stoppingRef: { current: false },
    handleNavigateRef: { current: null },
    executeBashRef: { current: null },
    branchSummaryHolds: () => false,
    splitAttachedFiles: () => ({ files: [] }),
    createNoticeId: () => "sub-1",
    userMessageKey: () => "key-1",
    startTransition: (fn) => fn(),
    setMessages: () => {},
    setAgentRunning: () => {},
    setAgentPhase: () => {},
    setStopping: () => {},
    setPromptAnchorActive: () => {},
    setEdit: () => {},
    queueLiveEntryId: () => {},
    dropQueuedLiveEntryId: () => {},
    dispatch: () => {},
    cancelEventStreamGrace: () => {},
    beginRunTiming: () => {},
    markPendingSubmissionDispatched: () => {},
    armPromptEntrance: () => Promise.resolve(),
    clearPromptEntrance: () => {},
    ensureNewSession: () => Promise.resolve("session-a"),
    ensureEventsConnected: () => Promise.resolve(),
    sendAgentCommand: async (sid, body) => { calls.push({ label: "command", sid, body }); },
    promoteNewSession: () => { calls.push({ label: "promote" }); },
    restoreSubmission: (...args) => { calls.push({ label: "restore", args }); },
    maintainEventsConnected: (sid) => { calls.push({ label: "maintain", sid }); },
    parkedNewSessionDraftKey: (cwd) => "parked:" + cwd,
    waitForPromptSettlement: () => {},
    reconcileAgentState: () => {},
    t: (key) => key,
    ...overrides,
  };
  const run = new Script(findCallback("handleSend")).runInNewContext(env);
  return { env, calls, run };
}

test("a switch to another session during the mint never streams the new session into it", async () => {
  const { env, calls, run } = sendHarness({
    ensureNewSession: () => {
      // The reader clicks session B while the mint request is in flight.
      env.sessionPropIdRef.current = "session-b";
      env.sessionIdRef.current = "session-b";
      return Promise.resolve("session-a");
    },
    ensureEventsConnected: (sid) => { calls.push({ label: "connect", sid }); return Promise.resolve(); },
  });
  const result = await run("hello", undefined, "dock", undefined);
  assert.equal(result, false, "the departed send is over");
  assert.ok(!calls.some((call) => call.label === "promote"), "the minted session is not promoted over B");
  assert.ok(!calls.some((call) => call.label === "command"), "no prompt dispatches into the minted session");
  assert.ok(!calls.some((call) => call.label === "connect"),
    "the minted session's stream is never opened for a page that left it");
  const restore = calls.find((call) => call.label === "restore");
  assert.ok(restore, "the prompt is handed back");
  assert.equal(restore.args[0], "hello");
  assert.equal(restore.args[2], "parked:/repo", "the prompt returns to the parked new-session draft, not B's composer");
});

test("a switch during the stream handshake hands the connection back and keeps the prompt out of the run", async () => {
  let resolveConnect;
  const { env, calls, run } = sendHarness({
    ensureNewSession: () => Promise.resolve("session-a"),
    ensureEventsConnected: (sid) => {
      calls.push({ label: "connect", sid });
      // Promotion navigated to A; the click on B lands while the handshake is pending.
      env.sessionPropIdRef.current = "session-b";
      env.sessionIdRef.current = "session-b";
      return new Promise((done) => { resolveConnect = done; });
    },
  });
  const pending = run("hello", undefined, "dock", undefined);
  // Let the send reach the handshake (the connect call is where the switch lands).
  for (let i = 0; !resolveConnect && i < 20; i += 1) await new Promise((done) => setTimeout(done, 0));
  resolveConnect();
  const result = await pending;
  assert.equal(result, false, "the departed send is over");
  assert.ok(calls.some((call) => call.label === "promote"), "the session was promoted before the switch");
  assert.ok(!calls.some((call) => call.label === "command"), "no prompt dispatches into the departed session");
  assert.ok(calls.some((call) => call.label === "maintain" && call.sid === "session-b"),
    "the connection is handed back to the session on screen");
  const restore = calls.find((call) => call.label === "restore");
  assert.equal(restore.args[0], "hello");
  assert.equal(restore.args[2], "new:1:/repo", "the prompt returns to the draft of its own conversation");
});

test("an existing session's send abandons the same way when the reader switches during the handshake", async () => {
  let resolveConnect;
  const { env, calls, run } = sendHarness({
    isNew: false,
    session: { id: "session-a" },
    composerDraftKey: "session-a",
    sessionIdRef: { current: "session-a" },
    sessionPropIdRef: { current: "session-a" },
    ensureEventsConnected: () => new Promise((done) => { resolveConnect = done; }),
  });
  const pending = run("hello", undefined, "dock", undefined);
  for (let i = 0; !resolveConnect && i < 20; i += 1) await new Promise((done) => setTimeout(done, 0));
  env.sessionPropIdRef.current = "session-b";
  env.sessionIdRef.current = "session-b";
  resolveConnect();
  const result = await pending;
  assert.equal(result, false);
  assert.ok(!calls.some((call) => call.label === "command"), "the prompt never dispatches after the switch");
  assert.ok(calls.some((call) => call.label === "maintain" && call.sid === "session-b"));
  assert.equal(calls.find((call) => call.label === "restore").args[2], "session-a",
    "the prompt returns to its own session's draft, not the one on screen");
});

test("without a switch the send dispatches normally", async () => {
  const { calls, run } = sendHarness({
    ensureNewSession: () => Promise.resolve("session-a"),
    ensureEventsConnected: () => Promise.resolve(),
  });
  const result = await run("hello", undefined, "dock", undefined);
  assert.equal(result, true);
  const prompt = calls.find((call) => call.label === "command" && call.body?.type === "prompt");
  assert.equal(prompt.sid, "session-a");
  assert.equal(prompt.body.message, "hello");
  assert.ok(!calls.some((call) => call.label === "restore"), "nothing comes back to the composer");
});

// The mint's result must not claim the hook's session identity for a page the reader left:
// that stamp is what re-armed every `sessionIdRef.current === sid` guard for the departed
// send and let A's stream (and `connected`'s loadSession) write into B.
function mintHarness(overrides = {}) {
  const calls = [];
  const env = {
    Error,
    fetch: async () => ({
      ok: true,
      json: async () => ({
        sessionId: "session-a",
        model: { provider: "p", modelId: "m" },
        thinkingLevel: "high",
      }),
    }),
    chatWorkspace: false,
    isNew: true,
    newSessionCwd: "/repo",
    newSessionDefaultModel: null,
    toolPreset: "default",
    getToolNamesForPreset: () => undefined,
    sessionToolsPinnedRef: { current: false },
    newSessionModelOverrideRef: { current: null },
    thinkingLevelOverrideRef: { current: null },
    readNewSessionSupervisor: () => true,
    asConcreteThinkingLevel: (level) => level,
    sessionIdRef: { current: null },
    sessionPropIdRef: { current: null },
    pendingStopBeforeIdRef: { current: false },
    promptClientRequestIdRef: { current: null },
    ensuringNewSessionRef: { current: null },
    setPendingModel: (model) => { calls.push({ label: "model", model }); },
    setNewSessionDefaultModel: () => {},
    setLiveThinkingLevel: (level) => { calls.push({ label: "thinking", level }); },
    setDefaultThinkingLevel: () => {},
    setHistorySessionId: (sid) => { calls.push({ label: "history", sid }); },
    requestSessionStop: () => {},
    ...overrides,
  };
  const run = new Script(findCallback("ensureNewSession")).runInNewContext(env);
  return { env, calls, run };
}

test("the mint claims the hook identity only for a page that still shows the new-session screen", async () => {
  const { env, calls, run } = mintHarness();
  const sid = await run();
  assert.equal(sid, "session-a");
  assert.equal(env.sessionIdRef.current, "session-a");
  assert.ok(calls.some((call) => call.label === "history" && call.sid === "session-a"));
  assert.ok(calls.some((call) => call.label === "model"));
  assert.ok(calls.some((call) => call.label === "thinking"));
});

test("the mint leaves a switched-to session's identity, stream guards and history owner alone", async () => {
  const { env, calls, run } = mintHarness({
    fetch: async () => {
      // The switch lands while the creation request is in flight.
      env.sessionPropIdRef.current = "session-b";
      env.sessionIdRef.current = "session-b";
      return {
        ok: true,
        json: async () => ({
          sessionId: "session-a",
          model: { provider: "p", modelId: "m" },
          thinkingLevel: "high",
        }),
      };
    },
  });
  const sid = await run();
  assert.equal(sid, "session-a", "the minted id is still reported to the caller");
  assert.equal(env.sessionPropIdRef.current, "session-b");
  assert.equal(env.sessionIdRef.current, "session-b", "B keeps its identity — the departed send's guards stay refused");
  assert.ok(!calls.some((call) => call.label === "history"), "B's rows keep B as their history address");
  assert.ok(!calls.some((call) => call.label === "model"), "A's model does not paint over B's composer");
  assert.ok(!calls.some((call) => call.label === "thinking"), "A's thinking level does not paint over B's header");
});

// ── Send now on a Send Later card (handleSendNowTask) and `!command` (executeBash) ──
// Same race, sibling paths: the mint and the entrance are in flight, and the click on
// another session lands during them.

function sendNowHarness(overrides = {}) {
  const calls = [];
  const env = {
    Error,
    crypto: { randomUUID: () => "sub-1" },
    task: null,
    session: null,
    sessionIdRef: { current: null },
    sessionPropIdRef: { current: null },
    agentRunningRef: { current: false },
    bashRunningRef: { current: false },
    promptRunIdRef: { current: 0 },
    sendNowInFlightRef: { current: new Set() },
    optimisticPendingMessageRef: { current: null },
    optimisticUserMessageKeyRef: { current: null },
    pendingScrollToUserRef: { current: false },
    promptAnchorActiveRef: { current: false },
    rpcPromptPendingRef: { current: false },
    setSendNowInFlight: () => {},
    userMessageKey: () => "key-1",
    startTransition: (fn) => fn(),
    setMessages: () => {},
    queueLiveEntryId: () => {},
    dropQueuedLiveEntryId: () => { calls.push({ label: "dropQueuedLiveEntryId" }); },
    setAgentRunning: () => {},
    setAgentPhase: () => {},
    dispatch: () => {},
    setPromptAnchorActive: () => {},
    cancelEventStreamGrace: () => {},
    clearPromptEntrance: () => { calls.push({ label: "clearEntrance" }); },
    armPromptEntrance: () => Promise.resolve(),
    beginRunTiming: () => {},
    ensureNewSession: () => Promise.resolve("session-a"),
    promoteNewSession: () => { calls.push({ label: "promote" }); },
    onSendNowRunningChange: (sid) => { calls.push({ label: "runningMark", sid }); },
    refreshScheduledTasks: async () => {},
    scheduledApi: {
      run: async (id) => { calls.push({ label: "taskRun", id }); return { run: { status: "running", sessionId: "session-a" } }; },
      update: async (id, patch) => { calls.push({ label: "taskUpdate", id, patch }); return { task: { id } }; },
    },
    t: (key) => key,
    ...overrides,
  };
  const run = new Script(findCallback("handleSendNowTask")).runInNewContext(env);
  return { env, calls, run };
}

test("send-now on a folder-targeted Send Later row stops when the mint landed for a left page", async () => {
  const { env, calls, run } = sendNowHarness({
    ensureNewSession: () => {
      // The reader clicks session B while the mint request is in flight.
      env.sessionPropIdRef.current = "session-b";
      env.sessionIdRef.current = "session-b";
      return Promise.resolve("session-a");
    },
  });
  await run({ id: "task-1", prompt: "the scheduled prompt", images: [], targetSessionId: null });
  assert.ok(!calls.some((call) => call.label === "promote"),
    "the minted conversation is not promoted over B (promote reads sessionIdRef — now B — and would rekey B's draft)");
  assert.ok(!calls.some((call) => call.label === "taskUpdate"), "the task is not retargeted to the minted conversation");
  assert.ok(!calls.some((call) => call.label === "taskRun"), "the task is not started for a page the reader left");
  assert.ok(!calls.some((call) => call.label === "dropQueuedLiveEntryId"),
    "the departed send never pops the new page's entry-id queue");
  assert.ok(calls.some((call) => call.label === "runningMark" && call.sid === null),
    "the running mark is cleared, not left on the minted conversation");
});

test("send-now stops when the switch lands between the mint and the promotion", async () => {
  let resolveEntrance;
  const { env, calls, run } = sendNowHarness({
    armPromptEntrance: () => new Promise((done) => { resolveEntrance = done; }),
  });
  const pending = run({ id: "task-1", prompt: "the scheduled prompt", images: [], targetSessionId: null });
  for (let i = 0; !resolveEntrance && i < 20; i += 1) await new Promise((done) => setTimeout(done, 0));
  // Promotion navigated to A; the click on B lands while the entrance plays.
  env.sessionPropIdRef.current = "session-b";
  env.sessionIdRef.current = "session-b";
  resolveEntrance();
  await pending;
  assert.ok(!calls.some((call) => call.label === "promote"), "no promotion after the switch");
  assert.ok(!calls.some((call) => call.label === "taskUpdate"), "no retarget after the switch");
  assert.ok(!calls.some((call) => call.label === "taskRun"), "no run after the switch");
  assert.ok(!calls.some((call) => call.label === "dropQueuedLiveEntryId"));
});

test("send-now on a conversation's own row stops when the reader switches during the entrance", async () => {
  let resolveEntrance;
  const { env, calls, run } = sendNowHarness({
    session: { id: "session-a" },
    sessionIdRef: { current: "session-a" },
    sessionPropIdRef: { current: "session-a" },
    armPromptEntrance: () => new Promise((done) => { resolveEntrance = done; }),
  });
  const pending = run({ id: "task-1", prompt: "the scheduled prompt", images: [], targetSessionId: "session-a" });
  for (let i = 0; !resolveEntrance && i < 20; i += 1) await new Promise((done) => setTimeout(done, 0));
  env.sessionPropIdRef.current = "session-b";
  env.sessionIdRef.current = "session-b";
  resolveEntrance();
  await pending;
  assert.ok(!calls.some((call) => call.label === "taskRun"), "the task keeps its scheduled moment");
  assert.ok(!calls.some((call) => call.label === "dropQueuedLiveEntryId"));
});

test("send-now without a switch retargets, runs and promotes as before", async () => {
  const { calls, run } = sendNowHarness();
  await run({ id: "task-1", prompt: "the scheduled prompt", images: [], targetSessionId: null });
  assert.ok(calls.some((call) => call.label === "promote"));
  assert.ok(calls.some((call) => call.label === "taskUpdate" && call.patch.targetSessionId === "session-a"));
  assert.ok(calls.some((call) => call.label === "taskRun" && call.id === "task-1"));
  assert.ok(calls.some((call) => call.label === "runningMark" && call.sid === "session-a"));
});

function bashHarness(overrides = {}) {
  const calls = [];
  const env = {
    Error,
    agentRunningRef: { current: false },
    bashRunningRef: { current: false },
    session: null,
    sessionIdRef: { current: null },
    sessionPropIdRef: { current: null },
    chatWorkspace: false,
    composerDraftKey: "new:1:/repo",
    newSessionCwd: "/repo",
    parkedNewSessionDraftKey: (cwd) => "parked:" + cwd,
    ensureNewSession: () => Promise.resolve("session-a"),
    ensureEventsConnected: async (sid) => { calls.push({ label: "connect", sid }); },
    sendAgentCommand: async (sid, body) => { calls.push({ label: "command", sid, body }); },
    loadSession: async (sid) => { calls.push({ label: "load", sid }); },
    promoteNewSession: () => { calls.push({ label: "promote" }); },
    maintainEventsConnected: (sid) => { calls.push({ label: "maintain", sid }); },
    restoreSubmission: (...args) => { calls.push({ label: "restore", args }); },
    addNotice: () => {},
    setPendingBash: () => {},
    setBashRunning: () => {},
    errorMessage: (error) => String(error),
    t: (key) => key,
    ...overrides,
  };
  const run = new Script(findCallback("executeBash")).runInNewContext(env);
  return { env, calls, run };
}

test("a shell command from a left page never opens the minted session's stream nor loads it", async () => {
  const { env, calls, run } = bashHarness({
    ensureNewSession: () => {
      env.sessionPropIdRef.current = "session-b";
      env.sessionIdRef.current = "session-b";
      return Promise.resolve("session-a");
    },
  });
  await run("ls -la", false);
  assert.ok(!calls.some((call) => call.label === "connect"), "no stream for the departed conversation");
  assert.ok(!calls.some((call) => call.label === "command"), "the command never dispatches");
  assert.ok(!calls.some((call) => call.label === "load"), "the minted transcript never loads into the page on screen");
  assert.ok(!calls.some((call) => call.label === "promote"), "no promote over the conversation on screen");
  const restore = calls.find((call) => call.label === "restore");
  assert.equal(restore.args[0], "!ls -la");
  assert.equal(restore.args[2], "parked:/repo", "the command returns to the parked new-session draft");
});

test("a shell command whose output lands after a switch is not loaded into the new page", async () => {
  const { env, calls, run } = bashHarness({
    sendAgentCommand: async (sid, body) => {
      calls.push({ label: "command", sid, body });
      // The reader switches while the command runs.
      env.sessionPropIdRef.current = "session-b";
      env.sessionIdRef.current = "session-b";
    },
  });
  await run("ls -la", false);
  assert.ok(calls.some((call) => call.label === "command"), "the command itself ran");
  assert.ok(!calls.some((call) => call.label === "load"), "its output's transcript is not loaded into the session on screen");
  assert.ok(!calls.some((call) => call.label === "promote"));
  assert.ok(calls.some((call) => call.label === "maintain" && call.sid === "session-b"));
});

test("a shell command without a switch connects, runs, loads and promotes as before", async () => {
  const { calls, run } = bashHarness();
  await run("ls -la", false);
  assert.ok(calls.some((call) => call.label === "connect" && call.sid === "session-a"));
  assert.ok(calls.some((call) => call.label === "command"));
  assert.ok(calls.some((call) => call.label === "load" && call.sid === "session-a"));
  assert.ok(calls.some((call) => call.label === "promote"));
});

