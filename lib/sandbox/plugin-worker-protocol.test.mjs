import test from "node:test";
import assert from "node:assert/strict";
import { validatePluginWorkerRequest, serializePluginTool } from "./plugin-worker-protocol.mjs";

test("accepts bounded initialization requests with absolute paths", () => {
  assert.deepEqual(validatePluginWorkerRequest({ id: "1", op: "plugins.init", cwd: "/repo", paths: ["/repo/.pi/extensions/a.js"], allowedRoots: ["/repo"], projectTrusted: true }), { ok: true });
  assert.equal(validatePluginWorkerRequest({ id: "1", op: "plugins.init", cwd: "/repo", paths: ["/repo/a.js"], allowedRoots: ["relative"], projectTrusted: true }).ok, false);
});
test("rejects relative paths, NULs, and oversized path lists", () => {
  assert.equal(validatePluginWorkerRequest({ id: "1", op: "plugins.init", cwd: "/repo", paths: ["relative.js"], allowedRoots: ["/repo"], projectTrusted: true }).ok, false);
  assert.equal(validatePluginWorkerRequest({ id: "1", op: "plugins.init", cwd: "/repo", paths: ["/repo/a\0b.js"], allowedRoots: ["/repo"], projectTrusted: true }).ok, false);
  assert.equal(validatePluginWorkerRequest({ id: "1", op: "plugins.init", cwd: "/repo", paths: Array(257).fill("/repo/a.js"), allowedRoots: ["/repo"], projectTrusted: true }).ok, false);
});
test("accepts tool calls and rejects malformed names and arguments", () => {
  assert.equal(validatePluginWorkerRequest({ id: "2", op: "plugins.call", tool: "ctx_execute", args: { command: "pwd" } }).ok, true);
  assert.equal(validatePluginWorkerRequest({ id: "2", op: "plugins.call", tool: "../escape", args: {} }).ok, false);
  assert.equal(validatePluginWorkerRequest({ id: "2", op: "plugins.call", tool: "tool", args: [] }).ok, false);
  assert.equal(validatePluginWorkerRequest({ id: "2", op: "plugins.call", kind: "shortcut", tool: "ctrl+shift+k", args: {} }).ok, true);
  assert.equal(validatePluginWorkerRequest({ id: "2", op: "plugins.call", kind: "shortcut", tool: "ctrl+shift+k/../../escape", args: {} }).ok, false);
  assert.equal(validatePluginWorkerRequest({ id: "2", op: "plugins.call", kind: "autocomplete", tool: "autocomplete", args: { method: "getSuggestions" } }).ok, true);
  assert.equal(validatePluginWorkerRequest({ id: "2", op: "plugins.call", kind: "unknown", tool: "tool", args: {} }).ok, false);
});
test("only allowlisted event names cross the worker boundary", () => {
  assert.equal(validatePluginWorkerRequest({ id: "3", op: "plugins.event", event: "agent_start", payload: {} }).ok, true);
  assert.equal(validatePluginWorkerRequest({ id: "3", op: "plugins.event", event: "arbitrary", payload: {} }).ok, false);
});
test("accepts a settings snapshot push and rejects malformed snapshots", () => {
  assert.equal(validatePluginWorkerRequest({ id: "4", op: "plugins.settings", settings: { codemode: { mode: "only" } } }).ok, true);
  assert.equal(validatePluginWorkerRequest({ id: "4", op: "plugins.settings", settings: [] }).ok, false);
  assert.equal(validatePluginWorkerRequest({ id: "4", op: "plugins.settings" }).ok, false);
  assert.equal(validatePluginWorkerRequest({ id: "4", op: "plugins.settings", settings: { big: "x".repeat(9 * 1024 * 1024) } }).ok, false);
});
test("serializes tool metadata without serializing executable functions", () => {
  const result = serializePluginTool({ definition: { name: "search", label: "Search", description: "Search files", parameters: { type: "object", properties: {} }, execute() {} } }, { path: "/repo/ext.js", scope: "project", origin: "top-level" });
  assert.equal(result.name, "search");
  assert.equal(JSON.stringify(result).includes("execute"), false);
  assert.equal(result.sourceInfo.scope, "project");
});

test("generic bus channels and custom UI calls are validated without plugin names", () => {
  assert.equal(validatePluginWorkerRequest({ id: "5", op: "plugins.bus", event: "vendor:changed:v1", payload: "text" }).ok, true);
  assert.equal(validatePluginWorkerRequest({ id: "5", op: "plugins.bus", event: "../escape", payload: {} }).ok, false);
  assert.equal(validatePluginWorkerRequest({ id: "5", op: "plugins.call", kind: "customUi", tool: "custom-abc", args: { action: "render", width: 80 } }).ok, true);
  assert.equal(validatePluginWorkerRequest({ id: "5", op: "plugins.call", kind: "customUi", tool: "../escape", args: {} }).ok, false);
});
