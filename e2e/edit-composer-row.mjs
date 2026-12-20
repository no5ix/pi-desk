import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium, webkit } from "playwright";

/**
 * "Edit from here" turns the prompt's own box into a composer, and the conversation's composer
 * stays at the bottom of the panel.
 *
 * What this measures, in a real page (a desktop and a phone):
 *
 *  - at rest the dock carries one composer and no row carries one;
 *  - the click opens a SECOND card inside the prompt's row, prefilled with the prompt's text,
 *    while the dock's card stays where it is with whatever the reader was typing in it — the
 *    two boxes never trade text, which is the whole point of two draft keys;
 *  - the row's card is the composer and not a plain textarea: the `+` hub and Send are in the
 *    row, and the row's `+` menu opens INSIDE the scrollport that clips it (the menu caps
 *    itself to the visible box — getVisibleTopBoundary in lib/composer-panel-placement.ts —
 *    which is the whole reason a full composer can live in a scrolling list at all);
 *  - the row's card keeps the row's right edge, the way the bubble it replaced did, and is
 *    wider than the prose bubble's cap on a desktop and fills the row on a phone;
 *  - sending from the dock while a row is being rewritten is an ordinary send from the bottom
 *    box: the row keeps editing (the leaf moves only for a send from the row);
 *  - Cancel removes the row's card and leaves the dock's draft untouched; a send from the row
 *    submits once, and the dock's draft is still untouched afterwards.
 *
 * The fixture mirrors components/ChatWindow.tsx's two-cards shape. The mirror is asserted
 * against the real sources at the end, so a fixture that drifts measures nothing.
 */
