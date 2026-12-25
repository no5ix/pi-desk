import { scrubGitShimFromPath } from "../scripts/test-git.mjs";
scrubGitShimFromPath();

import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { stripRemotePrefix, matchRemoteRefs, partitionBranchList, switchBranch, checkoutOverwriteRefusal } =
  await jiti.import("./worktree.ts");

test("stripRemotePrefix extracts the branch name after the remote", async () => {
  assert.equal(stripRemotePrefix("origin/feature/x"), "feature/x");
  assert.equal(stripRemotePrefix("upstream/main"), "main");
  // No remote prefix (or a lone "/x") → null
  assert.equal(stripRemotePrefix("main"), null);
  assert.equal(stripRemotePrefix("/x"), null);
  assert.equal(stripRemotePrefix(""), null);
});

test("matchRemoteRefs finds refs whose branch part matches, across remotes", async () => {
  const refs = ["origin/main", "origin/feature/x", "upstream/feature/x", "origin/feature/x/y"];
  assert.deepEqual(matchRemoteRefs(refs, "main"), ["origin/main"]);
  assert.deepEqual(matchRemoteRefs(refs, "feature/x"), ["origin/feature/x", "upstream/feature/x"]);
  assert.deepEqual(matchRemoteRefs(refs, "missing"), []);
});

test("partitionBranchList splits local from remote-only branches", async () => {
  const result = partitionBranchList(
    ["main", "feature/x"],
    ["origin/main", "origin/feature/x", "origin/feature/y", "origin/HEAD", "upstream/feature/y", "upstream/feature/z"],
  );
  // Remote-only names are deduped across remotes and have no local branch.
  assert.deepEqual(result.remoteOnly, ["feature/y", "feature/z"]);
  assert.deepEqual(result.local, ["main", "feature/x"]);
});

test("switchBranch checks out local, remote-only, and rejects bad names", async (t) => {
  const gitAvailable = (() => {
    try {
      execFileSync("git", ["--version"], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  })();
  if (!gitAvailable) return t.skip("git not available");

  const dir = mkdtempSync(join(tmpdir(), "pi-worktree-switch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const run = (cwd, ...args) =>
    execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  const initRepo = (path) => {
    execFileSync("git", ["init", "-b", "main", path], { stdio: "ignore" });
    run(path, "config", "user.email", "test@example.com");
    run(path, "config", "user.name", "Test");
    return path;
  };

  const src = initRepo(join(dir, "src"));
  run(src, "commit", "--allow-empty", "-m", "main commit");
  run(src, "checkout", "-b", "feature/rag");
  run(src, "commit", "--allow-empty", "-m", "rag commit");
  run(src, "checkout", "main");

  // Clone sees origin/feature/rag but has no local feature/rag yet.
  const cloneDir = join(dir, "clone");
  execFileSync("git", ["clone", src, cloneDir], { stdio: "ignore" });

  // Remote-only branch: creates a local tracking branch.
  await switchBranch(cloneDir, "feature/rag");
  assert.equal(run(cloneDir, "rev-parse", "--abbrev-ref", "HEAD"), "feature/rag");
  assert.equal(run(cloneDir, "config", "branch.feature/rag.remote"), "origin");

  // Local branch: plain checkout.
  await switchBranch(cloneDir, "main");
  assert.equal(run(cloneDir, "rev-parse", "--abbrev-ref", "HEAD"), "main");

  // Unknown branch → error, HEAD untouched.
  await assert.rejects(switchBranch(cloneDir, "does-not-exist"), /Branch not found/);
  assert.equal(run(cloneDir, "rev-parse", "--abbrev-ref", "HEAD"), "main");

  // Names that git would parse as options are rejected outright.
  await assert.rejects(switchBranch(cloneDir, "--upload-pack=x"), /Invalid branch name/);
});

test("checkoutOverwriteRefusal names the dirty files git would overwrite", () => {
  const tracked = [
    "error: Your local changes to the following files would be overwritten by checkout:",
    "\tpi-desk-conf.json",
    "\tsrc/index.ts",
    "Please commit your changes or stash them before you switch branches.",
    "Aborting",
  ].join("\n");
  assert.equal(
    checkoutOverwriteRefusal(tracked, "test/2-for-full-test"),
    "Cannot switch to test/2-for-full-test: uncommitted changes: pi-desk-conf.json, src/index.ts would be overwritten. Commit or stash them first.",
  );
  const untracked = "error: Untracked working tree file 'notes.md' would be overwritten by checkout.";
  assert.equal(
    checkoutOverwriteRefusal(untracked, "main"),
    "Cannot switch to main: uncommitted changes: notes.md would be overwritten. Commit or stash them first.",
  );
  // Any other git failure keeps git's own words.
  assert.equal(checkoutOverwriteRefusal("error: pathspec 'nope' did not match", "main"), null);
});

test("switchBranch refuses a dirty checkout with the files named, and stays put", async (t) => {
  const gitAvailable = (() => { try { execFileSync("git", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } })();
  if (!gitAvailable) return t.skip("git not available");
  const dir = mkdtempSync(join(tmpdir(), "pi-worktree-dirty-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  const repo = join(dir, "repo");
  execFileSync("git", ["init", "-b", "wt/orig", repo], { stdio: "ignore" });
  run(repo, "config", "user.email", "test@example.com");
  run(repo, "config", "user.name", "Test");
  // A tracked file, a target branch that changes it, then a dirty edit on the
  // original branch — the pi-desk-conf.json shape: the switch must refuse,
  // name the file, and leave the checkout where it was.
  writeFileSync(join(repo, "conf.json"), "mode=list\n");
  run(repo, "add", "conf.json");
  run(repo, "commit", "-m", "base");
  run(repo, "checkout", "-b", "test/target");
  writeFileSync(join(repo, "conf.json"), "mode=target\n");
  run(repo, "commit", "-am", "target");
  run(repo, "checkout", "wt/orig");
  writeFileSync(join(repo, "conf.json"), "mode=calendar\n");
  await assert.rejects(
    switchBranch(repo, "test/target"),
    /Cannot switch to test\/target: uncommitted changes: conf\.json would be overwritten\. Commit or stash them first\./,
  );
  assert.equal(run(repo, "rev-parse", "--abbrev-ref", "HEAD"), "wt/orig");
  assert.equal(run(repo, "status", "--porcelain"), "M conf.json"); // run() trims the porcelain's leading space
});
