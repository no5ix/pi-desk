import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { build } from "esbuild";
import { chromium } from "playwright";

/**
 * How wide the band around the viewport has to be, measured.
 *
 * `hooks/useNearViewport.ts` decides when an expensive, refetchable view is built: a
 * ```html preview is a sandboxed iframe — a document in an opaque origin, and Chromium
 * gives an opaque origin a renderer of its own (about 4 MB for a 400-byte page, measured
 * in `e2e/workspace-memory.mjs`) — and a ```mermaid fence is a render through a temporary
 * document plus an SVG of foreignObject labels. The band is what turned "every fence in
 * the transcript, forever" into "the fences near the reader", and its width is the whole
 * trade: too thin and the reader sees an empty box appear as the card arrives; too wide
 * and the page pays for previews several screens away.
 *
 * This probe runs the real hook over a transcript of real sandboxed iframe documents, at
 * every width asked for, and measures the four things the choice turns on:
 *
 *  - **frames mounted** at rest (top, middle, end, and back at the top), and the peak
 *    during a scroll sweep — the memory the band buys;
 *  - **out-of-process frames** Chromium reports, which is the same number in the
 *    currency the browser charges in (each opaque-origin document is its own renderer);
 *  - **ready before arrival**: of the cards the reader scrolled onto, how many had their
 *    frame built by the time the card entered the viewport — the experience the band is for;
 *  - **frame cadence** during the sweep: the longest gap between animation frames and the
 *    count of gaps over 32 ms, which is what "smooth scroll" means at this level.
 *
 * The iframes carry a 400-byte page on purpose. The thing measured is the cost of the
 * frame, not of its content, and the documented per-frame cost of the app's own previews
 * is the number to multiply these counts by.
 *
 * Usage: node e2e/near-viewport-band.mjs [--margins=400,600,800,1200] [--cards=24]
 *        [--steps=24] [--json=test-results/near-viewport-band.json]
 */
