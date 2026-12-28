import test from "node:test";
import assert from "node:assert/strict";
import { boundedTextItems, createSessionHistoryTool, createSessionHistoryToolExtension, SESSION_HISTORY_TOOL_NAME } from "./session-history-tool.ts";

test("internal history tool is read-only, ID-addressed, and has an incremental cursor contract", () => {
  const tool = createSessionHistoryTool("worker-session-1");
  assert.equal(tool.name, SESSION_HISTORY_TOOL_NAME);
  assert.match(tool.description, /active branch/);
  assert.match(tool.description, /only its bound session/);
  assert.match(tool.description, /no filesystem paths/);
  assert.ok(tool.parameters.properties.session_id);
  assert.ok(tool.parameters.properties.known_branch_version);
  assert.ok(tool.parameters.properties.after_entry_id);
  assert.ok(tool.parameters.properties.pending_entry_id);
  assert.ok(tool.parameters.properties.pending_entry_offset);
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
  assert.equal(result.firstOmittedId, "m2", "the cursor must resume inside the partially returned entry");
  assert.equal(result.firstOmittedChars, result.items[1].text.length - " […] [context truncated]".length);
  assert.equal(result.items.reduce((sum, item) => sum + item.text.length, 0), 30);
});

test("history tool refuses to read another session even when its ID is syntactically valid", async () => {
  let liveReads = 0;
  const tool = createSessionHistoryTool("worker-session-1", () => { liveReads += 1; return []; });
  const result = await tool.execute("test-call", { session_id: "another-session-2" });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /only authorized to read its owning worker session/);
  assert.equal(liveReads, 0, "authorization must happen before looking up another session");
});

test("history pages cap item count even when messages are individually tiny", () => {
  const items = Array.from({ length: 40 }, (_, index) => ({ id: `m${index}`, text: "x" }));
  const result = boundedTextItems(items, 10_000);
  assert.equal(result.items.length, 32);
  assert.equal(result.truncated, true);
  assert.equal(result.firstOmittedId, "m32");
  assert.equal(result.firstOmittedChars, 0);
});

test("history tool rejects path-like session identifiers before resolving a file", async () => {
  const tool = createSessionHistoryTool("worker-session-1");
  const result = await tool.execute("test-call", { session_id: "../private/session.jsonl" });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Invalid session ID/);
});

test("a long history entry can be resumed at its exact character offset", () => {
  const original = "x".repeat(100);
  const firstPage = boundedTextItems([{ id: "m1", text: original }], 40);
  assert.equal(firstPage.truncated, true);
  assert.equal(firstPage.firstOmittedId, "m1");
  const offset = firstPage.firstOmittedChars;
  const secondPage = boundedTextItems([{ id: "m1", text: original.slice(offset) }], 40);
  assert.equal(secondPage.items[0].text.replace(" […] [context truncated]", "").length, 16);
  assert.ok(offset + secondPage.firstOmittedChars > offset);
});

test("history cursor resumes inside the pending message without repeating or skipping it", async () => {
  const { getSessionHistoryDelta, retrieveActiveSessionHistory } = await import("./session-history-retrieval.ts");
  const entries = [
    { type: "message", id: "u1", message: { role: "user", content: "A".repeat(100) } },
    { type: "message", id: "a1", message: { role: "assistant", content: "ok" } },
    { type: "message", id: "u2", message: { role: "user", content: "follow-up" } },
  ];
  const snapshot = retrieveActiveSessionHistory(entries);
  const firstOffset = 40;
  const delta = getSessionHistoryDelta(snapshot, {
    branchVersion: snapshot.branchVersion,
    afterEntryId: null,
    pendingEntryId: "u1",
    pendingEntryOffset: firstOffset,
  });
  assert.equal(delta.reset, false);
  assert.equal(delta.messages[0].id, "u1");
  assert.equal(delta.messages[0].text, "A".repeat(100 - firstOffset));
  assert.equal(delta.messages[1].id, "u2");
});

test("history page boundaries do not split UTF-16 surrogate pairs", () => {
  const original = "a".repeat(15) + "😀" + "b".repeat(40);
  const page = boundedTextItems([{ id: "emoji", text: original }], 40);
  const returned = page.items[0].text.replace(" […] [context truncated]", "");
  assert.equal(returned, "a".repeat(15));
  assert.equal(page.firstOmittedChars, 15);
  assert.equal(original.slice(page.firstOmittedChars).startsWith("😀"), true);
});


test("session history extension registers a tool bound to the owning session", async () => {
  const extension = createSessionHistoryToolExtension("worker-session-2", () => []);
  assert.equal(extension.name, "pi-desk-session-history");
  assert.equal(extension.hidden, true);
  const registered = [];
  extension.factory({ registerTool: (tool) => registered.push(tool) });
  assert.equal(registered.length, 1);
  assert.equal(registered[0].name, SESSION_HISTORY_TOOL_NAME);
  const result = await registered[0].execute("test-call", { session_id: "other-session-3" });
  assert.equal(result.isError, true, "the tool must remain scoped to its bound session");
});
