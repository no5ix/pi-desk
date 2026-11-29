import assert from "node:assert/strict";
import test from "node:test";

const loadSubject = () => import("./panel-workspace.ts");

function record(overrides = {}) {
  return {
    open: true,
    expanded: false,
    cwd: "/repo/app",
    fileTreeOpen: true,
    gitOpen: false,
    tabOrder: ["file:/repo/app/a.ts"],
    fileTabs: [{ filePath: "/repo/app/a.ts", label: "a.ts", displayMode: "edit" }],
    terminalTabs: [],
    groups: [{ id: "g1", tabIds: ["file:/repo/app/a.ts"] }],
    activeGroupId: "g1",
    splitRatio: 0.5,
    activeTabId: "file:/repo/app/a.ts",
    ...overrides,
  };
}

test("the panel's record carries the reader's own viewer switches", async () => {
  const { readPanelWorkspace, panelFileTabId, panelActiveTabId } = await loadSubject();
  const workspace = readPanelWorkspace(JSON.stringify(record({
    fileTabs: [{
      filePath: "/repo/app/a.ts",
      label: "a.ts",
      displayMode: "edit",
      wrapLines: true,
      scrollTop: 1200,
      scrollLeft: 40,
    }],
  })));
  assert.ok(workspace, "a well-formed record reads");
  const [tab] = workspace.fileTabs;
  assert.equal(panelFileTabId(tab), "file:/repo/app/a.ts", "the strip's id is the path, as the live tab's is");
  // A reload reads this record. Word wrap is the reader's switch, and the editor
  // reopening with the wrap off under them was the bug: the choice has to be here.
  assert.equal(tab.wrapLines, true, "word wrap survives the reload");
  assert.equal(tab.scrollTop, 1200, "and so does where the reader had scrolled");
  assert.equal(tab.scrollLeft, 40);
  assert.equal(panelActiveTabId(workspace), "file:/repo/app/a.ts", "the active tab is the reader's, not the panel's first row");
});

test("a record with no switch written is the file's own default, never \"off\"", async () => {
  const { readPanelWorkspace } = await loadSubject();
  const workspace = readPanelWorkspace(JSON.stringify(record()));
  const [tab] = workspace.fileTabs;
  // The viewer decides the default from the file (prose wraps, code does not). A
  // record that answered `false` here is what turned a wrapped Markdown file back
  // into unwrapped code on the next load.
  assert.equal(tab.wrapLines, undefined, "absent means the file's default decides");
  assert.equal(tab.scrollTop, undefined);
});

test("a switch that is not the right type is dropped, not trusted", async () => {
  const { readPanelWorkspace } = await loadSubject();
  const workspace = readPanelWorkspace(JSON.stringify(record({
    fileTabs: [{
      filePath: "/repo/app/a.ts",
      label: "a.ts",
      wrapLines: "yes",
      scrollTop: -5,
      scrollLeft: Number.NaN,
    }],
  })));
  const [tab] = workspace.fileTabs;
  assert.equal(tab.wrapLines, undefined);
  assert.equal(tab.scrollTop, undefined);
  assert.equal(tab.scrollLeft, undefined);
});

test("a record of nothing is no record", async () => {
  const { readPanelWorkspace } = await loadSubject();
  assert.equal(readPanelWorkspace(null), null);
  assert.equal(readPanelWorkspace("not json"), null);
  assert.equal(readPanelWorkspace("[]"), null);
});
