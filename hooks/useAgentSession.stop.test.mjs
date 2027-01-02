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

/** Run one useCallback body in a miniature env (the composer-queue harness pattern). */
function callback(name, env = {}) {
  let node;
  const find = (candidate) => {
    if (ts.isVariableDeclaration(candidate) && candidate.name.getText(source) === name) node = candidate.initializer.arguments[0];
    ts.forEachChild(candidate, find);
  };
  find(source);
  assert.ok(node, `the hook has no ${name}`);
  const box = {
    Error, TypeError, Promise, JSON, encodeURIComponent, console,
    setStopping: () => {}, stoppingRef: { current: false },
    sessionIdRef: { current: null }, promptClientRequestIdRef: { current: "run-1" }, promptPreparationAbortRef: { current: null }, session: null,
    bashRunningRef: { current: false },
    isNew: false, newSessionCwd: null,
    ensuringNewSessionRef: { current: null },
    pendingStopBeforeIdRef: { current: false },
    sendAgentCommand: async () => assert.fail("not used in this miniature"),
    requestSessionStop: async () => assert.fail("not stubbed"),
    promptRunIdRef: { current: 1 }, sessionGenerationRef: { current: 0 },
    settleStoppedRun: () => assert.fail("no settle expected on this path"),
    addNotice: () => {}, t: (key) => key,
    STOP_REQUEST_TIMEOUT_MS: 20000,
    isRequestTimeout: (error) => error?.code === "TIMEOUT",
    fetchWithDeadline: async () => assert.fail("not stubbed"),
    ...env,
  };
  const run = new Script(
    ts.transpileModule(node.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText,
  ).runInNewContext(box);
  return { env: box, run };
}

test("Stop stamps the stopping state the moment it is pressed and posts for the running session", async () => {
  const stops = [];
  const states = [];
  const { env, run } = callback("handleAbort", {
    sessionIdRef: { current: "session-a" },
    requestSessionStop: async (sid, runId) => { stops.push([sid, runId]); },
    setStopping: (value) => states.push(value),
  });
  await run();
  assert.deepEqual(stops, [["session-a", "run-1"]]);
  assert.equal(env.stoppingRef.current, true);
  assert.deepEqual(states, [true]);
});

test("a repeat Stop while stopping adds no request", async () => {
  const stops = [];
  const { run } = callback("handleAbort", {
    sessionIdRef: { current: "session-a" },
    requestSessionStop: async (sid, runId) => { stops.push([sid, runId]); },
  });
  await run();
  await run();
  assert.equal(stops.length, 1, "one Stop per run: repeats pile requests behind the page's event streams");
});

test("a new session whose id is not minted yet records the Stop for the moment the id exists", async () => {
  const { env, run } = callback("handleAbort", {
    isNew: true,
    newSessionCwd: "/tmp/project",
    ensuringNewSessionRef: { current: Promise.resolve(null) },
  });
  await run();
  assert.equal(env.pendingStopBeforeIdRef.current, true);
  assert.equal(env.stoppingRef.current, true, "the press is acknowledged even while the id is being minted");
});

test("a Stop with no session and no new-session birth clears the acknowledgement", async () => {
  const states = [];
  const { env, run } = callback("handleAbort", {
    setStopping: (value) => states.push(value),
  });
  await run();
  assert.equal(env.pendingStopBeforeIdRef.current, false);
  assert.equal(env.stoppingRef.current, false);
  assert.deepEqual(states, [true, false]);
});

test("the accepted Stop answers true for the settle; its failure clears the stopping state and says so", async () => {
  const posts = [];
  const accepted = callback("requestSessionStop", {
    // handleAbort has already stamped the acknowledgement; the accepted Stop leaves it in place
    // (settleStoppedRun, which handleAbort drives beside this answer, is what releases it).
    stoppingRef: { current: true },
    fetchWithDeadline: async (url, ms, init) => { posts.push({ url, ms, init }); return { ok: true, json: async () => ({}) }; },
  });
  assert.equal(await accepted.run("session-a", "run-42"), true);
  assert.match(posts[0].url, /\/api\/agent\/session-a$/);
  assert.deepEqual(JSON.parse(posts[0].init.body), { type: "abort", clientRunId: "run-42" });
  assert.equal(posts[0].init.priority, "high", "Stop is the one request that must not queue behind the streams");
  assert.equal(accepted.env.stoppingRef.current, true, "accepted: the settle releases the acknowledgement, not this response alone");

  const notices = [];
  const states = [];
  const failed = callback("requestSessionStop", {
    fetchWithDeadline: async () => { throw new TypeError("connection lost"); },
    addNotice: (item) => notices.push(item),
    setStopping: (value) => states.push(value),
  });
  assert.equal(await failed.run("session-a"), false);
  assert.equal(failed.env.stoppingRef.current, false);
  assert.deepEqual(states, [false]);
  assert.equal(notices[0].type, "warning");
  assert.equal(notices[0].message, "chat.stopFailed");
});

test("the accepted Stop settles the page's view of the run at once", async () => {
  const settled = [];
  const { run } = callback("handleAbort", {
    sessionIdRef: { current: "session-a" },
    requestSessionStop: async () => true,
    settleStoppedRun: (runId, sessionGeneration) => { settled.push([runId, sessionGeneration]); },
  });
  await run();
  assert.deepEqual(settled, [[1, 0]], "the accepted Stop carries this run's boundary into the settle");
});

test("a refused Stop leaves the run live: no settle, the failure path owns the news", async () => {
  const settled = [];
  const { env, run } = callback("handleAbort", {
    sessionIdRef: { current: "session-a" },
    // The real requestSessionStop answers false and clears the acknowledgement itself.
    requestSessionStop: async () => { env.stoppingRef.current = false; return false; },
    settleStoppedRun: () => { settled.push("settled"); },
  });
  await run();
  assert.deepEqual(settled, [], "the run is live: the disc must not go idle on a Stop that did not take");
  assert.equal(env.stoppingRef.current, false);
});

test("settleStoppedRun ends the run as aborted and releases the disc", () => {
  const calls = [];
  const timers = [];
  const { env, run } = callback("settleStoppedRun", {
    sessionIdRef: { current: "session-a" },
    promptRunIdRef: { current: 7 },
    sessionGenerationRef: { current: 2 },
    rpcPromptPendingRef: { current: true },
    sdkAgentActiveRef: { current: true },
    optimisticUserMessageKeyRef: { current: "key" },
    optimisticPendingMessageRef: { current: {} },
    setRunStall: () => {}, setServerToolCallIds: () => {}, setIsCompacting: () => {},
    NO_TOOL_CALL_IDS: [],
    settleUiStage: () => { calls.push("stage"); return true; },
    notifyPromptStage: (runId, aborted) => { calls.push(["notify", runId, aborted]); return true; },
    endRunTiming: (aborted) => ({ aborted }),
    onAgentEnd: (info) => calls.push(["end", info.aborted]),
    loadSession: async (sid, showLoading) => { calls.push(["load", sid, showLoading]); },
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return 1; },
    STOPPED_RUN_RELOAD_MS: 1500,
  });
  run(7, 2);
  assert.deepEqual(calls, ["stage", ["notify", 7, true]], "the end is told as aborted: no sound, no notice");
  assert.equal(env.rpcPromptPendingRef.current, false);
  assert.equal(env.sdkAgentActiveRef.current, false);
  assert.equal(env.optimisticUserMessageKeyRef.current, null);
  assert.equal(env.optimisticPendingMessageRef.current, null);

  // A run boundary crossed between the press and the answer refuses the settle entirely.
  env.promptRunIdRef.current = 8;
  run(7, 2);
  assert.deepEqual(calls, ["stage", ["notify", 7, true]], "the next run owns the disc; this settle is refused");
  env.promptRunIdRef.current = 7;

  // The committed-row reload rides the boundary guards too.
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 1500);
  env.sessionGenerationRef.current = 3;
  timers[0].fn();
  assert.deepEqual(calls, ["stage", ["notify", 7, true]], "a page generation change refuses the reload");
  env.sessionGenerationRef.current = 2;
  timers[0].fn();
  assert.deepEqual(calls.slice(2), [["load", "session-a", false]], "the aborted run's committed rows land on the guarded read");
});

