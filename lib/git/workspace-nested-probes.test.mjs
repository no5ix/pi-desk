import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { addWorktree, createRepo, createSandbox, loadGitModules } from "./test-helpers.mjs";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const core = await jiti.import("./core/git-executor.ts");

const PROBE = "--is-inside-work-tree";

/** Watch every `rev-parse --is-inside-work-tree` the discovery layer runs, in which folder. */
function watchProbes() {
  const original = core.GitExecutor.prototype.text;
  const calls = [];
  core.GitExecutor.prototype.text = function (args, ...rest) {
    calls.push({ cwd: this.rootPath, args: [...args].join(" ") });
    return original.call(this, args, ...rest);
  };
  return {
    /** The child-folder probes: the question a plain folder is asked. */
    probes: () => calls.filter((call) => call.args.includes(PROBE)),
    restore: () => {
      core.GitExecutor.prototype.text = original;
    },
  };
}

async function setup(name = "proj") {
  const sandbox = await createSandbox();
  const modules = await loadGitModules();
  const repoRoot = await createRepo(sandbox.root, name);
  modules.fileAccess.allowFileRoot(sandbox.root);
  return { ...sandbox, ...modules, repoRoot };
}

/**
 * What it costs to discover the repositories of a folder.
 *
 * Discovery takes the cwd's own checkout, its worktrees, and the repositories
 * nested directly inside it. The nested part used to run `git rev-parse
 * --is-inside-work-tree` in every child folder, one at a time: a project root of
 * this size is fifteen git processes on the Git panel's first paint — and inside
 * a work tree a plain child can only resolve to the parent's own root, which
 * discovery has already read and deduplicates by work-tree root. The processes
 * were spent to agree with a known answer.
 *
 * A nested checkout always carries a `.git` entry — a directory for a clone, a
 * gitdir link for a worktree or a submodule — so on a repository root only the
 * children that carry one are asked. Outside a work tree (a folder of projects)
 * every child is asked, as before: that is the case the switcher exists for.
 */
test("a repository root does not ask git about its plain child folders", async () => {
  const { workspace, repoRoot } = await setup();
  for (const name of ["src", "docs", "tools", "scripts"]) {
    await fs.mkdir(path.join(repoRoot, name), { recursive: true });
  }
  await addWorktree(repoRoot, path.join(repoRoot, "wt-feature"), "feature");

  const watcher = watchProbes();
  try {
    workspace.invalidateGitWorkspace();
    const found = await workspace.discoverWorkspaceRepos(repoRoot);
    const probes = watcher.probes();
    assert.deepEqual(
      probes.map((probe) => path.basename(probe.cwd)).sort(),
      ["wt-feature"],
      "only the child with a `.git` of its own is a candidate; a plain folder inside a work tree is not a repository",
    );
    assert.equal(found.currentId, repoRoot, "the cwd's own checkout is still the current one");
    const listed = found.repos.map((repo) => repo.rootPath);
    assert.ok(listed.includes(repoRoot), "the checkout itself is listed");
    assert.ok(listed.includes(path.join(repoRoot, "wt-feature")), "the nested worktree is listed");
    assert.ok(found.repos.find((repo) => repo.rootPath === path.join(repoRoot, "wt-feature"))?.isWorktree, "and marked as a worktree");
  } finally {
    watcher.restore();
  }
});

test("a folder of projects asks every child, and finds the repositories among them", async () => {
  // The other half: a workspace container is not a repository, so a child's
  // answer is news. The nested-checkout case must keep working.
  const { workspace, repoRoot } = await setup("first");
  const container = path.join(path.dirname(repoRoot), "container");
  const second = path.join(container, "second");
  const third = path.join(container, "third");
  for (const dir of [second, third, path.join(container, "notes")]) await fs.mkdir(dir, { recursive: true });
  for (const dir of [second, third]) {
    // A bare `git init` fixture per project.
    const { execFileSync } = await import("node:child_process");
    execFileSync("git", ["-C", dir, "init", "--initial-branch=main", "--quiet"]);
  }

  const watcher = watchProbes();
  try {
    workspace.invalidateGitWorkspace();
    const found = await workspace.discoverWorkspaceRepos(container);
    const probes = watcher.probes().map((probe) => path.basename(probe.cwd)).sort();
    assert.deepEqual(probes, ["notes", "second", "third"], "outside a work tree every child is asked");
    assert.equal(found.currentId, null, "the container is not a repository");
    assert.deepEqual(found.repos.map((repo) => repo.rootPath).sort(), [second, third].sort());
  } finally {
    watcher.restore();
  }
});

