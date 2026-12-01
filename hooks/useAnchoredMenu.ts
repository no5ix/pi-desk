"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { isImeComposing } from "@/lib/ime";
import {
  MENU_GAP,
  MENU_MARGIN,
  MENU_MAX_HEIGHT_PX,
  menuExpectedHeight,
  menuMaxHeightCss,
  placeMenuWithinViewport,
  scrollMovesAnchor,
} from "@/lib/menu-placement";
import { usePopTransition } from "./usePopTransition";
import { takeEscape } from "./useKeyboardShortcuts";

export interface AnchoredMenuPos {
  top: number;
  left: number;
}

export interface AnchoredMenu {
  /** The menu's rows are live: true while it is the page's open menu. */
  open: boolean;
  /** Render the menu while true — it is held for the length of the exit animation. */
  mounted: boolean;
  /** True for the exit; the menu puts `is-closing` on itself. */
  closing: boolean;
  /** Where to place it. Non-null exactly while `open`. */
  pos: AnchoredMenuPos | null;
  /**
   * The width the placement was computed with. A menu's rows are sized by the
   * content it names — a project, a file — so the box and the placement must
   * agree: the CSS default (the shared 244px context-menu width) is a floor, and
   * this is the measured number the menu wears.
   */
  width: number;
  /**
   * The height cap the placement was computed with, spelled as CSS. The panel wears
   * it (`components/AppPopoverMenu.tsx`): placement estimated the menu's height from
   * this number, so a box that grows past it lands below the spot it was placed in
   * and the last rows of a long list sit off the screen, unreachable. Cap and
   * estimate are one number, and the list scrolls inside it.
   */
  maxHeight: string;
  menuRef: RefObject<HTMLDivElement | null>;
  /** Open beside `anchor`, or close the menu that anchor opened. */
  toggle: (anchor: HTMLElement) => void;
  close: () => void;
}

/**
 * A fixed-position menu opened from a button, with the app's shared behavior.
 *
 * The tab bar's `+`, the file list's `Open Project/Folder` and the sidebar's
 * `…` all want the same thing: the `app-popover` appear/disappear pair
 * (hooks/usePopTransition.ts), placement inside the window
 * (lib/menu-placement.ts), a close on a pointer outside the button and the
 * menu, on Escape, and on a scroll that carries the **button** away — a chat
 * that scrolls itself on a streamed chunk is not news for a menu in a toolbar
 * (`scrollMovesAnchor` is why). The rows themselves come from
 * `components/AppPopoverMenu.tsx`, which takes the keyboard.
 */
export function useAnchoredMenu(options: { minWidth?: number; maxHeight?: number } = {}): AnchoredMenu {
  const minWidth = options.minWidth ?? 244;
  const maxHeight = options.maxHeight ?? MENU_MAX_HEIGHT_PX;
  // The panel's own cap, as CSS, from the same number `menuExpectedHeight` estimates
  // with: the box settles where it was placed.
  const maxHeightCss = menuMaxHeightCss(maxHeight);
  const [pos, setPos] = useState<AnchoredMenuPos | null>(null);
  const [width, setWidth] = useState(minWidth);
  const open = pos !== null;
  const pop = usePopTransition(open);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const anchorRef = useRef<HTMLElement | null>(null);

  const close = useCallback(() => {
    setPos(null);
    anchorRef.current = null;
  }, []);

  const toggle = useCallback((anchor: HTMLElement) => {
    if (anchorRef.current === anchor) {
      close();
      return;
    }
    anchorRef.current = anchor;
    const rect = anchor.getBoundingClientRect();
    const width = Math.max(minWidth, Math.round(rect.width));
    const height = menuExpectedHeight(window.innerHeight, maxHeight);
    // `placeMenuWithinViewport` puts a menu's right edge on the anchor's, so an
    // anchored-left menu is asked for a right edge at `left + width`.
    const placed = placeMenuWithinViewport(
      { top: rect.top, bottom: rect.bottom, right: rect.left + width },
      { width, height },
      { width: window.innerWidth, height: window.innerHeight },
      { gap: MENU_GAP, margin: MENU_MARGIN },
    );
    setWidth(width);
    setPos({ top: placed.top, left: placed.left });
  }, [close, maxHeight, minWidth]);

  useEffect(() => {
    if (!open) return;
    const closeMenu = () => {
      setPos(null);
      anchorRef.current = null;
    };
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (menuRef.current?.contains(target)) return;
      if (anchorRef.current?.contains(target)) return;
      closeMenu();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isImeComposing(event)) {
        // The menu took the key: closing it is the whole gesture. Without this the app's global
        // Esc runs next and stops a run behind the menu the reader was dismissing (an anchored
        // menu lives in the right sidebar, the Git view and every picker).
        takeEscape(event);
        closeMenu();
      }
    };
    const onScroll = (event: Event) => {
      if (scrollMovesAnchor(event.target, anchorRef.current)) closeMenu();
    };
    const onResize = () => closeMenu();
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
    };
  }, [open]);

  return { open, mounted: pop.mounted, closing: pop.closing, pos, width, maxHeight: maxHeightCss, menuRef, toggle, close };
}
