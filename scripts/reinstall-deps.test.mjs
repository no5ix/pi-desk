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
//     this script is the half that stops arranging the situation: lock, leave the runtime alone, build
//     the new tree in a staging copy, land it by renames, sweep. Parking the old tree *before* the
//     install - the shape now behind `--in-place` - is what a real run measured as broken: four
//     subagent runs died on `Cannot find module .../pi-ai/dist/api/openai-completions.js`, because a
//     live Node process holds no fd on a module it already compiled and resolves its next `import()`
//     against `node_modules/<pkg>` by path, and that path was gone for the length of the install.
//
// What is pinned here is the order and the refusals. The install is injected: this suite must not
// reach the network, and the point is the sequence around npm, not npm.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, existsSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  acquireInstallLock,
  findServingProcesses,
  formatOptions,
  listParked,
  listStagingTrees,
  parseArgs,
  parkTree,
  reinstall,
  removeParked,
  stageSourceTree,
  stagedInstallSourceEntries,
  stopRuntimeForCheckout,
  sweepStagingTrees,
  STAGING_PREFIX,
} from "./reinstall-deps.mjs";

function checkoutWithTree() {
  const dir = mkdtempSync(join(tmpdir(), "pi-ci-safe-"));
  mkdirSync(join(dir, "node_modules/next/dist"), { recursive: true });
  writeFileSync(join(dir, "node_modules/next/dist/next.js"), "the old tree");
  writeFileSync(join(dir, "node_modules/.package-lock.json"), "{}");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "pi-web", version: "0.15.0" }));
  mkdirSync(join(dir, "scripts"), { recursive: true });
  writeFileSync(join(dir, "scripts/check-installed-deps.mjs"), "// the pretest entry\n");
  mkdirSync(join(dir, "bin"), { recursive: true });
  writeFileSync(join(dir, "bin/prepare-terminal.js"), "// the postinstall entry\n");
  return dir;
}

function stateDir() {
  return mkdtempSync(join(tmpdir(), "pi-ci-safe-state-"));
}

