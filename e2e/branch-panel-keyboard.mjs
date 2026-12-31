import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";

/**
 * The composer's branch panel on a phone, measured in a browser with the keyboard open.
 *
 * The report is an iPhone screenshot of the new-worktree form: it opened above the composer, in
 * the band the software keyboard occupies, with its field and its Create row under the keys —
 * "on mobile devices, this panel should show up below the conversation header, don't overlap with
 * the keyboard below".
 *
 * The phone's geometry is the whole cause: iOS keeps the layout viewport at the screen's full
 * height while the keyboard covers it, so the composer's chip — the control the panel hangs from
 * — sits *under* the keyboard. A panel anchored to it is placed there. Pinned, the panel's top
 * edge is the conversation header, and its cap is the room the visible box leaves.
 *
 * The real panel, the app's real chrome and the app's real stylesheet, opened the way the chip
 * opens it (`e2e/branch-panel-keyboard.fixture.jsx`, asserted against the chip's source below).
 * The keyboard is scripted on `window.visualViewport` — the only news iOS gives a page — and the
 * three passes are:
 * - the phone at rest: the panel's top edge is the header's bottom, its tail inside the window;
 * - the phone with the keyboard up: the same top edge, nothing under the keys, and the numbers
 *   the shipped placement produced (the anchor's own spot) named as the bug;
 * - the controls: a panel with the pin taken away is a panel whose top is not the header, and a
 *   desktop panel keeps the edge its pointer is on.
 *
 * Run: `node e2e/branch-panel-keyboard.mjs` (it starts its own static server and browser).
 */
const out = "test-results/branch-panel-keyboard";
await mkdir(out, { recursive: true });
await build({
  entryPoints: ["e2e/branch-panel-keyboard.fixture.jsx"],
  bundle: true,
  platform: "browser",
  outfile: `${out}/fixture.js`,
  jsx: "automatic",
  alias: { "@": process.cwd() },
  define: { "process.env.NODE_ENV": '"production"' },
  logLevel: "warning",
});
const js = await readFile(`${out}/fixture.js`);
const css = (await Promise.all(["app/globals.css", "app/settings.css", "app/native-theme.css"]
  .map((path) => readFile(path, "utf8")))).map((text) => text.replace(/^@import[^;]*;/gm, "")).join("\n");

