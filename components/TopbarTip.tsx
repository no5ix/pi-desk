"use client";

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react";
import { popClass, usePopTransition } from "@/hooks/usePopTransition";
import { useI18n } from "@/hooks/useI18n";

export const TIP_GAP = 6;
/** The tip never touches the window's edge. */
export const TIP_MARGIN = 8;
/** A tip wider than this is clamped; long names and paths wrap instead of cutting. */
export const TIP_MAX_WIDTH = 420;
/** The width assumed before the tip has been laid out, so the first placement is a
 *  viewport-safe guess and never a jump. */
const TIP_FALLBACK_WIDTH = 240;

/** The edge of the tip that belongs to the control it explains: the edge the entrance grows
 *  from, and the edge a width change keeps where it is. */
export type TopbarTipOrigin = "left" | "right";

export interface TopbarTipPosition {
  top: number;
  left: number;
  origin: TopbarTipOrigin;
  /** Placed above its control, because the window ran out under it. */
  above: boolean;
}

/** The beat a `Copied` notice stays: long enough to read, short enough to leave. */
const COPIED_NOTICE_MS = 1400;

/**
 * Can this device hover at all? `(hover: none)` is the phone, and the question is asked of
 * the device, not of the gesture, because the gesture cannot be trusted on WebKit: **iOS
 * Safari dispatches a tap's `click` as a plain `MouseEvent`, never a `PointerEvent`** (WebKit
 * bug 239810), so `event.pointerType` is `undefined` on an iPhone. A rule that asks only
 * `pointerType === "touch"` sends the iPhone's tap down the desktop's branch: the action runs
 * and the tip never mounts, which is the report "the tip still didn't show up when I click on
 * my mobile Safari".
 */
export function deviceCanHover(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    && window.matchMedia("(hover: hover)").matches;
}

/**
 * The conversation header's tips, shared by the branch chip and the project chip.
 *
 * Both labels get cut in a narrow window, and a native `title` cannot carry them:
 * Safari once showed the raw i18n key (the key was missing from every catalogue), and
 * on a phone a native tooltip never opens at all — so the full value was unreachable
 * exactly where the row cut it. The tip is the app's own surface, opened by hover,
 * focus **or a tap**, closed by Escape or a tap elsewhere.
 *
 * Its value never ellipsizes: the surface is `min(70vw, 420px)` and the text wraps, so
 * a long branch name and a long path read complete on a 390px phone too. The tip exists
 * to carry what the row could not fit — cutting it in the tip defeats the point.
 *
 * Placement is asked of the tip's **layout** box (`offsetWidth`/`offsetHeight`), never of
 * `getBoundingClientRect()`: the tip grows into view, and a rect taken mid-animation is a
 * narrower box than the tip is, so the viewport clamp was computed from the wrong width and
 * the panel slid sideways as the animation finished — the context tip, last control on a
 * phone's row, "pops out and then moves left slightly". The layout box is transform-free, so
 * the first placement is the final one, and the placement follows the tip whenever its
 * content reflows (the context tip's second row appears when the window is known) without
 * moving the edge the tip is anchored to.
 */
