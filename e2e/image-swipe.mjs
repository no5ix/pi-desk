import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium, webkit } from "playwright";

/**
 * The image overlay, travelled by hand.
 *
 * The overlay used to hold one picture with one way out: on a phone a thumb had nothing
 * to swipe, a trackpad's flick did nothing, and a tap on the picture itself — what every
 * photo app answers with "close" — did nothing. The overlay now travels the pictures of
 * its own container: a finger's swipe and a trackpad's flick turn the page, a tap on the
 * picture closes it, and the pictures of a turn are a ring, so the last one arrives at
 * the first. A mouse drag is deliberately not a swipe.
 *
 * The ring has no direction plates: two 44px white discs sat on top of the user's own
 * photograph, over the area that closes on a tap, and they hid the part of the picture
 * they claimed to navigate. The gesture, the wheel and the arrow keys travel it, and the
 * count says where the hand is. What the overlay does draw — the count and the close —
 * is translucent here: both plates let the picture through, the close is a circle, and a
 * hover closes the plate to solid so the control being aimed at is the least transparent
 * thing on the screen.
 *
 * Two shapes, on both engines: the phone (touch, 390px) and the desktop (a wheel, and
 * the arrow keys). WebKit is the phone's engine, Chromium the desktop's.
 */
const out = "test-results/image-swipe";
await mkdir(out, { recursive: true });
await build({
  bundle: true,
  platform: "browser",
  jsx: "automatic",
  alias: { "@": process.cwd() },
  define: { "process.env.NODE_ENV": '"production"' },
  logLevel: "warning",
  entryPoints: ["e2e/image-swipe.fixture.jsx"],
  outfile: `${out}/fixture.js`,
});

const css = (await Promise.all(["app/globals.css", "app/settings.css", "app/native-theme.css"]
  .map((path) => readFile(path, "utf8")))).map((text) => text.replace(/^@import[^;]*;/gm, "")).join("\n");
const bundle = await readFile(`${out}/fixture.js`);

