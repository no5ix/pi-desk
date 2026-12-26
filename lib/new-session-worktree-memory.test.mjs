import assert from "node:assert/strict";
import test from "node:test";

// The new-session page's per-project checkout memory (lib/new-session-worktree-
// memory.ts): a reader working in a linked worktree who opens a session and
// comes back to the project's "+" must land on the worktree, not on the primary
// checkout. The record is plain localStorage JSON, so the whole module runs in
// a node test with a stubbed window.

const store = new Map();
globalThis.window = {
  localStorage: {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => { store.set(key, String(value)); },
    removeItem: (key) => { store.delete(key); },
  },
};

const jiti = (await import("jiti")).createJiti(import.meta.url, { tsconfigPaths: true });
const {
  rememberNewSessionWorktree,
  resolveNewSessionWorktree,
  resolveRememberedCheckout,
  resolveProjectRowTarget,
  forgetNewSessionWorktreePath,
  forgetNewSessionWorktreeForProject,
  MAX_REMEMBERED_PROJECTS,
} = await jiti.import("./new-session-worktree-memory.ts");
const { APP_PREF_KEYS } = await jiti.import("./app-prefs.ts");

function rawRecord() {
  const value = store.get(APP_PREF_KEYS.lastWorktreeByProject);
  return value ? JSON.parse(value) : null;
}

test("a worktree pick is remembered per project and answers the next fresh composer", () => {
  const wt = "/repo-worktrees/splash-no-activity";
  rememberNewSessionWorktree("/repo", wt);
  assert.equal(resolveNewSessionWorktree("/repo"), wt);
  assert.equal(resolveNewSessionWorktree("/other"), null, "a project nobody opened answers nothing");
});
test("starting a session consumes the remembered checkout for its project", () => {
  const wt = "/repo-worktrees/fix-composer-outbox-restart";
  rememberNewSessionWorktree("/repo", wt);
  forgetNewSessionWorktreeForProject("/repo");
  assert.equal(resolveNewSessionWorktree("/repo"), null,
    "a session started on the checkout consumes the fresh composer's choice: the next + lands on the primary checkout");
  forgetNewSessionWorktreeForProject("/repo");
  assert.equal(resolveNewSessionWorktree("/repo"), null, "consuming twice is the same answer");
  rememberNewSessionWorktree("/repo", wt);
  rememberNewSessionWorktree("/other", "/other-worktrees/w");
  forgetNewSessionWorktreeForProject("/repo");
  assert.equal(resolveNewSessionWorktree("/other"), "/other-worktrees/w", "consuming one project leaves the others");
});
test("the reader parks on a worktree again after a started session and the memory returns", () => {
  rememberNewSessionWorktree("/repo", "/repo-worktrees/x");
  forgetNewSessionWorktreeForProject("/repo");
  rememberNewSessionWorktree("/repo", "/repo-worktrees/y");
  assert.equal(resolveNewSessionWorktree("/repo"), "/repo-worktrees/y", "an unstarted park is remembered again");
});
test("a contaminated cross-project record self-heals at resolve time", () => {
  store.delete(APP_PREF_KEYS.lastWorktreeByProject);
  // The shape the lagging identity write produced: pi-desk's record naming sadoyo.
  rememberNewSessionWorktree("/repo-a", "/repo-b");
  const attribute = (cwd) => (cwd === "/repo-b" ? "/repo-b" : null);
  assert.equal(resolveRememberedCheckout("/repo-a", attribute), null,
    "the catalog attributes the remembered folder to another project: answer nothing");
  assert.equal(resolveNewSessionWorktree("/repo-a"), "/repo-b", "the raw record is unchanged — the heal is at the entries");
  rememberNewSessionWorktree("/repo-a", "/repo-a-worktrees/x");
  assert.equal(resolveRememberedCheckout("/repo-a", (cwd) => (cwd === "/repo-a-worktrees/x" ? "/repo-a" : null)), "/repo-a-worktrees/x",
    "a checkout the catalog attributes to the SAME project is the memory working");
  assert.equal(resolveRememberedCheckout("/repo-a", () => null), "/repo-a-worktrees/x",
    "a folder the catalog does not know is no evidence: a worktree with no sessions stays remembered");
  assert.equal(resolveRememberedCheckout("/repo-a"), "/repo-a-worktrees/x", "no attributor keeps the plain answer");
});
test("a contaminated row target lands on the clicked project, not the leaked checkout", () => {
  store.delete(APP_PREF_KEYS.lastWorktreeByProject);
  rememberNewSessionWorktree("/repo", "/other-project");
  assert.equal(resolveProjectRowTarget({
    projectRoot: "/repo",
    composerCwd: "/composer-home",
    composerProjectRoot: null,
    attributeProject: (cwd) => (cwd === "/other-project" ? "/other-project" : null),
  }), "/repo", "the row's click opens the clicked project's primary checkout when the memory names another project");
});

test("choosing the primary checkout is remembered as the primary checkout", () => {
  rememberNewSessionWorktree("/repo", "/repo");
  assert.equal(resolveNewSessionWorktree("/repo"), null, "the checkout remembered is no redirect");
});

