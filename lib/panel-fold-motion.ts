/**
 * The right panel's File List column, opened and closed as a slide.
 *
 * The column is kept mounted while its toggle is off (the tree is a look at the
 * folders already listed, not a fresh read — `components/AppShell.tsx`), so the
 * toggle cannot mount/animate a new element: the element exists, is `hidden`, and
 * `display: none` flips in one frame. A width transition needs a numeric start and
 * end with the element laid out, so this engine owns the phases around the toggle:
 * the caller renders the panel visible with `data-fold` and calls this from the
 * element's `ref`; the width is measured from the panel's own `--file-tree-width`
 * (the resizer's number) and set in pixels, 0 → width on the way in and the live
 * width → 0 on the way out. The inner column keeps its full width while the panel
 * clips it (the CSS), so the tree never squashes as the plate slides.
 *
 * The mechanism is the sidebar fold's (lib/sidebar-fold-motion.ts) turned on its
 * side: same measured-pixel discipline, same `--dur-fold` curve, same
 * transitionend-not-timer contract with a bounded safety net, and the rule that
 * rapid clicking replaces the running transition from the width it has reached.
 */

/** Keep in step with `--dur-fold` in app/native-theme.css. */
export const PANEL_FOLD_MS = 240;
/** The safety net: a transition that never reports (reduced motion, a hidden tab). */
export const PANEL_FOLD_SETTLE_MS = PANEL_FOLD_MS + 120;

const activeFolds = new WeakMap<HTMLElement, { detach: () => void }>();

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Animate the column's width. Call it from the element's `ref`, and it is safe to
 * call on every render: the element remembers which state it was last put into.
 *
 * @param closed True while the panel is on its way out (the toggle is off and the
 *   caller still renders the element visible).
 * @param animateOpen False for a column that mounted visible (the panel restored
 *   open from the workspace record): that is not a gesture, and must not play.
 * @param onSettled Called when the transition ends — opening: the caller releases
 *   the fold phase; closing: the caller may take the element back to `hidden`.
 */
export function applyPanelWidthFold(
  element: HTMLElement,
  options: { closed: boolean; animateOpen: boolean; onSettled: () => void },
): void {
  const want = options.closed ? "closing" : "opening";
  if (element.dataset.foldApplied === want) return;
  element.dataset.foldApplied = want;

  const previous = activeFolds.get(element);
  previous?.detach();
  activeFolds.delete(element);

  // The resting width is the resizer's own number: `--file-tree-width` carries it,
  // and it is what the layout will hand back when the inline styles are released.
  const restingWidth = Number.parseFloat(getComputedStyle(element).getPropertyValue("--file-tree-width"))
    || element.offsetWidth
    || 0;

  const release = (keepWidthAtZero = false) => {
    if (!keepWidthAtZero) {
      element.style.width = "";
      element.style.minWidth = "";
      element.style.flexBasis = "";
    } else {
      // The closing settle fires just before React commits `hidden`. Pin every
      // flex sizing input at zero for that hand-off frame: clearing the fold rule
      // restores the base flex-basis (the resizer width), which otherwise makes
      // the still-visible panel flash back to full width.
      element.style.width = "0px";
      element.style.minWidth = "0px";
      element.style.flexBasis = "0px";
    }
    element.style.opacity = "";
    element.removeAttribute("data-fold");
    delete element.dataset.foldApplied;
  };

  if (prefersReducedMotion()) {
    // The CSS declares no transition there; jumping to the end state is the honest
    // behaviour, and the caller moves to the next phase at once.
    release();
    options.onSettled();
    return;
  }
  if (!options.closed && !options.animateOpen) {
    // A column that mounted visible (the panel restored open from the workspace
    // record): that is not a gesture, so it sits at its layout width, instantly.
    release();
    options.onSettled();
    return;
  }

  // During a closed resting state flex-basis is pinned at zero to prevent a
  // one-frame flash while React applies `hidden`. Restore auto sizing before an
  // opening measurement; the opening CSS rule then supplies the zero-width start.
  // For a reversal, this also lets the live width remain the transition's start.
  element.style.flexBasis = "auto";

  // The live width, read while a previous transition of this same element may be
  // running: a rapid re-open starts from the width already reached, not from zero;
  // a panel that was `hidden` reports 0, which is the opening's true start.
  const startWidth = element.getBoundingClientRect().width;
  const endWidth = options.closed ? 0 : restingWidth;
  element.style.width = `${startWidth}px`;
  element.style.minWidth = `${startWidth}px`;
  element.style.opacity = options.closed ? "1" : "0";
  // The start state has to be laid out before the end state is set, or the browser
  // transitions from the end state and nothing moves.
  void element.offsetWidth;
  requestAnimationFrame(() => {
    element.style.width = `${endWidth}px`;
    element.style.minWidth = `${endWidth}px`;
    element.style.opacity = "1";
  });

  const detach = () => {
    element.removeEventListener("transitionend", finish);
    clearTimeout(safety);
  };
  function finish(event: TransitionEvent) {
    if (event.target !== element || event.propertyName !== "width") return;
    detach();
    activeFolds.delete(element);
    // The opening hands the width back to the layout, so a later resize is not
    // trapped in the animation; the closing pins the plate at zero (see `release`).
    release(options.closed);
    options.onSettled();
  }
  element.addEventListener("transitionend", finish);
  activeFolds.set(element, { detach });
  // A transition the browser skipped fires no event; the phases must not stick.
  const safety = setTimeout(() => {
    detach();
    activeFolds.delete(element);
    release(options.closed);
    options.onSettled();
  }, PANEL_FOLD_SETTLE_MS);
}