const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const hit = argv.find((arg) => arg.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const margins = flag("margins", "400,600,800,1200").split(",").map((value) => Number.parseInt(value, 10));
const cards = Number(flag("cards", "24"));
const scrollSteps = Number(flag("steps", "24"));
/** Milliseconds the sweep rests at each step: a small one is a fling, a large one a drag. */
const settleMs = Number(flag("settle", "90"));
const outPath = flag("json", "test-results/near-viewport-band.json");

const out = "test-results/near-viewport-band";
await mkdir(`${out}/src`, { recursive: true });

const fixture = String.raw`
import { createRoot } from "react-dom/client";
import { useEffect, useRef, useState } from "react";
import { useNearViewport } from "@/hooks/useNearViewport";

const CARD_HEIGHT = 420;
const PAGE = "<!DOCTYPE html><html><head><meta charset=\"utf-8\"></head><body style=\"margin:0;font:13px system-ui\">preview</body></html>";

/**
 * One card: the band's answer drives an iframe, exactly as a preview row does. The card
 * also records the frame in which its own top edge entered the viewport, so
 * "ready before arrival" is a comparison of two timestamps and not a hope.
 */
function Card({ index }) {
  const boxRef = useRef(null);
  const { ref, near } = useNearViewport({
    margin: window.__margin,
    root: (element) => element.closest(".chat-scroll-container"),
  });
  const mounted = useRef([]);
  useEffect(() => {
    const element = boxRef.current;
    if (!element) return;
    const observer = new IntersectionObserver((records) => {
      for (const record of records) {
        if (record.isIntersecting) {
          window.__visible.push({ index, at: performance.now() });
          observer.disconnect();
          break;
        }
      }
    }, { root: element.closest(".chat-scroll-container"), rootMargin: "0px" });
    observer.observe(element);
    return () => observer.disconnect();
  }, [index]);
  useEffect(() => {
    if (!near) return;
    mounted.current.push(performance.now());
    window.__mounted.push({ index, at: performance.now() });
  }, [near]);
  const element = (
    <div
      className="band-card"
      data-index={index}
      ref={(node) => {
        boxRef.current = node;
        ref(node);
      }}
      style={{ height: CARD_HEIGHT + "px", margin: "12px 0", background: "#fff" }}
    >
      <p style={{ margin: "6px 10px" }}>card {index}</p>
      {/* The band's answer is the frame, as it is in a message row. */}
      {near ? (
        <iframe
          className="band-frame"
          data-index={index}
          title={"preview " + index}
          sandbox="allow-scripts"
          srcDoc={PAGE}
          style={{ width: "100%", height: (CARD_HEIGHT - 40) + "px", border: "1px solid #ddd" }}
        />
      ) : (
        <div className="band-placeholder" style={{ height: (CARD_HEIGHT - 40) + "px", background: "#f4f6f8" }} />
      )}
    </div>
  );
  return element;
}

window.__margin = 1200;
window.__mounted = [];
window.__visible = [];
window.__margin = Number(new URL(location.href).searchParams.get("margin") || "1200");

function Transcript() {
  const frames = () => document.querySelectorAll("iframe.band-frame").length;
  window.__frames = () => frames();
  const list = [];
  for (let i = 0; i < Number(new URL(location.href).searchParams.get("cards") || "24"); i++) {
    list.push(<Card key={i} index={i} />);
  }
  return (
    <div className="chat-scroll-container" style={{ height: "100vh", overflowY: "auto" }}>
      {list}
    </div>
  );
}

createRoot(document.getElementById("root")).render(<Transcript />);
`;

await writeFile(`${out}/src/fixture.jsx`, fixture);
await build({
  bundle: true,
  platform: "browser",
  format: "esm",
  jsx: "automatic",
  alias: { "@": process.cwd() },
  define: { "process.env.NODE_ENV": '"production"' },
  loader: { ".css": "text" },
  entryPoints: [`${out}/src/fixture.jsx`],
  outfile: `${out}/fixture.js`,
  logLevel: "warning",
});

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  if (url.pathname === "/" || url.pathname.startsWith("/index")) {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><html><head><meta charset="utf-8"></head>
<body style="margin:0"><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>`);
    return;
  }
  try {
    const body = await readFileSafe(`${out}/${url.pathname.replace(/^\//, "")}`);
    res.writeHead(200, { "content-type": "text/javascript" });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end();
  }
});
async function readFileSafe(path) {
  const { readFile } = await import("node:fs/promises");
  return readFile(path);
}
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({ headless: true });
const results = [];

for (const margin of margins) {
  const context = await browser.newContext({ viewport: { width: 1000, height: 900 } });
  const page = await context.newPage();
  page.on("pageerror", (error) => {
    if (!(error instanceof Error)) return;
    if (!(error.stack ?? error.message ?? "").trim()) return;
    throw error;
  });
  const cdp = await context.newCDPSession(page);
  await cdp.send("Performance.enable");
  const metric = async (name) => {
    const { metrics } = await cdp.send("Performance.getMetrics");
    const found = metrics.find((entry) => entry.name === name);
    return found ? found.value : 0;
  };
  const oopFrames = async () => {
    const { targetInfos } = await cdp.send("Target.getTargets");
    return targetInfos.filter((info) => info.type === "iframe").length;
  };

  await page.goto(`${origin}/?margin=${margin}&cards=${cards}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".band-card", { timeout: 20_000 });
  await page.waitForTimeout(400);

  const scroller = '.chat-scroll-container';
  const frames = () => page.evaluate(() => document.querySelectorAll("iframe.band-frame").length);
  const scrollHeight = await page.evaluate((sel) => document.querySelector(sel).scrollHeight, scroller);
  const clientHeight = await page.evaluate((sel) => document.querySelector(sel).clientHeight, scroller);
  const maxScroll = scrollHeight - clientHeight;

  const atRest = { top: await frames() };
  // A sweep in `scrollSteps` jumps, sampling the mounted count and the frame cadence.
  const samples = [];
  const gaps = [];
  await page.evaluate((sel) => {
    window.__gaps = [];
    let last = performance.now();
    const tick = () => {
      const now = performance.now();
      window.__gaps.push(now - last);
      last = now;
      window.__raf = requestAnimationFrame(tick);
    };
    window.__raf = requestAnimationFrame(tick);
    void sel;
  }, scroller);
  for (let step = 1; step <= scrollSteps; step += 1) {
    const top = Math.round((maxScroll * step) / scrollSteps);
    await page.evaluate(({ sel, top }) => {
      document.querySelector(sel).scrollTop = top;
    }, { sel: scroller, top });
    await page.waitForTimeout(settleMs);
    samples.push(await frames());
  }
  gaps.push(...await page.evaluate(() => {
    cancelAnimationFrame(window.__raf);
    return window.__gaps;
  }));
  const middle = samples[Math.floor(samples.length / 2)] ?? 0;
  atRest.middle = middle;
  atRest.end = samples[samples.length - 1] ?? 0;
  await page.evaluate(({ sel }) => { document.querySelector(sel).scrollTop = 0; }, { sel: scroller });
  await page.waitForTimeout(400);
  atRest.backToTop = await frames();

  // Ready before arrival: for every card the sweep brought into view, was its frame built
  // no later than the frame in which the card entered the viewport?
  const readiness = await page.evaluate(() => {
    const mountedByIndex = new Map();
    for (const entry of window.__mounted) {
      const best = mountedByIndex.get(entry.index);
      if (best === undefined || entry.at < best) mountedByIndex.set(entry.index, entry.at);
    }
    let ready = 0;
    let late = 0;
    const lateBy = [];
    for (const entry of window.__visible) {
      const at = mountedByIndex.get(entry.index);
      if (at === undefined) continue;
      if (at <= entry.at) ready += 1;
      else {
        late += 1;
        lateBy.push(Math.round(at - entry.at));
      }
    }
    return { ready, late, lateBy: lateBy.slice(0, 8) };
  });

  const docMetric = await metric("Documents");
  const nodes = await metric("Nodes");
  const heap = await metric("JSHeapUsedSize");
  const oopfr = await oopFrames();
  const sorted = [...gaps].sort((a, b) => a - b);
  const result = {
    margin,
    settleMs,
    atRest,
    peakSweep: Math.max(...samples),
    framesEnd: atRest.end,
    oopFrames: oopfr,
    documents: docMetric,
    domNodes: nodes,
    heapMB: Math.round(heap / 1024 / 1024),
    readiness,
    frameGapMaxMs: sorted.length ? Math.round(sorted[sorted.length - 1] * 10) / 10 : 0,
    frameGapsOver32ms: gaps.filter((gap) => gap > 32).length,
    framesTotal: cards,
  };
  results.push(result);
  console.log(
    `margin ${String(margin).padStart(4)}px → frames at rest top=${String(atRest.top).padStart(2)} `
    + `mid=${String(atRest.middle).padStart(2)} end=${String(atRest.end).padStart(2)} back=${String(atRest.backToTop).padStart(2)} `
    + `peak=${String(result.peakSweep).padStart(2)}/${cards} · OOPIF=${oopfr} documents=${docMetric} nodes=${nodes} heap=${result.heapMB}MB `
    + `· ready-before-arrival ${readiness.ready}/${readiness.ready + readiness.late}`
    + (readiness.late ? ` (late: ${readiness.lateBy.join(",")} ms)` : "")
    + ` · frame gap max=${result.frameGapMaxMs}ms over32=${result.frameGapsOver32ms}`,
  );
  await context.close();
}

await writeFile(outPath, JSON.stringify({ margins, cards, scrollSteps, settleMs, results }, null, 2));

// What the numbers have to keep true for the default to be a sane choice.
const widest = results[results.length - 1];
const thinnest = results[0];
assert.ok(
  thinnest.peakSweep <= widest.peakSweep,
  `a wider band cannot mount fewer frames than a thinner one (${thinnest.peakSweep} ≤ ${widest.peakSweep})`,
);
assert.ok(
  widest.atRest.end < cards,
  `even the widest band gives frames back: ${widest.atRest.end} of ${cards} at the far end`,
);
console.log(`\nBand widths measured over ${cards} preview cards, ${scrollSteps}-step sweep at ${settleMs} ms per step. Report: ${outPath}`);
await browser.close();
server.close();
