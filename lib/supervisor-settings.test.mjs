import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  DEFAULT_SUPERVISOR_TEST_SETTINGS,
  DEFAULT_SUPERVISOR_TIMEOUTS,
  getSupervisorTestSettingsSync,
  getSupervisorTimeoutsForTestSync,
  getSupervisorTimeoutsSync,
  getWorkWatchMinTickMsSync,
  isSupervisorTestSettings,
  isSupervisorTimeouts,
  overlaySupervisorTimeoutsForTest,
  readSupervisorTestSettings,
  readSupervisorTimeouts,
  SUPERVISOR_TEST_MODE_MIN_TICK_MS,
  SUPERVISOR_TEST_MODE_TIMEOUT_MS,
  writeSupervisorTestSettings,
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

/**
 * Test Mode: the supervisor's dress rehearsal, and the one supervisor setting that must never touch the
 * reader's numbers.
 *
 * The mode exists so a reader can watch the whole workflow — a stalled tool call, a blocked marker, a silent
 * subagent, a background task that stops reporting — inside seconds, with the coordinator acting on the
 * verdict. That makes two properties load-bearing. It **overlays** the thresholds: a switch that rewrote
 * `supervisorTimeouts` would leave a reader whose everyday patience was silently five minutes of nerve,
 * and the record they set by hand is the one they should find when the mode is off. And it is loud: the mode
 * ships off, a malformed record is off, and the answer it names is the mode the app will act on.
 */

/** Write both supervisor keys plus an unrelated one, so the isolation of each is visible in the assertions. */
function writeSettingsRecord(agentDir, record) {
  const path = join(agentDir, "settings.json");
  writeFileSync(path, JSON.stringify(record), "utf8");
  return path;
}

test("Test Mode ships off, and every malformed value falls back to off", () => {
  assert.equal(DEFAULT_SUPERVISOR_TEST_SETTINGS.mode, "off", "no reader's machine is in rehearsal by default");
  assert.equal(DEFAULT_SUPERVISOR_TEST_SETTINGS.intervention, "stop",
    "the mode is there to show the coordinator's hands, and a rehearsal that ends nothing tests them never");
  assert.equal(DEFAULT_SUPERVISOR_TEST_SETTINGS.testTimeoutMs, 5_000, "the configurable interval defaults to five seconds");
  assert.equal(DEFAULT_SUPERVISOR_TEST_SETTINGS.overrideRefusals, false,
    "the budgets are the supervisor's behaviour, and lifting them is asked for by name");
});

test("the overlay moves every threshold to five seconds, and off leaves the reader's numbers alone", () => {
  const saved = { ...DEFAULT_SUPERVISOR_TIMEOUTS, blockedWaitMs: 300_000, backgroundTaskNoProgressMs: 200_000 };
  const off = overlaySupervisorTimeoutsForTest(saved, "off");
  assert.deepEqual(off, saved, "off is the reader's patience, untouched");
  for (const mode of ["standin", "judge"]) {
    const on = overlaySupervisorTimeoutsForTest(saved, mode, 12_000);
    for (const key of Object.keys(DEFAULT_SUPERVISOR_TIMEOUTS)) {
      assert.equal(on[key], 12_000, `${key} uses the configured interval in ${mode}`);
    }
    assert.deepEqual(saved, { ...DEFAULT_SUPERVISOR_TIMEOUTS, blockedWaitMs: 300_000, backgroundTaskNoProgressMs: 200_000 },
      "and the overlay is a copy: the saved record is never mutated on the way out");
  }
});

test("the effective read carries the overlay the file names, and the saved read never does", (t) => {
  const agentDir = tempAgentDir();
  withAgentDir(t, agentDir);
  writeSettingsRecord(agentDir, {
    supervisorTimeouts: { ...DEFAULT_SUPERVISOR_TIMEOUTS, modelNoProgressMs: 900_000 },
    supervisorTestMode: { mode: "standin", intervention: "steer", overrideRefusals: true, testTimeoutMs: 12_000 },
  });
  assert.equal(getSupervisorTimeoutsSync().modelNoProgressMs, 900_000, "the saved read is the reader's number");
  assert.equal(getSupervisorTimeoutsForTestSync().modelNoProgressMs, 12_000,
    "the read the watchdogs act on is the overlay");
  assert.deepEqual(getSupervisorTestSettingsSync(), { mode: "standin", intervention: "steer", overrideRefusals: true, testTimeoutMs: 12_000 });
  assert.equal(getWorkWatchMinTickMsSync(), SUPERVISOR_TEST_MODE_MIN_TICK_MS,
    "the work-watch floor drops with the mode, or a 5s threshold is watched on a 15s clock and never fires");
});

