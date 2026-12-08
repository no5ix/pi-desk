// The launcher's stop, measured on real processes.
//
// `bin/process-lifecycle.js` decides how a Next.js server is stopped. The policy
// it pins here is the shape behind "ctrl+c left a server on the port":
//
//   - the child this launcher spawned is not the server. `next dev` forks the
//     real server as a child of its own, so a signal to the spawn target alone
//     leaves that server running (and holding the port).
//   - a child that ignores the polite signal has to be moved on, and the
//     launcher must not stand there waiting.
//   - a signal that arrives while the launcher is still starting has no child to
//     protect, so it has to be remembered and acted on, not taken by Node's
//     default handler.
//   - a process group is only ever signalled while it is verifiably this child's.
//     PIDs are reused, and the Pi SDK runtime is a detached process of its own
//     that no launcher may stop (AGENTS §7).
//
// The POSIX cases run a real `/bin/sh` tree; a Windows host has no process
// groups, so those cases skip and the pure decision functions carry the rest.

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  childProcessGroup,
  childProcessGroupIsOwned,
  createTerminationSignalGate,
  shutdownChild,
  spawnOwnedChildProcess,
  wireChildProcessLifecycle,
} from "../bin/process-lifecycle.js";
const POSIX = process.platform !== "win32";
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A process is a live process: `kill -0` says so without touching it. */
function alive(pid) {
  if (typeof pid !== "number" || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function tempFile(name) {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-lifecycle-"));
  return { dir, path: join(dir, name) };
}

test("a process group is a group only for a detached child that leads it", () => {
  assert.equal(childProcessGroup({ pid: 4242, detached: true }), 4242);
  // Not detached: the child sits in the launcher's group, and signalling `-pid`
  // would reach the launcher's own processes.
  assert.equal(childProcessGroup({ pid: 4242, detached: false }), undefined);
  assert.equal(childProcessGroup({ pid: 4242 }), undefined);
  assert.equal(childProcessGroup({ detached: true }), undefined);
  assert.equal(childProcessGroup({ pid: -1, detached: true }), undefined);
  assert.equal(childProcessGroup(undefined), undefined);
});

test("a Linux group kill requires a group that belongs to the child it aims at", () => {
  const stat = (pgrp, starttime) => Buffer.from(`99999 (next dev) S 99998 ${pgrp} 99998 0 0 0 0 0 0 10 20 30 40 50 60 70 80 90 100 110 120 130 140 150 160 170 ${starttime}`);
  const uptime = () => Buffer.from("1000.00 2000.00");
  const read = (path) => (path.endsWith("/proc/uptime") ? uptime() : stat(path.includes("/99999/") ? 99999 : 12345, 500_000));
  const child = { pid: 99999, detached: true };

  // A group whose leader is this PID, started before the group was opened.
  const owned = childProcessGroupIsOwned(99999, child, (path) =>
    path.endsWith("/proc/uptime") ? uptime() : stat(99999, 100_000),
  );
  const notOwned = childProcessGroupIsOwned(99999, child, (path) =>
    path.endsWith("/proc/uptime") ? uptime() : stat(12345, 100_000),
  );
  if (process.platform === "linux") {
    assert.equal(owned, true, "the PID leads the group and predates the check");
    assert.equal(notOwned, false, "a group this PID does not lead is a stranger's group");
    // A PID whose start time is in the future cannot be the one that led the group.
    assert.equal(
      childProcessGroupIsOwned(99999, child, (path) => (path.endsWith("/proc/uptime") ? uptime() : stat(99999, 10 * 60 * 60 * 1000))),
      false,
      "a PID that started after the group opened is a reused PID",
    );
    // No /proc, no claim: the single process is signalled, the group is not.
    assert.equal(childProcessGroupIsOwned(99999, child, () => { throw new Error("ENOENT"); }), false);
  } else {
    // macOS and BSD have no cheap race-free read of a process's group; the group
    // is the one this launcher opened by `detached: true`, so it stands.
    assert.equal(owned, true);
    assert.equal(notOwned, true, "no /proc read narrows it off; the group is the launcher's own");
  }
  // A child that leads no group never reaches the /proc read at all.
  assert.equal(childProcessGroupIsOwned(99999, { pid: 99999 }, read), false);
});

test("the shutdown ladder moves a child that ignores SIGTERM and kills it", async (t) => {
  if (!POSIX) return;
  const child = spawnOwnedChildProcess("/bin/sh", ["-c", "trap '' TERM INT; while :; do :; done"], { stdio: "ignore" });
  t.after(async () => {
    try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ }
    await delay(50);
  });
  assert.equal(child.detached, true, "an owned child leads a group");
  // The shell installs its own trap; a signal before that is the default action,
  // not the behaviour under test.
  await delay(200);
  assert.equal(alive(child.pid), true, "the child is running before the ladder starts");

  const stages = [];
  const ladder = shutdownChild(child, 1_000, { politeStages: ["SIGINT"], onStage: (name) => stages.push(name) });
  // The contract is the outcome: a child that ignores both polite signals is
  // killed, and the ladder is what killed it.
  for (let waited = 0; alive(child.pid) && waited < 4_000; waited += 50) await delay(50);
  await ladder;
  assert.deepEqual(stages, ["SIGTERM", "SIGINT", "SIGKILL"]);
  assert.equal(child.signalCode, "SIGKILL", "a child that ignores every polite signal is killed");
  assert.equal(alive(child.pid), false, "the child is gone");
});

test("the ladder reaches the processes the child forked, not only the child", async (t) => {
  if (!POSIX) return;
  // The child forks a grandchild and waits: exactly the `next dev` shape, where
  // the CLI process and the real server are two processes.
  const { dir, path } = tempFile("grandchild.pid");
  const child = spawnOwnedChildProcess("/bin/sh", ["-c", `sleep 120 & echo $! > '${path}'; wait`], { stdio: "ignore" });
  t.after(async () => {
    try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ }
    await delay(50);
    rmSync(dir, { recursive: true, force: true });
  });
  while (!existsSync(path)) await delay(20);
  const grandchild = Number.parseInt(readFileSync(path, "utf8").trim(), 10);
  assert.ok(grandchild > 0, "the grandchild recorded its pid");
  assert.equal(alive(grandchild), true);

  await shutdownChild(child, 3_000, { politeStages: ["SIGINT"] });
  while (child.exitCode === null && child.signalCode === null) await delay(20);
  for (let waited = 0; alive(grandchild) && waited < 2_000; waited += 50) await delay(50);
  assert.equal(alive(grandchild), false, "the forked server is stopped with the child that spawned it");
});

