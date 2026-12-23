import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { mkdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { chromium } from 'playwright';

/**
 * The composer's @ autocomplete in the real ChatInput: picking a directory
 * keeps the menu open for drill-down, picking a file closes it, a backspace
 * into a picked file reopens it, a quoted directory keeps its closing quote,
 * and a selected absolute directory does not open the slash-command menu.
 * The file index is stubbed in the fixture; the composer itself is real.
 */
const out = 'test-results/composer-at-autocomplete';
await mkdir(out, { recursive: true });
await build({
  entryPoints: ['e2e/composer-at-autocomplete.fixture.jsx'],
  bundle: true,
  platform: 'browser',
  outfile: `${out}/fixture.js`,
  jsx: 'automatic',
  alias: { '@': process.cwd() },
  define: { 'process.env.NODE_ENV': '"production"' },
  logLevel: 'warning',
});
const js = await readFile(`${out}/fixture.js`);
const css = (await Promise.all(['app/globals.css', 'app/settings.css', 'app/native-theme.css']
  .map((path) => readFile(path, 'utf8')))).map((text) => text.replace(/^@import[^;]*;/gm, '')).join('\n');

const server = createServer((req, res) => {
  if (req.url === '/fixture.js') {
    res.setHeader('Content-Type', 'text/javascript');
    res.end(js);
    return;
  }
  if (req.url === '/styles.css') {
    res.setHeader('Content-Type', 'text/css');
    res.end(css);
    return;
  }
  res.setHeader('Content-Type', 'text/html');
  res.end('<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/styles.css"></head><body style="margin:0"><div id="root"></div><script src="/fixture.js"></script></body></html>');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}/`;
const browser = await chromium.launch({ channel: process.platform === 'win32' ? 'msedge' : undefined, headless: true });

try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => localStorage.setItem('pi-locale', 'en'));
  await page.route('**/*', (route) => route.request().url().startsWith(base) ? route.continue() : route.abort());
  await page.goto(base);
  await page.waitForFunction(() => document.documentElement.lang === 'en');
  const editor = page.locator('textarea');
  await editor.waitFor();
  const menu = page.locator('.app-suggestion-menu');
  const menuButton = (text) => menu.locator('button').filter({ hasText: text }).first();
  const value = () => editor.inputValue();
  const clear = async () => {
    await editor.fill('');
    await page.waitForFunction(() => document.querySelector('textarea').value === '');
  };

  // 1. A directory keeps the menu open and drills down.
  await editor.fill('@src');
  await menuButton('src/').waitFor();
  await menuButton('src/').click();
  assert.equal(await value(), 'src/', 'a picked directory inserts the path without the @');
  await menuButton('src/nested/').waitFor();
  assert.equal(await menu.count(), 1, 'the menu stays open inside the picked directory');
  await menuButton('src/nested/').click();
  assert.equal(await value(), 'src/nested/');
  await menuButton('deep.ts').waitFor();
  assert.equal(await menu.count(), 1, 'the menu stays open at the nested directory');

  // 2. A file closes the menu.
  await clear();
  await editor.fill('@app');
  await menuButton('app.ts').waitFor();
  await menuButton('app.ts').click();
  assert.equal(await value(), 'src/app.ts ', 'a picked file inserts the path and a trailing space');
  assert.equal(await menu.count(), 0, 'the menu closes after a file');

  // 3. A backspace into the picked file reopens the menu.
  await page.keyboard.press('Backspace');
  assert.equal(await value(), 'src/app.ts');
  await menuButton('app.ts').waitFor();
  assert.equal(await menu.count(), 1, 'backspacing the trailing space reopens the menu');

  // 4. A quoted directory keeps its closing quote and allows typing inside.
  await clear();
  await editor.fill('@"my');
  await menuButton('my dir/').waitFor();
  await menuButton('my dir/').click();
  assert.equal(await value(), '"my dir/"', 'a quoted directory is inserted closed');
  await page.waitForFunction(() => document.querySelector('textarea').selectionStart === 8, null, { timeout: 2000 }).catch(() => {});
  assert.equal(await editor.evaluate((el) => el.selectionStart), 8, 'the caret sits before the closing quote');
  assert.equal(await menu.count(), 1, 'the menu stays open inside the quoted directory');
  await page.keyboard.type('notes');
  assert.equal(await value(), '"my dir/notes"', 'typing continues inside the quoted path');
  await menuButton('notes.txt').waitFor();

  // 5. A selected absolute directory does not open the slash menu.
  await clear();
  await editor.fill('@/Users/lynx/docs');
  await menuButton('/Users/lynx/docs/').waitFor();
  await menuButton('/Users/lynx/docs/').click();
  assert.equal(await value(), '/Users/lynx/docs/');
  assert.equal(await menu.count(), 1, 'only the files menu is open');
  assert.match(await menu.first().innerText(), /Files/, 'the open menu is the files menu, not the slash menu');

  assert.deepEqual(errors, [], 'no page errors');
} finally {
  await browser.close();
  server.close();
}
console.log('composer-at-autocomplete: ok');
