import { useCallback, useEffect, useRef, type RefObject } from "react";

/**
 * The app's overlay scrollbar, in one place.
 *
 * The file list invented it: a scroll box carries **no bar at rest**, the thumb is painted
 * only while the box moves, and it fades a beat after the last scroll. `is-scrolling` is
 * the state, and `app/native-theme.css` paints the thumb for it — the sheet owns the
 * appearance, this file owns the appearance's *timing*, because the same six lines were
 * written out five times (the file list, the sidebar's project tree, the Artifacts list,
 * the Git panel's dozen boxes, and the conversation's scrollport) and each copy had its own
 * timer to leak.
 *
 * Two shapes, one implementation:
 *
 *  - `useOverlayScrollbarScroll()` returns the `onScroll` handler for **one** box, which is
 *    what a list with its own ref uses;
 *  - `useOverlayScrollbars(rootRef)` reveals every box inside a **subtree** from one
 *    capture-phase listener, which is what the Git view needs: a dozen scroll boxes over
 *    five components — the branches tree, the commits log, the commit page's lists, one
 *    commit's message, files, diff, blame, compare, the row menus and the dialogs — and a
 *    ref with its own handler in each of them is the wall of plumbing this file removes.
 *    A `scroll` event never bubbles, so the listener captures: a bubbling listener on the
 *    root hears the root and none of the boxes inside it. The root's **own** scrolling is
 *    revealed too, because a panel whose scrollport is the root (the conversation) is the
 *    same rule, not a special case.
 *
 * `userScrollOnly` is the second half of the rule: a box the app moves by itself shows
 * nothing. Both forms share the timers, the class and the beat, so a box cannot be marked
 * by one implementation and faded by another.
 */
/** The state the sheet paints. One name, so a box cannot be half-marked. */
export const OVERLAY_SCROLLBAR_CLASS = "is-scrolling";

/** The thumb comes off this long after the box's last scroll — the file list's beat. */
export const OVERLAY_SCROLL_HIDE_MS = 800;

/**
 * A scroll reveals the thumb only when the reader caused it, this long after their last
 * wheel, touch, drag or arrow key.
 *
 * The app scrolls its own boxes: a session lands at its bottom, a saved position is
 * restored, a streamed reply is followed chunk by chunk, locating a commit slides the log
 * and the branches tree. Revealing the thumb for those flashed a bar down the side of the
 * conversation on every load and every streamed token, which is not news the reader did.
 */
export const USER_SCROLL_INTENT_MS = 800;

/** The gestures that mean "the reader moved this box". */
const INTENT_EVENTS = ["wheel", "touchmove", "pointerdown", "keydown"] as const;

export type OverlayScrollbarOptions = {
  /**
   * Reveal only for scrolls the reader caused (default `false`): a box the component
   * scrolls by itself — following a stream, restoring a position, locating a row — keeps
   * its thumb hidden.
   */
  userScrollOnly?: boolean;
};

/**
 * Show the thumb on `element`, and take it off one beat after its last scroll.
 *
 * The timer is per box, so scrolling the commits log never erases the thumb of the tree the
 * reader is reading. Every box this reveals is remembered, and an unmounted owner clears
 * every timer and takes every thumb off: a class left behind is a permanent bar by another
 * name.
 */
function useOverlayScrollThumb() {
  const timers = useRef(new Map<HTMLElement, ReturnType<typeof setTimeout>>());

  const show = useCallback((element: HTMLElement) => {
    const pending = timers.current.get(element);
    if (pending !== undefined) clearTimeout(pending);
    element.classList.add(OVERLAY_SCROLLBAR_CLASS);
    timers.current.set(
      element,
      setTimeout(() => {
        timers.current.delete(element);
        element.classList.remove(OVERLAY_SCROLLBAR_CLASS);
      }, OVERLAY_SCROLL_HIDE_MS),
    );
  }, []);

  useEffect(() => {
    const map = timers.current;
    return () => {
      for (const [element, timer] of map) {
        clearTimeout(timer);
        element.classList.remove(OVERLAY_SCROLLBAR_CLASS);
      }
      map.clear();
    };
  }, []);

  return show;
}