test("an absent or malformed Test Mode record is Off, and the floor stays the shipped one", (t) => {
  const agentDir = tempAgentDir();
  withAgentDir(t, agentDir);
  for (const bad of [undefined, null, "yes", 7, [], { mode: "yes", intervention: 5, overrideRefusals: "true" }]) {
    writeSettingsRecord(agentDir, { supervisorTestMode: bad });
    assert.deepEqual(getSupervisorTestSettingsSync(), { ...DEFAULT_SUPERVISOR_TEST_SETTINGS },
      `a typo (${JSON.stringify(bad)}) is Off, never a rehearsal the reader did not ask for`);
    assert.equal(getSupervisorTimeoutsForTestSync().toolNoProgressMs, DEFAULT_SUPERVISOR_TIMEOUTS.toolNoProgressMs,
      "and the thresholds are the reader's, unoverlayed");
  }
  assert.equal(getWorkWatchMinTickMsSync(), 15_000, "the shipped floor is the task card's own cadence");
});

test("Test Mode writes beside the thresholds and rewrites neither of them", async (t) => {
  const agentDir = tempAgentDir();
  withAgentDir(t, agentDir);
  const path = writeSettingsRecord(agentDir, {
    defaultTools: ["read", "bash"],
    supervisorTimeouts: { ...DEFAULT_SUPERVISOR_TIMEOUTS, toolNoProgressMs: 700_000 },
  });
  const saved = await writeSupervisorTestSettings({ mode: "judge", overrideRefusals: true });
  assert.deepEqual(saved, { mode: "judge", intervention: "stop", overrideRefusals: true, testTimeoutMs: 5_000 },
    "an omitted field keeps its default, so a partial PUT cannot invent an intervention");
  const onDisk = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(onDisk.defaultTools, ["read", "bash"], "pi's own keys survive the write");
  assert.equal(onDisk.supervisorTimeouts.toolNoProgressMs, 700_000,
    "the reader's thresholds are untouched by a Test Mode write — that is the whole promise of the switch");
  assert.deepEqual(onDisk.supervisorTestMode, saved);
  assert.deepEqual(await readSupervisorTestSettings(), saved, "the page reads back what it saved");
  assert.equal(getSupervisorTimeoutsSync().toolNoProgressMs, 700_000, "and the saved read still answers the saved number");
});

test("the route's guard takes the value sets and refuses the rest", () => {
  assert.ok(isSupervisorTestSettings({ mode: "off" }));
  assert.ok(isSupervisorTestSettings({ mode: "standin", intervention: "steer", overrideRefusals: false }));
  assert.ok(isSupervisorTestSettings({ mode: "judge", intervention: "stop", overrideRefusals: true }));
  assert.ok(isSupervisorTestSettings({ testTimeoutMs: 12_000 }));
  assert.ok(!isSupervisorTestSettings({ testTimeoutMs: 999 }));
  assert.ok(!isSupervisorTestSettings({ testTimeoutMs: 86_400_001 }));
  assert.ok(!isSupervisorTestSettings({ testTimeoutMs: 1.5 }));
  assert.ok(isSupervisorTestSettings({}), "an empty body is a valid partial write");
  assert.ok(!isSupervisorTestSettings(null), "no body is not a setting");
  assert.ok(!isSupervisorTestSettings({ mode: "yes" }), "a mode outside the three is refused, not defaulted");
  assert.ok(!isSupervisorTestSettings({ intervention: "abort" }), "the intervention set is two values");
  assert.ok(!isSupervisorTestSettings({ overrideRefusals: "true" }), "a boolean arrives as a boolean");
  assert.ok(!isSupervisorTestSettings({ timeouts: 5000 }), "a Test Mode write cannot smuggle thresholds in");
});
