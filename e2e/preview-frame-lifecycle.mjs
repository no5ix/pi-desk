import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createWriteStream, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createE2EServerEnv } from "../scripts/e2e-server-env.mjs";
import { writePreviewFixture } from "./memory-fixture.mjs";

/**
 * A preview frame is mounted for the reader in front of it, and given back.
 *
 * A ```html preview is a sandboxed iframe: a document in an opaque origin, and the
 * heaviest element the chat can mount (measured: a conversation of 30 fences held 25
 * frames at once, ~1.6 MB of browser memory each, and all 25 stayed after the reader
 * scrolled to the far end and back). A ```mermaid fence is the same shape of cost in a
 * different currency: a render through mermaid's temporary document, an SVG of
 * foreignObject labels, and the SVG string kept in the row (measured: 16 diagrams held
 * 49,793 DOM nodes, ~2,560 per diagram, against 8,832 with them released). The rule that
 * replaced "forever" is the band around the viewport, and this checks the things that
 * rule must not break:
 *
 *  - a preview the reader can see is there, and carries its page;
 *  - the previews and diagrams of a transcript the reader walked away from are gone, and
 *    the band bounds what stays: never the whole transcript;
 *  - a diagram the reader scrolls to is drawn, labels and all — releasing it is not
 *    losing it;
 *  - releasing them does not move the layout by a pixel — the preview box keeps the
 *    height the page last reported, which is what the chat's scroll anchor is measured
 *    against;
 *  - scrolling back gives the same page, not an empty box;
 *  - the Source/Preview toggle still works on a card in front of the reader;
 *  - a page that carries a `<script>` is still shown as source until asked. That rule is
 *    older than this one, and it is checked beside a plain fence in the same position so
 *    the new mount rule cannot be what silenced it.
 */
const root = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const artifactsDir = join(root, "test-results/preview-frame-lifecycle");
mkdirSync(artifactsDir, { recursive: true });

const agentDir = mkdtempSync(join(tmpdir(), "pi-web-preview-lifecycle-"));
const sessionRoot = join(agentDir, "sessions", "preview");
const project = join(agentDir, "project");
mkdirSync(sessionRoot, { recursive: true });
mkdirSync(project, { recursive: true });
writeFileSync(join(project, "README.md"), "# preview lifecycle fixture\n");

const serverLog = createWriteStream(join(artifactsDir, "server.log"));
const probe = createServer();
probe.listen(0, "127.0.0.1");
await once(probe, "listening");
const port = probe.address().port;
await new Promise((resolve, reject) => probe.close((error) => (error ? reject(error) : resolve())));
const base = `http://127.0.0.1:${port}`;

// 20 fences: 14 plain previews, one carrying a `<script>`, five diagrams.
const FENCES = 20;
const SCRIPTED_FENCE = 4;
const MERMAID_AT = [2, 6, 10, 14, 18];
const PREVIEW_CARDS = FENCES - MERMAID_AT.length - 1;

const fixture = await writePreviewFixture(FENCES, project, {
  dir: sessionRoot,
  scriptedAt: [SCRIPTED_FENCE],
  mermaidAt: MERMAID_AT,
});

const server = spawn(process.execPath, [join(root, "node_modules/next/dist/bin/next"), "dev", "-H", "127.0.0.1", "-p", String(port)], {
  cwd: root,
  env: createE2EServerEnv(process.env, agentDir, "dev"),
  stdio: ["ignore", "pipe", "pipe"],
});
let serverError;
server.once("error", (error) => { serverError = error; });
server.stdout.pipe(serverLog, { end: false });
server.stderr.pipe(serverLog, { end: false });

/** The chat's preview boxes and the frames inside them, as the page has them. */
const survey = (page) => page.evaluate(() => {
  const blocks = [...document.querySelectorAll(".html-preview-block")];
  const frames = [...document.querySelectorAll(".html-preview-block iframe.html-preview-frame")];
  const scroller = document.querySelector(".chat-scroll-container");
  const inView = blocks.filter((block) => {
    const box = block.getBoundingClientRect();
    return box.top >= 0 && box.top < window.innerHeight;
  });
  const first = inView[0];
  return {
    // A fence shown as source is a code block, not a preview card, so this counts the
    // fences that asked for a preview: every fence but the scripted one.
    blocks: blocks.length,
    frames: frames.length,
    srcdocs: frames.map((frame) => frame.getAttribute("srcdoc") ?? ""),
    sandbox: frames.map((frame) => frame.getAttribute("sandbox") ?? ""),
    // The box a released preview leaves behind, and where the column stands.
    placeholders: document.querySelectorAll(".html-preview-block .html-preview-placeholder").length,
    scrollHeight: scroller?.scrollHeight ?? 0,
    topCard: first ? { top: Math.round(first.getBoundingClientRect().top), text: (first.textContent ?? "").slice(0, 40) } : null,
  };
});