test("ensureNewSession sends a recorded Stop the moment the id is minted", async () => {
  const stops = [];
  const env = {
    sessionIdRef: { current: null },
    // The page still shows the new-session screen when the mint lands, so the id is claimed.
    sessionPropIdRef: { current: null },
    promptClientRequestIdRef: { current: "run-new" },
    isNew: true,
    newSessionCwd: "/tmp/project",
    ensuringNewSessionRef: { current: null },
    pendingStopBeforeIdRef: { current: true },
    newSessionModelOverrideRef: { current: null },
    newSessionDefaultModel: null,
    thinkingLevelOverrideRef: { current: null },
    sessionToolsPinnedRef: { current: false },
    chatWorkspace: false,
    toolPreset: "default",
    getToolNamesForPreset: () => undefined,
    readNewSessionSupervisor: () => true,
    setPendingModel: () => {},
    setHistorySessionId: () => {},
    setNewSessionDefaultModel: () => {},
    setLiveThinkingLevel: () => {},
    setDefaultThinkingLevel: () => {},
    asConcreteThinkingLevel: (value) => value,
    requestSessionStop: async (sid, runId) => { stops.push([sid, runId]); },
    fetch: async () => ({ ok: true, json: async () => ({ sessionId: "minted-1", model: null, thinkingLevel: null }) }),
  };
  const { run } = callback("ensureNewSession", env);
  const id = await run();
  assert.equal(id, "minted-1");
  assert.deepEqual(stops, [["minted-1", "run-new"]], "the Stop clicked before the id existed lands with the prompt correlation id");
  assert.equal(env.pendingStopBeforeIdRef.current, false);
});


