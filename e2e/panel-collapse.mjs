import assert from "node:assert/strict";
import { chromium } from "playwright";

/**
 * The workspace panel's way in, and its way out, measured in a real page.
 *
 * The panel's collapse/open control has to be visible in the topbar's upper-right
 * corner on a phone. It used to be a `position: fixed` plate pinned over the
 * topbar's right edge there, and the topbar swallowed it: `.app-topbar` is
 * `z-index: 200` (its cards hang over the conversation's floating controls) with an
 * opaque background, the plate sat at `--z-dropdown` (120) inside the topbar's 48px
 * band, so the 52px lane the CSS reserved for it stayed empty and the control was
 * neither seen nor tappable — `document.elementFromPoint` at its centre returned the
 * topbar. Size, position, and state fixes could not reach that, which is why the
 * symptom kept coming back.
 *
 * So what is measured is what the phone's finger needs and no source grep can answer:
 *
 *  - the control is one of the topbar's own children, laid out **in flow**;
 *  - it is in the bar's upper-right corner (its right edge inside the bar's padding);
 *  - its centre is its own topmost element — nothing paints over it;
 *  - where the pointer is coarse, its plate is **the same size as the header's other
 *    chrome buttons** (the More trigger, the sidebar's way back) and the 44px fingertip
 *    is the control's `::before` band, not a plate bigger than its neighbours;
 *  - clicking it opens the panel, and the panel's own `×` in its header row's right
 *    end collapses it again (the panel covers the topbar on a phone, so that `×` is
 *    the way out — it gets the same hit test);
 *  - the installed app's shape (`html[data-standalone-safe-area]`, the notch inset)
 *    keeps the control in the corner, one inset lower, still topmost.
 *
 * `npm run test:e2e` runs `checkPanelCollapse` in the harness's own page at 1280px
 * and 390px. Running this file directly (`node e2e/panel-collapse.mjs`) measures the
 * same shell on a live dev server, in touch and non-touch contexts.
 */
const box = (locator) => locator.evaluate((el) => {
  const r = el.getBoundingClientRect();
  const s = getComputedStyle(el);
  return {
    x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom,
    position: s.position, display: s.display, visibility: s.visibility, opacity: s.opacity, zIndex: s.zIndex,
  };
});

/** The plate plus the `::before` fingertip band the sheet gives a header control. */
const hitBox = (locator) => locator.evaluate((el) => {
  const r = el.getBoundingClientRect();
  const parts = getComputedStyle(el).getPropertyValue("--topbar-chrome-hit-inset").trim().split(/\s+/).map(parseFloat);
  const y = Number.isFinite(parts[0]) ? Math.abs(parts[0]) : 0;
  const x = Number.isFinite(parts[1]) ? Math.abs(parts[1]) : y;
  return { w: r.width + x * 2, h: r.height + y * 2 };
});

/** The element the browser would hand a tap at this element's centre to. */
const topmostAt = (locator) => locator.evaluate((el) => {
  const r = el.getBoundingClientRect();
  const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
  if (!top) return "<nothing>";
  const label = (node) => `${node.tagName.toLowerCase()}${node.className ? `.${String(node.className).split(" ")[0]}` : ""}`;
  return label(top);
});

const isSelf = (label) => label.startsWith("button.main-file-toggle") || label.startsWith("button.file-workbench-icon-button");

