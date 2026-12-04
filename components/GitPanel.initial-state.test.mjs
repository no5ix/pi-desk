import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const panel = await readFile(new URL("./GitPanel.tsx", import.meta.url), "utf8");
const gitApi = await readFile(new URL("./git/git-api.ts", import.meta.url), "utf8");
const sidebar = await readFile(new URL("./git/branch/BranchSidebar.tsx", import.meta.url), "utf8");
const logPanel = await readFile(new URL("./git/log/LogPanel.tsx", import.meta.url), "utf8");
const commitPanel = await readFile(new URL("./git/commit/CommitPanel.tsx", import.meta.url), "utf8");

/**
 * The Git panel opens with one read of its state, not six.
 *
 * The panel used to fire six `POST /api/git/execute` requests on mount — the
 * branch list, the remote groups, the merge, rebase and cherry-pick state, and
 * the conflict list — and every one of them resolved the same repository on the
 * server (a `realpath` and a `git rev-parse` each). A page that also holds the
 * open session's stream, the app's live set, the terminals and the repository's
 * git watchers has six HTTP/1.1 connections per origin, and the panel's opening
 * burst was queued behind all of them.
 *
 * The snapshot (`getGitInitialState`) is one local-git request whose slices
 * answer for themselves. These assertions keep the shape: the panel reads its
 * state from the snapshot, a failed slice is that view's own failure row with
 * the panel's retry, the expensive reads stay with the views that ask for them,
 * and the branch tree does not ask a second time for what the panel answered.
 *
 * `lib/git/commands-initial-state.test.mjs` proves the server's half,
 * `lib/git/workspace-nested-probes.test.mjs` the discovery cost,
 * `lib/git/project-repos-cache.test.mjs` the project list's memo, and
 * `e2e/git-panel.mjs` renders the panel on the answer's real shape.
 */

test("the panel's opening state is one request", () => {
  assert.match(panel, /const snapshot = useGitInitialState\(target, \{ deps: \[refreshToken\], active \}\);/,
    "the state arrives as one snapshot, refreshed on the events stream and on the panel's own reload — and only while the view is on screen (components/panel-keepalive.test.mjs)");
  for (const command of ["getBranches", "getRemoteBranches", "getMergeState", "getRebaseState", "getCherryPickState", "getConflictFiles"]) {
    assert.ok(
      !new RegExp(`useGitQuery<[^>]*>\\(target, "${command}"`).test(panel),
      `the panel no longer fires a request of its own for ${command}`,
    );
  }
  assert.match(panel, /const branches = snapshot\.branches;/, "and the panel's existing views read the slices");
  // Not `conflicts`: the header's push and merge-conflicts buttons are gone, so the
  // panel reads no conflict list — the merge/rebase banner is what names a checkout
  // that is mid-merge.
  for (const slice of ["remoteBranches", "mergeState", "rebaseState", "cherryPickState"]) {
    assert.match(panel, new RegExp(`const ${slice} = snapshot\\.${slice};`), `the ${slice} view reads its slice`);
  }
});

test("the snapshot is one command, local git, with the panel's deadline", () => {
  assert.match(gitApi, /gitCommand<GitInitialState>\(target, "getGitInitialState", \{\}, undefined, \{ timeoutMs, deadlineMessage \}\)/,
    "one request, and a read that drives a loading state answers inside its deadline in the app's words");
  assert.match(gitApi, /const timeoutMs = defaultGitCommandDeadlineMs\("getBranches"\);/,
    "on the branch list's deadline — the list is what the header shows");
  assert.match(gitApi, /const slowTimer = setTimeout\(\(\) => setSlow\(true\), GIT_SLOW_READ_MS\);/,
    "and the panel's own slow notice, not a spinner that never explains itself");
  assert.match(gitApi, /if \(request !== requestRef\.current\) return;/,
    "a snapshot that arrives after a repository switch is dropped, not painted");
  assert.ok(!/gitCommand[^\n]*"(fetchAll|fetchBranch|pullBranch|pushBranch)"/.test(gitApi),
    "opening the panel asks for nothing over the network");
});

