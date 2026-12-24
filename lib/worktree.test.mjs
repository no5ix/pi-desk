import { scrubGitShimFromPath } from "../scripts/test-git.mjs";
scrubGitShimFromPath();

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { linkDirectory } from "../scripts/test-platform.mjs";
import { existsSync, realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";

const execFileAsync = promisify(execFile);

// Where a worktree's folder goes is a setting, so one inherited from the environment would move
// the checkouts these tests assert the place of.
delete process.env.PI_WEB_WORKTREE_BASE_SUFFIX;

async function loadSubject() {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url).import("./worktree.ts");
}

async function git(cwd, args) {
  await execFileAsync("git", ["-C", cwd, ...args]);
}

test("main and linked worktrees share one canonical project root", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-web-worktree-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  const repo = path.join(tempRoot, "repo");
  const linked = path.join(tempRoot, "linked");
  await execFileAsync("git", ["init", repo]);
  await git(repo, ["config", "user.name", "Pi Web Test"]);
  await git(repo, ["config", "user.email", "pi-web-test@example.invalid"]);
  await git(repo, ["config", "commit.gpgsign", "false"]);
  await writeFile(path.join(repo, "README.md"), "# test\n");
  await git(repo, ["add", "README.md"]);
  await git(repo, ["commit", "-m", "initial"]);
  await git(repo, ["worktree", "add", "-b", "feature/test", linked]);

  const { findCurrentWorktreePath, listWorktrees, resolveProject } = await loadSubject();
  const mainProject = await resolveProject(`${repo}${path.sep}`);
  const linkedProject = await resolveProject(linked);

  assert.equal(mainProject.isTopLevel, true);
  assert.equal(mainProject.isWorktree, false);
  assert.equal(linkedProject.isTopLevel, true);
  assert.equal(linkedProject.isWorktree, true);
  assert.equal(linkedProject.branch, "feature/test");
  assert.equal(mainProject.projectRoot, linkedProject.projectRoot);

  const worktrees = await listWorktrees(linked);
  const listedLinked = worktrees.find((worktree) => worktree.branch === "feature/test");
  assert.ok(listedLinked);
  assert.equal(findCurrentWorktreePath(worktrees, `${linked}${path.sep}`), listedLinked.path);
});

test("a removed worktree resolves back to the repo it branched from", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-web-worktree-removed-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  const repo = path.join(tempRoot, "repo");
  await execFileAsync("git", ["init", repo]);

  const { inferRemovedWorktree, resolveProject } = await loadSubject();

  // Both project resolution paths agree on the repo and the display branch.
  const removed = path.join(`${repo}-worktrees`, "pi-web-agent-abc");
  assert.equal(inferRemovedWorktree(removed)?.projectRoot, realpathSync(repo));
  assert.deepEqual(await resolveProject(removed), inferRemovedWorktree(removed));

  // A cwd that is gone for any other reason has no repo to fall back to.
  assert.equal(inferRemovedWorktree(path.join(tempRoot, "not-a-worktree-dir")), null);
  assert.equal(inferRemovedWorktree(path.join(`${tempRoot}-worktrees`, "orphan")), null);
});

