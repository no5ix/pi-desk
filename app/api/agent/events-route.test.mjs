import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("./[id]/events/route.ts", import.meta.url), "utf8");

test("opening a session with a deleted cwd does not start a Pi runtime", () => {
  const guard = source.indexOf("if (!isSessionCwdAvailable(sessionCwd))");
  const start = source.indexOf("startRpcSession(id, filePath, undefined)");
  assert.ok(guard >= 0, "the missing-cwd guard exists");
  assert.ok(start > guard, "runtime startup happens only after the cwd guard");
  assert.match(source, /readSessionHeader\(filePath\)\?\.cwd/);
  assert.match(source, /type: "startup_error"/);
  assert.ok(source.includes("\"Content-Type\": \"text/event-stream\""));
});

test("an already-live session keeps its event stream even if its cwd was later removed", () => {
  const live = source.indexOf("if (session?.isAlive())");
  const guard = source.indexOf("if (!isSessionCwdAvailable(sessionCwd))");
  assert.ok(live >= 0 && live < guard, "the existing-runtime fast path precedes the missing-cwd guard");
});