export function useTopbarTip<T extends HTMLElement = HTMLButtonElement>(
  options: {
    /**
     * What a click on the control does, next to opening the tip: the header's chips put their
     * value on the clipboard (the folder path, the branch name). **A finger's tap is the same
     * gesture** — the report was "I click the branch name and the project name on my phone and
     * nothing happens", because the phone's tap opened a tip and copied nothing while the
     * desktop's click copied. A tap runs the action and pins the tip open (never toggled shut:
     * the `Copied` answer lives in the tip, so a tap that closed it would hide its own answer).
     * The iPhone's click names no pointer type at all, so the pin is also asked of the device
     * (`deviceCanHover`), and a keyboard's Enter is a click, so a focused chip copies too.
     *
     * The action belongs to the control, not to the tip: the tip is the readout, and the app's
     * rule is that a readout carries no control the pointer has to aim at.
     *
     * Return `false` (or reject) when the action did not happen: the tip's `Copied` line is a
     * claim about the clipboard and is never shown for a copy that failed.
     */
    activate?: () => boolean | void | Promise<boolean | void>;
  } = {},
) {
  const anchorRef = useRef<T>(null);
  const tipRef = useRef<HTMLSpanElement>(null);
  const tipId = useId();
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  // A phone has no hover: the tap is what opens the tip, and it stays until the user
  // taps it again, taps away, or presses Escape.
  const [pinned, setPinned] = useState(false);
  const [pos, setPos] = useState<TopbarTipPosition | null>(null);
  // The beat after a click that copied: the tip says `Copied`, so the clipboard gets an answer
  // without a toast over the conversation. Cleared on its own timer and on unmount.
  const [copied, setCopied] = useState(false);
  const copiedTimerRef = useRef<number | null>(null);
  const open = pinned || hovered || focused;
  // The tip is mounted on hover, focus or a tap and unmounted when all three let go. Held
  // for the shared exit animation (hooks/usePopTransition.ts), it fades the way it came in
  // instead of blinking out when the pointer leaves the chip.
  const pop = usePopTransition(open);

  const place = useCallback(() => {
    const anchor = anchorRef.current;
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    // The layout box, not the animated rect: see the note above.
    const width = tipRef.current?.offsetWidth ?? TIP_FALLBACK_WIDTH;
    const height = tipRef.current?.offsetHeight ?? 0;
    const left = Math.min(
      Math.max(TIP_MARGIN, rect.left),
      Math.max(TIP_MARGIN, window.innerWidth - width - TIP_MARGIN),
    );
    // Below the control, unless the window runs out under it: a tip that is cut by
    // the bottom edge carries nothing, and the list's last rows are exactly where a
    // tip is wanted most. Above is the same tip, placed the other way.
    const fitsBelow = rect.bottom + TIP_GAP + height <= window.innerHeight - TIP_MARGIN;
    const top = fitsBelow ? rect.bottom + TIP_GAP : Math.max(TIP_MARGIN, rect.top - TIP_GAP - height);
    // Clamped off the right edge, the tip's right side is the side under the control, so
    // that is the side its entrance grows from and the side a later width change keeps in
    // place. Under the control (not clamped), the left side is.
    const origin: TopbarTipOrigin = left < rect.left - 0.5 ? "right" : "left";
    setPos((current) => (
      current
      && current.top === top
      && current.left === left
      && current.origin === origin
      && current.above === !fitsBelow
        ? current
        : { top, left, origin, above: !fitsBelow }
    ));
  }, []);

  useLayoutEffect(() => {
    if (!pop.mounted) {
      setPos(null);
      return;
    }
    place();
  }, [open, place, pop.mounted]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (anchorRef.current?.contains(target) || tipRef.current?.contains(target)) return;
      setPinned(false);
      setHovered(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setPinned(false);
      setHovered(false);
      setFocused(false);
      anchorRef.current?.blur();
    };
    const onReflow = () => place();
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onReflow);
    window.addEventListener("scroll", onReflow, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onReflow);
      window.removeEventListener("scroll", onReflow, true);
    };
  }, [open, place]);

  // Follow the tip's own box. Its rows can appear after the open (the context tip's
  // `Window` row arrives with the reading), and a tip whose placement was taken from the
  // first frame's box then hangs out of the viewport with nothing re-asking. The placement
  // is a pure function of the anchor and the layout box, so this re-place is a no-op for a
  // tip that has not changed size — it is not the sideways slide the animation caused.
  useLayoutEffect(() => {
    if (!pop.mounted) return;
    const tip = tipRef.current;
    if (!tip || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => place());
    observer.observe(tip);
    return () => observer.disconnect();
  }, [pop.mounted, place]);

  // The `Copied` beat outlives the tip, not the chip: unmounting (a session switch, a branch
  // switch that drops the chip) cancels the pending clear.
  useEffect(() => () => {
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
  }, []);

  /** Spread onto the label's `<button>`. */
  const triggerProps = {
    ref: anchorRef,
    type: "button" as const,
    "aria-describedby": open ? tipId : undefined,
    onPointerEnter: (event: React.PointerEvent) => {
      // A touch pointer enters and leaves with the tap; the click owns that case.
      if (event.pointerType === "touch") return;
      setHovered(true);
    },
    onPointerLeave: (event: React.PointerEvent) => {
      if (event.pointerType === "touch") return;
      setHovered(false);
    },
    onFocus: () => setFocused(true),
    onBlur: () => setFocused(false),
    onClick: (event: React.MouseEvent) => {
      // One gesture on every device: a click opens the tip (hover already did on a desktop) and
      // runs the control's own action, so the header's labels answer a pointer **and a finger**
      // with their value in the clipboard. A control that asked for no action keeps the tap's
      // toggle: for it, a click is only the way in (the context chip), for a keyboard user and
      // for a pointer that cannot hover.
      // React types a synthetic click as a plain `MouseEvent`; the native click a pointer
      // produced carries the pointer type, and that is the whole question — finger or pointer.
      const pointerType = (event.nativeEvent as PointerEvent | undefined)?.pointerType;
      const activate = options.activate;
      if (!activate) {
        setPinned((current) => !current);
        return;
      }
      // Pin the tip for a gesture that has no hover to open it with, and the pointer type is
      // only half the question: iOS Safari's tap has no `pointerType` at all (see `deviceCanHover`).
      // A tip pinned by a desktop's click is no harm — the pointer is on the chip and hover owns
      // it afterwards — while a phone's tap that mounts nothing shows the reader no answer.
      if (pointerType === "touch" || !deviceCanHover()) setPinned(true);
      void Promise.resolve(activate()).then((ok) => {
        // A copy that failed says nothing: the tip would claim a clipboard it did not touch.
        if (ok === false) return;
        setCopied(true);
        if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = window.setTimeout(() => {
          copiedTimerRef.current = null;
          setCopied(false);
        }, COPIED_NOTICE_MS);
      }, () => {
        // The action threw: same rule as a refused copy — no claim, no notice.
      });
    },
  };

  /** Close what a tap opened. A tip that became a list needs it: picking a row
   *  is the end of the interaction, and a tip left open over the new view reads
   *  as a menu that cannot be dismissed. */  const close = useCallback(() => {
    setPinned(false);
    setHovered(false);
    setFocused(false);
    anchorRef.current?.blur();
  }, []);

  /**
   * Spread onto an anchor that is **not** a button — a span of chips in a list row,
   * a label the reader cannot press.
   *
   * Hover and focus open the tip and let go of it; there is no tap-pinned case, and
   * no `type="button"`: the element this is spread on has its own click (a commit row
   * selects its commit), and a tip that hijacks that gesture is worse than no tip.
   */
  const hoverProps = {
    ref: anchorRef,
    "aria-describedby": open ? tipId : undefined,
    onPointerEnter: (event: React.PointerEvent) => {
      if (event.pointerType === "touch") return;
      setHovered(true);
    },
    onPointerLeave: (event: React.PointerEvent) => {
      if (event.pointerType === "touch") return;
      setHovered(false);
    },
    onFocus: () => setFocused(true),
    onBlur: () => setFocused(false),
  };

  /**
   * Spread onto a **non-button** anchor whose tap **is** the way into the tip (2026-02, by
   * request: "on any device, I should be able to click the error or warning on the git view
   * bottom status bar to see its details, it should pop out the same tip as hovering on the
   * computer"). Hover and focus open the tip and let go of it, as in `hoverProps`; a tap pins
   * it, and it stays until a second tap, a tap away, or Escape — the same pinning rule
   * `triggerProps` uses for a control, without the control's action: the tip is this element's
   * whole answer, so there is nothing else for the press to do.
   */
  const hoverTapProps = {
    ...hoverProps,
    onClick: () => setPinned((current) => !current),
    onKeyDown: (event: React.KeyboardEvent) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        setPinned((current) => !current);
      }
    },
  };

  return { anchorRef, tipRef, tipId, open, pop, pos, copied, triggerProps, hoverProps, hoverTapProps, close };
}

