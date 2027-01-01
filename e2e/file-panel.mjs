import assert from "node:assert/strict";

// overflow-anchor:none keeps the scrollY assertion about state preservation:
// with anchoring on, the text reflowing from a narrow split (~200px on Linux
// fonts) to full width legitimately shifts scrollY (120 → 83 in CI).
export const filePanelFixture = `<!doctype html><html><head><link rel="stylesheet" href="preview.css"></head><body style="margin:20px;min-height:2400px;overflow-anchor:none">
<label>Notes <input id="notes"></label>
<label>Filter <select id="filter"><option>All</option><option>Pending</option></select></label>
<p>HTML preview state must survive layout changes.</p>
<script>window.previewInstance = Math.random();</script></body></html>`;
// Loaded by relative path: proves the static preview is served from the file's
// directory rather than rendered from a detached srcDoc.
export const filePanelStylesheet = "#notes { outline: 3px solid rgb(1, 2, 3); }";

/**
 * Opening a file tab scrolls the panel so the tab is visible (the tab strip calls
 * scrollIntoView and the scrollable `.right-panel-container` follows), and the file
 * header's mode menu closes on a scroll that carries its button away
 * (hooks/useAnchoredMenu `scrollMovesAnchor`). Clicking that button inside the scroll
 * window opens a menu the panel takes away one frame later — the measured flake
 * (mousedown on the trigger, menu mounted, `scroll:right-panel-container`, menu
 * unmounted). Panels are measured and clicked only after their layout repeats across
 * consecutive samples.
 */
export async function settlePanelLayout(page, { sampleMs = 100, stable = 4, maxMs = 5000 } = {}) {
  let last = null;
  let same = 0;
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    const now = await page.evaluate(() => {
      const parts = [];
      for (const el of document.querySelectorAll("#file-panel, .right-panel-container")) {
        const r = el.getBoundingClientRect();
        parts.push(`${Math.round(r.y * 4)}|${Math.round(r.width * 4)}|${el.scrollTop}`);
      }
      const mode = document.querySelector("#file-panel .file-viewer-mode-menu[data-mode]");
      if (mode) parts.push(`m${Math.round(mode.getBoundingClientRect().y * 4)}`);
      return parts.join(";");
    });
    same = now === last ? same + 1 : 0;
    last = now;
    if (same >= stable) return;
    await page.waitForTimeout(sampleMs);
  }
}