const out = "test-results/edit-composer-row";
await mkdir(out, { recursive: true });
await build({
  entryPoints: ["e2e/edit-composer-row.fixture.tsx"],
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
const server = createServer((req, res) => {
  if (req.url.startsWith("/fixture.js")) {
    res.setHeader("Content-Type", "text/javascript");
    res.end(js);
    return;
  }
  if (req.url.startsWith("/app.css")) {
    res.setHeader("Content-Type", "text/css");
    res.end(css);
    return;
  }
  res.setHeader("Content-Type", "text/html");
  res.end(`<!doctype html><html class="dark"><head><meta charset="utf-8"><link rel="stylesheet" href="/app.css">
<style>html,body,#root{height:100%;margin:0}.app-root-column{height:100%;display:flex;flex-direction:column}
.chat-composer-overlay{position:relative;flex:0 0 auto;background:var(--bg)}</style>
</head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`);
});
const port = await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

const EDIT_TITLE = "Edit from here — branches within this session";
const PROMPT = "implement the light theme edit tab selection colour";
const DOCK_DRAFT = "a draft in the dock composer";
const AFTER_DRAFT = "a new draft typed below the row";

const boxes = (page) => page.evaluate(() => {
  const rect = (selector) => {
    const el = document.querySelector(selector);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width };
  };
  const value = (selector) => document.querySelector(selector)?.value ?? null;
  return {
    cards: document.querySelectorAll(".chat-composer").length,
    cardInDock: !!document.querySelector(".chat-composer-dock .chat-composer"),
    cardInRow: !!document.querySelector(".message-edit-composer .chat-composer"),
    dockText: value(".chat-composer-dock .chat-input-textarea"),
    rowText: value(".message-edit-composer .chat-input-textarea"),
    editSlot: rect(".message-edit-composer"),
    card: rect(".message-edit-composer .chat-composer"),
    // The editing row is the user row that carries the card; the `.message-user` box is the
    // width and the right edge the card has to agree with.
    row: rect(".message-user.is-editing"),
    scroller: rect("#scroller"),
    menu: rect(".message-edit-composer .composer-plus-menu") ?? rect(".composer-plus-menu"),
    plus: !!document.querySelector(".message-edit-composer .composer-plus-button"),
    send: !!document.querySelector(".message-edit-composer .composer-send-button"),
    bubble: !!document.querySelector(".message-user-bubble"),
    editing: document.querySelector("#editing")?.textContent ?? "",
    sent: document.querySelector("#sent")?.textContent ?? "",
  };
});

async function runPass({ name, engine, viewport, phone }) {
  const browser = await engine.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}) });
  try {
    // The phone pass gets real touch events: the Cancel button must answer a tap,
    // not only a synthesised mouse click.
    const page = await browser.newPage({ viewport, ...(phone ? { hasTouch: true } : {}) });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${port}`);
    await page.waitForTimeout(250);
    assert.deepEqual(errors, [], `${name}: the fixture mounts the rows and the composer without a page error`);
    await page.waitForSelector(".chat-composer");

    const rest = await boxes(page);
    assert.equal(rest.cardInDock, true, `${name}: at rest the dock carries the conversation's composer`);
    assert.equal(rest.cardInRow, false, `${name}: at rest no row carries a composer`);
    assert.equal(rest.cards, 1, `${name}: one composer at rest`);
    assert.equal(rest.bubble, true, `${name}: the prompts are bubbles at rest`);

    // A draft in the bottom box is no reason to refuse an edit: the row opens its own card and
    // the dock keeps its draft, untouched.
    await page.locator(".chat-composer-dock .chat-input-textarea").fill(DOCK_DRAFT);
    await page.getByTitle(EDIT_TITLE, { exact: true }).nth(1).click({ force: true });
    await page.waitForSelector(".message-edit-composer .chat-composer");
    const editing = await boxes(page);
    // The card's fold (its own height transition) and the row's growth need a beat before the
    // artifact; the measurements above are taken on the settled box the effect lands on.
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${out}/${name}-editing.png` });
    assert.equal(editing.editing, "e3", `${name}: the row that was clicked is the editing row`);
    assert.equal(editing.cardInRow, true, `${name}: the prompt's own box carries a composer card`);
    assert.equal(editing.cardInDock, true, `${name}: the conversation's composer stays in the dock`);
    assert.equal(editing.cards, 2, `${name}: two boxes, the row's and the dock's`);
    assert.equal(editing.rowText, PROMPT, `${name}: the row's composer opens with the prompt's own text`);
    assert.equal(editing.dockText, DOCK_DRAFT, `${name}: the dock keeps the draft the reader was typing`);

    // Full functionality, not a bare textarea: the row's composer carries the `+` hub and Send,
    // and the dock's card keeps its own `+` hub at the same time.
    assert.equal(editing.plus, true, `${name}: the row's composer has the \`+\` hub (model, reasoning, tools, attach)`);
    assert.equal(editing.send, true, `${name}: the row's composer has Send`);
    assert.equal(await page.locator(".chat-composer-dock .composer-plus-button").count(), 1,
      `${name}: the dock's card is a full composer too`);

    // The row's card keeps the row's geometry: right-aligned like the bubble it replaces, and
    // wider than the prose bubble's cap on a desktop; the phone's row is the composer's width.
    assert.ok(Math.abs(editing.card.right - editing.row.right) <= (phone ? 24 : 40),
      `${name}: the card sits at the row's right edge (${Math.round(editing.card.right)} vs ${Math.round(editing.row.right)})`);
    if (phone) {
      assert.ok(editing.card.width >= editing.row.width * 0.9,
        `${name}: the phone's composer fills the row (${Math.round(editing.card.width)} of ${Math.round(editing.row.width)})`);
    } else {
      assert.ok(editing.card.width > editing.row.width * 0.78 + 8,
        `${name}: the composer is wider than the prose bubble it replaces (${Math.round(editing.card.width)} of ${Math.round(editing.row.width)})`);
    }

    // The `+` menu has to survive the list that clips it: it caps itself to the scrollport, so
    // every row of the menu is inside the visible box.
    await page.locator(".message-edit-composer .composer-plus-button").click();
    await page.waitForSelector(".message-edit-composer .composer-plus-menu");
    const opened = await boxes(page);
    assert.ok(opened.menu, `${name}: the row's composer opens its \`+\` menu`);
    assert.ok(opened.menu.top >= opened.scroller.top - 1 && opened.menu.bottom <= opened.scroller.bottom + 1,
      `${name}: the menu stays inside the scrollport that clips it (${Math.round(opened.menu.top)}..${Math.round(opened.menu.bottom)} inside ${Math.round(opened.scroller.top)}..${Math.round(opened.scroller.bottom)})`);
    assert.ok(opened.menu.width >= 200, `${name}: the menu keeps its explicit width (${Math.round(opened.menu.width)})`);
    // The popup's own 120ms entrance is mid-flight at the first frame; let it land before the
    // artifact, so the screenshot shows the menu the reader ends up with.
    await page.waitForTimeout(250);
    await page.screenshot({ path: `${out}/${name}-menu.png` });

    // The bottom box keeps its meaning while a row is being rewritten: a send from the dock is
    // an ordinary send, and the row keeps editing (only the row's send moves the branch).
    await page.keyboard.press("Escape");
    await page.locator(".chat-composer-dock .composer-send-button").click();
    const dockSent = await boxes(page);
    assert.equal(dockSent.sent, JSON.stringify([{ source: "dock", text: DOCK_DRAFT }]),
      `${name}: the dock sends as the dock, not as the edit`);
    assert.equal(dockSent.editing, "e3", `${name}: a dock send leaves the row's edit alone`);
    assert.equal(dockSent.cardInRow, true, `${name}: the row keeps its composer`);
    assert.equal(dockSent.dockText, "", `${name}: the dock's own send clears the dock, as any send does`);
    // The reader goes back to composing below while the row is still open.
    await page.locator(".chat-composer-dock .chat-input-textarea").fill(AFTER_DRAFT);

    // Cancel: the row's card goes away, the bubble comes back, and the dock's draft survives.
    await page.locator(".message-user.is-editing").getByRole("button", { name: "Cancel", exact: true }).click({ force: true });
    await page.waitForTimeout(150);
    const cancelled = await boxes(page);
    assert.equal(cancelled.editSlot, null, `${name}: Cancel takes the row's composer box away`);
    assert.equal(cancelled.cardInRow, false, `${name}: the row is a bubble again`);
    assert.equal(cancelled.cardInDock, true, `${name}: the conversation's composer was there all along`);
    assert.equal(cancelled.cards, 1, `${name}: one composer after Cancel`);
    assert.equal(cancelled.editing, "", `${name}: the row is no longer the editing row`);

    // The phone's press, as touch events: iOS Safari can consume the tap beside a
    // focused composer in the keyboard's dismissal and deliver no click, so the row's
    // Cancel must answer the touch's own lift (the swallowed-click sequence itself is
    // pinned as a reducer run in lib/touch-press.test.mjs).
    if (phone) {
      await page.getByTitle(EDIT_TITLE, { exact: true }).nth(1).tap({ force: true });
      await page.waitForSelector(".message-edit-composer .chat-composer");
      await page.locator(".message-edit-composer .chat-input-textarea").fill("fg");
      await page.locator(".message-user.is-editing")
        .getByRole("button", { name: "Cancel", exact: true })
        .tap({ force: true });
      await page.waitForTimeout(150);
      const tapped = await boxes(page);
      assert.equal(tapped.cardInRow, false, `${name}: a tap on Cancel closes the row's card`);
      assert.equal(tapped.editing, "", `${name}: the tapped Cancel leaves the row a bubble`);
      assert.equal(tapped.cardInDock, true, `${name}: the tap never takes the dock's composer`);
      assert.equal(tapped.dockText, AFTER_DRAFT, `${name}: the tap leaves the dock's draft alone`);
      // The activation's window (TOUCH_ACTIVATION_CLICK_MS in lib/touch-press.ts) keeps the
      // tap's own synthesized click from acting on a control the commit mounted under it.
      // The mouse pass below starts after the window closes, as a real reader's next gesture
      // does — a mouse click inside it is swallowed on purpose.
      await page.waitForTimeout(850);
    }

    // Send from the row: the rewrite submits once, and the dock's draft is untouched.
    await page.getByTitle(EDIT_TITLE, { exact: true }).nth(1).click({ force: true });
    await page.waitForSelector(".message-edit-composer .chat-composer");
    await page.locator(".message-edit-composer .chat-input-textarea").fill("rewritten from the row");
    await page.locator(".message-edit-composer .composer-send-button").click();
    await page.waitForTimeout(150);
    const sent = await boxes(page);
    assert.equal(sent.sent, JSON.stringify([
      { source: "dock", text: DOCK_DRAFT },
      { source: "edit", text: "rewritten from the row" },
    ]), `${name}: the row's composer sends the rewrite as the edit`);
    assert.equal(sent.editSlot, null, `${name}: the sent row is a bubble again`);
    assert.equal(sent.cardInDock, true, `${name}: the dock's composer is still the dock's`);
    assert.equal(sent.cards, 1, `${name}: one composer after the send`);
    // The dock's draft survived the whole pass: the rewrite never wrote into the session's key.
    assert.equal(sent.dockText, AFTER_DRAFT, `${name}: the dock's draft outlives the edit`);

    assert.deepEqual(errors, [], `${name}: no page errors`);
    await page.screenshot({ path: `${out}/${name}-after.png` });
  } finally {
    await browser.close();
  }
}