test("a removed worktree's leftover folder is the repo's project, not a project of its own", async (t) => {
  const { tempRoot, repo, linked } = await linkedWorktree(t, "pi-web-worktree-husk-");
  const { inferRemovedWorktree, resolveProject } = await loadSubject();

  // The shape a half-finished removal leaves: git has deregistered the checkout, the
  // folder stands, and the only thing in it is the background-task extension's log
  // folder (`git worktree remove` deletes the folder, and this is what survives when
  // the delete half — the app's move to the Trash, a bulk delete — does not finish).
  const husk = path.join(`${repo}-worktrees`, "wt-report-fix");
  const logs = path.join(husk, ".pi", "tasks", "01a23b5d-8807-7754-b15f-ab53b75364a9-89347");
  await mkdir(logs, { recursive: true });
  await writeFile(path.join(logs, "report.txt"), "done\n");

  const project = await resolveProject(husk);
  // The sidebar groups by `projectRoot`, so this is the row: the repo it branched from,
  // never a `wt-report-fix` project of its own beside it.
  assert.equal(project.projectRoot, realpathSync(repo));
  assert.equal(project.removed, true);
  assert.equal(project.branch, "wt-report-fix");
  assert.equal(project.isWorktree, true);
  // Both resolution paths answer the same, so the session list and the routes agree.
  assert.deepEqual(project, inferRemovedWorktree(husk));

  // The removal's other shape: a full checkout whose `.git` file names a pruned
  // `.git/worktrees/<name>` record. git answers "not a git repository: (null)" for it.
  const stale = path.join(`${repo}-worktrees`, "wt-full-husk");
  await git(repo, ["worktree", "add", "-b", "feature/full-husk", stale]);
  const adminDir = path.join(repo, ".git", "worktrees", "wt-full-husk");
  await rm(stale, { recursive: true, force: true });
  await git(repo, ["worktree", "prune"]);
  await mkdir(stale, { recursive: true });
  await writeFile(path.join(stale, ".git"), `gitdir: ${adminDir}\n`);
  await writeFile(path.join(stale, "PROGRESS.md"), "a full checkout, known to no one\n");

  const staleProject = await resolveProject(stale);
  assert.equal(staleProject.projectRoot, realpathSync(repo));
  assert.equal(staleProject.removed, true);

  // A checkout that stands is never read as a removal: its own project identity, no `removed`.
  const live = await resolveProject(linked);
  assert.equal(live.projectRoot, realpathSync(repo));
  assert.equal(live.removed, undefined);
  assert.equal(live.branch, "feature/phantom");

  // git refusing to *read* a checkout (here `safe.directory`) is an ownership problem,
  // not a removal: reading it as one would move a live worktree's sessions to another
  // project and refuse to run in it. The machine's git config is ignored, as GitHub's
  // runners vouch for every path with `safe.directory = *`.
  const refused = path.join(`${repo}-worktrees`, "wt-refused");
  await git(repo, ["worktree", "add", "-b", "feature/refused", refused]);
  const saved = {
    GIT_TEST_ASSUME_DIFFERENT_OWNER: process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER,
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
    GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
  };
  process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = "1";
  process.env.GIT_CONFIG_GLOBAL = os.devNull;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  try {
    const refusedProject = await resolveProject(refused);
    assert.equal(refusedProject.removed, undefined);
    assert.equal(refusedProject.projectRoot, refused);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  // A plain non-git folder next to a repo infers nothing and stays its own project.
  const plain = path.join(tempRoot, "plain-dir");
  await mkdir(plain);
  assert.equal((await resolveProject(plain)).projectRoot, plain);
});

test("recognizes submodule and dirty-worktree removal errors as forceable", async () => {
  const { worktreeRemovalRequiresForce } = await loadSubject();

  assert.equal(worktreeRemovalRequiresForce("fatal: working trees containing submodules cannot be moved or removed"), true);
  assert.equal(worktreeRemovalRequiresForce("fatal: '/tmp/linked' contains modified or untracked files, use --force to delete it"), true);
  assert.equal(worktreeRemovalRequiresForce("fatal: worktree is dirty"), true);
  // A locked worktree needs `remove -f -f`; a single force would still fail.
  assert.equal(worktreeRemovalRequiresForce("fatal: cannot remove a locked working tree;\nuse 'remove -f -f' to override or unlock first"), false);
  assert.equal(worktreeRemovalRequiresForce("fatal: unrelated git failure"), false);
});

test("tells files a worktree still holds from submodules it contains", async () => {
  const { worktreeHasUncommittedFiles } = await loadSubject();

  assert.equal(worktreeHasUncommittedFiles("fatal: '/tmp/linked' contains modified or untracked files, use --force to delete it"), true);
  assert.equal(worktreeHasUncommittedFiles("fatal: worktree is dirty"), true);
  assert.equal(worktreeHasUncommittedFiles("fatal: working trees containing submodules cannot be moved or removed"), false);
  assert.equal(worktreeHasUncommittedFiles("fatal: unrelated git failure"), false);
});

test("forced worktree removal passes Git's force flag", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-web-worktree-force-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  const repo = path.join(tempRoot, "repo");
  const linked = path.join(tempRoot, "linked");
  await execFileAsync("git", ["init", repo]);
  await git(repo, ["config", "user.name", "Pi Web Test"]);
  await git(repo, ["config", "user.email", "pi-web-test@example.invalid"]);
  await git(repo, ["config", "commit.gpgsign", "false"]);
  await writeFile(path.join(repo, "README.md"), "# test\n");
  await git(repo, ["add", "README.md"]);
  await git(repo, ["commit", "-m", "initial"]);
  await git(repo, ["worktree", "add", "-b", "feature/force", linked]);
  await writeFile(path.join(linked, "untracked.txt"), "discard me\n");

  const { removeWorktree } = await loadSubject();
  await removeWorktree(repo, linked, true);
  assert.equal(existsSync(linked), false);
});

