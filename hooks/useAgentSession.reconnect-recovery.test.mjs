// Upstream #2070 + its race follow-up (5c83bea8), as adapted to this fork:
// a stream that was live dropped and reconnects reads what the outage swallowed
// (missed tool results, assistant messages, a run that settled), and a run's end
// retires every read already out so its stale snapshot never replaces the final
// messages. The callbacks below are extracted from the real hook source and run
// against faked refs/fetch, the pattern hooks/useAgentSession.events-086.test.mjs
// established; the wiring itself (connection option, event cases) is asserted on
// the source the way hooks/useAgentSession.test.mjs does.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Script } from "node:vm";
import ts from "typescript";
import { createJiti } from "jiti";

const { createLoadSequence } = await createJiti(import.meta.url).import("../lib/session-load-order.ts");

const sourceText = readFileSync(new URL("./useAgentSession.ts", import.meta.url), "utf8");
const source = ts.createSourceFile("useAgentSession.ts", sourceText, ts.ScriptTarget.Latest, true);

function findCallback(name) {
  let node;
  const find = (candidate) => {
    if (ts.isVariableDeclaration(candidate) && candidate.name.getText(source) === name) {
      // useCallback's arrow is its first argument; a plain helper is the initializer.
      node = ts.isCallExpression(candidate.initializer) ? candidate.initializer.arguments[0] : candidate.initializer;
    }
    ts.forEachChild(candidate, find);
  };
  find(source);
  assert.ok(node, `callback ${name} not found`);
  return node;
}

function compile(name) {
  return new Script(ts.transpileModule(findCallback(name).getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2020 },
  }).outputText);
}

const invalidateSessionReads = compile("invalidateSessionReads");
const recoverAfterStreamResume = compile("recoverAfterStreamResume");
const waitForPromptSettlement = compile("waitForPromptSettlement");

// ── A run's end invalidates the reads already out (the follow-up race fix) ──

test("invalidateSessionReads retires the session's reads already out and lets its flights go", () => {
  const reads = createLoadSequence();
  const inFlightRead = reads.take(); // a dropped stream's reconnect read, started before the run ended
  const otherSessionFlight = Promise.resolve("other");
  const flights = new Map([["s", Promise.resolve("stale")], ["force:s", Promise.resolve("stale")], ["t", otherSessionFlight]]);
  const invalidatedReadTicketRef = { current: 0 };

  const fn = invalidateSessionReads.runInNewContext({
    invalidatedReadTicketRef,
    sessionLoadSequenceRef: { current: reads },
    loadFlightsRef: { current: flights },
  });
  fn("s");

  assert.equal(reads.isLatest(inFlightRead), false, "the read taken before the run's end may never apply");
  assert.equal(reads.isLatest(reads.current()), true);
  assert.equal(invalidatedReadTicketRef.current, reads.current(), "the settle handler compares against this");
  assert.equal(flights.has("s"), false, "the end's own read must start fresh, not join the stale one");
  assert.equal(flights.has("force:s"), false);
  assert.equal(flights.get("t"), otherSessionFlight, "another session's concurrent read is untouched");
});

// ── The resumed stream's recovery read ──

function recoveryHarness({ result, runId = 5, running = true, resolve }) {
  const reads = [];
  const settlements = [];
  const sessionIdRef = { current: "s" };
  const agentRunningRef = { current: running };
  const recover = recoverAfterStreamResume.runInNewContext({
    sessionHookMountedRef: { current: true },
    sessionIdRef,
    agentRunningRef,
    promptRunIdRef: { current: runId },
    // The recovery read is debounced and single-timer per session (reconnect flaps must not
    // stack reads); the harness fires the timer at once and zeroes the cooldown so the read
    // lands on the next tick, where the tests already await it.
    streamResumeRecoveryTimerRef: { current: null },
    streamResumeRecoverySessionRef: { current: null },
    lastStreamResumeRecoveryAtRef: { current: 0 },
    STREAM_RESUME_RECOVERY_DEBOUNCE_MS: 0,
    STREAM_RESUME_RECOVERY_MIN_INTERVAL_MS: 0,
    setTimeout: (fn) => setImmediate(fn),
    clearTimeout: () => {},
    Date,
    loadSession: (sid, showLoading, includeState) => {
      reads.push({ sid, showLoading, includeState });
      return resolve ? resolve : Promise.resolve(result);
    },
    waitForPromptSettlement: (sid, id) => { settlements.push({ sid, id }); return Promise.resolve(); },
  });
  return { recover, reads, settlements, sessionIdRef };
}

test("an unexpected disconnect's reconnect reads history and state, and recovers what the outage missed", async () => {
  // The read is the mount's own (history + state), which is where missed tool
  // results, assistant messages and final responses come back from the file.
  const { recover, reads, settlements } = recoveryHarness({ result: { running: false } });
  recover("s");
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(reads, [{ sid: "s", showLoading: false, includeState: true }], "the released stream's read, once");
  assert.deepEqual(settlements, [{ sid: "s", id: 5 }], "a run that settled during the outage is settled with its run id");
});

