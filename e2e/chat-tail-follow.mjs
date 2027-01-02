import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";

const out = "test-results/chat-tail-follow";
await mkdir(out, { recursive: true });
const [hookSource, chatSource, fixtureSource] = await Promise.all([
  readFile("hooks/useAgentSession.ts", "utf8"),
  readFile("components/ChatWindow.tsx", "utf8"),
  readFile("e2e/chat-tail-follow.fixture.jsx", "utf8"),
]);
// Keep this browser fixture tied to the production integration it exercises.
assert.ok(hookSource.includes("createTailFollowScheduler"), "the hook must use the tested frame scheduler");
assert.ok(hookSource.includes("sessionHookMountedRef.current && sessionGenerationRef.current === generation"),
  "the production callback must reject stale session generations and unmounted hooks");
assert.ok(chatSource.includes("new ResizeObserver(() => {") && chatSource.includes("syncScrollToTail();") && chatSource.includes("observer?.observe(composer)"),
  "ChatWindow must reconcile tail geometry from transcript ResizeObserver");
assert.ok(chatSource.includes("allowTailShrink: tailFollowAttachedRef.current"),
  "the production composer spacer must use the authoritative attached-to-tail state");
// Scroll events are delivered at a later frame boundary than the write that
// queued them. A gap-only attached rule reads an unmoved tail viewport against
// a document that has since grown as a detach, gates off every tail sync, and
// deadlocks the follow at a stale position. The fixture must derive attachment
// from the same movement-aware production rule the hook runs.
assert.ok(fixtureSource.includes("getLiveFollowAttached("),
  "the fixture must use the production movement-aware tail-attachment rule");
assert.ok(fixtureSource.includes("previousTopRef.current = container.scrollTop"),
  "the fixture must keep a previous-top baseline so scroll events can tell a hand move from layout");

await build({
  entryPoints: ["e2e/chat-tail-follow.fixture.jsx"],
  bundle: true,
  platform: "browser",
  format: "iife",
  outfile: `${out}/fixture.js`,
  jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"' },
  logLevel: "warning",
});
const js = await readFile(`${out}/fixture.js`, "utf8");
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
*{box-sizing:border-box}html,body,#root{margin:0;width:100%;height:100%;overflow:hidden;font:14px system-ui}
.transcript{position:absolute;inset:0;overflow-y:auto;overflow-x:hidden;overflow-anchor:none;padding:12px 16px 0}
.transcript-content{display:flex;flex-direction:column;gap:8px;min-height:100%}
.message{height:74px;flex:none;padding:14px;border:1px solid #bbb;border-radius:8px;background:#fafafa}
.composer-spacer{height:104px;flex:none}
.composer{position:fixed;z-index:2;left:0;right:0;bottom:0;background:#e8e8e8;border-top:1px solid #999;padding:12px;display:flex;align-items:center;gap:12px}
button{padding:8px 12px}
</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`;
const server = createServer((request, response) => {
  response.setHeader("Content-Type", request.url === "/fixture.js" ? "text/javascript" : "text/html");
  response.end(request.url === "/fixture.js" ? js : html);
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 900, height: 680 } });
const errors = [];
page.on("pageerror", error => errors.push(error.message));
try {
  await page.goto(base, { waitUntil: "domcontentloaded" });
  const transcript = page.locator(".transcript");
  // Do not race React's passive effect: the fixture publishes readiness only
  // after its ResizeObservers and event listeners have been installed.
  await page.waitForFunction(() => window.__fixture?.ready === true);
  await page.waitForFunction(() => {
    const el = document.querySelector(".transcript");
    return el && Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop) <= 1;
  });

  await page.evaluate(() => window.__fixture.streamAndResize(5, 184));
  await page.waitForFunction(() => document.querySelectorAll(".message").length === 23
    && document.querySelector(".composer").getBoundingClientRect().height >= 180);
  try {
    await page.waitForFunction(() => {
      const el = document.querySelector(".transcript");
      return el && Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop) <= 1;
    }, { timeout: 5000 });
  } catch (error) {
    const geometry = await transcript.evaluate(el => ({
      top: el.scrollTop,
      max: el.scrollHeight - el.clientHeight,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      composerHeight: document.querySelector(".composer")?.getBoundingClientRect().height,
      spacerHeight: document.querySelector(".composer-spacer")?.getBoundingClientRect().height,
      messageCount: document.querySelectorAll(".message").length,
    }));
    throw new Error(`composer growth did not settle at the tail: ${JSON.stringify(geometry)}`, { cause: error });
  }
  const grownTail = await transcript.evaluate(el => ({ top: el.scrollTop, max: el.scrollHeight - el.clientHeight }));
  assert.ok(Math.abs(grownTail.max - grownTail.top) <= 1,
    `attached reader lost the tail during streaming/composer growth: ${JSON.stringify(grownTail)}`);

  await page.evaluate(() => window.__fixture.streamAndResize(3, 64));
  await page.waitForFunction(() => {
    const composer = document.querySelector(".composer");
    return document.querySelectorAll(".message").length === 26
      && composer && composer.getBoundingClientRect().height <= 70;
  });
  try {
    await page.waitForFunction(() => {
      const el = document.querySelector(".transcript");
      return el && Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop) <= 1;
    }, { timeout: 5000 });
  } catch (error) {
    const geometry = await transcript.evaluate(el => ({
      top: el.scrollTop,
      max: el.scrollHeight - el.clientHeight,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      composerHeight: document.querySelector(".composer")?.getBoundingClientRect().height,
      spacerHeight: document.querySelector(".composer-spacer")?.getBoundingClientRect().height,
      messageCount: document.querySelectorAll(".message").length,
    }));
    throw new Error(`composer shrink did not settle at the tail: ${JSON.stringify(geometry)}`, { cause: error });
  }
  const shrunkTail = await transcript.evaluate(el => ({ top: el.scrollTop, max: el.scrollHeight - el.clientHeight }));
  assert.ok(Math.abs(shrunkTail.max - shrunkTail.top) <= 1,
    `attached reader lost the tail during streaming/composer shrink: ${JSON.stringify(shrunkTail)}`);

  await transcript.evaluate(el => {
    el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight - 180);
    el.dispatchEvent(new Event("scroll"));
  });
  await page.waitForTimeout(80);
  const detachedBefore = await transcript.evaluate(el => el.scrollTop);
  await page.evaluate(() => window.__fixture.streamAndResize(6, 224));
  await page.waitForTimeout(250);
  const detachedAfter = await transcript.evaluate(el => el.scrollTop);
  assert.ok(Math.abs(detachedAfter - detachedBefore) <= 1,
    `detached reader was pulled by concurrent streaming/composer resize: ${detachedBefore} -> ${detachedAfter}`);

  assert.equal(errors.length, 0, `browser errors: ${errors.join("; ")}`);
  await page.screenshot({ path: `${out}/attached-and-detached.png` });
  console.log(`PASS: attached reader stayed at the tail during composer growth and shrink; detached reader stayed at ${detachedBefore}px (after: ${detachedAfter}px)`);
} finally {
  await browser.close();
  await new Promise(resolve => server.close(resolve));
}
