import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

async function loadSubject() {
  try {
    const { createJiti } = await import("jiti");
    return createJiti(import.meta.url).import("./composer-panel-placement.ts");
  } catch {
    return import("./composer-panel-placement.ts");
  }
}

const {
  COMPOSER_AUTOMATION_MENU_WIDTH,
  COMPOSER_MODEL_MENU_WIDTH,
  COMPOSER_PANEL_EDGE_GUTTER,
  COMPOSER_RUN_MENU_WIDTH,
  COMPOSER_TOOL_MENU_WIDTH,
  DOWNWARD_MENU_GAP,
  UPWARD_MENU_GAP,
  chooseMenuVerticalPlacement,
  composerMenuPanelCapPx,
  composerPanelBounds,
  getDownwardMenuMaxHeight,
  getTopbarBoundary,
  getUpwardMenuMaxHeight,
  getVisibleBottomBoundary,
  getVisibleTopBoundary,
  placeComposerPanel,
  upwardMenuMaxHeightCss,
} = await loadSubject();

/** The window this fork ships on: a sidebar, then the conversation column. */
function column(viewportWidth, sidebarWidth = 260) {
  return { left: 0, right: viewportWidth };
}

/** The clipper that decides a composer menu's left edge: the conversation column. */
function columnBounds(viewportWidth, sidebarWidth = 260) {
  return { left: sidebarWidth + COMPOSER_PANEL_EDGE_GUTTER, right: viewportWidth - COMPOSER_PANEL_EDGE_GUTTER };
}

/** A composer control: a 36px button at the row's right end. */
function button(viewportWidth, gap = 12) {
  return { left: viewportWidth - gap - 36, right: viewportWidth - gap };
}

test("the menus are placed by a width, not by shrink-to-fit on a 36px anchor", () => {
  // A `position: absolute` box with `right: 0` and only a minWidth is shrink-to-fit
  // against its containing block, and the containing block is the button's own
  // relative wrapper: 36px. The panels shipped that way and cut their rows mid-glyph.
  const placed = placeComposerPanel(button(1440), COMPOSER_TOOL_MENU_WIDTH, columnBounds(1440));
  assert.equal(placed.width, COMPOSER_TOOL_MENU_WIDTH, "the menu gets the width it asked for");
  assert.ok(placed.width > 36, "and never the anchor's 36px");
});

test("a desktop menu hangs left from the button that opened it", () => {
  const anchor = button(1440);
  const bounds = columnBounds(1440);
  const placed = placeComposerPanel(anchor, COMPOSER_RUN_MENU_WIDTH, bounds);
  assert.equal(placed.left + placed.width, Math.min(anchor.right, bounds.right),
    "its right edge is in line with the button, kept off the window by the gutter");
  assert.ok(placed.left < anchor.left, "and it grows left, over the text it configures");
});

test("the sidebar is the limit: nothing of a composer menu reaches under it", () => {
  // The bug the user photographed: Reasoning, Config and the session menu all opened
  // with their left half in the sidebar's column. The column clips at its own left
  // edge and the sidebar (z-index 200) paints over the menus (z-index 100).
  const bounds = columnBounds(900, 260);
  for (const width of [COMPOSER_RUN_MENU_WIDTH, COMPOSER_TOOL_MENU_WIDTH, COMPOSER_AUTOMATION_MENU_WIDTH]) {
    const placed = placeComposerPanel(button(900, 300), width, bounds);
    assert.ok(placed.left >= bounds.left, `the menu's left edge stops at the column, not at the window (width ${width})`);
    assert.ok(placed.left + placed.width <= bounds.right, `and its right edge stays inside (width ${width})`);
  }
});

test("a menu is never wider than the box it is allowed in", () => {
  const narrow = { left: 300, right: 460 };
  const placed = placeComposerPanel({ left: 320, right: 356 }, COMPOSER_RUN_MENU_WIDTH, narrow);
  assert.equal(placed.width, narrow.right - narrow.left, "a narrow column caps the menu's width");
  assert.equal(placed.left, narrow.left, "and it fills the box from its left edge");
});

