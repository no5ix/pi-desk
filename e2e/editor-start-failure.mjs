import assert from "node:assert/strict";
import { chromium } from "playwright";

/**
 * An editor that cannot start, in the page it happens to.
 *
 * The report is a dev terminal full of the same sentence five times:
 *
 * ```
 * [createInstance] CodeLensContribution depends on UNKNOWN service ICodeLensCache.
 * ```
 *
 * and a panel showing an empty box where a file should be. Monaco builds every editor
 * contribution inside `editor.create()`, and the registry the page reads does not know
 * the contributions' services: the page is running two copies of Monaco's
 * `platform/instantiation`, one holding the registrations and one the editor. It is the
 * page's state, not the file's and not the checkout's, and a reload is the only repair.
 *
 * The app cannot make Turbopack's dev graph atomic, so it does the two things that are
 * its own: it takes the repair (a reload, bounded by a per-browser budget, since the
 * reload is what causes the next page load) and it stops saying nothing when the budget
 * is spent (`lib/editor/start-failure.ts`, the row in `components/CodeEditor.tsx`).
 *
 * How this file makes a real dev page reach that state: it registers a throwing factory
 * for Monaco's `editor.api` module **before** the real chunk registers its own. The dev
 * runtime keeps the first registration, so the app's `import("...editor.api")` rejects
 * with Monaco's own sentence — the same rejection the stale graph hands the app, without
 * needing a two-hour dev server and a dependency change to reproduce it.
 *
 * Point it at a **development** server (the module ids are dev's):
 *
 *     npm run dev
 *     PI_DESK_URL=http://127.0.0.1:30141 node e2e/editor-start-failure.mjs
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
const STALE_MESSAGE = "[createInstance] CodeLensContribution depends on UNKNOWN service ICodeLensCache.";
const MONACO_API_MODULE = "[project]/node_modules/monaco-editor/esm/vs/editor/editor.api.js [app-client] (ecmascript)";

/**
 * What the page looks like: the editor, the failure row, the reloads the app caused.
 *
 * Runs in the page, and `key` is handed to it as an argument: `evaluate` serializes the
 * function, so nothing from this file's scope exists inside it.
 */
function readPage(key) {
  return {
    editors: document.querySelectorAll(".monaco-editor").length,
    rows: [...document.querySelectorAll(".code-editor-failed")].map((el) => ({
      alert: el.getAttribute("role"),
      text: (el.textContent || "").replace(/\s+/g, " ").trim(),
      buttons: [...el.querySelectorAll("button")].map((b) => (b.textContent || "").trim()),
    })),
    reloads: (() => {
      try {
        const record = JSON.parse(localStorage.getItem(key) || "null");
        return Array.isArray(record?.at) ? record.at.length : 0;
      } catch {
        return -1;
      }
    })(),
  };
}

/** The page's shape, tolerant of the reload the app may be doing underneath us. */
async function snapshot(page) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await page.evaluate(readPage, BUDGET_KEY);
    } catch {
      // A self-reload destroyed the context: ask the page that arrived instead.
      await page.waitForTimeout(1200);
    }
  }
  return { editors: 0, rows: [], reloads: -1 };
}

async function openPanelEditor(browser, poison) {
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
  const consoleErrors = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => consoleErrors.push(error.message));

  let poisoned = 0;
  if (poison) {
    await page.route("**/node_modules_monaco-editor_esm_vs_*.js", async (route) => {
      const response = await route.fetch();
      const body = await response.text();
      if (!body.includes(MONACO_API_MODULE)) return route.fulfill({ response });
      poisoned += 1;
      // First registration wins, so this is the factory the app's dynamic import gets.
      const push = "(globalThis[\"TURBOPACK\"] || (globalThis[\"TURBOPACK\"] = [])).push("
        + "[typeof document === \"object\" ? document.currentScript : undefined, "
        + `${JSON.stringify(MONACO_API_MODULE)}, () => { throw new Error(${JSON.stringify(STALE_MESSAGE)}); }]);\n`;
      return route.fulfill({ status: 200, contentType: "application/javascript", body: push + body });
    });
  }

  await page.goto(base, { waitUntil: "domcontentloaded" });
  const seen = [];
  for (let i = 0; i < 12; i++) {
    await page.waitForTimeout(1500);
    seen.push({ ...(await snapshot(page)), documentLoads, poisoned });
    const last = seen[seen.length - 1];
    if (last.editors > 0 || last.rows.length) break;
  }
  return { context, page, seen, consoleErrors, documentLoadsOf: () => documentLoads, poisonedOf: () => poisoned };
}

const browser = await chromium.launch();
try {
  // 1. A healthy page: the panel's file opens in the editor, and the app never reloads.
  const healthy = await openPanelEditor(browser, false);
  const healthyLast = healthy.seen[healthy.seen.length - 1];
  assert.ok(healthyLast.editors > 0, `a healthy page opens the editor: ${JSON.stringify(healthyLast)}`);
  assert.equal(healthyLast.rows.length, 0, "a working editor shows no failure row");
  assert.equal(healthyLast.reloads, 0, "a working page is never reloaded by the app");
  assert.equal(healthy.documentLoadsOf(), 1, "the healthy page loaded its document once: the goto");
  await healthy.context.close();

  // 2. The reported page: Monaco's module answers with the stale-graph sentence.
  const stale = await openPanelEditor(browser, true);
  const last = stale.seen[stale.seen.length - 1];
  assert.ok(stale.poisonedOf() > 0, "the poison reached Monaco's module");
  assert.ok(
    stale.seen.some((snapshot) => snapshot.reloads > 0),
    `the app took the reload itself: ${JSON.stringify(stale.seen)}`,
  );
  assert.ok(
    last.rows.length > 0,
    `the page ends on the row, not on an empty box: ${JSON.stringify(last)}`,
  );
  assert.match(last.rows[0].text, /editor did not start/, "the row says what happened");
  assert.match(last.rows[0].text, /older compile/, "the stale graph is named in the row's own words");
  assert.equal(last.rows[0].alert, "alert", "the row is an alert");
  assert.deepEqual(last.rows[0].buttons, ["Reload"], "the row carries the gesture that rebuilds the modules");

  // 3. The budget, and the loop that is not there.
  assert.equal(
    last.reloads,
    STALE_RELOAD_MAX,
    `the self-reload stops at its budget (${STALE_RELOAD_MAX}): ${JSON.stringify(stale.seen.map((s) => s.reloads))}`,
  );
  const before = stale.documentLoadsOf();
  assert.equal(before, 1 + STALE_RELOAD_MAX, "the app reloaded exactly its budget of times");
  await stale.page.waitForTimeout(6000);
  assert.equal(stale.documentLoadsOf(), before, "the row is a resting state: the page stops reloading");
  assert.equal((await snapshot(stale.page)).reloads, STALE_RELOAD_MAX, "and the record stops growing");
  // Nothing escapes: the construction's rejection used to vanish into the browser as an
  // uncaught error, which is why the only trace of the failure was a stack in a dev
  // terminal and an empty box on the screen. The app's handlers mean the page reports the
  // news instead — and in the real stale-graph case Monaco's own `[createInstance]`
  // sentences are still printed by its feature loop, so the developer keeps the trace. With the row in place the page reports the news and the browser is quiet.
  assert.deepEqual(
    stale.consoleErrors,
    [],
    `the failed start is handled, not rethrown: ${JSON.stringify(stale.consoleErrors.slice(0, 3))}`,
  );
  await stale.context.close();
  console.log("e2e/editor-start-failure: the self-reload and the row, in a real dev page");
} finally {
  await browser.close();
}
