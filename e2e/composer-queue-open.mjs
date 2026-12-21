import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { mkdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright';
import { createJiti } from 'jiti';

/**
 * The steer panel's ONE opening phase.
 *
 * The report: a queued prompt clicked on `Send now` opens the steering panel above the
 * composer, and its appearance reads as two phases — the band rises and fades while every row
 * inside it fades and slides a second time. The band's `composer-prepare-row-open` is the
 * entrance of the rows that mount with it; only a row joining a panel that is ALREADY open
 * fades in on its own (`composer-queue-row-in` / `composer-outbox-row-in`, gated by
 * `useComposerBandSettled` in components/ChatInput.tsx and taken at the row's mount in
 * QueuedMessageRow / ComposerOutbox's OutboxRow). This runs the reported gesture in full
 * motion and reads the computed `animation-name` of the band and of each row.
 */
const dir = 'test-results/composer-queue-open';
await mkdir(dir, { recursive: true });
await build({ entryPoints: ['e2e/composer-queue-open.fixture.jsx'], bundle: true, platform: 'browser', format: 'iife', outfile: dir + '/fixture.js', define: { 'process.env': '{"NODE_ENV":"production"}' }, jsx: 'automatic', logLevel: 'warning' });
const css = (await Promise.all(['app/globals.css', 'app/settings.css', 'app/native-theme.css'].map(path => readFile(path, 'utf8')))).map(css => css.replace(/^@import[^;]*;/gm, '')).join('\n');
const js = await readFile(dir + '/fixture.js');
const { AgentSessionWrapper } = await createJiti(import.meta.url, { tsconfigPaths: true }).import('../lib/rpc-manager.ts');
let current;
function makeSession() {
  let active = true, complete;
  const steering = [], followUp = [];
  const listeners = new Set(), clients = new Set(), sent = [];
  const inner = {
    sessionId: randomUUID(), sessionFile: '', agent: { state: {} },
    get isStreaming() { return active; }, get isIdle() { return !active; },
    isBashRunning: false, isCompacting: false, extensionRunner: {},
    settingsManager: { getDefaultTools: () => [] }, sessionManager: { getCwd: () => process.cwd(), getEntries: () => [] },
    getContextUsage: () => null,
    getSteeringMessages: () => steering, getFollowUpMessages: () => followUp,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }, dispose() {},
    emit(event) { listeners.forEach(fn => fn(event)); },
    finish() { inner.emit({ type: 'agent_end' }); active = false; inner.emit({ type: 'agent_settled' }); complete?.(); complete = undefined; },
    async abort() { inner.finish(); },
    async prompt(message, options) {
      sent.push({ message, behavior: options.streamingBehavior });
      // `Send now` on a running session lands in pi's steering queue: the row leaves the
      // outbox and the steering panel's rows come from this list.
      if (options.streamingBehavior === 'steer') steering.push(message);
      options.preflightResult(active ? 'queued' : 'started');
      if (active) return;
      active = true; inner.emit({ type: 'agent_start' });
      return new Promise(resolve => { complete = resolve; });
    },
  };
  const wrapper = new AgentSessionWrapper(inner);
  wrapper.onEvent(() => clients.forEach(response => response.write('data: {}\n\n')));
  wrapper.start();
  return { wrapper, inner, clients, sent, steering };
}
const server = createServer(async (request, response) => {
  try {
    const path = new URL(request.url, 'http://fixture').pathname;
    if (path === '/events') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      response.write('data: {}\n\n'); const owner = current; owner.clients.add(response); request.on('close', () => owner.clients.delete(response)); return;
    }
    if (path === '/state') { response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify(await current.wrapper.send({ type: 'get_state' }))); return; }
    if (path === '/command') {
      let body = ''; for await (const chunk of request) body += chunk;
      const data = await current.wrapper.send(JSON.parse(body)); response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify({ data })); return;
    }
    response.setHeader('Content-Type', path === '/fixture.js' ? 'text/javascript' : path === '/style.css' ? 'text/css' : 'text/html');
    response.end(path === '/fixture.js' ? js : path === '/style.css' ? css : '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>');
  } catch (error) { response.statusCode = 400; response.end(JSON.stringify({ error: String(error) })); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + server.address().port;
const rowState = els => els.map(el => ({ cls: el.className, anim: getComputedStyle(el).animationName, opacity: getComputedStyle(el).opacity }));
let browser;
try {
  browser = await chromium.launch({ channel: process.platform === 'win32' ? 'msedge' : undefined, headless: true });
  current = makeSession();
  const page = await browser.newPage({ viewport: { width: 1280, height: 760 } });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => route.request().url().startsWith(base) ? route.continue() : route.abort());
  await page.goto(base);
  await page.evaluate(() => document.documentElement.classList.add('dark'));
  const editor = page.locator('textarea'), main = page.locator('.composer-send-button');
  await page.waitForFunction(() => document.querySelector('textarea'));
  const queuePrompt = async (text) => {
    await editor.fill(text);
    assert.equal(await main.getAttribute('data-action'), 'queue');
    await main.click();
  };

  // 1. A row arriving WITH the opening tray rides the band: no row animation of its own.
  await queuePrompt('pic1');
  await page.waitForSelector('.composer-outbox-row');
  const trayRows = await page.locator('.composer-outbox-row').evaluateAll(rowState);
  assert.equal(trayRows.length, 1, JSON.stringify(trayRows));
  assert.ok(!trayRows[0].cls.includes('is-joining'), JSON.stringify(trayRows[0]));
  assert.equal(trayRows[0].anim, 'none', 'a row mounting with the opening tray has no fade of its own to stack on the band');
  assert.equal(trayRows[0].opacity, '1', 'its ink belongs to the band\u2019s single fade');

  // 2. A row joining the tray AFTER it settled fades in on its own (the documented case).
  await page.waitForTimeout(300); // COMPOSER_BAND_SETTLE_MS (260) — the band has settled
  await queuePrompt('pic2');
  await page.waitForFunction(() => document.querySelectorAll('.composer-outbox-row').length === 2);
  const trayRows2 = await page.locator('.composer-outbox-row').evaluateAll(rowState);
  assert.ok(!trayRows2[0].cls.includes('is-joining') && trayRows2[0].anim === 'none', 'the row that mounted with the band never takes it later: ' + JSON.stringify(trayRows2[0]));
  assert.ok(trayRows2[1].cls.includes('is-joining'), JSON.stringify(trayRows2[1]));
  assert.equal(trayRows2[1].anim, 'composer-outbox-row-in');
  assert.ok(Number(trayRows2[1].opacity) < 0.99, 'a row joining the open tray fades in on its own');

  // 3. The reported gesture: `Send now` opens the steer panel. ONE phase — the band animates,
  //    the row inside it is static.
  await page.getByRole('button', { name: 'Send now', exact: true }).first().click();
  await page.waitForSelector('.composer-queue-row');
  const panel = await page.evaluate(() => {
    const band = document.querySelector('.composer-queue-prepare');
    const row = document.querySelector('.composer-queue-row');
    return {
      bandCls: band.className,
      bandAnim: getComputedStyle(band).animationName,
      rowCls: row.className,
      rowAnim: getComputedStyle(row).animationName,
      rowOpacity: getComputedStyle(row).opacity,
      rowTransform: getComputedStyle(row).transform,
    };
  });
  assert.match(panel.bandCls, /\bis-open\b/, panel.bandCls);
  assert.equal(panel.bandAnim, 'composer-prepare-row-open', 'the band carries the entrance');
  assert.ok(!panel.rowCls.includes('is-joining'), panel.rowCls);
  assert.equal(panel.rowAnim, 'none', 'the steer row rides the band — no second fade, no slide (the 2-phase jitter)');
  assert.equal(panel.rowOpacity, '1', 'the steer row never fades twice inside the fading band');

  // 4. A steer joining the panel already open keeps its own fade-in.
  await page.waitForTimeout(300);
  await queuePrompt('pic3');
  await page.getByRole('button', { name: 'Send now', exact: true }).first().click();
  await page.waitForFunction(() => document.querySelectorAll('.composer-queue-row').length === 2);
  const panelRows = await page.locator('.composer-queue-row').evaluateAll(rowState);
  assert.ok(!panelRows[0].cls.includes('is-joining') && panelRows[0].anim === 'none', 'the row that opened with the panel: ' + JSON.stringify(panelRows[0]));
  assert.ok(panelRows[1].cls.includes('is-joining'), JSON.stringify(panelRows[1]));
  assert.equal(panelRows[1].anim, 'composer-queue-row-in');
  assert.ok(Number(panelRows[1].opacity) < 0.99, 'a steer joining the open panel fades in on its own');
  assert.deepEqual(current.sent.map(s => s.behavior), ['steer', 'steer']);

  assert.deepEqual(errors, []);
  console.log('steer panel opens in one phase; rows joining an open band keep their own fade');
  await page.close();
} finally {
  if (browser) await browser.close();
  current?.inner.finish(); current?.wrapper.destroy();
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
}