test("a slice that failed is said in the panel's foot row, with the panel's retry", () => {
  // Six requests had six error rows. The snapshot has slices, and each keeps its
  // own: one unreadable read must not turn the panel into a blank box.
  assert.match(gitApi, /error: new GitRequestError\(slice\.error\.code, slice\.error\.message, slice\.error\.recovery\)/,
    "the slice carries git's own words");
  assert.match(gitApi, /\/\*\* The panel's own refresh; a slice has no request of its own to retry\. \*\/\n\s*reload: \(\) => void;/,
    "and every slice carries the panel's reload as its retry");
  assert.match(panel, /useGitReadStatusNotice\("panel-branches", branches\.error, branches\.reload\)/,
    "a failed read is said in the panel's foot row — the warning glyph, git's news on one line, the read-again press (2026-12, by request)");
  assert.ok(!/\{branches\.error \?/.test(panel),
    "the panel no longer replaces every column with one slice's red block: the columns it can read stay on screen");
});

test("the expensive reads stay with the view that asks for them", () => {
  // The header must not wait on a graph walk, and the Log tab must not pay for
  // the commit workflow's reads.
  assert.match(logPanel, /"getGraphData"/, "the history is the Log panel's read");
  assert.match(logPanel, /"getLog"|"loadMoreLog"/, "paginated by the Log panel");
  assert.match(commitPanel, /"getStatus"|"getWorkingTreeChanges"/, "the working tree is the Commit panel's read");
  const tabBody = panel.slice(panel.indexOf('<div className="git-panel-body"'), panel.indexOf('<div className="git-panel-status"'));
  assert.match(panel, /const branchSidebar = \(\n\s*<BranchSidebar/, "the branch tree is one element the layout places");
  assert.match(panel, /const logPanel = \(\n\s*<LogPanel/, "and so is the commits log — written once, used by the split and the phone");
  assert.ok(tabBody.includes("{branchSidebar}") && tabBody.includes("{logPanel}") && tabBody.includes("commitPane"),
    "both tabs' pages are placed in the panel's body");
  assert.match(tabBody, /<div className="git-panel-tab-pane">/,
    "no pane is hidden on the Commit tab: the commit page takes the side column and the commits log keeps its own");
  assert.match(tabBody, /className="git-side-pane" hidden=\{tab === "commit"\}>\{branchSidebar\}/,
    "the branch tree is **hidden** while the commit page shows, never unmounted — switching back from Commit is a look at the branches exactly where the reader left them, not a reload of that tab");
  assert.match(tabBody, /className="git-side-pane" hidden=\{narrowPane !== "branches"\}>\{branchSidebar\}/,
    "the phone's stack keeps the same rule for the tree");
  assert.match(tabBody, /\{tab === "commit" \? commitPane : null\}/,
    "the Commit page mounts only when its tab is open, so the Log tab pays none of its reads");
  assert.match(sidebar, /"getTags"/, "the tags ride with the tree that lists them");
});

test("the branch tree takes the panel's answer instead of asking twice", () => {
  assert.match(sidebar, /branchesSeed\?: import\("@\/lib\/git\/types"\)\.BranchInfo\[\] \| null;/,
    "the tree is given the branch list");
  assert.match(sidebar, /remoteBranchesSeed\?: import\("@\/lib\/git\/types"\)\.RemoteBranchGroup\[\] \| null;/,
    "and the remote groups");
  assert.match(sidebar, /\{ deps: \[refreshToken\], seed: branchesSeed \}/, "and takes them");
  assert.match(sidebar, /\{ deps: \[refreshToken\], seed: remoteBranchesSeed \}/, "for both reads");

  // The hook honours the seed once per target + command + params, so the next
  // refresh, a tree that opens later, or a repository switch is a real read.
  assert.match(gitApi, /const seededRef = useRef<Set<string>>\(new Set\(\)\);/, "the hook remembers what it took as a seed");
  assert.match(gitApi, /if \(options\.seed != null && !seededRef\.current\.has\(seedKey\)\) \{/, "once");
  assert.match(gitApi, /seededRef\.current\.add\(seedKey\);/, "and remembers it");
  const queryEffect = gitApi.slice(gitApi.indexOf("export function useGitQuery"), gitApi.indexOf("export function useGitInitialState"));
  assert.match(queryEffect, /\[active, target\?\.cwd, target\?\.repoId, command, paramsKey, enabled, readSignature, tick/,
    "a refresh, a new target, or a new page of params reads git for real — a view merely shown again does not");
});
