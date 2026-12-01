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

/** The body of the base rule for `selector` (a rule whose selector is exactly this). */
function ruleBody(selector) {
  const start = new RegExp(`^${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{`, "m").exec(css);
  assert.ok(start, `the sheet styles ${selector}`);
  const open = start.index + start[0].length;
  const close = css.indexOf("}", open);
  assert.notEqual(close, -1, `${selector}'s rule is closed`);
  return css.slice(open, close);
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
    assert.match(body, /(^|\n)\s*(min-)?height:\s*(calc\()?var\(--panel-header-h\)/,
      `${selector} takes the panel's header height (the token, or the token plus its own 1px rule)`);
    const px = /(^|\n)\s*(min-)?height:\s*\d+px/.exec(body);
    assert.ok(!px, `${selector} keeps no height of its own (${px?.[0].trim() ?? ""})`);
  }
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
  // The file list's row closes with a rule of its own (2026-12, by request), the same
  // pair the Git view's `Commits` header across the column wears: the box is
  // `--panel-header-h` over a 1px `--separator` rule, so the two heads open and end on
  // one line. It used to paint no rule, on the theory that the panel's columns carry the
  // separation; in practice the row, the search row that opens under it and the folders
  // below ran into one block of the same plate, with nothing marking the header's bottom
  // edge.
  const filesBody = ruleBody(".context-panel-files-toolbar");
  assert.match(
    filesBody,
    /border-bottom: 1px solid var\(--separator\);/,
    "the file list's row carries the Commits header's 1px rule under its controls",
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
    /flex: 0 0 calc\(\(100% \+ var\(--git-toolbar-pad-inline-end\)\) \/ 3\);[\s\S]*min-width: fit-content;/,
    "the toolbar strip is exactly one commit-strip segment wide, floored at its own tabs",
  );
  assert.match(
    ruleBody(".git-commit-panel .git-panel-section-header .git-tab"),
    /flex: 1 1 0;/,
    "the commit strip's segments are thirds of the same column — the measure the row above matches",
  );
  assert.match(
    ruleBody(".git-panel-toolbar > .git-tabs > .git-tab"),
    /flex: 1 1 0;[\s\S]*min-width: var\(--panel-header-control-h\);/,
    "its tabs split the strip's third evenly, each floored at the square a glyph needs",
  );
  assert.match(
    ruleBody(".git-panel-toolbar > .git-icon-button"),
    /align-self: center;/,
    "while the glyph buttons stay chips on its centre line",
  );
  assert.match(
    ruleBody(".git-panel-toolbar"),
    /--git-toolbar-pad-inline-end: 0px;[\s\S]*padding: 0 var\(--git-toolbar-pad-inline-end\) 0 0;/,
    "the row carries no padding at either edge: the picker starts on its edge and the strip closes it",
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
  assert.match(css, /^\s*--git-tab-seam: rgba\(0, 0, 0, 0\.55\);$/m, "the dark theme keeps the deep groove");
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

test("the lit tab sits between the panel's topbar and the tabs at rest", () => {
  // The file header's `Source / Preview / Diff / Edit` strip: the tab that names the view took
  // `--surface` (#ffffff), the whitest thing on the row, so the strip read as opening a hole for
  // the active tab, and the tab was shallower than the panel's topbar above it. The ask (2026-12)
  // is one plate between two surfaces: deeper than the topbar's plate, shallower than the three
  // tabs at rest. The ordering is arithmetic on the tokens, so the test does it.
  const light = blockFrom(css.lastIndexOf(":root {", css.indexOf("--tab-plate-strength-deep-hover: 23%;")));
  const dark = blockFrom(css.lastIndexOf("html.dark {", css.indexOf("--tab-plate-strength-deep-hover: 16%;")));
  const at = css.indexOf('.file-viewer-toolbar .file-viewer-mode-switch > .file-viewer-mode-button[aria-pressed="true"],');
  const pressed = css.slice(at, css.indexOf("}", at));
  assert.ok(
    pressed.includes('.artifact-panel-toolbar .file-viewer-mode-switch > .file-viewer-mode-button[aria-pressed="true"]'),
    "the artifact panel's strip is the same control and takes the same plate",
  );
  assert.match(pressed, /background:\s*var\(--tab-plate-active\);/, "the lit tab paints its own plate, not `--surface`");
  const mixedStrength = (block) => Number(/--tab-plate-active:\s*color-mix\(in srgb, var\(--text\)\s+(\d+)%/.exec(block)?.[1]);
  const restStrength = (block) => Number(/--tab-plate-strength:\s*(\d+)%/.exec(block)?.[1]);
  const palette = blockFrom(css.lastIndexOf(":root {", css.indexOf("--workbench-bg: #fcfcfd;")));
  assert.ok(palette.includes("--editor-bg: #f4f4f7;"), "the light theme's file page, the strip's ground");
  assert.ok(palette.includes("--workbench-bg: #fcfcfd;"), "and the panel's topbar plate the lit tab has to sit under");
  assert.match(palette, /--file-header-bg:\s*var\(--editor-bg\);/, "the strip stands on the file's page in the light theme");
  // `--text` #1d1d1f (29) mixed at p% over the file's page #f4f4f7 (244): the number a tab lands on.
  const mix = (pct) => (pct / 100) * 29 + (1 - pct / 100) * 244;
  const topbar = 252; // --workbench-bg #fcfcfd, the panel's topbar plate
  const activeLight = mixedStrength(light);
  assert.ok(Number.isFinite(activeLight), "the light theme names the lit plate's strength");
  assert.ok(activeLight < restStrength(light), `the lit tab is shallower than the tabs at rest (${activeLight}% under ${restStrength(light)}%)`);
  assert.ok(mix(activeLight) < topbar, `and deeper than the panel's topbar (${Math.round(mix(activeLight))} under ${topbar})`);
  assert.ok(mix(activeLight) > mix(restStrength(light)), "so the order is topbar, lit tab, resting tabs");
  assert.match(dark, /--tab-plate-active:\s*var\(--surface\);/, "the dark theme keeps the raised surface as the lit step");
});