test("a failed new-session creation clears the pending Stop before a later retry", async () => {
  const env = {
    sessionIdRef: { current: null },
    promptClientRequestIdRef: { current: "run-failed-mint" },
    isNew: true,
    newSessionCwd: "/tmp/project",
    ensuringNewSessionRef: { current: null },
    pendingStopBeforeIdRef: { current: true },
    newSessionModelOverrideRef: { current: null },
    newSessionDefaultModel: null,
    thinkingLevelOverrideRef: { current: null },
    sessionToolsPinnedRef: { current: false },
    chatWorkspace: false,
    toolPreset: "default",
    getToolNamesForPreset: () => undefined,
    readNewSessionSupervisor: () => true,
    setPendingModel: () => {},
    setHistorySessionId: () => {},
    setNewSessionDefaultModel: () => {},
    setLiveThinkingLevel: () => {},
    setDefaultThinkingLevel: () => {},
    asConcreteThinkingLevel: (value) => value,
    requestSessionStop: async () => assert.fail("a failed mint cannot send Stop"),
    fetch: async () => { throw new TypeError("session creation failed"); },
  };
  const { run } = callback("ensureNewSession", env);
  await assert.rejects(run(), /session creation failed/);
  assert.equal(env.pendingStopBeforeIdRef.current, false);
  assert.equal(env.ensuringNewSessionRef.current, null);
});

test("Stop cancels pre-dispatch session and event-stream preparation", async () => {
  const controller = new AbortController();
  const { env, run } = callback("handleAbort", {
    sessionIdRef: { current: "session-a" },
    promptPreparationAbortRef: { current: controller },
    requestSessionStop: async () => {},
  });
  await run();
  assert.equal(controller.signal.aborted, true);
  assert.equal(env.promptPreparationAbortRef.current, null);
});
