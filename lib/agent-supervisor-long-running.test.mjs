import assert from "node:assert/strict";
import test from "node:test";
import { buildSupervisorPrompt } from "./agent-supervisor.ts";
import { LongRunningCommandCollector } from "./long-running-command-collector.ts";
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
  assert.ok(p.includes("do NOT do command-pattern learning yet"));
});