test("a phone's model picker takes the screen's width, and the strip's box caps it", () => {
  // The picker's rows are `provider/model` identifiers, and the phone's composer opens
  // it from the control strip. It asks for more than a phone's page is wide, so the
  // clamp gives it the page: 16px of gutter on each side, nothing cut.
  const phone = 440;
  const bounds = { left: COMPOSER_PANEL_EDGE_GUTTER, right: phone - COMPOSER_PANEL_EDGE_GUTTER };
  const stripChip = { left: 18, right: 50 };
  const placed = placeComposerPanel(stripChip, COMPOSER_MODEL_MENU_WIDTH, bounds, { alignLeft: true });
  assert.equal(placed.width, bounds.right - bounds.left, "the whole box, because the picker asked for more than the page");
  assert.equal(placed.left, COMPOSER_PANEL_EDGE_GUTTER, "flush with the gutter, like the phone's other popups");
  assert.ok(placed.width > 380, `the model names read whole (${placed.width}px)`);
  // The desktop keeps the picker at its own width.
  const desktop = placeComposerPanel({ left: 1100, right: 1132 }, COMPOSER_MODEL_MENU_WIDTH, columnBounds(1440));
  assert.equal(desktop.width, COMPOSER_MODEL_MENU_WIDTH, "a wide page does not stretch it");
  assert.ok(desktop.left + desktop.width <= 1440 - COMPOSER_PANEL_EDGE_GUTTER, "and it stays inside the page");
});

test("a phone hangs the menu from the button's left edge and keeps both gutters", () => {
  const bounds = { left: COMPOSER_PANEL_EDGE_GUTTER, right: 390 - COMPOSER_PANEL_EDGE_GUTTER };
  const anchor = { left: 300, right: 336 };
  const placed = placeComposerPanel(anchor, COMPOSER_RUN_MENU_WIDTH, bounds, { alignLeft: true });
  assert.ok(placed.left >= bounds.left && placed.left + placed.width <= bounds.right,
    "a phone's 390px page cannot show 320px at x=300, so the menu is pulled inside");
  assert.ok(placed.left < anchor.left, "it slides left, the way the phone's other popups land");
  const roomy = placeComposerPanel({ left: 12, right: 48 }, 240, bounds, { alignLeft: true });
  assert.equal(roomy.left, COMPOSER_PANEL_EDGE_GUTTER, "with room, it hangs from the button's own left edge, kept off the screen by the gutter");
});

test("every clipper and the viewport are intersected, so the tightest wins", () => {
  const viewport = column(1440);
  const chatWindow = { left: 300, right: 1200 };
  const panel = { left: 900, right: 1200 };
  const bounds = composerPanelBounds([viewport, chatWindow, panel]);
  assert.deepEqual(bounds, {
    left: 900 + COMPOSER_PANEL_EDGE_GUTTER,
    right: 1200 - COMPOSER_PANEL_EDGE_GUTTER,
  }, "the innermost clipper sets the box, and each edge keeps its gutter");
  assert.equal(composerPanelBounds([]), null, "no measurement: the caller keeps its plain anchoring");
  assert.equal(composerPanelBounds([{ left: 0, right: 20 }]), null,
    "a box thinner than two gutters places nothing, rather than a negative width");
});

test("every composer menu goes through the helper", () => {
  const composer = readFileSync(new URL("../components/ChatInput.tsx", import.meta.url), "utf8");
  const automation = readFileSync(new URL("../components/SessionAutomationMenu.tsx", import.meta.url), "utf8");
  const model = readFileSync(new URL("../components/ModelSelector.tsx", import.meta.url), "utf8");
  const projectChip = readFileSync(new URL("../components/ComposerProjectChip.tsx", import.meta.url), "utf8");
  // `back` is how far above the panel's own markup its placement is computed; the
  // model picker builds a whole position object before the JSX.
  const styles = [
    [composer, "composer-run-menu", "COMPOSER_RUN_MENU_WIDTH", 700],
    [composer, "composer-tool-menu", "COMPOSER_TOOL_MENU_WIDTH", 700],
    [automation, "native-popover app-menu", "COMPOSER_AUTOMATION_MENU_WIDTH", 700],
    [model, "native-popover app-menu", "COMPOSER_MODEL_MENU_WIDTH", 1600],
    [projectChip, "composer-project-menu", "PROJECT_MENU_WIDTH", 900],
  ];
  for (const [source, className, widthConst, back] of styles) {
    const at = source.indexOf(className);
    assert.ok(at >= 0, `the ${className} panel exists`);
    const block = source.slice(at - back, at + 700);
    assert.match(block, /composerPanelAnchoring\(/, `${className} is placed by the helper`);
    assert.match(block, new RegExp(widthConst), `${className} passes ${widthConst}`);
    assert.match(block, /anchoring \? \{ left: anchoring\.left, width: anchoring\.width \}/,
      `${className} sets an explicit width and left`);
  }
  // The Config menu's old clamp was to the window: 16px from the window's left edge
  // is under the sidebar, which is where its labels were cut.
  assert.doesNotMatch(composer, /const left = Math\.max\(16, Math\.min\(anchorRight - width, vw - width - 16\)\);/);
});

test("a server render falls back to the plain anchoring", () => {
  // The panels render on the server (components/ChatInput.automation.test.mjs reads
  // their markup), where there is no window and no measured anchor.
  const composer = readFileSync(new URL("../components/ChatInput.tsx", import.meta.url), "utf8");
  const automation = readFileSync(new URL("../components/SessionAutomationMenu.tsx", import.meta.url), "utf8");
  const projectChip = readFileSync(new URL("../components/ComposerProjectChip.tsx", import.meta.url), "utf8");
  assert.match(composer, /: isMobile \? \{ left: 0 \} : \{ right: 0 \}\)/, "Reasoning keeps its fallback");
  assert.match(composer, /: \{ right: 0 \}\)/, "Config keeps its fallback");
  assert.match(automation, /: alignLeft \? \{ left: 0 \} : \{ right: 0 \}\)/, "the session menu keeps its fallback");
  assert.match(projectChip, /isMobile\s*\?\s*\{ left: 0,/, "the project chip keeps its fallback");
  const helper = readFileSync(new URL("./composer-panel-placement.ts", import.meta.url), "utf8");
  assert.match(helper, /typeof window === "undefined" \|\| !anchorEl\?\.isConnected\) return null/);
});

