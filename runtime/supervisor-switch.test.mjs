// The supervisor switch, over the wire the product uses.
//
// The dot is written by the web process into `pi-web-session-state.json`; the process that supervises is
// the runtime, and it reads that file only at a decision. A conversation that has already finished makes
// no decision of its own — no run's end, no task frame, no quiet moment — so a flip that only lands in
// the file changes nothing until the reader types again. That is the report "I turned the supervisor on,
// but the supervisor didn't come out".
//
// This suite drives the real host's dispatch with the real coordinator behind it, one process shorter
// than the product: the call the web process makes, the method the runtime answers, the check that gets
// armed, and the prompt that reaches the conversation.

import assert from "node:assert/strict";
import test from "node:test";

import { startRuntimeHost } from "./host-harness.mjs";
import { isMutatingMethod, isRuntimeMethod } from "../lib/runtime-protocol.ts";
import { clearAllSupervision, registerSupervisedHost, supervisionSnapshot, SUPERVISOR_COMPLETE_MARKER } from "../lib/agent-supervisor.ts";

const SESSION_ID = "00000000-0000-4000-8000-00000000sups1";

// The host dispatch answers with no override object, so the scheduled check would arm on the
// machine's saved `turnFinishedMs` (30 s by default) — every bounded wait in this file would lose to
// the reader's clock, and the file's result would depend on whose Settings it ran under. Pin the
// beat: 200 ms is 20x inside the 4 s `until`, and far enough behind the synchronous off-flip of
// the last test that no prompt can race it.
process.env.PI_WEB_SUPERVISOR_FOLLOW_UP_DELAY_MS = "200";

/** A conversation the coordinator can act on: alive, idle, with a reply that is not finished. */
function conversation(sent) {
  return {
    sessionId: SESSION_ID,
    supervisorOn: () => true,
    backgroundTasksRunning: () => 0,
    subagentsRunning: () => false,
    canSend: () => true,
    assistantText: () => "Half of it is implemented.",
    send: (prompt) => { sent.push(prompt); },
  };
}

/** The host's own log for a moment, so the coordinator's sentences are the ones under test. */
async function withConsoleInfo(run) {
  const lines = [];
  const original = console.info;
  console.info = (...args) => { lines.push(args.join(" ")); };
  try {
    await run();
  } finally {
    console.info = original;
  }
  return lines;
}

/** Wait for `predicate`, so the assertion is about a state the coordinator reached, not a race. */
async function until(predicate, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return predicate();
}

test("the flip is part of the contract the web process and the runtime compile against", () => {
  assert.ok(isRuntimeMethod("session.supervisorChanged"), "the runtime answers the method");
  // It changes what the runtime will do at the conversation's next decision, so it is the class that
  // carries an idempotency key: a retry after a dropped reply must not arm a second check.
  assert.equal(isMutatingMethod("session.supervisorChanged"), true);
});

test("a conversation the runtime does not hold is answered, and the log says so", async (t) => {
  clearAllSupervision();
  const harness = await startRuntimeHost({ cwd: process.cwd() });
  t.after(() => harness.stop());

  const lines = await withConsoleInfo(async () => {
    const answer = await harness.call("session.supervisorChanged", { sessionId: SESSION_ID, supervisor: true });
    assert.deepEqual(answer, { sessionId: SESSION_ID, live: false },
      "an unknown conversation is an answer, not a refusal the route would have to swallow");
  });
  assert.ok(lines.some((line) => line.includes("[supervisor]") && line.includes("holds no conversation")),
    `the flip that reached nothing is named: ${JSON.stringify(lines)}`);
});

test("the flip the web process stores arms the check, and the conversation is asked", async (t) => {
  clearAllSupervision();
  const harness = await startRuntimeHost({ cwd: process.cwd() });
  t.after(() => harness.stop());

  const sent = [];
  registerSupervisedHost(conversation(sent));

  const lines = await withConsoleInfo(async () => {
    // `live` answers for the runtime's own session registry, which a fake conversation is not in; what
    // this test is about is the coordinator behind it, and that is asserted below.
    await harness.call("session.supervisorChanged", { sessionId: SESSION_ID, supervisor: true });

    assert.equal(supervisionSnapshot()[SESSION_ID]?.scheduled, true,
      "the check is armed and scheduled: the flip created the decision that was missing");
    assert.ok(await until(() => sent.length === 1), "and the conversation is asked to audit its own work");
    assert.ok(sent[0].includes(SUPERVISOR_COMPLETE_MARKER), "with the marker the conversation answers by");
  });

  assert.ok(lines.some((line) => line.includes("[supervisor]") && line.includes("is being checked")),
    `the check that was taken is in the log: ${JSON.stringify(lines)}`);
});

test("switching a conversation off takes back the check the runtime has scheduled for it", async (t) => {
  clearAllSupervision();
  const harness = await startRuntimeHost({ cwd: process.cwd() });
  t.after(() => harness.stop());

  const sent = [];
  registerSupervisedHost(conversation(sent));
  await harness.call("session.supervisorChanged", { sessionId: SESSION_ID, supervisor: true });
  assert.equal(supervisionSnapshot()[SESSION_ID]?.scheduled, true);

  await harness.call("session.supervisorChanged", { sessionId: SESSION_ID, supervisor: false });
  assert.equal(supervisionSnapshot()[SESSION_ID]?.scheduled, false,
    "the scheduled check is dropped now, not left to fire on its delay");
  assert.equal(await until(() => sent.length > 0, 1_500), false, "and no prompt goes out afterwards");
  assert.equal(sent.length, 0);
});