import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";

// Real memoized MessageView, updated in place like optimistic -> SSE -> history.
// No model/API calls and no writes to the user's sessions.
const out = "test-results/user-image-display";
await mkdir(out, { recursive: true });
await build({ entryPoints: ["e2e/user-image-display.fixture.tsx"], bundle: true, platform: "browser", format: "iife", outfile: `${out}/fixture.js`, define: { "process.env.NODE_ENV": '"production"' }, jsx: "automatic", logLevel: "warning" });
const js = await readFile(`${out}/fixture.js`);
const css = (await Promise.all(["app/globals.css", "app/settings.css", "app/native-theme.css"].map((p) => readFile(p, "utf8")))).map((text) => text.replace(/^@import[^;]*;/gm, "")).join("\n");
const server = createServer((req, res) => {
  if (req.url?.startsWith("/api/")) { res.setHeader("Content-Type", "application/json"); res.end("{}"); return; }
  res.setHeader("Content-Type", req.url === "/fixture.js" ? "text/javascript" : req.url === "/style.css" ? "text/css" : "text/html; charset=utf-8");
  res.end(req.url === "/fixture.js" ? js : req.url === "/style.css" ? css : '<!doctype html><html><head><link rel="stylesheet" href="/style.css"></head><body><div id="root"></div><script src="/fixture.js"></script></body>');
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}) });
try {
  const page = await browser.newPage();
  const errors = []; page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  const bubble = page.locator(".message-user-bubble");
  await bubble.waitFor();
  for (const action of [null, "Deliver normalized event", "Load history"]) {
    if (action) await page.getByRole("button", { name: action, exact: true }).click();
    assert.equal((await bubble.textContent()).trim(), "describe");
    assert.equal(await bubble.locator("img").count(), 1);
    assert.match(await bubble.locator("img").getAttribute("src"), /^data:image\/png;base64,iVBOR/);
  }
  const dock = page.locator(".chat-composer-dock textarea");
  const row = page.locator(".message-edit-composer textarea");
  const edit = page.getByTitle("Edit from here — branches within this session", { exact: true });
  // The fixture's normalization note, in the words the stored prompt carries.
  const note = "[Image: original 2100x1180, displayed at 2000x1124. Multiply coordinates by 1.05 to map to original image.]";
  const deliveredText = "describe\n\n[Image converted from image/tiff to image/png.]\n" + note;
  const resentText = "describe\n\n" + note;

  // The composer at the bottom keeps its own draft: an edit opens a card in the prompt's row and
  // never refills, empties, or refuses because of what the reader was typing below (the shape
  // this file used to pin — a non-empty composer refusing the edit — is gone with the single
  // composer it belonged to).
  await dock.fill("existing draft");
  await edit.click({ force: true });
  await page.waitForSelector(".message-edit-composer .chat-composer");
  assert.equal(await page.locator(".message-user-bubble").count(), 0,
    "the prompt's own box becomes the composer: the bubble steps out while its row edits");
  assert.equal(await row.inputValue(), deliveredText, "the row's composer opens with the prompt as it is stored");
  assert.equal(await dock.inputValue(), "existing draft", "the bottom composer keeps the reader's draft");
  // The image travels with the prompt into the row's composer, and it names its own control.
  const draft = JSON.parse(await page.locator("#draft").textContent());
  assert.equal(draft.content[0].text, deliveredText);
  assert.equal(draft.content[1].type, "image");
  assert.match(await page.locator("#stored").textContent(), /Multiply coordinates/);
  const removeImage = page.getByRole("button", { name: "Remove image", exact: true });
  assert.equal(await removeImage.count(), 1, "the row's composer carries the attached image and its remove control");
  assert.equal(await page.locator(".message-edit-composer .chat-composer-attachments img").count(), 1,
    "the attached image is shown in the row's composer");

  // The row's card is a full composer: the `+` hub is there, and so is the dock's own.
  assert.equal(await page.locator(".message-edit-composer .composer-plus-button").count(), 1);
  assert.equal(await page.locator(".chat-composer-dock .composer-plus-button").count(), 1);

  // "Resend edit" replaces the stored prompt with a normalized one. The box already holds the
  // reader's text, so the composer's own rule (components/ChatInput.tsx canRestoreUserMessage,
  // pinned in components/ChatInput.test.mjs) keeps what is on screen.
  await page.getByRole("button", { name: "Resend edit", exact: true }).click();
  assert.equal(await row.inputValue(), deliveredText, "a restore never overwrites text the reader is editing");

  // Emptying the row's card is the text's own clear plus the attachment's ×; leaving the edit is
  // Cancel's job. The fixture stacks bare boxes with no app shell around them, so the bubble
  // paints over the short composer's row and these links are clicked the same way.
  await row.fill("");
  await removeImage.click();
  assert.equal(await removeImage.count(), 0, "the image is gone");
  await page.getByRole("button", { name: "Resend edit", exact: true }).click();
  assert.equal(await row.inputValue(), resentText, "an empty card takes the prompt the row is rewriting");
  assert.equal(await removeImage.count(), 1, "with it the attached image comes back");

  await page.getByRole("button", { name: "Cancel", exact: true }).click({ force: true });
  assert.equal(await page.locator(".message-edit-composer").count(), 0, "the row is a bubble again");
  assert.equal((await bubble.textContent()).trim(), "describe", "Cancel gives the bubble back");
  assert.equal(await dock.inputValue(), "existing draft",
    "the bottom composer was never part of the edit: its draft outlives the whole pass");

  assert.deepEqual(errors, []);
  console.log("PASS: live MessageView optimistic/delivered/history/edit/resend, attachments preserved, the dock composer untouched");
} finally { await browser.close(); await new Promise((resolve) => server.close(resolve)); }
