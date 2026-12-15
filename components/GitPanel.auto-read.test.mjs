// The Git view reads when the reader asks: a manual switch into the Commit tab is
// answered like the page's `Read Again` press, and a repository the reader reaches —
// a worktree picked in the switcher, a nested repository, another project, the shell's
// keyed remount — runs the header's press by itself: fetch the remotes, then read.
//
// Reported (2026-12): switching to the Commit tab showed the panel's older working-tree
// answer and never moved, and after picking another repository or worktree the branch
// rows, their ahead/behind numbers and the commit tab all answered from refs nobody had
// asked the remote about — the fetch lived only under the header's button, and the
// working tree only under the page's mount. Both presses now run themselves.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const panel = await readFile(new URL("./GitPanel.tsx", import.meta.url), "utf8");
const commit = await readFile(new URL("./git/commit/CommitPanel.tsx", import.meta.url), "utf8");

test("a manual switch into the Commit tab reads the working tree again, like the page's Read Again", () => {
  // The press: every page change runs through setTab, and the switch into Commit is
  // the one that bumps the page's own read token.
  assert.match(panel, /const \[commitReadToken, setCommitReadToken\] = useState\(0\);/,
    "the commit surface owns its read token");
  assert.match(panel, /if \(next === "commit"\) setCommitReadToken\(\(value\) => value \+ 1\);\n\s*setTabState\(next\);\n\s*onTabChange\?\.\(next\);/,
    "the switch into the Commit tab bumps it, beside the page change and its record");

  // The panel's working-tree read — the tab's first paint and the shell's badge — takes
  // the bump, so the rows the page paints from it are the tree as of the press.
  assert.match(panel, /const workingChanges = useGitQuery<WorkingTreeFile\[\]>\(target, "getWorkingTreeChanges", \{\}, \{[\s\S]*?deps: \[refreshToken, active, commitReadToken\],\n\s*enabled: active,\n\s*\}\);/,
    "the panel's working-tree read takes the token");

  // The page takes the token too, and its read keeps the paint-only seed: the mount is
  // a real read, and the bump keeps the mount's read and the panel's paint in step.
  assert.match(panel, /reloadToken=\{commitReadToken\}/,
    "the commit page is handed the token");
  assert.match(commit, /const changes = useGitQuery<WorkingTreeFile\[\]>\(target, "getWorkingTreeChanges", \{\}, \{ deps: \[refreshToken, reloadToken\], seed: changesSeed, seedPaintOnly: true \}\);/,
    "the page reads the working tree on the token, over the panel's paint-only seed");

  // `Read Again` is one read, and the switch answers with that same read: the toolbar
  // press stays exactly the reload of this query.
  assert.match(commit, /label=\{t\("gitPanel\.reload"\)\} onClick=\{changes\.reload\}/,
    "the toolbar's Read Again is this read, and the switch does the same");
});

test("reaching a repository runs the header's press: fetch the remotes, then read", () => {
  // The fetch-then-read is the header's function; the effect calls it, guarded to one
  // fetch per repository per mount, behind the header's own in-flight flag.
  assert.match(panel, /const fetchForRepoRef = useRef<string \| null>\(null\);\n\s*useEffect\(\(\) => \{\n\s*if \(!active\) return;\n\s*if \(fetchForRepoRef\.current === activeCwd\) return;\n\s*fetchForRepoRef\.current = activeCwd;\n\s*void fetchAndReload\(\);\n\s*\}, \[active, activeCwd, fetchAndReload\]\);/,
    "a repository reached (switcher, worktree, the shell's keyed remount) fetches, then reads, once, and never while hidden");

  // The press the effect runs is the real one: git fetch, then the panel's refresh.
  assert.match(panel, /await gitCommand\(target, "fetchAll", \{\}, undefined, \{ timeoutMs: GIT_FETCH_DEADLINE_MS \}\);/,
    "the fetch is the checkout's remotes, on the fetch deadline");
  assert.match(panel, /if \(fetchInFlightRef\.current\) return;[\s\S]*?setFetching\(true\);/,
    "one fetch in flight, shared by the button and the repository change");
  const press = panel.slice(panel.indexOf("const fetchAndReload = useCallback"), panel.indexOf("const fetchForRepoRef"));
  assert.match(press, /settleOperation\(fetchOperation\);\n\s*refresh\(\);/,
    "the fetch is followed by the panel's refresh, the same refresh every refresh button runs");
  assert.match(panel, /const refresh = useCallback\(\(\) => \{\n\s*setRefreshToken\(\(value\) => value \+ 1\);/,
    "the refresh bumps the token every view reads on — the branch rows, the graph, and the open commit page's working tree");
});

test("the commit token is the commit surface's and nothing else", () => {
  // A tab switch is not a reason to re-read the branch snapshot, the tree or the
  // graph (the panel's no-tab-switch read rule); the token must not reach those deps.
  assert.match(panel, /const snapshot = useGitInitialState\(target, \{ deps: \[refreshToken\], active \}\);/,
    "the opening snapshot keeps the plain refresh token");
  const codeLines = panel.split("\n").filter((line) => !/^\s*(\*|\/\/)/.test(line));
  const uses = codeLines.filter((line) => line.includes("commitReadToken")).length;
  // declare + working-tree deps + the commit pane's prop — a fourth code line is a
  // second surface dragged into the tab switch. (The bump reads `setCommitReadToken`.)
  assert.equal(uses, 3, "the token's code lives in three sites: the state, the working-tree deps, the commit pane");
  assert.equal(codeLines.filter((line) => line.includes("setCommitReadToken")).length, 2,
    "one setter site: the state declaration and the Commit-tab bump");
});
