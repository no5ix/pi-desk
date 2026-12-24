import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";
const out = "test-results/composer-plus-slide";
await mkdir(out, { recursive: true });
await build({ entryPoints: ["e2e/composer-plus-slide.fixture.jsx"], bundle: true, platform: "browser", outfile: `${out}/fixture.js`, jsx: "automatic", alias: { "@": process.cwd() }, define: { "process.env.NODE_ENV": '"production"' }, logLevel: "warning" });
const js = await readFile(`${out}/fixture.js`);
const css = (await Promise.all(["app/globals.css", "app/settings.css", "app/native-theme.css"].map((p) => readFile(p, "utf8")))).map((t) => t.replace(/^@import[^;]*;/gm, "")).join("\n");
const server = createServer((req, res) => {
  if (req.url === "/fixture.js") { res.setHeader("Content-Type", "text/javascript"); res.end(js); }
  else if (req.url === "/styles.css") { res.setHeader("Content-Type", "text/css"); res.end(css); }
  else res.end(`<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/styles.css"></head><body style="margin:0;background:var(--bg)"><div id="root"></div><script src="/fixture.js"></script></body></html>`);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 800, height: 900 } });
  page.on("console", (m) => console.log("PAGE:", m.text()));
  await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: "networkidle" });
  await page.waitForSelector(".composer-plus-menu");
  const rows = page.locator(".composer-plus-row");
  const labels = await rows.allTextContents();
  console.log("rows:", labels);
  const modelRow = rows.filter({ hasText: "Model" }).first();
  await modelRow.click();
  const first = await page.evaluate(() => {
    const sub = document.querySelector(".composer-plus-page.is-sub");
    const root = document.querySelector(".composer-plus-page.is-root");
    const cs = getComputedStyle(sub);
    return { entering: sub.classList.contains("is-entering"), tx: cs.transform, opacity: cs.opacity, rootOpacity: getComputedStyle(root).opacity };
  });
  console.log("first frame:", first);
  await page.waitForTimeout(400);
  const last = await page.evaluate(() => {
    const sub = document.querySelector(".composer-plus-page.is-sub");
    const root = document.querySelector(".composer-plus-page.is-root");
    return { entering: sub.classList.contains("is-entering"), tx: getComputedStyle(sub).transform, opacity: getComputedStyle(sub).opacity, rootOpacity: getComputedStyle(root).opacity, rootTx: getComputedStyle(root).transform };
  });
  console.log("settled:", last);
  assert.ok(["matrix(1, 0, 0, 1, 16, 0)", "matrix(1, 0, 0, 1, 0, 0)"].includes(first.tx), `sub-page born 16px right or already slid in: ${first.tx}`);
  assert.equal(last.entering, false);
  assert.equal(last.opacity, "1");
  assert.equal(last.rootOpacity, "0");
  console.log("PASS composer-plus-slide");
} finally { await browser.close(); server.close(); }
