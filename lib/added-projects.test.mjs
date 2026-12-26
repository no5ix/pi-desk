import assert from "node:assert/strict";
import test from "node:test";
import {
  filterAddedProjectRoots,
  isCheckoutOfProject,
  WORKTREE_BASE_SUFFIX,
} from "./added-projects.ts";

test("a checkout under the repo's -worktrees folder folds into its project", () => {
  assert.equal(isCheckoutOfProject("/Users/x/github/sadoyo-worktrees/wt-radial-flash", "/Users/x/github/sadoyo"), true);
  assert.equal(isCheckoutOfProject("/Users/x/github/pi-desk-worktrees/wt-sentinel-sandbox", "/Users/x/github/pi-desk"), true);
});

test("the repo root, a plain folder and a sibling are not checkouts", () => {
  assert.equal(isCheckoutOfProject("/Users/x/github/sadoyo", "/Users/x/github/sadoyo"), false,
    "the primary checkout is the project itself, not a row to fold away");
  assert.equal(isCheckoutOfProject("/Users/x/github/auto-toc", "/Users/x/github/sadoyo"), false,
    "a separate repository stays its own row");
  assert.equal(isCheckoutOfProject("/Users/x/github/sadoyo-worktreesx/wt-a", "/Users/x/github/sadoyo"), false,
    "a folder whose name only starts with the pattern is not the worktrees base dir");
  assert.equal(isCheckoutOfProject("/Users/x/github/sadoyo-worktrees/nested/wt-a", "/Users/x/github/sadoyo"), false,
    "only the direct checkout folders fold; a deeper path is not a named checkout");
});

test("Windows paths fold too: separators unified, drives case-insensitive", () => {
  assert.equal(isCheckoutOfProject("D:\\repo-worktrees\\wt-a", "D:\\repo"), true);
  assert.equal(isCheckoutOfProject("d:\\repo-worktrees\\wt-a", "D:\\repo"), true);
  assert.equal(isCheckoutOfProject("D:/repo-worktrees/wt-a/", "D:/repo"), true, "a trailing separator is no news");
});

test("filterAddedProjectRoots keeps folders no listed project claims", () => {
  const added = [
    "/u/github/sadoyo",
    "/u/github/sadoyo-worktrees/wt-radial-flash",
    "/u/github/auto-toc",
    "/u/notes/fresh-folder",
  ];
  const listed = ["/u/github/sadoyo", "/u/github/pi-desk"];
  assert.deepEqual(filterAddedProjectRoots(added, listed), ["/u/github/sadoyo", "/u/github/auto-toc", "/u/notes/fresh-folder"],
    "a folder adopted with Open Folder before any session stays a switch target");
});

test("the base-dir suffix is the app's own rule", () => {
  assert.equal(WORKTREE_BASE_SUFFIX, "-worktrees");
  assert.equal(isCheckoutOfProject("/u/github/r-wt/a", "/u/github/r", "-wt"), true,
    "the suffix is the one parameter, as lib/worktree.ts resolveWorktreeBaseDir spells it");
});
