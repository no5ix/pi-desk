import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import postcss from "postcss";

/**
 * The app has ONE overlay scrollbar: the file list's.
 *
 * The user asked for one behaviour in five places — no bar at rest, the thumb only while a
 * box moves, and it fades a beat after the last scroll — first for the sidebar's lists, the
 * file tree and the Artifacts list, then for every scroll box of the Git view, then for the
 * conversation's own scrollport. That is three moving parts, and a screenshot of one list
 * proves only that list:
 *
 *  1. `hooks/useOverlayScrollbar.ts` toggles `is-scrolling` on the box that scrolled — from
 *     the box's own `onScroll`, or from one capture-phase listener on a root above a whole
 *     subtree (a `scroll` event never bubbles, so a bubbling root listener sees none of the
 *     dozen git boxes, and the conversation's scrollport *is* its own root);
 *  2. `components/GitPanel.tsx` and `components/ChatWindow.tsx` hand that hook their root;
 *  3. `app/native-theme.css` paints the thumb for `.is-scrolling` and nothing at rest, in
 *     one `:is()` group, and never widens the bar to do it.
 *
 * A scroll container added later is the case this file is written for: the sheet's group
 * covers it, so the CSS check below enumerates every class the sheet makes scrollable and
 * fails on one the reveal rule does not name.
 */
const hookSource = readFileSync(new URL("./useOverlayScrollbar.ts", import.meta.url), "utf8");
const panelSource = readFileSync(new URL("../components/GitPanel.tsx", import.meta.url), "utf8");
const chatSource = readFileSync(new URL("../components/ChatWindow.tsx", import.meta.url), "utf8");
const cssSource = readFileSync(new URL("../app/native-theme.css", import.meta.url), "utf8");

/**
 * Scroll boxes the reveal group does not name, with the reason.
 *
 * The conflicts sheet is the only one: `ConflictDialog` and `PushDialog` are exported from
 * `components/git/dialogs/GitDialogs.tsx` and mounted by nothing today, so their scroll boxes
 * are on screen for no reader. When a dialog starts mounting them, drop the names here.
 */
const SCROLLBOX_EXCLUSIONS = new Set([".git-conflict-list", ".git-conflict-content"]);

