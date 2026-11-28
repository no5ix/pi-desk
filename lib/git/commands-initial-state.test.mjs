import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { createOrigin, createRepo, createSandbox, loadGitModules } from "./test-helpers.mjs";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });

/**
 * The Git panel's opening state, in one answer.
 *
 * The panel used to ask for its six pieces of state in six requests, each of
 * which resolved the same repository on the server. The snapshot is one request
 * whose slices answer for themselves — and the point of the exercise is that
 * opening the panel must not touch the network: no `git fetch`, no remote, no
 * credential prompt. The history, the tags, the worktrees and the working tree
 * belong to the views that ask for them, so the header never waits on a graph
 * walk.
 */
async function setup() {
  const sandbox = await createSandbox();
  const modules = await loadGitModules();
  const repoRoot = await createRepo(sandbox.root, "repo");
  await createOrigin(sandbox.root, repoRoot);
  modules.fileAccess.allowFileRoot(sandbox.root);
  const run = (command, params, repoId) => modules.commands.runGitCommand({ cwd: repoRoot, repoId, command, params });
  return { ...sandbox, ...modules, repoRoot, run };
}

/** Record every git command the snapshot runs, by argv. */
async function watchingGit() {
  const core = await jiti.import("./core/git-executor.ts");
  const calls = [];
  const prototype = core.GitExecutor.prototype;
  const originals = {};
  for (const method of ["text", "buffer", "lines", "withInput"]) {
    if (typeof prototype[method] !== "function") continue;
    originals[method] = prototype[method];
    prototype[method] = function (args, ...rest) {
      calls.push([...args].join(" "));
      return originals[method].call(this, args, ...rest);
    };
  }
  // `inspectGitRepo` and the project probe call git directly, so this watch is
  // the executor's methods: the snapshot's own git traffic.
  return { calls, restore: () => { Object.assign(prototype, originals); } };
}

test("the snapshot answers the panel's opening state in one call", async () => {
  const { run, repoRoot } = await setup();
  await fs.writeFile(path.join(repoRoot, "app.ts"), "export const value = 2;\n");

  const state = await run("getGitInitialState", {});
  assert.equal(typeof state.at, "number", "the answer is stamped, so a stale one can be recognised");
  assert.equal(state.repoId, repoRoot, "and names the repository it read");

  assert.equal(state.branches.ok, true);
  assert.ok(state.branches.data.some((branch) => branch.isCurrent && branch.name === "main"), "the branch list is what the header shows");
  assert.equal(state.remoteBranches.ok, true);
  assert.deepEqual(state.remoteBranches.data.map((group) => group.remote), ["origin"], "the remote groups are the server's shape, per remote");
  assert.ok(state.remoteBranches.data[0].branches.includes("main"));

  assert.equal(state.mergeState.ok, true);
  assert.equal(state.mergeState.data.isMerging, false, "a clean checkout says so: the merge banner stays out of the way");
  assert.equal(state.rebaseState.ok, true);
  assert.equal(state.rebaseState.data.isRebasing, false, "an ordinary checkout says so, and the banner stays out of the way");
  assert.equal(state.cherryPickState.ok, true);
  assert.equal(state.cherryPickState.data.isCherryPicking, false);
  assert.equal(state.conflicts.ok, true);
  assert.deepEqual(state.conflicts.data, [], "a dirty tree is not a conflict");
});

test("opening the panel asks git nothing over the network", async () => {
  const { run } = await setup();
  const watcher = await watchingGit();
  try {
    await run("getGitInitialState", {});
    const network = watcher.calls.filter((argv) => /\b(fetch|pull|push|ls-remote)\b/.test(argv));
    assert.deepEqual(network, [], `the snapshot is local git only, saw: ${watcher.calls.join(" | ")}`);
    assert.ok(watcher.calls.some((argv) => /for-each-ref/.test(argv) || /rev-parse/.test(argv)), "it does read the repository");
  } finally {
    watcher.restore();
  }
});

test("one unreadable slice is that view's own failure, not a panel that shows nothing", async () => {
  const { run, errors } = await setup();
  const service = await jiti.import("./git-service.ts");
  const original = service.GitService.prototype.getBranches;
  service.GitService.prototype.getBranches = async () => {
    throw new errors.BranchShiftError(errors.BranchShiftErrorCode.GIT_ERROR, "git for-each-ref died");
  };
  try {
    const state = await run("getGitInitialState", {});
    assert.equal(state.branches.ok, false, "the branch list failed, in git's words");
    assert.match(state.branches.error.message, /for-each-ref died/);
    assert.equal(state.branches.error.code, errors.BranchShiftErrorCode.GIT_ERROR);
    // The remote groups are derived from the branch list, so that view reports
    // the same failure; the work-tree state is read apart and is answered.
    assert.equal(state.remoteBranches.ok, false);
    assert.equal(state.mergeState.ok, true, "the merge, rebase and cherry-pick reads are their own");
    assert.equal(state.rebaseState.ok, true);
    assert.equal(state.cherryPickState.ok, true);
    assert.equal(state.conflicts.ok, true, "and so is the conflict list");
  } finally {
    service.GitService.prototype.getBranches = original;
  }
});

test("the snapshot is the panel's command, and the history is not part of it", async () => {
  // The expensive reads stay lazy: a snapshot that walked the graph would make
  // the header slower, not faster.
  const { commands } = await setup();
  const list = commands.listGitCommands();
  assert.ok(list.includes("getGitInitialState"));
  for (const lazy of ["getGraphData", "getLog", "getTags", "getRepos", "getStatus", "getWorkingTreeChanges", "getCommitFiles", "getDiff"]) {
    assert.ok(list.includes(lazy), `${lazy} is still a command of its own, asked by the view that needs it`);
  }
});
