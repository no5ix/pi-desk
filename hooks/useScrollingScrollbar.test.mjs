import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import postcss from "postcss";

/**
 * The Git view's scrollbars stay out of the picture until a box moves.
 *
 * The user asked for one thing: no bar down the side of the Git panel at rest, the thumb
 * only while they scroll. That is three moving parts, and a screenshot of one list proves
 * only that list:
 *
 *  1. `hooks/useScrollingScrollbar.ts` toggles `is-scrolling` on the box that scrolled, from
 *     one capture-phase listener on the panel's root — a `scroll` event never bubbles, so a
 *     bubbling listener sees none of the twelve boxes;
 *  2. `components/GitPanel.tsx` hands that hook the root that contains every one of them,
 *     the row menus and the dialogs included;
 *  3. `app/native-theme.css` paints the thumb for `.is-scrolling` and nothing at rest, in the
 *     app's own ink, and never widens the bar to do it.
 *
 * A scroll container added to the Git view later is the case this file is written for: it is
 * covered by the sheet's `:is()` group, so the CSS check below enumerates every git class the
 * sheet makes scrollable and fails on one that the reveal rule does not name.
 */
const hookSource = readFileSync(new URL("./useScrollingScrollbar.ts", import.meta.url), "utf8");
const panelSource = readFileSync(new URL("../components/GitPanel.tsx", import.meta.url), "utf8");
const cssSource = readFileSync(new URL("../app/native-theme.css", import.meta.url), "utf8");

/**
 * Scroll boxes the reveal rule does not name, with the reason.
 *
 * The conflicts sheet is the only one: `ConflictDialog` and `PushDialog` are exported from
 * `components/git/dialogs/GitDialogs.tsx` and mounted by nothing today, so their scroll boxes
 * are on screen for no reader. When a dialog starts mounting them, drop the names here.
 */
const SCROLLBOX_EXCLUSIONS = new Set([".git-conflict-list", ".git-conflict-content"]);

function declarationsOf(selectorPart) {
  const root = postcss.parse(cssSource);
  const found = [];
  root.walkRules((rule) => {
    if (!rule.selector.includes(selectorPart)) return;
    for (const node of rule.nodes ?? []) {
      if (node.type === "decl") found.push({ selector: rule.selector, prop: node.prop, value: node.value });
    }
  });
  return found;
}

