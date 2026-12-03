import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { placeMenuWithinViewport, MENU_GAP, MENU_MARGIN, MENU_MAX_HEIGHT_PX, MENU_MAX_HEIGHT_CSS, menuMaxHeightCss, menuExpectedHeight, menuRoomOnSide, visibleViewportBox, scrollMovesAnchor } = await jiti.import("./menu-placement.ts");

const viewport = { width: 1000, height: 800 };
const anchor = { top: 100, bottom: 128, right: 260 };

test("a menu with room below opens downward", () => {
  const placed = placeMenuWithinViewport(anchor, { width: 168, height: 200 }, viewport);
  assert.deepEqual(placed, { top: anchor.bottom + MENU_GAP, left: anchor.right - 168, side: "below" });
});

test("a menu that does not fit below flips above the anchor", () => {
  const nearBottom = { top: 700, bottom: 728, right: 260 };
  const placed = placeMenuWithinViewport(nearBottom, { width: 168, height: 200 }, viewport);
  assert.equal(placed.top, nearBottom.top - MENU_GAP - 200);
  assert.ok(placed.top + 200 <= viewport.height - MENU_MARGIN);
});

test("the menu never leaves the viewport when neither side fits", () => {
  const tall = { width: 168, height: 900 };
  const placed = placeMenuWithinViewport({ top: 380, bottom: 408, right: 260 }, tall, viewport);
  assert.ok(placed.top >= MENU_MARGIN);
  assert.ok(placed.top <= viewport.height - MENU_MARGIN);
});

test("the menu keeps its right edge aligned with the anchor and stays inside the window", () => {
  const aligned = placeMenuWithinViewport({ top: 100, bottom: 128, right: 990 }, { width: 168, height: 100 }, viewport);
  assert.equal(aligned.left, 990 - 168);
  assert.ok(aligned.left + 168 <= viewport.width - MENU_MARGIN);
  const beyond = placeMenuWithinViewport({ top: 100, bottom: 128, right: 1200 }, { width: 168, height: 100 }, viewport);
  assert.equal(beyond.left, viewport.width - 168 - MENU_MARGIN);
  const farLeft = placeMenuWithinViewport({ top: 100, bottom: 128, right: 4 }, { width: 168, height: 100 }, viewport);
  assert.equal(farLeft.left, MENU_MARGIN);
});

test("a menu keeps the side it opened on as its content grows", () => {
  // The composer's chip sits at the bottom of the window and its branch list
  // arrives a moment after the panel opens. Placed from the loading shape, the
  // panel lands below; the list then does not fit, and the placement flips it
  // above — the flash the user reported ("pop out below, then show up above, it
  // just flashed"). The side is chosen once and kept; the far edge is what grows.
  const nearBottom = { top: 640, bottom: 668, right: 500 };
  const opened = placeMenuWithinViewport(nearBottom, { width: 240, height: 60 }, viewport);
  assert.equal(opened.side, "below");
  const grown = placeMenuWithinViewport(nearBottom, { width: 240, height: 420 }, viewport, { side: opened.side });
  assert.equal(grown.side, "below", "a height change does not move the panel to the anchor's other side");
  assert.equal(grown.top, Math.min(nearBottom.bottom + MENU_GAP, Math.max(MENU_MARGIN, viewport.height - MENU_MARGIN - 420)));
  // A side chosen above is kept too, and the panel's bottom stays at the anchor:
  // that is the edge the user's pointer is on.
  const above = placeMenuWithinViewport(nearBottom, { width: 240, height: 420 }, viewport, { side: "above" });
  assert.equal(above.top, nearBottom.top - MENU_GAP - 420);
  const aboveShrunk = placeMenuWithinViewport(nearBottom, { width: 240, height: 200 }, viewport, { side: "above" });
  assert.equal(aboveShrunk.top + 200, above.top + 420);
});

