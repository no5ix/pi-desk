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
 *
 * Alongside the position the hook returns `maxHeight`: the room the menu has on the side it
 * sits on, which the owner writes into the panel's `max-height` (the panel's own cap and this,
 * the shorter). A cap the placement does not know about is a panel that runs off the screen.
 */
export function useMenuPlacement(
  anchor: MenuAnchor | null,
  menuRef: RefObject<HTMLElement | null>,
  options: { growing?: boolean; boundary?: (element: HTMLElement) => number; side?: MenuSide } = {},
): { top: number; left: number; maxHeight: number } | null {
  const [position, setPosition] = useState<{ top: number; left: number; maxHeight: number } | null>(null);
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
      const rect = element.getBoundingClientRect();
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
      const height = Math.max(rect.height, capFloor);
      const next = placeMenuWithinViewport(
        anchor,
        { width: rect.width, height },
        box,
        { side: sideRef.current ?? options.side, topLimit },
      );
      // The room the panel has on the side it chose. Written into its `max-height`, this is
      // what keeps a long list inside the visible box: a panel placed for 420px in a phone's
      // 400px-tall visible box has rows under the keyboard.
      const room = menuRoomOnSide(anchor, next.side, box, { topLimit });
      sideRef.current = next.side;
      firstRef.current = false;
      setPosition((current) => (
        current
        && current.top === next.top
        && current.left === next.left
        && current.maxHeight === room
          ? current
          : { top: next.top, left: next.left, maxHeight: room }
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
  }, [anchor, menuRef, options.growing, options.boundary, options.side]);

  return position;
}
