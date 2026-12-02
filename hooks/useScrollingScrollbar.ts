import { useEffect, type RefObject } from "react";

/**
 * Overlay-style scrollbars for a whole panel, one listener.
 *
 * The sidebar's lists, the file tree, the Artifacts list and the chat reveal their
 * scrollbar thumb only while the list moves: the class names the sheet paints on the
 * scrolling box, and the box at rest carries no bar. Those containers each carry their
 * own `onScroll` handler and ref, which is affordable for one list per component. The Git
 * view is a dozen scroll boxes spread over five components — the branches tree, the
 * commits log, the commit page's lists, the commit message, its files, its diff, blame
 * and compare — and threading a ref and a timer through every one of them is a wall of
 * plumbing for one rule.
 *
 * `scroll` events do not bubble, but they do capture, so a capture-phase listener on the
 * panel's root receives every scroll of every box inside it. One listener, one hide timer
 * per box, and a new scroll container in the Git view needs nothing but its CSS.
 */
export const SCROLLING_SCROLLBAR_CLASS = "is-scrolling";

/** The thumb fades this long after a box's last scroll, the number the sidebar's lists use. */
const HIDE_DELAY_MS = 800;
/**
 * A scroll only reveals the thumb when the reader caused it.
 *
 * The Git view scrolls boxes by itself: locating a commit slides the log to its row and
 * the branches tree to its ref, a fold keeps a row in view, a reveal marks a row for a
 * second. Those are news drawn by the row's own flash, and a bar that flashed down the
 * side of the panel for every locate is not news.
 */
const USER_SCROLL_INTENT_MS = 800;

export function useScrollingScrollbar(rootRef: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    let root: HTMLElement | null = null;
    let attachFrame: number | null = null;
    let disposed = false;
    let lastUserIntent = -Infinity;
    const hideTimers = new Map<HTMLElement, ReturnType<typeof setTimeout>>();

    const markUserIntent = () => {
      lastUserIntent = performance.now();
    };
    const reveal = (element: HTMLElement) => {
      const pending = hideTimers.get(element);
      if (pending !== undefined) clearTimeout(pending);
      element.classList.add(SCROLLING_SCROLLBAR_CLASS);
      hideTimers.set(
        element,
        setTimeout(() => {
          hideTimers.delete(element);
          element.classList.remove(SCROLLING_SCROLLBAR_CLASS);
        }, HIDE_DELAY_MS),
      );
    };
    const onScroll = (event: Event) => {
      if (performance.now() - lastUserIntent > USER_SCROLL_INTENT_MS) return;
      const target = event.target;
      if (!(target instanceof HTMLElement) || target === root || !root?.contains(target)) return;
      reveal(target);
    };
    const intentEvents = ["wheel", "touchmove", "pointerdown", "keydown"] as const;

    const attach = () => {
      if (disposed) return;
      root = rootRef.current;
      if (!root) {
        attachFrame = requestAnimationFrame(attach);
        return;
      }
      // Capture, because a scroll on a nested box never reaches an ancestor by bubbling.
      root.addEventListener("scroll", onScroll, { capture: true, passive: true });
      for (const type of intentEvents) root.addEventListener(type, markUserIntent, { passive: true });
    };
    attach();

    return () => {
      disposed = true;
      if (attachFrame !== null) cancelAnimationFrame(attachFrame);
      root?.removeEventListener("scroll", onScroll, { capture: true });
      for (const type of intentEvents) root?.removeEventListener(type, markUserIntent);
      for (const [element, timer] of hideTimers) {
        clearTimeout(timer);
        element.classList.remove(SCROLLING_SCROLLBAR_CLASS);
      }
      hideTimers.clear();
    };
  }, [rootRef]);
}
