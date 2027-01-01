// The reader clicks Send on the new-session page; the mint (`/api/agent/new`) and the
// stream handshake are in flight. If they click another session B during those seconds,
// the minted conversation A must STILL start — the press asked for it — and nothing of it
// may land on B: no promotion (the live app proved promoteNewSession reading
// sessionIdRef rekeyed the draft onto B and the prompt reappeared in B's composer), no
// stream frames, no phase line, no draft writes. The same rule for Send-now and `!command`.
// These cases drive the real bodies with the switch landing at each await boundary.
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
  const record = (label) => (...args) => { calls.push({ label, args }); };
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
    dropQueuedLiveEntryId: record("dropQueuedLiveEntryId"),
    dispatch: () => {},
    cancelEventStreamGrace: () => {},
    beginRunTiming: record("beginRunTiming"),
    markPendingSubmissionDispatched: (key, id) => { calls.push({ label: "markDispatched", key, id }); },
    clearDraft: (key) => { calls.push({ label: "clearDraft", key }); },
    armPromptEntrance: () => Promise.resolve(),
    clearPromptEntrance: record("clearEntrance"),
    ensureNewSession: () => Promise.resolve("session-a"),
    ensureEventsConnected: (sid) => { calls.push({ label: "connect", sid }); return Promise.resolve(); },
    // The switch signal only fires when the page prop names a different conversation; the
    // harness drives switches synchronously, so the handshake always answers first here.
    conversationSwitchSignal: () => ({ promise: new Promise(() => {}), stop: () => {} }),
    closeEvents: record("closeEvents"),
    sendAgentCommand: async (sid, body) => { calls.push({ label: "command", sid, body }); },
    promoteNewSession: (sid, count, first) => { calls.push({ label: "promote", sid, count, first }); },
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

test("a switch during the mint starts the minted conversation and keeps B's screen untouched", async () => {
  const { env, calls, run } = sendHarness({
    ensureNewSession: () => {
      // The reader clicks session B while the mint request is in flight.
      env.sessionPropIdRef.current = "session-b";
      env.sessionIdRef.current = "session-b";
      return Promise.resolve("session-a");
    },
  });
  const result = await run("hello", undefined, "dock", undefined);
  assert.equal(result, true, "the send completes — the minted conversation gets its prompt");
  assert.ok(!calls.some((call) => call.label === "promote"),
    "no promotion: promoteNewSession over a switched page rekeyed the draft onto B");
  assert.ok(!calls.some((call) => call.label === "connect"), "the minted session's stream never opens over B");
  const prompt = calls.find((call) => call.label === "command" && call.body?.type === "prompt");
  assert.equal(prompt.sid, "session-a", "the prompt dispatches into the conversation it was composed for");
  assert.ok(!calls.some((call) => call.label === "restore"),
    "nothing is restored into B's composer — the live app showed exactly that leak");
  assert.ok(!calls.some((call) => call.label === "beginRunTiming"), "no run timing on the page B shows");
  assert.ok(calls.some((call) => call.label === "markDispatched" && call.key === "parked:/repo"),
    "the parked draft's pending record is settled with the dispatch");
  assert.ok(calls.some((call) => call.label === "clearDraft" && call.key === "parked:/repo"));
});

test("a switch during the stream handshake closes the minted stream and still dispatches the prompt", async () => {
  let resolveConnect;
  const { env, calls, run } = sendHarness({
    ensureEventsConnected: (sid) => {
      calls.push({ label: "connect", sid });
      // Promotion navigated to A; the click on B lands while the handshake is pending.
      env.sessionPropIdRef.current = "session-b";
      env.sessionIdRef.current = "session-b";
      return new Promise((done) => { resolveConnect = done; });
    },
  });
  const pending = run("hello", undefined, "dock", undefined);
  for (let i = 0; !resolveConnect && i < 20; i += 1) await new Promise((done) => setTimeout(done, 0));
  resolveConnect();
  const result = await pending;
  assert.equal(result, true, "the send completes for its own conversation");
  const promote = calls.find((call) => call.label === "promote");
  assert.equal(promote.sid, "session-a", "the promotion travels with the minted id, never with sessionIdRef");
  const prompt = calls.find((call) => call.label === "command" && call.body?.type === "prompt");
  assert.equal(prompt.sid, "session-a");
  assert.ok(calls.some((call) => call.label === "closeEvents"), "the stream to the departed session is closed");
  assert.ok(calls.some((call) => call.label === "maintain" && call.sid === "session-b"),
    "the connection is handed back to the session on screen");
  assert.ok(!calls.some((call) => call.label === "restore"), "B's composer receives nothing");
});

