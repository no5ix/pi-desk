import assert from "node:assert/strict";

/**
 * A restored terminal tab is a shell, not a document.
 *
 * The panel keeps its terminals in sessionStorage, so opening the app after a session
 * with a shell restores one and shows the panel. The shell's tab record carries a
 * `filePath` — the folder it runs in — and the panel's content renderer once asked only
 * "does this tab have a path?". It mounted a text viewer for a *directory*, and the
 * viewer's dirty report named a tab id the shell has no file tab for. The shell answered
 * a report for an unknown tab with a brand new tab array (a `map` is a new array), the
 * array rendered the shell, the render handed the viewer a fresh report callback, the
 * effect fired again — React's "Maximum update depth exceeded", one cycle per frame,
 * with the Git panel's reads caught in the same flush.
 *
 * The check is the load itself: seed the storage, open the app, and count the loop.
 */
export const TERMINAL_TAB_ID = "a".repeat(32);

export function restoredTerminalTabs(cwd) {
  return JSON.stringify({
    tabs: [{ id: TERMINAL_TAB_ID, cwd }],
    activeId: TERMINAL_TAB_ID,
    open: true,
  });
}

export async function checkPanelTerminalTabLoop(page, { base, cwd, label = "panel" }) {
  const loops = [];
  const onConsole = (event) => {
    if (event.type() === "error" && event.text().includes("Maximum update depth exceeded")) loops.push(event.text());
  };
  page.on("console", onConsole);
  // Every load in this check restores the same shell, the way a returning user's does.
  await page.addInitScript((payload) => {
    window.sessionStorage.setItem("pi-web:terminal-tabs", payload);
  }, restoredTerminalTabs(cwd));
  await page.goto(`${base}/?cwd=${encodeURIComponent(cwd)}`, { waitUntil: "domcontentloaded" });

  const folder = cwd.split("/").filter(Boolean).pop() ?? cwd;
  const activeShellTab = page.locator('.file-tab[role="tab"][aria-selected="true"]')
    .filter({ has: page.locator(".file-tab-label", { hasText: folder }) })
    .first();
  await activeShellTab.waitFor({ timeout: 15_000 });
  // Long enough for several hundred frames: the loop fired once per render, so a page
  // that is calm here stays calm.
  await page.waitForTimeout(4_000);

  // The column shows no editor for the shell, and the terminal itself is mounted below.
  const viewers = await page.locator(".file-viewer-shell").count().catch(() => 0);
  const editors = await page.locator(".monaco-editor, .code-editor").count().catch(() => 0);
  page.off("console", onConsole);

  assert.deepEqual(loops, [],
    `${label}: restoring a terminal tab runs no render loop (${loops.length} "Maximum update depth exceeded" in the console)`);
  assert.equal(viewers, 0,
    `${label}: a terminal tab is not shown as a text viewer of its folder`);
  assert.equal(editors, 0, `${label}: and no editor is mounted for the folder`);
  console.log(`PASS: ${label}: a restored terminal tab opens a shell, and no editor for the folder`);
}
