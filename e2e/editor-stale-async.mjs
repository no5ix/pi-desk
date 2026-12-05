import assert from "node:assert/strict";
import { chromium } from "playwright";

/**
 * The stale module graph's asynchronous half, in a real dev page.
 *
 * `e2e/editor-start-failure.mjs` reproduces the failure at its earliest point — a
 * poisoned `editor.api` factory, so the module load itself rejects and the editor's
 * `catch` around `loadMonaco` answers. But the report that reached a developer is the
 * one Monaco delivers *later*: `CodeLensContribution` is an after-first-render
 * contribution, so on a page holding two copies of `vs/platform/instantiation` it fails
 * inside an idle callback, *after* `editor.create()` has returned. Monaco routes that
 * throw to `onUnexpectedError`, whose default handler rethrows it in a `setTimeout` — an
 * uncaught `error` event, in a console and a dev overlay, while the editor sits there
 * half-built and the app's reporter never hears a thing.
 *
 * So this file makes a real dev page reach that state the only way a page can: it
 * dispatches the `error` event Monaco's rethrow delivers, and measures what the app does
 * with it. The gate (`lib/editor/start-failure.ts`, installed in the document head by
 * `app/layout.tsx`) must mark the exception handled — no uncaught error reaches the
 * browser — cut the propagation chain, and raise the notice; the editor's reporter must
 * answer the notice with the bounded self-reload, and the row once the budget is spent.
 *
 * Point it at a **development** server (the head script is dev's build of the layout):
 *
 *     npm run dev
 *     PI_DESK_URL=http://127.0.0.1:30141 node e2e/editor-stale-async.mjs
 *
 * Optional: `PI_DESK_CWD` — a folder the app may show in its panel (default: this
 * checkout), which must contain `PI_DESK_FILE` (default `README.md`).
 */
const base = process.env.PI_DESK_URL || "http://127.0.0.1:30141";
const folder = process.env.PI_DESK_CWD || process.cwd();
const fileName = process.env.PI_DESK_FILE || "README.md";
const filePath = `${folder.replace(/\/$/, "")}/${fileName}`;

/** `STALE_RELOAD_MAX` in `lib/editor/start-failure.ts`, restated for a plain `.mjs` runner. */
const STALE_RELOAD_MAX = 2;
const BUDGET_KEY = "pi-web:editor-stale-reload";
const PANEL_KEY = "pi-web:panel-workspace-v1";
/** Monaco's own sentence, the one its strict instantiation service throws. */
const STALE_MESSAGE = "[createInstance] CodeLensContribution depends on UNKNOWN service ICodeLensCache.";

/** The page's shape, tolerant of the reload the app may be doing underneath us. */
async function snapshot(page) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await page.evaluate(([budgetKey]) => ({
        editors: document.querySelectorAll(".monaco-editor").length,
        rows: [...document.querySelectorAll(".code-editor-failed")].map((el) => ({
          alert: el.getAttribute("role"),
          text: (el.textContent || "").replace(/\s+/g, " ").trim(),
          buttons: [...el.querySelectorAll("button")].map((b) => (b.textContent || "").trim()),
        })),
        gate: Boolean(window.__piStaleEditorGate),
        reloads: (() => {
          try {
            const record = JSON.parse(localStorage.getItem(budgetKey) || "null");
            return Array.isArray(record?.at) ? record.at.length : 0;
          } catch {
            return -1;
          }
        })(),
      }), [BUDGET_KEY]);
    } catch {
      // A self-reload destroyed the context: ask the page that arrived instead.
      await page.waitForTimeout(1200);
    }
  }
  return { editors: 0, rows: [], gate: false, reloads: -1 };
}

/** Wait for the editor to appear (or fail), across the reloads the app may cause. */
async function waitForEditor(page) {
  for (let i = 0; i < 20; i++) {
    await page.waitForTimeout(500);
    const state = await page.evaluate(() => ({
      editors: document.querySelectorAll(".monaco-editor").length,
      failed: document.querySelectorAll(".code-editor-failed").length,
    }));
    if (state.editors > 0 || state.failed > 0) return;
  }
}

/**
 * The asynchronous half, delivered the way Monaco's rethrow delivers it: an uncaught
 * `error` event carrying the sentence. A real contribution failure reaches `window`
 * through `onUnexpectedError`'s `setTimeout` rethrow; this is the same event, raised
 * directly, so the test measures the app's half of the chain and not Monaco's.
 */
