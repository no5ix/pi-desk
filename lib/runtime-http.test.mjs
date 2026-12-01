import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

/**
 * What a runtime failure answers the browser.
 *
 * The web process is a client of the Pi SDK runtime, so "the process that owns the sessions is not
 * answering" is a normal, recurring state - a runtime that stopped, a runtime whose socket belongs to
 * another checkout, a protocol the two builds do not share. It used to arrive as a bare `HTTP 500`
 * with the reason only in the server log, and the composer printed `HTTP 500` while the runtime's
 * own sentence sat in the response body. These checks pin the opposite: a status that means *not
 * ready*, and the runtime's words in the body.
 */
const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const { runtimeHttpFailure, runtimeFailureResponse, isRuntimeOutage } = await jiti.import("./runtime-http.ts");
const { RuntimeClientError } = await jiti.import("./runtime-client.ts");

function failure(code, message = `the runtime said ${code}`) {
  return runtimeHttpFailure(new RuntimeClientError(message, code));
}

test("an outage is a status that means the server side is not ready", () => {
  for (const code of ["runtime_unavailable", "runtime_disconnecting", "runtime_shutting_down", "unauthorized", "protocol_mismatch"]) {
    const result = failure(code);
    assert.equal(result.status, 503, `${code} is an outage, and 503 says so`);
    assert.equal(result.body.runtime, true, "a client can tell this is the runtime's news");
    assert.equal(result.body.error, `the runtime said ${code}`, "the runtime's sentence travels");
    assert.equal(result.body.reason, result.body.error, "the background-task card reads `reason`");
  }
  // A refusal is the runtime's answer, not the app's: the client is told to fix the pairing, and a
  // 401 would read as "your credentials are wrong" to anything between the browser and the app.
  assert.equal(failure("unauthorized").body.code, "runtime_unauthorized");
  assert.equal(failure("timeout").status, 504);
  assert.equal(failure("session_not_found").status, 404);
  assert.equal(failure("bad_request").status, 400);
  assert.equal(failure("payload_too_large").status, 413);
});

test("a code this app has not seen is still an outage-shaped answer, never a bare 500", () => {
  const result = failure("some_future_code");
  assert.equal(result.status, 503);
  assert.equal(result.body.code, "some_future_code", "the name is carried through untouched");
});

test("a failure of the route's own is left to the route", () => {
  assert.equal(runtimeHttpFailure(new Error("the body was not shaped right")), null);
  assert.equal(runtimeHttpFailure(null), null);
  assert.equal(runtimeFailureResponse(new Error("not the runtime's fault")), null, "the route keeps its existing 500");
});

test("the outage helper answers with the runtime's sentence", async () => {
  const response = runtimeFailureResponse(
    new RuntimeClientError("The Pi SDK runtime is not running. Start it with `npm run dev`.", "runtime_unavailable"),
    "the runtime did not answer",
    { tasks: [] },
  );
  assert.equal(response.status, 503);
  const body = await response.json();
  assert.match(body.error, /npm run dev/);
  assert.deepEqual(body.tasks, [], "extra fields the page needs are merged in");
  assert.equal(body.code, "runtime_unavailable");
});

test("an outage is recognizable, so a route can degrade instead of failing", () => {
  assert.equal(isRuntimeOutage(new RuntimeClientError("no runtime", "runtime_unavailable")), true);
  assert.equal(isRuntimeOutage(new RuntimeClientError("no token", "unauthorized")), true);
  assert.equal(isRuntimeOutage(new RuntimeClientError("nope", "session_not_found")), false);
  assert.equal(isRuntimeOutage(new Error("boom")), false);
});
