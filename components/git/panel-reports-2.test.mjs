// The second batch of panel reports, from the running app and its screenshots.
// The layout of the Log is measured in the browser (`e2e/git-panel.mjs`); what is
// cheap to pin at the source — a media query, a phone affordance, the words in
// three packs, the shape of a date — is pinned here.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (rel) => readFile(new URL(`../../${rel}`, import.meta.url), "utf8");

const css = await read("app/native-theme.css");
const logPanel = await read("components/git/log/LogPanel.tsx");
const gitPanel = await read("components/GitPanel.tsx");
const branchSidebar = await read("components/git/branch/BranchSidebar.tsx");
const appShell = await read("components/AppShell.tsx");
const chip = await read("components/TopbarProjectChip.tsx");
const tip = await read("components/TopbarTip.tsx");
const gitUi = await read("components/git/git-ui.tsx");
const logQueries = await read("lib/git/log-queries.ts");
const locale = await read("lib/i18n/messages/en.ts");
const localeSource = await read("lib/i18n/messages/zh-CN.ts");
const localeTw = await read("lib/i18n/messages/zh-TW.ts");
const plugins = await read("lib/i18n/locale-plugins.ts");

/** The rules of one `@media (max-width: 640px)` block that mentions `selector`. */
function phoneRule(selector) {
  const blocks = css.split("@media (max-width: 640px) {").slice(1);
  const hits = blocks.filter((block) => block.includes(selector));
  assert.ok(hits.length > 0, `the phone has a rule for ${selector}`);
  return hits.join("\n");
}

