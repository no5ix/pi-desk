import { scrubGitShimFromPath } from "../scripts/test-git.mjs";
scrubGitShimFromPath();

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const gitChanges = await jiti.import("./git-changes.ts");
const fileWrite = await jiti.import("./file-write.ts");
const fileAccess = await jiti.import("./file-access.ts");

const GIT_ENV = { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: GIT_ENV });

/** A repository with one commit and a clean tree, inside an allowed root. */
async function sandbox(name = "repo") {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pi-git-status-")));
  const repo = path.join(root, name);
  await fs.mkdir(repo, { recursive: true });
  git(repo, "init", "--initial-branch=main", "--quiet");
  git(repo, "config", "user.name", "Pi Test");
  git(repo, "config", "user.email", "pi-test@example.com");
  await fs.writeFile(path.join(repo, "tracked.ts"), "export const one = 1;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "initial");
  fileAccess.allowFileRoot(root);
  gitChanges.invalidateGitChangesCache();
  return { root, repo };
}

/**
 * The explorer's change marks, and what they cost.
 *
 * One status read is three git processes: the toplevel, `status --porcelain
 * --untracked-files=all`, and `diff --numstat HEAD` for the +/− counts. Opening
 * the Files panel, switching project, switching session and flipping the hidden
 * switch each asked for all three, twice over in React's development double
 * effect, and the topbar's branch chip asks for the same toplevel on every one of
 * its own reads.
 *
 * So the answer is memoised for a second and the repository root for thirty, and
 * the app drops the memo at its own writes: the file writer, an upload, and every
 * git mutation behind `invalidateGitWorkspace`. A change the app made is on the
 * tree on the next read; a change made outside the app is noticed within a second.
 */
test("the status is a short memo, and the reader's refresh is a fresh look", async () => {
  const { repo } = await sandbox();

  const clean = await gitChanges.getGitStatus(repo);
  assert.equal(clean.isGitRepository, true);
  assert.deepEqual(clean.files, [], "a committed tree has no marks");

  // Something changed outside the app.
  await fs.writeFile(path.join(repo, "scratch.ts"), "export const two = 2;\n");

  const memo = await gitChanges.getGitStatus(repo);
  assert.deepEqual(memo, clean, "inside the window the answer is the memo — that is the saving, and it is a second long");

  const fresh = await gitChanges.getGitStatus(repo, { fresh: true });
  assert.deepEqual(fresh.files.map((file) => path.basename(file.filePath)), ["scratch.ts"], "the refresh asks git");
  assert.equal(fresh.files[0].status, "untracked");
  assert.ok(fresh.additions > 0, "and the line counts come with it");

  gitChanges.invalidateGitChangesCache(repo);
  const after = await gitChanges.getGitStatus(repo);
  assert.deepEqual(after.files.map((file) => path.basename(file.filePath)), ["scratch.ts"], "invalidating is the door");
});

test("a save the app made is on the tree on the next read", async () => {
  // The memo's one real risk: the editor writes, and the marks lag it. The writer
  // drops the memo of the folder it wrote in, so the tree never shows the world
  // before its own save.
  const { repo } = await sandbox("saved");
  const target = path.join(repo, "written.ts");

  const before = await gitChanges.getGitStatus(repo);
  assert.deepEqual(before.files, []);

  const saved = await fileWrite.writeProjectFile(target, "export const three = 3;\n", {});
  assert.equal(saved.ok, true, "the app's own writer wrote the file");

  const after = await gitChanges.getGitStatus(repo);
  assert.deepEqual(after.files.map((file) => path.basename(file.filePath)), ["written.ts"],
    "the write invalidated the memo of its folder: no window of stale marks");
});

test("a repository's root is remembered, and a checkout added outside the app is noticed", async () => {
  const { root, repo } = await sandbox("roots");
  const nested = path.join(repo, "src", "deep");
  await fs.mkdir(nested, { recursive: true });

  assert.equal(await gitChanges.findRepositoryRoot(nested), repo, "a folder deep in a checkout knows its root");
  const plain = path.join(root, "plain");
  await fs.mkdir(plain, { recursive: true });
  assert.equal(await gitChanges.findRepositoryRoot(plain), null, "a folder git does not know answers null");

  // The positive answer is the one that is memoised, and the counters are the proof.
  const before = gitChanges.gitChangesCacheStats().rootReads;
  assert.equal(await gitChanges.findRepositoryRoot(nested), repo);
  assert.equal(gitChanges.gitChangesCacheStats().rootReads, before, "the root of a folder the app already asked about is not asked again");

  git(plain, "init", "--initial-branch=main", "--quiet");
  assert.equal(
    await gitChanges.findRepositoryRoot(plain),
    plain,
    "a checkout that appears is on the next read: a `null` is never memoised, because the only way it moves is into a root",
  );

  // The window still ends on its own for a root that moved (a checkout removed).
  gitChanges.invalidateGitChangesCache(plain);
  assert.equal(await gitChanges.findRepositoryRoot(nested), repo, "invalidateGitChangesCache() leaves the answer the same when nothing moved");
});

test("the memos report what they saved", async () => {
  const { repo } = await sandbox("stats");
  gitChanges.invalidateGitChangesCache();
  const empty = gitChanges.gitChangesCacheStats();
  await gitChanges.getGitStatus(repo);
  const read = gitChanges.gitChangesCacheStats();
  assert.equal(read.statusReads, empty.statusReads + 1, "a real read is counted");
  assert.equal(read.rootReads, empty.rootReads + 1, "with its toplevel");
  await gitChanges.getGitStatus(repo);
  const hit = gitChanges.gitChangesCacheStats();
  assert.equal(hit.statusHits, empty.statusHits + 1, "the second read is a hit");
  assert.equal(hit.statusReads, read.statusReads, "and asks git nothing");
});

test("a folder that is not a repository is not remembered as one", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pi-git-not-yet-")));
  const plain = path.join(root, "not-a-repo");
  await fs.mkdir(plain, { recursive: true });
  fileAccess.allowFileRoot(root);
  gitChanges.invalidateGitChangesCache();

  // The first look: no repository, and the answer the tree paints.
  const first = await gitChanges.getGitStatus(plain);
  assert.equal(first.isGitRepository, false);
  assert.equal(await gitChanges.findRepositoryRoot(plain), null);

  // A checkout appears in that same folder — `git init` in a terminal, the app
  // adding a project, a folder moving into the allowed roots. Nothing in the app
  // wrote a file, so no invalidation runs, and none is needed: a "no" is never
  // memoised, because the only way it moves is into a "yes".
  git(plain, "init", "--initial-branch=main", "--quiet");
  git(plain, "config", "user.name", "Pi Test");
  git(plain, "config", "user.email", "pi-test@example.com");
  await fs.writeFile(path.join(plain, "brand-new.ts"), "export const one = 1;\n");

  const second = await gitChanges.getGitStatus(plain);
  assert.equal(second.isGitRepository, true, "the repository that appeared is on the next read, not after a minute");
  assert.equal(second.files.length, 1);
  assert.equal((await gitChanges.findRepositoryRoot(plain)), plain);

  // A "yes" is memoised, and it is the answer that can afford to be.
  const memoised = await gitChanges.getGitStatus(plain);
  assert.equal(memoised.isGitRepository, true);
  await fs.rm(root, { recursive: true, force: true });
  gitChanges.invalidateGitChangesCache();
});
