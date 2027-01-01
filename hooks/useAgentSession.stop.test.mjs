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

test("the accepted Stop keeps the stopping state; its failure clears it and says so", async () => {
  const posts = [];
  const accepted = callback("requestSessionStop", {
    // handleAbort has already stamped the acknowledgement; the accepted Stop leaves it to the run's settle event.
    stoppingRef: { current: true },
    fetchWithDeadline: async (url, ms, init) => { posts.push({ url, ms, init }); return { ok: true, json: async () => ({}) }; },
  });
  await accepted.run("session-a", "run-42");
  assert.match(posts[0].url, /\/api\/agent\/session-a$/);
  assert.deepEqual(JSON.parse(posts[0].init.body), { type: "abort", clientRunId: "run-42" });
  assert.equal(posts[0].init.priority, "high", "Stop is the one request that must not queue behind the streams");
  assert.equal(accepted.env.stoppingRef.current, true, "accepted: the run's settle event is the confirmation, not this response");

  const notices = [];
  const states = [];
  const failed = callback("requestSessionStop", {
    fetchWithDeadline: async () => { throw new TypeError("connection lost"); },
    addNotice: (item) => notices.push(item),
    setStopping: (value) => states.push(value),
  });
  await failed.run("session-a");
  assert.equal(failed.env.stoppingRef.current, false);
  assert.deepEqual(states, [false]);
  assert.equal(notices[0].type, "warning");
  assert.equal(notices[0].message, "chat.stopFailed");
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
