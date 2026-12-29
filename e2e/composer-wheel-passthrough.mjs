import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";

/**
 * The wheel over the composer band, measured in a browser.
 *
 * The composer is an overlay across the chat column's whole width, and above it
 * sits the live "Edited files" card. Both bands are centred, so their margins are
 * empty — and the wheel over an empty margin is the reader asking the conversation
 * to move. A band that keeps the pointer there leaves a dead zone as tall as
 * itself, where nothing moves at all.
 *
 * So this is measured, not argued: the real stylesheets, the band's real classes,
 * a wheel at each side of the band, and the composer's own controls checked after
 * it — the pass must show the margins scroll AND the composer still take a click. The waiting
 * prompt is its own bounded scroller: a wheel over it moves the prompt, not the conversation.
 * The last pass serves the band as it was (the overlay, its live-files row and the
 * composer's shell all taking the pointer) and expects the wheel to do nothing, so
 * the check is known to see the dead zone it was written for.
 */
const out = "test-results/composer-wheel-passthrough";
await mkdir(out, { recursive: true });
await build({
  entryPoints: ["e2e/composer-wheel-passthrough.fixture.jsx"],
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
    res.end(`<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/styles.css"></head>
<body style="margin:0;background:var(--bg)"><div id="root"></div><script src="/fixture.js"></script></body></html>`);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

const server = await serve();
const port = server.address().port;
const browser = await chromium.launch();
const failures = [];

/** The wheel at each side of the band, with the element the pointer lands on. */
async function measureBand(page) {
  const band = await page.locator("[data-probe=\"composer-shell\"]").boundingBox();
  const card = await page.locator("[data-probe=\"live-band\"] .turn-files-card").boundingBox();
  const targets = [
    { label: "left of the composer", x: band.x + 20, y: band.y + band.height / 2 },
    { label: "right of the composer", x: band.x + band.width - 20, y: band.y + band.height / 2 },
    { label: "left of the live card", x: card.x - 30, y: card.y + card.height / 2 },
    { label: "right of the live card", x: card.x + card.width + 30, y: card.y + card.height / 2 },
  ];
  const rows = [];
  for (const target of targets) {
    const x = Math.round(target.x);
    const y = Math.round(target.y);
    await page.evaluate(() => { document.getElementById("chat-scroll").scrollTop = 400; });
    const before = await page.evaluate(() => document.getElementById("chat-scroll").scrollTop);
    const hit = await page.evaluate(([px, py]) => {
      const el = document.elementFromPoint(px, py);
      if (!el) return "null";
      const cls = (el.className || "").toString().split(" ").filter(Boolean);
      return el.tagName.toLowerCase() + (cls.length ? `.${cls[0]}` : "");
    }, [x, y]);
    await page.mouse.move(x, y);
    await page.mouse.wheel(0, -300);
    await page.waitForTimeout(320);
    const after = await page.evaluate(() => document.getElementById("chat-scroll").scrollTop);
    rows.push({ label: target.label, x, y, hit, before, after, delta: Math.round(after - before) });
  }
  return rows;
}

async function measureSendLater(page) {
  const bubble = page.locator('[data-probe="send-later-bubble"]');
  const box = await bubble.boundingBox();
  const x = Math.round(box.x + box.width / 2);
  const y = Math.round(box.y + box.height / 2);
  await page.evaluate(() => { document.getElementById("chat-scroll").scrollTop = 400; });
  await bubble.evaluate((el) => { el.scrollTop = 0; });
  const before = await page.evaluate(() => document.getElementById("chat-scroll").scrollTop);
  const bubbleBefore = await bubble.evaluate((el) => el.scrollTop);
  const hit = await page.evaluate(([px, py]) => {
    const el = document.elementFromPoint(px, py);
    return el ? el.tagName.toLowerCase() + (el.className ? `.${el.className}` : "") : "null";
  }, [x, y]);
  await page.mouse.move(x, y);
  await page.mouse.wheel(0, 300);
  await page.waitForTimeout(320);
  const after = await page.evaluate(() => document.getElementById("chat-scroll").scrollTop);
  const bubbleAfter = await bubble.evaluate((el) => el.scrollTop);
  return { delta: Math.round(after - before), bubbleDelta: Math.round(bubbleAfter - bubbleBefore), hit };
}

for (const width of [1400, 980]) {
  const page = await browser.newPage({ viewport: { width, height: 760 } });
  const notes = [];
  page.on("pageerror", (e) => notes.push(e.message));
  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-probe=\"composer-shell\"]", { timeout: 15000 });
  await page.waitForTimeout(200);
  for (const row of await measureBand(page)) {
    if (row.delta > -290) {
      failures.push(`window ${width}px: the wheel ${row.label} (x=${row.x}, y=${row.y}) moved the page ${row.delta}px, not the -300 it was asked for; the pointer landed on ${row.hit}`);
    }
  }
  const sendLaterWheel = await measureSendLater(page);
  if (sendLaterWheel.bubbleDelta <= 0) {
    failures.push(`window ${width}px: the wheel over the Send Later prompt did not scroll the prompt; the pointer landed on ${sendLaterWheel.hit}`);
  }
  if (Math.abs(sendLaterWheel.delta) > 5) {
    failures.push(`window ${width}px: the wheel over the Send Later prompt moved the conversation ${sendLaterWheel.delta}px instead of scrolling the prompt`);
  }
  await page.locator('[data-probe="send-later-action"]').click();
  const sendLaterClicks = await page.locator('[data-probe="send-later-clicks"]').textContent();
  if (sendLaterClicks?.trim() !== "1") {
    failures.push(`window ${width}px: the Send Later action did not take the click (${sendLaterClicks})`);
  }

  // The band is not simply switched off: its own controls take the pointer.
  const typed = await (async () => {
    const box = await page.locator(".chat-input-textarea").boundingBox();
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await page.keyboard.type("hello");
    return page.locator(".chat-input-textarea").inputValue();
  })();
  if (typed !== "hello") {
    failures.push(`window ${width}px: the composer did not take the click and the typing (${JSON.stringify(typed)}). ${notes.join("; ")}`);
  }
  await page.locator("[data-probe=\"card-header\"]").click();
  const opened = await page.locator("[data-probe=\"opened\"]").textContent();
  if (opened?.trim() !== "1") {
    failures.push(`window ${width}px: the live card's header took ${opened} clicks, expected 1`);
  }
  await page.close();
}

// The check must see the dead zone: the same band, with the pointer taken back.
{
  const page = await browser.newPage({ viewport: { width: 1400, height: 760 } });
  await page.goto(`http://127.0.0.1:${port}/?unfixed=1`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-probe=\"composer-shell\"]", { timeout: 15000 });
  await page.waitForTimeout(200);
  const rows = await measureBand(page);
  const dead = rows.filter((row) => row.delta > -50);
  if (dead.length < rows.length) {
    failures.push(`the un-fixed band scrolled ${rows.length - dead.length} of ${rows.length} margins: the check cannot see the dead zone it is for (${JSON.stringify(rows)})`);
  }
  await page.close();
}

await browser.close();
server.close();

if (failures.length) {
  console.error("FAILURES:\n  " + failures.join("\n  "));
  process.exit(1);
}
console.log("e2e/composer-wheel-passthrough.mjs: band margins scroll the conversation, the Send Later prompt scrolls itself, and their controls keep the pointer");