export async function checkFilePanel(page, filePath) {
  const hideSidebar = page.getByRole("button", { name: "Hide sidebar", exact: true });
  if (await page.locator("#session-sidebar").evaluate((element) => element.classList.contains("sidebar-open"))) {
    await hideSidebar.click();
  }
  const panel = page.locator("#file-panel");
  // The panel's way in is the topbar's own control at every width (a phone included:
  // the fixed plate it used to have was painted under the topbar and unclickable).
  // The way out on a phone is the strip's own ×, because the panel overlay covers the
  // topbar there.
  const showPanel = page.locator('.app-topbar button[aria-label="Show workspace"]');
  const hidePanel = page.viewportSize().width <= 640
    ? page.locator('#file-panel [aria-label="Hide workspace"]')
    : page.locator('.app-topbar button[aria-label="Hide workspace"]');
  // The strip's own chip exists only while the topbar toggle is unreachable
  // (full-width desktop, and mobile where the floating toggle sits under the
  // panel), so closing from full width has to use it.
  const hidePanelInStrip = page.locator('#file-panel [aria-label="Hide workspace"]');
  await showPanel.click();
  await panel.waitFor({ state: "visible" });
  // The panel opens as a preview surface; the file list starts hidden.
  const showFileList = panel.locator('.file-tree-toggle[aria-label="Show file list"]');
  if (await showFileList.isVisible()) await showFileList.click();
  // The file tree normalizes Windows separators to forward slashes.
  await panel.getByRole("button").and(panel.getByTitle(filePath.replaceAll("\\", "/"), { exact: true })).click();
  await settlePanelLayout(page);
  const iframe = panel.locator("iframe");
  // Desktop browsers intentionally open files in Edit mode. This check exercises
  // the HTML preview, so select it explicitly instead of relying on the shell's
  // host-dependent default (web/touch opens Preview; desktop opens Edit).
  const modeButton = panel.locator(".file-viewer-mode-menu[data-mode]");
  // The file row opens its tab before the read request has returned. While the
  // viewer still has placeholder data it only offers Edit, so the mode button
  // is not rendered yet. Wait for the HTML read to populate the available modes
  // before deciding whether Preview needs to be selected.
  await modeButton.waitFor({ state: "visible" });
  assert.equal(await modeButton.count(), 1, "The file view mode control must be unique");
  if (await modeButton.getAttribute("data-mode") !== "preview") {
    // The trigger opens, never closes, its list (FileViewModeMenu: "the press that
    // shuts the list asks for nothing"), and a panel scroll that carries the button
    // away shuts an open menu one frame after a good click (useAnchoredMenu
    // `scrollMovesAnchor`; the preview's own load scrolls the panel). So click and
    // confirm, and re-click a swallowed open — the gesture a user repeats.
    for (let attempt = 0; attempt < 4; attempt++) {
      if (await modeButton.getAttribute("aria-expanded").catch(() => null) === "true") break;
      await modeButton.click();
      await page.waitForTimeout(200);
    }
    // The menu is portalled to document.body. Wait for the trigger's own state
    // first so a failure distinguishes a click/open-state problem from a menu
    // selector or visibility problem.
    try {
      await modeButton.waitFor({ state: "visible" });
      await page.waitForFunction(() => {
        const trigger = document.querySelector("#file-panel .file-viewer-mode-menu[data-mode]");
        return trigger?.getAttribute("aria-expanded") === "true";
      }, null, { timeout: 5000 });
    } catch (error) {
      const state = await page.evaluate(() => ({
        trigger: (() => {
          const element = document.querySelector("#file-panel .file-viewer-mode-menu[data-mode]");
          return element ? {
            mode: element.getAttribute("data-mode"),
            expanded: element.getAttribute("aria-expanded"),
            connected: element.isConnected,
            rect: element.getBoundingClientRect().toJSON(),
          } : null;
        })(),
        menus: [...document.querySelectorAll('[role="menu"]')].map(element => ({
          label: element.getAttribute("aria-label"),
          className: element.className,
          text: element.textContent?.trim().slice(0, 240),
          rect: element.getBoundingClientRect().toJSON(),
        })),
      }));
      throw new Error(`File view menu did not enter its open state: ${JSON.stringify(state)}; ${error.message}`);
    }
    // The mode picker is a custom portalled menu. Select its visible row by
    // rendered label rather than coupling this interaction to its ARIA role.
    const modeMenu = page.locator('[role="menu"][aria-label="File view mode"]');
    await modeMenu.waitFor({ state: "visible" });
    const previewItem = modeMenu.locator(".app-popover-menu-item").filter({ hasText: /^Preview$/ });
    await previewItem.waitFor({ state: "visible" });
    assert.equal(await previewItem.count(), 1, "The file mode menu must offer Preview exactly once");
    await previewItem.click();
  }
  await iframe.waitFor({ state: "visible" });
  const frame = await (await iframe.elementHandle()).contentFrame();
  await frame.locator("#notes").waitFor();
  // Static preview: local CSS resolves, scripts stay off (sandbox + route CSP).
  assert.equal(await frame.locator("#notes").evaluate((el) => getComputedStyle(el).outlineColor), "rgb(1, 2, 3)");
  assert.equal(await frame.evaluate(() => window.previewInstance), undefined, "The static HTML preview must not run scripts");
  await frame.locator("#notes").fill("Keep this note");
  await frame.locator("#filter").selectOption({ label: "Pending" });
  await frame.evaluate(() => scrollTo(0, 120));
  const instance = await frame.evaluate(() => window.previewInstance);
  const width = () => panel.evaluate(async el => {
    await new Promise(requestAnimationFrame);
    await Promise.all(el.getAnimations().map(animation => animation.finished.catch(() => {})));
    return el.getBoundingClientRect().width;
  });
  const storedWidths = () => page.evaluate(() => [
    localStorage.getItem("pi-sidebar-width"), localStorage.getItem("pi-right-panel-width"),
  ]);
  const toggle = panel.getByRole("button", { name: "Expand panel to full width", exact: true });
  if (page.viewportSize().width <= 640) {
    assert.equal(await toggle.isVisible(), false, "Mobile already uses full width");
  } else {
    // Include a manually resized split in the round trip.
    const separator = page.locator('[data-resize-handle="right-panel"]');
    if (await separator.isVisible()) await separator.press("ArrowLeft");
    const originalWidth = await width();
    const originalStored = await storedWidths();
    // Full width makes the sidebar inert; leaving it restores whatever the
    // sidebar was before. That is inert here too, since this check closed it
    // above and a closed sidebar is kept out of the Tab order.
    const sidebarInert = () => page.locator("#session-sidebar").evaluate(el => el.inert);
    const originalSidebarInert = await sidebarInert();
    // The fork keeps session stats in the topbar's More menu (upstream had a
    // dedicated "Session info" button); the strip's hide-panel chip is gone
    // too — the topbar's panel toggle owns closing at every width.
    const moreTrigger = page.getByRole("button", { name: "More session actions", exact: true });
    const statsItem = page.locator(".app-topbar-more-menu .app-topbar-more-item").last();
    const sessionPopover = page.locator(".session-info-popover");
    const openSessionInfo = async () => {
      await moreTrigger.click();
      await statsItem.click();
      await sessionPopover.waitFor();
    };
    for (let i = 0; i < 2; i++) {
      await openSessionInfo();
      await toggle.click();
      // The dismissal is real (`rightPanelFullWidth` clears the top panel), but the
      // card plays its pop-close curve and stays in the DOM while it fades
      // (useShownWhileClosing). Counting it in the click's own frame races that curve;
      // the check is that the menu is gone once the dismissal lands.
      await page.waitForFunction(() => !document.querySelector(".session-info-popover"), null, { timeout: 5000 });
      assert.equal(await sessionPopover.count(), 0, "Full-width mode dismisses inert top-bar menus");
      assert.equal(await panel.getByRole("button", { name: "Restore panel width", exact: true }).getAttribute("aria-pressed"), "true");
      assert.equal(Math.round(await width()), page.viewportSize().width);
      assert.equal(await sidebarInert(), true);
      assert.equal(await frame.evaluate(() => window.previewInstance), instance);
      assert.equal(await frame.evaluate(() => scrollY), 120);
      assert.equal(await frame.locator("#notes").inputValue(), "Keep this note");
      assert.equal(await frame.locator("#filter").inputValue(), "Pending");
      await panel.getByRole("button", { name: "Restore panel width", exact: true }).press("Enter");
      assert.equal(await width(), originalWidth);
      assert.deepEqual(await storedWidths(), originalStored);
      assert.equal(await sidebarInert(), originalSidebarInert);
    }
    await toggle.click();
    await hidePanelInStrip.click();
    await showPanel.click();
    assert.equal(await toggle.getAttribute("aria-pressed"), "false", "Reopening returns to the split layout");
    assert.equal(await width(), originalWidth);
    // `previewEnabled={rightPanelOpen}` (33b43c5b1): the preview stops while the panel is
    // hidden and restarts when the panel returns, so the iframe is a new document and the
    // old frame handle detaches by design - the typed note and scroll belong to the document
    // that is gone. What the reopened panel owes: the preview runs again as the same static
    // file - served document, its relative CSS, scripts off (`previewInstance` undefined),
    // and this device's fresh instance of it.
    const reopened = panel.locator("iframe:not([srcdoc])");
    await reopened.waitFor({ state: "visible" });
    const reopenedFrame = await (await reopened.elementHandle()).contentFrame();
    await reopenedFrame.locator("#notes").waitFor();
    assert.equal(await reopenedFrame.locator("#notes").evaluate((el) => getComputedStyle(el).outlineColor), "rgb(1, 2, 3)",
      "the reopened preview is served from the file's directory, relative CSS and all");
    assert.equal(await reopenedFrame.locator("#notes").inputValue(), "",
      "the reopened preview is a fresh document: the old frame's typed note is gone with it");
    assert.equal(await reopenedFrame.evaluate(() => window.previewInstance), undefined,
      "the reopened static preview keeps scripts off, as the closed panel's did");
  }
  // Opting into scripts swaps to an isolated srcDoc sandbox where they run.
  const runScripts = panel.getByRole("button", { name: "Run scripts", exact: true });
  await runScripts.click();
  assert.equal(await runScripts.getAttribute("aria-pressed"), "true");
  const scriptedFrame = await (await panel.locator("iframe[srcdoc]").elementHandle()).contentFrame();
  await scriptedFrame.waitForFunction(() => typeof window.previewInstance === "number");
  await runScripts.click();
  await panel.locator("iframe:not([srcdoc])").waitFor();
  await hidePanel.click();
  console.log(`PASS: file panel width and preview state at ${page.viewportSize().width}px`);
}