/**
 * The tip's surface. Render it while `useTopbarTip().pop.mounted`, not while `open`: the
 * closing tip is unmounted only when its exit has played. Not in the a11y tree when closed.
 */
export function TopbarTip({
  tipId,
  pos,
  tipRef,
  closing = false,
  children,
}: {
  tipId: string;
  pos: TopbarTipPosition | null;
  tipRef: RefObject<HTMLSpanElement | null>;
  /** The tip animates away: `is-closing` plays the shared exit (app/native-theme.css). */
  closing?: boolean;
  children: ReactNode;
}) {
  return (
    <span
      ref={tipRef}
      id={tipId}
      role="tooltip"
      className={`app-topbar-tip${popClass(closing)}`}
      style={{
        top: pos?.top ?? -9999,
        left: pos?.left ?? -9999,
        maxWidth: `min(70vw, ${TIP_MAX_WIDTH}px)`,
        visibility: pos ? "visible" : "hidden",
        // The tip's entrance: the edge it is anchored to, and the side it rises from. A
        // fade and a 4px rise, never a scale — a tip that scales sweeps its own edges
        // sideways and reads as a panel that will not sit still.
        "--tip-origin-x": pos?.origin === "right" ? "100%" : "0%",
        "--tip-shift": pos?.above ? "-4px" : "4px",
      } as CSSProperties}
    >
      {children}
    </span>
  );
}

/** One tip row: a small label, then the value that must read complete. */
export function TopbarTipRow({ label, value }: { label: string; value: string }) {
  return (
    <>
      <span className="app-topbar-tip-label">{label}</span>
      <span className="app-topbar-tip-value">{value}</span>
    </>
  );
}

/**
 * The tip's copy line, for a control whose click puts its value on the clipboard.
 *
 * A header label gives no sign that it copies — an underline is not what a row of words
 * can wear, and a hidden gesture is a feature nobody finds — so the tip that already
 * names the value says what the click does, and says `Copied` right after it did. The
 * two states share the row's slot, so the tip never shows a promise it has just kept.
 *
 * The hint is shown wherever the control's own `activate` runs, which after the phone fix is
 * on every pointer: a finger's tap copies too, so a phone gets the same promise and the same
 * answer. A control with no action passes no `showHint` and renders no row.
 */
export function TopbarTipCopyRow({ copied, showHint }: { copied: boolean; showHint: boolean }) {
  const { t } = useI18n();
  if (copied) return <span className="app-topbar-tip-copied">{t("chat.tipCopied")}</span>;
  if (!showHint) return null;
  return <span className="app-topbar-tip-hint">{t("chat.tipClickToCopy")}</span>;
}