test("worktree removal accepts a path that runs through a link", async (t) => {
  // Git lists worktrees by their real path; macOS's tmpdir is a link to /private/var.
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-web-worktree-link-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  const repo = path.join(tempRoot, "repo");
  const alias = path.join(tempRoot, "alias");
  await execFileAsync("git", ["init", repo]);
  await git(repo, ["config", "user.name", "Pi Web Test"]);
  await git(repo, ["config", "user.email", "pi-web-test@example.invalid"]);
  await git(repo, ["config", "commit.gpgsign", "false"]);
  await writeFile(path.join(repo, "README.md"), "# test\n");
  await git(repo, ["add", "README.md"]);
  await git(repo, ["commit", "-m", "initial"]);
  await git(repo, ["worktree", "add", "-b", "feature/link", path.join(tempRoot, "linked")]);
  await linkDirectory(tempRoot, alias);

  const { removeWorktree } = await loadSubject();
  await removeWorktree(repo, path.join(alias, "linked"));
  assert.equal(existsSync(path.join(tempRoot, "linked")), false);
});

test("worktrees of bare clones group under their clone, not the folder holding them (#1049)", async (t) => {
  const tempRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), "pi-web-worktree-bare-")));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  const source = path.join(tempRoot, "source");
  await execFileAsync("git", ["init", source]);
  await git(source, ["config", "user.name", "Pi Web Test"]);
  await git(source, ["config", "user.email", "pi-web-test@example.invalid"]);
  await git(source, ["config", "commit.gpgsign", "false"]);
  await writeFile(path.join(source, "README.md"), "# test\n");
  await git(source, ["add", "README.md"]);
  await git(source, ["commit", "-m", "initial"]);

  // parent/repo1.git/worktree1 and parent/repo2.git/worktree1
  const parent = path.join(tempRoot, "parent");
  for (const name of ["repo1.git", "repo2.git"]) {
    await git(tempRoot, ["clone", "--bare", source, path.join(parent, name)]);
    await git(path.join(parent, name), ["worktree", "add", "-b", "worktree1", path.join(parent, name, "worktree1")]);
  }
  // The `.bare` layout: project/.git is a file pointing at project/.bare.
  const project = path.join(tempRoot, "project");
  await git(tempRoot, ["clone", "--bare", source, path.join(project, ".bare")]);
  await writeFile(path.join(project, ".git"), "gitdir: ./.bare\n");
  await git(project, ["worktree", "add", "-b", "feature", path.join(project, "feature")]);

  const { addWorktree, invalidateProjectCache, resolveProject } = await loadSubject();
  for (const name of ["repo1.git", "repo2.git"]) {
    const clone = path.join(parent, name);
    const linked = await resolveProject(path.join(clone, "worktree1"));
    assert.equal(linked.isWorktree, true);
    assert.equal(linked.projectRoot, clone);
    assert.equal((await resolveProject(clone)).projectRoot, clone);
  }
  assert.equal((await resolveProject(path.join(project, "feature"))).projectRoot, project);

  // A new worktree goes to that clone, beside it.
  const created = await addWorktree(path.join(parent, "repo1.git"), "created");
  assert.equal(created.path, path.join(parent, "repo1.git-worktrees", "created"));
  assert.equal((await resolveProject(created.path)).projectRoot, path.join(parent, "repo1.git"));

  // Its sessions stay in that project once the folder is gone.
  await rm(created.path, { recursive: true, force: true });
  invalidateProjectCache();
  assert.equal((await resolveProject(created.path)).projectRoot, path.join(parent, "repo1.git"));
});

