import assert from "node:assert/strict";
import test from "node:test";
import { buildSupervisorPrompt } from "./agent-supervisor.ts";
import { LongRunningCommandCollector, selectLongRunningCommandRecords } from "./long-running-command-collector.ts";
test("prompt without records has no learning section", () => {
  const p = buildSupervisorPrompt(1, 3);
  assert.ok(!p.includes("LONG-RUNNING COMMANDS"));
  assert.ok(p.includes("[PI_SUPERVISOR_COMPLETE]"));
  assert.ok(p.includes("attempt 1 of 3"));
});
test("prompt with records includes original instructions plus learning section", () => {
  const c = new LongRunningCommandCollector("s", "p", 1000);
  c.recordForegroundStart("t", "./build.sh", "bash", 0); c.recordForegroundEnd("t", 2000);
  const p = buildSupervisorPrompt(1, 3, c.snapshot());
  assert.ok(p.includes("Review the original user request"));
  assert.ok(p.includes("Inspect the actual files and Git state"));
  assert.ok(p.includes("LONG-RUNNING COMMANDS COLLECTED DURING THIS SESSION"));
  assert.ok(p.includes("./build.sh"));
  assert.ok(p.includes("pi-desk-conf.json"));
  assert.ok(p.includes("resolved and supplied by the Pi-desk host"));
  assert.ok(p.includes("Do not create a project-local copy"));
  assert.ok(p.includes("do NOT do command-pattern learning yet"));
});

test("the shared selector skips oversized newest records and can still include older records", () => {
  const huge = {
    id: "huge", sessionId: "s", projectId: "p", command: "x".repeat(25_000),
    toolName: "bash", startedAt: 0, endedAt: 1, durationMs: 1, source: "foreground",
  };
  const small = {
    id: "small", sessionId: "s", projectId: "p", command: "./older.sh",
    toolName: "bash", startedAt: 0, endedAt: 1, durationMs: 1, source: "foreground",
  };
  assert.deepEqual(selectLongRunningCommandRecords([small, huge]).map((r) => r.id), ["small"]);
});
import { clearAllSupervision, noteSupervisedRunEnd, SUPERVISOR_COMPLETE_MARKER } from "./agent-supervisor.ts";
function makeClock() {
  const scheduled = [];
  const env = {
    now: () => 1_000, enabled: () => true, maxAttempts: () => 3, maxAborts: () => 1, maxWorkStops: () => 2,
    workWatchMinTickMs: 15_000, testMode: () => "off", testIntervention: () => "stop", testOverrideRefusals: () => false,
    followUpDelayMs: 1_000, maxWaitMs: 60_000, blockedWaitMs: 300_000, backgroundTaskNoProgressMs: 0, subagentNoReportMs: 0,
    schedule: (delayMs, run) => { const timer = { delayMs, run, cancelled: false }; scheduled.push(timer); return { cancel: () => { timer.cancelled = true; } }; },
    log: () => {},
  };
  return { env, fire() { for (const timer of scheduled.filter((row) => !row.cancelled)) { timer.cancelled = true; timer.run(); } } };
}
test("supervisor acknowledges only records actually included in the capped prompt", async () => {
  clearAllSupervision();
  const collector = new LongRunningCommandCollector("sess-cap", "proj", 1000);
  const add = (id, command, endedAt) => {
    collector.recordForegroundStart(id, command, "bash", 0);
    collector.recordForegroundEnd(id, endedAt);
  };
  for (let i = 0; i < 25; i += 1) add("batch-" + String(i).padStart(2, "0"), "./task-" + i + ".sh", i + 2000);
  let assistantText = "Part done.";
  const sent = [];
  const configPath = "/opt/pi-desk/pi-desk-conf.json";
  const host = {
    sessionId: "sess-cap", supervisorOn: () => true, backgroundTasksRunning: () => 0, subagentsRunning: () => false,
    canSend: () => true, isRunning: () => false, assistantText: () => assistantText,
    send: (prompt) => { sent.push(prompt); }, steer: () => {},
    evaluate: async () => ({ kind: "none", reason: "unused" }),
    longRunningCommands: () => collector.snapshot(),
    piDeskConfigPath: () => configPath,
    acknowledgeLongRunningCommands: (ids) => collector.acknowledge(ids),
  };
  const clock = makeClock();
  noteSupervisedRunEnd({ host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  clock.fire();
  assert.equal(sent.length, 1);
  assert.ok(sent[0].includes("./task-24.sh"));
  assert.ok(sent[0].includes("./task-05.sh"));
  assert.ok(!sent[0].includes("./task-04.sh"));
  assert.ok(sent[0].includes(configPath));
  assert.ok(sent[0].includes("PI_DESK_CONFIG_PATH"));
  assistantText = "All done.\\n" + SUPERVISOR_COMPLETE_MARKER;
  noteSupervisedRunEnd({ host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  clock.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(collector.snapshot().map((r) => r.id),
    ["foreground:batch-00", "foreground:batch-01", "foreground:batch-02", "foreground:batch-03", "foreground:batch-04"],
    "records omitted from the prompt must remain pending");
});

test("supervisor acknowledges only the delivered batch; later records survive", async () => {
  clearAllSupervision();
  const collector = new LongRunningCommandCollector("sess", "proj", 1000);
  const add = (id, command) => { collector.recordForegroundStart(id, command, "bash", 0); collector.recordForegroundEnd(id, 2000); };
  add("t1", "./first.sh");
  let assistantText = "Part done.";
  const sent = [];
  const host = {
    sessionId: "sess", supervisorOn: () => true, backgroundTasksRunning: () => 0, subagentsRunning: () => false,
    canSend: () => true, isRunning: () => false, assistantText: () => assistantText,
    send: (prompt) => { sent.push(prompt); }, steer: () => {},
    evaluate: async () => ({ kind: "none", reason: "unused" }),
    longRunningCommands: () => collector.snapshot(),
    acknowledgeLongRunningCommands: (ids) => collector.acknowledge(ids),
  };
  const clock = makeClock();
  noteSupervisedRunEnd({ host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  clock.fire();
  assert.equal(sent.length, 1);
  assert.ok(sent[0].includes("./first.sh"));
  assert.equal(collector.snapshot().length, 1, "delivery alone must not acknowledge");
  // Simulate an entry retained across hot reload from before learningBatchIds existed.
  const legacyEntry = globalThis.__piWebAgentSupervision?.sessions?.get("sess");
  assert.ok(legacyEntry, "the first check should have registered a supervision entry");
  delete legacyEntry.learningBatchIds;

  // A record arrives while the first batch is being processed.
  add("t2", "./second.sh");
  assistantText = "All done.\n" + SUPERVISOR_COMPLETE_MARKER;
  // Re-registering this host must initialize the missing field before completion acknowledges it.
  noteSupervisedRunEnd({ host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  clock.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(collector.snapshot().map((r) => r.id), ["foreground:t2"], "only the delivered batch is acknowledged");
  // Next check presents only the new record, then its completion acknowledges it.
  assistantText = "Still working.";
  noteSupervisedRunEnd({ host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  clock.fire();
  assert.equal(sent.length, 2);
  assert.ok(sent[1].includes("./second.sh"));
  assert.ok(!sent[1].includes("./first.sh"), "acknowledged records are not repeated");
  assistantText = "All done.\n" + SUPERVISOR_COMPLETE_MARKER;
  noteSupervisedRunEnd({ host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  clock.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(collector.snapshot().length, 0);
});
