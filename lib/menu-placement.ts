/**
 * Placement for the sidebar's fixed-position menus.
 *
 * The previous code estimated a menu's height from a constant (42px for the
 * project menu, a rough item count for the session menu). A guess that small
 * always reports "there is room below", so a menu opened near the bottom of
 * the window ran off the screen and its last items could not be clicked.
 * These helpers work from the menu's measured size instead.
 */

export interface MenuAnchor {
  /** Anchor rectangle in viewport coordinates. */
  top: number;
  bottom: number;
  right: number;
}

export interface MenuSize {
  width: number;
  height: number;
}

/** Gap between the anchor and the menu. */
export const MENU_GAP = 4;
/**
 * The height cap the app's menu panels carry (`ProjectContextMenuPanel`), as CSS
 * and as the number placement starts from. One constant on purpose: placement
 * from a *smaller* number than the panel can reach puts the panel on a side, and
 * at a top, the real list does not fit — and the panel jumps when the list
 * arrives. That jump is the flash the user reported.
 */
export const MENU_MAX_HEIGHT_PX = 420;
export const MENU_MAX_HEIGHT_CSS = "min(70vh, 420px)";
/**
 * The same cap as CSS, for a caller that narrowed it.
 *
 * Placement estimates a menu's height from a number; the panel must settle at that
 * same number, or the estimate is a lie: the box grows past the spot it was placed in
 * and the tail of a long list falls off the screen, unreachable. A menu opened with
 * `maxHeight: 380` therefore gets its cap written the way the shared one is spelled.
 */
export function menuMaxHeightCss(maxHeight = MENU_MAX_HEIGHT_PX): string {
  return maxHeight === MENU_MAX_HEIGHT_PX ? MENU_MAX_HEIGHT_CSS : `min(70vh, ${maxHeight}px)`;
}
/** The height a menu is placed for: the cap it settles at, inside the window. */
export function menuExpectedHeight(viewportHeight: number, maxHeight = MENU_MAX_HEIGHT_PX): number {
  return Math.min(maxHeight, Math.round(viewportHeight * 0.7));
}
/** Which side of the anchor a menu sits on. */
export type MenuSide = "above" | "below";
/** Minimum distance kept between the menu and the viewport edge. */
export const MENU_MARGIN = 8;

/** A box in viewport CSS pixels, with the origin the box starts at. */
export interface ViewportBox {
  width: number;
  height: number;
  left: number;
  top: number;
}

/**
 * The box a fixed-position menu must stay inside: the **visual** viewport when the browser
 * reports one, the layout viewport otherwise.
 *
 * A phone's `window.innerWidth/innerHeight` keep their full size while the software keyboard
 * covers half the screen — on iOS the layout viewport does not shrink, only the visual one — so
 * a menu placed by `window.innerHeight` can be positioned in the band under the keyboard: the
 * report "on mobile, clicking the name pops a panel outside of the window". The composer's own
 * menus already read `window.visualViewport` (`lib/composer-panel-placement.ts`); every fixed
 * menu of the app reads it from here, so no menu is placed where the screen cannot show it.
 */
export function visibleViewportBox(): ViewportBox {
  if (typeof window === "undefined") return { width: 0, height: 0, left: 0, top: 0 };
  const visual = window.visualViewport;
  if (visual && visual.width > 0 && visual.height > 0) {
    const left = visual.offsetLeft;
    const top = visual.offsetTop;
    return { width: visual.width, height: visual.height, left, top: top };
  }
  return { width: window.innerWidth, height: window.innerHeight, left: 0, top: 0 };
}

/**
 * Place a menu next to its anchor: below it when there is room, above it when
 * there is not, and always fully inside the viewport.
 *
 * `pinToTop` is the phone's rule. A control at the bottom of a phone's screen has no room
 * under it, so its panel opens upward; placed at the anchor, the panel's *bottom* edge is the
 * locked one and its top travels with the content — and on a phone that content is a page that
 * changes (a branch list, then a form whose field raises the keyboard), so the panel jumps and
 * the keyboard takes its rows away. Pinned, the panel's top edge sits on the chrome above it
 * (`topLimit`: the conversation header) and its height is capped to the room the visible box
 * leaves, so the panel is a sheet under the header: one rectangle, the keyboard never in it.
 */
