// `npm run ci:safe`: the reinstall that works in the state a working checkout is really in.
//
// Two measured failures, and the file is the fix for the first one:
//
//   - `npm ci` in a checkout that is being used fails with `ENOTEMPTY: directory not empty, rmdir
//     node_modules/<pkg>` - npm tears the tree down with parallel workers and `rmdir`s each
//     directory, and anything that re-creates an entry in a directory it just emptied (a live server,
//     a second npm, an MCP `npm exec`, a watcher) makes that `rmdir` fail. The user's own transcript
//     is the proof of the shape: the same command 6 s later, clean.
//   - The same command, run in a checkout whose dev server and Pi SDK runtime are live, deletes the
//     dependencies under both. The runtime half is fixed in `runtime/main.ts` and `bin/runtime.mjs`;
//     this script is the half that stops arranging the situation: lock, stop, park, install, sweep.
//
// What is pinned here is the order and the refusals. The install is injected: this suite must not
// reach the network, and the point is the sequence around npm, not npm.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  acquireInstallLock,
  findServingProcesses,
  listParked,
  parseArgs,
  parkTree,
  reinstall,
  removeParked,
} from "./reinstall-deps.mjs";

function checkoutWithTree() {
  const dir = mkdtempSync(join(tmpdir(), "pi-ci-safe-"));
  mkdirSync(join(dir, "node_modules/next/dist"), { recursive: true });
  writeFileSync(join(dir, "node_modules/next/dist/next.js"), "the old tree");
  writeFileSync(join(dir, "node_modules/.package-lock.json"), "{}");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "pi-web", version: "0.15.0" }));
  return dir;
}

function stateDir() {
  return mkdtempSync(join(tmpdir(), "pi-ci-safe-state-"));
}

/** A clean, hermetic `reinstall`: no npm, no lsof, no runtime, no signals. */
function harness(dir, { processes = [], npmFails = [], isAlive = () => false, kill = () => undefined } = {}) {
  const agentDir = stateDir();
  const calls = { npm: [], killed: [], log: [] };
  const options = parseArgs([]);
  options.cwd = dir;
  const hooks = {
    env: { PI_RUNTIME_STATE_DIR: agentDir },
    log: (line) => calls.log.push(line),
    stopRuntime: async () => ({ stopped: false, reason: "no runtime endpoint record for this project" }),
    findServing: () => ({ supported: true, processes, reason: null }),
    isAlive: () => isAlive(),
    kill: (pid, signal) => calls.killed.push({ pid, signal }) || kill(pid, signal),
    sleep: async () => undefined,
    runNpm: async ({ cwd, args }) => {
      calls.npm.push(args);
      const failure = npmFails.shift();
      if (failure) {
        // The shape of a failed `npm ci`: it wrote part of the tree, then lost the race. The next
        // park has a real directory to move, which is the case the retry must handle.
        mkdirSync(join(cwd, "node_modules/typebox"), { recursive: true });
        writeFileSync(join(cwd, "node_modules/typebox/package.json"), "{}");
        return { ok: false, code: null, error: failure };
      }
      mkdirSync(join(cwd, "node_modules/next"), { recursive: true });
      writeFileSync(join(cwd, "node_modules/next/package.json"), "{\"name\":\"next\"}");
      writeFileSync(join(cwd, "node_modules/.package-lock.json"), "{\"lockfileVersion\":3}");
      return { ok: true, code: 0 };
    },
  };
  return { agentDir, calls, options, hooks };
}

