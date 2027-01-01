"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/**
 * The project fold in the sidebar, animated in both directions.
 *
 * A fold is only smooth when the element's own **height** changes: the projects and
 * sessions below it are laid out in the same column, so a height transition moves them
 * continuously, from the first frame. Keyframes on `clip-path`/`opacity` — and the
 * `interpolate-size` transition of an `auto` height, which not every Safari supports —
 * both leave the layout height untouched, and the rows below jump when the content is
 * finally removed. So the height is measured and set in pixels: the browser has a real
 * numeric start and end to interpolate, on every engine.
 *
 * A closing fold also needs its content mounted while it shrinks, and keeping it mounted
 * permanently is not an option: the sidebar's keyboard row walk
 * (`focusSidebarTreeRow` in components/SessionSidebar.tsx), the project row counts and
 * the flat list all treat a folded project as having no rows, and the Chats fold is
 * conditionally rendered by contract. So a root stays in `closing` until its height
 * transition ends, and no longer.
 *
 * Call it once with the whole collapsed set — the sidebar renders projects in a loop, so
 * a per-project hook would change the hook count.
 */

/** Keep in step with `--dur-fold` in app/native-theme.css. */
export const SIDEBAR_FOLD_MS = 240;
/** The safety net: a transition that never reports (reduced motion, a hidden tab). */
export const SIDEBAR_FOLD_SETTLE_MS = SIDEBAR_FOLD_MS + 120;

export interface SidebarFold {
  /** Roots that collapsed and are still mounted, shrinking to zero height. */
  closing: Set<string>;
  /** Roots that were closed on the previous render, so this opening is a user action. */
  opening: Set<string>;
  /** A height transition ended: the closing rows may go now. */
  settle: (root: string) => void;
}

export interface SidebarFoldState {
  /** The collapsed set this state was computed from — the previous render's value. */
  from: ReadonlySet<string>;
  closing: Set<string>;
  opening: Set<string>;
}

/**
 * The fold's next state, read off the collapsed set the sidebar rendered last time.
 *
 * Pure, and answered in **one step**: a collapse and an expansion of the same click are
 * the two halves of one answer, never two renders. That is the whole point — see
 * `useProjectFold`.
 */
export function projectFoldTransition(
  from: ReadonlySet<string>,
  collapsed: ReadonlySet<string>,
  closing: Set<string>,
): SidebarFoldState {
  const opening = new Set<string>();
  for (const root of from) {
    if (!collapsed.has(root)) opening.add(root);
  }
  const nextClosing = new Set(closing);
  for (const root of collapsed) {
    if (!from.has(root)) nextClosing.add(root);
  }
  return { from: collapsed, closing: nextClosing, opening };
}