export function placeMenuWithinViewport(
  anchor: MenuAnchor,
  menu: MenuSize,
  viewport: { width: number; height: number } & Partial<ViewportBox>,
  options: { gap?: number; margin?: number; side?: MenuSide; topLimit?: number; pinToTop?: boolean } = {},
): { top: number; left: number; side: MenuSide } {
  const gap = options.gap ?? MENU_GAP;
  const margin = options.margin ?? MENU_MARGIN;
  const originX = viewport.left ?? 0;
  const originY = viewport.top ?? 0;
  // The lowest y a menu's top edge may sit at: the box's own edge, and the bottom of the
  // app's chrome drawn above it (the conversation header). A menu whose top edge is under the
  // header has rows the reader cannot reach.
  const floor = Math.max(originY + margin, options.topLimit ?? Number.NEGATIVE_INFINITY);
  const boxBottom = originY + viewport.height - margin;
  const maxLeft = Math.max(originX + margin, originX + viewport.width - menu.width - margin);
  const left = Math.min(Math.max(anchor.right - menu.width, originX + margin), maxLeft);

  const below = anchor.bottom + gap;
  const above = anchor.top - gap - menu.height;
  const fitsBelow = below + menu.height <= boxBottom;
  const fitsAbove = above >= floor;
  // The side is chosen once and kept. A menu's height is not final when it opens
  // (a list arrives a moment later), and a side recomputed from each measured
  // height flips the panel from below the anchor to above it mid-flight.
  const side: MenuSide = options.side
    ?? (fitsBelow ? "below" : fitsAbove ? "above" : menu.height >= viewport.height - 2 * margin ? "above" : "below");

  // Clamped into the visible box on its own side, so a menu that outgrows the space
  // scrolls internally instead of running off the screen.
  //
  // The clamp runs on the upward side too, and that is the keyboard case: a phone's composer
  // chip is a control whose own box is *under* the keyboard, so `above` — the anchor's edge,
  // a full layout-viewport height above the visible box — puts the panel's top past the visible
  // box's bottom edge. The panel is then a box the screen cannot show, with the field being
  // typed in and the buttons under the keys: "this panel should show up below the conversation
  // header, don't overlap with the keyboard".
  const lowestTop = Math.max(floor, boxBottom - menu.height);
  const top = side === "below"
    ? Math.min(below, lowestTop)
    : options.pinToTop
      ? floor
      : Math.max(floor, Math.min(above, lowestTop));
  return { top, left, side };
}

/**
 * The height a menu has on the side it sits on: from the anchor's edge, past the gap, down
 * to the visible box's far edge (or to the chrome at the top). The panel's cap and this room,
 * the shorter of the two, is the `max-height` that keeps a long list inside the screen: a menu
 * placed for 420px in a phone's 400px-tall visible box is a menu whose rows the keyboard
 * covers, and no scroll reaches them.
 */
export function menuRoomOnSide(
  anchor: MenuAnchor,
  side: MenuSide,
  viewport: { width: number; height: number } & Partial<ViewportBox>,
  options: { gap?: number; margin?: number; topLimit?: number } = {},
): number {
  const gap = options.gap ?? MENU_GAP;
  const margin = options.margin ?? MENU_MARGIN;
  const originY = viewport.top ?? 0;
  const floor = Math.max(originY + margin, options.topLimit ?? Number.NEGATIVE_INFINITY);
  const boxBottom = originY + viewport.height - margin;
  // Both edges of the room are inside the visible box. A control under the keyboard is a
  // control the panel cannot be anchored to, and a room measured from it to the header is a
  // `max-height` taller than the screen: the panel gets the cap, grows to it, and its rows
  // land under the keys. The cap that keeps a list reachable is the shorter number.
  const room = side === "below"
    ? boxBottom - Math.max(anchor.bottom + gap, originY + margin)
    : Math.min(anchor.top - gap, boxBottom) - floor;
  return Math.max(0, Math.floor(room));
}

/** A node that answers `contains`, as a DOM node does. */
interface NodeLike {
  contains(other: unknown): boolean;
}

/**
 * Does this scroll event move the element a menu is anchored to?
 *
 * A capture-phase `scroll` listener on the window hears every scroller in the app, and
 * on a running session page the chat scrolls itself on each streamed chunk. A menu that
 * closes for "the view moved" therefore closed the sidebar's "…" a second after every
 * open, and the same listener shuts a combobox's suggestions while the conversation
 * streams. Only a scroller that contains the anchor — or the page itself, which moves
 * everything — detaches a menu from the control it belongs to.
 *
 * With no anchor (a menu opened at a point, not beside a control) only the page counts.
 */
export function scrollMovesAnchor(scroller: unknown, anchor: unknown): boolean {
  if (scroller == null) return false;
  if (typeof window !== "undefined" && scroller === window) return true;
  if (typeof document !== "undefined"
    && (scroller === document || scroller === document.documentElement || scroller === document.body)) {
    return true;
  }
  if (anchor == null) return false;
  const node = scroller as NodeLike;
  if (typeof node.contains !== "function") return false;
  return node.contains(anchor);
}