try {
  await runPass({ name: "desktop", engine: chromium, viewport: { width: 1280, height: 620 }, phone: false });
  await runPass({ name: "phone", engine: webkit, viewport: { width: 390, height: 844 }, phone: true });
} finally {
  await new Promise((resolve) => server.close(resolve));
}

// The fixture mirrors the shell's shape. A mirror that drifts measures nothing, so the two are
// compared: the same dock slot rendered directly, the same portal into the row's box, the same
// two draft keys, the same placement rule, the same prefill, the same send source.
const shell = (await readFile("components/ChatWindow.tsx", "utf8")).replace(/\r\n/g, "\n");
const fixture = (await readFile("e2e/edit-composer-row.fixture.tsx", "utf8")).replace(/\r\n/g, "\n");
for (const [file, needle, label] of [
  [shell, '<div className="chat-composer-dock">{chatInputElement}</div>', "the shell renders the dock's card in the dock"],
  [fixture, '<div className="chat-composer-dock">', "the fixture's dock renders its card in the dock"],
  [shell, "createPortal(editComposerElement, editComposerSlot)", "the shell portals the row's card into the row's box"],
  [fixture, "createPortal(\n            <ChatInput", "the fixture portals its row card into the row's box"],
  [shell, "if (!editingMessage || !editComposerSlot) return;\n    editComposerRef.current?.replaceMessage(editingMessage);", "the shell prefills the row's card through its own handle"],
  [fixture, "if (!editingMessage || !editSlot) return;\n    editInput.current?.replaceMessage(editingMessage);", "the fixture prefills the same way"],
  [shell, "draftKey={editDraftKey}", "the row's card has its own draft key"],
  [fixture, 'draftKey="edit-composer-row-edit"', "the fixture's row card has its own draft key"],
  [shell, 'placement="dock"', "the dock card is told where it is"],
  [fixture, 'placement="dock"', "the fixture's dock card is told where it is"],
  [shell, 'placement="inline"', "the row card is told where it is"],
  [fixture, 'placement="inline"', "the fixture's row card is told where it is"],
  [shell, 'handleSend(text, images, "edit")', "the row's card sends as a rewrite"],
  [fixture, "setEditingEntryId(entryId)", "the fixture's edit opens the row without touching the dock"],
]) {
  assert.ok(file.includes(needle), `${label}; missing: ${needle}`);
}

console.log("Edit from here: the prompt's own box opens a full composer, prefilled, menus and all, on a desktop and a phone, while the conversation's composer stays in the dock with its own draft");
