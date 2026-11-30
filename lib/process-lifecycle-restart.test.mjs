// The supervision policy for a Next server that exits, focused on the exits the
// app must not treat as fatal.
//
// A UI-server restart is not a reason for the launcher to stop, and a crash is
// not a reason to restart in a loop. `bin/process-lifecycle.js` is the whole
// policy; this file pins each branch, including what the operator is told,
// because the message is how a "my agents stopped" report gets diagnosed.

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  DEFAULT_MAX_RESTARTS,
  NEXT_RESTART_EXIT_CODE,
  decideChildExit,
  wireChildProcessLifecycle,
} from "../bin/process-lifecycle.js";

function fakeChild(label) {
  const child = new EventEmitter();
  child.pid = 1000 + label;
  child.label = label;
  child.killed = [];
  child.kill = (signal) => {
    child.killed.push(signal);
    return true;
  };
  return child;
}

function harness({ maxRestarts, restartWindowMs, restart, now } = {}) {
  const parent = new EventEmitter();
  const exitCodes = [];
  const logged = [];
  parent.exit = (code) => exitCodes.push(code);
  const spawned = [];
  const restartFactory = restart === undefined
    ? (label = spawned.length + 2) => {
        const child = fakeChild(label);
        spawned.push(child);
        return child;
      }
    : restart;
  const first = fakeChild(1);
  const handle = wireChildProcessLifecycle(first, parent, 10, (line) => logged.push(line), {
    restart: restartFactory,
    maxRestarts,
    restartWindowMs,
    now,
  });
  return { parent, exitCodes, logged, spawned, first, handle };
}

test("a Next restart request (exit 77) gets a new server process, not a dead launcher", () => {
  const { parent, exitCodes, logged, spawned, first, handle } = harness();

  first.emit("exit", NEXT_RESTART_EXIT_CODE, null);

  assert.deepEqual(exitCodes, [], "the launcher survives the server's restart");
  assert.equal(spawned.length, 1, "exactly one replacement process");
  assert.equal(handle.getChild(), spawned[0], "the new child is the supervised one");
  assert.ok(logged.some((line) => /asked to restart/.test(line)), "the restart is said out loud");
  assert.ok(
    logged.some((line) => /agent-runs\.jsonl/.test(line)),
    "the message names where to read what the restart interrupted: an operator must not have to know the mechanism",
  );

  // Signals now go to the new child, not the one that exited.
  parent.emit("SIGTERM");
  assert.deepEqual(spawned[0].killed, ["SIGTERM"]);
  assert.deepEqual(first.killed, [], "the dead child is no longer signalled");
});

test("without a restart factory the launcher says why it is stopping", () => {
  const { exitCodes, logged, first } = harness({ restart: null });

  first.emit("exit", NEXT_RESTART_EXIT_CODE, null);

  assert.deepEqual(exitCodes, [NEXT_RESTART_EXIT_CODE]);
  assert.ok(logged.some((line) => /cannot restart it, so it is stopping with it/.test(line)));
});

test("a restart storm stops, because a server that restarts constantly cannot start", () => {
  const maxRestarts = 3;
  let at = 1_000_000;
  const { exitCodes, logged, spawned, handle } = harness({
    maxRestarts,
    restartWindowMs: 60_000,
    now: () => at,
  });

  for (let i = 0; i < maxRestarts; i += 1) {
    at += 1_000;
    const current = handle.getChild();
    current.emit("exit", NEXT_RESTART_EXIT_CODE, null);
  }
  assert.equal(spawned.length, maxRestarts, "each request inside the budget got a process");

  at += 1_000;
  handle.getChild().emit("exit", NEXT_RESTART_EXIT_CODE, null);

  assert.equal(spawned.length, maxRestarts, "the request over budget spawned nothing");
  assert.deepEqual(exitCodes, [NEXT_RESTART_EXIT_CODE]);
  assert.ok(logged.some((line) => /cannot start, not memory pressure/.test(line)));
});

