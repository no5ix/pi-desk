import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// One header height in the right panel.
//
// The panel's views each open with a row of controls, and every one of them had written
// its own number: the file list 44px, a file 29px, the Git view ~36px of padding around
// its chips, a terminal 38px of grid row, the outline ~36px. Five views, five heights, so
// the panel read as a stack of unrelated cards — and the controls did not match either: a
// 32px icon button in a 29px header met the row's own rule, and a 27px terminal button
// stood 3px proud of its row.
//
// The file header's height is the one they all take (--panel-header-h), and every control
// in one of those rows is capped to what fits it (--panel-header-control-h). A thumb lifts
// both numbers together, exactly as the file header always did on touch, so a header on a
// phone is a 44px row around a 36px target and never a row that clips its own buttons.

const css = (await readFile(new URL("./native-theme.css", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const appShell = (await readFile(new URL("../components/AppShell.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const gitPanel = (await readFile(new URL("../components/GitPanel.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");

/** The body of the base rule for `selector` (a rule whose selector is exactly this). The
 *  tail of a selector list is **not** that rule: `.a,` then newline then `.b {` is the shared
 *  rule of `a` and `b`, and matching `.b {` inside it made a pin read the body of a token
 *  block (2026-12: the `.file-toc-header` height pin met the chrome rows' `--file-header-*`
 *  block, which carries no height at all, so the row the test names was never the rule).
 *
 *  The escape class is `[.*+?^${}()|[\]\\]` — brackets in the order a regex class reads them.
 *  An earlier spelling (`…|[\\]\\]`) closed the class before the escaped `]`, so the pattern
 *  became "any of these, then a literal ]": nothing matched, the selector went through
 *  unescaped, and a selector holding ` + ` (`.git-tab + .git-tab::before`) turned its own
 *  spaces into quantifiers and matched no rule at all. */
function ruleBody(selector) {
  const re = new RegExp(`^${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{`, "gm");
  for (let start = re.exec(css); start; start = re.exec(css)) {
    const from = Math.max(css.lastIndexOf("}", start.index) + 1, css.lastIndexOf("*/", start.index) + 2);
    if (css.slice(from, start.index).includes(",")) continue;
    const open = start.index + start[0].length;
    const close = css.indexOf("}", open);
    assert.notEqual(close, -1, `${selector}'s rule is closed`);
    return css.slice(open, close);
  }
  return assert.fail(`the sheet styles ${selector} as a rule of its own`);
}

/** Every top-level rule that names `selector` as one of its selector terms. A cap two
 *  fields share (`.git-search-input, .git-date-input { height: … }`) is the same cap as
 *  one that names a single field, so the checks read it from the group too. */
function rulesNaming(selector) {
  const bodies = [];
  const braces = /\{/g;
  for (;;) {
    const open = braces.exec(css);
    if (!open) break;
    const from = Math.max(css.lastIndexOf("}", open.index) + 1, css.lastIndexOf("*/", open.index) + 2);
    const selectors = css.slice(from, open.index).trim();
    // A `{` in the run means the brace is nested (an `@media` block), and a media rule
    // is the thumb's size, not the row's cap.
    if (!selectors || selectors.includes("{") || selectors.includes("@")) continue;
    const terms = selectors.split(",").map((term) => term.replace(/\s+/g, " ").trim());
    if (!terms.includes(selector)) continue;
    const close = css.indexOf("}", open.index);
    if (close === -1) break;
    bodies.push(css.slice(open.index + 1, close));
  }
  return bodies;
}

/** A whole block from `at` (a theme block), brace-counted: `html.dark` carries nested
 *  `@media` rules, so its first `}` is not its end. */
function blockFrom(at) {
  assert.notEqual(at, -1, "the block is in the sheet");
  let depth = 0;
  for (let i = css.indexOf("{", at); i < css.length; i += 1) {
    if (css[i] === "{") depth += 1;
    else if (css[i] === "}") {
      depth -= 1;
      if (depth === 0) return css.slice(at, i);
    }
  }
  return assert.fail("the block is closed");
}

const HEADERS = [
  ".context-panel-files-toolbar", // the file list
  ".file-viewer-toolbar", // a file — the row whose height the rest take
  ".git-panel-toolbar", // the Git view's row (renamed from `.git-panel-header` in e22c8c26)
  ".git-panel-section-header", // its Log / Branches sections
  ".git-commit-toolbar", // its commit and shelf toolbars
  ".git-commit-files-header", // and the list of a commit's files
  ".terminal-panel-header", // a shell
  ".file-toc-header", // the outline column
];

test("every right-panel header row is the file header's height", () => {
  for (const selector of HEADERS) {
    const body = ruleBody(selector);
    assert.match(body, /(^|\n)\s*(min-)?height:\s*var\(--panel-header-h\);/,
      `${selector} takes the panel's header height — the token's box, with its own rule inside it`);
    // The rule is drawn *inside* the box (`* { box-sizing: border-box }`, the shape the file
    // header has always drawn). A row that grew its rule **under** the token
    // (`calc(var(--panel-header-h) + 1px)`) stood 29px beside the file header's 28px: the panel's
    // heads opened on one line at the top of the panel and ended one pixel apart.
    const grown = /(^|\n)\s*(min-)?height:\s*calc\(var\(--panel-header-h\)\s*\+/.exec(body);
    assert.ok(!grown, `${selector} keeps no height above the row's own box (${grown?.[0].trim() ?? ""})`);
    const px = /(^|\n)\s*(min-)?height:\s*\d+px/.exec(body);
    assert.ok(!px, `${selector} keeps no height of its own (${px?.[0].trim() ?? ""})`);
  }
});

// The heads the reader sees at once: the file list's row and the open file's row stacked at
// the top of the panel, and the Git view's heads (its own row and the Commits row) beside
// them, all read against the file header. One box, one rule.
// The Git heads that are **labels over a list** — the section headers — carry no rule at all,
// and are pinned as such below. The commit page's toolbar is not one of them: it is a strip of
// presses over the list they act on, so it closes with the Commits head's rule (2026-12, request).
test("every right-panel head closes with the file header's rule", () => {
  for (const selector of [
    ".file-viewer-toolbar", // the measure
    ".context-panel-files-toolbar", // the file list
    ".git-panel-toolbar", // the Git view's row
    ".git-commit-toolbar", // the commit and shelf presses, level with the Commits head
  ]) {
    const body = ruleBody(selector);
    assert.match(
      body,
      /border-bottom:\s*var\(--hairline\)\s+solid\s+var\(--separator\b[^;]*?\)(\s*!important)?;/,
      `${selector} closes with the file header's rule: the row's ` +
        "`--hairline` in `--separator`, inside the row's `--panel-header-h` box",
    );
  }
  // The Commits head is named through a rule scoped under the section header, and it paints
  // its rule **in that rule**: the base rule alone is not what the reader sees there.
  for (const selector of [
    ".git-log-panel > .git-panel-section-header", // the Commits head
  ]) {
    const body = rulesNaming(selector).find((b) => /border-bottom:/.test(b));
    assert.ok(body, `${selector} paints the head's rule in its own rule`);
    assert.match(
      body,
      /border-bottom:\s*var\(--hairline\)\s+solid\s+var\(--separator\b[^;]*?\);/,
      `${selector} closes with the file header's rule (the row's \`--hairline\` in \`--separator\`)`,
    );
    // …and nothing else: no height of its own (the section header owns the box), and the rule
    // is never taken away.
    assert.ok(!/(^|\n)\s*(min-)?height:/.test(body), `${selector} keeps the section header's box, not a height of its own`);
    assert.ok(!/border-bottom:\s*none/.test(body), `${selector} never paints the panel's head rule away`);
  }
  // The branches head is the panel's one head that carries **no** rule (2026-12, by request):
  // the search field's filled plate and the tree's LOCAL / REMOTE rows already say where the
  // header ends, and the hairline under the field read as a second divider stacked above the
  // tree's own rows. It is named on the row's own class, at higher weight than the base rule,
  // so the Commits head and every other head keep their rule.
  const branchHead = rulesNaming(".git-branch-sidebar .git-panel-section-header.is-search-row")
    .find((b) => /border-bottom:/.test(b));
  assert.ok(branchHead, "the branches head names its own bottom edge");
  assert.match(branchHead, /border-bottom:\s*none;/, "the branches head paints no rule under the search field");
  assert.ok(
    rulesNaming(".git-log-panel > .git-panel-section-header").some((b) => /border-bottom:\s*var\(--hairline\)/.test(b)),
    "taking the branches head's rule does not take the Commits head's with it",
  );
  // The section heads carry **no** bottom rule (2026-12, by request): they are labels over the
  // list they open, so the line read as a divider between a head and the rows it names, and down
  // the side column the heads stacked one rule per row. The commit page's toolbar left this list
  // by request: its row is controls, not a label, and the reader reads it against the Commits
  // head across the split, which closes with the panel's rule.
  // Taken on the **base** rules only, so the repository row's rule and the Commits head's own
  // rule (named above) survive, and every head keeps the panel's `--panel-header-h` box.
  for (const selector of [
    ".git-panel-section-header", // the Branches / Commits / commit-page section heads
  ]) {
    const body = ruleBody(selector);
    assert.ok(!/border-bottom:/.test(body), `${selector} paints no rule under the head it names`);
    assert.match(body, /(^|\n)\s*(min-)?height:\s*var\(--panel-header-h\);/,
      `${selector} keeps the panel's head box, rule included, with the heads that keep a rule`);
    assert.match(body, /overflow: hidden;/, `${selector} still clips its presses at its own box`);
  }
  // The rule the section heads used to paint is gone **with** the branch tree's search row's,
  // so the ride measure that centred the field on that rule stays a measure, not a rule.
  assert.match(
    ruleBody(".git-panel-section-header.is-search-row"),
    /--git-search-row-ride: calc\(\(var\(--panel-header-h\) - var\(--panel-header-control-h\)\) \/ 2 - var\(--hairline\)\);/,
    "the search row's ride is still read off the head pair, not typed as a pixel",
  );
  // The file list's row pads the free space around a control **inside the box that carries
  // the rule**, so a 24px plate sits on the whole row's centre line: the bottom half of the
  // free space is the rule's width short. The numbers come off the pair, so a thumb's 44/36
  // tier centres the same way.
  const filesBody = ruleBody(".context-panel-files-toolbar");
  assert.match(
    filesBody,
    /padding:\s*\n\s*calc\(\(var\(--panel-header-h\) - var\(--panel-header-control-h\)\) \/ 2\)\s*\n\s*8px\s*\n\s*calc\(\(var\(--panel-header-h\) - var\(--panel-header-control-h\)\) \/ 2 - var\(--hairline\)\)\s*\n\s*8px;/,
    "the file list's row centres its controls in the box, rule included",
  );
});

test("the controls in those rows fit the row they live in", () => {
  const controls = [
    ".context-panel-files-action", // the file list's filter, folder, refresh, upload
    ".git-tab", // Log / Commit
    ".git-icon-button", // push, conflicts, reload, stage, shelve — and the repository
                       // picker, which is one of these glyphs now, so its cap is this rule
    ".git-search-input", // the branch filter: a control in the section's head band
    ".terminal-panel-header button", // restart, reconnect
  ];
  for (const selector of controls) {
    const bodies = rulesNaming(selector);
    assert.ok(bodies.length, `the sheet styles ${selector}`);
    assert.ok(
      bodies.some((body) => /height:\s*var\(--panel-header-control-h\);/.test(body)),
      `${selector} is capped to the header row`,
    );
  }

  // The icon buttons are shared with the chat, so the cap is scoped to the header rows
  // that use them: a chat row keeps its 32px target.
  const scoped = [
    ".file-viewer-toolbar .file-viewer-icon-button",
    ".artifact-panel-toolbar .file-viewer-icon-button",
    ".file-toc-header .file-viewer-icon-button",
  ];
  const group = css.slice(
    css.indexOf(".file-viewer-toolbar .file-viewer-icon-button,"),
    css.indexOf("}", css.indexOf(".file-viewer-toolbar .file-viewer-icon-button,")),
  );
  for (const selector of scoped) {
    assert.ok(group.includes(`${selector} {`) || group.includes(`${selector},`), `${selector} is in the header's cap`);
  }
  assert.match(group, /height:\s*var\(--panel-header-control-h\);/, "the header's icon buttons are capped");
  const modeRow = css.slice(
    css.indexOf(".file-viewer-toolbar .file-viewer-mode-button,"),
    css.indexOf("}", css.indexOf(".file-viewer-toolbar .file-viewer-mode-button,")),
  );
  assert.match(modeRow, /height:\s*var\(--panel-header-control-h\);/, "and the mode switch's height, never its label width");
});

test("a thumb lifts the row and its controls together", () => {
  const coarse = css.slice(css.indexOf("@media (pointer: coarse) {\n  :root {"));
  assert.ok(coarse.startsWith("@media (pointer: coarse) {\n  :root {"), "the pair is lifted for a thumb at the token");
  assert.match(coarse, /--panel-header-h:\s*44px;/, "44px of row");
  assert.match(coarse, /--panel-header-control-h:\s*36px;/, "around a 36px target");
  assert.match(css, /--panel-header-h:\s*28px;/, "a pointer gets the panel's 28px row — the file header's scale, now the panel's, so the file list's row and a file's row are one height");
  assert.match(css, /--panel-header-control-h:\s*24px;/, "and 24px controls in it, with air on both sides of the row");
});
// The Git view is the one panel that stacks **three** of these head rows in a single column
// (its own row, the branches' search row, the commit workflow's presses), so the thumb's
// 44/36 pair is a fifth of a phone's screen spent on chrome before a branch is read, and
// the three rows did not agree among themselves. The panel re-declares the pair one notch
// under the thumb's, and its rules keep naming the tokens, so the pins above still read the
// box they name. Everything else in the panel — the file header, a shell, the file list, the
// outline — stays at 44/36.
test("the Git panel's thumb tier is one smaller row, not three", () => {
  const at = css.indexOf("/* A finger, not a cursor: the panel's icon buttons get a thumb plate");
  assert.notEqual(at, -1, "the Git view's thumb block is in the sheet");
  const git = css.slice(at, at + 5000);
  assert.match(
    git,
    /\.git-panel \{\s*--panel-header-h: 36px;\s*--panel-header-control-h: 32px;\s*\}/,
    "the panel's head rows are 36px of row around a 32px control under a thumb",
  );
  assert.match(
    git,
    /\.git-panel \.git-icon-button,[\s\S]{0,160}?width: 32px;\s*height: 32px;/,
    "its glyph plates are the control cap, so a button never outgrows the row it stands in",
  );
  assert.match(
    git,
    /\.git-panel \.git-tabs \.git-tab \{\s*min-height: 32px;/,
    "the strip's segments carry no floor above that row",
  );
  assert.match(
    git,
    /\.git-panel \.git-search-input,\s*\.git-panel \.git-date-input \{\s*min-height: 32px;/,
    "and the branch filter is not a field taller than the row that clips it",
  );
});
test("the file list's row and a file's row are one height, and their buttons ride its centre line", () => {
  // The file header used to declare `--panel-header-h: 28px` on the row for a fine
  // pointer while the file list stayed at the panel's 23px: two rows side by side in
  // one panel, two heights. The pair is at :root now, so no row overrides it.
  assert.ok(
    !/@media \(pointer: fine\) \{\s*\.file-viewer-toolbar \{\s*--panel-header-h:/.test(css),
    "the file header keeps no private height",
  );
  for (const selector of [".context-panel-files-toolbar", ".file-viewer-toolbar"]) {
    assert.match(
      ruleBody(selector),
      /align-items: center;/,
      `${selector} centres the controls of its row`,
    );
  }
  // The file list's row closes with a rule of its own (2026-12, by request), and it is the
  // **file header's** pair exactly: the box is `--panel-header-h` and the `--hairline`
  // `--separator` rule is drawn inside it, as `.file-viewer-toolbar` draws its own, so the two
  // rows stacked at the top of the panel open and end on one line — and so do the Git view's
  // heads across the panel. The row used to paint no rule at all, on the theory that the
  // panel's columns carry the separation; in practice the row, the search row that opens under
  // it and the folders below ran into one block of the same plate, with nothing marking the
  // header's bottom edge. It then carried the rule *under* the token (29px), which put its line
  // a pixel under the file header's.
  const filesBody = ruleBody(".context-panel-files-toolbar");
  assert.match(
    filesBody,
    /border-bottom:\s*var\(--hairline\)\s+solid\s+var\(--separator\);/,
    "the file list's row carries the file header's rule, inside its own box",
  );
  assert.ok(
    !css.includes(".context-panel-files-toolbar::after"),
    "the rule is the row's own border, not a placed element drawn under its controls",
  );
  // The Git row's head fills the row; its glyph buttons ride its centre line. The row
  // was renamed `.git-panel-toolbar` (e22c8c26); the assertion had kept the old selector
  // and sliced an empty string out of the sheet, so it asserted nothing. It used to pin
  // `align-self: center` on the repository switcher — the 2026-12 shape asked the picker
  // and the strip to be as tall as the row they head, so the pin moved with them and
  // keeps the centred rule for the buttons that are still chips.
  assert.match(
    ruleBody(".git-panel-toolbar > .git-repo-switcher"),
    /align-self: stretch;/,
    "the repository picker fills the row it heads",
  );
  assert.match(
    ruleBody(".git-repo-switcher > .git-repo-button"),
    /height: 100%;/,
    "and its box is the row's height, not the control cap",
  );
  assert.match(
    ruleBody(".git-panel-toolbar > .git-tabs"),
    /align-self: stretch;/,
    "the tab strip fills the row too, so the row's head is one band",
  );
  assert.match(
    ruleBody(".git-panel-toolbar > .git-tabs"),
    /flex: 0 0 auto;[\s\S]*margin-inline-end: calc\(-1 \* var\(--git-toolbar-pad-inline-end\)\);/,
    "the toolbar strip is its own presses and no more, pulled onto the column's border: the last "
    + "press ends on the row's rule and the presses touch, so the page switch reads as one control",
  );
  assert.match(
    ruleBody(".git-commit-panel .git-panel-section-header .git-tab"),
    /flex: 1 1 0;/,
    "the commit strip's segments are thirds of the column, closing the same row edge as the row above",
  );
  assert.match(
    ruleBody(".git-panel-toolbar > .git-tabs > .git-tab"),
    /flex: 0 0 auto;[\s\S]*width: var\(--panel-header-control-h\);/,
    "its tabs are the square a glyph needs, side by side — a segment grown past its glyph is "
    + "empty plate between the presses",
  );
  assert.match(
    ruleBody(".git-panel-toolbar > .git-icon-button"),
    /align-self: center;/,
    "while the glyph buttons stay chips on its centre line",
  );
  assert.match(
    ruleBody(".git-panel-toolbar"),
    /--git-toolbar-pad-inline-end:\s*var\(--git-side-column-edge\);[\s\S]*padding: 0 var\(--git-toolbar-pad-inline-end\) 0 0;/,
    "the row starts on its own edge and keeps the column's edge air behind its glyph presses; the "
    + "tab strip is the row's one exception and gives that air back with its own negative margin",
  );
});
test("every control in the file header fits the row it lives in", () => {
  // The header is one row; upstream's 24px mode switch (its own border, radius and
  // `overflow: hidden`) and the 28px action slot were taller than the row's flex line
  // and were cut, so the row's own controls met the row's rule.
  const strip = css.slice(
    css.indexOf(".file-viewer-toolbar .file-viewer-mode-switch,"),
    css.indexOf("}", css.indexOf(".file-viewer-toolbar .file-viewer-mode-switch,")),
  );
  assert.match(strip, /height: calc\(var\(--panel-header-h\) - var\(--hairline\)\);/, "the segmented strip is the row less its own rule, so no tab paints over the header's line");
  assert.match(strip, /overflow: visible;/, "and clips nothing");
  const stripButtons = css.slice(
    css.indexOf(".file-viewer-toolbar .file-viewer-mode-switch > .file-viewer-mode-button,"),
    css.indexOf("}", css.indexOf(".file-viewer-toolbar .file-viewer-mode-switch > .file-viewer-mode-button,")),
  );
  assert.match(stripButtons, /min-height: 0;/, "a segment carries no minimum above the row");
  const actions = css.slice(
    css.indexOf(".file-viewer-toolbar .file-viewer-actions,"),
    css.indexOf("}", css.indexOf(".file-viewer-toolbar .file-viewer-actions,")),
  );
  assert.match(actions, /height: var\(--panel-header-control-h\);/, "and the actions row takes the control cap");
  assert.match(ruleBody(".file-viewer-action-slot"), /height: var\(--panel-header-control-h\);/, "so does an action slot");
});

test("the terminal's grid row is the header, not a number above it", () => {
  // Upstream laid the panel out as `grid-template-rows: 38px auto 1fr`: a row taller than
  // the header in it, so the header stopped short and the panel's own background showed
  // through the band below it.
  assert.match(ruleBody(".terminal-panel"), /grid-template-rows:\s*var\(--panel-header-h\)\s+auto\s+minmax\(0, 1fr\);/);
});

test("the file list's row carries classed buttons, not per-button style", () => {
  const at = appShell.indexOf('<div className="context-panel-files-toolbar">');
  assert.notEqual(at, -1, "the row is in the shell");
  const row = appShell.slice(at, appShell.indexOf('className="file-tree-scroll"', at));
  assert.doesNotMatch(row, /style=\{/, "the sheet sizes every button in the row");
  const actions = [...row.matchAll(/className=\{?[`"]([^`"\n]*context-panel-files-action[^`"\n]*)/g)].length;
  // Four controls: search, the project/folder menu, refresh, upload. The row used to
  // carry a fifth — the switch for the tree's own changed-files list — and the Git view
  // is where changes are read and acted on, so the switch left the row (AppShell).
  assert.ok(actions >= 4, `every control in the row is a .context-panel-files-action (found ${actions})`);
});

test("the two segmented strips share the seam's geometry and not its ink", () => {
  // Both strips are flush rows, so the line between two segments is one pseudo-element.
  // The file header's tabs (Source / Preview / Diff / Edit) sit under the header's
  // hairline and take it; the Git strip's glyph boxes (Commit / Shelf / Idea Shelf) sit
  // on the panel's page, where that hairline vanished into the 7% plates and the strip
  // read as three loose buttons. One rule for the line, one override for the Git ink.
  const sharedStart = css.indexOf(".git-tabs > .git-tab + .git-tab::before,");
  const gitOverrideStart = css.indexOf(".git-tabs > .git-tab + .git-tab::before {", sharedStart);
  assert.notEqual(sharedStart, -1, "both strips are drawn by one rule");
  assert.notEqual(gitOverrideStart, -1, "and the Git strip's ink is set apart below it");
  const shared = css.slice(sharedStart, gitOverrideStart);
  assert.match(shared, /width: 1px;/, "one full-height line, drawn the same way in both strips");
  assert.match(shared, /background: var\(--segment-seam\);/, "the shared rule paints the header's hairline seam");
  assert.match(css.slice(gitOverrideStart), /^\.git-tabs > \.git-tab \+ \.git-tab::before \{\s*background: var\(--git-tab-seam\);\s*\}/,
    "the Git strip answers with its own seam ink");
  assert.match(css, /^\s*--git-tab-seam: #d6d6d6;$/m, "the light theme's Git seam is the gray that separates the plates");
  assert.match(css, /^\s*--git-tab-seam: #2e2e2e;$/m, "the dark theme takes a near-black seam a step lighter than the resting plate, one ink for both Git strips");
});

test("the Git strips swap the resting plate and the lit plate", () => {
  // By request, in both Git strips: the tab the reader is on is the **filled** one
  // (`--tab-plate`) and the tabs they may press are the shallow ones (`--tab-plate-active`,
  // which is the file header's *lit* plate, because that header's page is the light
  // surface). One ordering for every `.git-tab` — the toolbar's Log / Commit and the commit
  // page's Commit / Shelf / Idea Shelf — as the deliberate inverse of the file header's
  // strip, which keeps its own ordering (pinned by "the lit tab sits between the panel's
  // topbar and the tabs at rest"). Pinned here because a merge that "restores" the shared
  // ordering inverts the Git view and nothing else would say so.
  assert.match(ruleBody(".git-tab"), /background: var\(--tab-plate-active\);/,
    "the Git strip's segments rest on the plate the file header's selection wears");
  assert.match(ruleBody(".git-tab.is-active"), /background: var\(--git-tab-plate-active\);/,
    "the segment that is on wears the strip's own lit-plate token, not a literal");
  assert.match(ruleBody(".git-tabs"), /--git-tab-plate-active: var\(--tab-plate\);/,
    "the light theme's lit tab is the fill — the swap, on a light page");
  assert.match(ruleBody("html.dark .git-tabs"), /--git-tab-plate-active: var\(--segment-selected\);/,
    "the dark theme's lit tab is the raised surface: over a near-black page the fill is a film and the tab in use recedes");
  assert.match(ruleBody(".git-tab:hover"), /background: var\(--tab-plate-hover\);/,
    "the resting segments answer the pointer; `.git-tab.is-active` follows in source order");
  assert.ok(!css.includes(".git-panel-toolbar .git-tab {") && !css.includes(".git-panel-toolbar .git-tab.is-active {"),
    "one ordering for every Git strip, not a scoped inversion of one of them");
});

test("the Git strip's seams: one ink, and none between the toolbar's tabs in the dark theme", () => {
  // The commit page's strip keeps the divider between its three presses. The toolbar's
  // pair is a band the reader presses anywhere along it, and in the dark theme the resting
  // and lit plates already meet at a visible step, so the deep groove is a cut the plates
  // had no use for (by request, dark only).
  assert.match(
    css.slice(css.indexOf("html.dark .git-panel-toolbar > .git-tabs > .git-tab + .git-tab::before {")),
    /^html\.dark \.git-panel-toolbar > \.git-tabs > \.git-tab \+ \.git-tab::before \{\s*display: none;/,
    "no line between the toolbar's tabs in the dark theme",
  );
  assert.ok(
    css.indexOf("html.dark .git-panel-toolbar > .git-tabs > .git-tab + .git-tab::before {")
      > css.indexOf(".git-tabs > .git-tab + .git-tab::before {"),
    "the dark rule is scoped and placed after the shared seam ink",
  );
});

test("both Git strips' dividers are one ink, in both themes and on a phone", () => {
  // The toolbar's Log / Branch / Commit and the commit page's Commit / Shelf / Idea Shelf
  // sit one under the other down the same column, so the line between two presses is one
  // line in both rows, in both themes: both take `--git-tab-seam` (the gray in the light
  // theme, the near-black step above the plate in the dark one). By request (2026-12). The band briefly
  // overrode it with the app's `--border` — text ink at the separator alpha, so in the
  // dark theme a **light** hairline split the band's plates while the row above it kept
  // the dark groove: two rows, two directions of division. No per-strip override exists,
  // so the strip's own ink is the answer and a merge that re-adds one is what this pins.
  assert.match(ruleBody(".git-tabs > .git-tab + .git-tab::before"), /background: var\(--git-tab-seam\);/,
    "the Git strips' seam is one token, drawn by the shared rule");
  assert.doesNotMatch(css, /\.git-commit-panel[^{]*\.git-tab \+ \.git-tab::before \{[^}]*background:/,
    "the commit page's band overrides no seam ink — it takes the strip's ink like the toolbar's");
  const darkSeam = "html.dark .git-panel-toolbar > .git-tabs > .git-tab + .git-tab::before {";
  const mobile = css.lastIndexOf(darkSeam);
  assert.ok(mobile > css.indexOf(darkSeam), "the phone answers the toolbar's seam back on");
  assert.match(
    css.slice(mobile),
    /^html\.dark \.git-panel-toolbar > \.git-tabs > \.git-tab \+ \.git-tab::before \{\s*display: block;/,
    "and there the dark theme's toolbar line is the same groove ink the band below it draws",
  );
});

test("the panel's fetch button is ink in every state", () => {
  // The head of the Git row is a repository picker that wears no box, a band of tabs, and
  // this one glyph. Its square plate — at rest, under the pointer, on the press — was the
  // only filled thing there, so the button is `plain`: no background in any state, and the
  // ink (which lifts on the hover) is the whole affordance.
  const press = /<GitIconButton\b[\s\S]*?<\/GitIconButton>/.exec(gitPanel);
  const presses = [...gitPanel.matchAll(/<GitIconButton\b[\s\S]*?<\/GitIconButton>/g)].map((m) => m[0]);
  const fetch = presses.find((block) => /gitPanel\.reloadFetchTitle/.test(block));
  assert.ok(fetch, "the panel draws its one fetch button");
  assert.match(fetch, /\n\s*plain\b/, "and it is `plain`");
  assert.ok(press.length > 0, "the panel's glyph buttons are measurable");

  const at = css.indexOf(".git-icon-button.is-plain,");
  assert.notEqual(at, -1, "the sheet carries the plain rule");
  const spacer = gitPanel.indexOf("git-toolbar-spacer");
  const strip = gitPanel.indexOf("<GitTabs");
  assert.ok(spacer > 0 && strip > 0 && spacer < strip,
    "the row's free space sits in front of the strip, so `Commit` closes the row's edge");
  const rest = css.slice(at, css.indexOf("}", at));
  assert.match(rest, /background: none;/, "no plate at rest, lit, or pressed");
  const hoverAt = css.indexOf(".git-icon-button.is-plain:hover:not(:disabled) {");
  assert.notEqual(hoverAt, -1, "and the hover is named, so the shared hover plate cannot win");
  const hover = css.slice(hoverAt, css.indexOf("}", hoverAt));
  assert.match(hover, /background: none;/, "no plate under the pointer");
  assert.match(hover, /color: var\(--text\);/, "the ink is what answers the pointer");
});

test("a file's header rows ride the file's page, in both themes", () => {
  // The rows that head an open file — its path and mode strip, its breadcrumb — are the top of
  // the file's own surface. The light theme always named `--editor-bg`, the colour the file's
  // text sits on; the dark theme named the panel's page (#242424) while the file under it was
  // the editor's near-black (#0b0e14), so every open file carried a band across its top
  // (2026-12, by request). One token in both themes, and it is the token the content names.
  const light = blockFrom(css.lastIndexOf(":root {", css.indexOf("--workbench-bg: #fcfcfd;")));
  const dark = blockFrom(css.indexOf("html.dark {"));
  assert.match(light, /--file-header-bg:\s*var\(--editor-bg\);/, "the light theme's header is the file's page");
  assert.match(dark, /--file-header-bg:\s*var\(--editor-bg\);/, "so is the dark theme's — the editor's near-black, not the panel's plate");
  assert.ok(
    !/--file-header-bg:\s*var\(--workbench-bg\);/.test(dark),
    "no file header rides the panel's page in the dark theme",
  );
  const pages = rulesNaming(".file-viewer-content");
  assert.ok(
    pages.some((body) => /--bg:\s*var\(--editor-bg\);/.test(body)),
    "the file's content is `--editor-bg`, the number the header rows now name",
  );
  for (const selector of [".file-viewer-toolbar", ".file-workbench-toolbar"]) {
    assert.match(
      ruleBody(selector),
      /background:\s*var\(--file-header-bg\)\s*!important;/,
      `${selector} paints the file's plate`,
    );
  }
});

test("the mode strip's lit tab paints no plate — the glyph is the state", () => {
  // The strip's tabs (`<>` Source, the eye Preview, `−+` Diff, the pencil Edit) are one band of
  // four equal boxes. Picking a view used to fill the picked box deeper than its neighbours
  // (`--file-header-plate-on`, and before that the raised `--surface` with its shadow): the
  // strip read as a tab lifted out of the row, and the plate the pointer paints was pre-empted
  // on the box the cursor was aiming at. By request (2026-12, second pass): activating a tab
  // changes **no background** — the lit tab wears the fill its neighbours wear and its glyph is
  // lit in the row's on-ink, the same `--accent` every other switch in this row wears when it
  // is on. `--file-header-plate-on` is left to the outline's toggle below, the row's one
  // plate-paying switch, because it opens a column of its own.
  const light = blockFrom(css.lastIndexOf(":root {", css.indexOf("--tab-plate-strength-deep-hover: 23%;")));
  /** A rule body without its comments: the sheet reasons about the plate a rule replaced, and
   *  prose naming `--surface` is not that rule painting `--surface`. */
  const decls = (body) => body.replace(/\/\*[\s\S]*?\*\//g, "");
  const at = css.indexOf('.file-viewer-toolbar .file-viewer-mode-switch > .file-viewer-mode-button[aria-pressed="true"],');
  assert.notEqual(at, -1, "the strip's lit tab is a rule of its own");
  const pressed = decls(css.slice(at, css.indexOf("}", at)));
  assert.ok(
    pressed.includes('.artifact-panel-toolbar .file-viewer-mode-switch > .file-viewer-mode-button[aria-pressed="true"]'),
    "the artifact panel's strip is the same control and takes the same rule",
  );
  assert.match(pressed, /background:\s*var\(--tab-plate\);/, "the lit tab wears the fill its neighbours wear");
  assert.match(pressed, /color:\s*var\(--accent\);/, "the state is the glyph's ink — the row's on-ink");
  assert.match(pressed, /box-shadow:\s*none;/, "and the base rule's raised plate stays off the row's own rule");
  assert.ok(
    !/--file-header-plate-on|--surface/.test(pressed),
    "no plate token reaches the lit tab: the row's deep plate is the outline's toggle's answer, not a tab's",
  );
  const restAt = css.indexOf('.file-viewer-toolbar .file-viewer-mode-switch > .file-viewer-mode-button:not([aria-pressed="true"]),');
  assert.notEqual(restAt, -1, "the tabs at rest are a rule of their own");
  assert.match(decls(css.slice(restAt, css.indexOf("}", restAt))), /background:\s*var\(--tab-plate\);/,
    "the resting fill is the same declaration, so activating a tab moves no colour");
  // The pointer lifts every tab, the open one included. Named with no `aria-pressed` exclusion
  // and written after the lit rule at equal weight, so it wins the background there.
  const hoverAt = css.indexOf('.file-viewer-toolbar .file-viewer-mode-switch > .file-viewer-mode-button:hover:not(:disabled),');
  assert.notEqual(hoverAt, -1, "the strip's hover names no aria-pressed exclusion — the open tab answers the pointer too");
  assert.ok(hoverAt > at, "written after the lit rule, so the equal-weight tie resolves to the hover");
  assert.match(decls(css.slice(hoverAt, css.indexOf("}", hoverAt))), /background:\s*var\(--tab-plate-hover\);/,
    "the pointer's plate is the stronger strength of the same colour");

  // The pointer's plate is the stronger strength of the same ink, so the strip keeps one colour
  // and answers the cursor with strength, not with a second fill.
  const strengths = (block) => ({
    rest: Number(/--tab-plate-strength:\s*(\d+)%/.exec(block)?.[1]),
    hover: Number(/--tab-plate-strength-hover:\s*(\d+)%/.exec(block)?.[1]),
  });
  const lightInk = strengths(light);
  // The dark strengths live in the block that re-plates the tabs (a later `html.dark` than the
  // palette's first block), so the block is taken from the marker inside it.
  const darkInk = strengths(blockFrom(css.lastIndexOf("html.dark {", css.indexOf("--tab-plate-strength-deep-hover: 16%;"))));
  assert.ok(lightInk.hover > lightInk.rest, `light: the pointer's plate is stronger than the resting fill (${lightInk.hover}% over ${lightInk.rest}%)`);
  assert.ok(darkInk.hover > darkInk.rest, `dark: and so is it over the editor's near-black (${darkInk.hover}% over ${darkInk.rest}%)`);
});

test("the row's deep plate token sits under the outline column it opens", () => {
  // The row's **deep** plate (`--file-header-plate-on`) is now this one switch's answer, the
  // outline's toggle, and the ordering is arithmetic on the tokens: 7% of the row's ink over the
  // file's page (#f4f4f7, 244) lands the tabs' resting fill on 229, while the outline column and
  // the file list paint `--file-list-bg` #e8e8ea (232) — three levels, one gray — and the
  // toggle's 17% lands on 207: 25 levels under the column it opens. Ink alone left the button
  // that owns the open column on a box of bare 244, **shallower** than the column (2026-12, first
  // pass); the strip's tabs gave their plate back in the second pass, so this token is no longer
  // shared with a tab. In the **light** theme the toggle is asked for no plate at all (pinned by
  // "the outline's toggle is the row's plate-paying switch…"), so what this token owns today is
  // the dark theme's raised fill and the seam of the press.
  const light = blockFrom(css.lastIndexOf(":root {", css.indexOf("--tab-plate-strength-deep-hover: 23%;")));
  const rows = rulesNaming(".file-viewer-toolbar").filter((body) => /--file-header-plate-on/.test(body));
  assert.equal(rows.length, 1, "the chrome rows declare the on-plate once, on the row");
  assert.match(
    rows[0],
    /--file-header-plate-on:\s*color-mix\(in srgb, var\(--text\) var\(--tab-plate-strength-deep\), transparent\);/,
    "the on-plate is the deep strength of the row's ink, not a literal gray",
  );
  const darkRows = rulesNaming("html.dark .file-viewer-toolbar").filter((body) => /--file-header-plate-on/.test(body));
  assert.equal(darkRows.length, 1, "the dark theme overrides it on the same rows");
  assert.match(darkRows[0], /--file-header-plate-on:\s*var\(--surface\);/, "the dark theme keeps the raised surface: over near-black every film of dark ink is invisible");

  const palette = blockFrom(css.lastIndexOf(":root {", css.indexOf("--workbench-bg: #fcfcfd;")));
  assert.ok(palette.includes("--editor-bg: #f4f4f7;"), "the light theme's file page, the strip's ground");
  assert.ok(palette.includes("--file-list-bg: #e8e8ea;"), "and the outline column's plate, the number the on-plate has to beat");
  assert.ok(palette.includes("--workbench-bg: #fcfcfd;"), "and the panel's topbar plate it has to sit under");
  assert.match(palette, /--file-header-bg:\s*var\(--editor-bg\);/, "the strip stands on the file's page in the light theme");
  // `--text` #1d1d1f (29) mixed at p% over the file's page #f4f4f7 (244): the number a plate lands on.
  const mix = (pct) => (pct / 100) * 29 + (1 - pct / 100) * 244;
  const deep = Number(/--tab-plate-strength-deep:\s*(\d+)%/.exec(light)?.[1]);
  const rest = Number(/--tab-plate-strength:\s*(\d+)%/.exec(light)?.[1]);
  const outlinePlate = 232; // --file-list-bg #e8e8ea: the outline column and the file list
  const topbar = 252; // --workbench-bg #fcfcfd, the panel's topbar plate
  assert.ok(Number.isFinite(deep) && Number.isFinite(rest), "the light theme names both strengths");
  assert.ok(deep > rest, `the on-plate is deeper than the tabs at rest (${deep}% over ${rest}%)`);
  assert.ok(mix(deep) < outlinePlate, `and deeper than the outline column's plate (${Math.round(mix(deep))} under ${outlinePlate})`);
  assert.ok(mix(deep) < topbar, `and deeper than the panel's topbar (${Math.round(mix(deep))} under ${topbar})`);
  assert.ok(outlinePlate - mix(deep) > 15, `the step is visible, not three levels (${Math.round(mix(deep))} against ${outlinePlate})`);
});

test("the outline's toggle is the row's plate-paying switch, and the light theme asks it for none", () => {
  // The family rule makes a switch that is on **ink only**. For the mention, the wrap and the
  // document menus that is right; for the outline's toggle it left the button that owns the
  // open column on a box of bare `--file-header-bg` (244), shallower than the column (232) it
  // holds open. The exception is written after the family's on-state rule, because both carry
  // `!important` at equal weight and source order is the only tie-break.
  const familyOn = css.indexOf(
    ':is(.file-viewer-toolbar, .artifact-panel-toolbar, .file-toc-header) :is(.file-viewer-icon-button, .file-viewer-toc-toggle, .file-viewer-document-menu, .markdown-menu-button):is([aria-pressed="true"], .is-active) {',
  );
  const tocOn = css.indexOf(
    ':is(.file-viewer-toolbar, .artifact-panel-toolbar) .file-viewer-toc-toggle:is([aria-pressed="true"], .is-active) {',
  );
  assert.notEqual(familyOn, -1, "the family's on state is ink, not a plate");
  assert.notEqual(tocOn, -1, "the outline's toggle is the named exception");
  const toc = css.slice(tocOn, css.indexOf("}", tocOn));
  assert.match(toc, /background:\s*var\(--file-header-plate-on\)\s*!important;/, "the open toggle wears the row's on-plate");
  assert.ok(tocOn > familyOn, "the exception is written after the family rule, so the equal-weight !important resolves to it");
  const pressOn = css.indexOf(
    ':is(.file-viewer-toolbar, .artifact-panel-toolbar) .file-viewer-toc-toggle:is([aria-pressed="true"], .is-active):active:not(:disabled) {',
  );
  assert.notEqual(pressOn, -1, "and its press keeps the plate");
  assert.match(css.slice(pressOn, css.indexOf("}", pressOn)), /background:\s*var\(--file-header-plate-on\)\s*!important;/,
    "a press never lightens the switch that is on (`--bg-selected` is shallower than it)");

  // The outline column's **fold** button is a different control, and it stays plate-free in
  // every state (by request): it sits under the file header, and a filled box there competes
  // with the outline's rows.
  const foldAt = css.indexOf(":is(.file-viewer-toolbar, .artifact-panel-toolbar, .file-toc-header) .file-toc-fold-toggle,");
  assert.notEqual(foldAt, -1, "the fold button's plate-free rule is in the sheet");
  const fold = css.slice(foldAt, css.indexOf("}", foldAt));
  assert.match(fold, /background:\s*transparent\s*!important;/, "no plate at rest, lit, or pressed");
  assert.ok(!/--file-header-plate-on/.test(fold), "the row's on-plate does not reach it");

  // The **light** theme takes this one state's plate away (2026-12, by request): over the
  // file's page the deep fill read as a chip the cursor was resting on, and the accent glyph
  // is the mark that says the column stands open. The dark theme keeps the plate, and the
  // family's hover and press plates are re-asserted for the lit state so the open switch
  // still answers the pointer and the squeeze.
  const lightTocOn = css.indexOf(
    'html:not(.dark) :is(.file-viewer-toolbar, .artifact-panel-toolbar) .file-viewer-toc-toggle:is([aria-pressed="true"], .is-active) {',
  );
  assert.notEqual(lightTocOn, -1, "the light theme zeroes the open outline's plate");
  const lightToc = css.slice(lightTocOn, css.indexOf("}", lightTocOn));
  assert.match(lightToc, /background:\s*transparent\s*!important;/, "no fill on the open outline in the light theme");
  assert.ok(lightTocOn > tocOn, "and it is written after the plate, so the equal-weight !important resolves to it");
  const lightTocHover = css.indexOf(
    'html:not(.dark) :is(.file-viewer-toolbar, .artifact-panel-toolbar) .file-viewer-toc-toggle:is([aria-pressed="true"], .is-active):hover:not(:disabled) {',
  );
  assert.notEqual(lightTocHover, -1, "the open outline still lifts under the pointer in the light theme");
  assert.match(
    css.slice(lightTocHover, css.indexOf("}", lightTocHover)),
    /background:\s*var\(--file-header-chip-plate-hover\)\s*!important;/,
    "and on the family's own hover plate, not a number of its own",
  );
});
