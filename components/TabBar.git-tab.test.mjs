import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = async (file) => (await readFile(new URL(file, import.meta.url), "utf8")).replace(/\r\n/g, "\n");

/**
 * The Git view is a tab of the right panel's bar.
 *
 * The panel had two ways to show a viewer (the tab bar) and one that was not a
 * tab (the strip's Git glyph, which hid the tabs' content). A view that is not a
 * tab cannot be picked from the bar, so it was not part of the panel's mutual
 * exclusion: the bar kept showing a file as selected while the Git view covered
 * it, and the count that decides opening the view hung off a glyph in a strip of
 * icons. The assertions below pin the tab: it is pinned to the repository, it
 * carries the changed-file count, selecting it is the panel's own exclusion, and
 * switching tabs never unmounts the view — a look away is not a reason to read
 * the repository again.
 */

test("the Git tab is a tab of the bar, with the glyph and the count it is about", async () => {
  const bar = await read("./TabBar.tsx");
  assert.match(bar, /kind\?: "terminal" \| "artifact" \| "side" \| "git"/,
    "the bar knows the Git view as a tab kind");
  assert.match(bar, /badge\?: number \| null;/,
    "a tab can carry a count beside its label");
  assert.match(bar, /tab\.kind === "git" \? \(\s*<svg[\s\S]{0,200}<line x1="6" y1="4" x2="6" y2="15" \/>/,
    "the Git tab wears the branch glyph, the same one the strip's toggle uses");
  assert.match(bar, /className="file-tab-badge"\s*aria-hidden="true"\s*data-count=\{tab\.badge\}/,
    "the count is drawn, and the label already speaks it (the badge is decorative)");
  assert.match(bar, /aria-controls=\{tab\.kind === "git" \? "git-panel" : undefined\}/,
    "the tab points at the view it shows");
  assert.match(bar, /t\("gitPanel\.tabLabel"\)/,
    "the tab is named in words, not by the glyph alone");
  assert.match(bar, /tab\.kind === "git" \? "gitPanel\.hide" : "i18n\.close"/,
    "closing the tab says what it does: it hides the view");
});

test("the Git view belongs to the repository, and the panel's record owns its id", async () => {
  const shell = await read("./AppShell.tsx");
  assert.match(shell, /const GIT_PANEL_TAB_ID = PANEL_GIT_TAB_ID;/,
    "one id for the view, shared with the panel's record, so no code path treats it as a file tab");
  assert.match(await read("../lib/panel-workspace.ts"), /export const PANEL_GIT_TAB_ID = "git:panel";/,
    "the id itself is the lib's, so a restored record's `\"git:view\"` lands on the same view");
  assert.match(shell, /panelFolder && \(\s*\/\/ The Git view's way in: the strip's button/,
    "the panel's own folder is the gate: no folder, no repository button; a conversation never removes one");
  assert.match(shell, /gitPanelTitle = translate\(gitPanelOpen \? "gitPanel\.hide" : "gitPanel\.show"\)\s*\+ \(changesCount > 0 \? ` — \$\{translate\("sidebar\.changedFiles", \{ count: changesCount \}\)\}` : ""\)/,
    "the button carries the working tree's changed-file count in its spoken title");
  const panelTabsStart = shell.indexOf("const panelTabs: Tab[] = useMemo(");
  assert.ok(panelTabsStart >= 0, "the bar's tabs come from one list");
  const panelTabsBlock = shell.slice(panelTabsStart, shell.indexOf("const panelTabById", panelTabsStart));
  assert.match(panelTabsBlock, /orderPanelTabs\(\[\.\.\.fileTabs[\s\S]*panelTabOrder\)/,
    "the bar's tabs are the panel's documents, in the order the user dragged them");
  assert.doesNotMatch(panelTabsBlock, /GIT_PANEL_TAB_ID|gitPanelTab|kind: "git"/,
    "the Git view is not one of them — it is the strip's button, so no row can wear the view");
});

test("picking a tab puts the Git view away, in both directions", async () => {
  const shell = await read("./AppShell.tsx");
  assert.match(shell, /activeTabId=\{stripActiveTabId\(activeFileTabId\)\}/,
    "the bar's lit tab answers to the strip's Git button too: while the view is shown no document row is lit");
  const lit = shell.match(/const stripActiveTabId = useCallback\([\s\S]*?\[gitPanelOpen\],\s*\);/);
  assert.ok(lit, "one named function decides which tab a strip lights");
  assert.match(lit[0], /gitPanelOpen \? GIT_PANEL_TAB_ID : tabId/,
    "the Git view is the lit thing, so its id (never a row in the strip) is what lights nothing");
  assert.match(shell, /activeTabId=\{stripActiveTabId\(group\.activeTabId\)\}/,
    "a split column follows the same rule as the panel's own strip");
  assert.match(shell, /onSelectTab=\{handleSelectPanelTab\}/);
  assert.match(shell, /onCloseTab=\{handleClosePanelTab\}/);
  const select = shell.match(/const handleSelectPanelTab = useCallback\(\(tabId: string\) => \{[\s\S]*?\}, \[handleGitPanelToggle, setActiveFileTabId\]\);/);
  assert.ok(select, "the panel's tab picker is one named handler");
  assert.match(select[0], /if \(tabId === GIT_PANEL_TAB_ID\) \{[\s\S]*?handleGitPanelToggle\(\);[\s\S]*?return;/,
    "a record that names the Git view as the active tab presses the strip's button");
  assert.match(select[0], /setGitPanelOpen\(false\);\s*setActiveFileTabId\(tabId\);/,
    "picking any other tab hands the content area back — the reader never has to close the Git view first");
  const toggle = shell.match(/const handleGitPanelToggle = useCallback\(\(\) => \{[\s\S]*?\}, \[gitPanelOpen, isMobile\]\);/);
  assert.ok(toggle, "the button's press is one named handler");
  assert.match(toggle[0], /if \(gitPanelOpen\) \{\s*setGitPanelOpen\(false\);\s*return;/,
    "pressing the button while the view is shown puts the view away");
  assert.match(toggle[0], /setGitPanelOpen\(true\);\s*setRightPanelOpen\(true\);/,
    "and pressing it again brings the view and the panel back");
  const close = shell.match(/const handleClosePanelTab = useCallback\(\(tabId: string\) => \{[\s\S]*?\}, \[handleCloseFileTab\]\);/);
  assert.ok(close, "the panel's tab closer is one named handler");
  assert.match(close[0], /if \(tabId === GIT_PANEL_TAB_ID\) \{\s*setGitPanelOpen\(false\);\s*return;/,
    "a record that asks to close the Git view hides it; it does not remove a tab the repository owns");
  assert.match(close[0], /handleCloseFileTab\(tabId\);/,
    "every other tab closes the way it always did");
});

test("switching to the Git tab and back does not read the repository again", async () => {
  const shell = await read("./AppShell.tsx");
  assert.match(shell, /className="git-panel-keepalive" hidden=\{!rightPanelOpen \|\| !gitPanelOpen\}/,
    "the view is hidden, not unmounted, while another tab is shown — and while the sidebar is closed");
  assert.match(shell, /active=\{rightPanelOpen && gitPanelOpen\}/,
    "and the kept view is told it is off screen, so a hidden view reads nothing");
  assert.match(shell, /<GitPanel\s*key=\{gitFolder\}/,
    "it is remounted only when **its own** repository changes — the file list's project pick never remounts it");
});

test("the tab's badge is the app's ink, in the fork stylesheet", async () => {
  const css = await read("../app/native-theme.css");
  const rule = css.match(/\.file-tab-badge \{[\s\S]*?\}/);
  assert.ok(rule, "the tab badge is a class, not an inline style");
  assert.match(rule[0], /background: var\(--accent\);/);
  assert.match(rule[0], /color: var\(--bg-panel\);/);
  assert.doesNotMatch(rule[0], /#[0-9a-fA-F]{3,8}/, "no invented palette in a component rule");
});

test("the tab is named in every language pack", async () => {
  // The fork's Git panel strings live in lib/i18n/locale-plugins.ts, which
  // carries all three locales; messages/*.ts is upstream's pack and never sees
  // a fork key.
  const packs = await read("../lib/i18n/locale-plugins.ts");
  const locales = packs.match(/"gitPanel\.tabLabel": "[^"]+"/g) ?? [];
  assert.equal(locales.length, 3, "en, zh-CN and zh-TW each name the Git tab");
});