test("a live server in this checkout stops the script before it can break anything", async () => {
  const dir = checkoutWithTree();
  const { calls, options, hooks } = harness(dir, { processes: [{ pid: 4242, cwd: dir }] });
  try {
    const report = await reinstall(options, hooks);
    assert.equal(report.ok, false, "the install does not run under a live server");
    assert.match(report.blocked, /pid 4242/, "the refusal names the process, so the user can stop it in its own terminal");
    assert.match(report.blocked, /--stop-server/, "and names the way to say 'yes, stop it'");
    assert.equal(calls.npm.length, 0, "npm never ran");
    assert.ok(statSync(join(dir, "node_modules/next/dist/next.js")), "the tree is untouched");
    assert.equal(readdirSync(dir).filter((n) => n.startsWith("node_modules.trash-")).length, 0, "nothing was parked");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--stop-server stops that server, and the install goes ahead", async () => {
  const dir = checkoutWithTree();
  const { calls, options, hooks } = harness(dir, { processes: [{ pid: 4242, cwd: dir }] });
  options.stopServer = true;
  try {
    const report = await reinstall(options, hooks);
    assert.deepEqual(calls.killed, [{ pid: 4242, signal: "SIGTERM" }], "the launcher is signalled, by the recorded pid");
    assert.equal(report.ok, true, `the install completed: ${report.blocked ?? ""}`);
    assert.equal(calls.npm.length, 1);
    assert.equal(calls.npm[0][0], "ci");
    assert.ok(statSync(join(dir, "node_modules/next/package.json")), "the new tree is there");
    assert.equal(readdirSync(dir).filter((n) => n.startsWith("node_modules.trash-")).length, 0, "the parked tree was swept");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("node_modules is parked by one rename, so npm never tears a live tree down in place", async () => {
  const dir = checkoutWithTree();
  const { calls, options, hooks } = harness(dir);
  try {
    const report = await reinstall(options, hooks);
    assert.equal(report.ok, true);
    const park = report.steps.find((step) => step.name === "park");
    assert.equal(park.result, "moved");
    assert.match(park.detail, /node_modules\.trash-\d{8}T\d{6}-\d+$/, "the parked name is timestamped and pid-tagged");
    assert.match(calls.log.join("\n"), /one atomic rename/, "the log says why");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an install that reports ENOTEMPTY is parked and retried once", async () => {
  const dir = checkoutWithTree();
  const { calls, options, hooks } = harness(dir, { npmFails: ["ENOTEMPTY: directory not empty, rmdir node_modules/typebox"] });
  try {
    const report = await reinstall(options, hooks);
    assert.equal(calls.npm.length, 2, "the install ran twice");
    assert.equal(report.ok, true, "the second attempt is the one the user got by hand six seconds later");
    assert.match(calls.log.join("\n"), /parked again/);
    assert.ok(statSync(join(dir, "node_modules/next/package.json")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed install leaves the parked trees where the user can see them", async () => {
  const dir = checkoutWithTree();
  const { options, hooks } = harness(dir, { npmFails: ["ENOTEMPTY: directory not empty", "EPERM: operation not permitted"] });
  try {
    const report = await reinstall(options, hooks);
    assert.equal(report.ok, false);
    assert.match(report.blocked, /parked trees are listed below; nothing was deleted/);
    assert.equal(report.parked.length, 2, "both attempts parked what they found");
    for (const path of report.parked) assert.ok(statSync(path), `${path} is still on disk`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the lock: the second install in one checkout is refused, by pid", async () => {
  const dir = stateDir();
  const key = "test-key";
  const first = acquireInstallLock({ dir, key, pid: 4242, isAlive: () => true });
  assert.equal(first.acquired, true);
  const second = acquireInstallLock({ dir, key, pid: 9999, isAlive: () => true });
  assert.equal(second.acquired, false);
  assert.match(second.reason, /pid 4242/, "the refusal names the install that is running");
  assert.match(readFileSync(second.path, "utf8"), /"pid":\s*4242/);
  // The lock's owner is gone (a killed terminal): the lock is taken over, and the takeover is printed.
  const third = acquireInstallLock({ dir, key, pid: 9999, isAlive: () => false });
  assert.equal(third.acquired, true);
  assert.equal(third.tookOver, 4242);
  rmSync(dir, { recursive: true, force: true });
});

test("the lock is released with the install, so a finished run never blocks the next", async () => {
  const dir = checkoutWithTree();
  const { agentDir, options, hooks } = harness(dir);
  try {
    assert.equal((await reinstall(options, hooks)).ok, true);
    // The real check: a second install in the same checkout is not blocked by the first, finished one.
    assert.equal((await reinstall(options, hooks)).ok, true, "the lock did not outlive the run");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("a checkout with no node_modules at all installs cleanly (a fresh worktree)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-ci-safe-fresh-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "pi-web", version: "0.15.0" }));
  const { options, hooks } = harness(dir);
  try {
    const report = await reinstall(options, hooks);
    assert.equal(report.ok, true);
    assert.equal(report.steps.find((step) => step.name === "park").result, "absent");
    assert.ok(statSync(join(dir, "node_modules/next/package.json")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parkTree retries the busy-directory family and reports the reason when it cannot move", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-ci-safe-park-"));
  const from = join(dir, "node_modules");
  const to = join(dir, "node_modules.trash-1");
  mkdirSync(from, { recursive: true });
  let attempts = 0;
  const result = parkTree({
    path: from,
    to,
    sleep: () => undefined,
    rename: (a, b) => {
      attempts += 1;
      const error = new Error("directory not empty");
      error.code = attempts === 1 ? "ENOTEMPTY" : "EPERM";
      if (attempts <= 2) throw error;
      renameSync(a, b);
    },
  });
  assert.equal(result.parked, true, "the third attempt is allowed");
  assert.equal(result.attempts, 3);
  assert.ok(statSync(to));

  const stuck = parkTree({
    path: join(dir, "node_modules"),
    to: join(dir, "node_modules.trash-2"),
    sleep: () => undefined,
    rename: () => { const e = new Error("operation not permitted"); e.code = "EPERM"; throw e; },
  });
  assert.equal(stuck.parked, false);
  assert.match(stuck.reason, /EPERM/);
  rmSync(dir, { recursive: true, force: true });
});

test("a parked tree that is busy is left alone, and the install still counts as done", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-ci-safe-sweep-"));
  const parked = join(dir, "node_modules.trash-x");
  mkdirSync(parked, { recursive: true });
  const result = removeParked({
    path: parked,
    sleep: () => undefined,
    remove: () => { const e = new Error("directory not empty"); e.code = "ENOTEMPTY"; throw e; },
  });
  assert.equal(result.removed, false);
  assert.match(result.reason, /ENOTEMPTY/);
  assert.ok(listParked({ dir }).includes("node_modules.trash-x"), "and it is listed for the next run to sweep");
  rmSync(dir, { recursive: true, force: true });
});

test("the cwd probe reads lsof's record format and never targets itself", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-ci-safe-lsof-"));
  const output = [
    `p${process.pid}`,
    `c${dir}`,
    "p4242",
    `c${dir}`,
    "p5151",
    "c/Users/someone/else",
    "p6060",
    `c${dir}/nested`,
  ].join("\n");
  const found = findServingProcesses({ cwd: dir, run: () => output, platform: "darwin" });
  assert.deepEqual(found.processes.map((entry) => entry.pid), [4242, 6060], "this checkout's processes, not this pid, not another checkout's");
  const missing = findServingProcesses({ cwd: dir, run: () => { const e = new Error("no such file"); e.code = "ENOENT"; throw e; }, platform: "darwin" });
  assert.equal(missing.supported, false, "no lsof: the script says it cannot tell, and refuses rather than guessing");
  const windows = findServingProcesses({ cwd: dir, platform: "win32" });
  assert.equal(windows.supported, false);
  rmSync(dir, { recursive: true, force: true });
});

test("--keeps the flags honest: --stop-server, --force, --keep-runtime, --no-sweep, and npm args after --", () => {
  const options = parseArgs(["--stop-server", "--keep-runtime", "--no-sweep", "--", "--no-audit"]);
  assert.equal(options.stopServer, true);
  assert.equal(options.keepRuntime, true);
  assert.equal(options.sweep, false);
  assert.deepEqual(options.npmArgs, ["--no-audit"]);
  assert.equal(parseArgs([]).force, false);
});
