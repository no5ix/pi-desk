import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";

/**
 * The composer branch panel's create-worktree transition, measured in a browser.
 *
 * Clicking the create-worktree icon on a branch row swapped the branch list for the
 * new-worktree form in one frame: the list vanished and the form appeared. The request is
 * the background task card's navigation (the `.bg-tasks-pages` shape of
 * components/BackgroundTasksPanel.tsx): the opened page comes in and the list slides away
 * inside one clipping box, the list page keeps the panel's box for the way back, and the
 * field takes focus. The form's own hand-over is a short slide and a crossfade, not the
 * worktree list's full-width push: the form's words are a short block at the top of a tall
 * page, and the full slide sliced them at the clip edge for the whole run (the user's
 * "pic2 … some parts are cut off", reported twice). Every frame from the click is sampled,
 * each frame's form text is measured inside the box, and under prefers-reduced-motion the
 * pages land where they belong with no slide.
 */
const out = "test-results/worktree-form-slide";
await mkdir(out, { recursive: true });
await build({
  entryPoints: ["e2e/worktree-form-slide.fixture.jsx"],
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

const SAMPLER = () => {
  window.__samples = [];
  window.__run = true;
  const tx = (el) => {
    if (!el) return null;
    const value = getComputedStyle(el).transform;
    if (value === "none") return 0;
    return new DOMMatrixReadOnly(value).m41;
  };
  const tick = () => {
    if (!window.__run) return;
    const pages = document.querySelector(".sidebar-project-context-menu-pages");
    const list = pages ? pages.querySelector(".sidebar-project-context-menu-page.is-list") : null;
    const form = pages ? pages.querySelector(".sidebar-project-context-menu-page.is-form") : null;
    const menu = document.querySelector(".sidebar-project-context-menu");
    const pagesBox = pages ? pages.getBoundingClientRect() : null;
    // The user's complaint is the sentence sliced at the panel's edge mid-slide. The
    // block's own rect tracks the page (a full-width block runs to the padding), so the
    // sweep measures the text: a Range around each text node, every frame, inside the box.
    const clipOk = (() => {
      if (!form || !pagesBox) return null;
      const nodes = form.querySelectorAll(".sidebar-project-context-menu-worktree-sentence, .sidebar-project-context-menu-worktree-path");
      if (nodes.length === 0) return null;
      for (const node of nodes) {
        const range = document.createRange();
        range.selectNodeContents(node);
        const r = range.getBoundingClientRect();
        if (r.width === 0) continue;
        if (r.left < pagesBox.left - 0.5 || r.right > pagesBox.right + 0.5) return false;
      }
      return true;
    })();
    window.__samples.push({
      page: pages ? pages.dataset.page : null,
      listTx: tx(list),
      listOpacity: list ? Number(getComputedStyle(list).opacity) : null,
      formTx: tx(form),
      entering: form ? form.classList.contains("is-entering") : null,
      formOpacity: form ? Number(getComputedStyle(form).opacity) : null,
      clipOk,
      menuWidth: menu ? Math.round(menu.getBoundingClientRect().width) : null,
      menuHeight: menu ? Math.round(menu.getBoundingClientRect().height) : null,
      pagesWidth: pagesBox ? Math.round(pagesBox.width) : null,
      listRows: pages ? pages.querySelectorAll(".is-list .sidebar-project-context-menu-row, .is-list .sidebar-project-context-menu-branch-group").length : 0,
      listInert: list ? list.hasAttribute("inert") : null,
    });
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
};

const CREATE_ICON = ".sidebar-project-context-menu-row--branch .sidebar-project-context-menu-branch-actions button.sidebar-project-context-menu-branch-action:last-child";

const server = await serve();
const address = `http://127.0.0.1:${server.address().port}/`;
const browser = await chromium.launch();
let failures = 0;
const check = (name, ok) => { console.log(`${ok ? "ok" : "not ok"} - ${name}`); if (!ok) failures += 1; };

async function openPage(context, query = "") {
  const page = await context.newPage();
  await page.setViewportSize({ width: 900, height: 700 });
  await page.goto(`${address}${query}`);
  await page.waitForSelector('.sidebar-project-context-menu-pages[data-page="branches"]');
  return page;
}

const SCROLL_STATE = () => {
  const list = document.querySelector(".sidebar-project-context-menu-page.is-list");
  const color = getComputedStyle(list).scrollbarColor;
  return {
    color,
    scrolling: list.classList.contains("is-scrolling"),
    scrollTop: list.scrollTop,
    overflow: getComputedStyle(list).overflowY,
    // The group's own rule: the bar takes no layout (an overlay).
    width: getComputedStyle(list).scrollbarWidth,
  };
};

const main = await browser.newContext();
const page = await openPage(main);

const before = await page.evaluate(() => {
  const pages = document.querySelector(".sidebar-project-context-menu-pages");
  const list = pages.querySelector(".is-list");
  return {
    page: pages.dataset.page,
    form: Boolean(pages.querySelector(".is-form")),
    listInert: list.hasAttribute("inert"),
    overflowX: getComputedStyle(pages).overflowX,
  };
});
check("the branch page sits in a clipping pages box", before.page === "branches" && !before.form && !before.listInert && before.overflowX === "hidden");

await page.evaluate(SAMPLER);
await page.click(CREATE_ICON);
await page.waitForTimeout(700);
const samples = await page.evaluate(() => { window.__run = false; return window.__samples; });

const switchIndex = samples.findIndex((s) => s.page === "new-worktree");
check("the panel switched pages", switchIndex >= 0);
const after = samples.slice(switchIndex);
const settled = after[after.length - 1];

check("the list page keeps its rows for the slide-out (no instant unmount)", after[0].listRows >= 3 && settled.listRows >= 3);
check("the form page is born a short slide away, unlit (is-entering at translateX(16px))", after[0].entering === true && Math.abs(after[0].formTx - 16) <= 1 && after[0].formOpacity === 0);
const slidForm = after.filter((s) => s.entering === false && s.formTx > 0.5 && s.formTx < 15.5);
check("the form page slides: frames between its start and its place", slidForm.length >= 2);
check("the form page lands at translateX(0)", Math.abs(settled.formTx) <= 1);
check("the form page fades in on the way (its words stop being sliced at the box edge)", after[0].formOpacity === 0 && after.some((s) => s.formOpacity > 0 && s.formOpacity < 1) && Math.abs(settled.formOpacity - 1) < 0.01);
check("the list page slides a short way left and fades to nothing", after.some((s) => s.listTx < -0.5 && s.listTx > -15.5) && Math.abs(settled.listTx + 16) <= 1 && Math.abs(settled.listOpacity) < 0.01);
const clipFrames = after.filter((s) => s.clipOk !== null);
check("no frame slices the form's words at the panel edge (the reported cut-off page)", clipFrames.length >= 3 && clipFrames.every((s) => s.clipOk === true));
check("the slid-out list page is inert", settled.listInert === true);
check("the panel keeps its box: the page switch moves no edge", new Set(after.map((s) => s.menuWidth)).size === 1);
check("the panel keeps its height: the list page is the box content", new Set(after.map((s) => s.menuHeight)).size === 1);

const formState = await page.evaluate(() => {
  const form = document.querySelector(".sidebar-project-context-menu-page.is-form");
  const field = form ? form.querySelector('input[aria-label="sidebar.branchName"]') : null;
  const active = document.activeElement;
  return {
    field: Boolean(field),
    expanded: field ? field.getAttribute("aria-expanded") : null,
    // The panel focuses the field for the reader (AppCombobox openOnAutoFocus=false): the name
    // can be typed at once, and the field must not open its branch suggestions over the form.
    focusedField: active === field,
    fieldInForm: Boolean(field && field.closest(".sidebar-project-context-menu-page.is-form")),
  };
});
check("the branch field sits on the form page focused, its suggestion list closed", formState.field === true && formState.expanded === "false" && formState.focusedField === true && formState.fieldInForm === true);

// The scrollbar is the file list's: a long list answers `transparent transparent` at
// rest, the thumb appears with the reader's scroll, and it fades a beat after.
const longCtx = await browser.newContext();
const longPage = await openPage(longCtx, "?long=1");
const atRest = await longPage.evaluate(SCROLL_STATE);
check("a long list page scrolls, thin, with no bar at rest", atRest.overflow === "auto" && atRest.width === "thin" && !atRest.scrolling && atRest.color.startsWith("rgba(0, 0, 0, 0)"));
const listBox = await longPage.locator(".sidebar-project-context-menu-page.is-list").boundingBox();
await longPage.mouse.move(listBox.x + listBox.width / 2, listBox.y + listBox.height / 2);
await longPage.mouse.wheel(0, 120);
await longPage.waitForTimeout(50);
const during = await longPage.evaluate(SCROLL_STATE);
check("the reader's scroll paints the thumb (is-scrolling, a real colour, the box moved)", during.scrolling === true && during.scrollTop > 0 && !during.color.startsWith("rgba(0, 0, 0, 0)"));
await longPage.waitForTimeout(1200);
const faded = await longPage.evaluate(SCROLL_STATE);
check("the thumb fades a beat after the last scroll", faded.scrolling === false && faded.color.startsWith("rgba(0, 0, 0, 0)") && faded.scrollTop > 0);
const longBeforeHeight = await longPage.evaluate(() => document.querySelector(".sidebar-project-context-menu").getBoundingClientRect().height);
await longPage.click(CREATE_ICON);
await longPage.waitForTimeout(700);
const longFormHeight = await longPage.evaluate(() => document.querySelector(".sidebar-project-context-menu").getBoundingClientRect().height);
check("the form page shrinks the panel to its own height (no empty room under the buttons)", longFormHeight < longBeforeHeight - 40);
await longPage.close();
await longCtx.close();

const reduced = await browser.newContext({ reducedMotion: "reduce" });
const reducedPage = await openPage(reduced);
await reducedPage.evaluate(SAMPLER);
await reducedPage.click(CREATE_ICON);
await reducedPage.waitForTimeout(400);
const reducedSamples = await reducedPage.evaluate(() => { window.__run = false; return window.__samples; });
const reducedSwitch = reducedSamples.slice(Math.max(0, reducedSamples.findIndex((s) => s.page === "new-worktree")));
check("reduced motion: the form page is placed, not offset", reducedSamples.some((s) => s.page === "new-worktree") && reducedSwitch.every((s) => s.formTx === null || Math.abs(s.formTx) <= 1));
check("reduced motion: the form page is fully painted", reducedSwitch.every((s) => s.formOpacity === null || s.formOpacity === 1));
check("reduced motion: the list is at its slid-out place at once", reducedSwitch.every((s) => s.listTx === null || Math.abs(s.listTx + 16) <= 1));
const reducedClip = reducedSamples.filter((s) => s.clipOk !== null);
check("reduced motion: no frame slices the form's words", reducedClip.every((s) => s.clipOk === true));

await browser.close();
server.close();
assert.equal(failures, 0, `${failures} check(s) failed`);
console.log("worktree-form-slide: all checks passed");