test("the probes run together, not one after another", async () => {
  // Fifteen children asked one at a time is fifteen process latencies added up;
  // asked a few at a time, the folder costs the slowest one. The order of the
  // answer must not depend on which probe finished first.
  const { workspace, root } = await setup("container-host");
  const container = path.join(root, "container-order");
  const created = [];
  const { execFileSync } = await import("node:child_process");
  for (let index = 0; index < 12; index += 1) {
    const dir = path.join(container, `p${String(index).padStart(2, "0")}`);
    await fs.mkdir(dir, { recursive: true });
    execFileSync("git", ["-C", dir, "init", "--initial-branch=main", "--quiet"]);
    created.push(dir);
  }
  const started = [];
  const original = core.GitExecutor.prototype.text;
  core.GitExecutor.prototype.text = function (args, ...rest) {
    if ([...args].join(" ").includes(PROBE)) started.push(this.rootPath);
    return original.call(this, args, ...rest);
  };
  try {
    workspace.invalidateGitWorkspace();
    const found = await workspace.discoverWorkspaceRepos(container);
    assert.deepEqual(found.repos.map((repo) => repo.rootPath), created, "the list is in directory order, whatever order the probes finished in");
    assert.equal(started.length, created.length, "every child was asked exactly once");
  } finally {
    core.GitExecutor.prototype.text = original;
  }
});

test("a warm discovery asks nothing, and clearing asks again", async () => {
  const { workspace, repoRoot } = await setup();
  await fs.mkdir(path.join(repoRoot, "src"), { recursive: true });
  const watcher = watchProbes();
  try {
    workspace.invalidateGitWorkspace();
    const first = await workspace.discoverWorkspaceRepos(repoRoot);
    const cold = watcher.probes().length;
    const second = await workspace.discoverWorkspaceRepos(repoRoot);
    assert.equal(watcher.probes().length, cold, "the warm read runs no git probe at all");
    assert.deepEqual(second, first, "and answers the same");
    workspace.invalidateGitWorkspace(repoRoot);
    await workspace.discoverWorkspaceRepos(repoRoot);
    assert.equal(watcher.probes().length, cold, "after a mutation the read is a real read again");
  } finally {
    watcher.restore();
  }
});

test("a folder with no repositories is scanned once, not once per command", async () => {
  const { workspace, fileAccess, root } = await setup("repo-in-a-corner");
  const container = path.join(root, "many");
  for (let index = 0; index < 8; index += 1) {
    await fs.mkdir(path.join(container, `plain-${index}`), { recursive: true });
  }
  fileAccess.allowFileRoot(container);
  workspace.invalidateGitWorkspace();

  // Every command on a folder that is not a repository resolves through here, and
  // outside a work tree every child is a candidate. The refusal itself is never
  // memoised — a checkout appears in ways the app cannot be told about — so the
  // scan of the children is what carries the repeat: a list, with a short window,
  // not a per-command answer the panel is lied to about.
  const watch = watchProbes();
  try {
    const first = await workspace.discoverWorkspaceRepos(container);
    assert.equal(first.currentId, null, "the container is not a checkout");
    assert.equal(first.repos.length, 0, "and it contains none");
    const firstProbes = watch.probes().length;
    assert.ok(firstProbes >= 8, `the children are asked once: ${firstProbes} probes`);

    const second = await workspace.discoverWorkspaceRepos(container);
    assert.equal(second.repos.length, 0);
    assert.equal(watch.probes().length, firstProbes, "the second discovery asks nothing: the scan of a folder's children is a memo, the folder's own status is not");

    workspace.invalidateGitWorkspace(container);
    await workspace.discoverWorkspaceRepos(container);
    assert.ok(watch.probes().length > firstProbes, "and the invalidation is the door");
  } finally {
    watch.restore();
  }
});