const frameOf = (page, fence) => page.locator(`.html-preview-block iframe.html-preview-frame[srcdoc*="preview ${fence}"]`);
/** A drawn diagram: the button that holds its SVG, named by the label inside it. */
const diagram = (page, index) => page.locator(`.mermaid-preview-button`, { hasText: `memprobe flow ${index}` });
/**
 * The prompt that asked for a fence. A released diagram has no label to scroll to — the
 * label is inside the SVG that is not drawn — so the reader's way to a fence is the row
 * that names it, which exists in every state the card can be in.
 */
const fenceAnchor = (page, index) => page.locator(`text=memprobe preview ${index}`).first();

let browser;
let exitCode = 0;
try {
  const deadline = Date.now() + 150_000;
  while (true) {
    if (serverError) throw serverError;
    assert.equal(server.exitCode, null, "the dev server exited before readiness; see server.log");
    const response = await fetch(`${base}/api/sessions`, { signal: AbortSignal.timeout(5000) }).catch(() => null);
    if (response?.ok) {
      const { sessions } = await response.json();
      assert.ok(sessions.some((session) => session.id === fixture.id), "the fixture session is not listed; see server.log");
      break;
    }
    assert.ok(Date.now() < deadline, "server readiness timed out; see server.log");
    await delay(250);
  }

  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.on("pageerror", (error) => { serverLog.write(`pageerror: ${error.message}\n`); });
  await page.goto(`${base}/?session=${encodeURIComponent(fixture.id)}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".chat-scroll-container", { timeout: 90_000 });
  await page.waitForSelector(".html-preview-block", { timeout: 60_000 });
  await page.waitForTimeout(3000);

  const atBottom = await survey(page);
  assert.equal(atBottom.blocks, PREVIEW_CARDS, "every fence the reader asked a preview for is a preview card");
  assert.ok(atBottom.frames >= 1, "the previews in front of the reader are frames");
  assert.ok(atBottom.frames < atBottom.blocks, `every preview of the whole transcript is a frame again (${atBottom.frames}/${atBottom.blocks})`);
  assert.ok(atBottom.srcdocs.every((src) => src.includes("preview ")), "a mounted frame carries its page");
  // The security rule, read off the frame the browser actually mounted: the mount rule
  // must not have to trade it away, and the sandbox is on the element, not in a string.
  const sandbox = atBottom.sandbox[0] ?? "";
  assert.ok(sandbox.includes("allow-scripts"), "the preview runs, which is the whole point of the card");
  assert.ok(!sandbox.includes("allow-same-origin"), "a preview never reaches the app's origin");

  // Diagrams: drawn near the reader, bounded, never the whole transcript.
  const drawnAtBottom = await page.locator(".mermaid-preview-button").count();
  assert.ok(drawnAtBottom >= 1, "a diagram in front of the reader is drawn");
  assert.ok(drawnAtBottom < MERMAID_AT.length, `every diagram of the transcript is drawn again (${drawnAtBottom}/${MERMAID_AT.length})`);
  assert.equal(await diagram(page, MERMAID_AT[MERMAID_AT.length - 1]).count(), 1, "the newest diagram is drawn, labels and all");

  // The scripted fence: source, beside a plain fence that is a frame in the same place.
  const scriptedFrame = await frameOf(page, SCRIPTED_FENCE).count();
  assert.equal(scriptedFrame, 0, `page ${SCRIPTED_FENCE} runs code, so its preview stays the reader's choice`);
  const scriptedSource = page.locator(".markdown-code-block").filter({ hasText: `preview ${SCRIPTED_FENCE}` }).first();
  await scriptedSource.scrollIntoViewIfNeeded();
  await page.waitForTimeout(2500);
  assert.ok(await scriptedSource.isVisible(), `the scripted fence's source is on screen`);
  assert.equal(await frameOf(page, SCRIPTED_FENCE).count(), 0, "in the band, the scripted page is still source: the script is the rule, not the position");
  await frameOf(page, SCRIPTED_FENCE + 1).first().scrollIntoViewIfNeeded();
  await page.waitForTimeout(2500);
  assert.equal(await frameOf(page, SCRIPTED_FENCE + 1).count(), 1, `the plain fence beside it is a frame in the same position (${SCRIPTED_FENCE + 1})`);

  // Walk to the far end of the transcript.
  await page.evaluate(() => {
    const scroller = document.querySelector(".chat-scroll-container");
    if (scroller) scroller.scrollTop = 0;
  });
  await page.waitForTimeout(2500);
  const atTop = await survey(page);
  assert.ok(atTop.frames < atBottom.blocks, `walking the transcript mounted every frame again (${atTop.frames}/${atBottom.blocks})`);
  assert.ok(atTop.placeholders >= atBottom.blocks - atTop.frames, "a released preview leaves its box, not a hole");
  const drawnAtTop = await page.locator(".mermaid-preview-button").count();
  assert.ok(drawnAtTop < MERMAID_AT.length, `walking to the far end left every diagram drawn (${drawnAtTop}/${MERMAID_AT.length})`);
  assert.equal(await diagram(page, MERMAID_AT[MERMAID_AT.length - 1]).count(), 0, "the diagram the reader left behind kept its SVG");

  // The box keeps the height the page reported: the column must not move. Measured on
  // the settled page, before anything is asked to draw.
  const settled = await survey(page);
  assert.equal(settled.scrollHeight, atTop.scrollHeight, "releasing frames changed the column's height");
  assert.deepEqual(settled.topCard, atTop.topCard, "releasing frames moved the card the reader stands on");

  // A diagram the reader scrolls to is drawn, with its labels: releasing is not losing.
  // Asked after the layout check, because drawing a diagram changes the column's height
  // by design and the chat's own anchoring absorbs that.
  await fenceAnchor(page, MERMAID_AT[3]).scrollIntoViewIfNeeded();
  await page.waitForTimeout(4000);
  assert.equal(await diagram(page, MERMAID_AT[3]).count(), 1, `the diagram at fence ${MERMAID_AT[3]} did not draw when the reader reached it`);

  // Scroll back: the page comes back, and the toggle still works on a live card.
  await page.evaluate(() => {
    const scroller = document.querySelector(".chat-scroll-container");
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  });
  await page.waitForTimeout(3000);
  const backAtBottom = await survey(page);
  assert.ok(backAtBottom.frames >= 1, "the previews at the newest end are frames again");
  assert.equal(await frameOf(page, FENCES).count(), 1, `the newest preview came back empty (fence ${FENCES})`);

  // The reader's toggle, on a card in front of them. The card is named by the page
  // inside it: after Source it is no longer "the first card with a frame", and the
  // global count is measured as an inequality, because mounting a page makes its box the
  // height the page reports — the column grows, and the band's membership moves with it.
  // What must be exact is the frame the press was made on.
  const atToggle = await survey(page);
  const fence = Number(/preview (\d+)/.exec(atToggle.srcdocs[0])?.[1]);
  assert.ok(fence, `the measured frame carries no page number: ${atToggle.srcdocs[0].slice(0, 60)}`);
  assert.equal(await frameOf(page, fence).count(), 1, `fence ${fence} has no frame to press on`);
  const namedCard = page.locator(`.html-preview-block`).filter({ has: page.locator(`iframe.html-preview-frame[srcdoc*="preview ${fence}"]`) }).first();
  await namedCard.locator("button.markdown-code-action", { hasText: "Source" }).first().click();
  await page.waitForTimeout(700);
  const asSource = await survey(page);
  assert.equal(await frameOf(page, fence).count(), 0, "Source left the frame it was pressed on running");
  assert.ok(asSource.frames < asSource.blocks, `Source opened the transcript's frames all at once (${asSource.frames}/${asSource.blocks})`);
  const sourceView = page.locator(".markdown-code-block").filter({ hasText: `preview ${fence}` }).first();
  await sourceView.locator("button.markdown-code-action", { hasText: "Preview" }).first().click();
  await page.waitForTimeout(1500);
  assert.equal(await frameOf(page, fence).count(), 1, "Preview did not reopen the page in the same card");
  const asPreview = await survey(page);
  assert.ok(asPreview.frames < asPreview.blocks, `Preview opened the transcript's frames all at once (${asPreview.frames}/${asPreview.blocks})`);
  console.log(`preview frames — in band ${atBottom.frames}/${atBottom.blocks}, after the walk ${atTop.frames}, back at the newest ${backAtBottom.frames}, Source/Preview ${asSource.frames}→${asPreview.frames}; diagrams — in band ${drawnAtBottom}/${MERMAID_AT.length}, after the walk ${drawnAtTop}`);
} catch (error) {
  exitCode = 1;
  console.error(error);
} finally {
  server.kill("SIGTERM");
  await once(server, "exit").catch(() => {});
  serverLog.end();
  await browser?.close();
  rmSync(agentDir, { recursive: true, force: true });
}
process.exitCode = exitCode;
if (!exitCode) console.log("preview frame lifecycle: ok");