test("placement is bought from the height a menu settles at, not the shape it is born at", () => {
  // 420 is the panel's own cap (`MENU_MAX_HEIGHT_CSS`). Estimating 560 — the
  // number this shipped with — puts the panel's top 140px above where its content
  // can reach, so the measured placement moves the visible panel when the list lands.
  assert.equal(MENU_MAX_HEIGHT_PX, 420);
  assert.equal(MENU_MAX_HEIGHT_CSS, `min(70vh, ${MENU_MAX_HEIGHT_PX}px)`);
  // The panel must settle at the number placement estimated, so the cap is spelled
  // from the same number — including a caller that narrowed it (the document menus
  // ask for 380). A box capped to a *larger* number than the estimate grows past the
  // spot it was placed in, and the tail of a long list lands below the screen.
  assert.equal(menuMaxHeightCss(), MENU_MAX_HEIGHT_CSS, "the shared cap, spelled once");
  assert.equal(menuMaxHeightCss(380), "min(70vh, 380px)", "a narrowed cap is spelled the same way");
  const narrowedPx = Number(/(\d+)px\)/.exec(menuMaxHeightCss(380))?.[1]);
  assert.equal(narrowedPx, 380, "a narrowed cap is carried in px, so the panel never outgrows the estimate");
  assert.equal(menuExpectedHeight(800), 420);
  assert.equal(menuExpectedHeight(600), 420);
  assert.equal(menuExpectedHeight(500), 350, "a short window places for 70% of itself");
  assert.ok(menuExpectedHeight(500) <= 500 - 2 * MENU_MARGIN);
  // One constant, so the chip's estimate, the hook's first placement, and the
  // panel's cap agree; a menu placed from a number the panel cannot reach jumps.
  assert.ok(menuExpectedHeight(800, MENU_MAX_HEIGHT_PX) === MENU_MAX_HEIGHT_PX);
});

test("the visible box, not the window, is the room a menu has", () => {
  // The composer's branch menu is portalled to the document body and placed by these numbers.
  // A phone's `window.innerHeight` keeps its full height while the software keyboard covers
  // half of the screen, so a menu placed by the window lands under the keyboard: "on mobile,
  // clicking the name pops a panel outside of the window".
  const box = visibleViewportBox();
  assert.deepEqual(Object.keys(box).sort(), ["height", "left", "top", "width"],
    "the box carries an origin, so an offset visual viewport moves the whole placement");

  // A phone's visible box with the keyboard open: 390 x 400, and the conversation header ends
  // at y=96. The composer's chip sits at 330/356, and the panel wants 420px it cannot have.
  const visible = { width: 390, height: 400, left: 0, top: 0 };
  const chip = { top: 330, bottom: 356, right: 240 };
  const headerBottom = 96;
  const wanted = menuExpectedHeight(844, MENU_MAX_HEIGHT_PX);
  assert.equal(wanted, 420, "the panel's own cap, asked of the window's full height");
  const room = menuRoomOnSide(chip, "above", visible, { topLimit: headerBottom });
  assert.ok(room > 0 && room < wanted, `the room above the chip is the shorter number (${room} < ${wanted})`);

  const placed = placeMenuWithinViewport(chip, { width: 240, height: room }, visible, { topLimit: headerBottom });
  assert.ok(placed.top >= headerBottom, `the panel's top is below the header (${placed.top} >= ${headerBottom})`);
  assert.ok(placed.top + room <= visible.height, `and its tail is inside the visible box (${placed.top + room} <= ${visible.height})`);

  // The same menu placed for the 420 it wants is the bug, told in numbers: its tail is under
  // the keyboard, and the rows there cannot be scrolled to.
  const over = placeMenuWithinViewport(chip, { width: 240, height: wanted }, visible, { topLimit: headerBottom });
  assert.ok(over.top + wanted > visible.height,
    `the uncapped panel runs past the visible box (${over.top + wanted} > ${visible.height}) — the cap is the fix`);

  // An offset visual viewport (a browser zoom, a desktop page scrolled) moves the whole box.
  const offset = { width: 390, height: 400, left: 20, top: 60 };
  const moved = placeMenuWithinViewport(chip, { width: 240, height: 100 }, offset, { side: "below" });
  assert.ok(moved.left >= offset.left + MENU_MARGIN, `left kept inside the box (${moved.left} >= ${offset.left + MENU_MARGIN})`);
  assert.ok(moved.top >= offset.top + MENU_MARGIN, `top kept inside the box (${moved.top} >= ${offset.top + MENU_MARGIN})`);
});

