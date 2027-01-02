import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

/**
 * The right sidebar's two long reads: the Git view and the file list.
 *
 * The report: opening either one read the whole thing from disk again, every time, so
 * the panel was empty for a moment on each open and the Git view re-walked the repository
 * on a tab switch. The rule the fix settles:
 *
 *  1. **Opened once, kept in memory.** Both views stay mounted; hiding them (their own
 *     toggle, the panel's tab, the whole right sidebar) is a look away, and the reads
 *     they already made are what comes back.
 *  2. **Hidden means silent.** A hidden view starts no read and keeps no long-lived
 *     stream: the browser has about six connections per origin, and the Git watcher's
 *     one belongs to a view that is on screen.
 *  3. **The one automatic reload is the project.** With the right sidebar open, picking
 *     a session of a different project on the left sidebar hands both views a new folder,
 *     and that is the reload. Nothing else reloads them by itself — not a finished run,
 *     not a tab switch, not an open.
 */

const appShell = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const fileExplorer = await readFile(new URL("./FileExplorer.tsx", import.meta.url), "utf8");
const gitPanel = await readFile(new URL("./GitPanel.tsx", import.meta.url), "utf8");
const gitApi = await readFile(new URL("./git/git-api.ts", import.meta.url), "utf8");
const logPanel = await readFile(new URL("./git/log/LogPanel.tsx", import.meta.url), "utf8");
const theme = await readFile(new URL("../app/native-theme.css", import.meta.url), "utf8");

const source = (start, length) => appShell.slice(appShell.indexOf(start), appShell.indexOf(start) + length);

/** The panel body's Git branch: the `{gitFolder ? (…)` block, found by the view
 *  itself (`{gitFolder ? (` is the view alone — `{panelFolder && (` is the strip's). */
function gitViewBlock() {
  const at = appShell.indexOf('<div className="git-panel-keepalive"');
  assert.ok(at > 0, "the panel keeps the Git view mounted in one place");
  const from = appShell.lastIndexOf("{gitFolder ? (", at);
  return appShell.slice(from, at + 1400);
}

test("the Git view is mounted for its project, not for the panel's open state", () => {
  const block = gitViewBlock();
  assert.ok(block.includes("<GitPanel"), "the view renders for a project folder");
  assert.ok(!block.includes("panelCwd && rightPanelOpen"),
    "closing the right sidebar no longer unmounts it — that unmount was the re-read");
  assert.match(block, /className="git-panel-keepalive" hidden=\{!rightPanelOpen \|\| !gitPanelOpen\}/,
    "the view is hidden when its tab is off **and** when the sidebar is closed");
  assert.match(block, /key=\{gitFolder\}/,
    "the repository is the identity, and it is the Git view's **own** folder: a session, a project, and the file list's project pick never remount it");
  assert.match(block, /active=\{rightPanelOpen && gitPanelOpen\}/,
    "and the view is told when it is off screen");
});

test("a hidden Git view reads nothing, and forgets nothing", () => {
  // The transport is the only place the panel's reads live, so the rule is one rule.
  assert.match(gitApi, /export const GitPanelActiveContext = createContext\(true\)/,
    "the view's on-screen state is a context, so every read in the panel obeys it");
  const hook = gitApi.slice(gitApi.indexOf("export function useGitQuery"));
  assert.match(hook, /const active = useGitActive\(\)/, "a query knows whether the view is on screen");
  assert.match(hook, /if \(!active\) \{[\s\S]{0,400}return;/,
    "hidden: the answer it has stays, and nothing is asked");
  assert.match(hook, /if \(readSignatureRef\.current === readSignature\) return;/,
    "shown again with the same request: no read — a look is not a request");
  assert.match(hook, /\}, \[active, target\?\.cwd, target\?\.repoId, command, paramsKey, enabled, readSignature, tick/,
    "a new repository, command, parameters, refresh bump or reload is the read");

  const events = gitApi.slice(gitApi.indexOf("export function useGitEvents"), gitApi.indexOf("export const GitPanelActiveContext"));
  assert.match(events, /const contextActive = useGitActive\(\);\s*const active = options\.active \?\? contextActive;/, "the watcher stream follows the same rule");
  assert.match(events, /if \(!key \|\| !active\) return;/,
    "closed panel, closed stream: the browser's connection budget belongs to what is open");
  assert.match(events, /\}, \[key, active\]\);/, "and it reopens when the view comes back");

  // The panel's opening snapshot (its one request for branches, remotes and work-tree
  // state) is a read of its own, above the provider, so it takes the rule by name.
  const snapshot = gitApi.slice(gitApi.indexOf("export function useGitInitialState"));
  assert.match(snapshot, /const contextActive = useGitActive\(\);\s*const active = options\.active \?\? contextActive;/,
    "the snapshot is inside the rule — the panel renders its context around its views, so it names `active`");
  assert.match(snapshot, /if \(!active\) \{[\s\S]{0,400}return;/,
    "hidden: the snapshot it read stays, and the repository is not walked again");
  assert.match(snapshot, /if \(readSignatureRef\.current === readSignature\) return;/,
    "the snapshot is not re-read because the view came back on screen");
  assert.match(gitPanel, /useGitInitialState\(target, \{ deps: \[refreshToken\], active \}\)/,
    "the panel hands the snapshot its own eyes");
  assert.match(gitPanel, /useGitEvents\(target, \(\) => setRefreshToken\(\(value\) => value \+ 1\), \{ active \}\)/,
    "and the watcher stream the same");

  // The commit list is read through `gitCommand`, so it carries the rule itself.
  assert.match(logPanel, /const active = useGitActive\(\);/, "the log is inside the rule");
  assert.match(logPanel, /if \(!active\) return;\s*if \(graphReadRef\.current === graphSignature\) return;/,
    "the 200-commit page is not re-walked because the tab came back");
  assert.match(logPanel, /\}, \[active, target, paramsKey, refreshToken, graphSignature\]\);/,
    "a refresh, a filter, a ref or a new repository is the read");

  assert.match(gitPanel, /<GitPanelActiveContext\.Provider value=\{active\}>/,
    "the view owns the answer: it is on screen when the shell says it is");
  assert.match(gitPanel, /const width = host\.clientWidth;\s*if \(width === 0\) return;/,
    "a hidden panel measures 0 wide; answering that folds the columns, remounts the branch sidebar and the log, and a remounted view reads");
  assert.match(gitPanel, /if \(!active\) return;\s*if \(reposReadForRef\.current === cwd\) return;/,
    "even the switcher's repository list waits for the view to be shown, and is read once per folder");
});