/**
 * The reader's own scrolling, from listeners on the box (or on a root above it: all four
 * intent events bubble). `causedByReader()` answers for the window, so the scroll handler —
 * which always fires *after* the gesture that caused it — can tell its own scroll from one
 * the component made with `scrollTop =`.
 */
function useUserScrollIntent(enabled: boolean) {
  const lastIntent = useRef(-Infinity);
  const mark = useCallback(() => {
    lastIntent.current = performance.now();
  }, []);
  const causedByReader = useCallback(
    () => performance.now() - lastIntent.current <= USER_SCROLL_INTENT_MS,
    [],
  );
  const attach = useCallback(
    (element: HTMLElement) => {
      if (!enabled) return () => {};
      for (const type of INTENT_EVENTS) element.addEventListener(type, mark, { passive: true });
      return () => {
        for (const type of INTENT_EVENTS) element.removeEventListener(type, mark);
      };
    },
    [enabled, mark],
  );

  return { attach, causedByReader };
}

/**
 * The file list's handler, for a box with its own ref: `onScroll={handleScroll}`.
 *
 * The box is the event's `currentTarget`, so no ref is needed to unmark it; a ref stays
 * useful for the box's own layout, and the call site keeps it. With `userScrollOnly` the
 * intent listeners go on the box the first time it scrolls — the gesture that scrolled it
 * has already been marked, so the first scroll is judged like every later one.
 */
export function useOverlayScrollbarScroll<T extends HTMLElement = HTMLElement>(
  options: OverlayScrollbarOptions = {},
): (event: { currentTarget: EventTarget & T }) => void {
  const { userScrollOnly = false } = options;
  const show = useOverlayScrollThumb();
  const { attach, causedByReader } = useUserScrollIntent(userScrollOnly);
  const armedElement = useRef<HTMLElement | null>(null);
  const detachIntent = useRef<(() => void) | null>(null);

  const handleScroll = useCallback(
    (event: { currentTarget: EventTarget & T }) => {
      const element = event.currentTarget;
      if (userScrollOnly && armedElement.current !== element) {
        detachIntent.current?.();
        armedElement.current = element;
        detachIntent.current = attach(element);
      }
      if (userScrollOnly && !causedByReader()) return;
      show(element);
    },
    [attach, causedByReader, show, userScrollOnly],
  );

  useEffect(
    () => () => {
      detachIntent.current?.();
      detachIntent.current = null;
      armedElement.current = null;
    },
    [],
  );

  return handleScroll;
}

/**
 * Overlay scrollbars for every scroll box inside `rootRef`, from one listener.
 *
 * The reveal answers any scroll of any box in the subtree — the root's own scroll included
 * — with the file list's rule. The root is read when the effect runs, and a root that mounts
 * later (a panel behind a tab, a conversation with no session yet) is picked up on the next
 * frame.
 */
export function useOverlayScrollbars(
  rootRef: RefObject<HTMLElement | null>,
  options: OverlayScrollbarOptions = {},
): void {
  const { userScrollOnly = false } = options;
  const show = useOverlayScrollThumb();
  const { attach, causedByReader } = useUserScrollIntent(userScrollOnly);

  useEffect(() => {
    let root: HTMLElement | null = null;
    let attachFrame: number | null = null;
    let detachIntent: (() => void) | null = null;
    let disposed = false;

    const onScroll = (event: Event) => {
      const target = event.target;
      // `contains` answers true for the root itself, which is the box of a conversation.
      if (!(target instanceof HTMLElement) || !root?.contains(target)) return;
      if (userScrollOnly && !causedByReader()) return;
      show(target);
    };

    const attachRoot = () => {
      if (disposed) return;
      root = rootRef.current;
      if (!root) {
        attachFrame = requestAnimationFrame(attachRoot);
        return;
      }
      // Capture, because a scroll on a nested box never reaches an ancestor by bubbling.
      root.addEventListener("scroll", onScroll, { capture: true, passive: true });
      detachIntent = attach(root);
    };
    attachRoot();

    return () => {
      disposed = true;
      if (attachFrame !== null) cancelAnimationFrame(attachFrame);
      root?.removeEventListener("scroll", onScroll, { capture: true });
      detachIntent?.();
    };
  }, [rootRef, show, attach, causedByReader, userScrollOnly]);
}
