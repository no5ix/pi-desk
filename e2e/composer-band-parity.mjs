import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { mkdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { chromium } from 'playwright';

/**
 * The two message bands above the composer are ONE pill, measured.
 *
 * The queued-message band and the synced-device copies band must render identically when
 * each is the only band shown: the same outer height, the same 18px inset from the composer
 * card's side edges, and the same -12px dock — the pill's bottom borderless edge buried 12px
 * into the card's top edge, so the pill's side borders land on the card's top border line
 * with no gap and no extra inset. Three earlier attempts patched this per-band (box-sizing,
 * min-height, padding-block, a phone-only `margin-inline: 0`) and the copies pill stayed
 * taller (no dock at all: its full 16px padding-bottom showed above the card) and, on a
 * phone, wider than the queued pill (flush with the card's rounded corners). The fix is one
 * shared rule: both prepare rows carry the same state-gated -12px margin-bottom and share
 * the shared 18px band inset at EVERY viewport. This measures it — queue-only, copies-only,
 * and both stacked — at a desktop and a phone viewport, in both themes, on the real DOM
 * boxes (getBoundingClientRect), not on CSS declarations.
 */
const dir = 'test-results/composer-band-parity';
await mkdir(dir, { recursive: true });
await build({ entryPoints: ['e2e/composer-band-parity.fixture.jsx'], bundle: true, platform: 'browser', format: 'iife', outfile: dir + '/fixture.js', define: { 'process.env': '{"NODE_ENV":"production"}' }, jsx: 'automatic', logLevel: 'warning' });
const css = (await Promise.all(['app/globals.css', 'app/settings.css', 'app/native-theme.css'].map(p => readFile(p, 'utf8')))).map(c => c.replace(/^@import[^;]*;/gm, '')).join('\n');
const js = await readFile(dir + '/fixture.js');
const server = createServer(async (request, response) => {
  const path = new URL(request.url, 'http://fixture').pathname;
  response.setHeader('Content-Type', path === '/fixture.js' ? 'text/javascript' : path === '/style.css' ? 'text/css' : 'text/html');
  response.end(path === '/fixture.js' ? js : path === '/style.css' ? css : '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + server.address().port;

/** The band geometry as the browser lays it out (heights and edges, not declarations). */
const MEASURE = () => {
  const box = node => {
    if (!node) return null;
    const r = node.getBoundingClientRect();
    const s = getComputedStyle(node);
    return {
      top: r.top, bottom: r.bottom, left: r.left, right: r.right, height: r.height,
      marginBottom: parseFloat(s.marginBottom), borderTopWidth: parseFloat(s.borderTopWidth),
    };
  };
  const outer = sel => box(document.querySelector(sel));
  const pill = sel => box(document.querySelector(`${sel} .composer-outbox`));
  return {
    card: box(document.querySelector('.chat-composer')),
    queueOuter: outer('.composer-outbox-prepare'),
    copiesOuter: outer('.composer-device-copies-prepare'),
    queuePill: pill('.composer-outbox-prepare'),
    copiesPill: pill('.composer-device-copies-prepare'),
  };
};

/** Fold animations must have landed: no closing row left mounted, and the band boxes stable
 * between two frames. The measurements read a settled layout, never a mid-fold one. */
async function settle(page) {
  await page.waitForFunction(() => {
    if (document.querySelector('.composer-prepare-row.is-closing')) return false;
    const heights = [...document.querySelectorAll('.chat-input-shell > .composer-prepare')]
      .map(node => node.getBoundingClientRect().height.toFixed(1)).join(',');
    const stable = window.__bandPrev === heights;
    window.__bandPrev = heights;
    return stable;
  }, null, { timeout: 5000, polling: 100 });
}

const near = (a, b, label) => assert.ok(Math.abs(a - b) < 0.5, `${label}: ${a} vs ${b}`);

const browser = await chromium.launch({ channel: process.platform === 'win32' ? 'msedge' : undefined, headless: true });
let checked = 0;
try {
  for (const theme of ['light', 'dark']) for (const width of [1280, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 760 }, hasTouch: width === 390, isMobile: width === 390, reducedMotion: 'reduce' });
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => route.request().url().startsWith(base) ? route.continue() : route.abort());
    await page.goto(base);
    await page.evaluate(t => document.documentElement.classList.toggle('dark', t === 'dark'), theme);
    await page.waitForSelector('.chat-composer');

    const at = async state => {
      await page.evaluate(s => window.__fixture.set(s), state);
      await settle(page);
      return page.evaluate(MEASURE);
    };

    // One row each: the queued pill and the copies pill, measured alone.
    const queueOnly = await at({ queue: true, copies: false });
    const copiesOnly = await at({ queue: false, copies: true });
    const both = await at({ queue: true, copies: true });
    const alone = await at({ queue: false, copies: false });

    const where = `${theme} @ ${width}px`;
    assert.ok(queueOnly.queuePill && copiesOnly.copiesPill, `${where}: both bands render a pill when open`);
    assert.equal(alone.queueOuter.height, 0, `${where}: a closed queued band takes no height`);
    assert.equal(alone.copiesOuter.height, 0, `${where}: a closed copies band takes no height`);

    // Bug 1: identical outer height, each the only band (one row each).
    near(queueOnly.queuePill.height, copiesOnly.copiesPill.height, `${where}: one-row pills share the pill height`);
    near(queueOnly.card.top - queueOnly.queueOuter.top, copiesOnly.card.top - copiesOnly.copiesOuter.top,
      `${where}: each band alone shows the same strip above the card`);
    near(queueOnly.queueOuter.height, copiesOnly.copiesOuter.height, `${where}: the bands' outer heights match`);

    // The dock: the pill's bottom edge is 12px into the card's top edge — no gap, no inset
    // float — and the strip above the card is the pill minus that 12.
    near(queueOnly.queuePill.bottom - queueOnly.card.top, 12, `${where}: the queued pill docks 12px into the card`);
    near(copiesOnly.copiesPill.bottom - copiesOnly.card.top, 12, `${where}: the copies pill docks 12px into the card`);
    near(queueOnly.queueOuter.marginBottom, -12, `${where}: the queued band carries the dock margin`);
    near(copiesOnly.copiesOuter.marginBottom, -12, `${where}: the copies band carries the dock margin`);

    // Bug 2: the side borders of both bands share the card's edges at every viewport —
    // the shared 18px inset, never a phone-only flush that puts the copies borders on the
    // card's own rounded corners.
    for (const m of [queueOnly, copiesOnly]) {
      near(m.queuePill ? m.queuePill.left : m.copiesPill.left, m.card.left + 18, `${where}: band side borders share the 18px inset (left)`);
      near(m.queuePill ? m.queuePill.right : m.copiesPill.right, m.card.right - 18, `${where}: band side borders share the 18px inset (right)`);
    }
    near(queueOnly.queuePill.left, copiesOnly.copiesPill.left, `${where}: the two pills stand on the same left edge`);
    near(queueOnly.queuePill.right, copiesOnly.copiesPill.right, `${where}: the two pills stand on the same right edge`);

    // Stacked: the copies box docks into the card, the tray docks into the copies box;
    // side borders line up through the stack and the tray's top border goes at the seam.
    near(both.copiesPill.left, both.queuePill.left, `${where}: stacked pills share the side borders`);
    near(both.copiesPill.bottom - both.queuePill.top, 12, `${where}: the tray's top lands 12px inside the copies box`);
    near(both.queuePill.bottom - both.card.top, 12, `${where}: the stacked tray docks 12px into the card`);
    assert.equal(both.queuePill.borderTopWidth, 0, `${where}: the seam removes the tray's top border`);
    assert.equal(both.copiesPill.borderTopWidth, 1, `${where}: the copies box keeps its own top border`);
    // The stack takes exactly the two strips, and the seam consumes exactly the tray's
    // top border and top padding (1px + 4px) where it meets the copies box — a row of
    // the stack is one box, not two boxes stacked with their own margins.
    near(both.queuePill.height, queueOnly.queuePill.height - 5,
      `${where}: the seam takes the tray's top border and top padding`
    );
    near(both.card.top - both.copiesOuter.top, (copiesOnly.copiesPill.height - 12) + (both.queuePill.height - 12),
      `${where}: stacked height is the sum of the two strips`);
    checked += 1;
    assert.equal(errors.length, 0, `${where}: no page errors: ${errors.join('; ')}`);
    await page.close();
  }
} finally {
  await browser.close();
  await new Promise(resolve => server.close(resolve));
}
console.log(`composer band parity: ${checked} theme x viewport layouts measured (height, dock, inset, seam)`);
