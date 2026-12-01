"use client";

import { useCallback, useEffect, useState, type RefCallback } from "react";

/**
 * The band around the viewport a heavy, on-demand view is built for.
 *
 * Generous on purpose: 1200 px is several screens, so a preview is ready before the
 * reader's scrollbar reaches it, and a normal scroll never shows an empty box. It is
 * also far enough that the frames of a long transcript are released once the reader
 * has genuinely moved away from them, rather than a screen later.
 */
export const NEAR_VIEWPORT_MARGIN_PX = 1200;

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
 * the scrolling ancestor makes the margin mean what it says: 1200 px of transcript
 * above and below, in each direction.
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
 */
export function useNearViewport(options: {
  margin?: number;
  /** The scrolling ancestor the band is measured against, for an element inside one. */
  root?: (element: Element) => Element | null;
} = {}): { ref: RefCallback<Element>; near: boolean } {
  const { margin = NEAR_VIEWPORT_MARGIN_PX, root } = options;
  const [node, setNode] = useState<Element | null>(null);
  const [near, setNear] = useState(false);
  const ref = useCallback<RefCallback<Element>>((element) => {
    setNode(element);
  }, []);

  useEffect(() => {
    if (!node) return;
    if (typeof IntersectionObserver === "undefined") {
      // No observer means no band to answer with; the caller's view stays mounted.
      setNear(true);
      return;
    }
    const container = root?.(node) ?? null;
    const observer = new IntersectionObserver(
      (records) => {
        for (const record of records) {
          if (record.target === node) setNear(record.isIntersecting);
        }
      },
      { root: container, rootMargin: `${margin}px 0px` },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [node, margin, root]);

  return { ref, near };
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