async function linkedWorktree(t, prefix) {
  const tempRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  const repo = path.join(tempRoot, "repo");
  const linked = path.join(tempRoot, "linked");
  await execFileAsync("git", ["init", repo]);
  await git(repo, ["config", "user.name", "Pi Web Test"]);
  await git(repo, ["config", "user.email", "pi-web-test@example.invalid"]);
  await git(repo, ["config", "commit.gpgsign", "false"]);
  await writeFile(path.join(repo, "README.md"), "# test\n");
  await git(repo, ["add", "README.md"]);
  await git(repo, ["commit", "-m", "initial"]);
  await git(repo, ["worktree", "add", "-b", "feature/phantom", linked]);
  return { tempRoot, repo, linked };
}

/** Runs `fn` with a `git` on PATH that is killed before it answers. */
async function withKilledGit(t, tempRoot, fn) {
  const bin = path.join(tempRoot, "killed-bin");
  await mkdir(bin);
  await writeFile(path.join(bin, "git"), "#!/bin/sh\nkill -9 $$\n");
  await chmod(path.join(bin, "git"), 0o755);
  t.mock.method(console, "error", () => {});
  const savedPath = process.env.PATH;
  process.env.PATH = bin;
  try {
    return await fn();
  } finally {
    process.env.PATH = savedPath;
  }
}

test("a killed git is not cached as the worktree's project (phantom project)", { skip: process.platform === "win32" }, async (t) => {
  const { tempRoot, repo, linked } = await linkedWorktree(t, "pi-web-worktree-killed-");
  const { resolveProject } = await loadSubject();

  const degraded = await withKilledGit(t, tempRoot, () => resolveProject(linked));
  assert.equal(degraded.projectRoot, linked);
  assert.equal(degraded.isWorktree, false);

  // The failed run never entered the cache: the next request resolves again.
  const healed = await resolveProject(linked);
  assert.equal(healed.projectRoot, repo);
  assert.equal(healed.isWorktree, true);
  assert.equal(healed.branch, "feature/phantom");
});

test("a killed git during a background refresh keeps the stale project", { skip: process.platform === "win32" }, async (t) => {
  const { tempRoot, repo, linked } = await linkedWorktree(t, "pi-web-worktree-refresh-");
  const { resolveProject } = await loadSubject();
  assert.equal((await resolveProject(linked)).projectRoot, repo);
  globalThis.__piProjectCache.get(linked).expiresAt = 0;

  await withKilledGit(t, tempRoot, async () => {
    assert.equal((await resolveProject(linked)).projectRoot, repo);
    await Promise.allSettled(globalThis.__piProjectRefresh.values());
  });

  const kept = globalThis.__piProjectCache.get(linked).info;
  assert.equal(kept.projectRoot, repo);
  assert.equal(kept.isWorktree, true);
});

test("a removed worktree typed in another letter case resolves alike on both paths", async (t) => {
  const tempRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), "pi-web-worktree-case-")));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  const repo = path.join(tempRoot, "MyRepo");
  await execFileAsync("git", ["init", repo]);
  // Only a case-insensitive filesystem (macOS, Windows) finds `myrepo`.
  if (!existsSync(path.join(tempRoot, "myrepo"))) return t.skip("case-sensitive filesystem");

  const { inferRemovedWorktree, resolveProject } = await loadSubject();
  // The OS realpath would rewrite `myrepo` to `MyRepo`; Node's JS one, as realpathSync, does not.
  const removed = path.join(tempRoot, "myrepo-worktrees", "feat");
  assert.deepEqual(await resolveProject(removed), inferRemovedWorktree(removed));
});

