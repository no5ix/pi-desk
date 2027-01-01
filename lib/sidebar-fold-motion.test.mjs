import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createJiti } from "jiti";

// The sidebar's project fold.
//
// A fold is smooth only when the element's own height changes: the projects and sessions
// below it are laid out in the same column, so a height transition moves them with the
// content, from the first frame. The previous attempt animated `clip-path` and `opacity`
// (with an `interpolate-size` transition of an `auto` height where the browser knew it):
// the rows were clipped, the layout height never changed, and the list below jumped when
// the rows were finally unmounted. These tests pin the height mechanism on both sides.

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const mod = await jiti.import("./sidebar-fold-motion.ts");
const { animateSidebarExpansion, applySidebarFold, projectFoldTransition, SIDEBAR_FOLD_MS, SIDEBAR_FOLD_SETTLE_MS } = mod;

const source = readFileSync(new URL("./sidebar-fold-motion.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const sidebar = readFileSync(new URL("../components/SessionSidebar.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const css = readFileSync(new URL("../app/native-theme.css", import.meta.url), "utf8").replace(/\r\n/g, "\n");

// --- a stand-in for the fold element, sufficient for applySidebarFold ---------------

const savedWindow = globalThis.window;
const savedComputedStyle = globalThis.getComputedStyle;
const savedRaf = globalThis.requestAnimationFrame;

function fakeFold({ contentHeight = 320, currentHeight = 320, fold = "opening" } = {}) {
  const listeners = new Map();
  return {
    // React writes the `data-fold` prop onto dataset; the module reads it and removes it
    // when an opening fold settles, so the stand-in models both sides.
    dataset: { fold },
    style: {},
    removeAttribute(name) {
      const key = name.replace(/^data-/, "").replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
      delete this.dataset[key];
    },
    offsetHeight: currentHeight,
    scrollHeight: contentHeight,
    events: [],
    addEventListener(type, handler) {
      listeners.set(type, handler);
    },
    removeEventListener(type, handler) {
      if (listeners.get(type) === handler) listeners.delete(type);
    },
    listenerCount(type) {
      return listeners.has(type) ? 1 : 0;
    },
    emit(type, event) {
      const handler = listeners.get(type);
      if (handler) handler({ target: this, type, propertyName: "height", ...event });
    },
  };
}

function environment({ reducedMotion = false } = {}) {
  globalThis.window = { matchMedia: () => ({ matches: reducedMotion }) };
  globalThis.getComputedStyle = () => ({ paddingBottom: "4px" });
  const frames = [];
  globalThis.requestAnimationFrame = (callback) => {
    frames.push(callback);
    return frames.length;
  };
  return {
    /** Runs the queued animation frames: this is where the end state is set. */
    flush() {
      const pending = frames.splice(0, frames.length);
      for (const frame of pending) frame();
    },
  };
}

test.afterEach(() => {
  if (savedWindow === undefined) delete globalThis.window;
  else globalThis.window = savedWindow;
  if (savedComputedStyle === undefined) delete globalThis.getComputedStyle;
  else globalThis.getComputedStyle = savedComputedStyle;
  if (savedRaf === undefined) delete globalThis.requestAnimationFrame;
  else globalThis.requestAnimationFrame = savedRaf;
});

// --- the collapse bookkeeping -------------------------------------------------------

test("the fold's numbers are one step on both sides", () => {
  assert.equal(SIDEBAR_FOLD_MS, 240, "240ms: the user asked for 200-300ms of visible movement");
  assert.ok(SIDEBAR_FOLD_SETTLE_MS > SIDEBAR_FOLD_MS, "the safety net outlives the transition");
  assert.match(css, /--dur-fold: 240ms;/);
  assert.match(css, /--ease-fold: cubic-bezier\(0\.32, 0\.72, 0, 1\);/, "eases out like the native sidebar");
});

test("a closing root stays mounted, and an opening root is recognised as a user action", () => {
  // The hook is a React hook, so its rules are pinned at the source: which roots stay
  // mounted, and the rule that a list that mounted open is not an expansion.
  assert.match(source, /if \(fold\.from !== collapsed\) \{\n\s*setFold\(projectFoldTransition\(fold\.from, collapsed, fold\.closing\)\);\n\s*\}/,
    "both directions are answered during render, in one step. An effect-computed answer lands a frame late, and that frame is the reported jitter: the rows paint unmounted, the closing set arrives, the rows mount at full height and the project collapses a second time");
  assert.match(source, /const \{ closing, opening \} = fold;/,
    "the render-phase answer is what the committed render (and the element's ref) reads");
  assert.match(source, /const timer = setTimeout\(\(\) => \{[\s\S]*?for \(const root of roots\) next\.delete\(root\);[\s\S]*?\}, safetyMs\);/,
    "a transition that never reports (a hidden tab) must not pin the rows forever");
  assert.match(source, /\}, \[closing, safetyMs\]\);/,
    "every closing root owns a safety net: keyed to the collapsed set, one project's click cancelled the previous project's");
  assert.match(source, /const settle = useCallback\(\(root: string\) => \{\n\s*setFold\(\(prev\) => \{\n\s*if \(!prev\.closing\.has\(root\)\) return prev;/,
    "the height transition, not the timer, is what normally unmounts the rows");
  assert.match(source, /if \(!options\.closed && !options\.animateOpen\) \{\n[\s\S]*?element\.dataset\.foldApplied = "opening";\n\s*element\.removeAttribute\("data-fold"\);\n\s*return;\n\s*\}/,
    "a project list that mounted open (a page load, a project added) does not play, and is remembered as settled open: the old delete made the next render of the open box replay the opening (the show-more collapse flash)");
});

test("a collapse keeps its rows mounted in the same answer that closed it", () => {
  const open = new Set();
  const closed = new Set(["/repo/a"]);

  const collapse = projectFoldTransition(open, closed, new Set());
  assert.deepEqual([...collapse.closing], ["/repo/a"],
    "the root is mounted by the very render that collapsed it — there is no commit, and no paint, without its rows");
  assert.equal(collapse.opening.size, 0, "a collapse opens nothing");
  assert.equal(collapse.from, closed, "the answer remembers the set it was computed from");

  const expand = projectFoldTransition(closed, open, new Set());
  assert.deepEqual([...expand.opening], ["/repo/a"], "the expansion is a user action, so it plays");
  assert.equal(expand.closing.size, 0, "an open project keeps nothing mounted once its fold has settled");

  const reversal = projectFoldTransition(closed, open, new Set(["/repo/a"]));
  assert.deepEqual([...reversal.opening], ["/repo/a"], "a click undone mid-fold is an expansion too");
  assert.deepEqual([...reversal.closing], ["/repo/a"],
    "its rows stay mounted: only the height transition's end (or the safety timer) takes a closing root away");
});

test("a fold in flight survives the project next to it moving", () => {
  const first = projectFoldTransition(new Set(), new Set(["/a"]), new Set());
  const second = projectFoldTransition(new Set(["/a"]), new Set(["/a", "/b"]), first.closing);
  assert.deepEqual([...second.closing].sort(), ["/a", "/b"], "a and b both keep their rows while they shrink");
  assert.equal(second.opening.size, 0, "/a stayed closed: it is not an expansion");

  const third = projectFoldTransition(second.from, second.from, second.closing);
  assert.deepEqual([...third.closing].sort(), ["/a", "/b"], "an unchanged set changes nothing");
});

// --- the element animation ----------------------------------------------------------

test("closing sets a numeric height the browser can interpolate, then zero", () => {
  const frames = environment();
  const element = fakeFold({ currentHeight: 320, contentHeight: 320 });
  let settled = 0;
  applySidebarFold(element, { closed: true, animateOpen: false, onSettled: () => { settled += 1; } });
  assert.equal(element.style.height, "320px", "the start state is laid out before the end state is set");
  assert.equal(element.style.paddingBottom, "4px");
  assert.equal(settled, 0, "the rows are still mounted while it shrinks");
  frames.flush();
  assert.equal(element.style.height, "0px", "the layout height itself animates to zero");
  assert.equal(element.style.paddingBottom, "0px", "the resting padding is part of the movement, not a snap after it");
  element.emit("transitionend");
  assert.equal(settled, 1, "the caller unmounts the rows when the height arrives");
  assert.equal(element.listenerCount("transitionend"), 0, "the listener goes with the transition");
});

test("opening runs the same transition upward and hands the height back to the layout", () => {
  const frames = environment();
  const element = fakeFold({ currentHeight: 320, contentHeight: 320 });
  applySidebarFold(element, { closed: false, animateOpen: true, onSettled: () => { throw new Error("an opening fold has nothing to unmount"); } });
  assert.equal(element.style.height, "0px", "it starts closed");
  frames.flush();
  assert.equal(element.style.height, "320px", "to the measured content height");
  element.emit("transitionend");
  assert.equal(element.style.height, "", "back to an auto height, so a session added later is not trapped");
  assert.equal(element.dataset.fold, undefined, "the animation state does not linger on the element");
  assert.equal(element.dataset.foldApplied, "opening",
    "a settled-open box keeps the marker: every later render re-runs the inline ref, and a cleared marker replays the opening — the box collapses to 0px and pops open with no transition (the reported \"Show 5 more expands with no animation\"). The re-open of a fold box is a NEW element, so the marker never blocks a real fold");
});

test("a settled-open box does not replay its opening when a later render re-runs the ref", () => {
  const frames = environment();
  const element = fakeFold({ currentHeight: 320, contentHeight: 320 });
  delete element.dataset.fold; // at rest: the opening's finish removed the attribute
  applySidebarFold(element, { closed: false, animateOpen: false, onSettled: () => { throw new Error("a restored-open box has nothing to unmount"); } });
  assert.equal(element.style.height, undefined, "a box that mounted open does not play");
  assert.equal(element.dataset.foldApplied, "opening", "and is remembered as settled open");
  // The "Show 5 more" render: the inline ref runs again, the box is open and settled.
  applySidebarFold(element, { closed: false, animateOpen: true, onSettled: () => { throw new Error("an open box has nothing to unmount"); } });
  assert.equal(element.style.height, undefined,
    "the open box does not collapse to 0px to replay the opening: that flash steals the height the show-more grow is about to animate (measured in Chromium: offsetHeight 351 → 0 → 511 with transition all 0s)");
  // A close on the same element still animates: the marker reads "opening", the want is "closing".
  applySidebarFold(element, { closed: true, animateOpen: false, onSettled: () => { element.settled = true; } });
  assert.equal(element.style.height, "320px", "the next close animates from the height it has");
  frames.flush();
  element.emit("transitionend");
  assert.equal(element.settled, true, "and unmounts its rows as before");
  assert.equal(element.dataset.foldApplied, undefined, "a closing settle clears the marker: that element is on its way out");
});

test("a project section can close, reopen, and close again", () => {
  const frames = environment();
  const element = fakeFold({ currentHeight: 320, contentHeight: 320 });
  const close = () => applySidebarFold(element, { closed: true, animateOpen: false, onSettled: () => {} });
  const open = () => applySidebarFold(element, { closed: false, animateOpen: true, onSettled: () => {} });

  close();
  frames.flush();
  element.emit("transitionend");
  assert.equal(element.dataset.foldApplied, undefined);

  element.dataset.fold = "opening";
  open();
  frames.flush();
  element.emit("transitionend");
  assert.equal(element.dataset.foldApplied, "opening",
    "settled open stays remembered — a later render of this box is not a replay of the opening");

  element.dataset.fold = "closing";
  close();
  frames.flush();
  assert.equal(element.style.height, "0px", "the second close starts a fresh transition");
  element.emit("transitionend");
});

test("a rapid click replaces the transition instead of finishing it in the old direction", () => {
  const frames = environment();
  const element = fakeFold({ currentHeight: 320, contentHeight: 320 });
  applySidebarFold(element, { closed: false, animateOpen: true, onSettled: () => {} });
  frames.flush();
  assert.equal(element.style.height, "320px");
  // The user clicks closed halfway through, before any transitionend: React writes
  // `data-fold="closing"` and the ref runs. The height animates from where it is now, and
  // the opening transition's finisher must not run afterwards.
  element.dataset.fold = "closing";
  applySidebarFold(element, { closed: true, animateOpen: false, onSettled: () => { element.settled = true; } });
  assert.equal(element.style.height, "320px", "the new transition starts from the height reached");
  frames.flush();
  assert.equal(element.style.height, "0px");
  element.emit("transitionend");
  assert.equal(element.settled, true, "the closing transition's own finisher ran");
  assert.equal(element.style.height, "0px", "the opening finisher did not clear the height behind it");
  assert.equal(element.dataset.fold, "closing", "a closing fold keeps its state until it unmounts");
  assert.equal(element.dataset.foldApplied, undefined, "settling clears the marker for the next cycle");
});

test("calling it on every render does not restart the animation", () => {
  const frames = environment();
  const element = fakeFold();
  const calls = [];
  const onSettled = () => calls.push("settled");
  applySidebarFold(element, { closed: true, animateOpen: false, onSettled });
  const heightAfterFirst = element.style.height;
  applySidebarFold(element, { closed: true, animateOpen: false, onSettled });
  applySidebarFold(element, { closed: true, animateOpen: false, onSettled });
  assert.equal(element.style.height, heightAfterFirst, "the element remembers the state it was put into");
  frames.flush();
  element.emit("transitionend");
  assert.deepEqual(calls, ["settled"], "one transition, one settle");
});

test("reduced motion jumps to the end state and releases the rows at once", () => {
  const frames = environment({ reducedMotion: true });
  const element = fakeFold();
  let settled = 0;
  applySidebarFold(element, { closed: true, animateOpen: false, onSettled: () => { settled += 1; } });
  assert.equal(element.style.height, undefined, "no height animation is started");
  assert.equal(settled, 1);
  frames.flush();
});

// --- the CSS and the sidebar wiring -------------------------------------------------

test("the CSS transitions the height, and nothing paints-only", () => {
  const foldRules = css.match(/\.sidebar-project-tree-children\[data-fold="opening"\],[\s\S]*?\.sidebar-projects-section-body\[data-fold="closing"\] \{[\s\S]*?\n\}/);
  assert.ok(foldRules, "one rule for both directions, the section bodies included");
  assert.match(foldRules[0], /overflow: hidden;/, "the content is clipped by the shrinking box, not by clip-path");
  assert.match(foldRules[0], /transition:\s*\n?\s*height var\(--dur-fold\) var\(--ease-fold\),/);
  assert.match(foldRules[0], /padding-bottom var\(--dur-fold\) var\(--ease-fold\),/);
  assert.match(foldRules[0], /opacity var\(--dur-fold\) var\(--ease-fold\);/);
  assert.match(css, /\.sidebar-project-tree-children\[data-fold="closing"\],[\s\S]*?\.sidebar-projects-section-body\[data-fold="closing"\] \{\n\s*pointer-events: none;\n\}/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\n\s*\/\* The module jumps to the end state[\s\S]*?\n\s*\.sidebar-project-tree-children\[data-fold\],[\s\S]*?\.sidebar-projects-section-body\[data-fold\] \{ transition: none; \}/);
  assert.ok(!/sidebar-project-fold-open|sidebar-project-fold-close/.test(css), "no keyframes left behind: they were the paint-only animation");
  const projectTreeCss = css.slice(
    css.indexOf('.sidebar-project-tree-children[data-fold="opening"],'),
    css.indexOf(".project-picker-modal-overlay"),
  );
  assert.ok(projectTreeCss.length > 0, "the project tree rules are in the fork sheet");
  assert.match(css, /\.sidebar-projects-section-body \{\n\s*display: flex;\n\s*flex-direction: column;\n\s*min-width: 0;\n\}/,
    "the section's fold box is a BFC, like the group's children box: the height locked for the transition (scrollHeight) must equal the box's height at rest — a block box lets a child margin collapse through its edge, the release shrinks the box by that margin, and the row under the box snaps once (the Chats flash)");
  assert.match(css, /\.sidebar-project-tree \{[\s\S]*?overflow-anchor: none;/,
    "the tree's scroll container opts out of scroll anchoring: while a fold box animates its height, WebKit's anchoring compensates scrollTop so the visible rows pin to the viewport for the animation — the row under the box reads as sticky for a moment, then flashes when the compensation releases");
  assert.match(css, /\.sidebar-project-tree > \.sidebar-chats-header \{\n\s*position: static;\n\s*z-index: auto;\n\s*background: var\(--canvas-background\);\n\s*margin-top: 4px;\n\s*height: 38px;\n\s*padding-bottom: 12px;\n\}/,
    "the Chats header stays in normal document flow after Projects and is not pinned to the tree bottom");
  assert.ok(!/@supports \(interpolate-size|interpolate-size:/.test(projectTreeCss),
    "no @supports (interpolate-size) path for the project fold: an `auto` height is not animatable on every Safari, and pixels are");
});

test("the sidebar drives the fold from the element, keeps the keyboard walk clean, and leaves Chats as it was", () => {
  assert.match(sidebar, /import \{[^}]*applySidebarFold[^}]*useProjectFold[^}]*\} from "@\/lib\/sidebar-fold-motion";/);
  assert.match(sidebar, /const projectFold = useProjectFold\(collapsedProjects\);/, "one hook for the whole loop");
  assert.match(sidebar, /isFoldClosing=\{projectFold\.closing\.has\(group\.projectRoot\)\}/);
  assert.match(sidebar, /\{!isCollapsed \|\| isFoldClosing \? \(/,
    "a closing fold keeps its rows mounted, and only while it shrinks");
  assert.match(sidebar, /data-fold=\{isCollapsed \? "closing" : "opening"\}/);
  assert.match(sidebar, /ref=\{\(element\) => \{\n\s*childrenBoxRef\.current = element;\n\s*if \(!element\) return;\n\s*applySidebarFold\(element, \{\n\s*closed: isCollapsed,\n\s*animateOpen: isFoldOpening,\n\s*onSettled: \(\) => onFoldSettled\(group\.projectRoot\),/,
    "the animation is applied to the element in the ref, so a rapid click starts from the current height");
  assert.match(sidebar, /\.filter\(\(row\) => !row\.closest\("\[data-fold=\\"closing\\"\]"\)\);/,
    "the row walk never focuses a row that is shrinking away");
  assert.match(sidebar, /className="sidebar-project-tree-children sidebar-chats-list"\s+data-fold=\{chatsFolded \? "closing" : "opening"\}/,
    "the Chats body is a fold box: conditional render, and the measured-height transition while it moves");
});

// --- the show-more grow (animateSidebarExpansion) ---------------------------------

test("a show-more grow locks the height the box had, then opens to the height it reaches", () => {
  const element = fakeFold({ contentHeight: 520, currentHeight: 200 });
  const env = environment();
  animateSidebarExpansion(element, 200);
  assert.equal(element.dataset.expanding, "true",
    "the growth arms its own height transition: a box at rest has no [data-fold] (applySidebarFold removes it when the fold settles), and a locked pixel height without a transition is a jump, not an animation");
  assert.equal(element.style.height, "200px",
    "the box starts at the height it had, so the new rows land clipped and the rows below do not jump");
  env.flush();
  assert.equal(element.style.height, "520px",
    "the end height is the height it reaches — a numeric pair the browser interpolates, like the fold's");
  element.emit("transitionend");
  assert.equal(element.style.height, "",
    "the height goes back to the layout, so rows added later are not trapped in the animation");
  assert.equal(element.dataset.expanding, undefined,
    "the hook goes with the animation: the box is not left clipping its content");
});

test("a show-more grow skipped by the browser is released by the safety net, hook included", () => {
  const element = fakeFold({ contentHeight: 520, currentHeight: 200 });
  const env = environment();
  animateSidebarExpansion(element, 200);
  env.flush();
  assert.equal(element.style.height, "520px");
  // No transitionend: a transition the browser skipped fires none. The module's
  // net (SIDEBAR_FOLD_SETTLE_MS) releases the locked height and the CSS hook,
  // so the list grows freely from here on and never keeps overflow: hidden.
  const released = new Promise((resolve) => setTimeout(resolve, SIDEBAR_FOLD_SETTLE_MS + 30));
  return released.then(() => {
    assert.equal(element.style.height, "");
    assert.equal(element.dataset.expanding, undefined);
  });
});

test("a show-more grow stays out of reduced motion, a fold in flight, and a shrink", () => {
  const reduced = fakeFold({ contentHeight: 520, currentHeight: 200 });
  environment({ reducedMotion: true });
  animateSidebarExpansion(reduced, 200);
  assert.equal(reduced.style.height, undefined, "reduced motion: the rows land at once and the box keeps flowing");
  assert.equal(reduced.dataset.expanding, undefined, "and no CSS hook behind them");

  const folding = fakeFold({ contentHeight: 520, currentHeight: 200 });
  environment();
  folding.style.height = "140px";
  animateSidebarExpansion(folding, 200);
  assert.equal(folding.style.height, "140px",
    "applySidebarFold owns the height while a fold moves: the growth never fights it");

  const shrink = fakeFold({ contentHeight: 100, currentHeight: 200 });
  environment();
  animateSidebarExpansion(shrink, 200);
  assert.equal(shrink.style.height, undefined, "hiding rows is not an expansion: no locked height to release");
});

test("the sidebar folds its two sections and grows its show-more rows on the same engine", () => {
  assert.match(sidebar, /className="sidebar-projects-section-body"\s+data-fold=\{projectsSectionFolded \? "closing" : "opening"\}/,
    "the Projects rows and the archived section sit in ONE fold box");
  assert.match(sidebar, /const projectsBodyMounted = !projectsSectionFolded\s*\|\| \(sectionGestureRef\.current && projectsSectionFold\.closing\.has\("projects"\)\);/);
  assert.match(sidebar, /const chatsBodyMounted = !chatsFolded\s*\|\| \(sectionGestureRef\.current && chatsSectionFold\.closing\.has\("chats"\)\);/);
  assert.match(sidebar, /const setChatsFolded = \(folded: boolean\) => \{\s*sectionGestureRef\.current = true;/,
    "a restore (the stored fold landing after hydration) is not a gesture: only a header click arms the transition");
  assert.match(sidebar, /animateOpen: sectionGestureRef\.current && projectsSectionFold\.opening\.has\("projects"\)/);
  assert.match(sidebar, /growFromRef\.current = childrenBoxRef\.current\?\.offsetHeight \?\? null;\s*onRequestMoreSessions\(group\.projectRoot\);/,
    "the project list measures its height BEFORE the rows arrive, then the layout effect grows the box");
  assert.match(sidebar, /chatsGrowFromRef\.current = chatsListRef\.current\?\.offsetHeight \?\? null;\s*setChatSessionPages\(\(pages\) => pages \+ 1\);/);
  assert.match(sidebar, /if \(childrenBoxRef\.current\) animateSidebarExpansion\(childrenBoxRef\.current, from\);/);
});

test("the CSS carries a height transition for the show-more growth itself", () => {
  // The fold's transition rides on [data-fold], and applySidebarFold removes
  // that attribute once a fold settles — an open box has no height transition
  // at rest. "Show N more" arms [data-expanding] (animateSidebarExpansion) for
  // the growth; the sheet must give that hook the fold's exact curve, or the
  // locked pixel height jumps to the new rows in one frame (the reported
  // "Show 5 more expands with no animation").
  assert.match(source, /element\.dataset\.expanding = "true";/,
    "the module arms the hook before the first height change");
  const growRules = css.match(/\.sidebar-project-tree-children\[data-expanding\],[\s\S]*?\.sidebar-family-children\[data-expanding\] \{[\s\S]*?\n\}/);
  assert.ok(growRules, "one rule for the growth, the family children box included");
  assert.match(growRules[0], /overflow: hidden;/, "the arriving rows are clipped by the growing box, like the fold's");
  assert.match(growRules[0], /height var\(--dur-fold\) var\(--ease-fold\),/, "the same measured-height curve as the fold");
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\n[^}]*?\.sidebar-project-tree-children\[data-expanding\],[\s\S]*?\.sidebar-family-children\[data-expanding\] \{ transition: none; \}/,
    "reduced motion: no growth transition");
});
// --- the opening fold follows content that grows while it opens --------------------

test("an opening fold retargets to the height the content reaches mid-flight", () => {
  // The Projects section measures its height at the click frame. A project whose
  // sessions were still animating when the section folded lands taller than that
  // measurement; with a fixed height those rows are clipped and appear in one jump
  // when the height is released — the two-phase expansion. The growth follower
  // retargets the transition instead. The fake environment has no ResizeObserver,
  // so the real browser behaviour is pinned by e2e/sidebar-section-expand.mjs;
  // here the numbers, the observer wiring and the release are pinned.
  const frames = environment();
  const observers = [];
  class FakeResizeObserver {
    constructor(callback) { this.callback = callback; this.targets = []; observers.push(this); }
    observe(target) { this.targets.push(target); }
    disconnect() { this.targets = []; }
  }
  globalThis.ResizeObserver = FakeResizeObserver;
  try {
    const element = fakeFold({ contentHeight: 320, currentHeight: 320 });
    element.children = [{}, {}];
    applySidebarFold(element, { closed: false, animateOpen: true, onSettled: () => { throw new Error("an opening fold has nothing to unmount"); } });
    assert.equal(observers.length, 1, "the opening installs one growth observer");
    assert.ok(observers[0].targets.includes(element), "it watches the box itself");
    assert.equal(observers[0].targets.length, 3, "and every direct child, whose box carries any deeper growth");
    frames.flush();
    assert.equal(element.style.height, "320px");
    // The content grows past the measured end (a project's sessions land late).
    element.scrollHeight = 520;
    observers[0].callback();
    assert.equal(element.style.height, "520px", "the transition follows the content, not the stale measurement");
    element.scrollHeight = 521;
    observers[0].callback();
    assert.equal(element.style.height, "520px", "sub-pixel drift does not restart the transition");
    element.scrollHeight = 480;
    observers[0].callback();
    assert.equal(element.style.height, "520px", "a shrink is measurement noise: retargeting down restarts the transition, stalls the box short of the content, and releases with a jump (measured in Chromium on e2e/sidebar-fold.mjs)");
    element.emit("transitionend");
    assert.equal(element.style.height, "", "the release to auto has nothing left to snap: the height it releases to is the height it shows");
    assert.equal(observers[0].targets.length, 0, "the observer is released with the transition");
  } finally {
    delete globalThis.ResizeObserver;
  }
});

test("the growth follower does not run on a closing fold, and is wired for a real browser", () => {
  assert.match(source, /if \(!options\.closed && typeof ResizeObserver === "function"\) \{/,
    "a closing fold animates to zero: content growth under it is irrelevant, and it owns no observer");
  assert.match(source, /const target = element\.scrollHeight;[\s\S]*?element\.style\.height = \`\$\{target\}px\`;/,
    "the retarget is the same measured-pixel height the transition was built from");
  assert.match(source, /growth = new MutationObserver\(\(\) => observeChildren\(\)\);/,
    "rows that mount mid-flight get observed too");
});

test("the tree keeps one row width while folds run, and the Chats band covers the strip under it", () => {
  assert.match(css, /\.sidebar-project-tree \{[\s\S]*?scrollbar-gutter: stable;/,
    "the scroller's scrollbar reserves its gutter: rows do not re-wrap when a fold makes the tree scrollable, so a fold's measured height matches the content it animates to");
  assert.match(css, /\.sidebar-project-tree > \.sidebar-chats-header \{[\s\S]*?height: 38px;\s*padding-bottom: 12px;\s*\}/,
    "the sticky Chats band is 12px taller than the label row, covering the scroller's 12px bottom padding: a project row sliding under it is covered whole, and never paints below the Chats row");
});

test("the Chats area follows Projects in normal document flow", () => {
  assert.match(css, /\.sidebar-project-tree > \* \{\s*flex-shrink: 0;\s*\}/,
    "the tree's direct children keep their measured heights: the scroll container must not squash them,\n    and the auto margin below gets a clean bottom edge (e2e/sidebar-sticky-chats.mjs ?short=1)");
});