test("an existing session's send dispatches after a switch and hands the stream back", async () => {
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
  assert.equal(result, true);
  const prompt = calls.find((call) => call.label === "command" && call.body?.type === "prompt");
  assert.equal(prompt.sid, "session-a", "the run starts in the conversation the prompt was composed for");
  assert.ok(calls.some((call) => call.label === "closeEvents"));
  assert.ok(calls.some((call) => call.label === "maintain" && call.sid === "session-b"));
  assert.ok(!calls.some((call) => call.label === "restore"), "the prompt is not dumped into anyone's composer");
});

test("without a switch the send connects, promotes and dispatches normally", async () => {
  const { calls, run } = sendHarness();
  const result = await run("hello", undefined, "dock", undefined);
  assert.equal(result, true);
  assert.ok(calls.some((call) => call.label === "connect" && call.sid === "session-a"));
  assert.ok(calls.some((call) => call.label === "promote" && call.sid === "session-a"));
  const prompt = calls.find((call) => call.label === "command" && call.body?.type === "prompt");
  assert.equal(prompt.sid, "session-a");
  assert.equal(prompt.body.message, "hello");
  assert.ok(!calls.some((call) => call.label === "restore"));
  assert.ok(!calls.some((call) => call.label === "clearDraft"));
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
// Same rule: the press is honored — the conversation it targets starts — while the
// conversation on screen keeps no trace of it.

function sendNowHarness(overrides = {}) {
  const calls = [];
  const env = {
    Error,
    console: { error: () => {} },
    crypto: { randomUUID: () => "sub-1" },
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
    beginRunTiming: () => { calls.push({ label: "beginRunTiming" }); },
    ensureNewSession: () => Promise.resolve("session-a"),
    promoteNewSession: (sid, count, first) => { calls.push({ label: "promote", sid, count, first }); },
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


// The entrance gate answers failure when a conversation switch tears the row down
// (ChatWindow's promptEntranceTarget cleanup / the animation's cancel). Those rejections
// must not abort the send: the press asked for the run, the prompt dispatches to the
// conversation it was composed for, and the prompt is never restored into the composer of
// the conversation the reader switched to.
test("a switch mid-entrance dispatches the prompt to the minted conversation, never a restore", async () => {
  const { env, calls, run } = sendHarness({
    armPromptEntrance: () => {
      // The switch lands while the entrance plays: the row's cleanup rejects the gate.
      env.sessionPropIdRef.current = "session-b";
      env.sessionIdRef.current = "session-b";
      return Promise.reject(new Error("The prompt entrance ended with its conversation"));
    },
  });
  const result = await run("hello", undefined, "dock", undefined);
  assert.equal(result, true, "the send completes for its own conversation");
  const prompt = calls.find((call) => call.label === "command" && call.body?.type === "prompt");
  assert.equal(prompt.sid, "session-a", "the prompt dispatches to the minted conversation");
  assert.ok(!calls.some((call) => call.label === "promote"),
    "no promotion: the page shows another conversation and must not rekey onto it");
  assert.ok(!calls.some((call) => call.label === "restore"),
    "the prompt is never restored into the switched-to page's composer");
  const retired = calls.filter((call) => call.label === "markDispatched").map((call) => call.key);
  for (const key of ["new:1:/repo", "session-a", "parked:/repo"]) {
    assert.ok(retired.includes(key), `the pending record retires under ${key}`);
  }
});

test("an entrance cancel on the same page still dispatches the prompt", async () => {
  const { calls, run } = sendHarness({
    armPromptEntrance: () => Promise.reject(new Error("The prompt entrance was interrupted")),
  });
  const result = await run("hello", undefined, "dock", undefined);
  assert.equal(result, true, "a cancelled animation does not strand the dispatch");
  const prompt = calls.find((call) => call.label === "command" && call.body?.type === "prompt");
  assert.equal(prompt.sid, "session-a");
  assert.ok(!calls.some((call) => call.label === "restore"), "no restore for an animation cancel");
});

test("send-now starts the minted conversation when the entrance is torn down by a switch", async () => {
  const { env, calls, run } = sendNowHarness({
    armPromptEntrance: () => {
      env.sessionPropIdRef.current = "session-b";
      env.sessionIdRef.current = "session-b";
      return Promise.reject(new Error("The prompt entrance ended with its conversation"));
    },
  });
  await run({ id: "task-1", prompt: "the scheduled prompt", images: [], targetSessionId: null });
  assert.ok(calls.some((call) => call.label === "taskUpdate" && call.patch.targetSessionId === "session-a"),
    "the task retargets at the minted conversation");
  assert.ok(calls.some((call) => call.label === "taskRun" && call.id === "task-1"),
    "the send-now press is honored: the run starts");
  assert.ok(!calls.some((call) => call.label === "promote"), "no promotion onto the switched-to page");
});

test("send-now on a folder-targeted row starts the minted conversation after a switch, without touching B", async () => {
  const { env, calls, run } = sendNowHarness({
    ensureNewSession: () => {
      env.sessionPropIdRef.current = "session-b";
      env.sessionIdRef.current = "session-b";
      return Promise.resolve("session-a");
    },
  });
  await run({ id: "task-1", prompt: "the scheduled prompt", images: [], targetSessionId: null });
  assert.ok(!calls.some((call) => call.label === "promote"),
    "no promotion: promoteNewSession with a switched page's sessionIdRef rekeyed the draft onto B");
  assert.ok(calls.some((call) => call.label === "taskUpdate" && call.patch.targetSessionId === "session-a"),
    "the task retargets at the conversation it was composed for");
  assert.ok(calls.some((call) => call.label === "taskRun" && call.id === "task-1"), "the send-now press starts the run");
  assert.ok(calls.some((call) => call.label === "runningMark" && call.sid === "session-a"),
    "the running mark names the running conversation, not B");
  assert.ok(!calls.some((call) => call.label === "dropQueuedLiveEntryId"),
    "the departed send never pops the new page's entry-id queue");
});

test("send-now starts the run when the switch lands between the mint and the promotion", async () => {
  let resolveEntrance;
  const { env, calls, run } = sendNowHarness({
    armPromptEntrance: () => new Promise((done) => { resolveEntrance = done; }),
  });
  const pending = run({ id: "task-1", prompt: "the scheduled prompt", images: [], targetSessionId: null });
  for (let i = 0; !resolveEntrance && i < 20; i += 1) await new Promise((done) => setTimeout(done, 0));
  env.sessionPropIdRef.current = "session-b";
  env.sessionIdRef.current = "session-b";
  resolveEntrance();
  await pending;
  assert.ok(!calls.some((call) => call.label === "promote"), "no promotion after the switch");
  assert.ok(calls.some((call) => call.label === "taskUpdate"), "the task retargets");
  assert.ok(calls.some((call) => call.label === "taskRun"), "the run starts");
  assert.ok(!calls.some((call) => call.label === "dropQueuedLiveEntryId"));
});

test("send-now on a conversation's own row treats a switch to the new-session page as departure", async () => {
  const { env, calls, run } = sendNowHarness({
    session: { id: "session-a" },
    sessionIdRef: { current: "session-a" },
    sessionPropIdRef: { current: "session-a" },
    armPromptEntrance: () => {
      env.sessionPropIdRef.current = null;
      env.sessionIdRef.current = null;
      return Promise.reject(new Error("The prompt entrance ended with its conversation"));
    },
  });
  await run({ id: "task-1", prompt: "the scheduled prompt", images: [], targetSessionId: "session-a" });
  assert.ok(calls.some((call) => call.label === "taskRun"), "the task still runs in session A");
  assert.ok(!calls.some((call) => call.label === "beginRunTiming"), "the new-session page receives no phase");
  assert.ok(!calls.some((call) => call.label === "dropQueuedLiveEntryId"), "the new-session page's queue is untouched");
});

test("a late Send Now failure after switching never rolls back the new page's composer state", async () => {
  const { env, calls, run } = sendNowHarness({
    ensureNewSession: async () => {
      env.sessionPropIdRef.current = "session-b";
      env.sessionIdRef.current = "session-b";
      return "session-a";
    },
    scheduledApi: {
      run: async () => { throw new Error("scheduler unavailable"); },
      update: async (id, patch) => { calls.push({ label: "taskUpdate", id, patch }); return { task: { id } }; },
    },
  });
  await assert.rejects(
    run({ id: "task-1", prompt: "the scheduled prompt", images: [], targetSessionId: null }),
    /scheduler unavailable/,
  );
  assert.ok(!calls.some((call) => call.label === "dropQueuedLiveEntryId"),
    "the failed off-screen send must not remove B's queued entry id");
  assert.ok(!calls.some((call) => call.label === "runningMark" && call.sid === null),
    "the failed off-screen send must not clear another page's running mark");
});

test("send-now on a conversation's own row starts the run after a switch, phase-free on B", async () => {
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
  assert.ok(calls.some((call) => call.label === "taskRun"), "the task runs in the conversation it belongs to");
  assert.ok(!calls.some((call) => call.label === "beginRunTiming"), "no run timing on B");
  assert.ok(!calls.some((call) => call.label === "dropQueuedLiveEntryId"), "B's entry-id queue is untouched");
});

test("send-now without a switch promotes, retargets and runs as before", async () => {
  const { calls, run } = sendNowHarness();
  await run({ id: "task-1", prompt: "the scheduled prompt", images: [], targetSessionId: null });
  assert.ok(calls.some((call) => call.label === "promote" && call.sid === "session-a"),
    "the promotion carries the minted id");
  assert.ok(calls.some((call) => call.label === "taskUpdate" && call.patch.targetSessionId === "session-a"));
  assert.ok(calls.some((call) => call.label === "taskRun" && call.id === "task-1"));
  assert.ok(calls.some((call) => call.label === "runningMark" && call.sid === "session-a"));
});

function bashHarness(overrides = {}) {
  const calls = [];
  const env = {
    Error,
    console: { error: () => {} },
    agentRunningRef: { current: false },
    bashRunningRef: { current: false },
    session: null,
    sessionIdRef: { current: null },
    sessionPropIdRef: { current: null },
    chatWorkspace: false,
    composerDraftKey: "new:1:/repo",
    ensureNewSession: () => Promise.resolve("session-a"),
    ensureEventsConnected: async (sid) => { calls.push({ label: "connect", sid }); },
    closeEvents: () => { calls.push({ label: "closeEvents" }); },
    sendAgentCommand: async (sid, body) => { calls.push({ label: "command", sid, body }); },
    loadSession: async (sid) => { calls.push({ label: "load", sid }); },
    promoteNewSession: (sid) => { calls.push({ label: "promote", sid }); },
    maintainEventsConnected: (sid) => { calls.push({ label: "maintain", sid }); },
    restoreSubmission: (...args) => { calls.push({ label: "restore", args }); },
    addNotice: () => {},
    setPendingBash: (value) => { calls.push({ label: "pendingBash", value }); },
    setBashRunning: (value) => { calls.push({ label: "bashRunning", value }); },
    errorMessage: (error) => String(error),
    t: (key) => key,
    ...overrides,
  };
  const run = new Script(findCallback("executeBash")).runInNewContext(env);
  return { env, calls, run };
}

test("a shell command from a left page runs in its own conversation, streaming nothing into B", async () => {
  const { env, calls, run } = bashHarness({
    ensureNewSession: () => {
      env.sessionPropIdRef.current = "session-b";
      env.sessionIdRef.current = "session-b";
      return Promise.resolve("session-a");
    },
  });
  await run("ls -la", false);
  assert.ok(!calls.some((call) => call.label === "connect"), "no stream for the departed conversation opens over B");
  assert.ok(calls.some((call) => call.label === "command"), "the command runs in the conversation it was composed for");
  assert.ok(!calls.some((call) => call.label === "load"), "the minted transcript never loads into the session on screen");
  assert.ok(!calls.some((call) => call.label === "promote"), "no promote over the conversation on screen");
  assert.ok(!calls.some((call) => call.label === "restore"), "the command is not dumped into anyone's composer");
  assert.ok(calls.some((call) => call.label === "pendingBash" && call.value === null), "the departed page's overlay is taken back");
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
  assert.ok(calls.some((call) => call.label === "connect") && calls.some((call) => call.label === "command"));
  assert.ok(!calls.some((call) => call.label === "load"), "its output's transcript is not loaded into the session on screen");
  assert.ok(!calls.some((call) => call.label === "promote"));
  assert.ok(calls.some((call) => call.label === "closeEvents") && calls.some((call) => call.label === "maintain" && call.sid === "session-b"));
});

test("a shell command without a switch connects, runs, loads and promotes as before", async () => {
  const { calls, run } = bashHarness();
  await run("ls -la", false);
  assert.ok(calls.some((call) => call.label === "connect" && call.sid === "session-a"));
  assert.ok(calls.some((call) => call.label === "command"));
  assert.ok(calls.some((call) => call.label === "load" && call.sid === "session-a"));
  assert.ok(calls.some((call) => call.label === "promote" && call.sid === "session-a"));
});
