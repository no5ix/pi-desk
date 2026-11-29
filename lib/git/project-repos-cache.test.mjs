import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { createRepo, createSandbox, git, loadGitModules } from "./test-helpers.mjs";

/** Session records whose `cwd`s are the app's projects, in the sandbox's agent directory. */
async function seedSessions(agentDir, cwds) {
  const dir = path.join(agentDir, "sessions", "seed");
  await fs.mkdir(dir, { recursive: true });
  await Promise.all(cwds.map((cwd, index) => fs.writeFile(
    path.join(dir, `session-${index}.jsonl`),
    `${JSON.stringify({ type: "session", version: 3, id: `project-cache-${index}`, timestamp: "2026-01-01T00:00:00.000Z", cwd })}\n`,
  )));
}

/**
 * The Git switcher's fallback project list.
 *
 * Reading it means the session scanner over every session record, then a
 * repository probe and a branch read per project folder. The panel's opening does
 * not ask for it at all — it rides with the switcher, and the shell passes the
 * sidebar's live list as a prop — so the server's copy is what a surface without
 * a sidebar reads, and it is read once, not once per request.
 *
 * The proof is the list's own content: a project whose repository disappears
 * mid-window keeps the answer it was given, and reloading is what notices.
 */
async function setup() {
  const sandbox = await createSandbox();
  const modules = await loadGitModules();
  const repoRoot = await createRepo(sandbox.root, "repo");
  await seedSessions(sandbox.agentDir, [repoRoot]);
  modules.fileAccess.allowFileRoot(sandbox.root);
  return { ...sandbox, ...modules, repoRoot };
}

test("the project list is a memo, and invalidating is the door", async () => {
  const { workspace, repoRoot } = await setup();

  const first = await workspace.listProjectRepos();
  const entry = first.find((project) => project.path === repoRoot);
  assert.deepEqual(
    { isRepo: entry.isRepo, branch: entry.branch, isWorktree: entry.isWorktree, name: entry.name },
    { isRepo: true, branch: "main", isWorktree: false, name: "repo" },
    "the cold read is the checkout, its branch and the sidebar's name",
  );

  // The repository is gone. The memo keeps the answer it gave, which is the
  // point of a memo — and the point of the door.
  await fs.rm(path.join(repoRoot, ".git"), { recursive: true, force: true });

  const warm = await workspace.listProjectRepos();
  assert.deepEqual(warm, first, "the warm read answers the same list: no rescan, no probe per project folder");

  workspace.invalidateProjectRepos();
  const after = await workspace.listProjectRepos();
  assert.deepEqual(
    { isRepo: after.find((p) => p.path === repoRoot).isRepo, branch: after.find((p) => p.path === repoRoot).branch },
    { isRepo: false, branch: null },
    "invalidateProjectRepos() reads it fresh: the project is still a project, marked as having no repository",
  );
});

test("a workspace invalidation reloads the project list with it", async () => {
  // `?refresh=1`, a worktree added, any repository mutation: they all call
  // `invalidateGitWorkspace`. The project list is a repository read too, so a
  // reload that cleared the checkouts and left a stale project list behind would
  // be the same bug wearing a different hat.
  const { workspace, repoRoot } = await setup();
  const cold = await workspace.listProjectRepos();
  assert.equal(cold.find((p) => p.path === repoRoot).isRepo, true);

  await fs.rm(path.join(repoRoot, ".git"), { recursive: true, force: true });
  workspace.invalidateGitWorkspace(repoRoot);

  const after = await workspace.listProjectRepos();
  assert.equal(after.find((p) => p.path === repoRoot).isRepo, false, "the per-folder invalidation drops the project list as well");

  // The global form, for completeness.
  await fs.mkdir(path.join(repoRoot, ".git"), { recursive: true });
  workspace.invalidateGitWorkspace();
  const restored = await workspace.listProjectRepos();
  assert.ok(Array.isArray(restored), "and the global form reads the list again");
});

/**
 * The repository a Git command resolves its `cwd` to, per `cwd` + `repoId`.
 *
 * The panel's opening burst asked six times in one tick, each pass a `realpath`
 * and a `git rev-parse`, so the resolution is memoised. The memo has one rule that
 * keeps it honest: it stores a repository, never the absence of one.
 */
test("a refused repository is never memoised; a resolved one is", async () => {
  const { workspace, repoRoot, root } = await setup();
  const plain = path.join(root, "not-a-repo-yet");
  await fs.mkdir(plain, { recursive: true });

  assert.equal(await workspace.resolveRepoRuntime(plain), null, "a folder that is not a checkout is refused");
  git(plain, "init", "--initial-branch=main", "--quiet");

  assert.ok(
    await workspace.resolveRepoRuntime(plain),
    "the checkout that appeared is reachable on the next command: a memoised refusal is a REPO_NOT_FOUND that outlives its reason",
  );

  const resolved = await workspace.resolveRepoRuntime(repoRoot);
  assert.ok(resolved, "a real checkout resolves");
  await fs.rm(path.join(repoRoot, ".git"), { recursive: true, force: true });
  assert.ok(
    await workspace.resolveRepoRuntime(repoRoot),
    "a resolution the app has is kept for its window — a checkout removed underneath a running panel does not cut the panel off mid-read",
  );
  workspace.invalidateGitWorkspace(repoRoot);
  assert.equal(
    await workspace.resolveRepoRuntime(repoRoot),
    null,
    "and the invalidation is the door: after a git mutation the memo is asked again",
  );
  await fs.rm(root, { recursive: true, force: true });
});