/** Every selector in the sheet's shared overlay group, with its declarations. */
function overlayGroupRules() {
  const root = postcss.parse(cssSource);
  const rules = [];
  root.walkRules((rule) => {
    if (!/:is\(\.file-tree-scroll/.test(rule.selector)) return;
    rules.push({ selector: rule.selector.replace(/\s+/g, " "), nodes: rule.nodes ?? [] });
  });
  return rules;
}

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

test("the hook is the one implementation of the reveal and the fade", () => {
  assert.match(hookSource, /export const OVERLAY_SCROLLBAR_CLASS = "is-scrolling";/,
    "the class the sheet paints is the class the hook sets");
  assert.match(hookSource, /export const OVERLAY_SCROLL_HIDE_MS = 800;/,
    "one beat for every box, so a list cannot fade faster than another");
  assert.match(hookSource, /element\.classList\.add\(OVERLAY_SCROLLBAR_CLASS\)/);
  assert.match(hookSource, /element\.classList\.remove\(OVERLAY_SCROLLBAR_CLASS\)/,
    "the thumb fades again: a class that sticks is a permanent bar by another name");
  assert.match(hookSource, /timers\.current\.set\(\s*element,\s*setTimeout/,
    "one hide timer per box, so scrolling the log does not clear the tree's thumb");
});

test("one capture-phase listener on a root reveals every box under it, the root included", () => {
  // `scroll` does not bubble: a bubbling listener on the root would hear the root's own
  // scrolling and nothing from the tree, the log, the commit page, the dialogs.
  assert.match(
    hookSource,
    /root\.addEventListener\("scroll", onScroll, \{ capture: true, passive: true \}\)/,
    "the root listens to its descendants' scroll events in the capture phase",
  );
  assert.match(hookSource, /root\?\.removeEventListener\("scroll", onScroll, \{ capture: true \}\)/,
    "and the same listener shape is removed on unmount");
  const onScroll = hookSource.slice(hookSource.indexOf("const onScroll = (event: Event) => {"));
  assert.match(onScroll.slice(0, onScroll.indexOf("};")), /!root\?\.contains\(target\)/,
    "the target's box is revealed, and `contains` answers true for the root's own scroll — the\n  conversation's scrollport is the root, not a box inside it");
});

test("only the reader's own scrolling reveals a thumb where the app scrolls the box itself", () => {
  // Loading a session, restoring its position, following a streamed reply, and locating a
  // commit all scroll by themselves; revealing the thumb for those flashed a bar down the
  // side of the panel on every load and every token.
  const onScroll = hookSource.slice(hookSource.indexOf("const onScroll = (event: Event) => {"));
  assert.match(
    onScroll.slice(0, onScroll.indexOf("};")),
    /if \(userScrollOnly && !causedByReader\(\)\) return;/,
    "a scroll the component made is not news",
  );
  assert.match(hookSource, /export const USER_SCROLL_INTENT_MS = 800;/,
    "one window, shared by the conversation and the Git view");
  for (const type of ["wheel", "touchmove", "pointerdown", "keydown"]) {
    assert.match(hookSource, new RegExp(`"${type}"`), `${type} counts as scroll intent`);
  }
});

test("the conversation and the Git view hand the hook their own root", () => {
  assert.match(
    panelSource,
    /const panelRef = useRef<HTMLDivElement \| null>\(null\);\n\s*useOverlayScrollbars\(panelRef, \{ userScrollOnly: true \}\);/,
  );
  assert.match(panelSource, /<div className="git-panel" id="git-panel"[^>]*ref=\{panelRef\}/,
    "the ref is on the region that contains the tree, the log, the commit page, the menus and the dialogs");

  assert.match(
    chatSource,
    /useOverlayScrollbars\(scrollContainerRef, \{ userScrollOnly: true \}\);/,
    "the message scrollport is an overlay scrollbar like the file list's, not a second technology",
  );
  assert.doesNotMatch(chatSource, /scrollbar-subtle|useScrollbarVisibility/,
    "upstream's scrollbar-subtle + useScrollbarVisibility was the conversation's old scrollbar;\n  re-adding it is a second appearance and a second fade clock for one app");
  assert.match(chatSource, /className="chat-scroll-container min-w-0 flex-1 overflow-x-hidden overflow-y-scroll pt-4"/,
    "the track stays reserved so the centred column never moves with content");
});

test("the sheet paints the thumb only for a box that is scrolling", () => {
  const group = overlayGroupRules();
  assert.ok(group.length >= 6, `the group carries ${group.length} rules: base, reveal, the bar, the thumb, the reveal, the hover`);

  const base = group.find((rule) => rule.selector.includes("::-webkit-scrollbar-thumb") && !rule.selector.includes(".is-scrolling"));
  assert.ok(base, "the group declares the thumb at rest");
  assert.ok(base.nodes.some((d) => d.prop === "background" && d.value === "transparent"),
    "a scroll box at rest carries an unpainted thumb");

  const shown = group.find((rule) => rule.selector.includes(".is-scrolling::-webkit-scrollbar-thumb") && !rule.selector.includes("hover"));
  assert.ok(shown, "the group declares the revealed thumb");
  assert.ok(shown.nodes.some((d) => d.prop === "background" && d.value.includes("var(--border)")),
    "the reveal answers with the panel's own ink");

  assert.doesNotMatch(cssSource, /transition:[^;]*scrollbar-color/,
    "a WebKit bug flickers the bar every time scrollbar-color changes");
});

test("the standard properties are the technology, and the thumb never widens the bar", () => {
  const group = overlayGroupRules();
  const base = group.find((rule) => !/::|-thumb|is-scrolling/.test(rule.selector.replace(/:is\([^)]*\)/, "")));
  const props = new Set(base.nodes.filter((d) => d.type === "decl").map((d) => d.prop));
  assert.ok(props.has("scrollbar-width") && props.has("scrollbar-color"),
    "the group declares the standard properties, which make the thumb an overlay that takes no layout");
  assert.ok(
    group.some((rule) => rule.selector.includes("::-webkit-scrollbar") && !rule.selector.includes("thumb")
      && rule.nodes.some((d) => d.prop === "width" && d.value === "7px")),
    "the 7px bar is the fallback for an engine with no standard property, at the group's width",
  );

  // The Git block paints its thumb with `background-color` only: the global
  // `::-webkit-scrollbar-thumb` carries `border: 2px solid transparent` with
  // `background-clip: padding-box`, and the `background` shorthand resets the clip, so the
  // thumb fills the box, the gutter steps wider and the rows re-flow under the pointer.
  for (const d of declarationsOf("--git-scrollbar-thumb")) {
    assert.notEqual(d.prop, "background", `${d.selector} reveals the thumb without resetting background-clip`);
  }
});

test("every scroll box the sheet gives the Git view, and the conversation, is in the reveal group", () => {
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

  const groupStart = cssSource.indexOf("/* The app's overlay scrollbar");
  const groupSource = cssSource.slice(groupStart, cssSource.indexOf("scrollbar-width: thin;", groupStart));
  assert.ok(groupSource.includes(".chat-scroll-container"),
    "the conversation's scrollport is in the same group: the same appearance and the same fade");
  for (const name of scrollboxes) {
    if (SCROLLBOX_EXCLUSIONS.has(name)) continue;
    assert.ok(groupSource.includes(name), `${name} is scrollable, so its thumb reveals while scrolling`);
  }
});
