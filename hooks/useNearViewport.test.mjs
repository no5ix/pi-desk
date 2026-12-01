import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createContext, Script } from "node:vm";
import ts from "typescript";

// The hook, compiled to run in a sandbox whose only other import is React — the
// pattern the other hook tests use (useFilesPlacement.test.mjs). What is being
// pinned is the rule the preview frames are mounted by: a frame is a document of
// its own in an opaque origin (about 4 MB, measured, for a 400-byte page), so the
// hook has to start closed, answer with the band and not the viewport, and give the
// answer back when the element leaves.

const script = new Script(`(function (exports, require) {\n${ts.transpileModule(readFileSync(new URL("./useNearViewport.ts", import.meta.url), "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
}).outputText}\n})`);

class FakeObserver {
  constructor(callback, options) {
    this.callback = callback;
    this.options = options;
    this.observed = [];
    this.disconnected = false;
    FakeObserver.instances.push(this);
  }

  observe(element) {
    this.observed.push(element);
  }

  unobserve() {}

  disconnect() {
    this.disconnected = true;
  }

  /** What the browser reports when the element crosses the band. */
  report(target, isIntersecting) {
    this.callback([{ target, isIntersecting }], this);
  }
}
FakeObserver.instances = [];

/** A component of one hook: renders it, keeps its slots, and runs its effects. */
function renderHarness({ withObserver = true, margin, root } = {}) {
  const slots = [];
  let index = 0;
  let cleanups = [];
  const react = {
    useState(initial) {
      const slot = index;
      index += 1;
      if (!(slot in slots)) slots[slot] = { value: typeof initial === "function" ? initial() : initial };
      const current = slots[slot];
      return [current.value, (next) => {
        current.value = typeof next === "function" ? next(current.value) : next;
      }];
    },
    useCallback(fn, deps) {
      const slot = index;
      index += 1;
      const current = slots[slot] ??= { deps: null, fn: null };
      if (!current.deps || current.deps.length !== deps.length || deps.some((dep, i) => dep !== current.deps[i])) {
        current.deps = deps;
        current.fn = fn;
      }
      return current.fn;
    },
    useEffect(fn, deps) {
      const slot = index;
      index += 1;
      const current = slots[slot] ??= { deps: null, cleanup: null };
      const same = current.deps && current.deps.length === deps.length && deps.every((dep, i) => dep === current.deps[i]);
      if (same) return;
      current.cleanup?.();
      current.cleanup = fn();
      current.deps = deps;
      cleanups.push(() => current.cleanup?.());
    },
  };
  // One fixture, one set of observers: the array is the browser's, not the module's.
  FakeObserver.instances.length = 0;
  const global = createContext({ console, Symbol, IntersectionObserver: withObserver ? FakeObserver : undefined });
  const exports = {};
  script.runInContext(global)(exports, (id) => {
    if (id === "react") return react;
    throw new Error(`unexpected import ${id}`);
  });
  const render = () => {
    index = 0;
    const options = {};
    if (margin !== undefined) options.margin = margin;
    if (root) options.root = root;
    return exports.useNearViewport(options);
  };
  return {
    render,
    observers: FakeObserver.instances,
    unmount() {
      for (const cleanup of cleanups) cleanup();
    },
  };
}

test("a heavy view starts closed: the first paint builds no frame", () => {
  const harness = renderHarness();
  const view = harness.render();
  assert.equal(view.near, false, "open on the first paint is the eager cost the hook removes");
  assert.equal(harness.observers.length, 0, "there is no element to watch before one is attached");
});

test("attaching the element watches the band, and the answer follows the band", () => {
  const harness = renderHarness();
  let view = harness.render();
  const card = { name: "card" };
  view.ref(card);
  view = harness.render();
  assert.equal(harness.observers.length, 1, "one observer per element, not one per render");
  assert.deepEqual(harness.observers[0].observed, [card]);
  assert.match(harness.observers[0].options.rootMargin, /^\d+px 0px( \d+px)?$/, "a band above and below the viewport");

  harness.observers[0].report(card, true);
  assert.equal(harness.render().near, true, "near the band, the frame is built — before the reader arrives");
  harness.observers[0].report(card, false);
  assert.equal(harness.render().near, false, "and given back when the reader is many screens away");
});

test("a band of several screens: the frame is ready before the reader scrolls to it", () => {
  const harness = renderHarness();
  const view = harness.render();
  view.ref({ name: "card" });
  harness.render();
  const margin = Number.parseInt(harness.observers[0].options.rootMargin, 10);
  assert.ok(margin >= 600, `${margin}px is a thin band: a normal scroll would show an empty box`);
  assert.ok(margin <= 3000, `${margin}px keeps every preview of a long transcript alive`);
});

test("unmounting disconnects the observer", () => {
  const harness = renderHarness();
  const view = harness.render();
  view.ref({ name: "card" });
  harness.render();
  const observer = harness.observers[0];
  harness.unmount();
  assert.equal(observer.disconnected, true, "the observer must not outlive the component that made it");
});

test("an element rendered later is watched from the render it appears in", () => {
  const harness = renderHarness();
  const first = harness.render();
  // The caller renders its preview box only in a later render — a plain ref carries
  // no signal, so the observer would never be pointed at it.
  first.ref({ name: "box" });
  harness.render();
  assert.equal(harness.observers.length, 1);
  assert.equal(harness.observers[0].observed.length, 1);
});
test("without an observer the view stays mounted: nothing is ever silently missing", () => {
  const harness = renderHarness({ withObserver: false });
  const view = harness.render();
  view.ref({ name: "card" });
  harness.render(); // the effect reads the element and answers, as a commit does
  assert.equal(harness.render().near, true);
  assert.equal(harness.observers.length, 0, "nothing to observe was invented");
});

test("a caller's margin is the band", () => {
  const harness = renderHarness({ margin: 40 });
  const view = harness.render();
  view.ref({ name: "card" });
  harness.render();
  assert.equal(harness.observers[0].options.rootMargin, "40px 0px");
});

test("the band is measured against the scroller that clips the element", () => {
  // A scroller clips: a card 1000 px above the chat is clipped to nothing, and a margin
  // around the window cannot reach it. The root is what makes the margin mean 1200 px
  // of transcript, and measured, a window band mounted 2 cards of a 15-card transcript.
  const scroller = { name: "chat-scroll-container" };
  const card = { name: "card", closest: (selector) => (selector === ".chat-scroll-container" ? scroller : null) };
  const harness = renderHarness({ root: (element) => element.closest(".chat-scroll-container") });
  const view = harness.render();
  view.ref(card);
  harness.render();
  assert.equal(harness.observers[0].options.root, scroller, "the observer watches the band around the transcript's own scroller");
});

test("a preview that is not in a chat answers with the window", () => {
  const loose = { name: "panel-card", closest: () => null };
  const harness = renderHarness({ root: (element) => element.closest(".chat-scroll-container") });
  const view = harness.render();
  view.ref(loose);
  harness.render();
  assert.equal(harness.observers[0].options.root, null, "no scroller, no root: the window answers");
});