test("an upward menu is capped to the space above it, not to the window", () => {
  // The phone in the report: 440x956, a 102px header, a composer chip whose top edge is
  // at 510. A 420px project list hung above it ends at 84 — inside the header, whose bar
  // is drawn above the chat column, and the projects at the top are covered.
  const menuBottom = 510 - MENU_GROW_GAP_FOR_TEST;
  const cap = getUpwardMenuMaxHeight(menuBottom, 102);
  assert.equal(cap, 394);
  assert.ok(menuBottom - cap >= 102, "the panel's top edge stays below the header");
  // Nothing above the menu: nothing to take.
  assert.equal(getUpwardMenuMaxHeight(40, 36), 0);
  // The gap is the air kept from the boundary, and it is the composer's number.
  assert.equal(getUpwardMenuMaxHeight(200, 36, 0), 164);
  assert.equal(getUpwardMenuMaxHeight(200, 36), 156);
  assert.equal(UPWARD_MENU_GAP, 8);
});

const MENU_GROW_GAP_FOR_TEST = 6;

test("the measured room caps the box and is never a floor under it", () => {
  // The report: the composer's `+` panel opened inside a prompt's own row near the top of
  // the list, and its leading rows sat behind the conversation header ("this panel
  // shouldn't be covered by conversation header"). The row gave the box
  // `Math.max(160, room)` — a floor on a `max-height` only weakens the cap, so a 90px room
  // produced a 160px panel that grew up through the chat column's top edge.
  const room = getUpwardMenuMaxHeight(200, 102);
  assert.equal(room, 90);
  assert.equal(upwardMenuMaxHeightCss(room), "min(min(60vh, 420px), 90px)");
  // Nothing measured (a server render, a detached anchor): the panel keeps its own cap.
  assert.equal(upwardMenuMaxHeightCss(null), "min(60vh, 420px)");
  // Every composer menu reads the rule from this module, and none re-adds a floor.
  for (const file of [
    "../components/ComposerPlusMenu.tsx",
    "../components/ComposerProjectChip.tsx",
    "../components/ModelSelector.tsx",
  ]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.match(source, /upwardMenuMaxHeightCss\(/, `${file} caps the box with the helper`);
    assert.doesNotMatch(source, /Math\.max\(\s*(PLUS_PAGE_MIN_HEIGHT|UPWARD_MENU_MIN_HEIGHT|MODEL_MENU_MIN_HEIGHT)/,
      `${file} never floors the cap back past the measured room`);
  }
  // The `+` panel re-measures while it is open: a row's composer sits wherever its prompt
  // is in the list, so the room is not known at open alone.
  const plus = readFileSync(new URL("../components/ComposerPlusMenu.tsx", import.meta.url), "utf8");
  assert.match(plus, /useLayoutEffect\(\(\) => \{[\s\S]*?getVisibleTopBoundary\(anchor\)[\s\S]*?window\.addEventListener\("resize", schedule\)/,
    "the `+` panel re-measures the room on layout, resize and scroll");
});

test("the topbar is the visible top for a popup that overlaps it", () => {
  const originals = { document: globalThis.document };
  const rect = (left, right, top, bottom) => ({ left, right, top, bottom });
  const element = { getBoundingClientRect: () => rect(100, 900, 500, 600) };
  const topbar = (left, right, top, bottom) => ({
    clientTop: 0,
    getBoundingClientRect: () => rect(left, right, top, bottom),
  });
  try {
    // Horizontal overlap + topbar above the popup: the boundary is its bottom.
    globalThis.document = { querySelectorAll: () => [topbar(0, 1280, 0, 52)] };
    assert.equal(getTopbarBoundary(element), 52);
    // Topbar beside the popup (no horizontal overlap): no boundary.
    globalThis.document = { querySelectorAll: () => [topbar(0, 80, 0, 52)] };
    assert.equal(getTopbarBoundary(element), 0);
    // A topbar drawn below the popup must not shrink it.
    globalThis.document = { querySelectorAll: () => [topbar(0, 1280, 700, 752)] };
    assert.equal(getTopbarBoundary(element), 0);
    // No topbar in the tree (tests / detached use): no boundary.
    globalThis.document = { querySelectorAll: () => [] };
    assert.equal(getTopbarBoundary(element), 0);
  } finally {
    globalThis.document = originals.document;
  }
});

test("the visible top is the lowest of the viewport, the clippers and the header", () => {
  const rect = (left, right, top, bottom) => ({ left, right, top, bottom });
  const node = (box, parent) => ({
    clientTop: 0,
    parentElement: parent ?? null,
    getBoundingClientRect: () => rect(...box),
  });
  const originals = { window: globalThis.window, document: globalThis.document };
  try {
    globalThis.window = {
      visualViewport: { offsetTop: 0 },
      getComputedStyle: () => ({ overflowY: "auto" }),
    };
    // The chat column clips, and its box starts under the header: the scroller's own
    // top edge is what an upward menu in it is cut by.
    const scroller = node([0, 440, 102, 956], null);
    const panel = node([110, 370, 110, 504], scroller);
    globalThis.document = { querySelectorAll: () => [] };
    assert.equal(getVisibleTopBoundary(panel), 102);
    // A header that reaches lower than the clipper rules (the topbar is no ancestor of
    // the composer, so the walk above cannot see it — #63).
    globalThis.document = {
      querySelectorAll: () => [{ clientTop: 0, getBoundingClientRect: () => rect(0, 440, 0, 120) }],
    };
    assert.equal(getVisibleTopBoundary(panel), 120);
    // A popup that does not overlap the header keeps its own clipper.
    const sidePanel = node([500, 700, 110, 504], scroller);
    assert.equal(getVisibleTopBoundary(sidePanel), 102);
  } finally {
    globalThis.window = originals.window;
    globalThis.document = originals.document;
  }
});

test("the composer's menus read the vertical rule from this module, not from a copy", () => {
  const composer = readFileSync(new URL("../components/ChatInput.tsx", import.meta.url), "utf8");
  const projectChip = readFileSync(new URL("../components/ComposerProjectChip.tsx", import.meta.url), "utf8");
  for (const source of [composer, projectChip]) {
    assert.match(source, /getUpwardMenuMaxHeight,/, "the cap is imported, not reimplemented");
    assert.doesNotMatch(source, /function getTopbarBoundary\(/, "one topbar walk in the app");
    assert.doesNotMatch(source, /function getVisibleTopBoundary\(/, "one visible-top walk in the app");
  }
  // ChatInput's own slash/@ menus keep their subscription (the test that pins the
  // layout-container observer reads it inside ChatInput), and the two helpers stay
  // exported from the composer for the callers that read them off it.
  assert.match(composer, /export \{ getTopbarBoundary, getUpwardMenuMaxHeight \};/);
  assert.match(composer, /function subscribeUpwardMenuMaxHeight/);
});

test("the room below the menu is measured with the same rule, from the bottom edge", () => {
  // The panel's top edge sits under the `+`; the room below runs to the chat column's inner
  // bottom edge, less the gap. The cap is a limit, never a floor.
  assert.equal(getDownwardMenuMaxHeight(500, 900), 392);
  assert.equal(getDownwardMenuMaxHeight(500, 900, 0), 400);
  assert.equal(getDownwardMenuMaxHeight(900, 500), 0, "the side that is past its boundary takes nothing");
  assert.equal(DOWNWARD_MENU_GAP, 8, "the same air as above, the composer's number");

  const rect = (left, right, top, bottom) => ({ left, right, top, bottom });
  const node = (box, parent, { clientTop = 0, clientHeight = null } = {}) => ({
    clientTop,
    clientHeight: clientHeight ?? Math.round(box[3] - box[2]),
    parentElement: parent ?? null,
    getBoundingClientRect: () => rect(...box),
  });
  const originals = { window: globalThis.window, document: globalThis.document };
  try {
    globalThis.window = {
      visualViewport: { offsetTop: 0, height: 956 },
      getComputedStyle: () => ({ overflowY: "auto" }),
    };
    globalThis.document = { querySelectorAll: () => [] };
    // The chat column clips: its inner bottom edge is the boundary below an inline composer.
    const scroller = node([0, 440, 102, 900], null);
    const panel = node([110, 370, 200, 260], scroller);
    assert.equal(getVisibleBottomBoundary(panel), 900);
    // A horizontal scrollbar and the bottom border sit under the content box: the panel
    // stops above them (the inset `clientTop` names from above, read from below).
    const insetScroller = node([0, 440, 102, 800], null, { clientTop: 1, clientHeight: 690 });
    const insetPanel = node([110, 370, 200, 260], insetScroller);
    assert.equal(getVisibleBottomBoundary(insetPanel), 793);
    // The phone's keyboard shrinks the visual viewport below the column's box: the viewport
    // is the closer boundary.
    globalThis.window = {
      visualViewport: { offsetTop: 0, height: 500 },
      getComputedStyle: () => ({ overflowY: "hidden" }),
    };
    assert.equal(getVisibleBottomBoundary(node([110, 370, 200, 260], null)), 500);
  } finally {
    globalThis.window = originals.window;
    globalThis.document = originals.document;
  }
});

test("a menu whose side above cannot fit it flips to the side with room", () => {
  const cap = composerMenuPanelCapPx(956);
  assert.equal(cap, 420, "min(60vh, 420px) as a number, on the tall viewport");
  assert.equal(composerMenuPanelCapPx(500), 300, "and the 60vh half is read off the short one");

  // The report: the composer of a prompt's own row sits near the top of the list, the `+`
  // menu opened upward into a 40px sliver, and the rows were blocked. The side below has the
  // room, so the panel hangs downward.
  assert.equal(chooseMenuVerticalPlacement(40, 500, cap), "down");
  // It fits above: no flip — the dock composer and every mid-list row keep the menu upward,
  // where it belongs to the card.
  assert.equal(chooseMenuVerticalPlacement(500, 40, cap), "up");
  assert.equal(chooseMenuVerticalPlacement(420, 700, cap), "up", "fitting above beats a bigger side below");
  // Neither side fits and above is the larger (the dock: the chat's foot is right under the
  // card): the cap and the list's scroll stay the answer, and the panel never flips.
  assert.equal(chooseMenuVerticalPlacement(300, 120, cap), "up");
  // Nothing measurable: the default.
  assert.equal(chooseMenuVerticalPlacement(0, 0, cap), "up");
});

test("the `+` panel measures both sides and hangs below the anchor when chosen down", () => {
  // The panel's box is decided by the measured pair (a row's composer sits wherever its
  // prompt is in the list, and the observers re-measure on scroll), so the flip is live
  // while the panel is open, not decided at mount.
  const plus = readFileSync(new URL("../components/ComposerPlusMenu.tsx", import.meta.url), "utf8");
  assert.match(plus, /chooseMenuVerticalPlacement\(/, "the side is chosen by the shared rule");
  assert.match(plus, /getVisibleTopBoundary\(anchor\)/, "the room above is measured");
  assert.match(plus, /getVisibleBottomBoundary\(anchor\)/, "the room below is measured");
  assert.match(plus, /getDownwardMenuMaxHeight\(/, "the downward cap comes from this module");
  assert.match(plus, /top: `calc\(100% \+ \$\{PLUS_MENU_GROW_GAP\}px\)`/,
    "the downward panel hangs from the `+`'s bottom edge");
  assert.match(plus, /bottom: `calc\(100% \+ \$\{PLUS_MENU_GROW_GAP\}px\)`/,
    "the upward panel keeps its shape (the dock is the common case)");
  assert.match(plus, /maxHeight: upwardMenuMaxHeightCss\(placement\.space\)/,
    "the chosen side's room caps the box, with no floor under it");
  assert.match(plus, /data-placement=\{placement\.side\}/, "the box says which side it took");
});
