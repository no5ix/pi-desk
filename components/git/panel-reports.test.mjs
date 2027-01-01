// The ten reported fixes, asserted where they are cheap to assert: the source of
// the panel, the strings in the three locale packs, and the sheet's tokens. The
// layout of the commit detail is measured in the browser (`e2e/git-panel.mjs`).
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (rel) => readFile(new URL(`../../${rel}`, import.meta.url), "utf8");

const logPanel = await read("components/git/log/LogPanel.tsx");
const detail = await read("components/git/log/CommitDetail.tsx");
const sidebar = await read("components/git/branch/BranchSidebar.tsx");
const commitPanel = await read("components/git/commit/CommitPanel.tsx");
const gitPanel = await read("components/GitPanel.tsx");
const appShell = await read("components/AppShell.tsx");
const gitApi = await read("components/git/git-api.ts");
const route = await read("app/api/git/repos/route.ts");
const workspace = await read("lib/git/workspace.ts");
const css = await read("app/native-theme.css");
const localeSource = await read("lib/i18n/locale-plugins.ts");
/** The value of a message key in one locale pack, read from the source. */
function message(key, locale) {
  const packStart = localeSource.indexOf(`"${locale}": {`);
  assert.ok(packStart >= 0, `the ${locale} pack`);
  const rest = localeSource.slice(packStart);
  const match = rest.match(new RegExp(String.raw`"${key}": "([^"]*)"`, "s"));
  assert.ok(match, `${key} in ${locale}`);
  return match[1];
}
const messages = { git: { tabShelf: message("git.tabShelf", "en"), repoProjects: message("git.repoProjects", "en") } };

await test("1. a long commit message scrolls in its own box", () => {
  // The message is a column of its own, `min-height: 0` in the grid and
  // `overflow-y: auto`, so it cannot run out under the window's status bar.
  assert.match(css, /\.git-commit-detail \{[\s\S]*?display: grid;[\s\S]*?grid-template-columns: minmax\(0, 1fr\) minmax\(0, 1fr\);[\s\S]*?min-height: 0;/);
  assert.match(css, /\.git-commit-detail-message \{[\s\S]*?min-height: 0;[\s\S]*?overflow-y: auto;/);
  assert.match(detail, /className="git-commit-detail-message"/);
});

await test("2. the detail does not say “Pick a file to read its diff”", () => {
  assert.ok(!detail.includes("git.detailFileEmpty"), "the phrase is not used by the panel");
});

await test("3. the commit message and its FILES are columns, with a divider", () => {
  assert.match(detail, /className="git-commit-detail-message"[\s\S]*className="git-commit-files"/, "the two are siblings of the grid");
  assert.match(css, /\.git-commit-files \{[\s\S]*?border-left: var\(--hairline\) solid var\(--separator, var\(--border\)\);/, "the divider is the app's separator token");
});

await test("4. the tab is Stash, in all three languages", () => {
  assert.deepEqual(
    ["en", "zh-CN", "zh-TW"].map((locale) => message("git.tabShelf", locale)),
    ["Stash", "贮藏", "貯藏"],
    "the tab reads Stash / 贮藏 / 貯藏",
  );
  assert.deepEqual(
    ["en", "zh-CN", "zh-TW"].map((locale) => message("git.shelfEmpty", locale)),
    ["The stash is empty.", "贮藏是空的。", "貯藏是空的。"],
    "and the shelf's own words follow the tab",
  );
  assert.match(commitPanel, /\{ id: "shelf", label: t\("git\.tabShelf"\), icon: <GitShelfIcon \/> \}/,
    "the tab is labelled from i18n, and wears a glyph in the row");
});

await test("4b. commit detail ref chips keep a gap and can wrap", () => {
  assert.match(detail, /className="git-commit-detail-refs"/);
  assert.match(
    css,
    /\.git-commit-detail-refs \{[^}]*display: inline-flex;[^}]*flex-wrap: wrap;[^}]*gap: 3px;[^}]*min-width: 0;[^}]*\}/,
    "HEAD and the branch chip keep the log's spacing without clipping a long ref",
  );
});