test("restarts outside the window do not count against the budget", () => {
  const maxRestarts = 2;
  let at = 1_000_000;
  const { exitCodes, spawned, first, handle } = harness({
    maxRestarts,
    restartWindowMs: 60_000,
    now: () => at,
  });

  first.emit("exit", NEXT_RESTART_EXIT_CODE, null);
  at += 5 * 60_000;
  handle.getChild().emit("exit", NEXT_RESTART_EXIT_CODE, null);

  assert.equal(spawned.length, 2, "the second restart is in a fresh window");
  assert.deepEqual(exitCodes, []);
});

test("a crash is never restarted: restarting a crash loop hides the crash", () => {
  const { exitCodes, logged, spawned, first } = harness();

  first.emit("exit", 3, null);

  assert.equal(spawned.length, 0, "no restart for an unexpected code");
  assert.deepEqual(exitCodes, [3]);
  assert.ok(logged.some((line) => /Next\.js exited unexpectedly \(code 3\)/.test(line)));
});

test("a shutdown the operator asked for is never restarted", () => {
  const { parent, exitCodes, spawned, first } = harness();

  // ctrl+c / a service stop: the launcher is standing the server down, so a
  // restart request in that moment is part of the shutdown, not a new server.
  parent.emit("SIGTERM");
  first.emit("exit", NEXT_RESTART_EXIT_CODE, null);

  assert.equal(spawned.length, 0, "no replacement process during a shutdown");
  assert.deepEqual(exitCodes, [NEXT_RESTART_EXIT_CODE]);
});

test("decideChildExit is a table, not a side effect", () => {
  const base = { shuttingDown: false, restartAvailable: true, restarts: [], now: 10_000 };
  assert.deepEqual(decideChildExit({ ...base, code: NEXT_RESTART_EXIT_CODE }), {
    kind: "restart",
    restarts: 1,
    windowMs: 10 * 60_000,
  });
  assert.deepEqual(decideChildExit({ ...base, code: 1 }), { kind: "exit", reason: "code", code: 1, signal: null });
  assert.deepEqual(decideChildExit({ ...base, code: null, signal: "SIGKILL" }), {
    kind: "exit",
    reason: "signal",
    code: null,
    signal: "SIGKILL",
  });
  assert.deepEqual(decideChildExit({ ...base, code: NEXT_RESTART_EXIT_CODE, shuttingDown: true }), {
    kind: "exit",
    reason: "shutdown",
  });
  assert.deepEqual(
    decideChildExit({ ...base, code: NEXT_RESTART_EXIT_CODE, restarts: Array(DEFAULT_MAX_RESTARTS).fill(9_999) }),
    { kind: "exit", reason: "restart-storm", restarts: DEFAULT_MAX_RESTARTS, windowMs: 10 * 60_000 },
  );
  assert.deepEqual(decideChildExit({ ...base, code: NEXT_RESTART_EXIT_CODE, restartAvailable: false }), {
    kind: "exit",
    reason: "restart-requested-no-supervisor",
  });
});

test("the launchers that own a dev server supply a restart factory", async () => {
  // The policy is only real where a launcher passes the factory. A launcher that
  // drops it silently returns to "npm run dev dies when the server restarts".
  const cases = [
    ["scripts/dev-server.mjs", true],
    ["scripts/web-dev.mjs", true],
    ["scripts/start-server.mjs", true],
    ["scripts/lan-server.mjs", true],
  ];
  for (const [file, expectsRestart] of cases) {
    const source = await readFile(new URL(`../${file}`, import.meta.url), "utf8");
    const hasFactory = /\brestart:\s*startNext\b/.test(source);
    assert.equal(hasFactory, expectsRestart, `${file} must wire a restart factory`);
    assert.match(source, /wireChildProcessLifecycle\(/, `${file} keeps its supervision wiring`);
  }
});
