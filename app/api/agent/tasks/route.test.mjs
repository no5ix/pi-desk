import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

/**
 * The Tasks page's read, at the edge.
 *
 * Two shapes are pinned here, both of which the page learned about the hard way:
 *
 *   - **The payload is a list.** `getRpcTaskSnapshots()` is `async`. Answering with the promise put
 *     `{}` where the list belongs (`JSON.stringify` of a promise has no own properties), and the
 *     page's `snapshots.map` threw and took the whole Tasks view down.
 *   - **A runtime outage is answered, not thrown.** The runtime owns the live sessions, so "the
 *     runtime is not reachable" is the honest news: a status that means *not ready*, the runtime's
 *     sentence in the body, and an empty list so the page can render the notice.
 */
const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const { GET } = await jiti.import("./route.ts");
const { setRuntimeRequestHandlerForTests, RuntimeClientError } = await jiti.import("@/lib/runtime-client.ts");

async function readTasks() {
  const response = await GET();
  return { status: response.status, body: await response.json() };
}

test("the task read answers a list, never a promise", async () => {
  setRuntimeRequestHandlerForTests(async (method) => {
    if (method !== "tasks.snapshots") throw new Error(`the task read asks for nothing else, got ${String(method)}`);
    return [{ sessionId: "s-1", running: null, waiting: [], lastRun: { outcome: { status: "ok" } } }];
  });
  try {
    const { status, body } = await readTasks();
    assert.equal(status, 200);
    assert.ok(Array.isArray(body.tasks), "`tasks` is a list: `snapshots.map` must be a function");
    assert.equal(body.tasks[0].sessionId, "s-1");
    assert.equal(typeof body.now, "number");
  } finally {
    setRuntimeRequestHandlerForTests(null);
  }
});

test("a host that hands back a non-list is not handed to the page", async () => {
  // The seam stands in for a runtime: a method that answers an object is the shape one route used
  // to produce by forgetting `await`, and the page must still get a list.
  setRuntimeRequestHandlerForTests(async () => ({ not: "a list" }));
  try {
    const { status, body } = await readTasks();
    assert.equal(status, 200);
    assert.deepEqual(body.tasks, []);
  } finally {
    setRuntimeRequestHandlerForTests(null);
  }
});

test("a runtime outage names itself, with an empty list beside it", async () => {
  setRuntimeRequestHandlerForTests(async () => {
    throw new RuntimeClientError("the runtime token is missing or wrong", "unauthorized");
  });
  try {
    const { status, body } = await readTasks();
    assert.equal(status, 503, "an outage is the server side not being ready, not a broken route");
    assert.equal(body.code, "runtime_unauthorized");
    assert.match(body.error, /token is missing or wrong/);
    assert.deepEqual(body.tasks, [], "the page renders its notice over a list, not over undefined");
  } finally {
    setRuntimeRequestHandlerForTests(null);
  }
});

test("a failure that is the route's own stays a 500", async () => {
  setRuntimeRequestHandlerForTests(async () => {
    throw new Error("something in this process broke");
  });
  try {
    const { status, body } = await readTasks();
    assert.equal(status, 500);
    assert.match(body.error, /something in this process broke/);
    assert.deepEqual(body.tasks, []);
  } finally {
    setRuntimeRequestHandlerForTests(null);
  }
});
