"use client";

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

/**
 * A row above the composer card that OPENS when it gains content and CLOSES when it loses it.
 *
 * The image previews and the armed Send Later moment live in the band the composer floats over
 * the transcript's tail. That band is what moves the conversation: the message list ends with a
 * spacer of the composer's live height and the view is pinned to the tail (the ResizeObserver in
 * `components/ChatWindow.tsx`), so a row that appears — or leaves — in ONE frame moves the chat
 * body by the row in one frame. `app/native-theme.css` opens and closes the row's grid track over
 * `--dur-prepare-row`, and the observer follows it frame by frame, so the transcript rises and
 * settles on the same curve.
 *
 * The closing half is the reason this component exists: React removes a node the frame its
 * condition goes false, and a grid track with no content has no height to animate — `1fr` of an
 * empty box is zero — so the space collapses in one frame and the tail snaps. The row therefore
 * keeps the content it had mounted for the length of the closing animation, then drops it. The
 * content is the last React element it rendered while open (`ReactElement` props are an immutable
 * snapshot, so a preview that is already off the composer's state list is what the closing row
 * shows).
 */

/** The close must outlast `--dur-prepare-row` (220ms in app/native-theme.css); the margin is a
 *  couple of frames. A timer, not `animationend`: under `prefers-reduced-motion: reduce` the
 *  animation is switched off, so an event-driven unmount would never arrive and a removed
 *  preview would sit in the composer for ever. */
export const PREPARE_ROW_ANIM_MS = 220;
const CLOSE_SETTLE_MS = PREPARE_ROW_ANIM_MS + 40;

export function ComposerPrepareRow({
  open,
  children,
  className,
}: {
  /** Whether the row has content to show. The row opens on the frame it becomes true and closes
   *  on the frame it becomes false, keeping the content it held while it closes. */
  open: boolean;
  children: ReactNode;
  className?: string;
}) {
  const [show, setShow] = useState(open);
  const [closing, setClosing] = useState(false);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The content to close on. Written during render, which is what makes the closing row show the
  // previews that were just removed: the React elements captured them as props.
  const openChildrenRef = useRef<ReactNode>(null);
  if (open) openChildrenRef.current = children;

  const wasOpenRef = useRef(open);
  useLayoutEffect(() => {
    const wasOpen = wasOpenRef.current;
    wasOpenRef.current = open;
    if (open) {
      // Opening, or a close interrupted mid-flight: the row is open again, so the timer and the
      // closing state go away and the open animation restarts with the `is-open` class.
      if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
      setShow(true);
      setClosing(false);
      return;
    }
    if (!wasOpen) return;
    setClosing(true);
    if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    // Under `prefers-reduced-motion: reduce` the CSS switches the closing animation off,
    // so the settle timer's only job is unmounting the ghost. Keeping the removed row
    // on screen for 260ms to imitate an animation that will never paint is the snap
    // with a delay; the reduced-motion reader wants the space back now.
    const reduced = typeof window !== "undefined"
      && typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      setShow(false);
      setClosing(false);
    }, reduced ? 0 : CLOSE_SETTLE_MS);
  }, [open]);

  useEffect(() => () => {
    if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    closeTimerRef.current = null;
  }, []);

  const classes = ["composer-prepare-row"];
  if (open) classes.push("is-open");
  if (closing) classes.push("is-closing");
  if (className) classes.push(className);

  return (
    <div className={classes.join(" ")}>
      {/* The clipped item. It carries no padding of its own on purpose: app/native-theme.css
          explains why a padded box floors a 0fr track and stops the close half way. */}
      <div className="composer-prepare-row-inner">
        {show ? (open ? children : openChildrenRef.current) : null}
      </div>
    </div>
  );
}