const server = createServer((req, res) => {
  if (req.url.startsWith("/fixture.js")) {
    res.setHeader("Content-Type", "text/javascript");
    res.end(bundle);
    return;
  }
  if (req.url.startsWith("/styles.css")) {
    res.setHeader("Content-Type", "text/css");
    res.end(css);
    return;
  }
  res.setHeader("Content-Type", "text/html");
  res.end(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/styles.css"></head>
<body style="margin:0;background:var(--bg)"><div id="root"></div><script src="/fixture.js"></script></body></html>`);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}/`;

/** A pointer's press and release, of the type the gesture is supposed to be. */
const drag = ({ x1, y1, x2, y2, pointerType, isPrimary = true, duplicatePointerUp = false }) => {
  const target = document.querySelector(".image-preview-dialog[open] .image-preview-image");
  const fire = (type, x, y) => target.dispatchEvent(new PointerEvent(type, {
    bubbles: true, cancelable: true, composed: true, pointerType, pointerId: 7, clientX: x, clientY: y, isPrimary,
  }));
  fire("pointerdown", x1, y1);
  fire("pointerup", x2, y2);
  if (duplicatePointerUp) fire("pointerup", x2, y2);
};

const read = () => {
  const dialog = document.querySelector(".image-preview-dialog[open]");
  if (!dialog) return { open: false };
  const image = dialog.querySelector(".image-preview-image");
  const plate = (node) => {
    if (!node) return null;
    const style = getComputedStyle(node);
    // Both engines report a `color-mix()` result as `color(srgb r g b / a)`, not as
    // `rgba()`: read the alpha after the slash, and fall back to the legacy 4th part.
    const alphaOf = (value) => {
      const text = String(value);
      const after = text.split("/");
      if (after.length > 1) {
        const token = after[after.length - 1].replace(/[^\d.%]/g, "");
        if (token.endsWith("%")) return parseFloat(token) / 100;
        const n = parseFloat(token);
        return Number.isNaN(n) ? 1 : Math.min(1, Math.max(0, n));
      }
      const parts = text.replace(/^rgba?\(|\)$/g, "").split(/[\s,]+/).map(Number);
      return parts.length > 3 && Number.isFinite(parts[3]) ? parts[3] : 1;
    };
    const box = node.getBoundingClientRect();
    const radius = parseFloat(style.borderRadius);
    return {
      alpha: alphaOf(style.backgroundColor),
      background: style.backgroundColor,
      radius: style.borderRadius,
      round: box.width > 0 && Math.abs(box.width - box.height) < 1 && Math.min(box.width, box.height) / 2 <= radius,
      blur: style.backdropFilter || style.webkitBackdropFilter || "none",
    };
  };
  return {
    open: true,
    count: dialog.dataset.count,
    label: dialog.querySelector(".image-preview-count")?.textContent ?? null,
    // The picture on screen, named by its own alt: the three fixtures differ only in
    // their pixels, and their data URLs share a long prefix.
    picture: image.getAttribute("alt"),
    cursor: getComputedStyle(image).cursor,
    trackTransition: getComputedStyle(dialog.querySelector(".image-preview-track")).transitionDuration,
    trackTransform: getComputedStyle(dialog.querySelector(".image-preview-track")).transform,
    countPlate: plate(dialog.querySelector(".image-preview-count")),
    closePlate: plate(dialog.querySelector(".image-preview-close")),
    buttons: [...dialog.querySelectorAll(".image-preview-swipe-button")].map((button) => ({
      w: Math.round(button.getBoundingClientRect().width),
      shown: getComputedStyle(button).display !== "none",
    })),
  };
};

async function open(page, nth = 0) {
  await page.locator("[data-image-preview-src]").nth(nth).click();
  await page.waitForTimeout(280);
  return page.evaluate(read);
}

for (const [name, browserType] of [["chromium", chromium], ["webkit", webkit]]) {
  const browser = await browserType.launch();
  const errors = [];

  // The phone: a thumb, and nothing else.
  {
    const context = await browser.newContext({ viewport: { width: 390, height: 700 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
    const page = await context.newPage();
    page.on("pageerror", (e) => errors.push(`${name} phone: ${e}`));
    await page.goto(base);
    await page.waitForSelector("[data-image-preview-src]");

    const opened = await open(page);
    assert.equal(opened.open, true, `${name}: the overlay opens`);
    assert.equal(opened.count, "3", `${name}: the overlay knows the three pictures of its container`);
    assert.equal(opened.label, "1 / 3", `${name}: the overlay says which picture this is`);
    assert.equal(opened.cursor, "zoom-out", `${name}: the picture says it is a way out`);
    // No direction plates over the picture, on a thumb or anywhere: the swipe is the
    // control, and two discs over a photo hide the photo.
    assert.deepEqual(opened.buttons, [], `${name}: a thumb gets no plates over the picture`);
    assert.ok(opened.countPlate.alpha < 1, `${name}: the count lets the picture through (${opened.countPlate.background})`);
    assert.notEqual(opened.countPlate.blur, "none", `${name}: and a blur keeps its ink readable on any photo`);
    assert.ok(opened.closePlate.alpha < 1, `${name}: the close is a translucent plate (${opened.closePlate.background})`);
    assert.ok(opened.closePlate.round, `${name}: the close is a circle (${opened.closePlate.radius})`);

    const box = await page.locator(".image-preview-image").boundingBox();
    const y = Math.round(box.y + box.height / 2);
    const from = Math.round(box.x + box.width - 24);
    const to = Math.round(box.x + 24);

    await page.evaluate(drag, { x1: from, y1: y, x2: to, y2: y, pointerType: "touch" });
    const duringSwipe = await page.evaluate(read);
    assert.notEqual(duringSwipe.trackTransition, "0s", "the image track has a real transform transition");
    await page.waitForTimeout(300);
    const swiped = await page.evaluate(read);
    assert.equal(swiped.label, "2 / 3", `a swipe turns the page (${swiped.label})`);
    assert.equal(swiped.picture, "second picture", "and the picture on screen is the next one");

    // A secondary touch must not be allowed to consume another gallery turn.
    await page.evaluate(drag, { x1: from, y1: y, x2: to, y2: y, pointerType: "touch", isPrimary: false });
    await page.waitForTimeout(40);
    assert.equal((await page.evaluate(read)).label, "2 / 3", "a secondary pointer cannot skip another image");

    // The same travel with a mouse pointer is not a swipe.
    await page.evaluate(drag, { x1: from, y1: y, x2: to, y2: y, pointerType: "mouse" });
    await page.waitForTimeout(220);
    const dragged = await page.evaluate(read);
    assert.equal(dragged.label, "2 / 3", `a mouse drag is not a swipe (${dragged.label})`);

    // A swipe ends in a click of its own: that click is not a tap, and the tap that
    // follows it is.
    await page.evaluate(drag, { x1: from, y1: y, x2: to, y2: y, pointerType: "touch", duplicatePointerUp: true });
    await page.waitForTimeout(300);
    const afterSwipe = await page.evaluate(read);
    assert.equal(afterSwipe.label, "3 / 3", `the swipe's own click did not close the overlay (${afterSwipe.label})`);
    await page.mouse.click(Math.round(box.x + box.width / 2), y);
    await page.waitForTimeout(260);
    assert.equal((await page.evaluate(read)).open, false, `${name}: a tap on the picture closes the overlay`);

    await page.screenshot({ path: `${out}/${name}-phone.png` });

    // A picture with nothing beside it: the overlay travels nothing, so it says nothing
    // and shows no direction. It is still a tap away from being gone.
    await page.locator(".markdown-body [data-image-preview-src]").click();
    await page.waitForTimeout(260);
    const lone = await page.evaluate(read);
    assert.equal(lone.count, "1", `${name}: a lone picture is one, not a gallery`);
    assert.equal(lone.label, null, `${name}: and the overlay counts nothing out`);
    assert.deepEqual(lone.buttons, [], `${name}: with nowhere to go, the overlay draws no direction at all`);
    const loneBox = await page.locator(".image-preview-image").boundingBox();
    await page.mouse.click(Math.round(loneBox.x + loneBox.width / 2), Math.round(loneBox.y + loneBox.height / 2));
    await page.waitForTimeout(260);
    assert.equal((await page.evaluate(read)).open, false, `${name}: a lone picture closes on a tap too`);

    // Clicking the preview surface away from the image also dismisses the dialog.
    await page.locator(".markdown-body [data-image-preview-src]").click();
    await page.waitForTimeout(260);
    await page.locator(".image-preview-dialog").click({ position: { x: 8, y: 8 } });
    await page.waitForTimeout(260);
    assert.equal((await page.evaluate(read)).open, false, `${name}: clicking anywhere in the preview closes it`);

    await context.close();
  }

  // The desktop: a trackpad, the arrow keys, and no swipe buttons.
  {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    page.on("pageerror", (e) => errors.push(`${name} desktop: ${e}`));
    await page.goto(base);
    await page.waitForSelector("[data-image-preview-src]");

    const opened = await open(page);
    assert.deepEqual(opened.buttons, [], `${name}: a mouse gets no plates over the picture either`);

    const box = await page.locator(".image-preview-image").boundingBox();
    const y = Math.round(box.y + box.height / 2);
    await page.mouse.move(box.x + box.width / 2, y);

    // A synthetic trackpad flick, shaped the way the recognizer reads one.
    // wheel-gestures infers momentum from deceleration — the five most recent
    // merged-pair acceleration factors inside [0.6, 0.96] — and closes a
    // gesture ~24ms (momentum) / ~100ms (physical) after its last event, and
    // it ignores any browser inertia flag: the stream's shape is the gesture.
    // So the flick below is a two-event press ramp (accelerating) and a long
    // tail whose merged pairs decay at ~0.82–0.88, all deltas under the
    // recognizer's 700px clamp, spaced 16ms — 60Hz, the rate a trackpad
    // reports at. Its momentum phase is real: recognized mid-stream, and
    // still running for ~150ms when the stream ends. lib/
    // image-preview-wheel-gestures.test.mjs drives these exact streams
    // through the real recognizer and pins what every phase must do.
    const TRACKPAD_INTERVAL_MS = 16;
    const FLICK = [4, 14, 46, 40, 35, 31, 27, 24, 21, 19, 17, 15, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3];
    // A hard, new physical press: its 60px opening is far above the
    // momentum-cancel bar (twice the last momentum delta, floor 2), so it
    // interrupts the inertia of a gesture whose momentum phase is running.
    const FLICK_INTERRUPT = [60, 50, 44, 38, 33, 28, 24, 21, 18, 15, 13, 11, 9, 8, 7, 6, 5, 4, 3];
    const dispatchTrackpadGesture = async (deltas) => {
      await page.evaluate(async ({ values, intervalMs }) => {
        const dialog = document.querySelector(".image-preview-dialog");
        for (const deltaX of values) {
          dialog.dispatchEvent(new WheelEvent("wheel", { deltaX, bubbles: true, cancelable: true }));
          await new Promise((resolve) => setTimeout(resolve, intervalMs));
        }
      }, { values: deltas, intervalMs: TRACKPAD_INTERVAL_MS });
    };
    // The first flick turns once — at the momentum the recognizer reports —
    // and its inertial tail turns nothing. The second flick is a separate
    // physical gesture: the quiet gap puts it past the first gesture's
    // end-of-stream timer, so it is recognized as its own gesture and turns
    // its own page.
    await dispatchTrackpadGesture(FLICK);
    await page.waitForTimeout(260);
    await dispatchTrackpadGesture(FLICK_INTERRUPT);
    await page.waitForTimeout(900);
    const secondGesture = await page.evaluate(read);
    assert.equal(secondGesture.label, "3 / 3", `a second physical gesture turns the next page (${secondGesture.label})`);

    // A third gesture wraps the ring; reverse direction travels it backwards.
    await page.waitForTimeout(450);
    await page.mouse.wheel(120, 0);
    await page.waitForTimeout(450);
    const ring = await page.evaluate(read);
    assert.equal(ring.label, "1 / 3", `past the last picture is the first (${ring.label})`);
    await page.mouse.wheel(-120, 0);
    await page.waitForTimeout(450);
    const back = await page.evaluate(read);
    assert.equal(back.label, "3 / 3", `and the ring goes back the other way (${back.label})`);

    // A vertical scroll is the page's business, not the overlay's.
    await page.mouse.wheel(0, 240);
    await page.waitForTimeout(300);
    const vertical = await page.evaluate(read);
    assert.equal(vertical.label, "3 / 3", `a vertical scroll turns no page (${vertical.label})`);

    await page.keyboard.press("ArrowRight");
    await page.waitForTimeout(260);
    const arrowed = await page.evaluate(read);
    assert.equal(arrowed.label, "1 / 3", `${name}: the arrow keys travel the ring too (${arrowed.label})`);
    await page.keyboard.press("ArrowLeft");
    await page.waitForTimeout(260);
    assert.equal((await page.evaluate(read)).label, "3 / 3", `${name}: and backwards`);

    // The first flick starts its slide when the recognizer reports momentum.
    // The second press arrives without a gap — over the first gesture's
    // inertia, while that slide is still animating — and its recognized turn
    // is queued, not lost. Whichever way the boundary lands (momentum cancel
    // inside the recognizer's 24ms window, or a fresh start just past it),
    // the second physical gesture must turn exactly one page.
    await dispatchTrackpadGesture(FLICK);
    await dispatchTrackpadGesture(FLICK_INTERRUPT);
    await page.waitForTimeout(900);
    assert.equal((await page.evaluate(read)).label, "2 / 3", `${name}: a second flick during animation is preserved`);

    await page.keyboard.press("Escape");
    await page.waitForTimeout(260);
    assert.equal((await page.evaluate(read)).open, false, `${name}: Escape closes it`);

    await page.screenshot({ path: `${out}/${name}-desktop.png` });
    await context.close();
  }

  assert.deepEqual(errors, [], `${name}: no page errors`);
  await browser.close();
}

server.close();
console.log(`PASS: ${out} — the image overlay travels its container's pictures by swipe, flick, ring and arrow, and a tap on the picture closes it`);
