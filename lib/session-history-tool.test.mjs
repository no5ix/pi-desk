import test from "node:test";
import assert from "node:assert/strict";
import { boundedTextItems, createSessionHistoryTool, SESSION_HISTORY_TOOL_NAME } from "./session-history-tool.ts";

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

test("bounded history pagination never advances past an omitted entry", () => {
  const result = boundedTextItems([
    { id: "m1", text: "one" },
    { id: "m2", text: "x".repeat(100) },
    { id: "m3", text: "later" },
  ], 30);
  assert.equal(result.truncated, true);
  assert.equal(result.items[0].id, "m1");
  assert.equal(result.items[1].id, "m2", "the partially returned item is represented");
  assert.equal(result.firstOmittedId, "m3", "the next cursor must remain before the first omitted entry");
});

test("history tool rejects path-like session identifiers before resolving a file", async () => {
  const tool = createSessionHistoryTool("worker-session-1");
  const result = await tool.execute("test-call", { session_id: "../private/session.jsonl" });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Invalid session ID/);
});
