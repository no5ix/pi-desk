import { scrubGitShimFromPath } from "../../../scripts/test-git.mjs";
scrubGitShimFromPath();

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

// Where a worktree's folder goes is a setting, so one inherited from the environment would move
// the checkouts these tests assert the place of.
delete process.env.PI_WEB_WORKTREE_BASE_SUFFIX;

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const route = await jiti.import("./route.ts");
const fetchRoute = await jiti.import("./fetch/route.ts");

// Seed the allowed-roots cache so the route never scans the real session store.
function allowOnly(...roots) {
  globalThis.__piAllowedRootsCache = { roots: new Set(roots), expiresAt: Date.now() + 60_000 };
}

function call(handler, method, body) {
  return handler(new Request("http://localhost/api/worktrees", {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }));
}

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();

async function tempRepo(t) {
  // realpath: macOS tmpdir is a symlink and git reports real paths.
  const parent = realpathSync(await mkdtemp(path.join(os.tmpdir(), "pi-web-worktrees-route-")));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const repo = path.join(parent, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "commit.gpgsign", "false");
  await writeFile(path.join(repo, "README.md"), "hi\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  return { parent, repo };
}

test("every method refuses a cwd outside the allowed roots before running git", async (t) => {
  const { repo } = await tempRepo(t);
  allowOnly(path.join(os.tmpdir(), "somewhere-else"));

  const list = await route.GET(new Request(`http://localhost/api/worktrees?cwd=${encodeURIComponent(repo)}`));
  assert.equal(list.status, 403);
  assert.equal((await call(route.POST, "POST", { cwd: repo, branch: "feature" })).status, 403);
  assert.equal((await call(route.PUT, "PUT", { cwd: repo, branch: "main" })).status, 403);
  assert.equal((await call(route.DELETE, "DELETE", { cwd: repo, path: repo })).status, 403);
  assert.equal((await call(fetchRoute.POST, "POST", { cwd: repo })).status, 403);
  assert.equal(existsSync(`${repo}-worktrees`), false);
});

test("missing fields answer 400", async () => {
  allowOnly();
  assert.equal((await route.GET(new Request("http://localhost/api/worktrees"))).status, 400);
  assert.equal((await call(route.POST, "POST", { branch: "x" })).status, 400);
  assert.equal((await call(route.POST, "POST", { cwd: "/tmp" })).status, 400);
  assert.equal((await call(route.PUT, "PUT", { cwd: "/tmp", branch: 3 })).status, 400);
  assert.equal((await call(route.DELETE, "DELETE", { cwd: "/tmp" })).status, 400);
});

test("create, list, switch and remove a worktree inside an allowed repo", async (t) => {
  const { repo } = await tempRepo(t);
  allowOnly(repo);

  const created = await call(route.POST, "POST", { cwd: repo, branch: "feature/x" });
  assert.equal(created.status, 200);
  const { path: worktreePath, branch } = await created.json();
  assert.equal(branch, "feature/x");
  assert.equal(path.dirname(worktreePath), `${repo}-worktrees`);
  assert.equal(git(worktreePath, "branch", "--show-current"), "feature/x");

  const listed = await route.GET(new Request(`http://localhost/api/worktrees?cwd=${encodeURIComponent(repo)}&branches=1`));
  assert.equal(listed.status, 200);
  const listing = await listed.json();
  assert.equal(listing.isGit, true);
  assert.deepEqual(listing.worktrees.map((w) => w.path).sort(), [repo, worktreePath].sort());
  assert.ok(listing.branches.includes("main"));

  // Switching the main checkout in place, and refusing an option-like name.
  git(repo, "branch", "other");
  const switched = await call(route.PUT, "PUT", { cwd: repo, branch: "other" });
  assert.equal(switched.status, 200);
  assert.equal(git(repo, "branch", "--show-current"), "other");
  const optionLike = await call(route.PUT, "PUT", { cwd: repo, branch: "--orphan=evil" });
  assert.equal(optionLike.status, 400);
  assert.equal(git(repo, "branch", "--show-current"), "other");

  // A dirty worktree needs force; the main worktree is never removable.
  await writeFile(path.join(worktreePath, "dirty.txt"), "x");
  const dirty = await call(route.DELETE, "DELETE", { cwd: repo, path: worktreePath });
  assert.equal(dirty.status, 409);
  assert.equal((await dirty.json()).dirty, true);
  const forced = await call(route.DELETE, "DELETE", { cwd: repo, path: worktreePath, force: true });
  assert.equal(forced.status, 200);
  assert.equal(existsSync(worktreePath), false);
  // The answer carries the folder's fate too. git deleted the folder itself, so the Trash
  // step had nothing to move and reports no error; for a checkout whose folder a running
  // server has open, git deregisters it and dies with "Directory not empty", and the same
  // call moves what is left to the system Trash (the folder's own path is named when the
  // Trash will not take it — `lib/worktree.test.mjs` measures both fates).
  const forcedBody = await forced.json();
  assert.equal(forcedBody.success, true);
  assert.equal(forcedBody.trashed, false, "git took the folder itself, so there was nothing to move");
  assert.equal(forcedBody.trashTarget, null);
  assert.equal(forcedBody.trashError, null);
  // The removal ends with `git worktree prune`: git's own record of the checkout is gone,
  // so the branch picker and the Worktrees list read the checkouts that exist. A prune that
  // fails is reported and never undoes the removal.
  assert.equal(forcedBody.pruned, true);
  assert.equal(forcedBody.pruneError, null);
  const records = execFileSync("git", ["-C", repo, "worktree", "list", "--porcelain"], { encoding: "utf8" });
  assert.ok(!records.includes(`worktree ${worktreePath}`), "git no longer records the removed checkout");

  const main = await call(route.DELETE, "DELETE", { cwd: repo, path: repo, force: true });
  assert.equal(main.status, 400);
  assert.equal(existsSync(path.join(repo, "README.md")), true);
});

test("remove refuses a path that is not a worktree of the repository", async (t) => {
  const { repo, parent } = await tempRepo(t);
  allowOnly(repo);
  const stranger = path.join(parent, "stranger");
  execFileSync("git", ["init", "-q", stranger]);

  const response = await call(route.DELETE, "DELETE", { cwd: repo, path: stranger, force: true });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /Not a worktree of this repository/);
  assert.equal(existsSync(stranger), true);
});

