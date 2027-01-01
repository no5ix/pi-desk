import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const appShellSource = (await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");

test("exposes an accessible project-tree resize separator", () => {
  assert.match(appShellSource, /data-resize-handle="file-tree"/);
  assert.match(appShellSource, /aria-controls="file-tree-panel"/);
  assert.match(appShellSource, /storageKey: "pi-file-tree-width"/);
});

test("reclamps the project tree when the available file panel changes", () => {
  assert.match(appShellSource, /const getFileTreeMaxWidth = useCallback/);
  assert.match(appShellSource, /window\.innerWidth < MOBILE_MAX_WIDTH/);
  assert.match(appShellSource, /reclampFileTreeWidth\(\)/);
  assert.match(appShellSource, /rightPanelWidth\]\);/);
});

test("the tree sits on the panel's left and grows rightward", () => {
  assert.match(appShellSource, /growthDirection: "right",\n\s*maxWidth: FILE_TREE_MAX_WIDTH/);
});

test("a narrow panel collapses the tree only while something is viewed", () => {
  // Visibility is the derived flag, never the bare preference, or a narrow panel
  // squeezes the viewer until its toolbar clips. The column is hidden by the `hidden`
  // attribute and not unmounted: the tree keeps its listing between the toggles
  // (components/panel-keepalive.test.mjs).
  assert.match(appShellSource, /\{panelFolder && \(/);
  assert.match(appShellSource, /className="file-tree-panel",?[\s\S]{0,160}?hidden=\{fileTreeFoldPhase === "closed"\}/);
  assert.match(appShellSource, /data-resize-handle="file-tree"\s*hidden=\{fileTreeFoldPhase === "closed"\}|hidden=\{fileTreeFoldPhase === "closed"\}[\s\S]{0,200}?data-resize-handle="file-tree"/);
  assert.doesNotMatch(appShellSource, /\{panelCwd && fileTreeOpen && \(/);
  assert.match(appShellSource, /const fileTreeAutoCollapsed = fileTreeNarrow && panelHasViewer && !fileTreeNarrowOverride;/);
  assert.match(appShellSource, /ref=\{panelBodyRef\} className="right-panel-body"/);
});