function dispatchStaleError(page) {
  return page.evaluate((message) => {
    window.dispatchEvent(new ErrorEvent("error", { message, error: new Error(message) }));
  }, STALE_MESSAGE);
}

const browser = await chromium.launch();
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addInitScript(([key, record]) => localStorage.setItem(key, record), [
    PANEL_KEY,
    JSON.stringify({
      open: true, expanded: false, cwd: folder, gitCwd: null, fileTreeOpen: true, gitOpen: false,
      activeTabId: `file:${filePath}`, tabOrder: [],
      fileTabs: [{ filePath, label: fileName, displayMode: "edit", modeChosen: true }],
      documentTabs: [], terminalTabs: [], groups: [], activeGroupId: "", splitRatio: 0.5,
    }),
  ]);
  const page = await context.newPage();

  // A real reload is a document request. `framenavigated` also fires for the app's
  // `router.replace` of the URL as its state settles, so counting those would read a
  // healthy page as a page that reloads.
  let documentLoads = 0;
  page.on("request", (request) => {
    if (request.frame() === page.mainFrame() && request.resourceType() === "document") documentLoads += 1;
  });
  // The whole point: the exception must never reach the browser as an uncaught error.
  const uncaught = [];
  page.on("pageerror", (error) => uncaught.push(error.message));

  await page.goto(base, { waitUntil: "domcontentloaded" });
  await waitForEditor(page);

  // 1. A healthy page: the gate is installed by the head, and nothing reloads.
  const healthy = await snapshot(page);
  assert.ok(healthy.editors > 0, `a healthy page opens the editor: ${JSON.stringify(healthy)}`);
  assert.equal(healthy.gate, true, "the document head installed the stale-editor gate");
  assert.equal(healthy.reloads, 0, "a healthy page is never reloaded by the app");
  assert.equal(documentLoads, 1, "the healthy page loaded its document once: the goto");

  // 2. The asynchronous failure, twice: the app takes the reload itself, each time.
  await dispatchStaleError(page);
  await page.waitForTimeout(2500);
  const afterFirst = await snapshot(page);
  assert.equal(documentLoads, 2, `the first stale exception reloaded the page: ${JSON.stringify(afterFirst)}`);
  assert.deepEqual(uncaught, [], `the first stale exception is handled, not rethrown: ${JSON.stringify(uncaught)}`);

  await page.waitForLoadState("domcontentloaded");
  await waitForEditor(page);
  await dispatchStaleError(page);
  await page.waitForTimeout(2500);
  const afterSecond = await snapshot(page);
  assert.equal(documentLoads, 3, `the second stale exception reloaded the page: ${JSON.stringify(afterSecond)}`);
  assert.deepEqual(uncaught, [], `the second stale exception is handled, not rethrown: ${JSON.stringify(uncaught)}`);

  // 3. The budget, and the row that is the whole UI once it is spent.
  await page.waitForLoadState("domcontentloaded");
  await waitForEditor(page);
  const beforeThird = documentLoads;
  await dispatchStaleError(page);
  await page.waitForTimeout(2500);
  const last = await snapshot(page);
  assert.equal(documentLoads, beforeThird, "the self-reload stops at its budget: the page rests");
  assert.equal(last.reloads, STALE_RELOAD_MAX, `the record stops growing at the budget (${STALE_RELOAD_MAX})`);
  assert.ok(last.rows.length > 0, `the page ends on the row, not on an empty box: ${JSON.stringify(last)}`);
  assert.match(last.rows[0].text, /editor did not start/, "the row says what happened");
  assert.match(last.rows[0].text, /older compile/, "the stale graph is named in the row's own words");
  assert.equal(last.rows[0].alert, "alert", "the row is an alert");
  assert.deepEqual(last.rows[0].buttons, ["Reload"], "the row carries the gesture that rebuilds the modules");
  assert.deepEqual(uncaught, [], `nothing escapes as an uncaught error: ${JSON.stringify(uncaught.slice(0, 3))}`);

  await context.close();
  console.log("e2e/editor-stale-async: the gate, the bounded reload and the row, in a real dev page");
} finally {
  await browser.close();
}