test("the file list is mounted for its folder, and hides with its toggle", () => {
  const at = appShell.indexOf('id="file-tree-panel"');
  const block = appShell.slice(appShell.lastIndexOf("{panelFolder && (", at), at + 1600);
  assert.ok(at > 0 && block.length > 400, "the explorer column is mounted");
  assert.match(block, /className="file-tree-panel"[\s\S]{0,160}?hidden=\{fileTreeFoldPhase === "closed"\}/,
    "its toggle hides the column — only once the slide has landed — and does not unmount the tree");
  assert.match(block, /data-resize-handle="file-tree"\s*hidden=\{fileTreeFoldPhase === "closed"\}/,
    "and the column's resize handle hides with it");
  assert.match(block, /data-fold=\{fileTreeFoldPhase === "entering" \? "opening" : fileTreeFoldPhase === "leaving" \? "closing" : undefined\}/,
    "between the two states the column carries the fold state the transition runs on");
  // The slide is driven from a layout effect on the kept-mounted element (e5f590781), not from
  // JSX: the element ref is the measured box, and the phase is snapshotted for the animation.
  assert.match(appShell, /const element = fileTreePanelRef\.current;[\s\S]*?applyPanelWidthFold\(element, \{[\s\S]*?closed: phase === "leaving",[\s\S]*?animateOpen: phase === "entering",[\s\S]*?\}\);[\s\S]*?\}, \[fileTreeFoldPhase\]\);/,
    "the width is measured in pixels by the fold engine, from the element's ref, with the fold phase snapshotted so a settled animation never acts on a newer phase");
  assert.match(appShell, /useState<"open" \| "entering" \| "leaving" \| "closed">\("closed"\)/,
    "the closed phase is the only one that hides the column; the element stays mounted across toggles");
  assert.match(appShell, /active=\{rightPanelOpen && fileTreeShown\}/,
    "the tree is told when it is on screen");
  assert.match(theme, /\.file-tree-panel\[hidden\],\s*\.file-tree-resize-handle\[hidden\] \{\s*display: none;/,
    "the sheet hides the kept-mounted column, since `display: flex` outranks the attribute");
  assert.match(theme, /\.file-tree-panel\[data-fold="opening"\],\s*\.file-tree-panel\[data-fold="closing"\] \{[\s\S]*?width var\(--dur-fold\) var\(--ease-fold\)/,
    "the slide transitions the width on the fold curve, and nothing paints-only");
});