test("simultaneous cold resolutions share one Git process per cwd", { skip: process.platform === "win32" }, async (t) => {
  const { tempRoot, repo, linked } = await linkedWorktree(t, "pi-web-worktree-shared-");
  const { resolveProject } = await loadSubject();
  const bin = path.join(tempRoot, "counting-bin");
  const calls = path.join(tempRoot, "calls");
  await mkdir(bin);
  await writeFile(path.join(bin, "git"), '#!/bin/sh\nprintf "call\\n" >> "$PI_TEST_GIT_CALLS"\nPATH="$PI_TEST_GIT_PATH" exec git "$@"\n', { mode: 0o755 });
  const savedPath = process.env.PATH;
  process.env.PI_TEST_GIT_PATH = savedPath ?? "";
  process.env.PI_TEST_GIT_CALLS = calls;
  process.env.PATH = bin;
  try {
    const results = await Promise.all(Array.from({ length: 8 }, () => resolveProject(linked)));
    assert.ok(results.every((project) => project.projectRoot === repo));
    assert.equal(await readFile(calls, "utf8"), "call\n");
  } finally {
    process.env.PATH = savedPath;
    delete process.env.PI_TEST_GIT_PATH;
    delete process.env.PI_TEST_GIT_CALLS;
  }
});

test("git's own answers are cached, outside a repository or not", async (t) => {
  const tempRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), "pi-web-worktree-plain-")));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  const { resolveProject } = await loadSubject();
  const errors = t.mock.method(console, "error", () => {});

  const plain = path.join(tempRoot, "plain");
  await mkdir(plain);
  assert.equal((await resolveProject(plain)).projectRoot, plain);
  assert.ok(globalThis.__piProjectCache.has(plain));

  // A permanent failure (here safe.directory refusing the repo) is cached too,
  // so a broken cwd does not spawn git and log on every session list.
  const { repo } = await linkedWorktree(t, "pi-web-worktree-dubious-");
  // Ignore the machine's git config: GitHub's runners vouch for every path
  // with `safe.directory = *`, which would defeat the ownership refusal.
  const saved = {
    GIT_TEST_ASSUME_DIFFERENT_OWNER: process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER,
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
    GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
  };
  process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = "1";
  process.env.GIT_CONFIG_GLOBAL = os.devNull;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  try {
    assert.equal((await resolveProject(repo)).isTopLevel, false);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  assert.ok(globalThis.__piProjectCache.has(repo));
  assert.equal(errors.mock.callCount(), 0);
});

async function gitOut(cwd, args) {
  return (await execFileAsync("git", ["-C", cwd, ...args])).stdout.trim();
}

test("New worktree checks out an existing branch, and names the checkout that already has it (#1431)", async (t) => {
  const { tempRoot, repo, linked } = await linkedWorktree(t, "pi-web-worktree-existing-");
  const origin = path.join(tempRoot, "origin");
  const clone = path.join(tempRoot, "clone");
  await git(tempRoot, ["clone", "--bare", repo, origin]);
  await git(origin, ["branch", "remote-only"]);
  await git(tempRoot, ["clone", origin, clone]);
  await git(clone, ["branch", "free"]);
  const { addWorktree, WorktreeBranchInUseError } = await loadSubject();

  // A local branch nobody has checked out: into the new worktree, not recreated.
  const free = await addWorktree(clone, "free");
  assert.equal(free.path, path.join(`${clone}-worktrees`, "free"));
  assert.equal(await gitOut(free.path, ["symbolic-ref", "HEAD"]), "refs/heads/free");
  // A branch only the remote has: a local one tracking it.
  const remote = await addWorktree(clone, "remote-only");
  assert.equal(await gitOut(remote.path, ["rev-parse", "--abbrev-ref", "@{upstream}"]), "origin/remote-only");

  const refusal = async (cwd, branch, worktreePath, missing = false) => {
    await assert.rejects(addWorktree(cwd, branch), (error) => {
      assert.ok(error instanceof WorktreeBranchInUseError, String(error));
      assert.equal(error.branch, branch);
      assert.equal(error.worktreePath, worktreePath);
      assert.equal(error.missing, missing);
      return true;
    });
  };
  // Checked out elsewhere: the main checkout, a worktree made by hand, one
  // made here (its folder is the new one's, so that is not what is reported).
  await refusal(repo, "feature/phantom", linked);
  await refusal(clone, await gitOut(clone, ["symbolic-ref", "--short", "HEAD"]), clone);
  await refusal(clone, "free", free.path);
  // A worktree whose folder is gone is not listed, and still holds its branch.
  await rm(linked, { recursive: true, force: true });
  await refusal(repo, "feature/phantom", linked, true);
});

