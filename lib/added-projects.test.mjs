import assert from "node:assert/strict";
import test from "node:test";
import {
  filterAddedProjectRoots,
  isCheckoutOfProject,
  mergeProjectRoots,
  orderProjectMenuRoots,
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
test("the composer's project menu follows the sidebar's project order", () => {
  const sidebar = ["/u/github/pi-desk", "/u/github/sadoyo", "/u/github/tab-to-find", "/u/github/auto-toc", "/u/github/branchshift"];
  const merged = mergeProjectRoots(["/u/github/auto-toc"], sidebar, []);
  assert.deepEqual(orderProjectMenuRoots({ identityRoot: "/u/github/auto-toc", sidebarRoots: sidebar, merged }),
    ["/u/github/pi-desk", "/u/github/sadoyo", "/u/github/tab-to-find", "/u/github/auto-toc", "/u/github/branchshift"],
    "the composer's own project keeps the slot the sidebar gives it — the menu no longer leads with it");
  assert.deepEqual(
    orderProjectMenuRoots({ identityRoot: "/u/notes/fresh", sidebarRoots: sidebar, merged: mergeProjectRoots(["/u/notes/fresh"], sidebar, []) }),
    ["/u/notes/fresh", ...sidebar],
    "a project the sidebar does not list keeps the leading slot it earned (the current row it has no sidebar slot for)");
  assert.deepEqual(
    orderProjectMenuRoots({ identityRoot: null, sidebarRoots: sidebar, merged: mergeProjectRoots([], sidebar, ["/u/notes/fresh"]) }),
    [...sidebar, "/u/notes/fresh"],
    "no composer identity: the sidebar order, added folders last");
  assert.deepEqual(
    orderProjectMenuRoots({ identityRoot: "/u/github/auto-toc", sidebarRoots: [], merged: ["/u/github/auto-toc"] }),
    ["/u/github/auto-toc"],
    "a sidebar that lists nothing leaves the merged order alone");
});
