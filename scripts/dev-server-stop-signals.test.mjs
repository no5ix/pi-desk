// Stop signals must never reach the Turbopack loader subprocesses, and the
// launcher must actually leave when it decides to.
//
// `npm run dev:lan` (default port 30141, the Tailscale Serve entry) stopped the
// gateway-owned Next.js dev server while a page compile was running. Two
// measured defects compounded:
//
//   1. The polite stop (SIGTERM/SIGINT) reached a running `next dev`, and its
//      graceful teardown SIGINT-s the loader pool workers mid-`evaluate`:
//      "Node.js subprocess crashed while evaluating loaders
//      [./lib/gfm-autolink-email-loader.cjs]: failed to receive message /
//      Node.js process exited with signal: 2 (SIGINT) / reading packet length
//      / unexpected end of file" - printed as a wall on the operator's
//      terminal. An explicit `--port 30144` gets no tailnet traffic, so no
//      compile is ever in flight when the stop lands, and the report "only"
//      happens on the default port.
//   2. The launcher's own exit then hung: the parent-death watch keeps a
//      `fs.read(0)` in flight, and `process.exit()` drains the event loop
//      before `_exit` - the drain never finished, the launcher sat in state S
//      with its exit log printed, the gateway's `stopNext` never saw the exit,
//      and everything above it (`stopOwnedHostGateway`, which runs before the
//      LAN server binds 30141) waited the full 10s SIGKILL ladder.
//
// The fix under test: the dev launchers relay every stop signal to the child's
// process group as a single SIGKILL (`killSignal: "SIGKILL"`), and
// `bin/parent-death-watch.js` closes its fd on process exit so the drain
// completes. These tests run the real `bin/` modules around a stub tree that
// reports every signal it takes - see runtime/gateway-owned-tree.fixture.mjs.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { prodShapedLauncher } from "../runtime/gateway-owned-tree.fixture.mjs";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const POSIX = process.platform !== "win32";

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

async function until(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(50);
  }
  assert.fail("timed out waiting for " + label);
}

/**
 * Start the production-shaped launcher tree on a free port. `port` is
 * supplied by the caller (the gateway fixture needs to know it; these tests
 * reserve one the same way via a throwaway listener).
 */
async function startTree(port, { detachedStdin = "pipe" } = {}) {
  const child = spawn(
    process.execPath,
    ["-e", prodShapedLauncher(repoRoot)],
    {
      stdio: [detachedStdin, "pipe", "pipe"],
      detached: true,
      // `node -e` parses argv before the script's args, so the port travels by env.
      env: { ...process.env, PI_WEB_GATEWAY_OWNED: "1", STUB_PORT: String(port) },
    },
  );
  const lines = [];
  child.stdout.on("data", (chunk) => {
    for (const line of String(chunk).split("\n")) if (line.trim()) lines.push(line);
  });
  child.stderr.on("data", (chunk) => {
    for (const line of String(chunk).split("\n")) if (line.trim()) lines.push("E:" + line);
  });
  const exitEvents = [];
  child.on("exit", (code, signal) => exitEvents.push({ code, signal }));
  const output = () => lines.join("\n");
  const expect = async (pattern, label, timeoutMs = 15_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const line = lines.find((entry) => pattern.test(entry));
      if (line) return line;
      await sleep(50);
    }
    assert.fail(`timed out waiting for ${label}:\n${output()}`);
  };
  const ready = await expect(/^STUB_NEXT_READY /, "the stub server listening");
  const pids = JSON.parse((await expect(/^PIDS /, "the launcher's PIDS line")).replace("PIDS ", ""));
  const loaderPid = Number(ready.split("loader=")[1]);
  const cleanup = () => {
    for (const pid of [pids.launcher, pids.server, loaderPid]) {
      try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    }
  };
  return { child, lines, exitEvents, output, expect, pids, loaderPid, cleanup };
}

async function reserveClosedPort() {
  const { createServer } = await import("node:net");
  const probe = createServer();
  await new Promise((resolveListen) => probe.listen(0, "127.0.0.1", resolveListen));
  const port = probe.address().port;
  await new Promise((resolveClose) => probe.close(resolveClose));
  return port;
}

