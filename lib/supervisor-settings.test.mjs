import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  DEFAULT_SUPERVISOR_TIMEOUTS, DEFAULT_SUPERVISOR_TEST_SETTINGS,
  getSupervisorTestSettingsSync, getSupervisorTimeoutsForTestSync,
  getSupervisorTimeoutsSync, getWorkWatchMinTickMsSync,
  isSupervisorTestSettings, isSupervisorTimeouts,
  overlaySupervisorTimeoutsForTest, writeSupervisorTestSettings, writeSupervisorTimeouts,
  DEFAULT_SUPERVISOR_LIMITS, getSupervisorLimitsSync, isSupervisorLimits, writeSupervisorLimits,
} from "./supervisor-settings.ts";
import { readPiDeskConfigSync } from "./pi-desk-config/store.ts";

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-desk-supervisor-"));
  const previous = process.env.PI_DESK_CONFIG_PATH;
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_DESK_CONFIG_PATH = join(root, "pi-desk-conf.json");
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  t.after(() => {
    if (previous === undefined) delete process.env.PI_DESK_CONFIG_PATH; else process.env.PI_DESK_CONFIG_PATH = previous;
    if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousAgent;
    rmSync(root, { recursive: true, force: true });
  });
  return process.env.PI_DESK_CONFIG_PATH;
}
test("supervisor defaults and validation remain bounded", () => {
  assert.equal(DEFAULT_SUPERVISOR_TIMEOUTS.backgroundTaskNoProgressMs, 0);
  assert.equal(DEFAULT_SUPERVISOR_TIMEOUTS.subagentNoReportMs, 0);
  assert.equal(DEFAULT_SUPERVISOR_TEST_SETTINGS.mode, "off");
  assert.ok(isSupervisorTimeouts({ toolNoProgressMs: 1000 }));
  assert.ok(!isSupervisorTimeouts({ toolNoProgressMs: 1.5 }));
  assert.ok(isSupervisorTestSettings({ mode: "judge" }));
  assert.ok(!isSupervisorTestSettings({ mode: "invalid" }));
});
test("supervisor preferences persist in the canonical Pi-desk config", async (t) => {
  const path = setup(t);
  const timeouts = { ...DEFAULT_SUPERVISOR_TIMEOUTS, toolNoProgressMs: 300000 };
  await writeSupervisorTimeouts(timeouts);
  const testMode = await writeSupervisorTestSettings({ mode: "standin", intervention: "steer" });
  const stored = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(stored.supervisor.timeouts, timeouts);
  assert.deepEqual(stored.supervisor.test, testMode);
  assert.deepEqual(getSupervisorTimeoutsSync(), timeouts);
  assert.equal(getSupervisorTimeoutsForTestSync().toolNoProgressMs, 5000);
  assert.equal(getWorkWatchMinTickMsSync(), 1000);
});
test("test overlay never mutates the saved timeout values", () => {
  const saved = { ...DEFAULT_SUPERVISOR_TIMEOUTS, blockedWaitMs: 300000 };
  assert.deepEqual(overlaySupervisorTimeoutsForTest(saved, "off"), saved);
  assert.equal(overlaySupervisorTimeoutsForTest(saved, "judge", 12000).blockedWaitMs, 12000);
  assert.equal(saved.blockedWaitMs, 300000);
});
test("the evaluator escalation budget defaults to 38 and stays bounded", () => {
  assert.equal(DEFAULT_SUPERVISOR_LIMITS.maxAttempts, 38,
    "the shipped budget is 38 escalations: a local server spends minutes on one evaluator inspection, so "
    + "the old 8 were spent by the clock on a worker that stayed stuck for hours");
  assert.equal(getSupervisorLimitsSync().maxAttempts, 38, "a machine with no saved number gets the default");
  for (const value of [{ maxAttempts: 0 }, { maxAttempts: -1 }, { maxAttempts: 1.5 }, { maxAttempts: 1001 },
    { maxAttempts: "38" }, null]) {
    assert.equal(isSupervisorLimits(value), false, JSON.stringify(value));
  }
  // An empty body is a no-op partial, the same shape the thresholds guard accepts for one control.
  assert.equal(isSupervisorLimits({}), true);
  for (const value of [{ maxAttempts: 1 }, { maxAttempts: 38 }, { maxAttempts: 1000 }]) {
    assert.equal(isSupervisorLimits(value), true, JSON.stringify(value));
  }
});

test("the limits record writes beside the timeouts and rewrites neither of them", async (t) => {
  const path = setup(t);
  const saved = await writeSupervisorLimits({ maxAttempts: 120 });
  assert.deepEqual(saved, { maxAttempts: 120 });
  assert.deepEqual(getSupervisorLimitsSync(), { maxAttempts: 120 });
  // The two records share the supervisor section: the limits write keeps the reader's thresholds, and
  // a thresholds write keeps the limits. One panel, two writes, neither clobbers the other.
  const timeouts = await writeSupervisorTimeouts({ blockedWaitMs: 45_000 });
  assert.equal(timeouts.blockedWaitMs, 45_000);
  assert.equal(getSupervisorLimitsSync().maxAttempts, 120, "the thresholds write kept the saved budget");
  await writeSupervisorLimits({ maxAttempts: 38 });
  assert.equal(getSupervisorTimeoutsSync().blockedWaitMs, 45_000, "the limits write kept the saved thresholds");
  const config = readPiDeskConfigSync(path);
  assert.equal(config.supervisor.limits.maxAttempts, 38);
  assert.equal(config.supervisor.timeouts.blockedWaitMs, 45_000);
});

test("Pi-native settings.json is not mirrored into pi-desk-conf.json; the migration marker is written", (t) => {
  const path = setup(t);
  const agentDir = join(path.slice(0,path.lastIndexOf("/")), "agent");
  mkdirSync(agentDir, { recursive: true });
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => { if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous; });
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ supervisorTimeouts: { toolNoProgressMs: 1234 } }));
  // Commit 543b0723 ("Keep Pi-native settings out of Pi-desk config") retired the
  // native-settings import: Pi's settings.json is Pi's store and is never mirrored
  // (pinned by lib/global-settings-file.test.mjs). The old shape imported the
  // native supervisorTimeouts; this test asserted it and went red with the design.
  assert.equal(getSupervisorTimeoutsSync().toolNoProgressMs, DEFAULT_SUPERVISOR_TIMEOUTS.toolNoProgressMs,
    "the native file's supervisorTimeouts stay in Pi's own settings.json: the app reads source defaults");
  assert.equal(readPiDeskConfigSync(path).supervisor, undefined,
    "no supervisor section is synthesized from the native file");
  assert.equal(existsSync(join(agentDir, "pi-desk", "config-migrations.json")), true,
    "the store-merge migration marker is written once");
});