test("New worktree again after its folder was deleted says so, not git's missing-worktree refusal (#1431)", async (t) => {
  const { repo } = await linkedWorktree(t, "pi-web-worktree-deleted-");
  const { addWorktree, listWorktrees, WorktreeBranchInUseError } = await loadSubject();
  const created = await addWorktree(repo, "foo");
  await rm(created.path, { recursive: true, force: true });
  assert.equal((await listWorktrees(repo)).some((worktree) => worktree.branch === "foo"), false);

  await assert.rejects(addWorktree(repo, "foo"), (error) => {
    assert.ok(error instanceof WorktreeBranchInUseError, String(error));
    assert.equal(error.worktreePath, created.path);
    assert.equal(error.missing, true);
    assert.match(error.message, /git worktree prune/);
    return true;
  });
  // Nothing was pruned: the entry is the user's to clear.
  assert.match(await gitOut(repo, ["worktree", "list", "--porcelain"]), /prunable/);
  await git(repo, ["worktree", "prune"]);
  assert.equal((await addWorktree(repo, "foo")).path, created.path);
});

test("PI_WEB_WORKTREE_BASE_SUFFIX names the folder a repository's checkouts go into", async (t) => {
  const { repo } = await linkedWorktree(t, "pi-web-worktree-suffix-");
  const { addWorktree, inferRemovedWorktree, invalidateProjectCache, resolveProject, resolveWorktreeBaseDir } = await loadSubject();

  const saved = process.env.PI_WEB_WORKTREE_BASE_SUFFIX;
  t.after(() => {
    if (saved === undefined) delete process.env.PI_WEB_WORKTREE_BASE_SUFFIX;
    else process.env.PI_WEB_WORKTREE_BASE_SUFFIX = saved;
  });

  const baseDirWith = (value) => {
    if (value === undefined) delete process.env.PI_WEB_WORKTREE_BASE_SUFFIX;
    else process.env.PI_WEB_WORKTREE_BASE_SUFFIX = value;
    return resolveWorktreeBaseDir(repo);
  };
  assert.equal(baseDirWith(undefined), `${repo}-worktrees`);
  assert.equal(baseDirWith("_wt"), `${repo}_wt`);
  assert.equal(baseDirWith("  _wt  "), `${repo}_wt`);
  assert.equal(baseDirWith(""), `${repo}-worktrees`);
  assert.equal(baseDirWith("   "), `${repo}-worktrees`);

  process.env.PI_WEB_WORKTREE_BASE_SUFFIX = "_wt";

  const created = await addWorktree(repo, "named");
  assert.equal(created.path, `${repo}_wt/named`);
  assert.equal(await gitOut(created.path, ["symbolic-ref", "HEAD"]), "refs/heads/named");
  // Grouping is unchanged: git answers the project from the new folder too.
  const live = await resolveProject(created.path);
  assert.equal(live.projectRoot, repo);
  assert.equal(live.isWorktree, true);
  assert.equal(live.branch, "named");

  // A gone checkout still names its repository: the lookup strips the same value.
  await rm(created.path, { recursive: true, force: true });
  invalidateProjectCache();
  assert.equal(inferRemovedWorktree(created.path)?.projectRoot, repo);
  assert.deepEqual(await resolveProject(created.path), inferRemovedWorktree(created.path));

  // A value the server no longer has leaves its checkouts untraced, as any worktree outside the
  // convention is; the default still reads back.
  delete process.env.PI_WEB_WORKTREE_BASE_SUFFIX;
  await git(repo, ["worktree", "prune"]);
  assert.equal(inferRemovedWorktree(`${repo}_wt/named`), null);
  const sibling = path.join(`${repo}-worktrees`, "unset");
  await git(repo, ["worktree", "add", "-b", "unset", sibling]);
  await rm(sibling, { recursive: true, force: true });
  await git(repo, ["worktree", "prune"]);
  assert.equal(inferRemovedWorktree(sibling)?.projectRoot, repo);

  // A value with separators names a folder inside the repository; a trailing one changes nothing.
  process.env.PI_WEB_WORKTREE_BASE_SUFFIX = "/wt/";
  assert.equal(resolveWorktreeBaseDir(repo), path.join(repo, "wt"));
  assert.equal(inferRemovedWorktree(path.join(repo, "wt", "gone"))?.projectRoot, repo);
});


