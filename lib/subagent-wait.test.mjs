import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { createSubagentExtension } = await createJiti(import.meta.url).import("./subagent-extension.ts");

function deferred() {
  let resolve;
  const promise = new Promise((yes) => { resolve = yes; });
  return { promise, resolve };
}

function run(overrides = {}) {
  return {
    sessionId: "child-wait",
    sessionPath: "/tmp/child-wait.jsonl",
    parentSessionId: "parent-wait",
    parentToolCallId: "call",
    profile: "explore",
    description: "Inspect",
    task: "Inspect",
    status: "running",
    createdAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

async function toolsFor(runtime) {
  const tools = new Map();
  const profiles = [{
    name: "general-purpose",
    displayName: "General purpose",
    description: "General",
    tools: [],
    loadSkills: false,
    loadExtensions: false,
    promptMode: "append",
    inheritContext: false,
    enabled: true,
    scope: "global",
  }];
  await createSubagentExtension(runtime, () => profiles).factory({
    registerTool(tool) { tools.set(tool.name, tool); },
  });
  return tools;
}

async function flush() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

test("new and resumed Agent calls always return immediately while the child keeps running", async () => {
  for (const resume of [false, true]) {
    const completion = deferred();
    const notifications = [];
    let request;
    const tools = await toolsFor({
      async start(value) { request = value; return { run: run({ status: "queued" }), completion: completion.promise }; },
      async resume(value) { request = value; return { run: run({ status: "queued" }), completion: completion.promise }; },
      async get() { return null; },
      async steer() {},
      async notifyParent(value) { notifications.push(value); },
    });
    const result = await tools.get("Agent").execute("call", {
      prompt: "Inspect",
      description: "Inspect",
      ...(resume ? { resume: "child-wait" } : {}),
    });
    assert.match(result.content[0].text, /started asynchronously/);
    assert.equal(result.details.status, "queued");
    assert.equal(result.details.sessionId, "child-wait");
    if (resume) assert.equal(request.sessionId, "child-wait");
    else assert.equal("sessionId" in request, false, "new session IDs are assigned by the runtime");
    assert.equal("runInBackground" in request, false);
    assert.equal("run_in_background" in tools.get("Agent").parameters.properties, false);
    assert.equal("wait_timeout" in tools.get("Agent").parameters.properties, false);
    assert.deepEqual(notifications, []);

    completion.resolve(run({ status: "completed", result: "done", completedAt: "2026-01-01T00:01:00Z" }));
    await flush();
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].result, "done");
  }
});

test("get_subagent_result performs one status lookup and never waits or polls", async () => {
  let reads = 0;
  const tools = await toolsFor({
    async get() { reads++; return run({ status: "running" }); },
    markResultConsumed() { assert.fail("an active result must not be consumed"); },
  });
  const schema = tools.get("get_subagent_result").parameters.properties;
  assert.equal("wait" in schema, false);
  assert.equal("wait_timeout" in schema, false);

  const result = await tools.get("get_subagent_result").execute("call", { agent_id: "child-wait" });
  assert.equal(result.details.status, "running");
  assert.equal(reads, 1);
});

test("collecting a completed result consumes it without any wait option", async () => {
  const completed = run({ status: "completed", result: "done", completedAt: "2026-01-01T00:01:00Z" });
  const consumed = [];
  const tools = await toolsFor({
    async get() { return completed; },
    markResultConsumed(value) { consumed.push(value); },
  });
  const result = await tools.get("get_subagent_result").execute("call", { agent_id: "child-wait" });
  assert.match(result.content[0].text, /Subagent child-wait completed/);
  assert.match(result.content[0].text, /done/);
  assert.deepEqual(consumed, [completed]);
});
