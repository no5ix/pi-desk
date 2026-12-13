"use client";

import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import {
  MENU_MAX_HEIGHT_PX,
  menuExpectedHeight,
  menuRoomOnSide,
  placeMenuWithinViewport,
  visibleViewportBox,
  type MenuAnchor,
  type MenuSide,
} from "@/lib/menu-placement";
import type { HorizontalBox } from "@/lib/composer-panel-placement";

/**
 * Positions a fixed-position menu next to its anchor using the menu's real
 * measured size, so a menu near the bottom of the window flips upward instead
 * of running off the screen. The measurement runs in a layout effect, so the
 * corrected position is applied before the browser paints.
 *
 * Three rules keep the panel where the screen can show it:
 * - the box is the **visual viewport** (`visibleViewportBox`), not `window.innerWidth/
 *   innerHeight`: on a phone the layout viewport keeps its full height while the keyboard
 *   covers half of it, and a menu placed by that height lands under the keyboard — the report
 *   "on mobile, clicking the name pops a panel outside of the window".
 * - a `boundary` (the bottom of the app's own chrome, e.g. `getTopbarBoundary`) is the lowest
 *   y the menu's top edge may sit at, and it shrinks the panel's cap: rows under the header are
 *   rows no scroll reaches.
 * - the **first** placement is for the height the menu settles at
 *   (`menuExpectedHeight`), not the shape it is born at (a loading skeleton, a
 *   list a fetch has not filled). Placing from the born shape picks a side and a
 *   top that the real list does not fit, and the panel jumps as the list lands —
 *   the flash the user saw on the composer's branch chip.
 * - the **side** is remembered for the menu's whole life. A height change may
 *   move the far edge (the list growing away from its anchor, as a native menu
 *   does); it must never flip the panel to the other side mid-flight. A caller may
 *   **force** the side (`side: "above"`): the composer's branch chip on a phone sits at the
 *   bottom of the screen, so a panel placed by the room alone lands under the browser's chrome
 *   and its last rows are unreachable — the report "the branch picker should always pop out
 *   upwards". A forced side is kept through every re-place, so the list arriving does not move it.
 * - an upward menu may be **pinned** to the top (`pinToTop: true`): on a phone the chip is at the
 *   bottom of the screen and the software keyboard takes the band under it, so a panel anchored to
 *   the chip is a panel whose field and its buttons sit under the keys. Pinned, the panel's top
 *   edge is the chrome above it (the conversation header) and its cap is the room the visible box
 *   leaves — a sheet under the header, in one rectangle, with the keyboard never in it. That is
 *   the phone's branch and worktree panel: "this panel should show up below the conversation
 *   header, don't overlap with the keyboard below".
 *
 * - a `horizontalBounds` box (the conversation column) narrows the **side to side** clamp. The box
 *   `placeMenuWithinViewport` is asked with is the visible viewport, and a menu portalled to
 *   `document.body` is outside the column in the DOM: placed by the window alone, the composer's
 *   branch panel landed over the sidebar — a panel wider than the conversation column, hanging
 *   into a surface that clips it and paints above it. The measured pass re-runs this every time
 *   the panel's box changes, so the clamp holds for the width the panel settles at, not only for
 *   the width the owner guessed when it opened.
 *
 * Alongside the position the hook returns `maxHeight`: the room the menu has on the side it sits
 * on, which the owner writes into the panel's `max-height` (the panel's own cap and this, the
 * shorter). A cap the placement does not know about is a panel that runs off the screen.
 *
 * It also returns `settled`: whether a placement came from the menu's **measured** box (`true`) or
 * from the cap floor standing in for a list still in flight (`false`). An owner that wants one
 * visible rectangle keeps its panel hidden until the placement is settled: a panel revealed on a
 * cap-floor placement is a panel the measured height then moves — the phone's branch list, "then it
 * would move slightly down". Every re-run of the placement effect is followed by the
 * `ResizeObserver`'s own callback, so a settled placement always arrives and a hidden panel cannot
 * strand itself.
 */