test("removing a worktree clears every entry that points at it", () => {
  const wt = "/repo-worktrees/gone";
  rememberNewSessionWorktree("/repo", wt);
  forgetNewSessionWorktreePath(wt);
  assert.equal(resolveNewSessionWorktree("/repo"), null);
  forgetNewSessionWorktreePath(wt);
  assert.equal(resolveNewSessionWorktree("/repo"), null, "forgetting a path twice is the same answer");
});

test("each project keeps its own checkout", () => {
  rememberNewSessionWorktree("/repo-a", "/repo-a-worktrees/x");
  rememberNewSessionWorktree("/repo-b", "/repo-b-worktrees/y");
  assert.equal(resolveNewSessionWorktree("/repo-a"), "/repo-a-worktrees/x");
  assert.equal(resolveNewSessionWorktree("/repo-b"), "/repo-b-worktrees/y");
});

test("the record is bounded, and the project touched most recently is the last to go", () => {
  for (let i = 0; i < MAX_REMEMBERED_PROJECTS + 10; i += 1) {
    rememberNewSessionWorktree(`/p-${i}`, `/p-${i}-wt/w`);
  }
  const record = rawRecord();
  assert.ok(record);
  assert.ok(Object.keys(record).length <= MAX_REMEMBERED_PROJECTS);
  assert.equal(resolveNewSessionWorktree(`/p-${MAX_REMEMBERED_PROJECTS + 9}`), `/p-${MAX_REMEMBERED_PROJECTS + 9}-wt/w`);
  assert.equal(resolveNewSessionWorktree("/p-0"), null, "the longest-unopened project fell off");
  rememberNewSessionWorktree("/p-0", "/p-0-wt/w");
  assert.ok(Object.keys(rawRecord()).length <= MAX_REMEMBERED_PROJECTS);
});

test("a corrupt record answers nothing, and the next write repairs it", () => {
  store.set(APP_PREF_KEYS.lastWorktreeByProject, "[\"not\", 1, {\"a\": 2}]");
  assert.equal(resolveNewSessionWorktree("/repo"), null);
  store.set(APP_PREF_KEYS.lastWorktreeByProject, "{oops");
  assert.equal(resolveNewSessionWorktree("/repo"), null, "broken JSON is no news and no throw");
  rememberNewSessionWorktree("/repo", "/repo-worktrees/w");
  assert.equal(resolveNewSessionWorktree("/repo"), "/repo-worktrees/w");
});

test("non-string entries are dropped, not trusted as paths", () => {
  store.set(APP_PREF_KEYS.lastWorktreeByProject, JSON.stringify({
    "/repo": 7,
    "": "/repo-worktrees/w",
    "/kept": "/kept-worktrees/w",
  }));
  assert.equal(resolveNewSessionWorktree("/repo"), null);
  assert.equal(resolveNewSessionWorktree("/kept"), "/kept-worktrees/w");
});

test("outside a browser the record is inert: no read answer, no throw on write", () => {
  const savedWindow = globalThis.window;
  try {
    delete globalThis.window;
    assert.equal(resolveNewSessionWorktree("/repo"), null);
    assert.equal(resolveRememberedCheckout("/repo", () => null), null);
    rememberNewSessionWorktree("/repo", "/repo-worktrees/w");
    forgetNewSessionWorktreePath("/repo-worktrees/w");
    forgetNewSessionWorktreeForProject("/repo");
  } finally {
    globalThis.window = savedWindow;
  }
});

test("a project row click lands on that project's remembered checkout", () => {
  store.delete(APP_PREF_KEYS.lastWorktreeByProject);
  rememberNewSessionWorktree("/repo", "/repo-worktrees/x");
  assert.equal(resolveProjectRowTarget({ projectRoot: "/repo", composerCwd: "/other", composerProjectRoot: null }), "/repo-worktrees/x",
    "a row outside the composer's project keeps the remembered-checkout rule");
  assert.equal(resolveProjectRowTarget({ projectRoot: "/repo", composerCwd: null, composerProjectRoot: null }), "/repo-worktrees/x",
    "a composer with no folder takes the row's target");
});

test("the current row on the primary checkout is no news", () => {
  store.delete(APP_PREF_KEYS.lastWorktreeByProject);
  rememberNewSessionWorktree("/repo", "/repo");
  assert.equal(resolveProjectRowTarget({ projectRoot: "/repo", composerCwd: "/repo", composerProjectRoot: "/repo" }), null,
    "the row names the folder the composer is on: nothing to move");
});

test("the current row escapes the worktree to the primary checkout", () => {
  store.delete(APP_PREF_KEYS.lastWorktreeByProject);
  rememberNewSessionWorktree("/repo", "/repo-worktrees/x");
  assert.equal(resolveProjectRowTarget({ projectRoot: "/repo", composerCwd: "/repo-worktrees/x", composerProjectRoot: "/repo" }), "/repo",
    "the composer sits on a worktree of the clicked project: the click asks for the project, so the primary checkout");
  assert.equal(resolveProjectRowTarget({ projectRoot: "/repo", composerCwd: "/repo-worktrees/x", composerProjectRoot: null }), "/repo",
    "the same answer before the identity read lands: the remembered checkout equal to the composer's folder is the same fact");
});