export function useProjectFold(collapsed: ReadonlySet<string>, safetyMs = SIDEBAR_FOLD_SETTLE_MS): SidebarFold {
  const [fold, setFold] = useState<SidebarFoldState>(() => ({
    from: collapsed,
    closing: new Set<string>(),
    opening: new Set<string>(),
  }));
  const mounted = useRef(true);

  // Both directions are decided **during render**, in one step, from the set this hook
  // last saw. An effect-computed answer lands a frame late, and that frame is the
  // reported jitter: React commits the collapsed render with nothing keeping the rows
  // mounted, the browser paints a project whose sessions vanished at once, the effect
  // then adds the root to `closing`, the rows mount again at full height, and the
  // project collapses a second time. A render-phase update re-renders the component
  // before anything is committed, so the closing rows are mounted in the same commit
  // that collapsed them and the `ref` starts the transition from the full height.
  //
  // The same render has to know which roots open: an element's `ref` runs before any
  // effect, so a late answer is a list that "mounted open" (a page load, a project
  // added) and never plays.
  if (fold.from !== collapsed) {
    setFold(projectFoldTransition(fold.from, collapsed, fold.closing));
  }

  const { closing, opening } = fold;

  // The safety net: a transition that never reports (reduced motion, a hidden tab) must
  // not pin the closing rows forever. It is keyed to `closing`, so every root that is
  // closing owns a timer — keyed to `collapsed`, one project's click cancelled the
  // previous project's net and left its rows mounted.
  useEffect(() => {
    if (closing.size === 0) return;
    const roots = [...closing];
    const timer = setTimeout(() => {
      if (!mounted.current) return;
      setFold((prev) => {
        const next = new Set(prev.closing);
        for (const root of roots) next.delete(root);
        return next.size === prev.closing.size ? prev : { ...prev, closing: next };
      });
    }, safetyMs);
    return () => clearTimeout(timer);
  }, [closing, safetyMs]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Stable identity, so a memoized section can hold settle as a prop without
  // re-rendering on every sidebar render.
  const settle = useCallback((root: string) => {
    setFold((prev) => {
      if (!prev.closing.has(root)) return prev;
      const next = new Set(prev.closing);
      next.delete(root);
      return { ...prev, closing: next };
    });
  }, []);

  return { closing, opening, settle };
}

/**
 * The transition listener a fold installed. Rapid clicking starts a new transition from
 * the height reached mid-flight, and the listener of the transition being replaced must
 * go first: it closes over the previous direction, and finishing the new transition with
 * it would clear the height of a fold that is closing.
 */
const activeFolds = new WeakMap<HTMLElement, { detach: () => void }>();

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Animate one fold. Call it from the element's `ref`, and it is safe to call on every
 * render: the element remembers which state it was last put into.
 *
 * @param closed The fold's state in this render.
 * @param animateOpen False for a list that mounted open (a page load, a project added):
 *   that is not an expansion, and must not play.
 * @param onSettled Called when a closing fold's height reached zero — the caller may
 *   unmount the rows now.
 */
export function applySidebarFold(
  element: HTMLElement,
  options: { closed: boolean; animateOpen: boolean; onSettled: () => void },
): void {
  const want = options.closed ? "closing" : "opening";
  if (element.dataset.foldApplied === want) return;
  element.dataset.foldApplied = want;

  const previous = activeFolds.get(element);
  previous?.detach();
  activeFolds.delete(element);

  if (prefersReducedMotion()) {
    // The CSS declares no transition there; jumping to the end state is the honest
    // behaviour, and the caller unmounts the closing rows at once. The state *is*
    // applied, so the marker stays: a settled box must not jump again on the next
    // render (a show-more grow, a session landing).
    element.dataset.foldApplied = want;
    if (options.closed) options.onSettled();
    return;
  }
  if (!options.closed && !options.animateOpen) {
    // A list that mounted open (a page load, a project added, the stored section
    // fold landing after hydration) is **settled open**, and remembers it: every
    // later render of this box re-runs the ref, and the old `delete` here (and in
    // the opening's finish) made the next render replay the opening — the box
    // collapsed to 0px and popped open with no transition (measured in Chromium:
    // the "Show 5 more expands with no animation" report, one collapse flash per
    // click). The re-open of a fold box is always a NEW element — the closing
    // fold unmounts its rows — so keeping the marker costs nothing.
    element.dataset.foldApplied = "opening";
    element.removeAttribute("data-fold");
    return;
  }

  const startHeight = options.closed ? element.offsetHeight : 0;
  const endHeight = options.closed ? 0 : element.scrollHeight;
  const restingPadding = Number.parseFloat(getComputedStyle(element).paddingBottom) || 0;
  const startPadding = options.closed ? restingPadding : 0;
  const endPadding = options.closed ? 0 : restingPadding;
  element.style.height = `${startHeight}px`;
  element.style.paddingBottom = `${startPadding}px`;
  element.style.opacity = options.closed ? "1" : "0";
  // The start state has to be laid out before the end state is set, or the browser
  // transitions from the end state and nothing moves.
  void element.offsetHeight;
  requestAnimationFrame(() => {
    element.style.height = `${endHeight}px`;
    element.style.paddingBottom = `${endPadding}px`;
    element.style.opacity = "1";
  });

  // A list that grows **while it opens**: the Projects section measures its height on
  // the click frame, and content that lands after that measurement — a project whose
  // own fold was still animating when the section folded, rows revealed by a late
  // re-render, a reflow (a scrollbar taking width) — ends up taller than the measured
  // end. A fixed height then clips those rows, and they appear in one jump when the
  // height is released: the reported "the Projects section expands in two phases —
  // some projects first, the rest at the end". The observers retarget the transition
  // to the height the content has **now**, so late growth rides the same curve from
  // the first frame it is visible, and the release at the end has nothing left to snap.
  // A box's height change propagates up through every auto-height ancestor, so the
  // box itself and its direct children are enough observers; the mutation observer
  // attaches the observer to rows and groups that arrive mid-flight.
  let follow: ResizeObserver | null = null;
  let growth: MutationObserver | null = null;
  if (!options.closed && typeof ResizeObserver === "function") {
    let lastTarget = endHeight;
    follow = new ResizeObserver(() => {
      const target = element.scrollHeight;
      // GROWTH only. A target that would shrink mid-flight is measurement noise —
      // rows reflowing a few pixels (font metrics settling), a subpixel drift — and
      // retargeting down restarts the transition, stalls the box short of the real
      // content height, and releases to `auto` with a jump at the end (measured in
      // Chromium on the fold e2e: a 0→349 target that stalled 250ms, then +69px).
      // Late growth is what the observers exist for; it rides the same curve.
      if (target - lastTarget <= 1) return;
      lastTarget = target;
      element.style.height = `${target}px`;
    });
    const observeChildren = () => {
      for (const child of element.children) follow?.observe(child);
    };
    follow.observe(element);
    observeChildren();
    if (typeof MutationObserver === "function") {
      growth = new MutationObserver(() => observeChildren());
      growth.observe(element, { childList: true, subtree: true });
    }
  }

  const detach = () => {
    element.removeEventListener("transitionend", finish);
    follow?.disconnect();
    follow = null;
    growth?.disconnect();
    growth = null;
  };
  function finish(event: TransitionEvent) {
    if (event.target !== element || event.propertyName !== "height") return;
    detach();
    activeFolds.delete(element);
    if (options.closed) {
      // The box's rows unmount with this element; the marker goes with it.
      delete element.dataset.foldApplied;
      options.onSettled();
      return;
    }
    // Settled open, and remembered: a later render of the open box — the show-more
    // grow, a session landing, a selection — must not replay the opening from zero.
    element.dataset.foldApplied = "opening";
    // An `auto` height again, so a session added later is not trapped in the animation.
    element.style.height = "";
    element.style.paddingBottom = "";
    element.removeAttribute("data-fold");
  }
  element.addEventListener("transitionend", finish);
  activeFolds.set(element, { detach });
}

/**
 * A list that **grows**: "Show N more" adds rows to an already-open box. The
 * box keeps the height it had, then transitions to the height it reaches, so
 * the rows below slide down with the arriving rows instead of jumping. The
 * height is set in pixels like the fold's, so the browser has a numeric start
 * and end. It needs a live height transition on the element, and the fold's
 * CSS carries one only for `[data-fold]` boxes — `applySidebarFold` removes
 * that attribute once a fold settles, so an open box at rest has no height
 * transition at all, and a locked height alone is a **jump**, not an
 * animation. The growth therefore arms its own hook for the length of the
 * animation (`[data-expanding]`, app/native-theme.css: the fold's exact
 * `--dur-fold` / `--ease-fold` curve) and clears it when the height goes
 * back to the layout.
 */
export function animateSidebarExpansion(element: HTMLElement, fromHeight: number): void {
  if (prefersReducedMotion()) return;
  // A fold transition owns this element's height right now (applySidebarFold
  // set it in pixels and listens for its end): the growth stays out of its
  // way and the rows land at full height.
  if (element.style.height || activeFolds.has(element)) return;
  const target = element.scrollHeight;
  if (target <= fromHeight) return;
  // Arm the CSS height transition before any height change, and keep it armed
  // until the release: without the attribute the browser has no transition
  // property to interpolate and "Show N more" opens at once.
  element.dataset.expanding = "true";
  element.style.height = `${fromHeight}px`;
  // The start height must be laid out before the end height is set, or the
  // browser transitions from the end state and nothing moves.
  void element.offsetHeight;
  requestAnimationFrame(() => {
    element.style.height = `${target}px`;
  });
  const release = () => {
    // Back to the layout's own height, so rows added later are not trapped.
    element.style.height = "";
    delete element.dataset.expanding;
  };
  const detach = () => element.removeEventListener("transitionend", finish);
  function finish(event: TransitionEvent) {
    if (event.target !== element || event.propertyName !== "height") return;
    detach();
    release();
  }
  element.addEventListener("transitionend", finish);
  // A transition the browser skipped fires no event: release the locked
  // height, and the list grows freely from here on (the fold's net, from
  // the same constant).
  setTimeout(() => {
    detach();
    if (element.style.height === `${target}px`) release();
  }, SIDEBAR_FOLD_SETTLE_MS);
}
