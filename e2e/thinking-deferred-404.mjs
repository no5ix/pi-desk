import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";

/**
 * A deferred thinking card, and what its failures say.
 *
 * In a long conversation a thinking card carries a preview and fetches the
 * reasoning from the session's entry: `/api/sessions/<id>/entries/<entryId>/thinking`.
 * When that route answered 404 the card showed `HTTP 404` — a code from the plumbing,
 * printed where the reader expected the reasoning.
 *
 * A 404 says the entry is not where the row says it is, and there is one window that
 * explains it while the row stays right: the flush. A session the server holds open
 * answers from its in-memory manager, and a brand-new session's file appears only when
 * pi flushes it, so a card the stream painted a moment ago can name an entry the file
 * does not carry yet. The flush is not a fixed 400 ms, so the read is retried down a
 * short ladder (four attempts). Whatever is left standing says so in the app's words —
 * **never** a status code, for a 404 or a 500 — and the preview the block already
 * carries stays on the card, so a failed read is a short answer and not an empty box.
 *
 * The fixture stubs the entry route: 404-then-200, 404 forever, 500 forever.
 */
const out = "test-results/thinking-deferred-404";
await mkdir(out, { recursive: true });
await build({
  entryPoints: ["e2e/thinking-latest.fixture.jsx"],
  bundle: true,
  platform: "browser",
  jsx: "automatic",
  alias: { "@": process.cwd() },
  define: { "process.env.NODE_ENV": '"production"' },
  outfile: `${out}/fixture.js`,
  logLevel: "warning",
});
const js = await readFile(`${out}/fixture.js`);
const css = (await Promise.all(["app/globals.css", "app/settings.css", "app/native-theme.css"]
  .map((path) => readFile(path, "utf8")))).map((text) => text.replace(/^@import[^;]*;/gm, "")).join("\n");

const server = createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname === "/fixture.js") {
    res.setHeader("Content-Type", "text/javascript");
    res.end(js);
    return;
  }
  if (url.pathname === "/styles.css") {
    res.setHeader("Content-Type", "text/css");
    res.end(css);
    return;
  }
  res.setHeader("Content-Type", "text/html");
  res.end(`<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/styles.css"></head>
<body style="margin:0;background:var(--bg)"><div id="root"></div><script src="/fixture.js"></script></body></html>`);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}/`;

const browser = await chromium.launch();

async function open(query) {
  const context = await browser.newContext({ viewport: { width: 1100, height: 900 } });
  await context.addInitScript(() => window.localStorage.setItem("pi-thinking-expanded", "false"), null);
  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto(`${base}?${query}`);
  await page.waitForSelector('section[data-turn="0"] [aria-label^="Thinking"]');
  return { context, page, pageErrors };
}

const card0 = (page) => page.locator('section[data-turn="0"] [aria-label^="Thinking"]').first();
const body0 = (page) => page.evaluate(() => document.querySelector('section[data-turn="0"]').textContent);
const requests = (page) => page.evaluate(() => window.__thinkingRequests.length);

const DEFERRED_THINKING = "The reasoning that arrived on the second try.";
const DEFERRED_PREVIEW = "Turn zero's preview…";
/** One request plus the ladder in `components/MessageView.tsx`'s THINKING_RETRY_DELAYS_MS. */
const THINKING_ATTEMPTS = 4;
/** The ladder's whole wait (400 + 1600 + 4000 ms) plus the round trips. */
const LADDER_MS = 6500;

// The flush race: the entry is not there yet, then it is. The reader sees the
// reasoning, not the gap.
{
  const { context, page, pageErrors } = await open("defer=late");
  await card0(page).click();
  await page.waitForTimeout(1500);
  const count = await requests(page);
  const body = await body0(page);
  assert.equal(count, 2, `the first 404 was retried and landed (${count} requests). ${pageErrors.join("; ")}`);
  assert.ok(body.includes(DEFERRED_THINKING), `the reasoning arrived after the retry (${JSON.stringify(body.slice(0, 160))})`);
  assert.ok(!/HTTP \d\d\d/.test(body), `the card quotes a status code: ${JSON.stringify(body.slice(0, 160))}`);
  await context.close();
}

// The entry never arrives: the card keeps its preview and names the failure in the
// app's words — never a code — after the whole ladder of retries.
{
  const { context, page, pageErrors } = await open("defer=missing");
  await card0(page).click();
  await page.waitForTimeout(LADDER_MS);
  const count = await requests(page);
  const body = await body0(page);
  assert.equal(count, THINKING_ATTEMPTS, `a missing entry is retried down the ladder (${count} requests). ${pageErrors.join("; ")}`);
  assert.ok(!body.includes(DEFERRED_THINKING), "nothing arrived");
  assert.match(body, /Thinking content unavailable/, `the missing entry is named in words (${JSON.stringify(body.slice(0, 160))})`);
  assert.ok(body.includes(DEFERRED_PREVIEW), `the card keeps the preview it carries (${JSON.stringify(body.slice(0, 160))})`);
  assert.ok(!/HTTP \d\d\d/.test(body), `a 404 is printed as a code: ${JSON.stringify(body.slice(0, 160))}`);
  await context.close();
}

// A server failure is news too, and it is news in the same words: the reader cannot act
// on a number, and "404"/"500" on a card is the report this fixture exists to kill.
{
  const { context, page, pageErrors } = await open("defer=server");
  await card0(page).click();
  await page.waitForTimeout(LADDER_MS);
  const body = await body0(page);
  assert.equal(await requests(page), THINKING_ATTEMPTS, "a 5xx gets the ladder too — the file is the same file a moment later");
  assert.match(body, /Thinking content unavailable/, `the failure is named in words (${JSON.stringify(body.slice(0, 160))}). ${pageErrors.join("; ")}`);
  assert.ok(body.includes(DEFERRED_PREVIEW), `the card keeps the preview it carries (${JSON.stringify(body.slice(0, 160))})`);
  assert.ok(!/HTTP \d\d\d/.test(body), `a server failure is printed as a code: ${JSON.stringify(body.slice(0, 160))}`);
  await context.close();
}

await browser.close();
server.close();
console.log("e2e/thinking-deferred-404.mjs: a deferred card retries the entry route down a short ladder, keeps its preview, and says any failure in words — no thinking card ever wears a status code");
