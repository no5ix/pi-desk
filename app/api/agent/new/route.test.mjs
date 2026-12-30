import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const agentDir = mkdtempSync(join(tmpdir(), "pi-web-new-session-route-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { POST } = await jiti.import("./route.ts");
const { setRuntimeRequestHandlerForTests } = await jiti.import("@/lib/runtime-client.ts");

test.after(() => {
  setRuntimeRequestHandlerForTests(null);
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  rmSync(agentDir, { recursive: true, force: true });
});

function post(body) {
  return POST(new Request("http://localhost/api/agent/new", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
}

function runtimeHandler(calls, sessionId) {
  return async (method, params) => {
    calls.push({ method, params });
    if (method === "session.reserve") {
      return { sessionId, sessionFile: join(agentDir, "sessions", "reserved.jsonl"), cwd: params.cwd };
    }
    if (method === "session.start") {
      return { sessionId, sessionFile: null, cwd: params.cwd };
    }
    if (method === "session.command") {
      if (params.command.type === "get_state") {
        return { model: { id: "model-1", provider: "provider-1" }, thinkingLevel: "medium" };
      }
      return { accepted: true };
    }
    throw new Error(`unexpected runtime method: ${method}`);
  };
}

test("ensure_session mints an id without warming MCP or waiting for state", async (t) => {
  const calls = [];
  setRuntimeRequestHandlerForTests(runtimeHandler(calls, "session-ensure"));
  t.after(() => setRuntimeRequestHandlerForTests(null));

  const response = await post({ cwd: agentDir, type: "ensure_session" });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.sessionId, "session-ensure");
  assert.equal(body.model, null);
  assert.ok(calls.some((call) => call.method === "session.reserve"),
    "ensure_session reserves the durable session file");
  assert.equal(calls.some((call) => call.method === "session.start"), false,
    "an id-only request must not start a full AgentSession");
  assert.equal(calls.some((call) => call.method === "session.command"), false,
    "an id-only request must not wait for extension-bound state");
});

test("a real first prompt is admitted before its selected state is read", async (t) => {
  const calls = [];
  setRuntimeRequestHandlerForTests(runtimeHandler(calls, "session-prompt"));
  t.after(() => setRuntimeRequestHandlerForTests(null));

  const response = await post({ cwd: agentDir, type: "prompt", message: "hello" });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.sessionId, "session-prompt");
  assert.equal(body.model.modelId, "model-1");
  const start = calls.find((call) => call.method === "session.start");
  assert.equal(start?.params.options.warmMcp, true);
  assert.deepEqual(calls.filter((call) => call.method === "session.command")
    .map((call) => call.params.command.type), ["prompt", "get_state"]);
});

test("the optional state read starts without waiting for prompt admission", async (t) => {
  const calls = [];
  let releasePrompt;
  let markPromptStarted;
  const promptStarted = new Promise((resolve) => { markPromptStarted = resolve; });
  const promptResult = new Promise((resolve) => { releasePrompt = resolve; });
  setRuntimeRequestHandlerForTests(async (method, params) => {
    calls.push({ method, params });
    if (method === "session.start") {
      return { sessionId: "session-concurrent", sessionFile: null, cwd: params.cwd };
    }
    if (method === "session.command" && params.command.type === "prompt") {
      markPromptStarted();
      return promptResult;
    }
    if (method === "session.command" && params.command.type === "get_state") {
      return { model: { id: "model-1", provider: "provider-1" }, thinkingLevel: "medium" };
    }
    throw new Error("unexpected runtime method: " + method);
  });
  t.after(() => {
    releasePrompt?.({ accepted: true });
    setRuntimeRequestHandlerForTests(null);
  });

  const responsePromise = post({ cwd: agentDir, type: "prompt", message: "hello" });
  await promptStarted;
  assert.deepEqual(calls.filter((call) => call.method === "session.command")
    .map((call) => call.params.command.type), ["prompt", "get_state"],
  "the state read must not be queued behind the prompt's admission");
  releasePrompt({ accepted: true });
  const response = await responsePromise;
  assert.equal(response.status, 200);
});
