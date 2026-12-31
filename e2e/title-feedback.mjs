import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createE2EServerEnv } from "../scripts/e2e-server-env.mjs";

// Real AppShell and notice shelf; only the title model response is synthetic.
// All session writes go to this test's private agent directory, never user data.
// The title assertions read `.app-topbar-title-line > span`: the header's title block also
// carries the supervisor dot on the name's own row (a button, with no text of its own) and the
// project / branch row (a second span), and neither of those is the title.
const root = fileURLToPath(new URL("../", import.meta.url));
const artifacts = join(root, "test-results/title-feedback");
await mkdir(artifacts, { recursive: true });
const agent = await mkdtemp(join(artifacts, "agent-"));
const workspace = join(agent, "workspace");
await mkdir(join(agent, "sessions/test"), { recursive: true });
await mkdir(workspace);
const first = "title-feedback-first";
const second = "title-feedback-other";
const timestamp = "2026-10-27T00:00:00.000Z";
for (const [id, name] of [[first, "Title target"], [second, "Other conversation"]]) {
  await writeFile(join(agent, `sessions/test/${id}.jsonl`), [
    { type: "session", version: 3, id, timestamp, cwd: workspace },
    { type: "session_info", id: "name", parentId: null, timestamp, name },
    { type: "message", id: "message", parentId: "name", timestamp,
      message: { role: "user", content: `Synthetic ${name} message` } },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
}

const probe = createServer();
probe.listen(0, "127.0.0.1");
await once(probe, "listening");
const port = probe.address().port;
await new Promise(resolveClose => probe.close(resolveClose));
const origin = `http://127.0.0.1:${port}`;
const mode = process.env.E2E_SERVER_MODE || "dev";
const env = createE2EServerEnv(process.env, agent, mode);
for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_DOWNLOAD_DIR", "APPDATA", "LOCALAPPDATA"]) {
  await mkdir(env[key], { recursive: true });
}
const resources = process.env.TITLE_FEEDBACK_RESOURCES && resolve(root, process.env.TITLE_FEEDBACK_RESOURCES);
const node = resources ? join(resources, "node/node.exe") : process.execPath;
const args = resources ? ["desktop-server.cjs"]
  : [join(root, "node_modules/next/dist/bin/next"), mode, "-H", "127.0.0.1", "-p", String(port)];
Object.assign(env, { PORT: String(port), HOSTNAME: "127.0.0.1", PI_WEB_PARENT_PID: String(process.pid),
  PI_DESKTOP_API_TOKEN: "title-test", PI_DESKTOP_INSTANCE_ID: "title-test",
  PI_DESKTOP_COMPILE_CACHE_DIR: join(agent, "compile-cache") });
const logs = [];
const server = spawn(node, args, { cwd: resources ? join(resources, "server") : root,
  env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
server.stdout.on("data", data => logs.push(String(data)));
server.stderr.on("data", data => logs.push(String(data)));
let browser;
let page;
try {
  let ready = false;
  for (let i = 0; i < 240; i++) {
    try { ready = (await fetch(`${origin}/api/sessions`)).ok; } catch {}
    if (ready) break;
    if (server.exitCode !== null) throw new Error(logs.join(""));
    await new Promise(resolveDelay => setTimeout(resolveDelay, 250));
  }
  assert.ok(ready, logs.join(""));
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "en-US" });
  page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  let responseKind = "auth";
  let calls = 0;
  let release;
  const defer = () => new Promise(resolveResponse => { release = resolveResponse; });
  let gate = defer();
  await page.route(`**/api/sessions/${first}/auto-name`, async route => {
    calls++;
    await gate;
    if (responseKind === "auth") {
      await route.fulfill({ status: 500, json: { error: "401: authentication_error: invalid_api_key" } });
    } else {
      const response = await context.request.patch(`${origin}/api/sessions/${first}`, { data: { name: responseKind } });
      assert.ok(response.ok());
      await route.fulfill({ json: { title: responseKind } });
    }
  });
  const openMore = () => page.locator(".app-topbar-more-trigger").click();
  // Restated for the merged shell: the "more" menu is mounted by the pop transition
  // (hooks/usePopTransition.ts), so the row is clicked only once the open menu has painted it -
  // the same row, the same click, no timing guess.
  const generate = async () => {
    await openMore();
    const item = page.locator(".app-topbar-more-menu .app-topbar-more-title");
    await item.waitFor({ state: "visible" });
    await item.click();
  };
  const notice = page.locator(".app-notice-item");
  // Restated for the merged notice shelf, the same claim. The sentence is the item's own message
  // span (components/AppNoticeShelf.tsx, `.app-notice-message`); around it the item carries the
  // action button's label and the count badge, so a bare text locator resolves to nested elements
  // (the strict-mode violation this run reported) - and the progress/error/up-to-date sentences are
  // read exactly as before, from the span that shows them.
  const noticeSaying = (text) => page.locator(".app-notice-message", { hasText: text });
  // Restated for the merged sidebar, the same claim: a project's conversation rows live in the
  // project tree and are rendered only while that project is unfolded (components/
  // SessionSidebar.tsx - the project row's `.sidebar-project-tree-row-main` click is the fold, and
  // the fold is a saved preference, so a fresh profile starts folded and the row is not in the
  // document). Opening the group is the reader's own gesture; the claim - the sidebar's row carries
  // the title the generation wrote - is checked exactly as before.
  const openProjectRows = async () => {
    if (await page.locator(".session-item-title").count() === 0) {
      const project = page.locator(".sidebar-project-tree-row-main").first();
      await project.waitFor();
      await project.click();
    }
  };
  await page.goto(`${origin}/?session=${first}`);
  await page.getByText("Synthetic Title target message", { exact: true }).waitFor();
  await generate();
  await noticeSaying("Generating a conversation title…").first().waitFor();
  // Restated for the merged shell, the same claim. Two things moved: the pop transition
  // (hooks/usePopTransition.ts, `mounted: open || closing`) keeps a closing menu in the document
  // for the length of its exit, so the count taken right after the click raced the close; and a
  // conversation page now mounts other role="menu" surfaces (the composer's project chip, the
  // sidebar's view menus, AppPopoverMenu), so getByRole("menu") over the page is no longer the
  // one menu this gesture opened. Scoped to the topbar's "more" menu and awaited through its
  // exit, the check says what it always meant: that menu is gone and the generation's progress
  // row is on screen while it runs.
  await page.locator(".app-topbar-more-menu").waitFor({ state: "detached" });
  assert.equal(await page.locator(".app-topbar-more-menu").count(), 0,
    "progress remains visible after the more menu closes");
  assert.ok(await notice.isVisible(), "the generation's progress row is on screen with the menu closed");
  const geometry = await page.evaluate(() => ({
    toolbarBottom: document.querySelector(".app-topbar").getBoundingClientRect().bottom,
    noticeTop: document.querySelector(".app-notice-item").getBoundingClientRect().top,
  }));
  assert.ok(geometry.noticeTop >= geometry.toolbarBottom + 8, "notice must leave the toolbar reachable");
  await openMore();
  assert.ok(await page.locator(".app-topbar-more-menu .app-topbar-more-title").isDisabled());
  assert.equal(calls, 1);
  await page.keyboard.press("Escape");
  release();
  // Restated for the merged notice shelf, the same claim. The sentence is the shelf item's own
  // message span (components/AppNoticeShelf.tsx, `.app-notice-message`), while the item around it
  // carries the action button's label and the count badge too - so the bare text locator now
  // resolves to several nested elements and strict mode refuses it. Scoped to the message span,
  // the check reads what it always read: the failure sentence is on screen.
  await noticeSaying(/The conversation model rejected its API key/).first().waitFor();
  // This exceeds both the old menu's five-second error reset and normal toast TTL.
  await page.waitForTimeout(7600);
  assert.equal(await notice.count(), 1);
  assert.ok(await notice.isVisible());
  await page.screenshot({ path: join(artifacts, "authentication-error.png") });
  await page.getByRole("button", { name: "Model settings", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await settings.waitFor();
  assert.equal(await settings.locator('.settings-section-tabs [aria-current="page"]').textContent(), "Models");
  await settings.locator(".settings-dialog-close").click();
  await settings.waitFor({ state: "detached" });

  // Leave the error visible this time, then retry: the same notice becomes progress.
  gate = defer();
  await generate(); release();
  // Restated for the merged notice shelf, the same claim. The sentence is the shelf item's own
  // message span (components/AppNoticeShelf.tsx, `.app-notice-message`), while the item around it
  // carries the action button's label and the count badge too - so the bare text locator now
  // resolves to several nested elements and strict mode refuses it. Scoped to the message span,
  // the check reads what it always read: the failure sentence is on screen.
  await noticeSaying(/The conversation model rejected its API key/).first().waitFor();
  gate = defer(); responseKind = "Generated fixture title";
  await page.waitForTimeout(5100); // menu error label resets; notice itself must persist
  await generate();
  await noticeSaying("Generating a conversation title…").first().waitFor();
  assert.equal(await notice.count(), 1, "retry replaces the previous error");
  assert.equal(await page.getByRole("button", { name: "Model settings", exact: true }).count(), 0);
  release();
  await noticeSaying("Conversation title updated: Generated fixture title").first().waitFor();
  await page.waitForFunction(() => document.querySelector(".app-topbar-title-line > span")?.textContent === "Generated fixture title");
  await openProjectRows();
  await page.locator(".session-item-title").getByText("Generated fixture title", { exact: true }).waitFor();

  gate = defer(); responseKind = "Background generated title";
  await generate();
  await page.locator(".session-item").filter({ hasText: "Other conversation" }).click();
  await page.getByText("Synthetic Other conversation message", { exact: true }).waitFor();
  release();
  await noticeSaying("Conversation title updated: Background generated title").first().waitFor();
  assert.equal(await page.locator(".app-topbar-title-line > span").innerText(), "Other conversation");
  await page.locator(".session-item-title").getByText("Background generated title", { exact: true }).waitFor();
  assert.deepEqual(errors, []);
  // Restated for the merged preference sync, the same claim. The interface language is an
  // installation preference: the page imports it from the server at startup (GET
  // /api/pi-desk-config/preferences - app/api/pi-desk-config/preferences/route.ts carries
  // `pi-locale` in PERSISTED_KEYS; lib/app-prefs.ts: "durable user preferences have one
  // server-side home; browser storage is only a cache"), so the init-script write to
  // localStorage is overwritten by the server's record before the app paints - the English
  // sentence this check timed out on. The localized context is served its own record through
  // the app's own read path, which is how a phone that chose Chinese arrives, and it leaves the
  // installation's config file (the repo-root pi-desk-conf.json) alone.
  const localized = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: "zh-CN", colorScheme: "dark" });
  await localized.addInitScript(() => localStorage.setItem("pi-locale", "zh-CN"));
  await localized.route("**/api/pi-desk-config/preferences", (route) =>
    route.fulfill({ json: { preferences: { "pi-locale": "zh-CN" } }, headers: { "cache-control": "no-store" } }));
  const narrowPage = await localized.newPage();
  await narrowPage.route(`**/api/sessions/${first}/auto-name`, route =>
    route.fulfill({ status: 500, json: { error: "401: authentication_error" } }));
  await narrowPage.goto(`${origin}/?session=${first}`);
  // Restated for the merged preference sync (the note on the context above): the language is
  // imported into storage by the first load (components/PiDeskPreferencesSync.tsx →
  // applyPersistedAppPreferences) and read from storage at hydration (hooks/useI18n.tsx,
  // readInitialLocale), so the localized sentences are on screen on the load that follows - the
  // two loads every reader gets when the installation's language lands. The claim - the localized
  // failure sentence and its action fit 390×844 - is checked on that load.
  await narrowPage.waitForFunction(() => window.localStorage.getItem("pi-locale") === "zh-CN");
  await narrowPage.reload();
  await narrowPage.getByText("Synthetic Title target message", { exact: true }).waitFor();
  await narrowPage.locator(".app-topbar-more-trigger").click();
  await narrowPage.locator(".app-topbar-more-menu .app-topbar-more-title").click();
  // Restated for the merged notice shelf, the same claim: the localized sentence is the shelf
  // item's message span (`.app-notice-message`), scoped so the item around it - which carries the
  // action label and the count badge too - is not a second strict-mode match.
  await narrowPage.locator(".app-notice-message", { hasText: /当前会话的模型认证失败/ }).first().waitFor();
  const fits = await narrowPage.locator(".app-notice-item").evaluate(element => {
    const bounds = element.getBoundingClientRect();
    return bounds.left >= 0 && bounds.right <= innerWidth && bounds.bottom <= innerHeight;
  });
  assert.ok(fits, "localized error and action must fit on a narrow screen");
  await narrowPage.screenshot({ path: join(artifacts, "authentication-error-zh-narrow.png") });
  await localized.close();
  await writeFile(join(artifacts, "result.json"), JSON.stringify({ passed: true, calls,
    checks: ["visible progress", "no duplicate submission", "persistent authentication error", "Models shortcut",
      "retry replaces error", "success updates header and sidebar", "session-switch isolation"],
    syntheticModelResponses: true, resources: resources || null }, null, 2));
  console.log("PASS: title feedback in real AppShell: progress, auth error, settings, retry, success and session switching");
} catch (error) {
  await page?.screenshot({ path: join(artifacts, "failure.png") }).catch(() => {});
  throw error;
} finally {
  await browser?.close();
  if (server.exitCode === null) {
    const exited = once(server, "exit");
    server.kill();
    await exited;
  }
  await writeFile(join(artifacts, "server.log"), logs.join(""));
  await rm(agent, { recursive: true, force: true });
}
