import { scrubGitShimFromPath } from "../../scripts/test-git.mjs";
scrubGitShimFromPath();

// The commits log is a graph of branches, remotes and tags — never the shelf.
//
// Reported: after a worktree branch was merged into `test-merge/test-merge-pi-desk-main`,
// the panel showed **two commits above the branch**:
//
//   On test-merge/test-merge-pi-desk-main: Shelve: tsconfig.json
//   index on test-merge/test-merge-pi-desk-main: a4ae19ce merge: Settings > Editor …
//
// Those are not merge commits, and the merge did not make them. A Shelve is
// `git stash push`, and git writes two commits per shelf (the stash commit and
// its index parent) on `refs/stash`. The panel's history page asked for
// everything with `git log --all`, and `--all` is every ref under `refs/` —
// `refs/stash` included — so the pair landed at the top of the graph, where no
// row menu can act on it and where a reader can only read it as "the merge added
// commits". Measured in the reported repository: `git rev-list --all --count`
// 2515 against `git rev-list --branches --remotes --tags --count` 2513, and the
// two extra rows were exactly that pair.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { createOrigin, createRepo, createSandbox, git } from "./test-helpers.mjs";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { GitService } = await jiti.import("./git-service.ts");

function serviceFor(repo) {
  return new GitService({
    workTreeRoot: repo,
    gitDir: path.join(repo, ".git"),
    commonDir: path.join(repo, ".git"),
  });
}

async function commitFile(repo, name, content, message) {
  await fs.writeFile(path.join(repo, name), content);
  git(repo, "add", name);
  git(repo, "commit", "-q", "-m", message);
}

test("the history page walks branches, remotes and tags, and a shelf stays off it", async () => {
  const { root } = await createSandbox();
  const repo = await createRepo(root);
  await createOrigin(root, repo);

  // A commit only a **local branch** carries.
  git(repo, "checkout", "-q", "-b", "feature");
  await commitFile(repo, "feature.ts", "export const added = 1;\n", "the feature commit");
  git(repo, "checkout", "-q", "main");

  // A commit only a **remote-tracking** ref carries: pushed, then the local
  // branch is gone, so only `--remotes` reaches it.
  git(repo, "checkout", "-q", "-b", "gone-locally");
  await commitFile(repo, "pushed.ts", "export const pushed = 1;\n", "the pushed-only commit");
  git(repo, "push", "-q", "-u", "origin", "gone-locally");
  git(repo, "checkout", "-q", "main");
  git(repo, "branch", "-D", "gone-locally");

  // A commit only a **tag** carries: committed on a detached HEAD, then tagged.
  git(repo, "checkout", "-q", "--detach");
  await commitFile(repo, "tagged.ts", "export const tagged = 1;\n", "the tagged commit");
  git(repo, "tag", "v2");
  git(repo, "checkout", "-q", "main");

  // The shelf: the commit panel's Shelve of one file, the reported message.
  await fs.writeFile(path.join(repo, "app.ts"), "export const value = 2;\n");
  git(repo, "stash", "push", "-u", "-m", "Shelve: app.ts");
  assert.match(git(repo, "stash", "list"), /Shelve: app\.ts/, "the shelf really exists — the page must hide it, not the repository");

  const service = serviceFor(repo);
  const subjects = (await service.getLog({})).map((row) => row.subject);

  for (const subject of ["initial commit", "the feature commit", "the pushed-only commit", "the tagged commit"]) {
    assert.ok(subjects.includes(subject), `${subject} is on the page — the scopes are every branch, remote and tag, not HEAD alone`);
  }
  const shelfRows = subjects.filter((subject) =>
    subject.startsWith("On ") || subject.startsWith("index on ") || subject.includes("Shelve: app.ts"),
  );
  assert.deepEqual(shelfRows, [], "git's two shelf commits are not history: refs/stash is no branch, and the shelf is read on the commit page (getShelves)");

  // The graph is the same page with lanes; it must drop the pair too.
  const graph = await service.getGraphTopology({});
  const graphSubjects = graph.graphData.commits.map((row) => row.subject);
  assert.ok(graphSubjects.length > 0, "the graph answers with rows");
  assert.deepEqual(
    graphSubjects.filter((subject) => subject?.startsWith("index on ") || subject?.startsWith("On ")),
    [],
    "the graph carries no shelf row either",
  );
});

test("a merge is git's own merge: it leaves no shelf and no extra commit behind", async () => {
  const { root } = await createSandbox();
  const repo = await createRepo(root);
  git(repo, "checkout", "-q", "-b", "feature");
  await commitFile(repo, "feature.ts", "export const added = 1;\n", "the feature commit");
  git(repo, "checkout", "-q", "main");

  await serviceFor(repo).merge("feature");

  assert.equal(git(repo, "stash", "list").trim(), "",
    "nothing was shelved: the merge is `git merge --no-edit` and the app never stashes on the user's behalf");
  const parents = git(repo, "rev-list", "--parents", "-n", "1", "HEAD").trim().split(/\s+/);
  assert.ok(parents.length <= 3, "HEAD is one commit with at most two parents — no extra commit above the branch");
  const subjects = (await serviceFor(repo).getLog({})).map((row) => row.subject);
  assert.equal(subjects[0], "the feature commit", "the top of the history page is the merged work, not a stash row");
});
