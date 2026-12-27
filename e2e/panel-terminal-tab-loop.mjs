import assert from "node:assert/strict";

/**
 * A restored terminal tab is a shell, not a document.
 *
 * The panel keeps its record in localStorage (`pi-web:panel-workspace-v1`,
 * lib/panel-workspace.ts), so opening the app after a session with a shell restores
 * the shell tab and shows the panel. The shell's tab record carries a `filePath` —
 * the folder it runs in — and the panel's content renderer once asked only
 * "does this tab have a path?". It mounted a text viewer for a *directory*, and the
 * viewer's dirty report named a tab id the shell has no file tab for. The shell answered
 * a report for an unknown tab with a brand new tab array (a `map` is a new array), the
 * array rendered the shell, the render handed the viewer a fresh report callback, the
 * effect fired again — React's "Maximum update depth exceeded", one cycle per frame,
 * with the Git panel's reads caught in the same flush.
 *
 * The check is the load itself: seed the record, open the app, and count the loop.
 * Seeding it is also the isolation: the checks that run before this one on the same
 * page leave file tabs, a Git view, and their own shells in the record, and a restore
 * built from that mixture leaves this check's shell tab hidden behind an active file
 * tab - a restored tab the strip shows unselected is not what the loop measures.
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
  // The isolation is a clean panel record (open, this folder, no tabs), so the load
  // restores exactly what this check put in it - the checks that ran before this one
  // on the same page leave file tabs, a Git view, and their own shells in the record,
  // and a restore built from that mixture leaves this check's shell tab hidden behind
  // an active file tab. The shell itself is opened through the panel, so its tab's id
  // is a PTY the running server owns: a restored tab probes its id before showing a
  // shell (components/TerminalPanel.tsx), and an invented id answers 404 - the app's
  // designed "the shell is gone, Restart?" path, which this check must not confuse
  // with a real page error.
  // Seeded once per tab: the reload below must land on the record the app wrote
  // (with the live shell), not on this one (`page.removeInitScript` is not in this
  // Playwright, so the init script gates itself on a sessionStorage marker).
  await page.addInitScript((seededCwd) => {
    if (window.sessionStorage.getItem("pi-web-e2e-panel-terminal-seeded")) return;
    window.sessionStorage.setItem("pi-web-e2e-panel-terminal-seeded", "1");
    window.localStorage.setItem("pi-web:panel-workspace-v1", JSON.stringify({
      open: true,
      expanded: false,
      cwd: seededCwd,
      gitCwd: seededCwd,
      fileTreeOpen: true,
      gitOpen: false,
      activeTabId: null,
      tabOrder: [],
      fileTabs: [],
      documentTabs: [],
      terminalTabs: [],
    }));
  }, cwd);
  await page.goto(`${base}/?cwd=${encodeURIComponent(cwd)}`, { waitUntil: "domcontentloaded" });

  const folder = cwd.split("/").filter(Boolean).pop() ?? cwd;
  // A panel showing only its file list has no tab strip `+`; one tab turns the strip
  // on (AppShell's `Open` menu button, components/TabBar.tsx), and its menu is where
  // "Open Terminal" lives. So: open one file from the list, then the shell. The
  // shell's tab becomes the strip's active tab, the record persists it, and the
  // reload below restores the load this check measures.
  const previewRow = page.locator(".file-tree-panel .file-tree-row", { hasText: "preview.html" }).first();
  await previewRow.waitFor({ timeout: 30_000 });
  await previewRow.click();
  const openMenu = page.locator('#file-panel .right-panel-tab-strip button[aria-label="Open"]').first();
  await openMenu.waitFor({ timeout: 30_000 });
  await openMenu.click();
  await page.getByRole("menuitem", { name: "Open Terminal" }).click();
  const shellTab = page.locator('.file-tab[role="tab"][aria-selected="true"]')
    .filter({ has: page.locator(".file-tab-label", { hasText: folder }) })
    .first();
  await shellTab.waitFor({ timeout: 15_000 });

  // The load that restores: the panel's own record now carries the live shell, the way
  // a returning user's does, and the strip restores it as the active tab. The restore
  // probes the shell's id (GET /api/terminal/<id>) before showing it, and the POST
  // that creates the PTY must have landed first - reloading mid-POST aborts it and
  // the probe answers 404, which is a console error this check's page owns.
  await page.waitForFunction(async () => {
    const record = JSON.parse(window.localStorage.getItem("pi-web:panel-workspace-v1") || "{}");
    const terminal = (record.terminalTabs || []).find((tab) => tab.id === record.activeTabId);
    if (!terminal) return false;
    const response = await fetch(`/api/terminal/${encodeURIComponent(terminal.id)}`);
    return response.ok;
  }, null, { timeout: 30_000 });
  await page.reload({ waitUntil: "domcontentloaded" });
  await shellTab.waitFor({ timeout: 15_000 });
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