await test("1. the phone's open card is the viewport, and its strip keeps no expand control", () => {
  // Opened on a phone, the card starts at the viewport top: the conversation's
  // header (the session title, the project chip, the bar's actions) sits behind it,
  // as it does behind the left drawer. The card's own `×` in the strip's right end
  // is the way out (`e2e/panel-collapse.mjs` measures that hit test). With the
  // header gone there is no card/screen pair left to switch between, so the strip
  // carries no expand control at phone width — upstream's rule, for the same reason.
  const block = phoneRule(".file-panel-expand-button");
  assert.match(block, /\.file-panel-expand-button \{\s*\n\s*display: none;/, "the button is hidden on a phone: the card is already the screen");
  assert.doesNotMatch(gitPanel, /onToggleFullWidth|file-panel-expand-button/,
    "the Git view's header draws no second expand button");
  assert.match(block, /\.right-panel-container\.right-panel-open\.right-panel-full-width \{[\s\S]*?top: 0;[\s\S]*?height: var\(--app-viewport-height, 100dvh\);/,
    "expanded is the whole viewport");
  // The phone block pins the card with `top: 0 !important; height: 100dvh !important`,
  // so the plain open state carries the same weight. It used to read `top: 52px`,
  // which left the chat's header painted above a panel the user had just opened.
  assert.match(block, /\.right-panel-container\.right-panel-open:not\(\.right-panel-full-width\) \{[\s\S]*?top: 0 !important;[\s\S]*?height: var\(--app-viewport-height, 100dvh\) !important;/,
    "open, the card covers the header, so the two phone states are one box");
});

await test("1b. the Git view has one read-again button, and it is the header's", () => {
  // The Branches and Commits section headers each used to carry a refresh of their
  // own, and none of the three fetched: they re-read git's **local** refs, so a
  // branch pushed on another machine never appeared and every button answered
  // "nothing changed". The header's button is the one press, and it runs
  // `git fetch` for the checkout's remotes before it re-reads.
  assert.match(gitPanel, /onClick=\{\(\) => void fetchAndReload\(\)\}/,
    "the header's button fetches the remotes, then re-reads the repository");
  assert.match(gitPanel, /gitCommand\(target, "fetchAll"/, "through the command table's fetch");
  assert.equal((gitPanel.match(/label=\{t\("gitPanel\.reloadFetchTitle"\)\}/g) ?? []).length, 1,
    "one label, one button: the panel's header");
  assert.doesNotMatch(branchSidebar, /RefreshIcon/,
    "the Branches header carries no read-again button of its own");
  assert.doesNotMatch(logPanel, /RefreshIcon/,
    "and neither does the Commits header: the header's press re-reads both");
});

await test("1c. the remote branches start folded, and the fold opens for what the reader asked for", () => {
  // A real remote lists every branch anyone ever pushed. The rows a reader taps are
  // the local ones, so REMOTE opens folded — with its count on the header, because
  // the number is the reason to open it.
  assert.match(branchSidebar, /const DEFAULT_SECTION_COLLAPSED: Readonly<Record<string, boolean>> = \{ remote: true \};/,
    "the default is one constant, named");
  assert.match(branchSidebar, /useState<Record<string, boolean>>\(\{ \.\.\.DEFAULT_SECTION_COLLAPSED \}\)/,
    "the tree starts that way, not open");
  assert.match(branchSidebar, /setSectionCollapsed\(\{ \.\.\.DEFAULT_SECTION_COLLAPSED \}\);/,
    "and a repository switch starts folded again, not open with the last project's names");
  // The fold must never hide what the reader asked for: a search that matches a remote
  // branch, and a remote ref the log is filtered by, open the section.
  assert.match(branchSidebar, /if \(!\(query\.length > 0 \|\| selected\?\.type === "remote"\)\) return;/,
    "a search result and a picked remote ref open the fold");
  assert.match(branchSidebar, /setSectionCollapsed\(\(current\) => \(current\.remote \? \{ \.\.\.current, remote: false \} : current\)\)/,
    "and the write is a no-op when the section is already open");
});

await test("2. the phone's header names the project and opens the app's projects", () => {
  // The branch is the first thing cut on a phone and the least useful thing there;
  // the project is what a reader taps, and the branch is one tap away in the Git panel.
  assert.match(phoneRule(".app-topbar-branch"), /\.app-topbar-branch \{\s*\n\s*display: none;/, "the branch chip stays on the desktop");

  assert.match(chip, /projects\?: \{ name: string; path: string \}\[\]/, "the chip can be given the project list");
  assert.match(chip, /t\("chat\.projectListTitle"\)/, "the tip is titled, in the app's words");
  assert.match(chip, /className=\{`app-topbar-project-row\$\{project\.path === currentPath \? " is-current" : ""\}\`\}/,
    "the project this session works in is marked");
  assert.match(chip, /onSelectProject\?\.\(project\.path\);\s*\n\s*close\(\);/, "picking a row switches, and closes the tip");
  assert.match(tip, /const close = useCallback\(/, "the shared tip knows how to close, for a tip that became a list");

  assert.match(appShell, /const appProjectList = useMemo\(/, "the shell builds the app's project list — the sidebar's own project roots");
  assert.match(appShell, /const topbarProjects = isMobile && appProjectList\.length \? appProjectList : null;/,
    "the phone's header is the surface that takes the project list; a desktop header that is merely narrow keeps the chip it has when it is wide, with the same click and the same tip");
  assert.match(appShell, /const headerCompactMode = isMobile \|\| headerCompact;/, "narrow is measured off the bar itself (ResizeObserver), and it drives spacing, never which control is there");
  assert.match(appShell, /getProjectDisplayName\(root, availableProjectRoots\)/, "with the sidebar's names");
  assert.match(appShell, /onSelectProject=\{topbarProjects \? handleTopbarProjectSelect : undefined\}/, "and it is wired, only when there is a list");
  assert.match(appShell, /handleNewSession\(`project-\$\{Date\.now\(\)\}`, projectRoot, "project"\)/, "picking one opens a session in that project");

  for (const [name, source] of [["en", locale], ["zh-CN", localeSource], ["zh-TW", localeTw]]) {
    assert.match(source, /"chat\.projectListTitle":/, `${name} names the list`);
  }
});

await test("4. the filter chip is on the row that names the view", () => {
  const header = logPanel.slice(logPanel.indexOf('className="git-panel-section-header"'));
  const chips = header.indexOf('className="git-filter-chips"');
  const filterRow = header.indexOf('className="git-filter-row"');
  assert.ok(chips > 0, "the chips are in the header's subtree");
  assert.ok(chips < filterRow, "the chip comes with the title, before the filter fields");
  assert.match(logPanel, /<span className="git-chip-label">\{selectedRef\.name\}<\/span>/, "the name is a label that truncates, the × does not");
  assert.match(css, /\.git-panel-section-header \.git-filter-chips \{\s*\n\s*padding: 0;/, "the row is not padded a second time");
});

await test("5. the row states the date and the time, not “14h”", () => {
  assert.match(gitUi, /export function formatLogDate\(iso: string\): string/, "the panel has its own formatter");
  // Zero padded, so the column sorts as it reads, and empty for a value that is
  // not a time. The rendered form is asserted in the browser (`e2e/git-panel.mjs`).
  assert.match(gitUi, /`\$\{date\.getFullYear\(\)\}-\$\{pad\(date\.getMonth\(\) \+ 1\)\}-\$\{pad\(date\.getDate\(\)\)\} \$\{pad\(date\.getHours\(\)\)\}:\$\{pad\(date\.getMinutes\(\)\)\}`/,
    "YYYY-MM-DD HH:MM, built from local time");
  assert.match(logPanel, /\{formatLogDate\(commit\.authorDate\)\}/, "the row's date column uses it");
  assert.match(logPanel, /<span className="git-log-date" title=\{formatFullTime\(commit\.authorDate\)\}>/, "with the full time as its title");
});

await test("6. the search box says what it searches, and the server reads a hash", async () => {
  assert.match(plugins, /"git\.filterSearch": "Search the message or the hash"/, "the field names both halves");
  assert.match(logPanel, /placeholder=\{t\("git\.filterSearch"\)\}/, "and the field shows it");
  const server = await read("lib/git/git-service.ts");
  assert.match(server, /hashQuery \? Math\.min\(pageMax \* 4, 2000\) : pageMax/, "a hash search reads a wider page, then cuts it back");
});

await test("7. a branch row's name reaches git, with a slash in it or without one", () => {
  // The panel sends the branch the way git takes it; the service resolves the
  // namespaces in git's own order, so `bak/4pi-desk-main` is a branch and not a
  // remote-tracking ref.
  assert.match(logPanel, /base\.branch = selectedRef\.name;/, "the panel sends the name git is asked for");
  assert.match(logQueries, /refIdentityFromFullRef\(params\.branch\)[\s\S]{0,40}probePlainBranch\(gitService, params\.branch\)/,
    "a plain name is probed, not refused");
  assert.match(logQueries, /\[\["local", "refs\/heads\/"\], \["remote", "refs\/remotes\/"\]\]/, "in git's order of preference");
  assert.match(logQueries, /if \(!isPlainRefName\(name\)\) return null;/, "and a name that is not a ref name is refused");
});

await test("8. the filter row keeps its own band of space, and one box for every field", () => {
  assert.match(css, /\.git-filter-row \{[\s\S]*?padding: 5px 8px;/,
    "5px above the fields under the header's own rule and 5px below, so the fields sit at the "
    + "same height as the branch tree's search row and the two lists start level");
  assert.match(css, /\.git-log-panel > \.git-panel-section-header \{[\s\S]*?border-bottom: 1px solid var\(--separator, var\(--border\)\);/,
    "the Commits header carries the rule that closes it, in the repository row's ink, so the "
    + "two heads across the split are one band");
  assert.doesNotMatch(css, /\.git-log-panel \.git-filter-row \{[^}]*border-top:/,
    "and the filter row keeps none, or the two 1px lines touch into a double seam");
  assert.match(css, /\.git-panel-section-header\.is-search-row \{\s*\n\s*gap: 4px;/,
    "the branch tree's search rides its header row (the field and the `+` are one pair, "
    + "so they sit at the pair's gap, not the row's air between separate presses)");
  assert.match(css, /\.git-panel-section-header\.is-search-row \.git-search-input \{\s*\n\s*flex: 1 1 auto;\s*\n\s*min-width: 0;/,
    "the field is that row's flexible part, so at the split's minimum the header's "
    + "controls keep their box and nothing overlaps");
  assert.match(css, /\.git-search-input,\s*\n\.git-date-input \{[\s\S]{0,120}?height: var\(--panel-header-control-h\);/,
    "and the date boxes take the header's control height with the text boxes, so the row is one height");
});
