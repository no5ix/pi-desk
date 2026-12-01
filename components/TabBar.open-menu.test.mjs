import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

// The panel strip's `+`. It used to open a shell, and one gesture was the whole
// menu. Now it is a menu — a terminal, a file, a folder, a temp file — drawn by
// the shell that owns those actions, on the surface every menu in the app wears.
// Two things are worth pinning: the menu borrows the app's menu surface and pop
// animation rather than inventing a third one (the audit rule: one look, one
// motion), and the phone rules that made the old `+` work still apply — the
// control sits in the strip's own row (a strip tab is 180px tall and scrolls, so
// a `+` inside it can end up below a thumb's reach), and the strip is never
// hidden for having no tabs, because the row that makes a temp file has to be
// visible to be asked for one.

const tabbar = readFileSync(new URL("./TabBar.tsx", import.meta.url), "utf8");
const popover = readFileSync(new URL("./AppPopoverMenu.tsx", import.meta.url), "utf8");
const appShell = readFileSync(new URL("./AppShell.tsx", import.meta.url), "utf8");
const anchored = readFileSync(new URL("../hooks/useAnchoredMenu.ts", import.meta.url), "utf8");
const navigation = readFileSync(new URL("../hooks/useMenuNavigation.ts", import.meta.url), "utf8");
const css = readFileSync(new URL("../app/native-theme.css", import.meta.url), "utf8");
const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, "");