test("a folder pick changes the panel once, not twice", () => {
  // The report: picking a project, a worktree, or a repository in the file list made the
  // whole right sidebar jump once. The pick cleared a readiness boolean, and
  // `{panelFolder && (` is the explorer column's only mount condition, so the probe's
  // round-trip unmounted the toolbar, the tree and the column, and the answer rebuilt
  // them — under a click that only asked for a new folder in the same panel. The Git
  // view's repository switch had the same hole.
  const probe = source("const panelProbeRef", 4000);
  assert.ok(probe.length > 3000, "the panel's folder probe is in the shell");
  assert.match(probe, /const \[panelListedCwd, setPanelListedCwd\] = useState<string \| null>\(null\);/,
    "the listed folder is its own state, not a boolean over the requested one");
  assert.ok(!/panelCwdReady|gitCwdReady/.test(appShell),
    "the boolean gate is gone: nothing a probe does can take the panel's folder away");
  assert.match(probe, /if \(validatedFoldersRef\.current\.has\(asked\)\) \{[\s\S]*?folder\.setListed\(asked\);/,
    "a folder the picker already proved moves the panel in the click's own commit, with no second probe");
  assert.match(probe, /void \(async \(\) => \{[\s\S]*?const picked = await chooseProjectDirectory\(asked\);/,
    "a folder the panel has never been given is probed, and the probe starts without touching what is on screen");
  assert.match(appShell, /const panelFolder = panelListedCwd;/, "the file list reads the listed folder");
  assert.match(appShell, /const gitFolder = gitListedCwd;/, "and the Git view reads its own listed folder");

  // The tree's half: a folder switch is rows-to-rows, not rows-to-skeleton-to-rows.
  const tree = fileExplorer.slice(fileExplorer.indexOf("const listedSignatureRef"), fileExplorer.indexOf("const gitStatusSignatureRef"));
  assert.match(tree, /const photographed = cwdChanged \? directoryCache\.peek<FileEntry>\(cwd, false\) : null;/,
    "a folder the listing cache photographed paints in the same commit as the switch");
  assert.match(tree, /setRoots\(nodesOfEntries\(photographed, cwd\)\);/,
    "the photograph becomes rows through the same mapping the request uses, not a shape of its own");
  assert.match(tree, /if \(cwdChanged && !photographed\) setLoading\(true\);/,
    "the skeleton is only for a folder there is genuinely nothing to paint");
});

test("the file list reads on a request: first show, another project, its own refresh", () => {
  const tree = fileExplorer.slice(fileExplorer.indexOf("const listedSignatureRef"), fileExplorer.indexOf("const gitStatusSignatureRef"));
  assert.ok(tree.length > 300, "the root listing's effect is in the tree");
  assert.match(tree, /if \(!active\) return;/, "hidden: no listing at all");
  assert.match(tree, /if \(!needsPanelRead\(listedSignatureRef\.current, asked\)\) \{/,
    "shown again with the same request: the folders on screen are the answer");
  assert.match(tree, /const cwdChanged = panelReadFolderChanged\(listedSignatureRef\.current, cwd\);/,
    "another project's folder is a new listing, and the opened folders are the old project's");
  assert.match(tree, /\}, \[active, cwd, refreshKey, treeRefreshKey, refreshToken\]\);/,
    "the folder, the generated-folders switch and the tree's refresh are the requests");
  // The translated words used to be a dependency. `useI18n` starts on the default
  // locale and moves when the app's language is applied, which is after the first
  // paint, so on every reload the listing effect re-ran in the middle of its own
  // fetch, and its cleanup cancelled the request its guard then reported as answered:
  // a file list that showed no files. The words are read through a ref, and the
  // request lives in a ref the re-run attaches to.
  assert.doesNotMatch(tree, /, showHidden, t\]\);/,
    "the locale is not a reason to re-list a folder");
  assert.match(tree, /listingRequestRef/, "the request outlives the effect's own re-run");

  const gitRead = fileExplorer.slice(fileExplorer.indexOf("const gitStatusSignatureRef"), fileExplorer.indexOf("const gitStatusSignatureRef") + 900);
  assert.match(gitRead, /if \(!active\) return;/, "the changed-files list is quiet while the tree is hidden");
  assert.match(gitRead, /if \(!needsPanelRead\(gitStatusSignatureRef\.current, asked\)\) return;/,
    "and it is read with the tree, not on every look");

  // The shared rule is the plain-data half, tested in `lib/panel-read-rule.test.mjs`.
  assert.match(fileExplorer, /import \{ needsPanelRead, panelReadFolderChanged, panelReadSignature \} from "@\/lib\/panel-read-rule"/,
    "one rule, one implementation");
  assert.match(fileExplorer, /refresh: \(\) => void;/, "the reader keeps a way to ask for a read");
});

test("a finished run refreshes the file tabs, and not the tree", () => {
  // The tree used to ride the agent-end channel; that was an automatic reload the reader
  // never asked for. The file tabs keep it — a diff a run moved re-reads.
  const explorer = source("<FileExplorer", 700);
  assert.doesNotMatch(explorer, /refreshKey=\{explorerRefreshKey\}/,
    "the tree is off the finished-run channel");
  assert.match(appShell, /gitRefreshKey=\{explorerRefreshKey\}/,
    "the open file's diff still follows a finished run");
});