test("removing a worktree whose folder is already gone prunes git's record and frees the branch", async (t) => {
  // The state the branch tree's multi-delete meets on the way to deleting a worktree's branch:
  // the checkout's folder was moved to the Trash by hand, its record is left in
  // `.git/worktrees/`, and that record is what still holds the branch — `git branch -d` refuses
  // it, and `git worktree remove` refuses a path that is not a working tree, so a removal asked
  // of this checkout could never answer at all. `git worktree prune` clears exactly the records
  // whose folders are gone and never touches a checkout that is standing, so here it *is* the
  // removal of a checkout that is already half gone.
  const { repo, linked } = await linkedWorktree(t, "pi-web-worktree-remove-gone-");
  const { addWorktree, removeWorktree, listWorktrees } = await loadSubject();
  const created = await addWorktree(repo, "gone-branch");
  await rm(created.path, { recursive: true, force: true });

  await removeWorktree(repo, created.path);

  assert.equal((await listWorktrees(repo)).some((worktree) => worktree.path === created.path), false,
    "git's record is gone, so the checkout is gone from every reader of the app");
  assert.equal(existsSync(linked), true, "and the checkout that is standing is untouched");
  assert.equal((await listWorktrees(repo)).some((worktree) => worktree.path === linked), true);
  // The branch is free: git deletes it now, which is the whole point of the removal.
  await git(repo, ["branch", "-D", "gone-branch"]);
});


