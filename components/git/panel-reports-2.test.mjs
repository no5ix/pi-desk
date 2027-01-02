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
  assert.doesNotMatch(logPanel, /<GitIconButton[^>]*>[\s\S]*?<GitRefreshIcon \/>/,
    "and neither does the Commits header: the header's press re-reads both");
  assert.doesNotMatch(logPanel, /label=\{t\("gitPanel\.reloadFetchTitle"\)\}/, "no second read-again button in the log header");
});

await test("1c. the remote branches and the tags start folded, and the fold opens for what the reader asked for", () => {
  // A real remote lists every branch anyone ever pushed, and a real repository wears
  // dozens of tags. The rows a reader taps are the local ones, so REMOTE and TAGS
  // open folded — with their counts on the headers, because the numbers are the
  // reason to open them (reported: the panel opening on a wall of tags).
  assert.match(branchSidebar, /const DEFAULT_SECTION_COLLAPSED: Readonly<Record<string, boolean>> = \{ remote: true, tags: true \};/,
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

await test("2. the phone's header names the project with the control a desktop has", () => {
  // The header's project chip is the same control on every device: a label, a glyph, and a
  // tap that opens the app's `Path` tip. It used to turn into the sidebar's project list on
  // a phone, and a tap on the label the row cut to one letter opened a column of folders
  // taller than the screen — the report was "I click the branch and a menu pops out".
  // Projects are switched in the sidebar (the header's first button) and in the Git panel's
  // repository switcher; the header's row keeps its labels and its tips.
  // The branch is the header's label on a phone exactly as on the desktop: one element,
  // one chip, one tap. It is the first thing the phone's row cuts, so it is the label
  // that shrinks (`flex: 0 1 auto`, `min-width: 0`) and the tip on tap carries the whole
  // name — measured in `e2e/topbar-project-row.mjs`. What the row runs out of is space,
  // never controls, so no phone media query may hide it.
  for (const block of css.split("@media (max-width: 640px) {").slice(1)) {
    assert.doesNotMatch(block, /\.app-topbar-branch(-hit)? \{[^}]*display:\s*none;/,
      "the phone's header keeps the branch chip: it is ellipsized, never removed");
  }
  for (const block of css.split('.app-topbar[data-compact="true"]').slice(1)) {
    assert.doesNotMatch(block.slice(0, 200), /app-topbar-branch[^{]*\{[^}]*display:\s*none;/,
      "and a desktop header that is merely narrow keeps it too");
  }
  assert.match(css, /\.app-topbar-branch \{[\s\S]*?flex: 0 1 auto;[\s\S]*?min-width: 0;/,
    "the branch takes its own width and is the row's first label to shrink");

  assert.match(chip, /label=\{t\("chat\.projectTipPathLabel"\)}/,
    "the chip's tip is the Path tip, titled in the app's words");
  assert.doesNotMatch(chip, /app-topbar-project-list|app-topbar-project-row/,
    "the chip opens no project list: on a phone exactly as on a desktop, one tap, one tip");
  assert.doesNotMatch(chip, /onSelectProject|projects\?:/,
    "and it switches nothing — the header's row is labels and tips, not a menu");
  assert.doesNotMatch(css, /\.app-topbar-project-(list|row)\s*\{/,
    "the phone's screen-tall folder list is gone from the stylesheet with the control");
  assert.match(tip, /const close = useCallback\(/, "the shared tip knows how to close, for a tip a tap opened");
  // A tip sits at a fixed spot under the label it explains, so its entrance rises and fades;
  // a scale sweeps its edges sideways and the panel reads as sliding ("moves left slightly").
  assert.match(css, /@keyframes app-topbar-tip-in \{[\s\S]*?transform: translateY\(var\(--tip-shift\)\);/,
    "the tips have their own entrance: a rise, no scale");
  assert.match(css, /\.app-topbar-tip \{[\s\S]*?transform-origin: var\(--tip-origin-x\) top;/,
    "and it grows from the edge the tip is anchored to");
  const tipEntrance = css.match(/@keyframes app-topbar-tip-in \{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.ok(tipEntrance.length > 0, "the tips have their own entrance keyframes");
  assert.ok(!/scale\(/.test(tipEntrance),
    "no scale in the tip's entrance: the box the user sees is the box that stays");
  assert.match(tip, /tipRef\.current\?\.offsetWidth/, "placement is asked of the layout box, never the animated rect");

  assert.match(appShell, /const appProjectList = useMemo\(/, "the shell builds the app's project list — the sidebar's own project roots");
  assert.match(appShell, /projects=\{appProjectList\.length \? appProjectList : undefined\}/,
    "the list is handed to the Git panel's repository switcher, where projects are chosen");
  assert.doesNotMatch(appShell, /topbarProjects|handleTopbarProjectSelect/,
    "the header never takes the list on any device: a phone's tap gets the desktop's tip");
  assert.match(appShell, /const headerCompactMode = isMobile \|\| headerCompact;/, "narrow is measured off the bar itself (ResizeObserver), and it drives spacing, never which control is there");
  assert.match(appShell, /getProjectDisplayName\(root, availableProjectRoots\)/, "with the sidebar's names");
  // The row click lands on the resolved target (the remembered checkout, or the
  // clicked project's primary checkout from a worktree — resolveProjectRowTarget).
  assert.match(appShell, /handleNewSession\(`project-\$\{Date\.now\(\)\}`, target, "project"\)/,
    "opening a project from the sidebar's list opens a session in it");

  for (const [name, source] of [["en", locale], ["zh-CN", localeSource], ["zh-TW", localeTw]]) {
    assert.match(source, /"chat\.projectTipPathLabel":/, `${name} titles the tip's row`);
    assert.ok(!/"chat\.projectListTitle":/.test(source), `${name} keeps no words for the list that is gone`);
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

  // A phone's row is the subject and the moment: it shows the date in the short form
  // and drops the short hash, which is the column a thumb never scrolls for (the row's
  // ⋮ menu, the commit detail and the search box all carry it). Both forms are in the
  // cell and CSS picks one, so no JavaScript watches the viewport and the virtualised
  // list never re-renders a row mid-scroll.
  assert.match(gitUi, /export function formatLogDateCompact\(iso: string\): string/, "the phone's form of the same moment exists");
  assert.match(gitUi, /`\$\{pad\(date\.getMonth\(\) \+ 1\)\}-\$\{pad\(date\.getDate\(\)\)\} \$\{pad\(date\.getHours\(\)\)\}:\$\{pad\(date\.getMinutes\(\)\)\}`/,
    "MM-DD HH:MM, zero padded, the year dropped");
  assert.match(logPanel, /<span className="git-log-date-short">\{formatLogDateCompact\(commit\.authorDate\)\}<\/span>/,
    "the row carries both forms of the moment");
  assert.match(css, /\.git-log-date-short \{\s*\n\s*display: none;/, "and the wide layout paints only the full one");
  const phone = phoneRule(".git-log-hash");
  assert.match(phone, /\.git-log-hash \{\s*\n\s*display: none;/, "the phone hides the row's hash");
  assert.doesNotMatch(phone, /\.git-log-author,\s*\n\s*\.git-log-date \{/, "and no longer hides the date with the author");
  assert.match(phone, /\.git-log-date \{\s*\n\s*min-width: 0;/, "the short form is not held open at the full column's 104px");
  assert.match(phone, /\.git-log-date-full \{\s*\n\s*display: none;/, "the phone paints the short form, not the full one");
  assert.match(phone, /\.git-log-date-short \{\s*\n\s*display: inline;/, "and the short form is the painted one");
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
  assert.match(css, /\.git-log-panel > \.git-panel-section-header \{[\s\S]*?border-bottom: var\(--hairline\) solid var\(--separator, var\(--border\)\);/,
    "the Commits header carries the rule that closes it, in the file header's ink and width, drawn "
    + "inside its own `--panel-header-h` box, so the two heads across the split are one band");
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
  assert.match(css, /\.git-panel-section-header\.is-search-row \{[\s\S]*?--git-search-row-ride: calc\(\(var\(--panel-header-h\) - var\(--panel-header-control-h\)\) \/ 2 - var\(--hairline\)\);/,
    "the field's ride down the header row is the row's spare height less the rule the box carries "
    + "inside it, so its box ends on that rule and `overflow: hidden` clips nothing");
  assert.match(css, /\.git-branch-sidebar \.git-panel-section-header\.is-search-row \{\s*\n\s*--git-search-row-air: var\(--git-search-row-ride\);\s*\n\s*margin-bottom: var\(--git-search-row-air\);/,
    "the branch search row's bottom air is the field's ride, read off the row's own token, so the "
    + "field is not glued to the LOCAL row and the gap moves with the header pair (28/24 for a "
    + "pointer, 44/36 for a thumb) and with the rule that lives inside the box");
});

await test("9. the fold rows are a shallow strip, and the ladder under them keeps its order", () => {
  // LOCAL / REMOTE / TAGS are the tree's only fold control, so the strip is painted —
  // but it is the row that owns a list, not a row of it. At 45% hover / 55% selected the
  // plate sat three quarters of the way from a row's surface to `--bg-selected`, the plate
  // a selected branch wears (measured: 0.076 alpha against a 0.05 row hover and a 0.10
  // selection), so the three headers outshouted the branches under them. The mix leans to
  // the rows' own surface: measured 0.062 dark / 0.047 light.
  assert.match(css, /\.git-tree-section-header \{[\s\S]*?background: color-mix\(in srgb, var\(--bg-hover\) 75%, var\(--bg-selected\)\);/,
    "the fold strip is a shallow step off the rows' surface, not most of the way to a selection");
  assert.match(css, /\.git-tree-section-header:hover \{\s*\n\s*background: var\(--bg-selected\);/,
    "and the pointer still answers with the deeper plate, so the strip stays a control "
    + "above a row's hover and below a selection — the ladder only narrows");
});

await test("10. the side column is as wide as its widest head row, and no press lands on the divider", () => {
  // The split handle is 12px wide, centred on the side column's `border-right` at a
  // `z-index` above the rows, so it reaches 6px into the column. A plate that ends on that
  // line is drawn over the divider and the divider answers the press, not the button — which
  // is the report: the commit page's seventh glyph (expand) sat outside the column, over the
  // line, unreachable. Every head row's independent presses now keep one measured edge air,
  // and the column's floor is measured off the row that needs the most of it.
  const edge = Number(/--git-side-column-edge:\s*(\d+)px/.exec(css)?.[1]);
  assert.ok(Number.isFinite(edge), "the panel names the head rows' edge air once");
  assert.ok(edge >= 14, `the air covers the handle's 6px reach and leaves the plate air of its own (${edge}px)`);

  const rule = (selector) => {
    const at = new RegExp(`^${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{`, "m").exec(css);
    assert.ok(at, `the sheet styles ${selector}`);
    return css.slice(at.index + at[0].length, css.indexOf("}", at.index));
  };
  const toolbar = rule(".git-commit-toolbar");
  assert.match(toolbar, /padding:\s*0;/,
    "the commit row keeps no edge air: its presses own the column's width, centred in it "
    + "(2026-12, by request) — the trailing rows keep the token, this one is the presses");
  assert.match(toolbar, /justify-content:\s*center;/,
    "the presses sit centred in the row, not hugging the column's border");
  assert.match(css, /\.git-commit-toolbar > \.git-icon-button \{\s*\n\s*flex: 1 1 0;/,
    "and every press takes its share of the row's width from a zero basis, so the seven divide "
    + "it evenly at any width");
  assert.match(toolbar, /overflow: hidden;/,
    "and the row clips at its own box: a plate drawn over the column's border is a plate the "
    + "reader cannot press, and one that tells them the panel is wider than it is");
  assert.match(css, /\.git-panel-toolbar \{[\s\S]*?--git-toolbar-pad-inline-end:\s*var\(--git-side-column-edge\);/,
    "the panel row's trailing presses keep the same air; the tab strip is the deliberate exception "
    + "— a band that closes its row — and pays the air back with `margin-inline-end`");
  assert.match(css, /\.git-log-split \.git-side-column \.git-panel-section-header \{\s*\n\s*padding-right: var\(--git-side-column-edge\);/,
    "the section headers read the same number, not a second literal 14px");

  // The floor: seven glyph presses of the pointer tier's control cap, their 2px gaps, and the
  // edge air on both sides. Nothing in that row ellipsizes, so the column cannot be narrower.
  const control = Number(/--panel-header-control-h:\s*(\d+)px/.exec(css)?.[1]);
  assert.ok(Number.isFinite(control), "the header pair names the control cap the presses take");
  const need = 7 * control + 6 * 2 + 2 * edge;
  const floor = Number(/const SPLIT_MIN = (\d+);/.exec(gitPanel)?.[1]);
  assert.ok(Number.isFinite(floor), "the panel names its split floor");
  assert.ok(floor >= need, `the split floor is the commit row's own width: SPLIT_MIN ${floor}px < ${need}px `
    + `(7 presses of ${control}px + six 2px gaps + ${edge}px of edge air on each side)`);
  assert.ok(/const SPLIT_MIN = 208;/.test(gitPanel), "the floor is the measured 208px, not a looser guess");

  // The deliberate exception is a **band**, not a row of presses: the commit page's
  // three-segment strip closes its row edge to edge, because it is one surface the reader taps
  // anywhere along (its own rule zeroes the padding, and the row's head is the strip).
  assert.match(css, /\.git-commit-panel \.git-panel-section-header \{\s*\n\s*padding-inline: 0;\s*\n\}/,
    "the full-bleed strip is the exception to the edge air — a band that closes its row, not presses that need clearance");
});

await test("11. the branch row's menu is a page-level portal, and it wears the page's popover layer", () => {
  // The branch panel portalles its row menu to `document.body` (the tree no longer grows
  // its scroll width to the menu's box, and the open animation's focus cannot scroll the
  // anchor away). That makes the menu a body-level sibling of the panel columns, where
  // the Git panel's interior `z-index: 70` is LESS than the right panel's 100 and the
  // sidebar's 200: the menu painted under the very panel that opened it, and the branch
  // row's ⋮ opened nothing, on every device (2027-01, the nightly portal change). The
  // `.git-menu--page` layer is the `.app-popover-menu` / `.git-repo-menu` precedent.
  assert.match(branchSidebar, /createPortal\(<GitMenu menu=\{menu\} onDone=\{close\} layer="page" \/\>, document\.body\)/,
    "the branch panel portalles its row menu to the page with the page layer named");
  assert.match(gitUi, /layer = "panel"/,
    "GitMenu defaults to the in-panel layer, so the commit, log and detail menus keep 70");
  assert.match(gitUi, /git-menu\$\{layer === "page" \? " git-menu--page" : ""\}/,
    "the page layer rides the host's class, and nothing else changes the box");
  assert.match(css, /\.git-menu\.git-menu--page \{\s*\n\s*z-index: var\(--z-popover\);/,
    "the portalled menu wears the app's popover layer, above the panel's 100 and the sidebar's 200");
  assert.match(css, /\.git-menu,\s*\n\.file-tree-menu \{[\s\S]*?z-index: 70;/,
    "the in-panel menus keep the panel-interior 70, ordered against their own panel's siblings");
});
