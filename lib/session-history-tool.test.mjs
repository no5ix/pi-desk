import test from "node:test";
import assert from "node:assert/strict";
import { createSessionHistoryTool, SESSION_HISTORY_TOOL_NAME } from "./session-history-tool.ts";

test("internal history tool is read-only, ID-addressed, and has an incremental cursor contract", () => {
  const tool = createSessionHistoryTool("worker-session-1");
  assert.equal(tool.name, SESSION_HISTORY_TOOL_NAME);
  assert.match(tool.description, /active branch/);
  assert.match(tool.description, /never file paths/);
  assert.ok(tool.parameters.properties.session_id);
  assert.ok(tool.parameters.properties.known_branch_version);
  assert.ok(tool.parameters.properties.after_entry_id);
  assert.equal("file_path" in tool.parameters.properties, false);
});
