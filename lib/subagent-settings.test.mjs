import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readSubagentSettings, writeBuiltInSubagentsEnabled, writeDisabledBuiltInSubagent, writeSubagentMaxConcurrent } from "./subagent-settings.ts";

test("subagent preferences share the central Pi-desk configuration", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-desk-subagents-"));
  const path = join(root, "pi-desk-conf.json");
  const previous = process.env.PI_DESK_CONFIG_PATH;
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_DESK_CONFIG_PATH = path;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  t.after(() => {
    if (previous === undefined) delete process.env.PI_DESK_CONFIG_PATH; else process.env.PI_DESK_CONFIG_PATH = previous;
    if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousAgent;
    rmSync(root, { recursive: true, force: true });
  });
  assert.deepEqual(readSubagentSettings(), { builtInEnabled: false, disabledBuiltIns: ["background-task"], maxConcurrent: 10 }, "a fresh install starts with the background-task built-in switched off");
  writeBuiltInSubagentsEnabled(true);
  writeDisabledBuiltInSubagent("explore", true);
  writeSubagentMaxConcurrent(4);
  assert.deepEqual(readSubagentSettings(), { builtInEnabled: true, disabledBuiltIns: ["background-task", "explore"], maxConcurrent: 4 });
  const stored = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(stored.subagents, { builtInEnabled: true, disabledBuiltIns: ["background-task", "explore"], maxConcurrent: 4 });
});
test("the default-disabled built-in can be switched on, and the choice is the whole truth from then on", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-desk-subagents-default-off-"));
  const path = join(root, "pi-desk-conf.json");
  const previous = process.env.PI_DESK_CONFIG_PATH;
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_DESK_CONFIG_PATH = path;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  t.after(() => {
    if (previous === undefined) delete process.env.PI_DESK_CONFIG_PATH; else process.env.PI_DESK_CONFIG_PATH = previous;
    if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousAgent;
    rmSync(root, { recursive: true, force: true });
  });
  assert.deepEqual(readSubagentSettings().disabledBuiltIns, ["background-task"]);
  writeDisabledBuiltInSubagent("background-task", false);
  assert.deepEqual(readSubagentSettings().disabledBuiltIns, [], "the user's enable survives the default seed");
  writeDisabledBuiltInSubagent("background-task", true);
  assert.deepEqual(readSubagentSettings().disabledBuiltIns, ["background-task"]);
});
test("invalid subagent concurrency is rejected", () => {
  assert.throws(() => writeSubagentMaxConcurrent(0), /between 1 and 32/);
});
