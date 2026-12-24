import { scrubGitShimFromPath } from "../scripts/test-git.mjs";
scrubGitShimFromPath();

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { attachSessionProjectInfo } = await jiti.import("./session-reader.ts");
const { groupByProject } = await jiti.import("./project-group.ts");

const execFileAsync = promisify(execFile);

/** A repo with one live linked worktree, one folder a removal left behind, one that is gone. */
async function fixture(t) {
  const tempRoot = realpathSync(await mkdtemp(path.join(os.tmpdir(), "pi-web-project-info-")));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  const repo = path.join(tempRoot, "repo");
  const live = path.join(`${repo}-worktrees`, "wt-live");
  const husk = path.join(`${repo}-worktrees`, "wt-deleted");
  const gone = path.join(`${repo}-worktrees`, "wt-gone");

  await execFileAsync("git", ["init", repo]);
  await execFileAsync("git", ["-C", repo, "config", "user.name", "Pi Web Test"]);
  await execFileAsync("git", ["-C", repo, "config", "user.email", "pi-web-test@example.invalid"]);
  await execFileAsync("git", ["-C", repo, "config", "commit.gpgsign", "false"]);
  await writeFile(path.join(repo, "README.md"), "# test\n");
  await execFileAsync("git", ["-C", repo, "add", "README.md"]);
  await execFileAsync("git", ["-C", repo, "commit", "-m", "initial"]);
  await execFileAsync("git", ["-C", repo, "worktree", "add", "-b", "feature/live", live]);

  // The folder a removal left standing: known to no git, holding only the background-task
  // extension's log folder under `.pi/tasks` — the half of `git worktree remove` that the
  // delete does not finish.
  const logs = path.join(husk, ".pi", "tasks", "01a2383e-d520-72b2-b066-59fbaddc63f5-58982");
  await mkdir(logs, { recursive: true });
  await writeFile(path.join(logs, "report.txt"), "done\n");

  return { repo, live, husk, gone };
}

function row(id, cwd, modified) {
  return {
    path: path.join(cwd, "sessions", `${id}.jsonl`),
    id,
    cwd,
    created: modified,
    modified,
    messageCount: 1,
    firstMessage: "a prompt",
  };
}

test("the sidebar gains no project row for a worktree the user deleted", async (t) => {
  const { repo, live, husk, gone } = await fixture(t);
  const sessions = [
    row("main", repo, "2026-01-05T00:00:00.000Z"),
    row("live", live, "2026-01-04T00:00:00.000Z"),
    // Opening one of these is what used to make the project: the session names the deleted
    // worktree as its folder, and that folder answers `existsSync`.
    row("husk", husk, "2026-01-03T00:00:00.000Z"),
    row("gone", gone, "2026-01-02T00:00:00.000Z"),
  ];

  const attached = await attachSessionProjectInfo(sessions);
  const byId = new Map(attached.map((session) => [session.id, session]));
  const root = realpathSync(repo);

  // All four are the repo's sessions, so the Projects panel shows one row for the
  // repository, not one per worktree the user removed.
  for (const id of ["main", "live", "husk", "gone"]) {
    assert.equal(byId.get(id).projectRoot, root, `${id} groups with the repo`);
  }

  const groups = groupByProject(attached);
  assert.deepEqual(groups.map((group) => group.projectRoot), [root]);
  assert.deepEqual(groups[0].sessions.map((session) => session.id).sort(), ["gone", "husk", "live", "main"]);

  // A removed worktree's sessions are grouped, not hidden, and their rows keep the name
  // of the branch they ran on.
  assert.equal(byId.get("husk").branch, "wt-deleted");
  assert.equal(byId.get("husk").isWorktree, true);
  assert.equal(byId.get("husk").cwd, husk);
  // A checkout that stands is a worktree of the repo and keeps its real branch.
  assert.equal(byId.get("live").branch, "feature/live");
});
