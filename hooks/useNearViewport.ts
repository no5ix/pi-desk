"use client";

import { useCallback, useEffect, useRef, useState, type RefCallback } from "react";

/**
 * The band around the viewport a heavy, on-demand view is built for.
 *
 * Chosen from the sweep in `e2e/near-viewport-band.mjs` (30 preview cards of 420 px, a
 * 900 px viewport, a 20 ms/step fling and a 90 ms/step drag, real sandboxed iframe
 * documents), measured against the width the rule first shipped at, 1200 px:
 *
 * | band | frames at rest (top / mid / end) | peak | ready before the card arrived |
 * |---|---|---|---|
 * | 400 px | 3 / 5 / 3 | 5 of 30 | 27 of 30, and 18 of 24 on the slow drag |
 * | 600 px | 4 / 6 / 4 | 6 of 30 | 27 of 30, 21 of 24 |
 * | **800 px** | **4 / 6 / 4** | **7 of 30** | **27 of 30, 21 of 24** |
 * | 1200 px | 5 / 8 / 5 | 9 of 30 | 27 of 30, 21 of 24 |
 *
 * Readiness is flat from 600 px up at both sweep speeds, and every band is smooth: no
 * animation-frame gap over 32 ms at any width. What grows with the width is the cost, in
 * the only currency that matters here — a preview frame is a document in an opaque origin
 * and Chromium gives an opaque origin its own renderer, measured at about 4 MB for a
 * 400-byte page. 1200 px held a third more frames mounted than 800 px on the same
 * transcript: a dozen megabytes of renderer, for previews the reader was further from
 * than two screens away.
 *
 * 400 px is the one width that changes the experience. On a drag, a quarter of the cards
 * the reader scrolled onto had their frame built after the card was on screen, and an
 * empty box that fills in is exactly what the band exists to prevent.
 *
 * 800 px and not 600 px for one reason the fixture cannot measure: a real transcript's
 * rows grow after they paint — a code block highlights, an image decodes, a tool card
 * expands — so a card can arrive at the viewport with less warning than a stable-height
 * box gives. That screen of band is the headroom for it, and it is two frames cheaper
 * than the width being replaced.
 *
 * The band is also far enough that the frames of a long transcript are released once the
 * reader has genuinely moved away from them, rather than a screen later: the sweep's far
 * end held 4 of 30 mounted, and the walk back built them again on demand.
 */
export const NEAR_VIEWPORT_MARGIN_PX = 800;

/**
 * Whether an element is inside the viewport, or inside a band around it.
 *
 * The answer drives the expensive, refetchable views — a sandboxed preview frame is a
 * document of its own, in an opaque origin, and Chromium gives an opaque origin its
 * own renderer process. A transcript of a dozen ```html fences therefore mounts a
 * dozen documents the moment the reader walks through it, and keeps every one of them
 * after the reader has left: the objects are reachable through the mounted element
 * for as long as the message row is mounted. `lib/client-memory.ts` cannot see that
 * cost, because it lives outside the page's heap.
 *
 * The band, not the viewport, is the rule. `IntersectionObserver` with a `rootMargin`
 * answers "near", so the view is built before the reader arrives and given back only
 * when the reader is many screens away.
 *
 * `root` matters as much as the margin. A scroller clips: an element 1000 px above a
 * scrolling box is clipped to nothing, and a margin around the *window* cannot reach
 * it — measured, a 1200 px window band mounted two cards of a fifteen-card transcript,
 * so the band was the viewport and the preview appeared as the card arrived. Passing
 * the scrolling ancestor makes the margin mean what it says: the band's own width of
 * transcript above and below, in each direction.
 *
 * `root` is looked up once per element, in the effect that attaches the observer. Pass
 * a stable function (module level), so the observer is not rebuilt on every render.
 *
 * Start value is `false`: building the view on the first paint would be the eager cost
 * this hook exists to remove, and the observer reports the initial position the moment
 * it is attached. Callers keep the box's size (a measured height, a placeholder) so
 * the layout does not move when the view appears.
 *
 * The returned ref is a callback ref, so an element rendered conditionally inside the
 * caller is observed from the render it appears in — a plain ref carries no signal to
 * re-observe it.
 *
 * The answer belongs to **the element it was reported for**. A card that swaps its DOM
 * node (a message row that re-renders a different branch, a list that keys its rows) hands
 * the hook a new element, and the observer for that element answers one animation frame
 * later. If the band's answer lived beside the element, the new node would inherit the old
 * one's `true` for that frame — and one frame is enough to mount what this hook exists to
 * defer: a sandboxed preview frame is a renderer of its own, and mounting it to unmultiply
 * it a frame later pays the cost and keeps the churn. So the answer is stored with the
 * element it describes, and a new element starts outside the band in the same state write
 * that names it.
 */
export function useNearViewport(options: {
  margin?: number;
  /** The scrolling ancestor the band is measured against, for an element inside one. */
  root?: (element: Element) => Element | null;
} = {}): { ref: RefCallback<Element>; near: boolean } {
  const { margin = NEAR_VIEWPORT_MARGIN_PX, root } = options;
  const [target, setTarget] = useState<{ element: Element | null; near: boolean }>({
    element: null,
    near: false,
  });
  /**
   * The element this hook holds right now, written as the ref is attached.
   *
   * A record can be queued by an element's observer before React runs the effect cleanup
   * that disconnects it, and a report about an element the caller has let go must not be
   * the answer for the element that replaced it. The state is read at render time, so the
   * check that has to be synchronous with the commit lives here.
   */
  const currentRef = useRef<Element | null>(null);
  const ref = useCallback<RefCallback<Element>>((element) => {
    if (element === null) {
      // A detach is not a new element. React hands the callback `null` when a node leaves
      // the tree, and a node that is re-parented comes back as the same element: clearing
      // the answer here would tear a preview frame down and rebuild it for a move, which
      // is the cost this hook is written to avoid. The component's own teardown
      // disconnects the observer, so nothing keeps watching a node that is gone.
      currentRef.current = null;
      return;
    }
    currentRef.current = element;
    // The same element re-attached is the same state object, so React does not render; a
    // new element takes a fresh `near: false` with it, in the write that names it.
    setTarget((prev) => (prev.element === element ? prev : { element, near: false }));
  }, []);
  const node = target.element;

  useEffect(() => {
    if (!node) return;
    if (typeof IntersectionObserver === "undefined") {
      // No observer means no band to answer with; the caller's view stays mounted.
      setTarget((prev) => (prev.element === node && prev.near ? prev : { element: node, near: true }));
      return;
    }
    const container = root?.(node) ?? null;
    const observer = new IntersectionObserver(
      (records) => {
        for (const record of records) {
          if (record.target !== currentRef.current) continue;
          setTarget((prev) => (prev.element === record.target && prev.near === record.isIntersecting
            ? prev
            : { element: record.target, near: record.isIntersecting }));
        }
      },
      { root: container, rootMargin: `${margin}px 0px` },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [node, margin, root]);

  return { ref, near: target.near };
}

/**
 * The transcript's own scroller, for a card inside one.
 *
 * A scroller clips, so the band a heavy view is mounted for is measured against the
 * scroller and not the window: `.chat-scroll-container` is the chat's scrollport, and
 * the class is the one the chat's own scroll anchoring and its e2e probes measure. A
 * preview that is not in a chat (a panel's markdown preview) has no scroller here, and
 * the window answers for it.
 */
export const chatScrollRoot = (element: Element): Element | null => element.closest(".chat-scroll-container");
