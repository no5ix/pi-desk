/**
 * `AI Merge`'s git half (`mergeWithAgentHandoff`).
 *
 * The three answers the branch menu's item is built on, run against real git
 * repositories in a temp directory: a merge git finishes, a merge git stops on
 * (and must leave **mid-merge** for the session that finishes it), and a merge
 * git refuses (which must leave nothing to finish).
 */
import { describe, it } from "node:test";
import * as assert from "node:assert";
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { GitService } from "../../git/git-service";

const execFileAsync = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" },
  });
  return stdout.trim();
}

function serviceFor(repo: string): GitService {
  return new GitService({
    workTreeRoot: repo,
    gitDir: path.join(repo, ".git"),
    commonDir: path.join(repo, ".git"),
  });
}

/** A repository on `main`, one commit, clean tree. */
async function initRepo(name: string): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `pi-ai-merge-${name}-`));
  await git(root, "init", "-b", "main");
  await git(root, "config", "user.name", "Pi Merge Test");
  await git(root, "config", "user.email", "merge-test@example.com");
  await fs.writeFile(path.join(root, "shared.txt"), "one\n");
  await git(root, "add", "shared.txt");
  await git(root, "commit", "-m", "initial");
  return root;
}

async function commitOn(root: string, branch: string, contents: string): Promise<void> {
  await git(root, "checkout", "-b", branch);
  await fs.writeFile(path.join(root, "shared.txt"), contents);
  await git(root, "add", "shared.txt");
  await git(root, "commit", "-m", `${branch} change`);
  await git(root, "checkout", "main");
}

describe("GitService.mergeWithAgentHandoff", () => {
  it("merges cleanly and reports the merge, leaving no merge state", async () => {
    const root = await initRepo("clean");
    try {
      await commitOn(root, "feature", "one\nfeature\n");
      const outcome = await serviceFor(root).mergeWithAgentHandoff("feature");

      assert.strictEqual(outcome.status, "merged");
      assert.strictEqual(outcome.currentBranch, "main");
      assert.strictEqual(outcome.targetBranch, "feature");
      assert.deepStrictEqual(outcome.conflicts, []);
      // The branch is in: its commit is an ancestor of HEAD and its content is
      // in the working tree, and there is nothing left to finish.
      await git(root, "merge-base", "--is-ancestor", "feature", "HEAD");
      assert.strictEqual(await fs.readFile(path.join(root, "shared.txt"), "utf8"), "one\nfeature\n");
      await assert.rejects(() => execFileAsync("git", ["rev-parse", "--verify", "MERGE_HEAD"], { cwd: root }));
      assert.strictEqual((await git(root, "status", "--porcelain")).trim(), "", "a clean merge leaves a clean tree");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("leaves a conflicted merge mid-merge, with the conflicted paths", async () => {
    const root = await initRepo("conflict");
    try {
      await commitOn(root, "feature", "one\nfeature side\n");
      await fs.writeFile(path.join(root, "shared.txt"), "one\nmain side\n");
      await git(root, "add", "shared.txt");
      await git(root, "commit", "-m", "main change");

      const outcome = await serviceFor(root).mergeWithAgentHandoff("feature");

      assert.strictEqual(outcome.status, "conflicts");
      assert.strictEqual(outcome.currentBranch, "main");
      assert.deepStrictEqual(outcome.conflicts, ["shared.txt"]);
      // The handoff is the point: the session that finishes the merge needs the
      // state git stopped in, so the merge is not aborted behind the reader's back.
      assert.strictEqual(await git(root, "rev-parse", "--verify", "MERGE_HEAD").then(() => "merging"), "merging");
      assert.match(outcome.message, /CONFLICT|error/i);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("reports a merge git refuses, with its words and nothing left behind", async () => {
    const root = await initRepo("refused");
    try {
      await commitOn(root, "feature", "one\nfeature\n");
      // An uncommitted change to the very file the merge would write: git
      // refuses to start, and the answer is git's own sentence — not a session,
      // because there is no merge to finish.
      await fs.writeFile(path.join(root, "shared.txt"), "one\nworking tree\n");

      const outcome = await serviceFor(root).mergeWithAgentHandoff("feature");

      assert.strictEqual(outcome.status, "failed");
      assert.deepStrictEqual(outcome.conflicts, []);
      assert.match(outcome.message, /local changes|would be overwritten/i, "git's own words");
      await assert.rejects(() => execFileAsync("git", ["rev-parse", "--verify", "MERGE_HEAD"], { cwd: root }));
      assert.strictEqual(await fs.readFile(path.join(root, "shared.txt"), "utf8"), "one\nworking tree\n", "the user's uncommitted work is untouched");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("says what git said when the branch was already in", async () => {
    const root = await initRepo("uptodate");
    try {
      await commitOn(root, "feature", "one\nfeature\n");
      await serviceFor(root).mergeWithAgentHandoff("feature");
      const second = await serviceFor(root).mergeWithAgentHandoff("feature");

      assert.strictEqual(second.status, "merged");
      assert.match(second.message, /Already up to date/i);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