test("a worktree removal frees its branch for `git branch -d`, and a folder emptied by hand is pruned", async (t) => {
  // The branch tree's multi-delete asks for both halves of a worktree branch in one press:
  // the checkout first, then the branch. This is the server half of that promise, measured
  // against real git — and the half the UI cannot assert for itself: while the checkout
  // stands, git refuses the branch ("used by worktree at …"), so the removal must leave the
  // branch deletable, not merely deregistered.
  const { repo } = await tempRepo(t);
  allowOnly(repo);

  const created = await (await call(route.POST, "POST", { cwd: repo, branch: "feature/bulk" })).json();
  assert.ok(created.path, JSON.stringify(created));
  assert.throws(() => git(repo, "branch", "-d", "feature/bulk"), /used by worktree|checked out/,
    "git's own guard, in front: the standing checkout holds the branch");

  const removed = await call(route.DELETE, "DELETE", { cwd: repo, path: created.path });
  const answer = await removed.json();
  assert.equal(removed.status, 200, JSON.stringify(answer));
  assert.equal(existsSync(created.path), false, "the checkout's folder is off the shelf");
  assert.equal(answer.pruned, true);

  // Freed: the command that just failed now answers, which is the whole point of the pair.
  assert.doesNotThrow(() => git(repo, "branch", "-d", "feature/bulk"),
    "the branch is deletable the moment its checkout is gone");

  // The half the batch meets on a real machine: the folder was moved to the Trash by hand,
  // git's record is what is left, and `git worktree remove` refuses a path that is not a
  // working tree. Prune is the removal of a checkout already half gone, and it frees the
  // branch the record was holding.
  const emptied = await (await call(route.POST, "POST", { cwd: repo, branch: "feature/gone" })).json();
  await rm(emptied.path, { recursive: true, force: true });
  const gone = await call(route.DELETE, "DELETE", { cwd: repo, path: emptied.path });
  const goneAnswer = await gone.json();
  assert.equal(gone.status, 200, JSON.stringify(goneAnswer));
  assert.equal(goneAnswer.pruned, true);
  const records = execFileSync("git", ["-C", repo, "worktree", "list", "--porcelain"], { encoding: "utf8" });
  assert.ok(!records.includes(`worktree ${emptied.path}`), "git's record of the emptied checkout is gone");
  assert.doesNotThrow(() => git(repo, "branch", "-d", "feature/gone"), "and the branch it held is free");
});

test("a removed worktree's leftover folder is read as the repo it branched from", async (t) => {
  // The shape a removal leaves when the delete half does not finish: git knows the folder
  // no more, and it stands with the background-task extension's `.pi/tasks` in it. Asked
  // as a cwd, it must answer as the repo — the header's project, the branch list, the
  // fetch — because git in that folder is a git error, not a project.
  const { repo } = await tempRepo(t);
  // The worktree folder is an allowed root because the app created it (`addWorktree` grants
  // the checkout it makes) and a session names it as its cwd; only its content is gone.
  const husk = path.join(`${repo}-worktrees`, "wt-read-as-repo");
  allowOnly(repo, husk);
  await mkdir(path.join(husk, ".pi", "tasks", "01a2383e-d520-72b2-b066-59fbaddc63f5-58982"), { recursive: true });

  const listed = await route.GET(new Request(
    `http://localhost/api/worktrees?cwd=${encodeURIComponent(husk)}&branches=1`,
  ));
  const answer = await listed.json();
  assert.equal(listed.status, 200, JSON.stringify(answer));
  assert.equal(answer.projectRoot, realpathSync(repo));
  assert.equal(answer.isGit, true, "the repo answers, so the Git view is not a bare folder");
  assert.ok(answer.worktrees.some((worktree) => worktree.isMain), "the switcher lists the repo's checkouts");
  assert.ok(answer.branches.includes("main"), "the branch list is the repo's");

  // The fetch asks the repo too: `git fetch` in a folder with no checkout is a refusal.
  const fetched = await call(fetchRoute.POST, "POST", { cwd: husk });
  const fetchedAnswer = await fetched.json();
  assert.equal(fetched.status, 200, JSON.stringify(fetchedAnswer));
  assert.ok(fetchedAnswer.branches.includes("main"));
});