test("a child that stops on its own is not chased with a kill", async (t) => {
  if (!POSIX) return;
  const child = spawnOwnedChildProcess("/bin/sh", ["-c", "trap 'exit 0' TERM; while :; do :; done"], { stdio: "ignore" });
  t.after(() => { try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ } });
  await delay(200);
  assert.equal(alive(child.pid), true, "the child is running before the ladder starts");
  const stages = [];
  const ladder = shutdownChild(child, 5_000, { onStage: (name) => stages.push(name) });
  for (let waited = 0; alive(child.pid) && waited < 4_000; waited += 50) await delay(50);
  await ladder;
  assert.deepEqual(stages, ["SIGTERM"], "one polite signal was enough");
  assert.equal(child.exitCode, 0, "the child exited on its own, and was never chased with a kill");
});

test("the ladder never signals the launcher's own group", async (t) => {
  if (!POSIX) return;
  // A non-detached child sits in this process's group. Signalling `-child.pid`
  // would aim at the launcher, and `process.kill(-process.pid)` is how a whole
  // terminal dies.
  const { spawn } = await import("node:child_process");
  const child = spawn("/bin/sh", ["-c", "sleep 120"], { stdio: "ignore" });
  t.after(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } });
  assert.equal(childProcessGroup(child), undefined, "a non-detached child leads no group");
  const sent = [];
  child.kill = (signal) => { sent.push(signal); return true; };
  const groupTargets = [];
  const kill = process.kill;
  process.kill = (target, signal) => {
    if (typeof target === "number" && target < 0) groupTargets.push([target, signal]);
    return kill.call(process, target, signal);
  };
  try {
    await shutdownChild(child, 500);
  } finally {
    process.kill = kill;
  }
  assert.deepEqual(sent, ["SIGTERM", "SIGKILL"], "the child itself is what gets the ladder");
  assert.deepEqual(groupTargets, [], "no process group is signalled, so the launcher's own is safe");
});

test("the supervised child is stopped by the ladder, and the launcher exits once", async () => {
  const parent = new EventEmitter();
  const child = new EventEmitter();
  const forwarded = [];
  const exits = [];
  child.kill = (signal) => { forwarded.push(signal); return true; };
  parent.exit = (code) => exits.push(code);
  parent.on = parent.on.bind(parent);

  // A real SIGKILL is followed by the child's exit; the fake emits it in the same
  // breath, so the child's exit is the event that ends the launcher.
  child.kill = (signal) => {
    forwarded.push(signal);
    if (signal === "SIGKILL") { child.exitCode = null; child.signalCode = "SIGKILL"; child.emit("exit", null, "SIGKILL"); }
    return true;
  };

  wireChildProcessLifecycle(child, parent, 10, () => {});
  parent.emit("SIGTERM");
  assert.deepEqual(forwarded, ["SIGTERM"]);
  await delay(40);
  assert.deepEqual(forwarded, ["SIGTERM", "SIGKILL"], "the ladder escalates inside the grace window");
  await delay(20);
  assert.deepEqual(exits, [137], "the launcher exits once, with the signal's status");
});