/** A clean, hermetic `reinstall`: no npm, no lsof, no runtime, no signals. */
function harness(dir, { processes = [], npmFails = [], isAlive = () => false, kill = () => undefined } = {}) {
  const agentDir = stateDir();
  const calls = { npm: [], npmCwd: [], killed: [], log: [] };
  const options = parseArgs([], {});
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
      calls.npmCwd.push(cwd);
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

test("--in-place parks node_modules, so npm never tears a live tree down in place", async () => {
  // The old install shape, kept behind a flag. It is what the user measured: park first means
  // `node_modules/<pkg>` does not exist for the length of the install, and a live runtime's next lazy
  // `import()` fails there. The default (the next test) never empties that path.
  const dir = checkoutWithTree();
  const { calls, options, hooks } = harness(dir);
  options.inPlace = true;
  try {
    const report = await reinstall(options, hooks);
    assert.equal(report.ok, true);
    const park = report.steps.find((step) => step.name === "park");
    assert.equal(park.result, "moved");
    assert.match(park.detail, /node_modules\.trash-\d{8}T\d{6}-\d+$/, "the parked name is timestamped and pid-tagged");
    assert.match(calls.log.join("\n"), /one atomic rename/, "the log says why");
    assert.equal(calls.npmCwd[0], dir, "npm ran in this checkout, with node_modules parked aside");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the default builds the new tree in a staging copy and lands it by renames", async () => {
  // The reason is a measured outage: `npm run dev`, one prompt, five subagents, `npm run ci:safe` twice,
  // and four subagent runs died on `Cannot find module .../pi-ai/dist/api/openai-completions.js` - a
  // path the park had removed for the length of the install. Staged, a live process resolves its lazy
  // imports in its own tree the whole time, and the swap is two renames.
  const dir = checkoutWithTree();
  const { calls, options, hooks } = harness(dir);
  try {
    const report = await reinstall(options, hooks);
    assert.equal(report.ok, true, `the install completed: ${report.blocked ?? ""}`);
    assert.ok(calls.npmCwd[0].startsWith(join(dir, STAGING_PREFIX)), `npm ran in a staging copy, not in the checkout: ${calls.npmCwd[0]}`);
    assert.equal(report.steps.find((step) => step.name === "npm ci"), undefined, "there is no in-place install step");
    assert.equal(report.steps.find((step) => step.name === "npm ci (staged)").result, "ok");
    assert.equal(report.steps.find((step) => step.name === "swap").result, "landed");
    assert.equal(readFileSync(join(dir, "node_modules/.package-lock.json"), "utf8"), "{\"lockfileVersion\":3}", "node_modules is the tree npm built in staging");
    assert.throws(() => statSync(join(dir, "node_modules/next/dist/next.js")), { code: "ENOENT" }, "the old tree is no longer at node_modules");
    assert.deepEqual(listParked({ dir }), [], "the old tree was swept");
    assert.deepEqual(readdirSync(dir).filter((n) => n.startsWith(STAGING_PREFIX)), [], "the staging copy is gone");
    assert.ok(statSync(join(dir, "bin/prepare-terminal.js")), "the checkout's own source is untouched by the copy");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the swap is two renames with no install between them", async () => {
  const dir = checkoutWithTree();
  const { calls, options, hooks } = harness(dir);
  const order = [];
  hooks.rename = (from, to) => {
    order.push({ at: "park", from, to });
    renameSync(from, to);
  };
  hooks.swap = (from, to) => {
    order.push({ at: "swap", from, to });
    renameSync(from, to);
  };
  try {
    const report = await reinstall(options, hooks);
    assert.equal(report.ok, true, `the install completed: ${report.blocked ?? ""}`);
    assert.deepEqual(order.map((entry) => entry.at), ["park", "swap"], "the old tree goes out and the new one lands, back to back");
    assert.equal(order[0].from, join(dir, "node_modules"), "the park moves the checkout's tree");
    assert.match(order[0].to, /node_modules\.trash-\d{8}T\d{6}-\d+$/, "out, to a parked name");
    assert.equal(order[1].to, join(dir, "node_modules"), "the staged tree lands at node_modules");
    assert.ok(order[1].from.startsWith(join(dir, STAGING_PREFIX)), `from the staging copy: ${order[1].from}`);
    assert.equal(calls.npm.length, 1, "npm ran once");
    assert.ok(calls.npmCwd[0].startsWith(join(dir, STAGING_PREFIX)), `and inside the staging copy: ${calls.npmCwd[0]}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a staging install that fails leaves this checkout's node_modules exactly as it was", async () => {
  // The safe shape of a failure. The in-place path had already parked the tree, so a failed install
  // left the checkout with no dependencies at all; staged, the tree is never moved until the new one
  // is known to be complete.
  const dir = checkoutWithTree();
  const { calls, options, hooks } = harness(dir, { npmFails: ["ENOTEMPTY: directory not empty, rmdir node_modules/typebox"] });
  try {
    const report = await reinstall(options, hooks);
    assert.equal(report.ok, false);
    assert.match(report.blocked, /node_modules was never moved/, "the message says the checkout still works");
    assert.equal(readFileSync(join(dir, "node_modules/next/dist/next.js"), "utf8"), "the old tree", "the tree is intact");
    assert.deepEqual(listParked({ dir }), [], "nothing was parked, so there is nothing to sweep");
    assert.equal(calls.npm.length, 1, "a staging failure is reported, not retried in place under a live process");
    assert.equal(readdirSync(dir).filter((n) => n.startsWith(STAGING_PREFIX)).length, 1, "the staging copy is kept to read, and named in the message");
    assert.match(report.blocked, new RegExp(`${STAGING_PREFIX}`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a swap that cannot land puts the previous tree back at node_modules", async () => {
  const dir = checkoutWithTree();
  const { options, hooks } = harness(dir);
  hooks.swap = (from, to) => {
    if (to === join(dir, "node_modules") && from.startsWith(join(dir, STAGING_PREFIX))) {
      const error = new Error("renaming across devices is not permitted");
      error.code = "EXDEV";
      throw error;
    }
    renameSync(from, to);
  };
  try {
    const report = await reinstall(options, hooks);
    assert.equal(report.ok, false);
    assert.match(report.blocked, /the staged tree could not be landed \(EXDEV\)/);
    assert.match(report.blocked, /the previous node_modules is back in place/, "the checkout is left serving its old tree");
    assert.equal(readFileSync(join(dir, "node_modules/next/dist/next.js"), "utf8"), "the old tree");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the staging copy carries the source the lifecycle scripts read, and none of the trees", () => {
  // `postinstall` runs `node bin/prepare-terminal.js`, which resolves `node-pty` relative to itself, so
  // a staging dir holding only package.json fails the install; and copying node_modules triples work.
  const skip = ["node_modules", "node_modules.trash-20260101T000000-1", `${STAGING_PREFIX}20260101T000000-1`, ".git", ".next", ".next-desktop"];
  assert.deepEqual(skip.filter(stagedInstallSourceEntries), [], "the trees are never copied");
  const keep = ["package.json", "package-lock.json", "bin", "scripts", "app", "lib", ".pi", ".npmrc", "next.config.ts"];
  assert.deepEqual(keep.filter(stagedInstallSourceEntries), keep, "the source is copied");

  const dir = mkdtempSync(join(tmpdir(), "pi-ci-safe-stage-src-"));
  writeFileSync(join(dir, "package.json"), "{}");
  mkdirSync(join(dir, "bin"), { recursive: true });
  writeFileSync(join(dir, "bin/prepare-terminal.js"), "// postinstall\n");
  mkdirSync(join(dir, "node_modules/next"), { recursive: true });
  writeFileSync(join(dir, "node_modules/next/package.json"), "{}");
  const to = join(dir, STAGING_PREFIX + "probe");
  try {
    const staged = stageSourceTree({ cwd: dir, to });
    assert.deepEqual(staged.copied.sort(), ["bin", "package.json"]);
    assert.equal(readFileSync(join(to, "bin/prepare-terminal.js"), "utf8").includes("postinstall"), true, "the lifecycle script is where npm will look for it");
    assert.equal(readdirSync(to).includes("node_modules"), false, "the tree is not copied");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("listStagingTrees finds the staging copies, oldest first, and never the real tree or a parked one", () => {
  // The sweep is driven by name. A pattern that also matched `node_modules` would delete the checkout's
  // dependencies, and one that missed the copies is why a 5.3 GB leftover sat in this repo for a day.
  const dir = mkdtempSync(join(tmpdir(), "pi-ci-safe-staging-list-"));
  const names = [
    "node_modules",
    "src",
    "package.json",
    `${STAGING_PREFIX}20260102T000000-11`,
    `${STAGING_PREFIX}20260101T000000-9`,
    "node_modules.trash-20260101T000000-9",
  ];
  try {
    for (const name of names) {
      if (name === "package.json") writeFileSync(join(dir, name), "{}");
      else mkdirSync(join(dir, name), { recursive: true });
    }
    assert.deepEqual(listStagingTrees({ dir }), [
      `${STAGING_PREFIX}20260101T000000-9`,
      `${STAGING_PREFIX}20260102T000000-11`,
    ], "the copies, oldest first");
    assert.deepEqual(listParked({ dir }), ["node_modules.trash-20260101T000000-9"], "the parked tree is the other list");
    assert.equal(listStagingTrees({ dir: join(dir, "does-not-exist") }).length, 0, "a directory that is not there answers nothing, it does not throw");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a staging copy from an interrupted run is off the disk when the next run finishes", async () => {
  // Measured in this checkout: a `ci:safe` run that stopped after staging left
  // `node_modules.staging-20261201T194004-77398`, 5.3 GB, a full copy of the source. It is not inert.
  // `tsconfig.json` includes `**/*.ts`, the copy carries `demo/types/pi-sdk-stubs.d.ts`, an ambient
  // `declare module "@earendil-works/pi-*"` is program-global, and `npm run build` died with 123
  // "has no exported member" plus 141 implicit-`any` errors in files of its own that compile clean.
  const dir = checkoutWithTree();
  const stale = join(dir, `${STAGING_PREFIX}20261201T194004-77398`);
  mkdirSync(join(stale, "demo/types"), { recursive: true });
  writeFileSync(join(stale, "demo/types/pi-sdk-stubs.d.ts"), 'declare module "@earendil-works/pi-coding-agent" {\n  const SessionManager: any;\n}\n');
  mkdirSync(join(stale, "node_modules/next"), { recursive: true });
  writeFileSync(join(stale, "node_modules/next/package.json"), "{}");
  const { calls, options, hooks } = harness(dir);
  try {
    const report = await reinstall(options, hooks);
    assert.equal(report.ok, true, `the install completed: ${report.blocked ?? ""}`);
    assert.equal(existsSync(stale), false, "the copy of the checkout is gone");
    assert.equal(readdirSync(dir).filter((name) => name.startsWith(STAGING_PREFIX)).length, 0, "and none of this run's copy is left either");
    assert.ok(calls.log.some((line) => /removed 1 staging copy from an earlier run/.test(line)), "the run says what it deleted");
    assert.ok(report.staleStagingTrees?.some((entry) => entry.path === stale && entry.removed), "and it is in the report");
    assert.ok(statSync(join(dir, "node_modules/next/package.json")), "the new tree is in place");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the stale staging copy is gone before the new one is staged, so a copy is never staged into a copy", async () => {
  const dir = checkoutWithTree();
  const staleName = `${STAGING_PREFIX}20260101T000000-7`;
  mkdirSync(join(dir, staleName, "node_modules"), { recursive: true });
  const { hooks, options } = harness(dir);
  const staged = hooks.runNpm;
  const seen = [];
  hooks.runNpm = async (args) => {
    seen.push(readdirSync(dir).filter((name) => name.startsWith(STAGING_PREFIX)));
    return staged(args);
  };
  try {
    const report = await reinstall(options, hooks);
    assert.equal(report.ok, true, `the install completed: ${report.blocked ?? ""}`);
    assert.equal(seen.length, 1, "npm ran once");
    assert.equal(seen[0].includes(staleName), false, "the earlier copy was taken away first");
    assert.equal(seen[0].length, 1, "so the only copy at install time is this run's own");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--no-sweep leaves a staging copy from an earlier run alone", async () => {
  // The flag's promise is that the script deletes nothing of this kind. It is also the escape hatch for
  // a user who wants to read a failed staging install, which is the one message that names the copy.
  const dir = checkoutWithTree();
  const stale = join(dir, `${STAGING_PREFIX}20260101T000000-7`);
  mkdirSync(join(stale, "node_modules"), { recursive: true });
  const { options, hooks } = harness(dir);
  options.sweep = false;
  try {
    const report = await reinstall(options, hooks);
    assert.equal(report.ok, true, `the install completed: ${report.blocked ?? ""}`);
    assert.ok(existsSync(stale), "kept");
    assert.equal(report.staleStagingTrees, undefined, "nothing was swept, so nothing is reported as swept");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sweepStagingTrees never touches a tree it was not given, and reports the one it cannot remove", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-ci-safe-staging-sweep-"));
  const copy = join(dir, `${STAGING_PREFIX}20260101T000000-7`);
  mkdirSync(join(copy, "lib"), { recursive: true });
  writeFileSync(join(copy, "lib/rpc-manager.ts"), "// a copy\n");
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  writeFileSync(join(dir, "node_modules/.keep"), "");
  try {
    const results = sweepStagingTrees({
      dir,
      remove: (path) => {
        if (String(path).endsWith("7")) {
          const error = new Error("directory not empty");
          error.code = "ENOTEMPTY";
          throw error;
        }
      },
    });
    assert.equal(results.length, 1);
    assert.equal(results[0].removed, false, "a busy copy is reported, not fatal");
    assert.match(results[0].reason, /ENOTEMPTY/);
    assert.equal(existsSync(join(dir, "node_modules")), true, "the real tree is never a target");
    const clean = sweepStagingTrees({ dir });
    assert.equal(clean[0].removed, true, "the real removal succeeds on the second, unhindered call");
    assert.equal(existsSync(copy), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--in-place: an install that reports ENOTEMPTY is parked and retried once", async () => {
  const dir = checkoutWithTree();
  const { calls, options, hooks } = harness(dir, { npmFails: ["ENOTEMPTY: directory not empty, rmdir node_modules/typebox"] });
  options.inPlace = true;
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

test("--in-place: a failed install leaves the parked trees where the user can see them", async () => {
  const dir = checkoutWithTree();
  const { options, hooks } = harness(dir, { npmFails: ["ENOTEMPTY: directory not empty", "EPERM: operation not permitted"] });
  options.inPlace = true;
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
    assert.equal(report.steps.find((step) => step.name === "swap").parked, null, "there was no old tree to park");
    assert.ok(statSync(join(dir, "node_modules/next/package.json")), "the fresh tree is in place");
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

test("--keeps the flags honest: --stop-runtime, --stop-server, --force, --no-sweep, and npm args after --", () => {
  const options = parseArgs(["--stop-runtime", "--stop-server", "--force", "--no-sweep", "--", "--no-audit"], {});
  assert.equal(options.stopRuntime, true, "stopping the runtime is the opt-in");
  assert.equal(options.stopServer, true);
  assert.equal(options.force, true);
  assert.equal(options.sweep, false);
  assert.deepEqual(options.npmArgs, ["--no-audit"]);

  const none = parseArgs([], {});
  assert.equal(none.stopRuntime, false, "the default never stops the runtime: it is the user's daemon");
  assert.equal(none.force, false);

  // Old muscle memory must not mean "stop my daemon" again: `--keep-runtime` is accepted, and is a
  // no-op that says so.
  const legacy = parseArgs(["--keep-runtime"], {});
  assert.equal(legacy.keepRuntimeFlag, true);
  assert.equal(legacy.stopRuntime, false, "--keep-runtime is the default now, so it cannot stop anything");

  // The install shape. Staged is the default because a live runtime resolves its lazy imports through
  // `node_modules/<pkg>`; in-place is the opt-out for a machine without room for a second tree.
  assert.equal(parseArgs([], {}).inPlace, false, "the default install is staged");
  assert.equal(parseArgs(["--in-place"], {}).inPlace, true);
  assert.equal(parseArgs(["--staged"], {}).inPlace, false, "the default can be spelled out");
  assert.match(formatOptions(parseArgs(["--in-place"], {})), /install=in-place \(--in-place\)/);
  assert.match(formatOptions(parseArgs([], {})), /install=staged/, "the first line says which shape is running");
});

test("npm 11 swallows a flag written without `--`; the script reads npm's own record of it", () => {
  // Measured on the user's transcript: `npm run ci:safe --keep-runtime` printed
  // `npm warn Unknown cli config "--keep-runtime"`, ran the script with no arguments, and stopped the
  // runtime the flag was asking to keep. A silently lost flag is the bug this pins.
  const swallowed = parseArgs([], { npm_config_stop_runtime: "true", npm_config_stop_server: "true", npm_config_no_sweep: "true", npm_config_cwd: "/tmp/other-checkout" });
  assert.equal(swallowed.stopRuntime, true);
  assert.equal(swallowed.stopServer, true);
  assert.equal(swallowed.sweep, false);
  assert.equal(swallowed.cwd, "/tmp/other-checkout");
  assert.match(formatOptions(swallowed), /from npm_config_stop_runtime/);

  const legacy = parseArgs([], { npm_config_keep_runtime: "true" });
  assert.equal(legacy.stopRuntime, false, "npm's record of --keep-runtime cannot mean 'stop' either");

  const argvWins = parseArgs(["--no-sweep"], { npm_config_no_sweep: "false" });
  assert.equal(argvWins.sweep, false, "an explicit argv flag beats npm's record");
  assert.equal(parseArgs([], { npm_config_in_place: "true" }).inPlace, true, "npm's record of --in-place picks the install shape");
  assert.equal(parseArgs(["--staged"], { npm_config_in_place: "true" }).inPlace, false, "and an explicit --staged beats it");
  assert.match(formatOptions(parseArgs([], { npm_config_in_place: "true" })), /install=in-place \(--in-place\) \[from npm_config_in_place\]/);
  assert.equal(parseArgs([], { npm_config_staged: "true" }).inPlace, false);
  assert.equal(parseArgs([], { npm_config_force: "true" }).force, false, "npm owns `force`; this script's --force is argv-only");
  assert.equal(parseArgs([], {}).stopRuntime, false, "an empty env changes nothing");
});

test("the default run leaves the runtime running, and says what it is now serving", async () => {
  const dir = checkoutWithTree();
  const { calls, options, hooks } = harness(dir);
  let askedToStop = 0;
  hooks.stopRuntime = async () => { askedToStop += 1; return { stopped: true, pid: 4242 }; };
  try {
    const report = await reinstall(options, hooks);
    assert.equal(report.ok, true, `the install completed: ${report.blocked ?? ""}`);
    assert.equal(askedToStop, 0, "the runtime's graceful stop was never asked for");
    assert.equal(report.steps.find((step) => step.name === "runtime").result, "kept");
    const log = calls.log.join("\n");
    assert.match(log, /runtime=keep running \(default\)/, "the run states the resolved options, first line");
    assert.match(log, /left running/);
    assert.match(log, /npm run runtime:stop/, "and names the command that moves the daemon");
    assert.doesNotMatch(log, /this script stopped it/, "the old sentence is gone: with the default it was a lie");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--stop-runtime asks for the graceful stop, by name, and the report says so", async () => {
  const dir = checkoutWithTree();
  const { calls, options, hooks } = harness(dir);
  const reasons = [];
  hooks.stopRuntime = async ({ reason }) => { reasons.push(reason); return { stopped: true, pid: 4242 }; };
  options.stopRuntime = true;
  try {
    const report = await reinstall(options, hooks);
    assert.equal(report.ok, true);
    assert.deepEqual(reasons, ["dependency reinstall (npm run ci:safe --stop-runtime)"], "the stop is asked through the app's own path, and says why");
    assert.equal(report.steps.find((step) => step.name === "runtime").result, "stopped");
    const log = calls.log.join("\n");
    assert.match(log, /runtime=stop \(--stop-runtime\)/);
    assert.match(log, /stopped \(--stop-runtime\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stopRuntimeForCheckout: the default asks for nothing, the opt-in asks once", async () => {
  const dir = checkoutWithTree();
  const state = stateDir();
  const env = { PI_RUNTIME_STATE_DIR: state };
  const calls = [];
  try {
    const kept = await stopRuntimeForCheckout({ cwd: dir, env, stop: async () => { calls.push("stop"); return { stopped: true, pid: 1 }; } });
    assert.equal(kept.stopped, false);
    assert.equal(kept.skipped, true, "the runtime is left running");
    assert.deepEqual(calls, [], "nothing was asked of it");
    assert.match(kept.reason, /--stop-runtime/, "and the reason names the way to ask");

    const stopped = await stopRuntimeForCheckout({ cwd: dir, stopRuntime: true, env, stop: async () => { calls.push("stop"); return { stopped: true, pid: 7 }; } });
    assert.deepEqual(calls, ["stop"]);
    assert.equal(stopped.stopped, true);
  } finally {
    for (const path of [dir, state]) rmSync(path, { recursive: true, force: true });
  }
});

test("the parked tree is named `node_modules.trash-…`, so a later run can find it", async () => {
  // An earlier shape appended the prefix to `node_modules.` and produced
  // `node_modules.node_modules.trash-…`. The sweep only removed the exact path it had just made, so a
  // tree left by an interrupted run was invisible to `listParked` and stayed in the checkout forever.
  const dir = checkoutWithTree();
  const { options, hooks } = harness(dir);
  const leftover = join(dir, "node_modules.trash-20260101T000000-1");
  mkdirSync(join(leftover, "next"), { recursive: true });
  writeFileSync(join(leftover, "next", "package.json"), "{}");
  try {
    const report = await reinstall(options, hooks);
    assert.equal(report.ok, true);
    const swap = report.steps.find((step) => step.name === "swap");
    assert.match(swap.parked, /node_modules\.trash-\d{8}T\d{6}-\d+$/);
    assert.ok(!swap.parked.includes("node_modules.node_modules"), `the name is not doubled: ${swap.parked}`);
    assert.deepEqual(listParked({ dir }), [], "this run's tree and the interrupted run's leftover are both swept");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