await test("6. a row's right click opens the row’s own menu", () => {
  // The row answers the gesture with the app's menu — the same list the row's ⋮
  // opens, built by the same function, opened under the pointer. `preventDefault`
  // is the answer (the browser's menu is not asked for), and `stopPropagation`
  // keeps the desktop's document-wide native menu from opening a second menu on top
  // of it. Rows that swallowed the right-click and opened nothing were the report.
  const panels = [["LogPanel.tsx", logPanel], ["BranchSidebar.tsx", sidebar], ["CommitPanel.tsx", commitPanel]];
  for (const [file, source] of panels) {
    const handlers = source.match(/onContextMenu=\{[\s\S]*?\n\s*\}\}/g) ?? [];
    assert.ok(handlers.length > 0, `${file} answers right click`);
    for (const handler of handlers) {
      assert.ok(handler.includes("preventDefault"), `${file}: a row's right click is answered, not swallowed`);
      assert.ok(handler.includes("open(") || handler.includes("onMenu("), `${file}: the handler opens a menu`);
    }
  }
  assert.match(sidebar, /open\(event\.currentTarget, tagMenu\(/, "the tag row opens the tag's menu");
  assert.match(sidebar, /onMenu\(event\.currentTarget, pointerFrom\(event\)\)/, "the branch row opens the branch's menu");
  assert.match(logPanel, /open\(event\.currentTarget, commitMenu\(commit\), pointerFrom\(event\)\)/, "the commit row opens the commit's menu");
  assert.match(commitPanel, /open\(event\.currentTarget, fileMenu\(file\)/, "the change row opens the file's menu");
  // The ⋮ is the same door: it keeps opening the very same list, for a reader who
  // finds it by eye instead of by gesture.
  assert.match(sidebar, /onOpen=\{\(anchor, _items, point\) => onMenu\(anchor, point\)\}/,
    "the branch row's ⋮ still opens the git menu");
  assert.match(logPanel, /GitRowMenuButton/, "the commit row's ⋮ still opens the git menu");
});

await test("7 and 8. a branch is the log's filter, and × is the way back", () => {
  assert.match(logPanel, /if \(selectedRef\.type === "local" \|\| selectedRef\.type === "remote"\) base\.branch = selectedRef\.name;/,
    "the log is asked for that ref's commits, local or remote");
  assert.match(logPanel, /onClearRef\?\.\(\);/, "the chip's × hands the ref filter back to the panel");
  assert.equal((gitPanel.match(/onClearRef=\{\(\) => setSelectedRef\(null\)\}/g) ?? []).length, 1,
    "the log is written once and the layout places it (the split's column, the phone's stack), and it carries the way back");
});

await test("9. the search box answers Enter, and sends the word to git", async () => {
  assert.match(logPanel, /if \(event\.key === "Enter"\) \{[\s\S]*?const value = event\.currentTarget\.value\.trim\(\);[\s\S]*?search: value \}/,
    "Enter applies the trimmed word");
  // React runs a state updater when it renders, and the event's target is null by
  // then. An updater that reads `event.target.value` crashed the whole panel.
  const updaters = logPanel.match(/setFilters\(\(current\) =>[\s\S]*?\}\)\)/g) ?? [];
  assert.ok(updaters.length >= 4, `the filter fields update state (${updaters.length})`);
  for (const updater of updaters) {
    assert.ok(!/event\.(target|currentTarget)\./.test(updater), `no updater touches the event (${updater.slice(0, 60)})`);
  }
  assert.match(logPanel, /if \(filters\.search\.trim\(\)\) base\.search = filters\.search\.trim\(\);/, "the word goes into the log query");
  const server = await read("lib/git/git-service.ts");
  assert.match(server, /args\.push\("-i",\s*`--grep=\$\{options\.search\}`\)/, "git filters on the message (--grep), case-insensitively");
  // A word of hex digits is a hash the reader just read in the row, and git's
  // --grep says nothing about hashes: the rows are picked here.
  assert.match(server, /const hashQuery = \/\^\[0-9a-f\]\{3,40\}\$\/i\.test\(searchWord\)/,
    "a hex word of three or more digits is read as a hash query: a hand stops typing when the list narrows to one");
  assert.match(server, /commit\.hash\.startsWith\(word\) \|\| commit\.shortHash\.startsWith\(word\)/,
    "and it matches the hash, not the prose: 8ab2 must not turn into a full-text search");
  assert.match(server, /this\.resolveHashPrefix\(word\)/,
    "a prefix deeper than the page is resolved by git, so the row is found wherever it lies");
  assert.match(server, /--disambiguate=\$\{prefix\}/, "by git's own prefix lookup");
  assert.match(server, /commit\.hash\.startsWith\(word\)/, "and the hash itself matches the word");
});

