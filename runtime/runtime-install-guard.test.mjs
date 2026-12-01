// What a runtime does the moment its install tree is replaced under it.
//
// The measured outage: `npm ci` in a live checkout. The runtime keeps running (by design, so a web
// restart never interrupts an agent), npm deletes the dependencies it loads lazily, `/health` - an
// in-memory answer - keeps saying `ok`, and the first sign of trouble is a session dying on a lazy
// `import()` of a file that is gone. A runtime in that state is worse than a dead one, because the
// web client stays `connected` to it and no reconnect ever happens.
//
// So the drift is not a silent exit. The first sighting marks the host: reads stay open (what this
// process already compiled works, and a page must be able to read the conversation that is ending),
// mutating calls are refused *by name*, and `/health` and `/status` say what is happening. The
// second sighting ends the process, which the entry point's own stop path performs.

import test from "node:test";
import assert from "node:assert/strict";

import { startRuntimeHost } from "./host-harness.mjs";

const STAMP = {
  cwd: "/checkout",
  receiptPath: "/checkout/node_modules/.package-lock.json",
  present: true,
  ino: 111,
  size: 4096,
  mtimeMs: 1_700_000_000_000,
  appVersion: "0.15.0",
};

const DRIFT = "npm rewrote node_modules/.package-lock.json (inode 111 → 222): an install ran under this runtime, so its dependencies are not the ones it loaded.";

test("/health carries the install fingerprint the process booted from", async () => {
  const runtime = await startRuntimeHost({ installStamp: STAMP });
  try {
    const health = await runtime.call("health");
    assert.deepEqual(health.installStamp, STAMP, "a supervisor can prove the runtime matches this checkout's tree");
    assert.equal(health.installDrift, undefined, "a fresh runtime reports no drift");
    const status = await runtime.call("status");
    assert.equal(status.health, "ok");
    assert.deepEqual(status.installStamp, STAMP);
  } finally {
    await runtime.stop();
  }
});

test("drift is reported in the runtime's own words, on health and on status", async () => {
  const runtime = await startRuntimeHost({ installStamp: STAMP });
  try {
    runtime.host.setInstallDrift(DRIFT);
    const health = await runtime.call("health");
    assert.equal(health.installDrift, DRIFT);
    const status = await runtime.call("status");
    assert.equal(status.health, "degraded", "the status the debug panel and the supervisor read stops saying 'ok'");
    assert.equal(status.installDrift, DRIFT);
    // The first reason wins: the guard reports every sighting, and the UI must not flicker.
    runtime.host.setInstallDrift("a later sighting");
    assert.equal((await runtime.call("health")).installDrift, DRIFT);
  } finally {
    await runtime.stop();
  }
});

test("drift refuses the calls that would load code from a tree that is gone, and keeps the reads", async () => {
  const runtime = await startRuntimeHost({ installStamp: STAMP });
  try {
    // Reads first: what this process compiled keeps working, and a page that is showing a
    // conversation must be able to finish reading it.
    const sessions = await runtime.call("sessions.list", { includeTransient: false });
    assert.ok(Array.isArray(sessions), "reads are answered while the runtime is winding down");

    runtime.host.setInstallDrift(DRIFT);

    const refused = await runtime.call("session.start", { cwd: process.cwd(), message: "hi" }).catch((error) => error);
    assert.ok(refused, "a mutating call is refused, not queued");
    assert.match(refused.message, /npm rewrote node_modules/, `the refusal names the cause: ${refused.message}`);
    assert.equal(refused.info.code, "runtime_shutting_down", "the web route already answers this code in words");
    assert.equal(refused.info.data.installDrift, true, "the route can tell a replaced install from a plain shutdown");

    // After the refusal, the reads still answer: the gate is about new work, not about going dark.
    assert.ok(Array.isArray(await runtime.call("sessions.list", { includeTransient: false })));
    // And a shutdown is still answered, so the supervisor's graceful stop is never blocked by the gate.
    const info = await runtime.call("info");
    assert.equal(info.cwd, process.cwd());
  } finally {
    await runtime.stop();
  }
});

test("a runtime with no fingerprint says so, and is never treated as stale", async () => {
  // A runtime started by an older build writes no stamp. `unknown` must never be read as `stale`:
  // refusing to adopt a working runtime is how a healthy checkout gets wedged.
  const runtime = await startRuntimeHost();
  try {
    const health = await runtime.call("health");
    assert.equal(health.installStamp, undefined);
    assert.equal(health.installDrift, undefined);
  } finally {
    await runtime.stop();
  }
});
