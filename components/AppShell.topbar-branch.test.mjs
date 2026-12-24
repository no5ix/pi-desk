import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// The conversation header shows the git branch beside the project name:
// `[folder] project  [branch] main`. The header keeps its contract: the title stays the
// first `> span` child (components/message-search-anchors.test.mjs and the title
// feedback in e2e/desktop-extensions-build.mjs read it), and the project line stays a
// `<small>` inside the title block, so the mobile query that hides `> small` hides it.

const appShell = readFileSync(new URL("./AppShell.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const css = readFileSync(new URL("../app/native-theme.css", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const chip = readFileSync(new URL("./TopbarBranchChip.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const projectChip = readFileSync(new URL("./TopbarProjectChip.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const tip = readFileSync(new URL("./TopbarTip.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const gitIcons = readFileSync(new URL("./GitIcons.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const hook = readFileSync(new URL("../hooks/useProjectBranch.ts", import.meta.url), "utf8");

test("the title and the project line keep their positions in the title block", () => {
  const block = appShell.match(/<div className="app-topbar-title"[\s\S]*?<\/div>/);
  assert.ok(block, "topbar title block found");
  assert.match(block[0], /<span[\s\S]*?title=\{topBarTitle\}[\s\S]*?\{topBarTitle\}<\/span>/, "the title stays the first span child, and its tip is its own");
  assert.ok(!/<div className="app-topbar-title"[^>]*\stitle=/.test(block[0]),
    "the title block carries no title attribute: hovering the project, branch, runs, tasks, clock\n    or context chip must not pop the conversation title (a nameless session's title is its whole prompt)");
  assert.match(block[0], /className="app-topbar-subtitle-row"/, "the project line is a row inside the title block");
  assert.match(block[0], /<TopbarProjectChip\s*\n\s*name=\{topBarSubtitle\}\s*\n\s*path=\{visibleProjectCwd \?\? ""\}\s*\n\s*isWorktree=\{headerProjectIsWorktree\}/,
    "the project name is a chip, its path is the folder the session works in, and its glyph is asked of that folder");
  assert.match(projectChip, /<small className="app-topbar-project app-topbar-project--chip">[\s\S]*<span>\{name\}<\/span>/,
    "it stays a <small>, so the narrow-screen rule that hid the row still hides it");
});

test("the branch label names the checkout the conversation works in, live", () => {
  // The header's chip is the checkout's current name, not the name the session's row was read
  // with. The agent in the conversation switches branches and moves between worktrees by
  // itself, so a selected session asks the endpoint too, and the row's branch is only the seed
  // shown while the first read is in flight.
  assert.match(appShell, /import \{ useProjectBranch, useProjectIdentity, invalidateProjectBranch \} from "@\/hooks\/useProjectBranch";/);
  assert.match(appShell, /const headerBranchCwd = isChatWorkspaceActive \|\| pageOpen\s*\?\s*null\s*:\s*selectedSession\s*\?\s*\(selectedSession\.workspaceKind === "chat" \? null : selectedSession\.cwd\)\s*:\s*visibleProjectCwd;/,
    "a selected session asks for the branch of its own folder; a chat has no repository to ask");
  assert.match(appShell, /const activeProjectBranch = useProjectBranch\(headerBranchCwd, selectedSession\?\.branch \?\? null\);/,
    "the session's recorded branch seeds the chip; the endpoint answers it");
  assert.match(appShell, /const topBarBranch = isChatWorkspaceActive \|\| pageOpen \? null : activeProjectBranch;/);
  assert.match(hook, /export function useProjectBranch\(cwd: string \| null \| undefined, seed\?: string \| null\)/);
  assert.match(hook, /if \(seedRef\.current\) setBranch\(seedRef\.current\);\n(?:\s*\/\/[^\n]*\n)*\s*void loadProjectBranch\(cwd\)\.then\(apply\)\.catch\(\(\) => undefined\);/,
    "the seed is painted while the live read runs, so the chip never blinks out; and the chain whose tail renders ends in a catch, so a dropped request cannot surface as an unhandled rejection");
  assert.match(hook, /const seedRef = useRef<string \| null>\(seed \?\? null\);/, "the seed is a label, read when the effect starts");
  assert.match(hook, /}, \[cwd\]\);\n\n  return branch;/,
    "and NOT an effect dependency: a session-list refresh hands a seed naming the branch from BEFORE the switch, and re-running the effect on it reloads the server's cached project endpoint and puts the old name back on the header between polls");
  assert.match(chip, /className="app-topbar-branch app-topbar-branch--chip"/, "the row's branch label is the chip's");
});

test("the branch is a control that opens a tip, and nothing renders where there is no branch", () => {
  assert.match(appShell, /\{topBarBranch && \(\s*(?:\/\/[^\n]*\n\s*)*<TopbarBranchChip\n\s*branch=\{topBarBranch\}\n\s*projectRoot=\{activeCwd \?\? ""\}\n\s*isWorktree=\{Boolean\(selectedSession\?\.isWorktree\)\}\n\s*\/>/, "no branch, no element");
  assert.match(appShell, /const visibleProjectCwd = isChatWorkspaceActive \? null : activeCwd;/,
    "a chat has no project, so no branch");
  // The tip, not a native tooltip: Safari showed the raw i18n key (the key was
  // missing) and a phone never opens a native one, so the full name was
  // unreachable exactly where the row cuts it. The plumbing is shared with the
  // project chip, so it lives in TopbarTip.tsx.
  assert.ok(!/className="app-topbar-branch"[\s\S]{0,400}?title=\{/.test(appShell), "no native title is left in the shell");
  assert.match(tip, /role="tooltip"/);
  assert.match(tip, /"aria-describedby": open \? tipId : undefined,/);
  assert.match(tip, /onPointerEnter: \(event: React\.PointerEvent\) => \{[\s\S]*?if \(event\.pointerType === "touch"\) return;/,
    "a touch pointer is owned by the click, so a tap does not fight the hover");
  assert.match(tip, /onFocus: \(\) => setFocused\(true\)/, "the keyboard opens it");
  assert.match(tip, /if \(!activate\) \{\n\s*setPinned\(\(current\) => !current\);\n\s*return;/,
    "a control that asked for no action keeps the tap's toggle: for it a click is only the way in");
  assert.match(tip, /if \(pointerType === "touch" \|\| !deviceCanHover\(\)\) setPinned\(true\);/,
    "a tap pins the tip open, and the pointer type is only half the question: iOS Safari's tap has none");
  assert.match(tip, /window\.matchMedia\("\(hover: hover\)"\)\.matches/,
    "the pin is asked of the device too: WebKit 239810 dispatches a tap's click as a plain MouseEvent, so an iPhone's click has no pointerType and the tip never mounted");
  assert.ok(!/if \(pointerType === "touch" \|\| !activate\)/.test(tip),
    "a touch tap is no longer exempt from the action: on a phone, clicking the branch and project labels used to do nothing at all");
  assert.match(tip, /const pointerType = \(event\.nativeEvent as PointerEvent \| undefined\)\?\.pointerType;/,
    "the pointer is asked of the native event — React types a synthetic click as a plain MouseEvent");
  assert.match(tip, /void Promise\.resolve\(activate\(\)\)/, "a pointer's click runs the control's own action");
  assert.match(tip, /if \(ok === false\) return;/,
    "a copy that did not happen shows no `Copied`: the tip would claim a clipboard it never touched");
  assert.match(chip, /await copyText\(branch\);/, "the branch label's click copies the branch name — the name, not the folder");
  assert.match(chip, /useTopbarTip<HTMLButtonElement>\(\{\n\s*activate: copyBranch,\n\s*\}\)/);
  assert.match(chip, /<TopbarTipCopyRow copied=\{copied\} showHint \/>/,
    "the tip says what the click does, then says it happened — on a phone exactly as on a desktop");
  assert.ok(!chip.includes("useCoarsePointer"),
    "the hint is no longer gated on the pointer: a tap copies, so the promise is true everywhere");
  assert.match(tip, /if \(event\.key !== "Escape"\) return;/);
  assert.match(tip, /document\.addEventListener\("pointerdown", onPointerDown, true\)/, "a tap elsewhere closes it");
  assert.match(chip, /<TopbarTipRow\n\s*label=\{t\(isWorktree \? "chat\.branchTipWorktreeLabel" : "chat\.branchTipBranchLabel"\)\}\n\s*value=\{branch\}/,
    "the tip carries the whole name");
  assert.ok(!chip.includes("branchTipFolderLabel") && !chip.includes("projectRoot} }"),
    "the branch tip names the branch and nothing else: the project label in front of it carries the path");
  assert.match(tip, /maxWidth: `min\(70vw, \$\{TIP_MAX_WIDTH\}px\)`/, "the tip is clamped, so long values wrap inside it");
  assert.match(css, /\.app-topbar-tip \{\n\s*position: fixed;\n\s*z-index: var\(--z-popover\);/);
  assert.match(css, /\.app-topbar-tip-value \{[\s\S]*?white-space: normal;\n\s*overflow-wrap: anywhere;/,
    "the tip never ellipsizes — cutting the name in the tip defeats the tip");
  assert.ok(!/\.app-topbar-tip-value \{[^}]*text-overflow: ellipsis/.test(css), "no ellipsis in the tip");
  assert.match(css, /\.app-topbar-branch-hit:hover,[\s\S]*?background: var\(--bg-hover\);/,
    "the branch chip's hover wash, shared by the project and context chips");
});

test("the project label opens the same tip with the folder it points at", () => {
  // The branch tip used to carry the folder line; the user wants it on the project label
  // that names the folder, where it belongs, and the branch tip left with one value.
  assert.match(projectChip, /<TopbarTipRow label=\{t\("chat\.projectTipPathLabel"\)\} value=\{path\} \/>/);
  assert.match(projectChip, /await copyText\(path\);/, "the project label's click copies the working folder's path");
  assert.match(projectChip, /useTopbarTip<HTMLButtonElement>\(\{\n\s*activate: copyPath,\n\s*\}\)/);
  assert.match(projectChip, /<TopbarTipCopyRow copied=\{copied\} showHint \/>/);
  assert.ok(!projectChip.includes("useCoarsePointer"), "the project chip promises the copy on a phone too");
  assert.match(tip, /export function TopbarTipCopyRow\(/, "the copy line is the tip family's, not one chip's");
  assert.match(css, /\.app-topbar-tip-copied \{[\s\S]*?color: var\(--success\);/,
    "the answer is styled in the fork sheet, in the app's own success ink");
  assert.match(projectChip, /className="app-topbar-project-hit"/);
  assert.match(projectChip, /aria-label=\{t\("chat\.projectTipTitle", \{ projectRoot: path \}\)\}/, "and says it to a screen reader");
  // No path, no tip; and the tip leaves through the shared exit, so the gate is the
  // transition's mounted flag rather than the hover flag.
  assert.match(projectChip, /\{pop\.mounted && path \? \(/, "no path, no tip");
  assert.match(projectChip, /\{isWorktree \? <WorktreeIcon size=\{11\} \/> : <ProjectFolderIcon size=\{11\} \/>\}/,
    "the project label is the chip that says which folder this is: the checkout glyph in a linked worktree, the project folder everywhere else, both at the row's type size");
  assert.ok(!projectChip.includes("branchOwnsWorktreeFolder"),
    "and the glyph asks nothing beyond the folder: a worktree folder carrying an ordinary branch is still a worktree (the user's main-bak)");
  assert.match(gitIcons, /m6 14 1\.5-2\.9/,
    "the sidebar's folder shape, so the header, the project tree and the branch list's project glyph are one drawing in one file");
  assert.match(css, /\.app-topbar-project-hit,[\s\S]*?\.app-topbar-branch-hit,[\s\S]*?\.app-topbar-context-hit \{/,
    "all three header controls share one styling block — a new chip joins the family, it does not grow its own");
});

test("every locale can say what the tip says", () => {
  // The header's native title once showed `chat.gitBranchTitle` because the key
  // existed in no catalogue. The tip's labels are keys too, so they are pinned.
  for (const locale of ["en", "zh-CN", "zh-TW"]) {
    const messages = readFileSync(new URL(`../lib/i18n/messages/${locale}.ts`, import.meta.url), "utf8");
    for (const key of ["chat.gitBranchTitle", "chat.gitWorktreeBranchTitle", "chat.branchTipBranchLabel",
      "chat.branchTipWorktreeLabel", "chat.projectTipPathLabel", "chat.projectTipTitle",
      "chat.tipClickToCopy", "chat.tipCopied"]) {
      assert.match(messages, new RegExp(`"${key}": `), `${locale} has ${key}`);
    }
    assert.match(messages, /"chat\.projectTipPathLabel": "[^"]+"/, `${locale} labels the path row`);
    assert.match(messages, /"chat\.projectTipTitle": "[^"]*\{projectRoot\}[^"]*"/, `${locale} names the project's folder`);
    assert.match(messages, /"chat\.gitBranchTitle": "[^"]*\{gitBranch\}[^"]*\{projectRoot\}[^"]*"/, `${locale} names the branch and the folder`);
  }
});

test("the branch line is styled in the fork CSS, like the sidebar's branch meta", () => {
  assert.match(css, /\.app-topbar-subtitle-row,\n\.app-topbar-title > \.app-topbar-subtitle-row \{[\s\S]*?display: flex;/,
    "the row is flex, and its selector is carried twice: the second form is the one that outranks `.app-topbar-title > span`, whose 12px is the session name's");
  assert.match(css, /\.app-topbar-title > \.app-topbar-subtitle-row \{[\s\S]*?font-size: var\(--topbar-subtitle-size\);/,
    "the row's type is declared on the row, one step under the session name above it");
  assert.match(css, /--topbar-subtitle-size: var\(--fs-micro\);/,
    "that step is the scale's 11px micro tier — the sheet's floor, so the smaller line never goes sub-legible");
  assert.match(css, /\n\.app-topbar-project,\n\.app-topbar-branch \{[\s\S]*?font-size: var\(--topbar-subtitle-size\);/,
    "the row's two labels repeat the row's size, never a size of their own");
  // The row's glyphs are the row's type size, by one rule on the row — not by a `size` prop per
  // icon. They had drifted to 11/12/13/13.5/19 in one 11px line, and the user asked for the icons
  // to be "the same font size as the extra info text".
  assert.match(css, /\.app-topbar-subtitle-row svg \{\n  width: 1em;\n  height: 1em;\n\}/,
    "every glyph in the second line is 1em: it cannot outgrow the label it leads, and one number moves text and ink together");
  assert.match(css, /--topbar-chip-glyph: 11px;/,
    "the chips' floors follow the glyph, so a chip cut to its floor keeps a whole 11px glyph and no dead space");
  assert.match(css, /\.app-topbar-branch \{[\s\S]*?font-family: var\(--font-mono\);/);
  assert.match(css, /\.app-topbar-title > small \{[\s\S]*?font-size: var\(--topbar-subtitle-size\);/);
  const narrow = css.match(/@media \(max-width: 900px\) \{[\s\S]*?\n\}/);
  assert.ok(narrow, "the narrow-screen block exists");
  assert.match(narrow[0], /\.app-topbar-title > small \{\s*display: none;/, "the one-line subtitle the row replaced stays hidden");
  assert.doesNotMatch(narrow[0], /\.app-topbar-subtitle-row \{\s*display: none;/,
    "the row shows on a phone: it carries the project, the branch and the running clock under the session name");
});

test("the branch endpoint and the client cache behind it", () => {
  const route = readFileSync(new URL("../app/api/worktrees/route.ts", import.meta.url), "utf8");
  assert.match(route, /branch: project\.branch/, "no extra git call for the header");
  assert.match(hook, /fetch\(`\/api\/worktrees\?cwd=\$\{encodeURIComponent\(cwd\)\}`, \{ cache: "no-store" \}\)/);
  assert.match(hook, /if \(!data \|\| data\.isGit !== true\) return null;/, "a plain folder answers null");
  assert.match(hook, /return typeof data\.branch === "string" && data\.branch \? data\.branch : null;/, "a detached HEAD answers null");
  assert.match(hook, /const CLIENT_CACHE_TTL_MS = 60_000;/, "the server caches the project for the same window");
  assert.match(hook, /export function invalidateProjectBranch\(cwd: string\)/, "a branch switch can drop the cached value");
});

test("the hydration render shows no branch, so React keeps the tree", () => {
  // The server has no session state and the client's first render must not have one
  // either: a warm module cache read during the first render paints a branch the HTML
  // does not contain, and React throws the topbar subtree away (the same class of failure
  // hooks/useResizablePanel.ts and hooks/useI18n.tsx guard with a mounted flag).
  assert.match(hook, /const \[branch, setBranch\] = useState<string \| null>\(null\);/);
  assert.ok(!/useState<string \| null>\(\(\) =>/.test(hook), "the first render reads no cache");
  assert.match(hook, /const fresh = cache\.get\(cwd\);\n\s*if \(fresh && Date\.now\(\) - fresh\.at < CLIENT_CACHE_TTL_MS\) \{\n\s*setBranch\(fresh\.branch\);/,
    "the cache is still served, from the effect");
  // A JSX element comment is `{/* … */}`, braces and all, so the optional comment group must carry
  // them: written as a bare `/* … */` the group never matches a real JSX comment and this assertion
  // fails on a title block that does open with its own row.
  assert.match(appShell, /<div className="app-topbar-title">\n\s*(?:\{?\/\*[^]*?\*\/\}?\s*)?<span className="app-topbar-title-line">/,
    "the title block opens with the title's **own row**: the supervisor dot rides the name's line, never the bar's vertical centre");
  assert.match(appShell, /<span className="app-topbar-title-line">[\s\S]*?<span[\s\S]*?title=\{topBarTitle\}[\s\S]*?\{topBarTitle\}<\/span>/,
    "the title stays the row's label: e2e/title-feedback reads it as `.app-topbar-title-line > span`");
  assert.match(appShell, /<span className="app-topbar-subtitle-row">\n\s*(?:\{?\/\*[^]*?\*\/\}?\s*)?\{topBarProjectIcon \? \(/);
});

test("the branch name wears the branch glyph, and the folder is the words' job", () => {
  // The screenshot: `[folder] pi-desk  [worktree] wt/wt-branch-picker-header-worktrees`.
  // One row, the same glyph twice, and a claim about the folder made in front of a
  // branch name — the project chip in front already says which folder this session
  // works in, with its own tip. What sits in front of a branch is "this is a branch",
  // and the branch glyph is the shape the sidebar, the composer's chip and the branch
  // list all use for that. The folder fact stays in the words, where a phone can read it.
  assert.match(chip, /<BranchIcon \/>\s*<span>\{branch\}<\/span>/,
    "one glyph, the branch's, on every branch");
  assert.ok(!chip.includes("WorktreeIcon"), "no worktree glyph in the branch chip");
  assert.ok(!chip.includes("branchOwnsWorktreeFolder"), "and no folder rule for it to ask");
  assert.match(chip, /t\(isWorktree \? "chat\.gitWorktreeBranchTitle" : "chat\.gitBranchTitle",/, "and says it to a screen reader too");
  assert.match(chip, /label=\{t\(isWorktree \? "chat\.branchTipWorktreeLabel" : "chat\.branchTipBranchLabel"\)\}/,
    "the tip names the kind, in words");
  assert.match(appShell, /isWorktree=\{Boolean\(selectedSession\?\.isWorktree\)\}/, "the shell only says which kind this is");
  assert.match(chip, /import \{ BranchIcon \} from "\.\/GitIcons";/,
    "the glyph is the sidebar's own, shared with the composer's chip and the branch list");
});

test("the project row carries the runs, then the clock, then the context", () => {
  const row = appShell.match(/<span className="app-topbar-subtitle-row">[\s\S]*?<\/span>\s*\)\}/);
  assert.ok(row, "the project row renders");
  const at = (needle) => row[0].indexOf(needle);
  assert.ok(at("<TopbarProjectChip") < at("<TopbarBranchChip"), "project, then branch");
  assert.ok(at("<TopbarBranchChip") < at("<TopbarSubagents"), "then the family's runs, right behind the branch");
  assert.ok(at("<TopbarSubagents") < at("<TopbarElapsed"), "then the clock: the counts are the work, the clock is its tail");
  assert.ok(at("<TopbarElapsed") < at("<TopbarContextChip"), "and the context ring closes the row");
});

test("the family chip counts subagents and side chats apart, in one button", () => {
  assert.match(appShell, /countSubagents\(activeSessionFamily, runningSessionIds\)/);
  assert.match(appShell, /countSideChats\(activeSessionFamily, runningSessionIds\)/);
  assert.match(appShell, /<TopbarSubagents\n\s*subagents=\{topBarSubagents\}\n\s*sideChats=\{topBarSideChats\}\n\s*onOpenAgents=\{\(\) => toggleTopPanel\("agents"\)\}/);
  const counter = readFileSync(new URL("./TopbarSubagents.tsx", import.meta.url), "utf8");
  // A family with neither kind of member renders nothing — the row is not a scoreboard.
  assert.match(counter, /if \(subagents\.total \+ sideChats\.total === 0\) return null;/);
  // A family's list carries both kinds (ADR 0007); a member is counted in one kind only,
  // so "6 runs" never mixes a delegated run with a conversation the user opened.
  assert.match(counter, /if \(relation\?\.kind !== kind\) continue;/);
  assert.match(counter, /countFamilyMembers\(family, runningIds, "subagent"\)/);
  assert.match(counter, /export function countSideChats[\s\S]*?countFamilyMembers\(family, runningIds, "side"\)/);
  // The buckets are exclusive and read the live running set first.
  assert.match(counter, /if \(runningIds\.has\(session\.id\) \|\| status === "running" \|\| status === "queued"\) \{\n\s*counts\.running \+= 1;/);
  assert.match(counter, /status === "aborted" \|\| status === "failed" \|\| status === "interrupted"/,
    "a failed or stopped run is not a completed one");
  // One button: the two groups open the same panel, so one control. Two would be two
  // targets for one action and two tab stops on the phone's keyboard.
  assert.equal((counter.match(/\n\s*role="button"/g) ?? []).length, 1, "one button, not one per kind");
  assert.equal((counter.match(/onClick=\{onOpenAgents\}/g) ?? []).length, 1);
  assert.match(counter, /const title = parts\.join\(" · "\);\n\s*return \(/,
    "the accessible name says both sentences, so a screen reader hears the whole chip");
  // Two groups, each led by the glyph its kind already wears elsewhere in the app.
  assert.match(counter, /className="app-topbar-family-group"[^>]*>\s*<AgentIcon \/>/);
  assert.match(counter, /className="app-topbar-family-group app-topbar-family-group--side"[^>]*>\s*<SideChatIcon \/>/);
  assert.match(counter, /import \{ SideChatPlusIcon as SideChatGlyph \} from "\.\/SideChatIcon";/,
    "the side-chat glyph is the shared one the composer, the sidebar, the tabs and the panel draw, not a new drawing here");
  assert.match(counter, /return <SideChatGlyph size=\{11\} strokeWidth=\{1\.9\} \/>;/,
    "at header size, the smallest the app draws it");
  // The subagent group's glyph is the app's subagent head, not a second drawing of it.
  // The sidebar row's leading glyph, the Agents panel's rows and the Settings › Agents
  // icon all draw these paths; the header drew an antenna ball with vertical-bar eyes
  // ten pixels from all three, so one delegate read as two different things.
  const head = /<rect x="5" y="7" width="14" height="11" rx="2" \/>\s*<path d="M9 11h\.01M15 11h\.01M9 15h6M12 7V4M10 4h4" \/>/;
  assert.match(counter, head, "the head the sidebar's row, the Agents panel and the Settings icon already use");
  for (const file of ["./SubagentIcon.tsx", "./AgentSessionPanel.tsx", "./SettingsPanel.tsx"]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8").replace(/\s+/g, " ");
    assert.ok(head.test(source), `${file} draws the same head, so the header is not the odd one`);
  }
  // The head leads its group, and it is the row's type size (an 11px box) like every other glyph
  // in the line: the row is a band of words, and a 19px head made the chip 21px tall in a 17px row
  // and stood a third over the labels beside it (2026-08: "all the icon on the second line should be
  // the same font size as the extra info text"). The row's `1em` rule sizes the box.
  const leadHead = counter.match(/function AgentIcon\(\) \{[\s\S]*?\n\}/);
  assert.ok(leadHead, "the chip's kind glyph is a component of its own");
  assert.match(leadHead[0], /width="11" height="11"/, "the family's head is the row's type size, not a tower over it");
  // The box is not the ink. This head spans 14 of the 24 units it is drawn in, so a full-box viewBox
  // painted 6.4px of ink in an 11px box while the folder, the branch, the clock and the running head
  // paint 8.25-9.2px — "the subagent head icon now is pretty smaller than other icons". The viewBox
  // is cropped to the artwork (the 14-unit head centred in an 18-unit window): 8.56px of ink, in the
  // row's band, and the paths stay the app's one head.
  assert.match(leadHead[0], /viewBox="3 2 18 18"/, "the cropped viewBox is what makes the head's ink match the row's");
  assert.ok(!leadHead[0].includes('viewBox="0 0 24 24"'), "the head is not left in the 24-unit box that made it read small");
  // The stroke belongs to the viewBox: 1.4 on an 18-unit window paints the row's 0.87px line, which
  // is what 1.9 painted in the 24-unit one. 1.9 on the crop paints 1.16px and turns the head bold
  // beside the side-chat bubble and the running head.
  assert.match(leadHead[0], /strokeWidth="1\.4"/, "the stroke follows the crop and keeps the row's 0.87px line");
  assert.ok(!leadHead[0].includes('strokeWidth="1.9"'), "the head is not left on the full-box stroke inside the crop");
  assert.ok(!leadHead[0].includes('width="19"'), "the head is not left at the size that towered over the labels");
  assert.match(counter, /export function AgentRunningIcon\(\{ size = 11(, pulse = true)?(, strokeWidth\??)/,
    "the running head still defaults to the header's 11px");
  assert.match(counter, /<AgentRunningIcon \/>/, "the header draws it at that default: the running glyph did not grow");
  assert.match(counter, /<svg\s+width="11"\s+height="11"\s+viewBox="0 0 12 12"/, "the completed check stays at 11px");
  assert.match(counter, /<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"/,
    "the aborted stop stays at 11px");
  // The chip is a control, so it takes the row's pill: hovering it washes both groups,
  // the same way the branch's label does.
  const chipRule = css.match(/\.app-topbar-subagents \{[^}]*\}/);
  assert.ok(chipRule, "the chip has its rule");
  assert.match(chipRule[0], /padding: 1px 4px;/, "the same pill the project and the branch wear");
  assert.match(chipRule[0], /color: var\(--text-muted\);/, "muted at rest");
  const chipHover = css.match(/\.app-topbar-subagents:hover \{[^}]*\}/);
  assert.ok(chipHover, "hover has a rule");
  assert.match(chipHover[0], /background: var\(--bg-hover\);/, "the row's wash, across the whole chip");
  assert.match(chipHover[0], /color: var\(--text\);/);
  // The side-chat group is gray in the row of gray glyphs — an accent glyph inside a chip
  // that is one control reads as a second, live control — and the hover lights it.
  const side = css.match(/\.app-topbar-family-group--side \{[^}]*\}/);
  assert.ok(side, "the side group has a rest colour");
  assert.match(side[0], /color: var\(--text-dim\);/, "gray at rest");
  assert.ok(!/color: var\(--accent\);/.test(side[0]), "not accent at rest");
  const sideLit = css.match(/\.app-topbar-subagents:hover \.app-topbar-family-group--side,[\s\S]*?\{[^}]*\}/);
  assert.ok(sideLit, "the hover lights the side-chat glyph and its count");
  assert.match(sideLit[0], /color: var\(--accent\);/);
  assert.match(sideLit[0], /:focus-visible/, "and the keyboard does the same");
  // The keyboard gets the pointer's answer, not a bare outline: the pill is the pressed
  // state, and Tab reaches the chip exactly once.
  const focusRule = css.match(/\.app-topbar-subagents:focus-visible \{[^}]*\}/);
  assert.ok(focusRule, "focus has a rule");
  assert.match(focusRule[0], /background: var\(--bg-hover\);/, "focus wears the pill");
  assert.match(focusRule[0], /outline: 2px solid var\(--focus-ring\);/);
  assert.match(css, /\.app-topbar-subagents:focus-visible \.app-topbar-family-group--side \{\s*color: var\(--accent\);\s*\}/,
    "and lights the side-chat group");
  const groups = css.match(/\.app-topbar-family-group \+ \.app-topbar-family-group \{[^}]*\}/);
  assert.ok(groups, "the groups sit apart: two sentences, not six numbers");
  assert.match(groups[0], /margin-left: 10px;/);
  // No rule between the groups: they are one control, and a divider inside a button reads
  // as two controls (the row the user pointed at).
  assert.ok(!groups[0].includes("border-left"), "no divider inside the one button");
  assert.ok(!css.includes(".app-topbar-family-group--side::before"), "no divider pseudo-element");
  for (const loc of ["en", "zh-CN", "zh-TW"]) {
    const messages = readFileSync(new URL(`../lib/i18n/messages/${loc}.ts`, import.meta.url), "utf8");
    for (const key of ["chat.sideChatsTitle", "chat.sideChatsRunning"]) {
      assert.ok(messages.includes(`"${key}"`), `${key} is translated in ${loc}`);
    }
    // A conversation has no outcome: only a subagent relation carries a status
    // (lib/session-family.ts), so the side-chat group states its count and its live runs,
    // and invents no completed / aborted buckets.
    for (const key of ["chat.sideChatsCompleted", "chat.sideChatsAborted"]) {
      assert.ok(!messages.includes(`"${key}"`), `${loc}: ${key} would be a fabricated state`);
    }
  }
  assert.match(counter, /<SideChatIcon \/>[\s\S]{0,200}?<span className="app-topbar-subagent-count">\{sideChats\.total\}<\/span>/,
    "the side-chat group is its glyph and its count");
  assert.match(counter, /const status = relation\.kind === "subagent" \? relation\.status : undefined;/);
  assert.match(counter, /<Bucket kind="running" count=\{sideChats\.running\}/, "plus the live ones");
});

test("the chip prints the buckets, not a total", () => {
  const counter = readFileSync(new URL("./TopbarSubagents.tsx", import.meta.url), "utf8");
  // [kind glyph] [completed glyph]N [aborted glyph]N [running glyph]N, per kind. The three
  // buckets are the total; a number after the glyph only took width from the row.
  assert.ok(!counter.includes("app-topbar-subagents-total"), "no total number");
  assert.ok(!css.includes(".app-topbar-subagents-total"), "and no rule for it");
  assert.match(counter, /function Bucket\(\{ kind, count, title \}[\s\S]*?if \(count === 0\) return null;/,
    "a zero bucket renders nothing: \"\u27130\" is a claim about runs that do not exist");
  assert.match(counter, /<AgentIcon \/>\s*<Buckets/, "the kind's glyph is followed by its buckets");
  // The kind's head and the running head stay two drawings. Merging them would make the
  // chip's leading glyph and its live bucket one shape, and the row would stop separating
  // "this family delegates runs" from "one of them is going right now".
  const kindHead = counter.match(/function AgentIcon\(\) \{[\s\S]*?\n\}/);
  assert.ok(kindHead, "the chip's kind glyph is a component of its own");
  assert.ok(!kindHead[0].includes("<circle"), "the kind's head is the app's head, not the antenna-ball variant");
  assert.match(counter, /<path d="M8 13h2" \/>\s*<path d="M14 13h2" \/>/, "the running head keeps its lit eyes");
  assert.match(counter, /className=\{`app-topbar-subagent-count is-\$\{kind\}`\}/,
    "the buckets keep the classes the row colours by");
  assert.match(counter, /kind === "aborted" && \([\s\S]*?<circle cx="12" cy="12" r="9" \/>/,
    "the aborted bucket carries the Agents panel's stop glyph");
  assert.ok(!counter.includes("app-topbar-subagent-dot"), "the status dot is not the aborted icon");
  assert.match(counter, /title=\{title\}/, "each bucket says what it counts");
});

test("the project row is not cut off while the bar has room", () => {
  // All four labels live inside `.app-topbar-title`, and the bar's actions push with
  // `margin-left: auto`, which takes the free space before flex-grow does — so this
  // column is sized by its own content and every cap on it truncated the row. It was
  // 420px, then 240px at 1120px (`pi-desk  fe…` in a window with room to spare).
  assert.match(css, /\.app-topbar-title \{[\s\S]*?max-width: none;/, "the desktop column is as wide as the bar allows");
  assert.ok(!/\.app-topbar-title \{\n\s*max-width: (420px|240px|160px);/.test(css), "no fixed cap is left on the column");
  // The session title is the label that gives way: its text is kept out of the
  // column's intrinsic width so the project row is what sizes it.
  assert.match(css, /\.app-topbar-title > span:not\(\.app-topbar-subtitle-row\) \{\n\s*width: 0;\n\s*min-width: 100%;/, "the title ellipsizes, not the row");
  // Nothing grows, so the labels sit together and the clock and the counts stay behind
  // the branch they describe.
  assert.match(css, /\.app-topbar-branch \{[\s\S]*?flex: 0 1 auto;/, "the branch takes its own width");
  assert.ok(!/\.app-topbar-branch \{\n\s*flex: 1 1 0;/.test(css), "a growing branch pushes the clock to the far edge");
  // A narrow window keeps the labels on one line and the branch is what shrinks.
  assert.match(css, /@media \(max-width: 900px\) \{[\s\S]*?\.app-topbar-title \{\s*(?:\/\*[\s\S]*?\*\/\s*)?max-width: min\(72vw, 560px\);/,
    "a 900px window gets room for the four labels");
  assert.match(css, /@media \(max-width: 640px\) \{[\s\S]*?\.app-topbar-title \{\s*(?:\/\*[\s\S]*?\*\/\s*)?max-width: min\(78vw, 420px\);/,
    "a phone gets the most the bar can spare");
  assert.match(css, /@media \(max-width: 640px\) \{[\s\S]*?\.app-topbar-subtitle-row \{[\s\S]*?flex-wrap: nowrap;/,
    "a phone keeps one line: three stacked header lines are worse than a cut branch, whose name the tip carries");
  assert.match(css, /\.app-topbar-project \{[\s\S]*?min-width: 5\.5em;/, "the project keeps a few characters and its icon");
});

test("a full row wraps the counts to a second line, and the bar grows with them", () => {
  assert.match(css, /\.app-topbar-subtitle-row \{\n\s*flex-wrap: wrap;/, "the row wraps");
  assert.match(css, /\.app-topbar-subagents \{[\s\S]*?flex: 0 0 auto;/, "the chip is never squeezed away");
  assert.match(css, /\.app-topbar-subagent-count\.is-completed \{\n\s*color: var\(--success\);/, "the palette of the sidebar's dots");
  assert.match(css, /\.app-topbar-subagent-count\.is-aborted \{\n\s*color: var\(--warning\);/);
  assert.match(css, /\.app-topbar-subagent-count\.is-running \{\n\s*color: var\(--color-accent\);/);
  // A fixed height would clip the wrapped line into the chat; the bar is a floor.
  assert.match(appShell, /flexShrink: 0, minHeight: "calc\(36px \+ env\(safe-area-inset-top\)\)"/);
  assert.doesNotMatch(appShell, /flexShrink: 0, height: "calc\(36px \+ env\(safe-area-inset-top\)\)"/);
  assert.match(css, /html\[data-standalone-safe-area\] \.app-topbar:has\(\.app-topbar-subtitle-row > :nth-child\(4\)\) \{[\s\S]*?height: auto !important;/,
    "the phone's bar, which is pinned to the band's 48px, is released when the row wraps");
});

test("the header is the right panel's band, and the title is the label that gives", () => {
  // The conversation's header and the right panel's tab strip sit side by side at the top
  // of the window, so they are read against each other: one token carries the strip's
  // number (38px for a pointer, 48px for a thumb, which is where the strip's own coarse
  // rule already lives). Two numbers drifting apart is the regression this pins.
  assert.match(css, /--app-topbar-h: 38px;/, "the pointer's band is the strip's 38px");
  assert.match(css, /@media \(pointer: coarse\) \{\n  :root \{[\s\S]*?--app-topbar-h: 48px;/,
    "a thumb lifts both rows to 48px together");
  assert.match(css, /@media \(max-width: 640px\) \{[\s\S]*?:root \{\n    --app-topbar-h: 48px;/,
    "a window this narrow lifts the band with the strip, which already goes to 48px there");
  assert.match(css, /\.right-panel-tab-strip \{[\s\S]*?height: 38px;/, "the strip stays the number the token copies");
  assert.match(css, /\.app-topbar \{[\s\S]*?min-height: var\(--app-topbar-h\);\n  height: var\(--app-topbar-h\) !important;/,
    "the bar takes the token, never a number of its own");
  // The band carries two lines — the session name over the project row — so the name is
  // what shrinks into it. Everything else in the row keeps its size.
  assert.match(css, /\.app-topbar-title > span \{[\s\S]*?font-size: var\(--fs-small\);/,
    "the title is one step smaller than the page's body ink");
  assert.match(css, /\.app-topbar-actions \{\n  display: flex !important;\n  height: 34px !important;/,
    "the actions' row keeps its height");
  assert.match(css, /\.app-topbar-actions \.native-toolbar-button,\n\.app-topbar-actions > button,\n\.app-topbar-actions > div > button \{\n  height: var\(--control-h-md\) !important;/,
    "and its chips keep their 28px box");
});

test("the header's branch is polled, so a checkout outside pi shows up", () => {
  assert.match(hook, /const POLL_INTERVAL_MS = 3_000;/);
  assert.match(hook, /fetch\(`\/api\/worktrees\/branch\?cwd=\$\{encodeURIComponent\(cwd\)\}`/,
    "the poll reads the cheap branch endpoint, not the whole project resolve");
  assert.match(hook, /setBranch\(\(previous\) => \(previous === value \? previous : value\)\)/,
    "an unchanged branch never re-renders the shell");
  assert.match(hook, /document\.addEventListener\("visibilitychange", onVisible\)/, "a tab that comes back checks at once");
  const route = readFileSync(new URL("../app/api/worktrees/branch/route.ts", import.meta.url), "utf8");
  assert.match(route, /readCurrentBranch/, "one short git rev-parse");
  assert.match(route, /isCwdAllowed/, "the endpoint is behind the file-access gate");
});
test("the Agents panel opens under the count it belongs to, and centres on a phone", () => {
  const block = appShell.match(/if \(activeTopPanel === "agents"\) \{[\s\S]*?\n      \}/);
  assert.ok(block, "the agents branch of the top-panel placement exists");
  assert.match(block[0], /setTopPanelPos\(placeAgentsPanel\(topBarRect, topbarSubagentsRef\.current\?\.getBoundingClientRect\(\) \?\? null, isMobile\)\)/,
    "the card is placed from the header's subagent count — the control that opens it — and from the phone flag; pinned to the topbar's right edge it used to cover the file panel");
  assert.match(appShell, /import \{\s*AGENT_PANEL_EDGE_GUTTER,[\s\S]*?placeAgentsPanel,[\s\S]*?\} from "@\/lib\/top-panel-placement";/,
    "the card's numbers and its clamp live in the pure module the unit test measures");
  assert.match(appShell, /anchorRef=\{topbarSubagentsRef\}/, "the shell hands the count's box to the placement");
  const subagents = readFileSync(new URL("./TopbarSubagents.tsx", import.meta.url), "utf8");
  assert.match(subagents, /className="app-topbar-subagents"\s*ref=\{anchorRef\}/,
    "the chip publishes its box, and nothing else moves the card");
  // The card's shadow must not be clipped: a scroll container on the layer cuts it on
  // the left, the right and the bottom, which is part of what made the panel look flat.
  assert.match(appShell, /overflowY: topPanelPos\.floating \? "visible" : "auto"/,
    "the card's layer never scrolls, so the menu's shadow survives");
  assert.match(appShell, /topPanelPos\.floating \? ` - \$\{AGENT_PANEL_EDGE_GUTTER\}px` : ""/,
    "the card keeps a gutter at the bottom, so its shadow is not cut by the window's edge");
});

test("the session stats card fills the conversation column", () => {
  const block = appShell.match(/if \(activeTopPanel === "system" \|\| activeTopPanel === "tools" \|\| activeTopPanel === "session" \|\| activeTopPanel === "firstPrompt"\) \{[\s\S]*?\n      \}/);
  assert.ok(block, "the read-only cards' placement branch exists");
  assert.match(block[0], /: "fill",/,
    "the stats card takes the column's whole width: three columns of numbers want the horizontal space the conversation has");
  assert.match(block[0], /\(activeTopPanel === "system" \|\| activeTopPanel === "firstPrompt"\) \? SYSTEM_PROMPT_PANEL_WIDTH\s*\n\s*: activeTopPanel === "tools" \? TOOLS_PANEL_WIDTH/,
    "the prompt is prose and the tool list is two panes: both keep a reading width of their own");
  assert.match(appShell, /gridTemplateColumns: isMobile \|\| topPanelPos\.width < SESSION_STATS_STACK_WIDTH[\s\S]{0,500}?\? "minmax\(0, 1fr\)"\s*\n\s*: "minmax\(280px, 1fr\) minmax\(150px, max-content\) minmax\(190px, max-content\)"/,
    "the numbers columns size to their content and hug the card's right edge; below the module's floor the card stacks into one column, and that column's floor is 0 — a `1fr` track is `minmax(auto, 1fr)`, so one long model id in a cost row widened the card past a phone and grew it a horizontal scrollbar");
  assert.match(appShell, /gridTemplateColumns: compact\s*\n\s*\? "max-content max-content"\s*\n\s*: isMobile \? "minmax\(0, 1fr\)" : "auto minmax\(0, 1fr\)"/,
    "a number row keeps its label and its value tight, so a wide column cannot push a value out of the card (its overflow is hidden); on a phone a cost row stacks — its label is a whole model id");
});
