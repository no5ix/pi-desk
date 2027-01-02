import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const storage = new Map();
globalThis.window = {
  localStorage: {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: (key) => storage.delete(key),
  },
};

const KEY = "pi-web:sidebar-added-projects";
// Garbage from an older build lands normalized, not thrown: the sidebar's first
// render must survive anything stored here.
storage.set(KEY, JSON.stringify(["/seed-ok", 7, "", "  ", "/seed-ok/", null]));

const jiti = createJiti(import.meta.url);
const {
  addSidebarProjectRoot,
  readSidebarAddedProjects,
  removeSidebarProjectRoot,
  withSidebarAddedGroups,
} = await jiti.import("./sidebar-added-projects.ts");

function group(projectRoot, latestModified = "2026-01-01T00:00:00.000Z") {
  return {
    projectRoot,
    displayName: projectRoot.split("/").pop(),
    sessions: [],
    latestModified,
    unreadIds: new Set(),
    runningIds: new Set(),
    branches: [],
  };
}

test("stored garbage normalizes, and reads keep a stable snapshot", () => {
  const first = readSidebarAddedProjects();
  assert.deepEqual([...first], ["/seed-ok"], "a list this cheap to rebuild never breaks the sidebar's first render");
  assert.equal(readSidebarAddedProjects(), first, "unchanged reads return the same array");
});

test("adding a sessionless project persists it", () => {
  assert.equal(addSidebarProjectRoot("  "), false, "a blank path adds nothing");
  assert.equal(addSidebarProjectRoot("/seed-ok//"), false, "the same canonical path is already added: no write, no reordering");

  assert.equal(addSidebarProjectRoot("/Users/lynx/Documents/github/blog-post-source"), true);
  const second = readSidebarAddedProjects();
  assert.notEqual(second, readSidebarAddedProjects, "the change produces a new snapshot");
  assert.deepEqual([...second], ["/Users/lynx/Documents/github/blog-post-source", "/seed-ok"]);
  assert.deepEqual(
    JSON.parse(storage.get(KEY)),
    ["/Users/lynx/Documents/github/blog-post-source", "/seed-ok"],
    "the picked root is written down, so the project survives the next restart",
  );
  assert.equal(addSidebarProjectRoot("/Users/lynx/Documents/github/blog-post-source/"), false,
    "the same canonical path is already first: no write, no reordering");
  assert.equal(readSidebarAddedProjects(), second);
});

test("newest added first; re-adding a remembered root moves it back to the front", () => {
  addSidebarProjectRoot("/repo-b");
  addSidebarProjectRoot("/repo-a");
  assert.deepEqual([...readSidebarAddedProjects()], [
    "/repo-a", "/repo-b", "/Users/lynx/Documents/github/blog-post-source", "/seed-ok",
  ]);
  assert.equal(addSidebarProjectRoot("/repo-b"), true, "re-adopting a remembered root is a real change");
  assert.deepEqual([...readSidebarAddedProjects()], [
    "/repo-b", "/repo-a", "/Users/lynx/Documents/github/blog-post-source", "/seed-ok",
  ]);
});

test("the list is capped", () => {
  for (let i = 0; i < 40; i++) addSidebarProjectRoot("/cap-" + i);
  assert.equal(readSidebarAddedProjects().length, 24, "the picker is a picker, not an archive");
});

test("removing a root drops it by canonical path and says when nothing changed", () => {
  assert.equal(removeSidebarProjectRoot("/cap-39/"), true);
  assert.equal(readSidebarAddedProjects()[0] !== "/cap-39", true);
  assert.equal(removeSidebarProjectRoot("/never-added"), false);
});

test("the tree gains one group per added root no session covers", () => {
  const groups = [group("/repo"), group("/other")];

  assert.deepEqual(withSidebarAddedGroups(groups, []), groups);

  const merged = withSidebarAddedGroups(groups, ["/fresh-folder", "/repo", "/repo-worktrees/feature"]);
  assert.deepEqual(merged.map((g) => g.projectRoot), ["/repo", "/other", "/fresh-folder"],
    "a covered root (project or its checkout) never appears twice; the fresh folder joins the end");
  const added = merged[merged.length - 1];
  assert.equal(added.displayName, "fresh-folder");
  assert.deepEqual(added.sessions, []);
  assert.equal(added.latestModified, "");
  assert.deepEqual([...added.branches], []);
  assert.equal(added.unreadIds.size, 0);
  assert.equal(added.runningIds.size, 0);
});