test("one capture-phase listener on the panel root reveals every git scroll box", () => {
  // `scroll` does not bubble: a bubbling listener on the root would hear the root's own
  // scrolling and nothing from the tree, the log, the commit page, the dialogs.
  assert.match(
    hookSource,
    /root\.addEventListener\("scroll", onScroll, \{ capture: true, passive: true \}\)/,
    "the root listens to its descendants' scroll events in the capture phase",
  );
  assert.match(hookSource, /root\?\.removeEventListener\("scroll", onScroll, \{ capture: true \}\)/,
    "and the same listener shape is removed on unmount");
  assert.match(hookSource, /export const SCROLLING_SCROLLBAR_CLASS = "is-scrolling";/,
    "the class the sheet paints is the class the hook sets");
  assert.match(hookSource, /element\.classList\.remove\(SCROLLING_SCROLLBAR_CLASS\)/,
    "the thumb fades again: a class that sticks is a permanent bar by another name");
  assert.match(hookSource, /hideTimers\.set\(\s*element,\s*setTimeout/,
    "one hide timer per box, so scrolling the log does not clear the tree's thumb");

  assert.match(panelSource, /const panelRef = useRef<HTMLDivElement \| null>\(null\);\n\s*useScrollingScrollbar\(panelRef\);/);
  assert.match(panelSource, /<div className="git-panel" id="git-panel"[^>]*ref=\{panelRef\}/,
    "the ref is on the region that contains the tree, the log, the commit page, the menus and the dialogs");
});

test("only the reader's own scrolling reveals a thumb", () => {
  // Locating a commit slides the log and the branches tree by itself; the row's own
  // one-second flash is the news, and a bar flashing down the panel is not.
  const onScroll = hookSource.slice(hookSource.indexOf("const onScroll = (event: Event) => {"));
  assert.match(
    onScroll.slice(0, onScroll.indexOf("};")),
    /if \(performance\.now\(\) - lastUserIntent > USER_SCROLL_INTENT_MS\) return;/,
  );
  for (const type of ["wheel", "touchmove", "pointerdown", "keydown"]) {
    assert.match(hookSource, new RegExp(`"${type}"`), `${type} counts as scroll intent`);
  }
});

test("the sheet paints the thumb only for a box that is scrolling", () => {
  const rest = declarationsOf(")::-webkit-scrollbar-thumb");
  assert.ok(rest.some((d) => d.prop === "background-color" && d.value === "transparent"),
    "a git scroll box at rest carries an unpainted thumb");
  const shown = declarationsOf(").is-scrolling::-webkit-scrollbar-thumb");
  assert.deepEqual(
    shown.filter((d) => d.prop === "background-color").map((d) => d.value).slice(0, 3),
    ["var(--git-scrollbar-thumb)", "var(--git-scrollbar-thumb-hover)", "var(--git-scrollbar-thumb-active)"],
    "the reveal, the hover and the press answer with the app's thumb ink",
  );

  // The sheet's bar is `border: 2px solid transparent` with `background-clip: padding-box`.
  // The `background` shorthand resets the clip, the thumb fills the whole box, the gutter
  // steps wider and every row re-flows under the pointer.
  for (const d of [...rest, ...shown]) {
    assert.notEqual(d.prop, "background", `${d.selector} reveals the thumb without resetting background-clip`);
  }
  assert.doesNotMatch(cssSource, /transition:[^;]*scrollbar-color/,
    "a WebKit bug flickers the bar every time scrollbar-color changes");
});

test("scrollbar-color is set only where ::-webkit-scrollbar is not supported", () => {
  // A computed scrollbar-color other than `auto` disables the legacy WebKit pseudo-elements
  // on the same element, and the panel's 8px bar with the section header's plate that spans
  // its gutter is the geometry the Git view is built on. So the standard property belongs to
  // the engine that has no pseudo-elements, and to nowhere else.
  const root = postcss.parse(cssSource);
  const gitRulesWithScrollbarColor = [];
  root.walkRules((rule) => {
    const namesGitBox = rule.selector.split(",").some((sel) => /\.git-[\w-]+/.test(sel));
    const setsColor = (rule.nodes ?? []).some((node) => node.type === "decl" && node.prop === "scrollbar-color");
    if (!namesGitBox || !setsColor) return;
    const at = [];
    for (let parent = rule.parent; parent && parent.type === "atrule"; parent = parent.parent) {
      at.push(`${parent.name} ${parent.params}`.trim());
    }
    gitRulesWithScrollbarColor.push({ selector: rule.selector.replace(/\s+/g, " "), at });
  });
  assert.ok(gitRulesWithScrollbarColor.length >= 2, "the Firefox path declares both states");
  for (const rule of gitRulesWithScrollbarColor) {
    assert.ok(
      rule.at.some((name) => name.startsWith("supports not selector(::-webkit-scrollbar)")),
      `${rule.selector} sets scrollbar-color outside the no-pseudo-element support query: ${rule.at.join(" › ") || "the top level"}`,
    );
  }
});

test("every scroll box the sheet gives the Git view is in the reveal group", () => {
  const root = postcss.parse(cssSource);
  const scrollboxes = new Set();
  root.walkRules((rule) => {
    const isGit = rule.selector.split(",").some((sel) => /^\s*\.git-[\w-]+/.test(sel));
    if (!isGit) return;
    for (const node of rule.nodes ?? []) {
      if (node.type !== "decl" || !/^overflow(-[xy])?$/.test(node.prop)) continue;
      if (!/(auto|scroll|overlay)/.test(node.value)) continue;
      for (const sel of rule.selector.split(",")) {
        const name = sel.trim().split(/\s+/)[0];
        if (/^\.git-[\w-]+$/.test(name)) scrollboxes.add(name);
      }
    }
  });
  assert.ok(scrollboxes.size >= 12, `the sheet names ${scrollboxes.size} git scroll boxes`);
  const reveal = cssSource.slice(cssSource.indexOf("/* The Git view's scroll boxes carry no bar at rest"));
  const group = reveal.slice(0, reveal.indexOf("\n\n"));
  for (const name of scrollboxes) {
    if (SCROLLBOX_EXCLUSIONS.has(name)) continue;
    assert.ok(group.includes(name), `${name} is scrollable, so its thumb reveals while scrolling`);
  }
});
