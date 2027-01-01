import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createJiti } from "jiti";

// The File List column's slide (lib/panel-fold-motion.ts).
//
// The column is kept mounted between toggles (the tree keeps its listing —
// components/panel-keepalive.test.mjs), and `hidden` = `display: none` flips in one
// frame: no transition runs on a display change. The engine owns the phases around
// the toggle and measures the width in pixels, 0 → the resizer's `--file-tree-width`
// and back, on the same discipline as the sidebar fold. These tests pin the
// numbers, the phase contract (transitionend, not a timer, moves the phase), the
// mid-flight reversal, and the CSS contract.

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const mod = await jiti.import("./panel-fold-motion.ts");
const { applyPanelWidthFold, PANEL_FOLD_MS, PANEL_FOLD_SETTLE_MS } = mod;

const source = readFileSync(new URL("./panel-fold-motion.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const css = readFileSync(new URL("../app/native-theme.css", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const appShell = readFileSync(new URL("../components/AppShell.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");

const savedWindow = globalThis.window;
const savedComputedStyle = globalThis.getComputedStyle;
const savedRaf = globalThis.requestAnimationFrame;

function fakePanel({ restWidth = "300px", currentWidth = 0 } = {}) {
  const listeners = new Map();
  return {
    dataset: {},
    style: {},
    offsetWidth: currentWidth,
    rect: { width: currentWidth },
    getBoundingClientRect() {
      return { width: this.rect.width, height: 400, top: 0, left: 0, bottom: 400, right: this.rect.width };
    },
    removeAttribute(name) {
      const key = name.replace(/^data-/, "").replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
      delete this.dataset[key];
    },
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
    emit(type, event = {}) {
      const handler = listeners.get(type);
      if (handler) handler({ target: this, type, propertyName: "width", ...event });
    },
  };
}

function environment({ reducedMotion = false } = {}) {
  globalThis.window = { matchMedia: () => ({ matches: reducedMotion }) };
  globalThis.getComputedStyle = () => ({
    getPropertyValue: (name) => (name === "--file-tree-width" ? restStore.value : ""),
  });
  const frames = [];
  globalThis.requestAnimationFrame = (callback) => {
    frames.push(callback);
    return frames.length;
  };
  return {
    flush() {
      const pending = frames.splice(0, frames.length);
      for (const frame of pending) frame();
    },
  };
}

const restStore = { value: "300px" };

test.afterEach(() => {
  if (savedWindow === undefined) delete globalThis.window;
  else globalThis.window = savedWindow;
  if (savedComputedStyle === undefined) delete globalThis.getComputedStyle;
  else globalThis.getComputedStyle = savedComputedStyle;
  if (savedRaf === undefined) delete globalThis.requestAnimationFrame;
  else globalThis.requestAnimationFrame = savedRaf;
});

test("the panel fold rides the fold curve, like every other fold in the app", () => {
  assert.equal(PANEL_FOLD_MS, 240, "200-300ms of visible movement, as the sidebar fold");
  assert.ok(PANEL_FOLD_SETTLE_MS > PANEL_FOLD_MS, "the safety net outlives the transition");
});

test("opening slides 0 to the resizer's width and hands the width back to the layout", () => {
  const frames = environment();
  restStore.value = "320px";
  const element = fakePanel({ currentWidth: 0 }); // `hidden` reports 0
  let settled = 0;
  applyPanelWidthFold(element, { closed: false, animateOpen: true, onSettled: () => { settled += 1; } });
  assert.equal(element.style.width, "0px", "the start state is laid out before the end state is set");
  assert.equal(settled, 0, "the phase moves when the transition lands, not at the click");
  frames.flush();
  assert.equal(element.style.width, "320px", "the width animates to the resizer's number, in pixels");
  assert.equal(element.style.minWidth, "320px", "min-width follows, or the flex floor pins the plate open");
  element.emit("transitionend");
  assert.equal(element.style.width, "", "back to the layout's width, so a resize is not trapped in the animation");
  assert.equal(element.style.flexBasis, "", "the temporary flex basis is released after opening");
  assert.equal(element.dataset.fold, undefined, "the animation state does not linger on the element");
  assert.equal(element.dataset.foldApplied, undefined, "settling clears the marker so later toggles can animate");
  assert.equal(settled, 1, "the phase lands on transitionend");
  assert.equal(element.listenerCount("transitionend"), 0, "the listener goes with the transition");
});

test("closing slides the live width to zero and settles the phase for the hide", () => {
  const frames = environment();
  restStore.value = "300px";
  const element = fakePanel({ currentWidth: 300 });
  let settled = 0;
  applyPanelWidthFold(element, { closed: true, animateOpen: false, onSettled: () => { settled += 1; } });
  assert.equal(element.style.width, "300px", "it starts from the width it has, not from the CSS value");
  assert.equal(settled, 0, "the column is still mounted (and visible) while it shrinks");
  frames.flush();
  assert.equal(element.style.width, "0px", "to zero, so the panel body slides in behind it");
  element.emit("transitionend");
  assert.equal(settled, 1, "the caller takes the element back to `hidden` when the width arrives");
  assert.equal(element.style.width, "0px", "the settle pins the zero for the frame before `hidden` commits");
  assert.equal(element.style.minWidth, "0px", "the minimum width cannot reopen the panel during the hand-off");
  assert.equal(element.style.flexBasis, "0px", "the base flex-basis cannot flash the full panel before `hidden` commits");
});


test("the file-list panel can close, reopen, and close again", () => {
  const frames = environment();
  restStore.value = "300px";
  const element = fakePanel({ currentWidth: 300 });
  const close = () => applyPanelWidthFold(element, { closed: true, animateOpen: false, onSettled: () => {} });
  const open = () => applyPanelWidthFold(element, { closed: false, animateOpen: true, onSettled: () => {} });

  close();
  frames.flush();
  element.emit("transitionend");
  assert.equal(element.dataset.foldApplied, undefined);

  element.rect.width = 0;
  element.style.flexBasis = "0px";
  element.dataset.fold = "opening";
  open();
  assert.equal(element.style.flexBasis, "auto", "reopening releases the closed flex-basis before measuring");
  frames.flush();
  element.emit("transitionend");
  assert.equal(element.dataset.foldApplied, undefined);

  element.rect.width = 300;
  element.dataset.fold = "closing";
  close();
  assert.equal(element.style.width, "300px", "the second close starts from the restored full width");
  frames.flush();
  assert.equal(element.style.width, "0px", "the second close starts a fresh transition");
  element.emit("transitionend");
});

test("a rapid re-open replaces the closing slide from the width it reached", () => {
  const frames = environment();
  const element = fakePanel({ currentWidth: 300 });
  applyPanelWidthFold(element, { closed: true, animateOpen: false, onSettled: () => { throw new Error("closing settled twice"); } });
  frames.flush();
  // Mid-flight the user clicks again: React writes data-fold="opening", the ref runs,
  // and the closing finisher must not run afterwards.
  element.rect.width = 90;
  element.dataset.fold = "opening";
  let reopened = 0;
  applyPanelWidthFold(element, { closed: false, animateOpen: true, onSettled: () => { reopened += 1; } });
  assert.equal(element.style.width, "90px", "the reversal starts from the live width, not from zero");
  element.emit("transitionend", { propertyName: "width" });
  assert.equal(reopened, 1, "the new direction's phase lands");
});

test("a column that mounted visible does not play, and reduced motion jumps", () => {
  const frames = environment();
  restStore.value = "300px";
  const mounted = fakePanel({ currentWidth: 300 });
  let opened = 0;
  applyPanelWidthFold(mounted, { closed: false, animateOpen: false, onSettled: () => { opened += 1; } });
  assert.equal(mounted.style.width, "", "the restore sits at its layout width on the first paint");
  assert.equal(opened, 1, "the phase still lands, so the fold state releases");

  const quiet = environment({ reducedMotion: true });
  const closing = fakePanel({ currentWidth: 300 });
  let settled = 0;
  applyPanelWidthFold(closing, { closed: true, animateOpen: false, onSettled: () => { settled += 1; } });
  assert.equal(closing.style.width, "", "no width animation is started, and no inline width is left behind");
  assert.equal(settled, 1, "the column hides at once");
  quiet.flush();
});

test("the engine keeps its own safety net, and the CSS owns the curve", () => {
  assert.match(source, /safety = setTimeout\(\(\) => \{[\s\S]*?\}, PANEL_FOLD_SETTLE_MS\);/,
    "a transition the browser skipped (a hidden tab) must not stick the phases");
  assert.match(source, /clearTimeout\(safety\);/, "the net is released when the transition reports");
  assert.match(css, /\.file-tree-panel\[data-fold="opening"\] \{\s*width: 0;\s*min-width: 0;\s*\}/,
    "the opening plate is zero-width in CSS, so the engine's start measurement is 0, not the content width");
  assert.match(css, /\.file-tree-panel\[data-fold="opening"\],\s*\.file-tree-panel\[data-fold="closing"\] \{\s*flex: 0 0 auto;[\s\S]*?transition:\s*width var\(--dur-fold\) var\(--ease-fold\),\s*min-width var\(--dur-fold\) var\(--ease-fold\),\s*opacity var\(--dur-fold\) var\(--ease-fold\);\s*\}/,
    "one rule for both directions on the fold curve; `flex: 0 0 auto` hands the width back to the animated value");
  assert.match(css, /\.file-tree-panel\[data-fold="closing"\] \{\s*pointer-events: none;\s*\}/,
    "a closing plate takes no clicks");
  assert.match(css, /\.file-tree-panel\[data-fold\] > \* \{\s*flex-shrink: 0;\s*min-width: var\(--file-tree-width, 300px\);\s*\}/,
    "the inner column keeps the resting width while the plate clips it: the tree never reflows as its plate slides");
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*\.file-tree-panel\[data-fold="opening"\],[\s\S]*?\{\s*transition: none;\s*\}/,
    "reduced motion declares no transition, matching the engine's jump");
});

test("AppShell phases user toggles and settles automatic visibility changes", () => {
  assert.match(appShell, /const \[fileTreeFoldPhase, setFileTreeFoldPhase\] = useState<"open" \| "entering" \| "leaving" \| "closed">\("closed"\);/,
    "four phases; only `closed` hides the element");

  const toggleStart = appShell.indexOf("const handleFileTreeToggle = () => {");
  const visibilityEffectStart = appShell.indexOf("useEffect(() => {", toggleStart);
  const foldLayoutEffectStart = appShell.indexOf("useLayoutEffect(() => {", visibilityEffectStart);
  assert.ok(toggleStart >= 0 && visibilityEffectStart > toggleStart && foldLayoutEffectStart > visibilityEffectStart,
    "the toggle, automatic visibility sync, and fold engine stay in a deliberate lifecycle order");

  const toggle = appShell.slice(toggleStart, visibilityEffectStart);
  assert.match(toggle, /if \(fileTreeShown\) \{[\s\S]*?setFileTreeFoldPhase\("leaving"\);[\s\S]*?\} else \{[\s\S]*?setFileTreeFoldPhase\("entering"\);/,
    "only an explicit toggle starts the animated phases");

  const visibilityEffect = appShell.slice(visibilityEffectStart, foldLayoutEffectStart);
  assert.match(visibilityEffect, /if \(fileTreeShown\) return prev === "closed" \? "open" : prev;/,
    "a workspace restore from closed to shown settles immediately without animating");
  assert.match(visibilityEffect, /if \(prev === "open" \|\| prev === "entering"\) return "leaving";/,
    "automatic hiding transitions an already-open panel out cleanly");
  assert.doesNotMatch(visibilityEffect, /setFileTreeFoldPhase\("entering"\)/,
    "automatic visibility changes never start an opening gesture");

  const foldLayoutEffect = appShell.slice(foldLayoutEffectStart);
  assert.match(foldLayoutEffect, /applyPanelWidthFold\(element, \{[\s\S]*?closed: phase === "leaving",[\s\S]*?animateOpen: phase === "entering"/,
    "the committed phase drives the width-fold engine before paint");
  assert.match(foldLayoutEffect, /if \(current !== phase\) return current;/,
    "a stale transition completion cannot overwrite a newer toggle");
});
