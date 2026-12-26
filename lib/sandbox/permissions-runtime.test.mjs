import test from "node:test";
import assert from "node:assert/strict";
import { restartRuntimeForStrictModeTransition } from "./permissions-runtime.mjs";

test("enabling strict mode restarts a runtime that may have started with sandboxing off", async () => {
  const calls = [];
  const result = await restartRuntimeForStrictModeTransition("off", "strict", {
    async stopRuntime(options) {
      calls.push(["stop", options.reason]);
      return { stopped: true };
    },
    async ensureRuntime() {
      calls.push(["start"]);
      return { started: true, record: { pid: 123 } };
    },
  }, { cwd: "/repo" });

  assert.equal(result.restarted, true);
  assert.deepEqual(calls, [
    ["stop", "per-session strict sandbox enabled"],
    ["start"],
  ]);
});

test("strict mode can start a runtime when no runtime was running", async () => {
  let started = false;
  const result = await restartRuntimeForStrictModeTransition("off", "strict", {
    async stopRuntime() {
      return { stopped: false, reason: "no runtime endpoint record for this project" };
    },
    async ensureRuntime() {
      started = true;
      return { started: true, record: { pid: 456 } };
    },
  });

  assert.equal(result.restarted, true);
  assert.equal(started, true);
});

test("saving other permission changes does not restart the runtime", async () => {
  let calls = 0;
  const lifecycle = {
    async stopRuntime() { calls++; return { stopped: true }; },
    async ensureRuntime() { calls++; return { started: true, record: { pid: 1 } }; },
  };

  assert.deepEqual(await restartRuntimeForStrictModeTransition("strict", "strict", lifecycle), { restarted: false });
  assert.deepEqual(await restartRuntimeForStrictModeTransition("strict", "off", lifecycle), { restarted: false });
  assert.equal(calls, 0);
});

test("a failed runtime stop refuses to continue with an old runtime", async () => {
  let started = false;
  await assert.rejects(
    restartRuntimeForStrictModeTransition("off", "strict", {
      async stopRuntime() { return { stopped: false, reason: "runtime shutdown request failed" }; },
      async ensureRuntime() { started = true; return { started: true, record: { pid: 1 } }; },
    }),
    /Could not stop the existing Pi runtime/,
  );
  assert.equal(started, false);
});

test("a failed runtime restart reports that strict permissions were saved but not activated", async () => {
  await assert.rejects(
    restartRuntimeForStrictModeTransition("off", "strict", {
      async stopRuntime() { return { stopped: true }; },
      async ensureRuntime() { return { started: false, startFailed: "child launcher failed" }; },
    }),
    /could not restart with its trusted child launcher/,
  );
});
