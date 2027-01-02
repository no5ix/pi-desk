"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { isImeComposing } from "@/lib/ime";

interface ImagePreviewProps {
  src: string;
  alt?: string;
  children: React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
}

/** A swipe is a swipe, on a finger and on a trackpad alike: the distance that counts
 *  as "the user meant to turn the page". Below it, a press that ends where it began is
 *  a tap, and a tap on the image closes the overlay. */
const SWIPE_MIN_PX = 40;
/** A trackpad's momentum sends a stream of wheel events per gesture. Keep the gesture
 *  locked until that stream has been quiet briefly, so a later deliberate swipe works
 *  without allowing the momentum tail to turn another page. */
const WHEEL_STEP_PX = 60;
const WHEEL_GESTURE_END_MS = 500;
const WHEEL_RESTART_MIN_PX = 45;
const WHEEL_RESTART_FACTOR = 1.5;

interface GalleryItem {
  src: string;
  alt: string;
}

export function ImagePreview({ src, alt = "", children, className, style }: ImagePreviewProps) {
  const { t } = useI18n();
  const previewLabel = t("chat.previewImage");
  const triggerLabel = alt.trim() ? `${previewLabel}: ${alt}` : previewLabel;
  const [open, setOpen] = useState(false);
  const [index, setIndex] = useState(0);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  // The images of the open preview, in the order the conversation shows them.
  const [gallery, setGallery] = useState<GalleryItem[]>([{ src, alt }]);
  const swipeRef = useRef<{ x: number; y: number; id: number; target: HTMLImageElement } | null>(null);
  const swipedRef = useRef(false);
  const wheelRef = useRef({ acc: 0, lastEventAt: 0, lastDeltaX: 0, locked: false });
  const pendingWheelDirectionRef = useRef<-1 | 1 | null>(null);
  const [transitionDirection, setTransitionDirection] = useState<-1 | 0 | 1>(0);
  const isAnimatingRef = useRef(false);
  const transitionTimerRef = useRef<number | null>(null);

  /** The previews this one travels with: the gallery container if there is one, the
   *  rendered document a markdown image sits in, and otherwise the row it stands in.
   *  Read from the DOM at the moment the overlay opens, because the conversation is
   *  what decides the order — an image's neighbours are its siblings in the page, not
   *  a list a caller has to keep in step. */
  const collectGallery = useCallback((): GalleryItem[] => {
    const trigger = triggerRef.current;
    if (!trigger) return [{ src, alt }];
    const scope: ParentNode =
      trigger.closest<HTMLElement>("[data-image-gallery], .markdown-body, .message-assistant, .message-user")
      ?? trigger.parentElement
      ?? document;
    const nodes = Array.from(scope.querySelectorAll<HTMLElement>("[data-image-preview-src]"));
    if (nodes.length < 2) return [{ src, alt }];
    const items = nodes
      .map((node) => ({ src: node.dataset.imagePreviewSrc ?? "", alt: node.dataset.imagePreviewAlt ?? "" }))
      .filter((item) => item.src.length > 0);
    const at = nodes.findIndex((node) => node.dataset.imagePreviewSrc === src);
    setIndex(at >= 0 ? at : 0);
    return items.length > 1 ? items : [{ src, alt }];
  }, [src, alt]);

  useEffect(() => {
    if (!open) return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    const trigger = triggerRef.current;

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    dialog.showModal();
    closeButtonRef.current?.focus({ preventScroll: true });

    return () => {
      document.body.style.overflow = previousOverflow;
      if (dialog.open) dialog.close();
      if (trigger?.isConnected) {
        trigger.focus({ preventScroll: true });
      }
    };
  }, [open]);

  const openPreview = () => {
    if (transitionTimerRef.current !== null) window.clearTimeout(transitionTimerRef.current);
    transitionTimerRef.current = null;
    isAnimatingRef.current = false;
    setTransitionDirection(0);
    wheelRef.current = { acc: 0, lastEventAt: 0, lastDeltaX: 0, locked: false };
    pendingWheelDirectionRef.current = null;
    setGallery(collectGallery());
    setOpen(true);
  };

  const closePreview = () => {
    if (transitionTimerRef.current !== null) window.clearTimeout(transitionTimerRef.current);
    transitionTimerRef.current = null;
    isAnimatingRef.current = false;
    swipeRef.current = null;
    pendingWheelDirectionRef.current = null;
    setTransitionDirection(0);
    if (dialogRef.current?.open) dialogRef.current.close();
    setOpen(false);
  };

  const count = gallery.length;
  const current = gallery[Math.min(index, count - 1)] ?? { src, alt };
  const previous = gallery[(index - 1 + count) % count] ?? current;
  const next = gallery[(index + 1) % count] ?? current;

  // One controller arbitrates every navigation source. The ref locks synchronously,
  // before React has rendered the transition state, so a burst of events cannot queue
  // multiple index changes against the same frame.
  const finishTransition = useCallback((direction: -1 | 1) => {
    if (!isAnimatingRef.current) return;
    isAnimatingRef.current = false;
    if (transitionTimerRef.current !== null) window.clearTimeout(transitionTimerRef.current);
    transitionTimerRef.current = null;
    setIndex((value) => (value + direction + count) % count);
    setTransitionDirection(0);
  }, [count]);

  const step = useCallback((delta: number) => {
    if (count < 2 || isAnimatingRef.current) return;
    const direction: -1 | 1 = delta < 0 ? -1 : 1;
    isAnimatingRef.current = true;
    setTransitionDirection(direction);
    // transitionend is the primary completion signal. This fallback handles browsers
    // that suppress it (for example when reduced motion changes during the transition).
    transitionTimerRef.current = window.setTimeout(() => finishTransition(direction), 360);
  }, [count, finishTransition]);

  useEffect(() => () => {
    if (transitionTimerRef.current !== null) window.clearTimeout(transitionTimerRef.current);
  }, []);

  // A wheel gesture includes its momentum tail, even when events arrive after the
  // image transition has finished. Momentum decays, while a fresh physical flick
  // accelerates or reverses; use that shape as well as a quiet timeout to distinguish
  // them, since trackpad event streams do not expose reliable gesture boundaries.
  useEffect(() => {
    if (!open) return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    const onWheel = (event: WheelEvent) => {
      if (count < 2 || Math.abs(event.deltaX) <= Math.abs(event.deltaY)) return;
      const now = Date.now();
      const wheel = wheelRef.current;

      if (wheel.locked) {
        const quietFor = now - wheel.lastEventAt;
        const magnitude = Math.abs(event.deltaX);
        const previousMagnitude = Math.abs(wheel.lastDeltaX);
        const reversed = Math.sign(event.deltaX) !== Math.sign(wheel.lastDeltaX)
          && magnitude >= WHEEL_RESTART_MIN_PX;
        const accelerated = magnitude >= WHEEL_RESTART_MIN_PX
          && magnitude >= previousMagnitude * WHEEL_RESTART_FACTOR;

        // Momentum normally decays. A clear acceleration or direction reversal
        // identifies a fresh physical swipe even if WebKit keeps the wheel stream
        // alive longer than the quiet timeout.
        if (quietFor < WHEEL_GESTURE_END_MS && !reversed && !accelerated) {
          wheel.lastEventAt = now;
          wheel.lastDeltaX = event.deltaX;
          return;
        }
        wheel.acc = 0;
        wheel.locked = false;
      } else if (now - wheel.lastEventAt >= WHEEL_GESTURE_END_MS) {
        wheel.acc = 0;
      }
      wheel.lastEventAt = now;
      wheel.lastDeltaX = event.deltaX;

      wheel.acc += event.deltaX;
      if (Math.abs(wheel.acc) < WHEEL_STEP_PX) return;
      const direction: -1 | 1 = wheel.acc > 0 ? 1 : -1;
      wheel.acc = 0;
      wheel.locked = true;

      // A deliberate second flick can begin before the previous 240ms slide ends.
      // Preserve that one turn and run it as soon as the current animation settles.
      if (isAnimatingRef.current) {
        pendingWheelDirectionRef.current = direction;
        return;
      }
      step(direction);
    };
    dialog.addEventListener("wheel", onWheel, { passive: true });
    return () => dialog.removeEventListener("wheel", onWheel);
  }, [open, count, step]);

  useEffect(() => {
    if (!open || transitionDirection !== 0 || isAnimatingRef.current || pendingWheelDirectionRef.current === null) return;
    const direction = pendingWheelDirectionRef.current;
    pendingWheelDirectionRef.current = null;
    const timer = window.setTimeout(() => step(direction), 0);
    return () => window.clearTimeout(timer);
  }, [open, transitionDirection, step]);

  // Neighbours are fetched while the current image is being looked at, so a swipe
  // reveals a picture that is already there.
  useEffect(() => {
    if (!open || count < 2) return;
    for (const delta of [1, -1]) {
      const next = gallery[(index + delta + count) % count];
      if (next?.src) {
        const image = new window.Image();
        image.src = next.src;
      }
    }
  }, [open, gallery, index, count]);

  const onPointerDown = (event: React.PointerEvent<HTMLDialogElement>) => {
    if (event.pointerType === "mouse" || !event.isPrimary || swipeRef.current || isAnimatingRef.current) return;
    if (!(event.target instanceof HTMLImageElement) || !event.target.classList.contains("image-preview-image")) return;
    swipeRef.current = { x: event.clientX, y: event.clientY, id: event.pointerId, target: event.target };
    swipedRef.current = false;
    // Capture on the image itself so the post-swipe click is still delivered to its
    // tap handler (capturing on the dialog would turn it into a backdrop click).
    try {
      event.target.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic test events and a few embedded browsers may reject capture.
    }
  };

  const onPointerUp = (event: React.PointerEvent<HTMLDialogElement>) => {
    const start = swipeRef.current;
    if (!start || start.id !== event.pointerId) return;
    swipeRef.current = null;
    try {
      if (start.target.hasPointerCapture(event.pointerId)) {
        start.target.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Capture may already have been released by the browser.
    }
    if (!event.isPrimary) return;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    if (Math.abs(dx) < SWIPE_MIN_PX || Math.abs(dx) < Math.abs(dy) * 1.5) return;
    // The browser dispatches a click after pointerup. Consume that click so a swipe
    // cannot also be interpreted as the image's tap-to-close gesture.
    swipedRef.current = true;
    window.setTimeout(() => { swipedRef.current = false; }, 0);
    step(dx < 0 ? 1 : -1);
  };

  const onPointerCancel = (event: React.PointerEvent<HTMLDialogElement>) => {
    if (swipeRef.current?.id === event.pointerId) swipeRef.current = null;
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLDialogElement>) => {
    if (isImeComposing(event)) return;
    // Escape belongs to this overlay: it is answered here, and stopped, so the app's
    // global Escape (stop the running agent) does not fire behind it. The arrows are the
    // ring's, and only when there is a ring.
    if (event.key !== "Escape") {
      if (count < 2) return;
      if (event.key === "ArrowRight") {
        event.preventDefault();
        step(1);
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        step(-1);
      }
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    closePreview();
  };

  const counter = useMemo(
    () => (count > 1 ? `${index + 1} / ${count}` : null),
    [count, index],
  );

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={className}
        data-image-preview-src={src}
        data-image-preview-alt={alt || undefined}
        style={{
          display: "block",
          padding: 0,
          border: "none",
          background: "none",
          color: "inherit",
          cursor: "zoom-in",
          ...style,
        }}
        onClick={openPreview}
        aria-label={triggerLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={previewLabel}
      >
        {children}
      </button>
      {open && (
        <dialog
          ref={dialogRef}
          className="image-preview-dialog"
          data-count={count}
          aria-label={t("chat.previewImage")}
          onCancel={(event) => {
            event.preventDefault();
            event.stopPropagation();
            closePreview();
          }}
          onKeyDown={onKeyDown}
          onPointerDown={onPointerDown}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerCancel}
          onLostPointerCapture={onPointerCancel}
          onClick={() => {
            // Any click in the open preview dismisses it. The synthetic click after
            // a completed touch swipe belongs to that gesture, not to dismissal.
            if (swipedRef.current) {
              swipedRef.current = false;
              return;
            }
            closePreview();
          }}
        >
          <div className="image-preview-stage">
            <div
              className="image-preview-track"
              data-transitioning={transitionDirection !== 0}
              data-direction={transitionDirection}
              onTransitionEnd={(event) => {
                if (event.target === event.currentTarget && event.propertyName === "transform" && transitionDirection !== 0) {
                  finishTransition(transitionDirection);
                }
              }}
            >
              <div className="image-preview-slide">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img className="image-preview-neighbor" src={previous.src} alt="" aria-hidden="true" draggable={false}/>
              </div>
              {/* Keep the current image as the named, clickable centre slide. */}
              <div className="image-preview-slide">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  className="image-preview-image"
                  data-image-preview-current
                  src={current.src}
                  alt={current.alt}
                  draggable={false}
                />
              </div>
              <div className="image-preview-slide">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img className="image-preview-neighbor" src={next.src} alt="" aria-hidden="true" draggable={false}/>
              </div>
            </div>
          </div>
          {counter && (
            <span className="image-preview-count" aria-live="polite">{counter}</span>
          )}
          {/* No direction plates: the ring is travelled by the hand — a swipe, a
              trackpad flick, the arrow keys — and the picture's own count says where it
              is. Two big white discs over the user's photo covered the very thing they
              were looking at, and they sat on top of the image's own tap-to-close area. */}
          <button
            ref={closeButtonRef}
            type="button"
            className="image-preview-close"
            onClick={closePreview}
            aria-label={t("chat.close")}
            title={t("chat.close")}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
              <path d="M6 6l12 12M18 6 6 18" />
            </svg>
          </button>
        </dialog>
      )}
    </>
  );
}