test("a run the server still reports is left to the stream; no read is repeated", async () => {
  const streaming = recoveryHarness({ result: { running: true, state: { isStreaming: true } } });
  streaming.recover("s");
  await new Promise((done) => setImmediate(done));
  assert.equal(streaming.settlements.length, 0, "the stream owns a run that is still going");

  // Single-flight keeps a second reconnect's read from duplicating the first; the
  // debounce timer is the second merger: a flap inside the window coalesces into
  // one trailing read, which is what the hook now asks for.
  const twice = recoveryHarness({ result: null, resolve: new Promise(() => {}) });
  twice.recover("s");
  twice.recover("s");
  await new Promise((done) => setImmediate(done));
  assert.equal(twice.reads.length, 1, "flapping reconnects merge into one debounced read");
  assert.equal(twice.settlements.length, 0, "no answer, no settlement");
});

test("a failed or stale recovery read does not settle anything", async () => {
  for (const result of ["error", null]) {
    const { recover, settlements } = recoveryHarness({ result });
    recover("s");
    await new Promise((done) => setImmediate(done));
    assert.equal(settlements.length, 0, `${result} is not a server answer`);
  }
});

test("a session switch while the recovery read is out ends it", async () => {
  let resolve;
  const { recover, settlements, sessionIdRef } = recoveryHarness({
    result: { running: false },
    resolve: new Promise((done) => { resolve = done; }),
  });
  recover("s");
  sessionIdRef.current = "other";
  resolve({ running: false });
  await new Promise((done) => setImmediate(done));
  assert.equal(settlements.length, 0, "the previous session's recovery must not touch the new one");
});

// ── The settlement poll carries the run id (the follow-up's late-answer guard) ──

test("the settlement poll carries the run id: a stale poll cannot settle a newer run", async () => {
  const polls = [];
  const settles = [];
  const run = waitForPromptSettlement.runInNewContext({
    delay: async () => {},
    PROMPT_SETTLE_INITIAL_DELAY_MS: 0,
    PROMPT_SETTLE_POLL_MS: 0,
    PROMPT_SETTLE_MAX_MS: 50,
    agentRunningRef: { current: true },
    promptRunIdRef: { current: 7 },
    fetch: async (url) => { polls.push(url); return { ok: true, json: async () => ({ running: false }) }; },
    syncLiveModel() {},
    finishPromptWithoutStream: async (sid, runId) => { settles.push({ sid, runId }); },
    Date,
  });
  await run("s", 6); // an older run's poll, answered while run 7 is going
  assert.deepEqual(polls, [], "a late idle answer from an older run is refused before it polls");
  assert.deepEqual(settles, []);

  // The current run's poll settles it as a missed end would.
  await run("s", 7);
  assert.equal(polls.length, 1);
  assert.deepEqual(settles, [{ sid: "s", runId: 7 }]);
});

// ── The wiring: connection option and the event cases ──

test("the connection resumes the current session's recovery read; deliberate closes are the mount's own", () => {
  const connectionSource = sourceText.slice(
    sourceText.indexOf("eventConnectionRef.current = new AgentEventConnection"),
    sourceText.indexOf("const setToolPresetState"),
  );
  assert.match(connectionSource, /onResumed: \(sid\) => \{\s*\n\s*if \(sessionHookMountedRef\.current && sessionIdRef\.current === sid\) \{\s*\n\s*recoverAfterStreamResumeRef\.current\?\.\(sid\);/,
    "only the mounted, selected session's drop reads what it missed");
});

test("agent_end invalidates the reads already out before it reads, and agent_settled only when none started since", () => {
  const agentEndSource = sourceText.slice(
    sourceText.indexOf('case "agent_end"'),
    sourceText.indexOf('case "agent_settled"'),
  );
  const invalidateAt = agentEndSource.indexOf("invalidateSessionReads(sid);");
  const readAt = agentEndSource.indexOf("loadSession(sid);");
  assert.ok(invalidateAt >= 0 && readAt > invalidateAt, "the end's read starts fresh; the reconnect's stale read is retired");

  const settledSource = sourceText.slice(
    sourceText.indexOf('case "agent_settled"'),
    sourceText.indexOf('case "prompt_done"'),
  );
  assert.match(settledSource, /sessionLoadSequenceRef\.current\.current\(\) === invalidatedReadTicketRef\.current/,
    "a read taken after the end is the one to join; only when none is does the settle read invalidate again");
});

test("the recovery read settles through the run-scoped settlement poll", () => {
  const recoverySource = findCallback("recoverAfterStreamResume").getText(source);
  assert.match(recoverySource, /loadSession\(sid, false, true\)/);
  assert.match(recoverySource, /waitForPromptSettlement\(sid, promptRunIdRef\.current\)/);
  assert.match(recoverySource, /sessionHookMountedRef\.current \|\| sessionIdRef\.current !== sid/);
});