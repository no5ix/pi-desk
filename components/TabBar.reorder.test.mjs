import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = async (file) => (await readFile(new URL(file, import.meta.url), "utf8")).replace(/\r\n/g, "\n");

test("right-panel tabs drag into a new order that new tabs append to (A2)", async () => {
  const bar = await read("./TabBar.tsx");
  // A pinned row is not a tab to drag: the Git view's row is appended by the app each
  // time the view opens, so an order that moved it is an order the app overwrites.
  assert.match(bar, /draggable=\{Boolean\(onReorderTab\) && !isPinned\}/);
  assert.match(bar, /onReorderTab\?\.\(draggedId\.current, tab\.id, event\.clientX >= rect\.left \+ rect\.width \/ 2\);/);
  // The close button does not start a tab drag.
  assert.match(bar, /className="file-tab-close"\s*draggable=\{false\}\s*onDragStart=\{\(event\) => event\.stopPropagation\(\)\}/);
  const shell = await read("./AppShell.tsx");
  assert.match(shell, /orderPanelTabs\(\[\.\.\.fileTabs, /);
  // The drop is refused on both ends — a pinned source and a pinned slot — and the
  // pinned set is handed to the mover, which returns the same array for a pinned pair.
  assert.match(shell, /if \(isPinnedPanelTabId\(source, pinnedPanelTabIds\) \|\| isPinnedPanelTabId\(target, pinnedPanelTabIds\)\) return;/,
    "a pinned row is neither dragged nor landed on");
  assert.match(shell, /setPanelTabOrder\(movePanelTab\(panelTabs\.map\(\(tab\) => tab\.id\), source, target, after, pinnedPanelTabIds\)\)/);
  // A closed tab leaves the order.
  assert.match(shell, /order\.filter\(\(id\) => open\.has\(id\)\)/);
});