export async function checkPanelCollapse(page, { label = "page", finger = false } = {}) {
  const panel = page.locator("#file-panel");
  const topbar = page.locator(".app-topbar");
  const toggle = page.locator('.app-topbar > button.main-file-toggle[aria-label="Show workspace"]');

  // Closed: the corner control exists, in the bar, in flow, and on top of nothing.
  // A previous check in the same page can leave the panel open, so close it first —
  // from the panel's own `×`, because that is the control that exists when the panel
  // covers the topbar.
  if (await panel.evaluate((el) => !el.classList.contains("right-panel-closed"))) {
    const closer = page.locator('#file-panel .right-panel-tab-strip button[aria-label="Hide workspace"]');
    if (await closer.count()) await closer.first().click();
    else await page.keyboard.press("Control+\\");
    await page.waitForFunction(() => document.querySelector("#file-panel")?.classList.contains("right-panel-closed"), null, { timeout: 10000 });
    await page.waitForTimeout(400);
  }
  await toggle.waitFor({ state: "visible", timeout: 30000 });
  const bar = await box(topbar);
  const control = await box(toggle);
  assert.notEqual(control.position, "fixed",
    `${label}: the workspace control is laid out in the topbar, not pinned over it (position: ${control.position})`);
  assert.ok(control.y >= bar.y - 0.5 && control.bottom <= bar.bottom + 0.5,
    `${label}: the control is inside the topbar's row (control ${control.y.toFixed(1)}..${control.bottom.toFixed(1)}, bar ${bar.y.toFixed(1)}..${bar.bottom.toFixed(1)})`);
  // The upper-right corner: the control, not a reserved gap, sits at the bar's edge.
  assert.ok(bar.right - control.right <= 12,
    `${label}: the control is in the topbar's right corner (control right ${control.right.toFixed(1)}, bar right ${bar.right.toFixed(1)})`);
  const hit = await topmostAt(toggle);
  assert.ok(isSelf(hit), `${label}: a tap at the control's centre lands on it, not on ${hit}`);
  if (finger) {
    // The header's chrome buttons are one plate under a finger. The bar's own 44px
    // minimum used to be applied to the More trigger and to this control while the
    // sidebar's way back stayed a 28px chip: one row, three sizes, and the toggle read
    // as the loudest button in the header. The fingertip is measured from the sheet's
    // `::before` band, so parity never costs a thumb its target.
    const siblings = [];
    const more = page.locator(".app-topbar .app-topbar-more-trigger");
    if (await more.count()) siblings.push(["the More trigger", await box(more.first())]);
    const back = page.locator(".app-topbar > button.native-icon-button");
    if (await back.count()) siblings.push(["the sidebar's way back", await box(back.first())]);
    for (const [name, plate] of siblings) {
      assert.ok(Math.abs(control.w - plate.w) <= 1 && Math.abs(control.h - plate.h) <= 1,
        `${label}: the workspace control and ${name} are one plate (${control.w.toFixed(0)}×${control.h.toFixed(0)} vs ${plate.w.toFixed(0)}×${plate.h.toFixed(0)})`);
    }
    const tip = await hitBox(toggle);
    assert.ok(control.w >= 24 && control.h >= 24 && tip.h >= 44,
      `${label}: a finger gets ${tip.w.toFixed(0)}×${tip.h.toFixed(0)} around the workspace control's ${control.w.toFixed(0)}×${control.h.toFixed(0)} plate`);
  }
  // A phone's topbar must not reserve a lane for a control that is not there.
  const lane = await topbar.evaluate((el) => parseFloat(getComputedStyle(el).paddingRight));
  assert.ok(bar.right - control.right + 8 >= lane,
    `${label}: the topbar reserves no empty lane (padding-right ${lane}, free space at the edge ${(bar.right - control.right).toFixed(1)})`);

  // It opens the panel.
  await toggle.click();
  await panel.waitFor({ state: "visible" });
  await page.waitForFunction(() => document.querySelector("#file-panel")?.classList.contains("right-panel-open"), null, { timeout: 10000 });
  await page.waitForTimeout(500);

  // The panel's own way out, in its header row's right end — the only one when the
  // panel covers the topbar (a phone, and a full-width desktop panel).
  const close = page.locator('#file-panel .right-panel-tab-strip button[aria-label="Hide workspace"]');
  await close.waitFor({ state: "visible", timeout: 30000 });
  const strip = await box(page.locator("#file-panel .right-panel-tab-strip"));
  const closeBox = await box(close);
  const closeHit = await topmostAt(close);
  assert.ok(isSelf(closeHit), `${label}: a tap at the panel's × lands on it, not on ${closeHit}`);
  assert.ok(closeBox.y >= strip.y - 0.5 && closeBox.bottom <= strip.bottom + 0.5,
    `${label}: the panel's × is in its header row (× ${closeBox.y.toFixed(1)}..${closeBox.bottom.toFixed(1)}, row ${strip.y.toFixed(1)}..${strip.bottom.toFixed(1)})`);
  assert.ok(strip.right - closeBox.right <= 14,
    `${label}: the panel's × is in its header row's right corner (× right ${closeBox.right.toFixed(1)}, row right ${strip.right.toFixed(1)})`);
  if (finger) {
    assert.ok(closeBox.w >= 28 && closeBox.h >= 28,
      `${label}: a finger gets ${closeBox.w.toFixed(0)}×${closeBox.h.toFixed(0)} on the panel's ×`);
  }
  await close.click();
  await page.waitForFunction(() => document.querySelector("#file-panel")?.classList.contains("right-panel-closed"), null, { timeout: 10000 });

  // The installed app's shape: the notch inset pushes the bar down, and the control
  // has to come with it (it is a topbar child, so the bar's own inset carries it).
  await page.evaluate(() => document.documentElement.setAttribute("data-standalone-safe-area", "true"));
  await page.waitForTimeout(300);
  const insetBar = await box(topbar);
  const insetControl = await box(toggle);
  assert.ok(insetControl.y >= insetBar.y - 0.5 && insetControl.bottom <= insetBar.bottom + 0.5,
    `${label} (installed app): the control stays in the inset bar (control ${insetControl.y.toFixed(1)}..${insetControl.bottom.toFixed(1)}, bar ${insetBar.y.toFixed(1)}..${insetBar.bottom.toFixed(1)})`);
  const insetHit = await topmostAt(toggle);
  assert.ok(isSelf(insetHit), `${label} (installed app): the control stays tappable, not under ${insetHit}`);
  assert.ok(insetBar.right - insetControl.right <= 12,
    `${label} (installed app): the control stays in the corner (control right ${insetControl.right.toFixed(1)}, bar right ${insetBar.right.toFixed(1)})`);
  await page.evaluate(() => document.documentElement.removeAttribute("data-standalone-safe-area"));

  console.log(`PASS: ${label}: the workspace control is in flow, in the topbar's upper-right corner, topmost at its centre (${control.w.toFixed(0)}×${control.h.toFixed(0)}), and the panel's × collapses the panel`);
}

