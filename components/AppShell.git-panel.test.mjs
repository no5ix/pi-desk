import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

// The right panel's Git view: Branchshift's workflow, ported.
//
// The panel began as three levels built on the app's branch menu. Branchshift
// brings the rest of the workflow — the commit graph, the staging workflow, the
// shelf, conflicts, blame — and the temptation that comes with a port is to
// carry its whole private world along: its own bridge, its own colours, its own
// branch list, its own diff renderer, its own polling. So the assertions below
// are mostly about what the port may *not* duplicate: the app's tree model, the
// app's diff renderer, the app's menu surface, the app's tokens, the app's
// one-way-to-read-git. The last of them is the old view's rule, kept: nothing
// reads git on a timer.

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const appShell = read("./AppShell.tsx");
const panelHook = read("../hooks/usePanelWorkspace.ts");
const panel = read("./GitPanel.tsx");
const fileViewer = read("./FileViewer.tsx");
const diffView = read("./DiffView.tsx");
const branch = read("./git/branch/BranchSidebar.tsx");
const log = read("./git/log/LogPanel.tsx");
const detail = read("./git/log/CommitDetail.tsx");
const commit = read("./git/commit/CommitPanel.tsx");
const dialogs = read("./git/dialogs/GitDialogs.tsx");
const ui = read("./git/git-ui.tsx");
const api = read("./git/git-api.ts");
const css = read("../app/native-theme.css");
const cssSectionStart = css.indexOf("/* ═════════════════════════════════════════════════════════════════════\n   The Git panel — Branchshift");
// The banner's section runs to the file-search mode strip, which is not the panel's.
const cssSectionEnd = css.indexOf("html:not(.dark) .file-search-mode-content", cssSectionStart);
const cssSection = css.slice(cssSectionStart, cssSectionEnd > cssSectionStart ? cssSectionEnd : undefined);
const cssRules = cssSection.replace(/\/\*[\s\S]*?\*\//g, "");

test("the Git view has one way in: the strip's button after the file list's toggle", () => {
  const stripAt = appShell.indexOf("className={`right-panel-tab-strip");
  // The strip and the tab bar it carries: the end anchor is the `<TabBar` **after** the
  // strip, because the shell renders a tab bar earlier too (the editor group's own strip).
  const strip = appShell.slice(stripAt, appShell.indexOf("<TabBar", stripAt));
  assert.ok(strip.length > 200, "the strip is read from AppShell");
  // The view's control is the strip's button, in the row of the panel's views. It
  // used to be a row in the tab bar, a peer of the documents that had to be put away
  // before another document could be picked; the user asked for a button after the
  // file list's toggle, and that is what this pins.
  assert.match(appShell, /file-workbench-icon-button git-panel-toggle/,
    "the Git view opens from a button in the strip");
  assert.match(appShell, /file-workbench-icon-button file-tree-toggle/, "the file list's toggle stays");
  const treeAt = appShell.indexOf("file-workbench-icon-button file-tree-toggle");
  const gitAt = appShell.indexOf("file-workbench-icon-button git-panel-toggle");
  assert.ok(treeAt > 0 && gitAt > treeAt, "the Git button is written after the file list's toggle");
  assert.match(appShell, /className=\{`file-workbench-icon-button git-panel-toggle\$\{gitPanelOpen \? " is-active" : ""\}`\}/,
    "the button says when the view is on screen");
  assert.match(appShell, /onClick=\{handleGitPanelToggle\}[\s\S]{0,200}aria-pressed=\{gitPanelOpen\}[\s\S]{0,40}aria-controls="git-panel"/,
    "it is the view's own on/off, and it points at the view");
  assert.doesNotMatch(appShell, /git-panel-toggle-badge/,
    "the button wears no badge: the working tree's count is the view's news, not a mark over the glyph");
  assert.match(appShell, /gitPanelTitle = translate\(gitPanelOpen \? "gitPanel\.hide" : "gitPanel\.show"\)/,
    "and its label is the words for what pressing it does");
  const panelTabsStart = appShell.indexOf("const panelTabs: Tab[] = useMemo(");
  assert.ok(panelTabsStart >= 0, "the bar's tabs come from one list");
  const panelTabsBlock = appShell.slice(panelTabsStart, appShell.indexOf("const panelTabById", panelTabsStart));
  assert.match(panelTabsBlock, /orderPanelTabs\(\[\.\.\.fileTabs[\s\S]*panelTabOrder\)/,
    "the bar's tabs are the panel's documents, in the order the user dragged them");
  assert.doesNotMatch(panelTabsBlock, /GIT_PANEL_TAB_ID|gitPanelTab|kind: "git"/,
    "the Git view is not one of them: it is the strip's button, so no row wears the view");
  assert.doesNotMatch(appShell, /\.\.\.\(gitPanelTab/, "no Git tab is appended to the bar");
  assert.match(panel, /className="git-panel" id="git-panel" role="region" aria-label=\{t\("gitPanel\.title"\)\}/,
    "the view names itself for the panel's aria (the tab strip is TabBar's own row)");
});

test("the Git view is gated on the panel's own folder, and so is its button", () => {
  const at = appShell.indexOf('<div className="git-panel-keepalive"');
  const view = appShell.slice(appShell.lastIndexOf("{gitFolder ? (", at));
  assert.ok(at > 0 && view.length > 200, "the content area's branch is in AppShell");
  assert.ok(/<GitPanel/.test(view.slice(0, 900)), "the view only renders for a project folder");
});

test("opening the Git view takes the panel's content area, and gives it back", () => {
  assert.match(appShell, /className="panel-terminal-host"[\s\S]*?hidden=\{shell\.id !== group\.activeTabId\}/,
    "a shell is hidden while its column shows another tab (the Git view hides the whole column block)");
  assert.match(appShell, /active=\{rightPanelOpen && !gitPanelOpen && shell\.id === group\.activeTabId\}/,
    "and a hidden shell is not told it is active — its xterm must not repaint under the view");
  const at = appShell.indexOf('<div className="git-panel-keepalive"');
  const body = appShell.slice(
    appShell.lastIndexOf("{gitFolder ? (", at),
    appShell.indexOf("{/* Explorer column"),
  );
  assert.ok(body.length > 1200, "the panel's content area is read from AppShell");
  assert.ok(/<GitPanel/.test(body.slice(0, 900)), "the Git view is the branch's first case");
  // The view is kept mounted — across its own toggle **and** across the whole right
  // sidebar. Both hide it, and hidden it reads nothing: opening it again is the same
  // read of the repository, not a fresh one (the report: every open read git again).
  assert.match(body, /className="git-panel-keepalive" hidden=\{!rightPanelOpen \|\| !gitPanelOpen\}/,
    "the view is hidden, not unmounted, while its toggle or the sidebar is off");
  assert.match(body, /active=\{rightPanelOpen && gitPanelOpen\}/,
    "and the mounted view is told when it is off screen, so a hidden view reads nothing");
  // The one automatic reload is the repository, and the repository is the **Git view's
  // own** folder: a session of another project on the left sidebar, and the file list's
  // `Open Project/Folder`, are not news to this view. Only its own switcher is.
  assert.match(body, /key=\{gitFolder\}/,
    "the Git view's own repository is what remounts it — the one automatic reload");
  // Two folders, one per view: the file list's pick and the Git view's pick are separate
  // gestures, so neither control writes the other view's folder.
  const gitSwitch = appShell.slice(
    appShell.indexOf("const handleGitPanelSwitchRepository = useCallback"),
    appShell.indexOf("const handleSelectKnownProject = useCallback"),
  );
  assert.ok(gitSwitch.includes("setGitCwd(cwd);"), "the Git view's switcher moves the Git view's folder");
  assert.doesNotMatch(gitSwitch, /setPanelCwd\(/, "and it never moves the file list's folder");
  const adopt = appShell.slice(
    appShell.indexOf("const adoptProjectFolder = useCallback"),
    appShell.indexOf("const handleGitPanelSwitchRepository = useCallback"),
  );
  assert.ok(adopt.includes("setPanelCwd(cwd);"), "the file list's project row moves the tree's folder");
  assert.doesNotMatch(adopt, /setGitCwd\(/, "and it never moves the repository the Git view is reading");
  assert.match(appShell, /const gitFolder = gitListedCwd;/,
    "the Git view reads the folder its own state carries, and the folder only moves once the probe has answered (a probe in flight never blanks the view)");
  assert.match(appShell, /className="editor-groups"[\s\S]*?hidden=\{gitPanelOpen\}/,
    "the editors step aside as one block while the Git view is on screen; a shell is **in** a column now, so it never hides the block — that is the split the terminal tab's `Split Right` needs");
  assert.match(appShell, /const renderPanelGroupBody = \(group: EditorGroup\) => \{[\s\S]*?className="session-chat-panel"[\s\S]*?className="right-panel-empty"/,
    "the side-chat tab and the \"no file open\" line live in that block, so they step aside with it");
  const openFile = appShell.slice(appShell.indexOf("const handleGitPanelOpenFile"), appShell.indexOf("const handleGitPanelOpenFile") + 260);
  assert.match(openFile, /setGitPanelOpen\(false\)/, "opening a file from the view hands the panel to the file");
  assert.match(openFile, /handleOpenFile\(filePath, fileName\)/, "through the app's one open-file path");
  assert.match(appShell, /const GitPanel = dynamic\(\(\) => import\("\.\/GitPanel"\)\.then\(\(m\) => m\.GitPanel\)/,
    "the view is loaded on the first tap, not on the panel's load");
});

test("the branch tree is the app's own tree model, not Branchshift's copy of it", () => {
  for (const name of ["buildBranchTree", "flattenBranchTree"]) {
    assert.match(branch, new RegExp(`import \\{[^}]*\\b${name}\\b[^}]*\\} from "@/lib/branch-tree"`),
      `${name} builds the tree — the sidebar's own tree, folders from a / name`);
  }
  assert.match(branch, /import \{ filterBranchRows, removeProjectWorktree \} from "\.\.\/\.\.\/ProjectContextMenu"/,
    "the search box is the branch menu's own filter, and the bulk delete's worktree removal is that menu's own call");
  assert.match(branch, /sidebar-project-context-menu-branch-name/, "a branch name is the menu's class");
  assert.match(branch, /sidebar-project-context-menu-branch-mark/, "and its mark is the menu's glyph slot");
  assert.match(branch, /sidebar-project-context-menu-branch-chevron/, "a folder folds with the menu's chevron");
  assert.match(branch, /t\("sidebar\.remoteBranchTag"\)/, "a remote-only branch is tagged, as in the menu");
  assert.match(branch, /BranchIcon, WorktreeIcon.*from "\.\.\/\.\.\/GitIcons"/s, "the same glyphs as the rest of the app");
  // Branchshift's own contributions: the favourite star, the ahead/behind pair,
  // and the worktree that already holds a branch.
  assert.match(branch, /"git\.favorite"/, "the star is Branchshift's dashboard favourite");
  assert.match(branch, /setFavorite/, "and it is written through the command table");
  assert.match(branch, /git-branch-track/, "ahead and behind are shown on the row");
  assert.match(branch, /checkedOutWorktreePath/, "a branch checked out in another worktree says so");
  assert.match(branch, /onOpenWorktree/, "and its row can open that worktree");
});

test("one diff renderer, one patch parser, and git read through the panel's one door", () => {
  assert.match(detail, /from "\.\.\/\.\.\/DiffView"/, "the commit diff is painted by the app's one diff view");
  assert.match(detail, /<DiffView patch=\{patch\} \/>/, "the same renderer, handed the commit's patch");
  assert.match(diffView, /export function DiffView\(/, "the shared module exports the app's diff view");
  // The renderer's layout is the app-wide setting, read on every render: a commit's
  // diff, a file's diff and the chat's patch cards switch together. A renderer with a
  // local layout default is the bug this pins.
  assert.match(diffView, /useEffectiveDiffViewMode\(\)/, "the diff view reads the app's diff display mode");
  assert.match(diffView, /layout === "split"[\s\S]*SplitPatchView/, "and it can paint two columns");
  // The file panel's Diff tab is Monaco's diff editor — virtualized, so a large
  // file's diff loads instead of painting thousands of DOM rows — and the patch
  // renderer stays as the fallback for the answers that only carry a patch.
  assert.match(fileViewer, /import \{[^}]*MonacoDiffView[^}]*\} from ".\/MonacoDiffView"/, "the file panel imports the Monaco diff");
  assert.match(fileViewer, /<MonacoDiffView[\s\S]*?original=\{diffPane\.original\}/, "the file panel hands the diff's two sides to Monaco");
  assert.match(fileViewer, /<DiffView patch=\{activeDiff\?\.patch \?\? ""\} \/>/, "the patch renderer stays the fallback");
  const monacoDiff = read("./MonacoDiffView.tsx");
  assert.match(monacoDiff, /createDiffEditor\(/, "the diff is painted by Monaco's diff editor, not by DOM rows");
  assert.match(monacoDiff, /const mode = useDiffViewMode\(\)\.mode;/, "and it reads the app's diff display mode too — one layout switch, both renderers");
  assert.match(detail, /import \{ patchForFile \} from "@\/lib\/patch"/, "one file's section is cut by the shared patch parser");
  assert.match(detail, /fetch\(`\/api\/git\/commit-diff\?\$\{query\}`/, "a commit's patch comes from the app's route");
  // Every git read and write in the panel is a command name on one envelope, and the
  // envelope's one POST carries the panel's deadline (lib/fetch-timeout.ts): a request
  // queued behind the page's streams must not leave the panel reading forever.
  assert.match(api, /fetchWithDeadline\(\s*"\/api\/git\/execute",\s*timeoutMs,/, "the bridge replacement is one POST, with a deadline");
  assert.doesNotMatch(api, /fetch\("\/api\/git\/execute"/, "no bare fetch on the panel's one door");
  for (const source of [panel, branch, log, detail, commit]) {
    assert.doesNotMatch(source, /fetch\("\/api\/git\/execute|new WebSocket|child_process/,
      "a view never talks to the transport around the hook");
  }
  assert.match(log, /gitCommand<GraphPage>\(target, "getGraphData"/, "the graph page is a named command");
  assert.match(log, /gitCommand<GraphPage>\(target, "loadMoreLog"/, "and its continuation is another");
  assert.match(commit, /"commitChanges"/, "the commit is a command, with the selections as data");
  assert.match(commit, /"shelveChanges"|"unshelveChanges"/, "the shelf is commands, not a shell");
  assert.match(branch, /"checkoutBranch"|"mergeBranch"|"rebaseBranch"/, "so are the branch operations");
});

test("the graph is Branchshift's geometry, windowed, and paged from a snapshot", () => {
  assert.match(log, /const ROW_HEIGHT = 28;/, "the row pitch is the reference's");
  assert.match(log, /const COLUMN_WIDTH = 10;/, "the lane pitch is the reference's");
  assert.match(log, /const LANE_COLORS = \[[\s\S]*?\];/, "the eight lane colours come with it");
  assert.match(log, /const laneColor = \(index: number\) => LANE_COLORS\[index % LANE_COLORS\.length\]/,
    "a lane keeps its colour by index, as Branchshift assigns it");
  assert.match(log, /function linePath\([\s\S]*?M \$\{fromX\} \$\{fromY\}[\s\S]*?diagonal/,
    "a lane line is one row of diagonal out of its lane, then vertical in the lane it lands in");
  assert.doesNotMatch(log, /const diagonalStartY = toY - diagonalHeight/,
    "no direction runs vertical down the lane it leaves: that rail paints through the next branch's node");
  assert.match(log, /function resolveVisibleTarget/, "a filtered-out parent is walked through, not dropped");
  assert.match(log, /useVirtualizer/, "the commit list is windowed");
  assert.match(log, /visibleLines = geometry\.lines\.filter/, "so is the SVG layer, which is the point of the pitch");
  assert.match(log, /snapshot/, "a page continues from the layout snapshot");
  assert.match(log, /status === "ref-unavailable"/, "a branch that vanished mid-filter keeps its own message");
  assert.match(log, /page\.status === "ok"[\s\S]*setCommits\(\(current\)/, "the next page appends, without losing the first");
});

test("nothing reads git on a timer, and the live refresh is the stream's", () => {
  for (const [name, source] of [
    ["GitPanel.tsx", panel],
    ["GitDialogs.tsx", dialogs],
    ["BranchSidebar.tsx", branch],
    ["LogPanel.tsx", log],
    ["CommitDetail.tsx", detail],
    ["CommitPanel.tsx", commit],
  ]) {
    // The rule is the *read*: nothing asks git on a repeating timer. A one-shot timer
    // that hands back a transient mark (the `Locate` mark, the `Locate` notice) is not
    // a read, so the check names what it is about — a repeating timer, and any timer
    // whose body reaches for git.
    // The one exception is the commit tab's auto-refresh while a worker runs,
    // scoped to that tab and the run's life (GitPanel's COMMIT_AUTO_REFRESH_MS).
    if (name === "GitPanel.tsx") {
      assert.match(source, /if \(!active \|\| !workerRunning \|\| tab !== "commit"\) return;/);
      assert.match(source, /const timer = setInterval\(\(\) => \{[\s\S]*?gitCommand\(target, "refreshGitState"\)/);
    } else if (name === "CommitPanel.tsx") {
      // A one-shot rAF opens the Recent fold's animation; it reads no git.
      assert.doesNotMatch(source, /setInterval\(/, `${name} runs no repeating timer`);
    } else {
      assert.doesNotMatch(source, /setInterval\(|requestAnimationFrame\(/, `${name} runs no repeating timer`);
    }
    for (const call of source.match(/setTimeout\([^)]*\)/g) ?? []) {
      assert.doesNotMatch(call, /gitCommand|useGitQuery|\brun\(|refresh\(|requestRef|loadMore/,
        `${name}: ${call} is a git read on a timer, not a mark handed back`);
    }
  }
  assert.match(log, /setTimeout\(\(\) => setLocated\(null\), LOCATE_MARK_MS\)[\s\S]{0,40}clearTimeout\(timer\)/,
    "the only LogPanel timers are the `Locate` mark and notice, and both are released with their effect");
  assert.match(api, /openSharedEventStream<GitEvent>\(\{/, "the watcher arrives as the server's own stream, shared by the tabs that show this repository");
  assert.match(api, /name: gitEventsStreamName\(target!\)/, "one stream per repository per browser: the panel's own reads compete with it for the browser's six HTTP/1.1 connections");
  assert.match(api, /eventNames: GIT_EVENT_NAMES/, "the server names its events (lib/git/events.ts) and the client listens for those names — a listener for a name the server never sends leaves the panel silent");
  assert.doesNotMatch(api, /new EventSource\(/, "no raw per-panel stream: a second tab on the same repository shares the connection");
  assert.match(api, /timer = setTimeout\(flush, batchMs\)/,
    "the burst batching lives in the transport, where the watcher's dozen events arrive");
  assert.match(api, /clearTimeout\(timer\)/, "and the timer is released with the stream");
  assert.match(log, /requestRef/, "a stale answer for another filter is dropped");
  assert.match(api, /if \(request !== requestRef\.current\) return;/, "in the shared read hook, once, not per call site");
});

test("loading, empty and error are named, in words, in all three packs", () => {
  const sources = [panel, branch, log, detail, commit, dialogs];
  const keys = new Set();
  for (const source of sources) {
    for (const match of source.matchAll(/t\("(git\.[A-Za-z]+)"/g)) keys.add(match[1]);
  }
  assert.ok(keys.size >= 120, `the panel's copy is keyed (${keys.size} keys)`);
  const locales = read("../lib/i18n/locale-plugins.ts");
  for (const key of keys) {
    const quoted = `"${key}"`;
    const count = locales.split(quoted).length - 1;
    assert.equal(count, 3, `${key} is in English, Simplified Chinese and Traditional Chinese`);
    const shapes = [...locales.matchAll(new RegExp(`"${key}": "([^"]*)"`, "g"))].map((m) =>
      [...m[1].matchAll(/\{(\w+)\}/g)].map((p) => p[1]).sort().join(","),
    );
    assert.equal(new Set(shapes).size, 1, `${key} takes the same placeholders in every locale (${shapes.join(" | ")})`);
  }
  assert.match(ui, /role=\{kind === "error" \? "alert" : "status"\}/, "a state that finished is announced");
  assert.match(ui, /role="alert"/, "and a read that failed is announced");
  for (const key of ["git.changesEmpty", "git.logEmpty", "git.branchesLoading", "git.refUnavailable", "git.conflictEmpty"]) {
    assert.ok(sources.some((source) => source.includes(`"${key}"`)), `${key} is the panel's own words for a state`);
  }
});

test("the panel's CSS is the app's, in the fork stylesheet, with no invented palette", () => {
  assert.ok(cssSectionStart > 1500, "the panel has its own commented section at the end of native-theme.css");
  assert.ok(cssSection.length > 4000, "and it carries the panel, not a stub");
  // Hex values in comments name the tokens they discuss; the rule is about declarations.
  assert.doesNotMatch(cssRules.replace(/\/\*[\s\S]*?\*\//g, ""), /#[0-9a-fA-F]{3,8}\b/, "no hex colour in the section");
  assert.doesNotMatch(cssRules, /rgba?\(/, "no raw rgb()");
  assert.doesNotMatch(cssRules, /font-size: \d+px/, "no pixel font size — the app has --fs-* tokens");
  assert.match(cssRules, /font-size: var\(--fs-small\)/, "fonts are tokens");
  assert.match(cssRules, /\.git-tree-scroll,[\s\S]*?\.git-panel-file-list \{[\s\S]*?overflow-y: auto;[\s\S]*?overflow-x: hidden;/,
    "a long list scrolls inside the view, never sideways on the page");
  assert.match(cssRules, /\.git-commit-diff,[\s\S]*?\.git-panel-diff \{[\s\S]*?overflow: auto;/,
    "a long diff line scrolls inside the diff box");
  assert.match(cssRules, /@media \(pointer: coarse\) \{[\s\S]*?\.git-icon-button,[\s\S]*?width: 36px;/,
    "a finger gets a 36px plate for the panel's icon buttons");
  assert.match(cssRules, /--git-graph-node-hole: var\(--bg-panel\)/,
    "even the graph's node hole is a token, so a theme change repaints it");
});

test("the panel's menus are the application's menu surface, and they behave", () => {
  assert.match(ui, /className=\{`native-popover app-menu git-menu\$\{layer === "page" \? " git-menu--page" : ""\}`\}/,
    "the context menu is the app's menu, with the page layer riding the class for the body portal");
  assert.match(ui, /role="menu"/, "with the menu roles a screen reader expects");
  assert.match(ui, /role=\{item\.checked === undefined \? "menuitem" : "menuitemcheckbox"\}/,
    "a toggle row is a checkbox row");
  assert.match(ui, /scrollMovesAnchor\(event\.target, menu\.anchor\)/,
    "a window-wide scroll listener asks whether that scroll moves this menu's control");
  assert.match(ui, /function GitDialog\(\{[\s\S]*role="dialog"[\s\S]*aria-modal="true"/,
    "the dialogs are the app's modal surface");
  // Branchshift asked the extension host for these; the client does them.
  assert.match(branch, /navigator\.clipboard\?\.writeText/, "copy is the browser's clipboard");
  assert.match(detail, /navigator\.clipboard\?\.writeText/, "in the detail rows too");
  assert.match(commit, /"git\.exportPatch"/, "a patch leaves through the clipboard as data");
  assert.doesNotMatch(commit, /git\.importPatch/, "the Idea Shelf clipboard import is gone with the shelf, and no patch is pasted into a shell");
});

test("the columns split, and stack when the panel is too narrow for them", () => {
  assert.match(panel, /NARROW_BREAKPOINT/, "the width the split gives way at is named");
  assert.match(panel, /host\.clientWidth/, "measured on the panel's own box, not the window");
  assert.match(panel, /width < NARROW_BREAKPOINT/, "and compared to the named breakpoint");
  assert.match(panel, /ResizeObserver/, "and re-measured when the panel is dragged");
  assert.match(panel, /gridTemplateColumns:[\s\S]{0,120}?\$\{split\}px 0px minmax\(0, 1fr\)/,
    "the split is a grid column, so the log side cannot be squeezed to nothing, and the "
    + "divider's own track is zero-wide: the handle sits on the tree's border, so the log's "
    + "horizontal rules (the section header's, the commit detail's) meet it instead of stopping short");
  assert.match(panel, /"0px 0px minmax\(0, 1fr\)"/,
    "the head's fold press lands the same grid with the side track at 0px: the log takes the "
    + "panel, and the tree stays mounted — its read, folds and scroll belong to the reader");
  assert.match(panel, /panel-resize-handle git-split-resizer/, "the divider is the app's resizable handle");
  assert.match(panel, /role="separator"[\s\S]*aria-orientation="vertical"/, "announced as a separator");
  assert.match(panel, /ArrowLeft[\s\S]*clampSplit/, "a keyboard moves it, and the clamp keeps it sane");
  assert.match(panel, /localStorage/, "the width survives a reload");
  assert.match(panel, /git-narrow/, "narrow: the branch tree and the log take turns, in the panel's own tab row");
});

test("the panel names its repository, and switches between the ones the folder can reach", () => {
  assert.match(panel, /fetchGitRepos/, "the list is the repos route, not a client-side guess");
  assert.match(panel, /aria-haspopup="menu"/, "the switcher is a menu");
  assert.match(panel, /role="menuitemradio"/, "with one selected repository");
  assert.match(panel, /\{repo\.isWorktree \? <WorktreeIcon/, "a linked checkout is marked by the header's worktree glyph, in front of its branch");
  assert.ok(!/git-repo-row-tag/.test(panel),
    "and not by the word `worktree` in a pill: the glyph says it, the pill took the branch name's width");
  assert.match(appShell, /projects=\{appProjectList\.length \? appProjectList : undefined\}/,
    "the Projects group is the sidebar's own project list, handed down by the shell");
  assert.match(panel, /\{projectRows\.map\(\(project\) => \(/, "and every project of it gets a row");
  assert.match(panel, /isGitRepository|t\("git\.repoNone"\)/, "and a folder that is not one says so");
  assert.match(api, /\/api\/git\/repos\?\$\{query\}/, "the route is the panel's only way to the list");
  assert.match(api, /cwd=\$\{encodeURIComponent\(cwd\)\}/, "the folder is named in the query");
  assert.match(api, /&projects=1/, "and the app's projects are asked for with it");

  // The switcher's menu is placed in the window, not inside the panel. The panel
  // and the right panel above it are both clipping boxes, and a 280px menu
  // clipped at the panel's own edge cut every project name to a stem
  // (“auto…”, “pi-desk-br…”): a list whose rows the reader cannot name is not a
  // project list. Its width is the rows' width, its cap is the screen.
  assert.match(panel, /repoMenuAt/, "the menu's box is computed, not left to the panel");
  assert.match(panel, /repoButtonRef[\s\S]{0,400}getBoundingClientRect\(\)/, "from the button's own box");
  assert.match(panel, /window\.innerWidth - box\.width - margin/, "and pulled back into the window once its box is measured");
  assert.match(cssSection, /\.git-repo-menu \{[^}]*position: fixed/, "the menu is a window-level popover, so no panel clips it");
  assert.match(cssSection, /\.git-repo-menu \{[^}]*width: max-content/, "as wide as its rows, so a name is read whole");
  assert.match(cssSection, /\.git-repo-menu \{[^}]*max-width: calc\(100vw - 16px\)/, "capped by the screen");
});

test("the Git view's page survives the repository switch, and the remount stays", () => {
  // The picker's switch remounts the view (the key is the repository, pinned above) —
  // that is the refetch of the new repository's data, and it stays. What the remount
  // used to take with it was the page the reader was on: the branches tree, the
  // commits log, the commit workflow all reset to the tree. The page is the panel's,
  // so it rides the panel's own record (Q3: panel-workspace, not a store of its own).
  assert.match(panelHook, /gitTab: options\.gitPanelTab,/, "the record carries the Git view's page");
  assert.match(panelHook, /setGitPanelTab\(workspace\.gitTab\);/, "and the restore hands it back to the shell");
  assert.match(appShell, /const \[gitPanelTab, setGitPanelTab\] = useState<PanelGitTab>\("branches"\);/,
    "the shell holds the page, defaulting to the tree the panel has always started on");
  assert.match(appShell, /gitPanelOpen,\n    gitPanelTab,\n    panelTabOrder,/, "the shell wires the page into the panel record");
  assert.match(appShell, /setGitPanelOpen,\n    setGitPanelTab,\n    setPanelTabOrder,/, "with its setter, so a change is written");
  assert.match(appShell, /initialTab=\{gitPanelTab\}/, "and hands the page to every remounted view");
  assert.match(appShell, /onTabChange=\{setGitPanelTab\}/, "so every page change is recorded");
  assert.match(panel, /useState<PanelTab>\(initialTab \?\? "branches"\)/,
    "the view opens on the page the record carries, not on a fixed one");
  assert.match(panel, /setTabState\(next\);\s*onTabChange\?\.\(next\);/,
    "every switch reports itself, so the record tracks the page the reader is on");
  // Q2: the boundary is the tab only. The remount — the new repository's refetch — stays.
  const body = appShell.slice(
    appShell.indexOf('<div className="git-panel-keepalive"'),
    appShell.indexOf("</GitPanel>", appShell.indexOf("<GitPanel")),
  );
  assert.match(body, /key=\{gitFolder\}/, "the repository switch still remounts the view");
});
