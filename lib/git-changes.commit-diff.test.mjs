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
const fileAccess = await jiti.import("./file-access.ts");

const GIT_ENV = {
  ...process.env,
  LC_ALL: "C",
  GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
};
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: GIT_ENV });
const head = (repo) => git(repo, "rev-parse", "HEAD").trim();

/**
 * A repository on a real history, so a commit's diff is answered by git and not
 * by an opinion about the working tree.
 *
 * `git log` shape (oldest first):
 *   1 `initial`  adds `base.ts`, `notes.md`, `image.png` (binary), `gone.ts`
 *   2 `edit`     modifies `base.ts`, deletes `gone.ts`, renames `notes.md` → `notes-v2.md`
 *   3 `second`   adds `added.ts`
 *
 * The root commit is the initial-commit case, the merge is its own test, and
 * `untouched` is a path every commit left alone.
 */
async function history() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pi-commit-diff-")));
  const repo = path.join(root, "repo");
  await fs.mkdir(repo, { recursive: true });
  git(repo, "init", "--initial-branch=main", "--quiet");
  git(repo, "config", "user.name", "Pi Test");
  git(repo, "config", "user.email", "pi-test@example.com");

  await fs.writeFile(path.join(repo, "base.ts"), "export const one = 1;\nexport const two = 2;\n");
  await fs.writeFile(path.join(repo, "notes.md"), "# Notes\n\nthe original note\n");
  await fs.writeFile(path.join(repo, "image.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
  await fs.writeFile(path.join(repo, "gone.ts"), "export const removed = true;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "initial");
  const rootSha = head(repo);

  await fs.writeFile(path.join(repo, "base.ts"), "export const one = 1;\nexport const two = 3;\n");
  await fs.rm(path.join(repo, "gone.ts"));
  git(repo, "mv", "notes.md", "notes-v2.md");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "edit");
  const editSha = head(repo);

  await fs.writeFile(path.join(repo, "added.ts"), "export const three = 3;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "second");
  const secondSha = head(repo);

  fileAccess.allowFileRoot(root);
  gitChanges.invalidateGitChangesCache();
  return { root, repo, rootSha, editSha, secondSha, at: (name) => path.join(repo, name) };
}

const diff = (repo, filePath, ref) => gitChanges.getGitFileDiff(repo, filePath, ref);

test("a commit's modified file answers with the commit's change, not the working tree's", async () => {
  const { repo, editSha, at } = await history();
  // The working tree is clean at the tip, so a diff built from the working tree's
  // status has nothing to say about a file this commit changed.
  const answer = await diff(repo, at("base.ts"), editSha);
  assert.equal(answer.supported, true);
  assert.equal(answer.status, "modified", "the commit's own record is the authority on its status");
  assert.equal(answer.original, "export const one = 1;\nexport const two = 2;\n", "the parent's copy is the left side");
  assert.equal(answer.modified, "export const one = 1;\nexport const two = 3;\n", "the commit's copy is the right side");
  assert.match(answer.patch ?? "", /-\export const two = 2;/, "and the patch is this path's, with the hunk git made");
});

test("a file the commit added has no earlier side", async () => {
  const { repo, secondSha, at } = await history();
  const answer = await diff(repo, at("added.ts"), secondSha);
  assert.equal(answer.supported, true);
  assert.equal(answer.status, "added");
  assert.equal(answer.original, "", "the empty string is the honest answer, and paints a whole add");
  assert.equal(answer.modified, "export const three = 3;\n");
});

test("a deleted file is displayable when it is gone from the working tree", async () => {
  const { repo, editSha, at } = await history();
  const target = at("gone.ts");
  await assert.rejects(fs.stat(target), "the file is off the disk — that is the case this test is about");
  const answer = await diff(repo, target, editSha);
  assert.equal(answer.supported, true);
  assert.equal(answer.status, "deleted", "the panel's deleted-file affordance reads this field");
  assert.equal(answer.original, "export const removed = true;\n");
  assert.equal(answer.modified, "", "nothing is the right side of a deletion");
});

test("a rename names both paths, and its pair is the diff git has no hunks for", async () => {
  const { repo, editSha, at } = await history();
  const answer = await diff(repo, at("notes-v2.md"), editSha);
  assert.equal(answer.supported, true);
  assert.equal(answer.status, "renamed");
  assert.equal(answer.original, "# Notes\n\nthe original note\n", "the left side is the file's copy at the OLD path");
  assert.equal(answer.modified, "# Notes\n\nthe original note\n");
  // A pure rename has no hunks — git's whole patch is `similarity index 100%` —
  // so the pair is the answer, and the pane says "no content changed, the name did".
  assert.equal(answer.patch, undefined, "no hunks, so no patch is carried");

  // The reader may open the path that no longer survives. The record is matched by
  // git's pathspec, which names the pair, so the rename shows from either side.
  const oldSide = await diff(repo, at("notes.md"), editSha);
  assert.equal(oldSide.supported, true);
  assert.equal(oldSide.status, "renamed");
  assert.equal(oldSide.original, "# Notes\n\nthe original note\n");
});

test("a commit that did not touch the file answers that there is no diff of it", async () => {
  const { repo, secondSha, at } = await history();
  // `added.ts` is the only file of `second`. The shape this test replaces asked
  // for the commit's patch unscoped as a fallback, so this answer was the whole
  // commit — and a file with no change of its own showed every other file's change.
  const answer = await diff(repo, at("base.ts"), secondSha);
  assert.equal(answer.supported, false, "no diff of this file, and no borrowed patch");
  assert.equal(answer.patch, undefined);
});

test("the initial commit has no parent, and its files read as wholly added", async () => {
  const { repo, rootSha, at } = await history();
  const answer = await diff(repo, at("base.ts"), rootSha);
  assert.equal(answer.supported, true);
  assert.equal(answer.status, "added");
  assert.equal(answer.original, "", "no parent, so no left side — not a missing side");
  assert.equal(answer.modified, "export const one = 1;\nexport const two = 2;\n");
});

test("a binary file has no text diff, and paints no bytes as text", async () => {
  const { repo, rootSha, at } = await history();
  const answer = await diff(repo, at("image.png"), rootSha);
  assert.equal(answer.supported, false, "git has no hunks for it, and a side with a NUL byte is not carried");
  assert.ok(!String(answer.modified ?? "").includes("\0"), "no raw bytes travel to the pane");
});

test("a merge is answered against its first parent, the way a hosting site shows one file of a merge", async () => {
  const { repo, at } = await history();
  git(repo, "checkout", "-q", "-b", "side", "HEAD");
  await fs.writeFile(path.join(repo, "base.ts"), "export const one = 1;\nexport const two = 3;\nexport const side = true;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "side change");
  git(repo, "checkout", "-q", "main");
  git(repo, "merge", "--no-ff", "--quiet", "-m", "merge side", "side");
  const mergeSha = head(repo);

  const answer = await diff(repo, at("base.ts"), mergeSha);
  assert.equal(answer.supported, true);
  assert.equal(answer.status, "modified", "the merge's own record for the path, against the first parent");
  assert.equal(answer.modified.includes("side"), true);
});

test("the working-tree diff keeps its shape: the index's side beside the file on disk", async () => {
  const { repo, at } = await history();
  await fs.writeFile(at("base.ts"), "export const one = 1;\nexport const two = 9;\n");
  const answer = await diff(repo, at("base.ts"));
  assert.equal(answer.supported, true);
  assert.equal(answer.status, "modified");
  assert.equal(answer.original, "export const one = 1;\nexport const two = 3;\n", "the committed copy at the tip is the left side");
  assert.equal(answer.modified, "export const one = 1;\nexport const two = 9;\n", "the disk's copy is the right side");
});

test("a path outside the repository is refused, and a name that is not a commit is refused", async () => {
  const { repo, root, editSha } = await history();
  const outside = await diff(repo, path.join(root, "outside.ts"), editSha);
  assert.equal(outside.supported, false);
  const badRef = await diff(repo, path.join(repo, "base.ts"), "HEAD~1; rm -rf /");
  assert.equal(badRef.supported, false, "a ref git cannot resolve answers nothing, and git never sees a shell string");
});

/**
 * The commit's record is matched by the **path**, and git prints a non-ASCII path
 * quoted unless the command says otherwise. A record that never matches is answered
 * as "no diff of this file", so a Chinese-named or space-named file the commit
 * changed would refuse to open — a refusal with no cause the reader can see.
 */
test("a commit's record matches a path git prints quoted (spaces, non-ASCII, a folder)", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pi-commit-diff-unicode-")));
  const repo = path.join(root, "repo");
  await fs.mkdir(path.join(repo, "目录"), { recursive: true });
  git(repo, "init", "--initial-branch=main", "--quiet");
  git(repo, "config", "user.name", "Pi Test");
  git(repo, "config", "user.email", "pi-test@example.com");
  const relative = path.join("目录", "中 文 名.md");
  const absolute = path.join(repo, relative);
  await fs.writeFile(absolute, "первый\none\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "initial");
  await fs.writeFile(absolute, "первый\none changed\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "edit");

  const answer = await diff(repo, absolute, head(repo));
  assert.equal(answer.supported, true, "the file the commit changed opens as a diff");
  assert.equal(answer.status, "modified");
  assert.equal(answer.original, "первый\none\n");
  assert.equal(answer.modified, "первый\none changed\n");
  assert.match(answer.patch ?? "", /@@/, "and the patch is the commit's change of this file");
  await fs.rm(root, { recursive: true, force: true });
});
/**
 * The Git view's Stash tab asks for a file's diff by the shelf's entry name
 * (`stash@{n}`), the way the panel lists it. The entry is a commit whose first
 * parent is HEAD at the shelve, so the file's two sides are the shelve's copy and
 * the copy the shelve lifted out of — and the answer must be that change, never
 * the working tree's (the tree is clean: the change is in the shelf).
 */
test("a shelf file named by stash@{n} answers with the shelf's own change", async () => {
  const { repo, at } = await history();
  await fs.writeFile(path.join(repo, "base.ts"), "export const one = 1;\nexport const two = 9;\n");
  git(repo, "stash", "push", "--quiet", "-m", "Shelve: base.ts");
  const answer = await diff(repo, at("base.ts"), "stash@{0}");
  assert.equal(answer.supported, true, "the shelf entry opens as a diff of its file");
  assert.equal(answer.status, "modified");
  assert.equal(answer.original, "export const one = 1;\nexport const two = 3;\n", "the left side is HEAD at the shelve — the tip the shelve lifted out of");
  assert.equal(answer.modified, "export const one = 1;\nexport const two = 9;\n", "the right side is the shelved copy");
  assert.match(answer.patch ?? "", /export const two = 9/, "the patch is the shelf's change of this file");
});

test("a shelf file added by the shelve paints wholly added, as a commit's addition does", async () => {
  const { repo, at } = await history();
  await fs.writeFile(path.join(repo, "fresh.ts"), "export const fresh = true;\n");
  git(repo, "add", "-A");
  git(repo, "stash", "push", "--quiet", "--include-untracked", "-m", "Shelve: fresh");
  const answer = await diff(repo, at("fresh.ts"), "stash@{0}");
  assert.equal(answer.supported, true, "a file that entered the repo in the shelve opens");
  assert.equal(answer.status, "added");
  assert.equal(answer.original, "", "the first parent has no copy");
  assert.equal(answer.modified, "export const fresh = true;\n");
});

test("a shelf entry that is gone and a ref that is neither hash nor stash shape answer unsupported", async () => {
  const { repo, at } = await history();
  const gone = await diff(repo, at("base.ts"), "stash@{7}");
  assert.equal(gone.supported, false, "an entry the stash list does not have shows nothing");
  const notARef = await diff(repo, at("base.ts"), "HEAD --output=/tmp/evil");
  assert.equal(notARef.supported, false, "a loose string never reaches git as an argument list");
});


test("historical commit diffs read complete text sides larger than 1 MiB", async () => {
  const { repo, at } = await history();
  const filePath = at("large.ts");
  const original = "before 0123456789 0123456789 0123456789\\n".repeat(40_000);
  const modified = original.replace("before", "after");
  await fs.writeFile(filePath, original);
  git(repo, "add", "--", "large.ts");
  git(repo, "commit", "--quiet", "-m", "large baseline");
  await fs.writeFile(filePath, modified);
  git(repo, "add", "--", "large.ts");
  git(repo, "commit", "--quiet", "-m", "large edit");

  assert.ok(Buffer.byteLength(original) > 1024 * 1024);
  const answer = await diff(repo, filePath, head(repo));
  assert.equal(answer.supported, true);
  assert.equal(answer.original, original);
  assert.equal(answer.modified, modified);
});
