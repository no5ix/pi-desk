import assert from "node:assert/strict";

/**
 * The panel's editor gets a box with a width in it.
 *
 * A markdown file in a panel that also shows the file tree is the narrow case: the
 * tree takes its column, the outline (`file-toc`) takes 268px, and the document's
 * column is what is left. When the panel's narrow test was answered by a measurement
 * that had not happened yet — the dev server's first mount, where the panel body's
 * ResizeObserver is disconnected by the ref's cleanup and re-attached a frame later —
 * the tree kept its 300px in a 538px panel, the outline took the remaining 240px, and
 * Monaco was mounted 0 wide. Every character then lands on a line of its own and the
 * file reads as empty, in an editor that never re-lays out because its box never
 * changes size again.
 *
 * So the check is the box, not the text: the document's column and the Monaco host
 * both have a usable width, with the tree shown and the outline open.
 *
 * @param {import("playwright").Page} page
 * @param {string} markdownFile Absolute path to a markdown file in the project.
 */
export async function checkEditorLayout(page, markdownFile) {
  const panel = page.locator("#file-panel");
  const label = "editor layout";

  const openPanel = async () => {
    if (await panel.evaluate((el) => !el.classList.contains("right-panel-closed"))) return;
    await page.locator('.app-topbar button[aria-label="Show workspace"]').click();
    await page.waitForFunction(() => !document.querySelector("#file-panel")?.classList.contains("right-panel-closed"));
    await page.waitForTimeout(300);
  };
  await openPanel();

  // The tree beside the document: the case that ate the document's width.
  const treeToggle = panel.getByRole("button", { name: "Show file list", exact: true });
  if (await treeToggle.count()) {
    const shown = await panel.locator(".right-panel-file-tree").isVisible().catch(() => false);
    if (!shown) await treeToggle.click();
    await page.waitForTimeout(300);
  }

  await panel.getByRole("button").and(panel.getByTitle(markdownFile.replaceAll("\\", "/"), { exact: true })).first().click();
  const editorHost = panel.locator(".code-editor-monaco");
  await panel.locator(".file-viewer-mode-button", { hasText: "Edit" }).click();
  await editorHost.waitFor({ state: "visible", timeout: 30000 });
  await page.waitForTimeout(600);

  const boxes = await panel.evaluate(() => {
    const box = (selector) => {
      const el = document.querySelector(selector);
      const r = el?.getBoundingClientRect();
      return r ? { w: Math.round(r.width), h: Math.round(r.height) } : null;
    };
    return {
      panel: box("#file-panel"),
      row: box("#file-panel .file-viewer-body"),
      document: box("#file-panel .file-viewer-content"),
      outline: box("#file-panel .file-toc"),
      strip: box("#file-panel .file-viewer-mode-switch"),
      editor: box(".code-editor-monaco"),
      monaco: box(".monaco-editor"),
    };
  });
  console.log(`${label}: boxes ${JSON.stringify(boxes)}`);

  // The outline is a guest: it takes its width when the row can pay, and never more than 45%
  // of it. Its floor is the header's mode strip (`Source / Preview / Diff / Edit`, measured in
  // components/FileViewer.tsx) and the cap is raised to that floor, so the binding limit is the
  // larger of the two — a cap under the minimum is not a minimum.
  if (boxes.outline && boxes.outline.w > 0) {
    const cap = Math.max(Math.round(boxes.row.w * 0.45) + 1, boxes.strip?.w ?? 0);
    assert.ok(
      boxes.outline.w <= cap,
      `${label}: the outline leaves the document its row: outline ${boxes.outline.w}px of a ${boxes.row.w}px row, strip ${boxes.strip?.w ?? 0}px`,
    );
  }
  // A document column thinner than a line of prose, or a Monaco box that thin, is the
  // bug: an editor mounted in the crumbs lays out one character per line, and the file
  // reads as empty.
  assert.ok(boxes.document.w >= 120, `${label}: the document's column has room: ${boxes.document.w}px`);
  assert.ok(boxes.editor.w >= 120, `${label}: the editor box has room: ${boxes.editor.w}px`);
  assert.ok(boxes.monaco.w >= 100, `${label}: Monaco fills that box: ${boxes.monaco.w}px`);

  // The text, in one piece. A 0-width layout puts every character on its own line, so
  // the file's own words have to read as words and the line count stays near the file's.
  const view = await panel.locator(".monaco-editor .view-lines").evaluate((el) => el.innerText);
  const viewLines = view.split("\n").length;
  console.log(`${label}: view lines ${viewLines}`);
  assert.ok(view.includes("Layout notes"), `${label}: the file's words read as words:\n${view.slice(0, 160)}`);
  assert.ok(view.includes("LAYOUT_MARKER_line"), `${label}: a whole word stays whole:\n${view.slice(0, 160)}`);
  assert.ok(viewLines <= 24, `${label}: the editor lays out the file's lines, not one character each: ${viewLines}`);

  console.log(`PASS: ${label}`);
}
