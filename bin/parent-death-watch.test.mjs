// The parent-death watch must not keep the process it armed from leaving.
//
// `process.exit()` runs the event loop to completion before `_exit`. The watch
// keeps an `fs.read(stdin)` in flight that never completes while the owner
// (the gateway) is alive - so a gateway-owned launcher that takes a stop
// signal, cleans up and calls `process.exit()` used to print its exit log and
// then hang in state S forever: `_exit` never reached, no `exit` event at the
// parent, the gateway's `stopNext` falling through to its 10s SIGKILL ladder,
// and `npm run dev:lan` / `npm run ns:stop` stalling for the whole grace on
// the default port. Measured on the real modules before the fix: the child's
// `exit` event never arrived at all.

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { startParentDeathWatch, isGatewayOwned } from "../bin/parent-death-watch.js";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

const WATCHER_CHILD = [
  'const { startParentDeathWatch } = require(' + JSON.stringify(repoRoot + "/bin/parent-death-watch.js") + ');',
  'startParentDeathWatch({ onDeath: () => console.log("DEATH_SEEN") });',
  'console.log("WATCH_ARMED");',
  'process.on("SIGTERM", () => { console.log("CHILD_EXITING"); process.exit(143); });',
  'setInterval(() => {}, 1_000);',
].join("\n");

function startWatcher(env) {
  const child = spawn(process.execPath, ["-e", WATCHER_CHILD], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...env },
  });
  const lines = [];
  child.stdout.on("data", (chunk) => {
    for (const line of String(chunk).split("\n")) if (line.trim()) lines.push(line);
  });
  const exitEvents = [];
  child.on("exit", (code, signal) => exitEvents.push({ code, signal }));
  const expect = async (pattern, label, timeoutMs = 6_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (lines.some((entry) => pattern.test(entry))) return;
      await sleep(25);
    }
    assert.fail(`timed out waiting for ${label}: ${lines.join("\n")}`);
  };
  const kill = () => { try { child.kill("SIGKILL"); } catch { /* gone */ } };
  return { child, lines, exitEvents, expect, kill, output: () => lines.join("\n") };
}

test("a gateway-owned watcher's SIGTERM exit reaches the parent: the exit drain is not held open", async () => {
  const w = startWatcher({ PI_WEB_GATEWAY_OWNED: "1" });
  try {
    await w.expect(/^WATCH_ARMED$/, "the watch to arm on the piped stdin");
    w.child.kill("SIGTERM");
    // The fix's whole point: the `exit` event is delivered to the parent.
    // Pre-fix this never happened - the child printed CHILD_EXITING and hung.
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && w.exitEvents.length === 0) await sleep(25);
    assert.ok(w.exitEvents.length > 0,
      "the exit event arrives: process.exit() is not blocked by the watch's pending read\n" + w.output());
    assert.equal(w.exitEvents[0].code, 143);
    await w.expect(/^CHILD_EXITING$/, "the child's own exit log");
  } finally {
    w.kill();
  }
});

test("stdin EOF fires the death callback once", async () => {
  const w = startWatcher({ PI_WEB_GATEWAY_OWNED: "1" });
  try {
    await w.expect(/^WATCH_ARMED$/, "the watch to arm");
    w.child.stdin.end();
    await w.expect(/^DEATH_SEEN$/, "the owner's death to be noticed");
    const second = w.lines.filter((line) => line === "DEATH_SEEN").length;
    assert.equal(second, 1, "the callback fires once");
  } finally {
    w.kill();
  }
});

test("a launcher the gateway does not own stays silent on stdin EOF", async () => {
  const w = startWatcher({});
  try {
    await w.expect(/^WATCH_ARMED$/, "the child to start");
    w.child.stdin.end();
    await sleep(1_000);
    assert.equal(w.lines.filter((line) => line === "DEATH_SEEN").length, 0,
      "no false death for a launcher the gateway did not start");
  } finally {
    w.kill();
  }
});

test("the in-process contract: a no-op watch for a non-owned launcher; stop is idempotent", () => {
  assert.equal(isGatewayOwned({}), false);
  assert.equal(isGatewayOwned({ PI_WEB_GATEWAY_OWNED: "1" }), true);
  const stop = startParentDeathWatch({ onDeath: () => assert.fail("must not fire"), env: {} });
  assert.equal(typeof stop, "function");
  stop();
  stop();
});