// Standalone: the same shell on a live dev server, phone and desktop, touch and mouse.
if (process.argv[1]?.endsWith("panel-collapse.mjs")) {
  const base = process.env.PI_DESK_URL || "http://127.0.0.1:30141";
  const session = process.env.PI_DESK_SESSION || "";
  const url = `${base}/${session ? `?session=${session}` : ""}`;
  const browser = await chromium.launch();
  for (const view of [
    { label: "phone-390-touch", viewport: { width: 390, height: 844 }, touch: true },
    { label: "phone-397-mouse", viewport: { width: 397, height: 860 }, touch: false },
    { label: "desktop-1280", viewport: { width: 1280, height: 900 }, touch: false },
  ]) {
    const context = await browser.newContext({
      viewport: view.viewport, hasTouch: view.touch, isMobile: view.touch, locale: "en-US",
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await page.locator(".app-shell").first().waitFor({ state: "visible", timeout: 90000 });
    // A restored workspace can bring the panel back open.
    if (await page.locator("#file-panel.right-panel-open").count()) {
      await page.keyboard.press("Control+\\");
      await page.waitForTimeout(600);
    }
    await checkPanelCollapse(page, { label: view.label, finger: view.touch });
    assert.deepEqual(errors, [], `${view.label}: the page runs without a page error`);
    await context.close();
  }
  await browser.close();
}
