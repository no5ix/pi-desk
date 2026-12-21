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
} from "./supervisor-settings.ts";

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
test("legacy Pi settings are imported once into pi-desk-conf.json", (t) => {
  const path = setup(t);
  const agentDir = join(path.slice(0,path.lastIndexOf("/")), "agent");
  mkdirSync(agentDir, { recursive: true });
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => { if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous; });
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ supervisorTimeouts: { toolNoProgressMs: 1234 } }));
  assert.equal(getSupervisorTimeoutsSync().toolNoProgressMs, 1234);
  assert.equal(existsSync(join(agentDir, "pi-desk", "config-migrations.json")), true);
});
