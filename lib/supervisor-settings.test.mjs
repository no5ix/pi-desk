import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  DEFAULT_SUPERVISOR_TIMEOUTS,
  getSupervisorTimeoutsSync,
  isSupervisorTimeouts,
  readSupervisorTimeouts,
  writeSupervisorTimeouts,
} from "./supervisor-settings.ts";

/**
 * The reader's thresholds, and the file that keeps them.
 *
 * Two of the thresholds are the ones a reader sets for the work a conversation is waiting on:
 * `backgroundTaskNoProgressMs` ("No progress during a Background Task") and `subagentNoReportMs` ("No report
 * from a Subagent"). Both **open an evaluator session**, so the two properties that matter are that they
 * exist in the record the runtime reads on its own clock, and that a malformed value never becomes a
 * threshold — a `0` read out of a typo is a disabled watch, and a typo that became `300000000` would be a
 * watch that never fires, which reads to the user as a feature that does nothing.
 *
 * Every case runs against a temp `PI_CODING_AGENT_DIR`, because the file is the machine's real
 * `settings.json` — pi's own, shared with `SettingsManager`. No test writes to a user's settings.
 */

/** Point the global settings path at a temp agent dir for one test, and put the machine's back after. */
function withAgentDir(t, agentDir) {
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });
}

function tempAgentDir() {
  const root = mkdtempSync(join(tmpdir(), "pi-web-supervisor-timeouts-"));
  mkdirSync(root, { recursive: true });
  return root;
}

function writeSettings(agentDir, supervisorTimeouts) {
  const path = join(agentDir, "settings.json");
  writeFileSync(path, JSON.stringify({ supervisorTimeouts }), "utf8");
  return path;
}

test("both work thresholds ship disabled, and every default is a usable number", () => {
  assert.equal(DEFAULT_SUPERVISOR_TIMEOUTS.backgroundTaskNoProgressMs, 0,
    "a background task the reader never asked about opens no evaluator");
  assert.equal(DEFAULT_SUPERVISOR_TIMEOUTS.subagentNoReportMs, 0,
    "a subagent the reader never asked about opens no evaluator");
  for (const [key, value] of Object.entries(DEFAULT_SUPERVISOR_TIMEOUTS)) {
    assert.ok(Number.isInteger(value) && value >= 0, `${key} defaults to a whole number of milliseconds: ${String(value)}`);
  }
});

test("the work thresholds are read from the settings file the runtime watches", (t) => {
  const agentDir = tempAgentDir();
  withAgentDir(t, agentDir);
  const path = writeSettings(agentDir, { backgroundTaskNoProgressMs: 300_000, subagentNoReportMs: 420_000 });
  const timeouts = getSupervisorTimeoutsSync();
  assert.equal(timeouts.backgroundTaskNoProgressMs, 300_000);
  assert.equal(timeouts.subagentNoReportMs, 420_000);
  // The sync read is the runtime watchdog's: it must see the saved numbers, and the file is the shared one.
  assert.ok(readFileSync(path, "utf8").includes("backgroundTaskNoProgressMs"));
});

test("a malformed work threshold falls back to disabled, never to a wild number", (t) => {
  const agentDir = tempAgentDir();
  withAgentDir(t, agentDir);
  writeSettings(agentDir, {
    backgroundTaskNoProgressMs: "300000",
    subagentNoReportMs: -5,
    blockedWaitMs: 24 * 60 * 60_000 + 1,
  });
  const timeouts = getSupervisorTimeoutsSync();
  assert.equal(timeouts.backgroundTaskNoProgressMs, DEFAULT_SUPERVISOR_TIMEOUTS.backgroundTaskNoProgressMs);
  assert.equal(timeouts.subagentNoReportMs, DEFAULT_SUPERVISOR_TIMEOUTS.subagentNoReportMs);
  assert.equal(timeouts.blockedWaitMs, DEFAULT_SUPERVISOR_TIMEOUTS.blockedWaitMs,
    "a threshold past the day-long ceiling is a mistake, and 0 is the honest reading of one");
});

test("a settings file that is not readable reads as the defaults", (t) => {
  const agentDir = tempAgentDir();
  withAgentDir(t, agentDir);
  writeFileSync(join(agentDir, "settings.json"), "{ not json", "utf8");
  assert.deepEqual(getSupervisorTimeoutsSync(), { ...DEFAULT_SUPERVISOR_TIMEOUTS });
});

test("the thresholds round-trip through the write, and the write keeps the other keys alone", async (t) => {
  const agentDir = tempAgentDir();
  withAgentDir(t, agentDir);
  const path = join(agentDir, "settings.json");
  writeFileSync(path, JSON.stringify({ defaultTools: ["read", "bash"] }), "utf8");
  const saved = await writeSupervisorTimeouts({ backgroundTaskNoProgressMs: 300_000, subagentNoReportMs: 60_000 });
  assert.equal(saved.backgroundTaskNoProgressMs, 300_000);
  assert.equal(saved.subagentNoReportMs, 60_000);
  const onDisk = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(onDisk.defaultTools, ["read", "bash"], "the write is a read-modify-write of one key, not a rewrite of pi's file");
  assert.equal(onDisk.supervisorTimeouts.backgroundTaskNoProgressMs, 300_000);
  assert.deepEqual(await readSupervisorTimeouts(), saved, "the route's read sees what the route's write saved");
});

test("the route's validation accepts the work thresholds and refuses what it must not store", () => {
  assert.equal(isSupervisorTimeouts({ backgroundTaskNoProgressMs: 300_000, subagentNoReportMs: 0 }), true);
  assert.equal(isSupervisorTimeouts({ backgroundTaskNoProgressMs: 86_400_000 }), true, "a day is the ceiling, and it is inclusive");
  assert.equal(isSupervisorTimeouts({ backgroundTaskNoProgressMs: 86_400_001 }), false);
  assert.equal(isSupervisorTimeouts({ subagentNoReportMs: 1.5 }), false, "seconds are whole numbers on the page; milliseconds arrive whole");
  assert.equal(isSupervisorTimeouts({ subagentNoReportMs: "300000" }), false);
  assert.equal(isSupervisorTimeouts({ backgroundTaskNoProgress: 300_000 }), false, "a key the app does not read is a typo, not a threshold");
});
