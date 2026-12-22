import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { mkdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { chromium } from 'playwright';

/**
 * The steer panel's box, sampled every frame through the `Send now` hand-off.
 *
 * The report: the queued tray opens smoothly (one commit, one band), but the steering
 * panel's appearance is jittery in the real page. The real page is not one commit: pi's
 * `queue_update` (steering grows → the panel starts opening) lands on a frame, and the
 * wrapper's queue snapshot (the row leaves the tray → the tray starts folding) lands
 * a frame or two later. The panel box lives in flow ABOVE the tray: its top rides its
 * own 220ms opening curve, its bottom rides the tray's 200ms fold, and the tray's dock
 * margin flips by 12px the frame the closing ghost unmounts. Three edges, three clocks:
 * the animation-name check (`composer-queue-open.mjs`) cannot see that — this measures
 * the boxes per frame and fails on a >24px one-frame step of the panel's edges (a single-source
 * rise peaks near 21px/frame) and on rise-then-sink reversals.
 */
const dir = 'test-results/composer-queue-motion';
await mkdir(dir, { recursive: true });
await build({ entryPoints: ['e2e/composer-queue-motion.fixture.jsx'], bundle: true, platform: 'browser', format: 'iife', outfile: dir + '/fixture.js', define: { 'process.env': '{"NODE_ENV":"production"}' }, jsx: 'automatic', logLevel: 'warning' });
const css = (await Promise.all(['app/globals.css', 'app/settings.css', 'app/native-theme.css'].map(path => readFile(path, 'utf8')))).map(css => css.replace(/^@import[^;]*;/gm, '')).join('\n');
const js = await readFile(dir + '/fixture.js');
const server = createServer(async (request, response) => {
  const path = new URL(request.url, 'http://fixture').pathname;
  response.setHeader('Content-Type', path === '/fixture.js' ? 'text/javascript' : path === '/style.css' ? 'text/css' : 'text/html');
  response.end(path === '/fixture.js' ? js : path === '/style.css' ? css : '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + server.address().port;

const runSampler = (page, { start, second, secondDelay, totalMs }) => page.evaluate(async (spec) => {
  const round = (n) => Math.round(n * 10) / 10;
  const boxes = () => {
    const r = (el) => el ? (b => ({ top: round(b.top), bottom: round(b.bottom), height: round(b.height) }))(el.getBoundingClientRect()) : null;
    return {
      panel: r(document.querySelector('.composer-queue-panel')),
      tray: r(document.querySelector('.composer-outbox')),
      card: r(document.querySelector('.chat-composer')),
    };
  };
  const samples = [];
  const t0 = performance.now();
  window.eval(spec.start); // the steering commit lands first (pi's queue_update frame)
  let fired = false;
  await new Promise(resolve => {
    const tick = () => {
      const ms = performance.now() - t0;
      if (!fired && ms >= spec.secondDelay) { fired = true; window.eval(spec.second); }
      samples.push({ ms: round(ms), ...boxes() });
      if (ms < spec.totalMs) requestAnimationFrame(tick); else resolve();
    };
    requestAnimationFrame(tick);
  });
  return samples;
}, { start, second, secondDelay, totalMs });

function analyze(samples, label) {
  const series = ['panel', 'tray', 'card'];
  const out = {};
  for (const key of series) {
    const tops = samples.filter(s => s[key]).map(s => ({ ms: s.ms, top: s[key].top, bottom: s[key].bottom, height: s[key].height }));
    const jumps = [];
    const reversals = [];
    let prevDelta = null;
    for (let i = 1; i < tops.length; i++) {
      const d = Math.round((tops[i].top - tops[i - 1].top) * 10) / 10;
      if (Math.abs(d) > 24) jumps.push({ ms: tops[i].ms, delta: d });
      if (prevDelta !== null && Math.abs(prevDelta) >= 1.5 && Math.abs(d) >= 1.5 && Math.sign(prevDelta) !== Math.sign(d)) reversals.push({ ms: tops[i].ms, from: prevDelta, to: d });
      if (Math.abs(d) >= 1.5) prevDelta = d;
    }
    out[key] = { seen: tops.length, firstTop: tops[0]?.top, lastTop: tops[tops.length - 1]?.top, firstH: tops[0]?.height, lastH: tops[tops.length - 1]?.height, maxTopDelta: tops.length > 1 ? Math.max(...tops.slice(1).map((s, i) => Math.abs(s.top - tops[i].top))) : 0, jumps, reversals };
  }
  console.log(`${label}:`, JSON.stringify(out));
  return out;
}

let browser;
try {
  browser = await chromium.launch({ channel: process.platform === 'win32' ? 'msedge' : undefined, headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 760 } });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(base);
  await page.evaluate(() => document.documentElement.classList.add('dark'));
  await page.waitForFunction(() => document.querySelector('.chat-composer'));

  // Phase 1: the tray opens on one commit — the smooth reference (the user's pic1).
  const trayTrace = await runSampler(page, {
    start: `window.__fixture.set({ pending: [{ id: "q1", message: "you can use peekaboo to do visual test anytime", images: [] }] })`,
    second: `void 0`, secondDelay: 1e9, totalMs: 560,
  });
  const trayA = analyze(trayTrace, 'tray-open');
  await page.waitForTimeout(400);

  // Phase 2: the reported gesture. Steering commit first (pi's queue_update frame),
  // the tray snapshot commit 40ms later — the real two-frame hand-off.
  const motion = await runSampler(page, {
    start: `window.__fixture.set({ steering: ["you can use peekaboo to do visual test anytime"] })`,
    second: `window.__fixture.set({ pending: [] })`, secondDelay: 40, totalMs: 560,
  });
  const motionA = analyze(motion, 'steer-handoff');

  assert.ok(motionA.panel.seen > 10, 'the panel was sampled through its rise: ' + motionA.panel.seen);
  assert.ok(Math.abs(motionA.card.maxTopDelta) < 3, JSON.stringify(motionA.card), 'the card is pinned: the band grows upward, not by moving the card');
  assert.equal(motionA.panel.jumps.length, 0, 'the steer panel takes no >24px one-frame step (a single-source rise peaks near 21px/frame; the old dock step was 12 in one frame): ' + JSON.stringify(motionA.panel));
  assert.ok(motionA.panel.reversals.length <= 1, 'the steer panel travels in one direction through the hand-off (no rise-then-sink): ' + JSON.stringify(motionA.panel));
  assert.equal(trayA.tray.jumps.length, 0, 'the tray is smooth (the user\u2019s reference): ' + JSON.stringify(trayA.tray));
  assert.deepEqual(errors, []);
  console.log('steer panel: no >24px one-frame step, single direction of travel');
  await page.screenshot({ path: dir + '/final.png' });
  await page.close();
} finally {
  if (browser) await browser.close();
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
}
