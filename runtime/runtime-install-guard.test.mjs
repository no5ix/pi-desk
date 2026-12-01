// What a runtime does the moment its install tree is replaced under it.
//
// The measured outage: `npm ci` in a live checkout. The runtime outlives the server by design, npm
// deletes the dependencies it loads lazily, `/health` - an in-memory answer - keeps saying `ok`, and
// the first sign of trouble is a session dying on a lazy `import()` of a path that moved.
//
// The answer is **not** to stop the runtime. It is the user's daemon: it serves their agents, and
// they run `npm ci` constantly. So the drift is a report, never a gate and never an exit: `/health`
// and `/status` say `degraded` and name the user's own restart command, and every call this process
// can serve from the tree it booted from - reads *and* prompts - keeps being served. The old rule
// (refuse mutating calls, exit on the second sighting) killed a daemon serving six agents over a
// rewrite that changed nothing.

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
  hash: "a".repeat(64),
  appVersion: "0.15.0",
};

const DRIFT = "npm rewrote node_modules/.package-lock.json (inode 111 → 222) with different content: an install changed the tree under this runtime. It keeps serving the tree it booted from; `npm run dev:stop` moves it to the new tree.";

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

test("drift is a report, not a gate: an install leaves the runtime serving its agents", async () => {
  // The user's rule, pinned at the wire boundary: an install moved the tree, and the calls that keep
  // their agents running are answered. `runtime_shutting_down` belongs to a shutdown, not to an install.
  const runtime = await startRuntimeHost({ installStamp: STAMP });
  try {
    const sessions = await runtime.call("sessions.list", { includeTransient: false });
    assert.ok(Array.isArray(sessions), "reads are answered");

    runtime.host.setInstallDrift(DRIFT);

    const renamed = await runtime.call("session.rename", { sessionId: "00000000-0000-4000-8000-000000000000", name: "kept running" });
    assert.equal(renamed, false, "the call ran: an unknown id answers `false`, it is not a refusal");
    assert.equal(runtime.host.isShuttingDown, false, "an install is not a shutdown");

    // Reads keep answering, and `/info` stays open, so the supervisor's probe and the page's reads
    // are never blocked by a report.
    assert.ok(Array.isArray(await runtime.call("sessions.list", { includeTransient: false })));
    const info = await runtime.call("info");
    assert.equal(info.cwd, process.cwd());

    // The report itself is what the user sees, and it names their own command.
    const health = await runtime.call("health");
    assert.equal(health.installDrift, DRIFT);
    assert.match(health.installDrift, /keeps serving the tree it booted from/);
    assert.match(health.installDrift, /npm run dev:stop/);
    assert.equal((await runtime.call("status")).health, "degraded", "the status says so too, without the process leaving");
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