async function stopAndAssert({ child, exitEvents, output, pids, loaderPid }) {
  const t0 = Date.now();
  process.kill(-pids.launcher, "SIGTERM");
  // The launcher leaves promptly: its `process.exit()` is no longer blocked by
  // the parent-death watch's pending read. (Measured pre-fix: never - the exit
  // event did not arrive, and the gateway's 10s SIGKILL timer did the killing.)
  await until(() => exitEvents.length > 0, 5_000,
    "the launcher's exit event after SIGTERM (the exit-drain hang): " + output());
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 4_000, "the launcher exits in " + elapsed + "ms, well under the 10s SIGKILL ladder");
  // The stop reached the tree as a group kill: the dev server and the loader
  // never ran a signal handler, so neither printed anything.
  assert.doesNotMatch(output(), /STUB_NEXT_SIGTERM/,
    "the dev server never takes the polite stop: no graceful teardown to storm through");
  assert.doesNotMatch(output(), /STUB_NEXT_SIGINT/, "no SIGINT reaches the dev server");
  assert.doesNotMatch(output(), /LOADER_SIGTERM|LOADER_SIGINT/,
    "no signal reaches the loader subprocess - the crash-block source");
  await until(() => !alive(pids.server) && !alive(loaderPid), 5_000,
    "the server and the loader subprocess to die with the group");
  // The launcher leaves with the child's termination status: the tree died by
  // SIGKILL by design, and `wireChildProcessLifecycle` mirrors that (`137`).
  assert.equal(exitEvents[0].code, 137, "the launcher leaves with the tree's SIGKILL status");
  child.stdout.destroy();
  child.stderr.destroy();
}

test("a stop signal kills the dev tree as a group and the launcher exits promptly", { skip: !POSIX }, async () => {
  const port = await reserveClosedPort();
  const tree = await startTree(port);
  try {
    await stopAndAssert(tree);
  } finally {
    tree.cleanup();
  }
});

test("Ctrl+C (SIGINT) stops the tree the same way: group kill, exit 130, no loader storm", { skip: !POSIX }, async () => {
  const port = await reserveClosedPort();
  const tree = await startTree(port);
  try {
    process.kill(-tree.pids.launcher, "SIGINT");
    await until(() => tree.exitEvents.length > 0, 5_000, "the launcher's exit event after SIGINT: " + tree.output());
    assert.doesNotMatch(tree.output(), /STUB_NEXT_SIGINT|STUB_NEXT_SIGTERM|LOADER_SIGINT|LOADER_SIGTERM/,
      "the operator's Ctrl+C prints no loader crash block");
    assert.equal(tree.exitEvents[0].code, 137, "the launcher leaves with the tree's SIGKILL status");
    await until(() => !alive(tree.pids.server) && !alive(tree.loaderPid), 5_000,
      "the server and the loader to die with the group");
  } finally {
    tree.cleanup();
  }
});

test("the owner's death (stdin EOF) kills the tree with no polite stage and the launcher exits", { skip: !POSIX }, async () => {
  const port = await reserveClosedPort();
  const tree = await startTree(port);
  try {
    // The gateway dying: the stdin pipe's write end closes. The watch's onDeath
    // runs with `politeStages: ["SIGKILL"]` - the owner is gone, a graceful
    // teardown only produces the loader storm.
    tree.child.stdin.end();
    await tree.expect(/^PARENT_DEATH_SEEN$/, "the watch to notice the owner's death");
    await until(() => tree.exitEvents.length > 0, 5_000,
      "the launcher's exit event after the owner died: " + tree.output());
    assert.doesNotMatch(tree.output(), /STUB_NEXT_SIGINT|LOADER_SIGINT/,
      "the owner's death sends no SIGINT into a running dev server");
    assert.doesNotMatch(tree.output(), /STUB_NEXT_SIGTERM|LOADER_SIGTERM/,
      "and no polite SIGTERM reaches the loader pool");
    await until(() => !alive(tree.pids.server) && !alive(tree.loaderPid), 5_000,
      "the server and the loader to die with the launcher");
  } finally {
    tree.cleanup();
  }
});

test("the dev launchers ask for the group-kill relay, and the watch releases its fd on exit", () => {
  const devServer = readFileSync(repoRoot + "/scripts/dev-server.mjs", "utf8");
  const lanServer = readFileSync(repoRoot + "/scripts/lan-server.mjs", "utf8");
  const webDev = readFileSync(repoRoot + "/scripts/web-dev.mjs", "utf8");
  const watch = readFileSync(repoRoot + "/bin/parent-death-watch.js", "utf8");

  assert.ok(devServer.includes('killSignal: "SIGKILL"'),
    "the dev launcher relays every stop signal to the tree as SIGKILL");
  assert.ok(devServer.includes('firstSignal: "SIGKILL", politeStages: ["SIGKILL"]'),
    "the parent-death ladder starts at SIGKILL: no polite signal reaches a running dev tree");
  assert.ok(!devServer.includes('politeStages: ["SIGINT"]'),
    "the SIGINT polite stage - the loader-pool teardown storm - is gone from the dev launcher");
  assert.ok(lanServer.includes('killSignal: mode === "dev" ? "SIGKILL" : undefined'),
    "the LAN launcher kills the dev tree as a group; `next start` keeps the graceful ladder for its live streams");
  assert.ok(webDev.includes('killSignal: "SIGKILL"'),
    "the web dev launcher kills the dev tree as a group");
  assert.ok(watch.includes('fs.closeSync(stdinFd)'),
    "the parent-death watch closes its fd on exit so process.exit()'s loop drain completes");
  assert.ok(watch.includes('process.on("exit", stop)'),
    "the release is wired to the process's own exit, every exit path");
});