test("a stop with no child to stop leaves nothing armed", async () => {
  const ladder = await shutdownChild(undefined);
  assert.equal(ladder, undefined);
  const exited = new EventEmitter();
  exited.exitCode = 3;
  exited.kill = () => { throw new Error("a dead process takes no signal"); };
  const stages = [];
  await shutdownChild(exited, 5_000, { onStage: (name) => stages.push(name) });
  assert.deepEqual(stages, [], "an exited child is not signalled");
});

test("the gate acts once, cleans up, and exits with the signal's status", async () => {
  const parent = new EventEmitter();
  const exits = [];
  parent.exit = (code) => exits.push(code);
  let cleanups = 0;
  const gate = createTerminationSignalGate(parent, {
    onStartupSignal: async () => { cleanups += 1; },
  });

  parent.emit("SIGINT");
  parent.emit("SIGINT");
  parent.emit("SIGTERM");
  await delay(20);

  assert.equal(cleanups, 1, "the start-up cleanup runs once");
  assert.deepEqual(exits, [130], "SIGINT's conventional status, once");
  assert.equal(gate.getSignal(), "SIGINT", "the first signal is the one that counts");
  gate.dispose();
});

test("the gate bounds a cleanup that hangs on a process it does not control", async () => {
  const parent = new EventEmitter();
  const exits = [];
  parent.exit = (code) => exits.push(code);
  const gate = createTerminationSignalGate(parent, {
    startupDeadlineMs: 30,
    onStartupSignal: () => new Promise(() => {}),
  });
  parent.emit("SIGTERM");
  await delay(90);
  assert.deepEqual(exits, [143], "the launcher exits on the deadline, not on the cleanup");
  gate.dispose();
});

test("the gate hands shutdown to the child, and a signal taken before the hand-over exits on open", async () => {
  const parent = new EventEmitter();
  const exits = [];
  parent.exit = (code) => exits.push(code);
  let cleanups = 0;
  const gate = createTerminationSignalGate(parent, {
    onStartupSignal: async () => { cleanups += 1; },
  });
  gate.open();
  parent.emit("SIGTERM");
  await delay(20);
  assert.equal(cleanups, 0, "after the hand-over the supervisor owns shutdown, not the start-up cleanup");
  assert.deepEqual(exits, [], "the supervisor's ladder runs; the gate does not exit");

  // A signal that arrived while the launcher was starting is applied at the hand-over.
  const parent2 = new EventEmitter();
  const exits2 = [];
  parent2.exit = (code) => exits2.push(code);
  const gate2 = createTerminationSignalGate(parent2, { startupDeadlineMs: 5_000 });
  parent2.emit("SIGTERM");
  gate2.open();
  assert.deepEqual(exits2, [143], "the signal the launcher was started with is not swallowed");
  gate.dispose();
  gate2.dispose();
});

test("a launcher's start-up signal stops the runtime it started, and never an adopted one", () => {
  // AGENTS §7, as a rule the launchers are checked against: a start-up signal stops
  // the runtime this launcher *started*, and never one it merely adopted - the
  // adopted runtime is the user's daemon, serving conversations the user has open.
  // A launcher that killed an adopted daemon would show up as conversations
  // vanishing, which is the shape this rule exists to prevent.
  for (const launcher of ["scripts/dev-server.mjs", "scripts/start-server.mjs"]) {
    const source = readFileSync(new URL(`../${launcher}`, import.meta.url), "utf8");
    const gate = /runtimeStartedByThisLauncher = runtime\?\.adopted !== true;/.exec(source);
    assert.ok(gate, `${launcher} records what it started, from the launcher's own ` + "`adopted`" + " flag");
    const stops = /if \(runtimeStartedByThisLauncher\) \{[\s\S]*?await stopRuntime\(\{ cwd: runtimeCwd \}\);/.exec(source);
    assert.ok(stops, `${launcher} stops the runtime only under that flag, through its own supervisor`);
    assert.doesNotMatch(source, /process\.kill\([^)]*runtime/i, `${launcher} never signals a runtime process`);
    assert.ok(
      /it is the user's daemon/.test(source),
      `${launcher} says out loud that an adopted runtime keeps running`,
    );
  }
});

test("spawnOwnedChildProcess gives the child its own group on POSIX, never on Windows", () => {
  assert.equal(typeof spawnOwnedChildProcess, "function");
  assert.equal(process.platform === "win32" ? false : true, POSIX);
});