test("the folder a removal leaves behind goes to the Trash, and one git already deleted is not an error", async (t) => {
  // `git worktree remove` deletes the folder it removes (measured: a clean checkout and
  // one carrying an ignored node_modules both leave nothing on disk). What it does not do
  // is guarantee that: for a checkout whose folder a running dev server has open, git
  // deregisters the worktree first and dies with "Directory not empty", so the answer the
  // user gets is a worktree gone from `git worktree list` and a multi-gigabyte folder still
  // in the file manager. The folder is what the removal still owes them, and it goes to the
  // system Trash — the rule every removed folder in the app follows.
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-web-worktree-trash-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  const leftover = path.join(tempRoot, "wt-leftover");
  const home = path.join(tempRoot, "home");
  const agentDir = path.join(tempRoot, "agent");
  await mkdir(path.join(leftover, "node_modules", "deep"), { recursive: true });
  await writeFile(path.join(leftover, "node_modules", "deep", "big.bin"), "held by a running server");
  await mkdir(home, { recursive: true });
  await mkdir(agentDir, { recursive: true });

  const { trashRemovedWorktreeFolder, trashableFolder } = await loadSubject();
  const moved = await trashRemovedWorktreeFolder(leftover, { platform: "darwin", home, agentDir });
  assert.equal(moved.error, null, moved.error);
  assert.equal(moved.moved, true);
  assert.equal(moved.target, path.join(home, ".Trash", "wt-leftover"));
  assert.equal(existsSync(leftover), false, "the checkout's folder is off the shelf the user is looking at");
  assert.equal(existsSync(path.join(moved.target, "node_modules", "deep", "big.bin")), true,
    "and it is in the Trash, where it can still be got back: nothing here erases a folder");

  // The common case: git deleted the folder itself, so there is nothing left to move and
  // the removal is finished, not an error to report.
  const gone = await trashRemovedWorktreeFolder(path.join(tempRoot, "already-gone"), { platform: "darwin", home, agentDir });
  assert.deepEqual(gone, { moved: false, target: null, error: null });

  // A folder the Trash cannot take (another volume, a name the fallback cannot free) is
  // reported with the folder's own path in the sentence, and left exactly where it is.
  const unwritable = path.join(tempRoot, "wt-unwritable");
  await mkdir(unwritable, { recursive: true });
  await chmod(tempRoot, 0o500);
  const failed = await trashRemovedWorktreeFolder(unwritable, { platform: "darwin", home: path.join(tempRoot, "home"), agentDir });
  await chmod(tempRoot, 0o700);
  assert.equal(failed.moved, false);
  assert.ok(failed.error && failed.error.includes(unwritable), failed.error);
  assert.equal(existsSync(unwritable), true, "a failed move leaves the folder alone");

  // The guard: the Trash step is never asked of a root, a home, or a bare name.
  assert.equal(trashableFolder(path.sep), false, "the filesystem root");
  assert.equal(trashableFolder(path.parse(process.cwd()).root), false, "this platform's root");
  assert.equal(trashableFolder(os.homedir()), false, "the user's home");
  assert.equal(trashableFolder(path.join(os.homedir(), "repo-worktrees", "topic")), true, "a worktree folder");
});

test("git's records of checkouts that are gone are pruned", async (t) => {
  // A checkout whose folder was taken away — by the app, whose Trash step moved it, or by
  // the user in the file manager — keeps its record in .git/worktrees/ until git prunes it,
  // and every reader of this app asks git which checkouts exist. So the removal ends with
  // the prune: it is what makes the branch picker's rows and the Worktrees list agree with
  // the disk on the next read.
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-web-worktree-prune-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  const repo = path.join(tempRoot, "repo");
  const linked = path.join(tempRoot, "linked");
  await execFileAsync("git", ["init", repo]);
  await git(repo, ["config", "user.name", "Pi Web Test"]);
  await git(repo, ["config", "user.email", "pi-web-test@example.invalid"]);
  await git(repo, ["config", "commit.gpgsign", "false"]);
  await writeFile(path.join(repo, "README.md"), "# test\n");
  await git(repo, ["add", "README.md"]);
  await git(repo, ["commit", "-m", "initial"]);
  await git(repo, ["worktree", "add", "-b", "feature/prune", linked]);
  // git lists a checkout by its real path (macOS's tmpdir is a link to /private/var).
  const linkedReal = await realpath(linked);
  const repoReal = await realpath(repo);

  // The folder goes by hand, the way the Trash step's outcome looks to git: a record with
  // no checkout behind it.
  await rm(linked, { recursive: true, force: true });
  const listed = (await execFileAsync("git", ["-C", repo, "worktree", "list", "--porcelain"])).stdout;
  assert.ok(listed.includes("worktree " + linkedReal), "git still records the checkout that is gone");
  assert.ok(listed.includes("prunable"), "and knows it is prunable");

  const { pruneWorktrees, listWorktrees } = await loadSubject();
  await pruneWorktrees(repo);

  const pruned = (await execFileAsync("git", ["-C", repo, "worktree", "list", "--porcelain"])).stdout;
  assert.ok(!pruned.includes("worktree " + linkedReal), "the record is gone");
  assert.ok(pruned.includes("worktree " + repoReal), "and the checkout that stands is untouched");
  const readers = await listWorktrees(repo);
  assert.deepEqual(readers.map((w) => w.path), [repoReal]);
});