export function useMenuPlacement(
  anchor: MenuAnchor | null,
  menuRef: RefObject<HTMLElement | null>,
  options: {
    growing?: boolean;
    boundary?: (element: HTMLElement) => number;
    horizontalBounds?: (element: HTMLElement) => HorizontalBox | null;
    side?: MenuSide;
    pinToTop?: boolean;
  } = {},
): { top: number; left: number; maxHeight: number; settled: boolean } | null {
  const [position, setPosition] = useState<{ top: number; left: number; maxHeight: number; settled: boolean } | null>(null);
  const sideRef = useRef<MenuSide | null>(null);
  const firstRef = useRef(true);

  useLayoutEffect(() => {
    const element = menuRef.current;
    if (!element || !anchor) {
      sideRef.current = null;
      setPosition(null);
      return;
    }
    sideRef.current = null;
    firstRef.current = true;
    const place = () => {
      // The menu's layout box, never `getBoundingClientRect()`: the menu grows into view with a
      // scale animation (`native-popover-in` / `app-pop-in`, `scale(0.985)`), and a rect taken
      // mid-animation is a narrower box than the menu. A right-aligned left edge computed from
      // that width overshoots the anchor, and the panel slides back when a later pass measures
      // the settled box — the header's More menu "pops out and then moves left slightly". Same
      // rule as components/TopbarTip.tsx.
      const measuredWidth = element.offsetWidth;
      const measuredHeight = element.offsetHeight;
      const box = visibleViewportBox();
      const topLimit = options.boundary?.(element) ?? 0;
      // The cap floor is in force while the menu is *born* and while it is
      // `growing` (a list a fetch has not filled): the panel is placed for the
      // height its content settles at, so the frame the user first sees is the
      // frame the content lands in. Once the content is final, the measured
      // height rules, and a short list sits against its anchor.
      const capFloor = firstRef.current || options.growing
        ? menuExpectedHeight(box.height, MENU_MAX_HEIGHT_PX)
        : 0;
      // Is this pass placed for a height the content has not earned yet (born, or a list in flight)?
      const provisional = firstRef.current || options.growing;
      const height = Math.max(measuredHeight, capFloor);
      const next = placeMenuWithinViewport(
        anchor,
        { width: measuredWidth, height },
        box,
        { side: sideRef.current ?? options.side, topLimit, pinToTop: options.pinToTop },
      );
      // The room the panel has on the side it chose. Written into its `max-height`, this is
      // what keeps a long list inside the visible box: a panel placed for 420px in a phone's
      // 400px-tall visible box has rows under the keyboard.
      const room = menuRoomOnSide(anchor, next.side, box, { topLimit });
      // Side to side, the surface the menu belongs to wins over the window. A panel wider than
      // the box starts at its left edge and its owner's `max-width` is what keeps it inside.
      const bounds = options.horizontalBounds?.(element) ?? null;
      const left = bounds && measuredWidth > 0
        ? Math.min(Math.max(next.left, bounds.left), Math.max(bounds.left, bounds.right - measuredWidth))
        : next.left;
      sideRef.current = next.side;
      firstRef.current = false;
      // `settled`: this placement is the measured box, not the cap floor's guess. The owner that
      // paints one rectangle stays hidden until a pass reports it.
      const settled = !provisional;
      setPosition((current) => (
        current
        && current.top === next.top
        && current.left === left
        && current.maxHeight === room
        && current.settled === settled
          ? current
          : { top: next.top, left, maxHeight: room, settled }
      ));
    };
    place();
    // The menu's height changes when it switches page (actions -> branches).
    const observer = new ResizeObserver(place);
    observer.observe(element);
    window.addEventListener("resize", place);
    // The keyboard. On iOS the layout viewport does not move, so a `resize` on `window`
    // never fires for a keyboard; the visual viewport's own events are the only news.
    const visual = typeof window === "undefined" ? null : window.visualViewport;
    visual?.addEventListener("resize", place);
    visual?.addEventListener("scroll", place);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
      visual?.removeEventListener("resize", place);
      visual?.removeEventListener("scroll", place);
    };
  }, [anchor, menuRef, options.growing, options.boundary, options.horizontalBounds, options.side, options.pinToTop]);

  return position;
}
