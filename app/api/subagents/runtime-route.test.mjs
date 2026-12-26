import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { GET, POST } = await jiti.import("./[id]/route.ts");

const id = "subagent-route-test";
const context = { params: Promise.resolve({ id }) };

function request(body) {
  return new Request(`http://localhost/api/subagents/${id}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function installRunningSubagent(t) {
  // The route speaks to the runtime now, so the fake is the runtime seam, not
  // the in-process session registry: the handler answers subagent.* calls.
  const previousHandler = globalThis.__piRuntimeRequestHandler;
  let running = true;
  const steered = [];
  let aborts = 0;
  const run = () => ({ status: running ? "running" : "completed", profile: "Explore" });
  globalThis.__piRuntimeRequestHandler = async (method, params) => {
    if (method === "subagent.get") return params.sessionId === id ? run() : null;
    if (method === "subagent.steer") {
      if (!running) throw new Error("Subagent is not running");
      steered.push(String(params.message).trim());
      return run();
    }
    if (method === "subagent.abort") {
      if (!running) throw new Error("Subagent is not running");
      aborts += 1;
      running = false;
      return run();
    }
    throw new Error(`unexpected runtime method ${method}`);
  };
  t.after(() => {
    if (previousHandler === undefined) delete globalThis.__piRuntimeRequestHandler;
    else globalThis.__piRuntimeRequestHandler = previousHandler;
  });
  return {
    steered,
    get aborts() { return aborts; },
    stop() { running = false; },
  };
}

test("subagent route reads live state and accepts steer and abort actions", async (t) => {
  const state = installRunningSubagent(t);

  const getResponse = await GET(new Request(`http://localhost/api/subagents/${id}`), context);
  const getBody = await getResponse.json();
  assert.equal(getResponse.status, 200);
  assert.equal(getBody.run.status, "running");
  assert.equal(getBody.run.profile, "Explore");

  const steerResponse = await POST(request({ action: "steer", message: "  focus on tests  " }), context);
  assert.equal(steerResponse.status, 200);
  assert.deepEqual(state.steered, ["focus on tests"]);

  const abortResponse = await POST(request({ action: "abort" }), context);
  assert.equal(abortResponse.status, 200);
  assert.equal(state.aborts, 1);
});

test("subagent route validates actions and rejects commands after completion", async (t) => {
  const state = installRunningSubagent(t);

  let response = await POST(request({ action: "steer", message: "  " }), context);
  assert.equal(response.status, 400);
  response = await POST(request({ action: "unknown" }), context);
  assert.equal(response.status, 400);

  state.stop();
  response = await POST(request({ action: "abort" }), context);
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /not running/);
});

test("subagent GET returns 404 for an unknown session", async (t) => {
  const previousHandler = globalThis.__piRuntimeRequestHandler;
  globalThis.__piRuntimeRequestHandler = async (method) => {
    if (method === "subagent.get") return null;
    throw new Error(`unexpected runtime method ${method}`);
  };
  t.after(() => {
    if (previousHandler === undefined) delete globalThis.__piRuntimeRequestHandler;
    else globalThis.__piRuntimeRequestHandler = previousHandler;
  });

  const missingId = `missing-subagent-${Date.now()}`;
  const response = await GET(
    new Request(`http://localhost/api/subagents/${missingId}`),
    { params: Promise.resolve({ id: missingId }) },
  );
  assert.equal(response.status, 404);
});