function serve() {
  const server = createServer((req, res) => {
    if (req.url === "/fixture.js") {
      res.setHeader("Content-Type", "text/javascript");
      res.end(js);
      return;
    }
    if (req.url === "/styles.css") {
      res.setHeader("Content-Type", "text/css");
      res.end(css);
      return;
    }
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/styles.css"></head>
<body style="margin:0;background:var(--bg)"><div id="root"></div><script src="/fixture.js"></script></body></html>`);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

const MEASURE = () => {
  const box = (el) => {
    const r = el.getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
  };
  const visible = () => {
    const v = window.visualViewport;
    const top = v?.offsetTop ?? 0;
    const left = v?.offsetLeft ?? 0;
    const height = v?.height ?? window.innerHeight;
    const width = v?.width ?? window.innerWidth;
    return { top, left, bottom: top + height, right: left + width, height, width };
  };
  const panel = document.querySelector(".sidebar-project-context-menu");
  const field = panel.querySelector(".sidebar-project-context-menu-form input");
  const actions = Array.from(panel.querySelectorAll(".sidebar-project-context-menu-confirm-actions button"));
  return {
    panel: box(panel),
    // Where the panel says what it creates: the sentence, the folder, the field, the buttons.
    sentence: box(panel.querySelector(".sidebar-project-context-menu-worktree-sentence")),
    field: box(field),
    create: box(actions[0]),
    cancel: box(actions[1]),
    chip: box(document.querySelector(".chat-branch-context")),
    topbar: box(document.querySelector(".app-topbar")),
    column: box(document.querySelector(".chat-window")),
    visible: visible(),
    layout: { width: window.innerWidth, height: window.innerHeight },
    legacyTop: window.__legacyPlacement?.top() ?? null,
    room: window.__legacyPlacement?.room() ?? null,
  };
};

/** The phone's on-screen keyboard: the visual viewport shrinks, the layout viewport does not. */
const setKeyboard = (height) => {
  const viewport = window.visualViewport;
  for (const [key, value] of Object.entries({ height, width: window.innerWidth, offsetTop: 0, offsetLeft: 0 })) {
    Object.defineProperty(viewport, key, { configurable: true, get: () => value });
  }
  viewport.dispatchEvent(new Event("resize"));
};

const PHONE = { width: 390, height: 844 };
const KEYBOARD_VISIBLE_HEIGHT = 400;
const MARGIN = 8;

const browser = await chromium.launch();

async function openPage(query, viewport) {
  const server = await serve();
  const page = await browser.newPage({ viewport, isMobile: true, hasTouch: true, reducedMotion: "reduce" });
  await page.goto(`http://127.0.0.1:${server.address().port}/?${query}`, { waitUntil: "domcontentloaded" });
  await page.click(".chat-branch-context");
  // The phone's panel stays hidden until its placement is settled, so the first box measured is
  // the final rectangle.
  await page.waitForFunction(() => {
    const panel = document.querySelector(".sidebar-project-context-menu");
    return Boolean(panel)
      && getComputedStyle(panel).visibility !== "hidden"
      && panel.getBoundingClientRect().height > 40;
  }, null, { timeout: 5000 });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  return { page, server };
}

const inside = (box, edge, label, what = "box") => {
  assert.ok(box.top >= edge.top - 0.5 && box.bottom <= edge.bottom + 0.5
    && box.left >= edge.left - 0.5 && box.right <= edge.right + 0.5,
    `${label}: the ${what} is inside the visible box (${box.top.toFixed(1)}…${box.bottom.toFixed(1)} of ${edge.top.toFixed(1)}…${edge.bottom.toFixed(1)})`);
};

// ---------------------------------------------------------------- the phone, keyboard up

const { page, server } = await openPage("", PHONE);

const rest = await page.evaluate(MEASURE);
assert.ok(rest.legacyTop !== null, "the fixture exposes the placement that shipped before the fix");
// The panel is a sheet under the conversation header, not a box over the composer.
assert.ok(Math.abs(rest.panel.top - rest.topbar.bottom) <= 1,
  `at rest the panel's top edge is the header's bottom (${rest.panel.top.toFixed(1)} of ${rest.topbar.bottom.toFixed(1)})`);
inside(rest.panel, rest.visible, "at rest");
inside(rest.field, rest.visible, "at rest", "branch field");
inside(rest.create, rest.visible, "at rest", "Create button");
assert.ok(rest.panel.bottom < rest.chip.top,
  `and it is above the composer it belongs to (${rest.panel.bottom.toFixed(1)} over ${rest.chip.top.toFixed(1)})`);
await page.screenshot({ path: `${out}/rest.png` });

// The keyboard. The panel re-places on the visual viewport's own `resize`, the only news iOS sends.
await page.evaluate(setKeyboard, KEYBOARD_VISIBLE_HEIGHT);
await page.waitForTimeout(120);
await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

const open = await page.evaluate(MEASURE);
const keyboardTop = open.visible.bottom;
assert.ok(Math.abs(keyboardTop - KEYBOARD_VISIBLE_HEIGHT) <= 1,
  `the simulated keyboard leaves a ${keyboardTop.toFixed(0)}px-tall visible box`);
assert.ok(open.layout.height > keyboardTop + 200,
  "and the layout viewport keeps the screen's full height, which is what makes the bug possible");

// 1. The panel did not move, and it is under the header.
assert.ok(Math.abs(open.panel.top - open.topbar.bottom) <= 1,
  `with the keyboard up the panel is still a sheet under the header (${open.panel.top.toFixed(1)} of ${open.topbar.bottom.toFixed(1)})`);
assert.ok(Math.abs(open.panel.top - rest.panel.top) <= 1,
  `and the panel did not travel between the two states (${rest.panel.top.toFixed(1)} → ${open.panel.top.toFixed(1)})`);

// 2. Nothing of the panel is under the keys: the panel, the sentence it reads, the field typed in,
//    and both buttons.
inside(open.panel, open.visible, "keyboard open", "panel");
inside(open.sentence, open.visible, "keyboard open", "form's sentence");
inside(open.field, open.visible, "keyboard open", "branch field");
inside(open.create, open.visible, "keyboard open", "Create button");
inside(open.cancel, open.visible, "keyboard open", "Cancel button");
assert.ok(open.panel.bottom <= keyboardTop - MARGIN + 0.5,
  `the panel stops above the keyboard (${open.panel.bottom.toFixed(1)} <= ${keyboardTop - MARGIN})`);
assert.ok(open.chip.top > keyboardTop,
  `the chip that opened it is under the keys (${open.chip.top.toFixed(1)} > ${keyboardTop.toFixed(1)}) — the anchor is not a place to put a panel`);

// 3. The pre-fix placement, named as a number: the anchor's own spot. Its box is under the keys.
const legacyBottom = open.legacyTop + open.panel.height;
assert.ok(open.legacyTop > keyboardTop,
  `the placement that shipped opens the panel at ${open.legacyTop.toFixed(0)}, below the keyboard's own edge (${keyboardTop.toFixed(0)})`);
assert.ok(legacyBottom > keyboardTop,
  `and its tail is at ${legacyBottom.toFixed(0)} — the field, the Create row and the keys share the screen`);

// 4. The room the panel is capped to is the visible box's room, not the distance from a control
//    the keyboard covers.
assert.ok(open.room <= keyboardTop - MARGIN - open.topbar.bottom,
  `the panel's own cap fits the visible box (${open.room} <= ${keyboardTop - MARGIN - open.topbar.bottom})`);
assert.ok(open.panel.height <= open.room,
  `and the panel does not outgrow it (${open.panel.height.toFixed(1)} <= ${open.room})`);
await page.screenshot({ path: `${out}/keyboard.png` });
await page.close();
server.close();

// ---------------------------------------------------------------- the controls

// The pin taken away: the panel hangs off the chip again, so its top edge is not the header. This
// is the state the user's screenshot shows, and the check must be able to see it.
const control = await openPage("pin=0", PHONE);
await control.page.evaluate(setKeyboard, KEYBOARD_VISIBLE_HEIGHT);
await control.page.waitForTimeout(120);
const unpinned = await control.page.evaluate(MEASURE);
assert.ok(unpinned.panel.top > unpinned.topbar.bottom + 40,
  `the control pass sees the defect: an unpinned panel's top is ${unpinned.panel.top.toFixed(0)}, not the header's ${unpinned.topbar.bottom.toFixed(0)}`);
assert.ok(Math.abs(unpinned.panel.top - rest.panel.top) > 40,
  `it moved ${Math.abs(unpinned.panel.top - rest.panel.top).toFixed(0)}px from where the phone's panel sits`);
await control.page.screenshot({ path: `${out}/control-unpinned.png` });
await control.page.close();
control.server.close();

// Desktop: no pin, no phone — the panel keeps the edge its pointer is on. The clamp only bites
// when the anchor is out of the room, and the desktop anchor never is.
const desktop = await openPage("pin=0", { width: 1200, height: 800 });
const wide = await desktop.page.evaluate(MEASURE);
assert.ok(Math.abs(wide.panel.bottom - (wide.chip.top - 4)) <= 2,
  `a desktop panel keeps its edge at the chip (${wide.panel.bottom.toFixed(1)} at ${wide.chip.top.toFixed(1)})`);
inside(wide.panel, wide.visible, "desktop");
await desktop.page.screenshot({ path: `${out}/desktop.png` });
await desktop.page.close();
desktop.server.close();

// ---------------------------------------------------------------- the fixture mirrors the chip

// A fixture that drifts measures nothing: the chip's own opening is the code under test.
const chipSource = await readFile("components/ComposerBranchMenu.tsx", "utf8");
const fixtureSource = await readFile("e2e/branch-panel-keyboard.fixture.jsx", "utf8");
for (const marker of [
  "const box = visibleViewportBox();",
  "const topLimit = getTopbarBoundary(button);",
  "portalledMenuBounds(button)",
  "{ gap: MENU_GAP, topLimit, side, pinToTop }",
  // The cap's name, as the chip spells it: the fixture is only a mirror while it calls
  // the same expression, so the marker follows components/ComposerBranchMenu.tsx.
  "Math.min(PANEL_MAX_CONTENT_WIDTH_PX, Math.max(0, box.width - 2 * MENU_MARGIN))",
  "setPanelMinWidth(",
]) {
  assert.ok(chipSource.includes(marker), `the chip calls ${marker}`);
  assert.ok(fixtureSource.includes(marker), `the fixture calls ${marker}`);
}
assert.match(chipSource, /pinToTop=\{isMobile\}/, "the chip pins the phone's panel");
assert.match(fixtureSource, /pinToTop=\{PIN\}/, "and the fixture's ?pin=0 is the switch that lifts it");

await browser.close();

console.log(
  `branch panel, phone ${PHONE.width}x${PHONE.height}: the panel's top edge is the conversation header (${rest.panel.top.toFixed(0)} = ${rest.topbar.bottom.toFixed(0)}), `
  + `with a ${KEYBOARD_VISIBLE_HEIGHT}px visible box it does not move (${rest.panel.top.toFixed(0)} → ${open.panel.top.toFixed(0)}), `
  + `its tail is at ${open.panel.bottom.toFixed(0)} above the keys at ${keyboardTop.toFixed(0)}, and its field, its sentence and both buttons are above them; `
  + `the placement that shipped put it at ${open.legacyTop.toFixed(0)} (tail ${legacyBottom.toFixed(0)}) — under the keyboard; `
  + `an unpinned phone panel sits ${unpinned.panel.top.toFixed(0)}, a desktop panel keeps its edge at the chip`,
);