test("the `+` is a menu button, and its rows come from the shell", () => {
  assert.match(tabbar, /aria-haspopup="menu"/, "a screen reader is told this opens a menu");
  assert.match(tabbar, /aria-expanded=\{openMenu\.open\}/, "and hears it open");
  assert.match(tabbar, /openMenu\.toggle\(event\.currentTarget\)/, "the click anchors on the `+` itself");
  assert.match(tabbar, /items=\{openMenuItems \?\? \[\]\}/, "the rows are the shell's: the actions, the labels, the pickers");
  assert.doesNotMatch(tabbar, /onNewTerminal\?\./, "TabBar keeps no single-action behaviour of its own any more");
  assert.ok(tabbar.indexOf("openMenuItems && openMenuItems.length > 0") >= 0, "the `+` renders from the menu's rows");
  assert.doesNotMatch(tabbar, /visibleTabs\.length === 0[\s\S]{0,60}return null/, "and the strip never hides itself for holding no tabs");
  assert.match(tabbar, /\{openMenuItems && openMenuItems\.length > 0 && \(/,
    "the `+` is rendered from the menu's rows, not from the tabs: a strip with no tabs is the moment a temp file is asked for");
  assert.doesNotMatch(tabbar, /tabs\.length === 0[\s\S]{0,40}return null/, "the strip never hides itself for being empty");
  assert.match(appShell, /openMenuItems=\{tabOpenMenuItems\}/, "AppShell is the caller");
});

test("the menu is the app's own surface, portalled out of the clipping column", () => {
  assert.match(popover, /className=\{`native-popover app-menu app-popover-menu\$\{popClass\(closing\)\}/,
    "the composer-menu surface, the app-menu palette, and the shared exit state — one look, one motion");
  assert.match(popover, /createPortal\([\s\S]*document\.body,/, "portalled to the body: the tab bar and the file-list toolbar sit in columns that clip (`overflow: hidden`)");
  assert.match(popover, /useMenuNavigation\(true, menuRef, onClose\)/, "the arrows, Home/End, Escape and initial focus, from the shared hook");
  assert.match(popover, /role="menu"/, "and the accessibility tree says menu");

  const surface = cssNoComments.match(/\.app-menu \{\n\s*padding: var\(--menu-inset\)[\s\S]*?\}/)?.[0] ?? "";
  for (const token of ["var(--menu-inset)", "var(--separator)", "var(--menu-radius)", "var(--surface-elevated)", "var(--shadow-popover)"]) {
    assert.ok(surface.includes(token), `.app-menu carries ${token} — the look the new menu inherits`);
  }
  const inPanel = cssNoComments.match(/\.git-menu,\n\.file-tree-menu \{[\s\S]*?\}/)?.[0] ?? "";
  const portalled = cssNoComments.match(/\.app-popover-menu \{[\s\S]*?\}/)?.[0] ?? "";
  assert.match(inPanel, /position: fixed;/, "the anchored context menus share one placement model");
  assert.match(inPanel, /width: 244px;/, "and one width, so a menu beside a toolbar button is never a new shape");
  assert.match(portalled, /position: fixed;/, "the portalled menus share it");
  assert.match(portalled, /width: 244px;/, "at the same width");
  // The layer, measured. `AppPopoverMenu` is portalled to `document.body`, so it is a
  // sibling of the panel columns and shares the page's stacking order: the right panel
  // is `z-index: 100` from 960px up and the sidebar is 200. On the Git menus' 70 — the
  // number that is only meaningful inside a panel's own stacking context, where those
  // menus are drawn — the `+` menu and the file list's project menu painted *under*
  // the panel that opened them: the menu was on screen and every row was unreachable.
  assert.match(portalled, /z-index: var\(--z-popover\);/, "the portalled menu wears the popover layer, above the panel columns");
  assert.match(inPanel, /z-index: 70;/, "the in-panel Git menus keep their own layer, which is inside the panel");
  // The CSS width is the floor; the anchored menus wear the width their placement
  // was computed with, so the box and the placement agree (a menu placed for
  // 292px and painted 244px leaves its rows' hints floating).
  assert.match(tabbar, /width=\{openMenu\.width\}/, "the tab strip's menu takes the measured width");
  assert.match(appShell, /width=\{filesProjectMenu\.width\}/, "and so does the file list's");
  assert.match(popover, /width\?: number;/, "the menu component takes it as a prop, not a literal in the file");
});

test("it grows out of the control and falls back into it, like every other popup", () => {
  // The shared pair: `.app-menu`/`.native-popover` carry `app-pop-in`, and
  // `is-closing` carries `app-pop-out` (hooks/usePopTransition.ts keeps the node
  // mounted for the exit). The new menu wears those classes, so it inherits the
  // motion — and inherits the opt-out.
  assert.match(cssNoComments, /\.app-menu:not\(\.native-popover\):not\(\.animated-native-popover\) \{[\s\S]*animation: app-pop-in/, "the entrance");
  assert.match(cssNoComments, /\.native-popover\.is-closing,\n\.app-menu\.is-closing \{\s*animation: app-pop-out/, "and the exit, which a mount-then-remove popup never gets to play");
  const reduced = cssNoComments.match(/@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\n\}/g) ?? [];
  assert.ok(reduced.some((rule) => rule.includes(".app-menu.is-closing") && rule.includes("animation: none")), "a reduced-motion user gets no pop at all");
});

test("its rows are the app's menu rows, at the phone's finger size", () => {
  assert.match(popover, /role=\{item\.checked === undefined \? "menuitem" : "menuitemcheckbox"\}/,
    "a plain row and a switch row, in the roles the shared row rules key on");
  const row = cssNoComments.match(/\.app-menu :is\(button\[role="menuitem"\], button\[role="menuitemcheckbox"\], button\[role="menuitemradio"\], button\[role="option"\]\) \{[\s\S]*?\}/)?.[0] ?? "";
  assert.match(row, /text-align: start;/, "every row begins at one left edge, so the eye can run down the list");
  assert.match(row, /min-height: var\(--menu-row-height\);/, "one row height for every menu in the app");
  const coarse = cssNoComments.match(/@media \(pointer: coarse\) \{\s*:root \{ --menu-row-height: 44px; \}[\s\S]*?\n\}/)?.[0] ?? "";
  assert.match(coarse, /min-height: 44px;/, "44px on a touch device — the `+` menu is a thumb's control too");
  const label = cssNoComments.match(/\.app-popover-menu-label \{[\s\S]*?\}/)?.[0] ?? "";
  assert.match(label, /text-overflow: ellipsis;/, "a project named at length is cut, not wrapped, not spilling");
});

test("a long list scrolls inside the height the menu was placed for", () => {
  // The file list's `Open Project/Folder` names every project the app knows. Placement
  // estimated the menu's height from a number (`menuExpectedHeight`), and the panel had
  // no cap of its own, so the box grew past the estimate and ran below the window's
  // bottom edge: the last rows were painted, on screen, and unreachable — no scroll
  // anywhere to reach them. The cap is placement's own number, handed to the panel.
  assert.match(popover, /maxHeight = MENU_MAX_HEIGHT_CSS/, "the panel's cap is the shared number, imported and not retyped");
  assert.match(popover, /style=\{\{ top: pos\.top, left: pos\.left, maxHeight,/, "and the panel wears it, beside the spot it was placed in");
  assert.match(anchored, /menuMaxHeightCss\(maxHeight\)/, "the hook hands the cap to its caller, a narrowed number included");
  assert.match(tabbar, /maxHeight=\{openMenu\.maxHeight\}/, "the caller passes it: the box settles where it was placed");

  const portalled = cssNoComments.match(/\.app-popover-menu \{[\s\S]*?\}/)?.[0] ?? "";
  assert.match(portalled, /overflow-y: auto;/, "the rows scroll in the capped box");
  assert.match(portalled, /overscroll-behavior: contain;/, "and the list's scroll never chains into the page behind the menu");

  // The keyboard, in a capped menu: the row an arrow key lands on has to be a row the
  // reader can see.
  assert.match(navigation, /row\.focus\(\{ preventScroll: true \}\);/, "the page behind the menu stays where it was");
  assert.match(navigation, /row\.scrollIntoView\(\{ block: "nearest" \}\);/, "and the row the key moved to is revealed inside the menu");
});
