import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium, webkit } from "playwright";

/**
 * "Edit from here" turns the prompt's own box into the composer.
 *
 * The ask: click the control under a previous prompt and that prompt's box changes into a
 * chat composer — the composer's full functionality, with the prompt's text in it. What this
 * measures, in a real page (desktop and phone):
 *
 *  - at rest the card sits in the conversation's dock and no row carries a composer;
 *  - the click moves the ONE card into the row: the row owns `.chat-composer`, the dock owns
 *    none, and the textarea holds the prompt's text (the same instance, moved: a second
 *    composer is two drafts, and a moved React element loses the text the click restored);
 *  - the card is the composer and not a plain textarea: the `+` hub and Send are in the row,
 *    and the row's `+` menu opens INSIDE the scrollport that clips it — the menu caps itself to
 *    the visible box (getVisibleTopBoundary in lib/composer-panel-placement.ts), which is the
 *    whole reason a full composer can live in a scrolling list at all;
 *  - the card keeps the row's right edge, the way the bubble it replaced did, and is wider than
 *    the prose bubble's cap on a desktop and fills the row on a phone;
 *  - Cancel gives the bubble back, hands the card to the dock, and keeps the text;
 *  - a draft already in the box refuses the click (the admission guard), and the bubble stays;
 *  - Send submits the prompt once, leaves the row a bubble, and returns the card to the dock.
 *
 * The fixture mirrors components/ChatWindow.tsx's one-instance, two-homes shape. The mirror is
 * asserted against the real sources at the end, so a fixture that drifts measures nothing.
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

const boxes = (page) => page.evaluate(() => {
  const rect = (selector) => {
    const el = document.querySelector(selector);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width };
  };
  return {
    cardInDock: !!document.querySelector(".chat-composer-dock .chat-composer"),
    cardInRow: !!document.querySelector(".message-edit-composer .chat-composer"),
    editSlot: rect(".message-edit-composer"),
    card: rect(".chat-composer"),
    // The editing row is the user row the card moved into; the `.message-user` box is the
    // width and the right edge the card has to agree with.
    row: rect(".message-user.is-editing") ?? rect(".message-user"),
    scroller: rect("#scroller"),
    menu: rect(".composer-plus-menu"),
    text: document.querySelector(".chat-input-textarea")?.value ?? null,
    plus: !!document.querySelector(".message-edit-composer .composer-plus-button"),
    send: !!document.querySelector(".message-edit-composer .composer-send-button"),
    bubble: !!document.querySelector(".message-user-bubble"),
    editing: document.querySelector("#editing")?.textContent ?? "",
    admitted: document.querySelector("#admitted")?.textContent ?? "",
    sent: document.querySelector("#sent")?.textContent ?? "",
  };
});

async function runPass({ name, engine, viewport, phone }) {
  const browser = await engine.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}) });
  try {
    const page = await browser.newPage({ viewport });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${port}`);
    await page.waitForTimeout(250);
    assert.deepEqual(errors, [], `${name}: the fixture mounts the rows and the composer without a page error`);
    await page.waitForSelector(".chat-composer");

    const rest = await boxes(page);
    assert.equal(rest.cardInDock, true, `${name}: at rest the card is the conversation's dock composer`);
    assert.equal(rest.editSlot, null, `${name}: no row carries a composer box at rest`);
    assert.equal(rest.bubble, true, `${name}: the prompts are bubbles at rest`);
    assert.equal(await page.locator(".chat-composer").count(), 1, `${name}: one composer, never two`);

    // A draft already in the box refuses the edit (the admission guard), and nothing moves.
    await page.locator(".chat-composer-dock .chat-input-textarea").fill("a draft in the dock");
    await page.getByTitle(EDIT_TITLE, { exact: true }).nth(1).click({ force: true });
    const refused = await boxes(page);
    assert.equal(refused.admitted, "blocked", `${name}: a non-empty composer refuses to take over the row`);
    assert.equal(refused.editSlot, null, `${name}: the refusal leaves every row a bubble`);
    assert.equal(refused.cardInDock, true, `${name}: the refused card stays in the dock`);
    assert.equal(refused.text, "a draft in the dock", `${name}: the refusal keeps the draft`);

    // The click that is accepted: the row's box becomes the composer, with the prompt in it.
    await page.locator(".chat-composer-dock .chat-input-textarea").fill("");
    await page.getByTitle(EDIT_TITLE, { exact: true }).nth(1).click({ force: true });
    await page.waitForSelector(".message-edit-composer .chat-composer");
    const editing = await boxes(page);
    // The card's fold (its own height transition) and the row's growth need a beat before the
    // artifact; the measurements above are taken on the settled box the effect lands on.
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${out}/${name}-editing.png` });
    assert.equal(editing.admitted, "accepted", `${name}: the edit is admitted`);
    assert.equal(editing.editing, "e3", `${name}: the row that was clicked is the editing row`);
    assert.equal(editing.cardInRow, true, `${name}: the prompt's own box carries the composer card`);
    assert.equal(editing.cardInDock, false, `${name}: the dock has no composer while the row is the composer`);
    assert.equal(await page.locator(".chat-composer").count(), 1, `${name}: the card moved; it was never copied`);
    assert.equal(editing.text, PROMPT, `${name}: the composer opens with the prompt's own text`);

    // Full functionality, not a bare textarea: the row's composer carries the `+` hub and Send.
    assert.equal(editing.plus, true, `${name}: the row's composer has the \`+\` hub (model, reasoning, tools, attach)`);
    assert.equal(editing.send, true, `${name}: the row's composer has Send`);

    // The card keeps the row's geometry: right-aligned like the bubble it replaces, and wider
    // than the prose bubble's cap on a desktop; the phone's row is the composer's width.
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
    await page.waitForSelector(".composer-plus-menu");
    const opened = await boxes(page);
    assert.ok(opened.menu, `${name}: the row's composer opens its \`+\` menu`);
    assert.ok(opened.menu.top >= opened.scroller.top - 1 && opened.menu.bottom <= opened.scroller.bottom + 1,
      `${name}: the menu stays inside the scrollport that clips it (${Math.round(opened.menu.top)}..${Math.round(opened.menu.bottom)} inside ${Math.round(opened.scroller.top)}..${Math.round(opened.scroller.bottom)})`);
    assert.ok(opened.menu.width >= 200, `${name}: the menu keeps its explicit width (${Math.round(opened.menu.width)})`);
    // The popup's own 120ms entrance is mid-flight at the first frame; let it land before the
    // artifact, so the screenshot shows the menu the reader ends up with.
    await page.waitForTimeout(250);
    await page.screenshot({ path: `${out}/${name}-menu.png` });

    // Cancel: the bubble comes back, the card returns to the dock, and the text survives.
    await page.keyboard.press("Escape");
    await page.locator(".message-user.is-editing").getByRole("button", { name: "Cancel", exact: true }).click({ force: true });
    await page.waitForSelector(".chat-composer-dock .chat-composer");
    const cancelled = await boxes(page);
    assert.equal(cancelled.editSlot, null, `${name}: Cancel takes the row's composer box away`);
    assert.equal(cancelled.cardInDock, true, `${name}: Cancel hands the card back to the dock`);
    assert.equal(cancelled.cardInRow, false, `${name}: the row is a bubble again`);
    assert.equal(cancelled.text, PROMPT, `${name}: Cancel loses nothing: the text travels with the card`);
    assert.equal(cancelled.editing, "", `${name}: the row is no longer the editing row`);

    // Send from the row. Cancel kept the text (its rule), so the box is cleared first — the
    // admission guard refuses an edit into a composer that already holds something.
    await page.locator(".chat-composer-dock .chat-input-textarea").fill("");
    await page.getByTitle(EDIT_TITLE, { exact: true }).nth(1).click({ force: true });
    await page.waitForSelector(".message-edit-composer .chat-composer");
    await page.locator(".message-edit-composer .chat-input-textarea").fill("rewritten from the row");
    await page.locator(".message-edit-composer .composer-send-button").click();
    await page.waitForSelector(".chat-composer-dock .chat-composer");
    const sent = await boxes(page);
    assert.equal(sent.sent, JSON.stringify(["rewritten from the row"]), `${name}: the row's composer sends the prompt`);
    assert.equal(sent.editSlot, null, `${name}: the sent row is a bubble again`);
    assert.equal(sent.cardInDock, true, `${name}: the card is back in the dock after the send`);
    assert.equal(sent.text, "", `${name}: the composer is empty after the send`);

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

// The fixture mirrors the shell's shape. A mirror that drifts measures nothing, so the two
// are compared: the same host node, the same move, the same dock slot, the same placement.
const shell = (await readFile("components/ChatWindow.tsx", "utf8")).replace(/\r\n/g, "\n");
const fixture = (await readFile("e2e/edit-composer-row.fixture.tsx", "utf8")).replace(/\r\n/g, "\n");
for (const marker of [
  'host.className = "chat-composer-host";',
  "target.appendChild(composerHost);",
  "?? dockComposerRef.current;",
  'className="chat-composer-dock"',
]) {
  assert.ok(shell.includes(marker), `the shell is missing the shape the fixture mirrors: ${marker}`);
  assert.ok(fixture.includes(marker), `the fixture no longer mirrors the shell: ${marker}`);
}
assert.ok(shell.includes("createPortal(chatInputElement, composerHost)"), "the shell portals its one composer element");
assert.ok(fixture.includes("createPortal(composer, composerHost)"), "the fixture portals its one composer element");
assert.ok(shell.includes("placement={composerPlacement}"), "the shell tells the card which home it is in");
assert.ok(fixture.includes('placement={editSlot ? "inline" : "dock"}'), "the fixture mirrors that placement rule");

console.log("Edit from here: the prompt's own box becomes the conversation's one composer, prefilled, menus and all, on a desktop and a phone; Cancel and Send give the bubble back");