await test("10. the switcher lists the app's projects, not just this folder's checkouts", async () => {
  assert.match(workspace, /export async function listProjectRepos\(/, "the app's project list is read as git repositories");
  assert.match(workspace, /listSessionsIncremental\(\{ deferDetails: true \}\)/, "from the sessions' folders — the sidebar's own list");
  assert.match(workspace, /if \(!\(await isCwdAllowed\(root\)\)\) return null;/, "and only inside the app's authorized roots");
  assert.match(workspace, /isRepo: false/, "a project with no repository stays in the list, marked as one");
  assert.match(workspace, /getProjectDisplayNames\(roots\)/, "under the sidebar's display names, so the two lists say the same word");
  assert.match(route, /url\.searchParams\.get\("projects"\) === "1" \? await listProjectRepos\(\) : \[\]/, "the route answers ?projects=1");
  assert.match(gitApi, /projects = false/, "and the client asks for them only when the switcher opens: the list is a scan of every session record and a probe per project folder");
  assert.match(gitPanel, /fetchGitRepos\(cwd, refresh\)/, "the panel's opening names this folder's checkouts, nothing more");
  assert.match(gitPanel, /fetchGitRepos\(cwd, false, true\)/, "the projects ride with the switcher");
  assert.match(gitPanel, /if \(!value\) loadProjects\(\);/, "opening the menu is what asks");
  assert.match(gitPanel, /\{t\("git\.repoProjects"\)\}/, "the switcher has the Projects section");
  assert.equal(messages.git.repoProjects, "Projects");
  assert.deepEqual(["en", "zh-CN", "zh-TW"].map((locale) => message("git.repoProjects", locale)), ["Projects", "项目", "專案"]);
});

await test("10b. the Projects group is the app's whole project list, with names only", () => {
  // The shell hands the panel the sidebar's own list, so the two cannot drift.
  assert.match(appShell, /projects=\{appProjectList\.length \? appProjectList : undefined\}/,
    "the shell passes the app's project list to the panel");
  assert.match(appShell, /const appProjectList = useMemo\(/,
    "built from the sidebar's roots, in the sidebar's order");
  assert.match(gitPanel, /const projectRows = useMemo\(/, "the panel owns the group as a list of its own");
  assert.match(gitPanel, /projects\?\.length \? projects : \(serverProjects \?\? \[\]\)/,
    "the shell's list first, the server's answer as the fallback");
  assert.match(gitPanel, /const \[serverProjects, setServerProjects\] = useState/,
    "the server's answer arrives on its own, after the panel has painted");
  assert.match(gitPanel, /\{projectRows\.map\(\(project\) => \(/, "and every row of it is rendered, not a capped page");

  // A row of the Projects group, cut out of the panel's source: the name and
  // nothing else. With a branch column and a worktree tag, the names were cut to
  // four characters to make room for a second column ("pi-…", "auto…").
  const start = gitPanel.indexOf("{projectRows.map((project) => (");
  const end = gitPanel.indexOf("</button>\n                  ))}", start);
  assert.ok(start > 0 && end > start, "the Projects rows are findable in the panel");
  const row = gitPanel.slice(start, end);
  assert.match(row, /className="git-repo-row-name">\{project\.name\}/, "a project row carries its name");
  assert.ok(!row.includes("git-repo-row-branch"), "and no branch column — the branch is the header chip's business");
  assert.ok(!row.includes("git-repo-row-tag"), "and no worktree tag");
  assert.match(row, /title=\{project\.path\}/, "the full path is the row's tip");
});

test("hovering a branch row adds a background and nothing else", () => {
  // The report: the pointer crossed a branch row and its name jumped from one line to
  // three. The list's box gives way by a scrollbar's 8px the moment it starts
  // overflowing, and the row's name carried the branch *menu*'s `overflow-wrap:
  // anywhere` (the menu's rule, where a prefixed name shares its box with a `remote`
  // tag), so the name broke inside the word. In the Git view the name is the row's own
  // flexible part, so it keeps one line and ellipsizes, and the list reserves the
  // scrollbar's gutter so the row's box does not move under the pointer.
  assert.match(
    css,
    /\.git-branch-row \.sidebar-project-context-menu-branch-name \{[^}]*white-space: nowrap;[^}]*overflow: hidden;[^}]*text-overflow: ellipsis;[^}]*overflow-wrap: normal;[^}]*\}/,
    "a branch name is one line, cut with an ellipsis, never broken inside a word",
  );
  assert.match(css, /\.git-tree-scroll,[^{]*\{[^}]*scrollbar-gutter: stable;/,
    "the list keeps its scrollbar's gutter, so a row never re-flows");

  // `scrollbar-gutter` is not universal. WebKit before 26 — the engine every Tauri window
  // on an older macOS runs, and the desktop app is one — ignores it, and there a styled
  // `::-webkit-scrollbar` bar is a *legacy* bar: it takes layout space and paints when the
  // pointer enters the box. The right edge of the branches tree moved 8px the moment the
  // mouse came in, so the section's count and the current branch's dot stepped left under
  // the finger. The engine without the property gets the gutter as padding and a bar with
  // no footprint, which is the inset the gutter reserves in the engines that have it
  // (measured with the panel's own fixture: Chromium classic, Chromium overlay, WebKit 26
  // and this forced shape all land at row width 332 / count right edge 324, 0px on hover).
  const supportsStart = css.indexOf("@supports not (scrollbar-gutter: stable)");
  assert.ok(supportsStart > 0, "the list answers the engine without `scrollbar-gutter` too");
  const supportsBlock = css.slice(supportsStart, css.indexOf("\n}\n", supportsStart));
  assert.match(supportsBlock, /\.git-tree-scroll,[\s\S]*?padding-right: var\(--git-list-gutter\);[\s\S]*?scrollbar-width: none;/,
    "that engine reserves the gutter as padding and takes the bar's own footprint away");
  assert.match(supportsBlock, /\.git-tree-scroll::-webkit-scrollbar,[\s\S]*?width: 0;[\s\S]*?height: 0;/,
    "the legacy WebKit bar occupies nothing, so the rows never re-flow when it paints");

  // Hover stays ink: the row's hover rule paints a plate and reveals the row's own
  // buttons by opacity. Nothing in it may add a box the name has to share.
  const hoverStart = css.indexOf(".git-branch-row:hover,");
  const hover = css.slice(hoverStart, css.indexOf(".git-branch-row.is-selected", hoverStart));
  assert.ok(hoverStart > 0, "the row's hover rule is there");
  assert.match(hover, /background: var\(--bg-hover\);/, "and it is a background");
  assert.doesNotMatch(hover, /padding|margin|width:|gap:|content:/, "no box, no content: the row cannot re-flow under the pointer");
});

await test("10c. a pressed commit centres once the growing detail box covers it", () => {
  // The detail box opens over a 220ms `flex-basis` transition and React reuses the box's
  // node (the empty and the full state are the same div with a different class), so on the
  // press's first frame the box is 0-tall and a row it is about to cover still **fits**:
  // measuring once at press time scrolled nothing for a press near the panel's bottom.
  // The press therefore records the row, and the covered-row check runs when the seam has
  // landed — on the box's `transitionend`, with a timer past the transition for a box that
  // never animates (prefers-reduced-motion, a press while the detail is already open).
  assert.match(css, /\.git-commit-detail \{[\s\S]*?flex: 0 1 45%;[\s\S]*?flex-basis 220ms/);
  assert.match(logPanel, /pressCenterRef\.current = \{ index, behavior: "smooth" \}/);
  assert.match(logPanel, /pressCenterRef\.current = \{ index: item\.index, behavior: "auto" \}/);
  assert.match(logPanel, /const centre = \(\) => \{[\s\S]*?centeredScrollTop\(element, request\.index\)/);
  assert.match(logPanel, /if \(!rowFitsInView\(element, request\.index\)\) \{\n      centre\(\);/);
  assert.match(logPanel, /detail\.addEventListener\("transitionend", seamLanded\)/);
  assert.match(logPanel, /\(event as TransitionEvent\)\.propertyName !== "flex-basis"/);
  assert.match(logPanel, /setTimeout\(\(\) => \{[\s\S]*?centre\(\);[\s\S]*?\}, DETAIL_SEAM_LAND_MS\)/);
});