test("a pinned phone panel is a sheet under the header, out of the keyboard's band", () => {
  // The composer's branch chip and the new-worktree form it opens, measured on a phone with the
  // software keyboard up. The keyboard is the whole report: "this panel should show up below the
  // conversation header, don't overlap with the keyboard below".
  //
  // iOS keeps the layout viewport at its full height, so the chip's own rectangle (the composer
  // did not lift, a browser tab's chrome ate part of it) sits *under* the keyboard at y=667 of a
  // visible box that ends at 400. The conversation header ends at 96.
  const visible = { width: 390, height: 400, left: 0, top: 0 };
  const chip = { top: 667, bottom: 693, right: 240 };
  const headerBottom = 96;

  // The room above a control the screen cannot show is the box's room, not the distance from that
  // control to the header: 567px of `max-height` is a panel whose rows are under the keys.
  const room = menuRoomOnSide(chip, "above", visible, { topLimit: headerBottom });
  assert.ok(room > 0, `there is room above the header (${room})`);
  assert.ok(room <= visible.height - MENU_MARGIN - headerBottom,
    `the room never exceeds the visible box (${room} <= ${visible.height - MENU_MARGIN - headerBottom})`);

  const pinned = placeMenuWithinViewport(chip, { width: 240, height: room }, visible, {
    topLimit: headerBottom, side: "above", pinToTop: true,
  });
  assert.equal(pinned.side, "above", "a chip at the screen's bottom never opens downward");
  assert.equal(pinned.top, headerBottom, "the panel's top edge sits under the conversation header");
  assert.ok(pinned.top + room <= visible.height - MENU_MARGIN + 1,
    `its tail is above the keyboard (${pinned.top + room} <= ${visible.height - MENU_MARGIN})`);

  // The form is much shorter than a branch list. Pinned, both pages start at the header, so the
  // panel is one rectangle that does not travel when the page changes and the keyboard arrives.
  const form = placeMenuWithinViewport(chip, { width: 240, height: 181 }, visible, {
    topLimit: headerBottom, side: "above", pinToTop: true,
  });
  assert.equal(form.top, pinned.top, "the panel does not move between its pages");

  // The clamp is the keyboard fix on its own: an unpinned panel of its *measured* height, anchored
  // to a control under the keyboard, used to be placed at the anchor — 482, a box that starts
  // below the visible box's bottom edge and shows nothing.
  const anchored = placeMenuWithinViewport(chip, { width: 240, height: 181 }, visible, {
    topLimit: headerBottom, side: "above",
  });
  assert.ok(anchored.top < chip.top - 181,
    `the anchor's own spot (482) is refused: ${anchored.top}`);
  assert.ok(anchored.top >= headerBottom && anchored.top + 181 <= visible.height - MENU_MARGIN + 1,
    `and the panel is inside the visible box (${anchored.top}..${anchored.top + 181})`);

  // A desktop menu keeps the edge its pointer is on: the clamp only bites when the anchor is out of
  // the room, and the phone is the caller that asks for the pin.
  const desktop = placeMenuWithinViewport({ top: 700, bottom: 728, right: 400 }, { width: 240, height: 181 },
    { width: 1200, height: 800 }, { side: "above" });
  assert.equal(desktop.top + 181, 700 - MENU_GAP, "a desktop menu keeps its bottom edge at the control");
});

test("a scroll detaches a menu only when it carries the control away", () => {
  // A capture-phase scroll listener on the window hears every scroller in the app, and on
  // a running session page the chat scrolls itself on each streamed chunk. Closing a menu
  // for that cut the sidebar's "..." off about a second after every open.
  const button = { name: "projects-menu-button" };
  const row = { name: "row" };
  const sidebar = { name: "sidebar", contains: (node) => node === button || node === row };
  const chat = { name: "chat", contains: () => false };
  assert.equal(scrollMovesAnchor(sidebar, button), true, "the pane that holds the button moves it");
  assert.equal(scrollMovesAnchor(chat, button), false, "the conversation streaming next door does not");
  assert.equal(scrollMovesAnchor(chat, null), false, "a menu opened at a point yields only to the page");
  assert.equal(scrollMovesAnchor(null, button), false, "no scroller, no news");
  assert.equal(scrollMovesAnchor({}, button), false, "a target that answers no contains is not a pane");
});
