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

test("a record says whether the reader chose the view, and a legacy record is not a choice", async () => {
  const { readPanelWorkspace } = await loadSubject();

  const picked = readPanelWorkspace(JSON.stringify(record({
    fileTabs: [{ filePath: "/repo/app/a.ts", label: "a.ts", displayMode: "preview", displayModePicked: true }],
  })));
  assert.equal(picked?.fileTabs[0].displayModePicked, true,
    "a view the reader chose with the File Mode button comes back as a choice");

  const reported = readPanelWorkspace(JSON.stringify(record({
    fileTabs: [{ filePath: "/repo/app/a.ts", label: "a.ts", displayMode: "preview" }],
  })));
  assert.equal(reported?.fileTabs[0].displayModePicked, false,
    "a view the viewer only reported is not a choice, so a moved default reaches the tab");

  // The gate reaches the stored record: a record naming a view the app switched off is not
  // a view a reload may reopen. The tab restores with **no** view of its own, so the shell's
  // default answers when it opens — the way a record with no mode already reads.
  const readView = readPanelWorkspace(JSON.stringify(record({
    fileTabs: [{ filePath: "/repo/app/a.ts", label: "a.ts", displayMode: "source", displayModePicked: true, initialDisplayMode: "source" }],
  })));
  assert.equal(readView?.fileTabs[0].displayMode, undefined,
    "the switched-off read view is never restored from storage");
  assert.equal(readView?.fileTabs[0].initialDisplayMode, undefined,
    "and not through the open hint either");
  assert.equal(readView?.fileTabs[0].displayModePicked, undefined,
    "no view, so no claim about who chose it");

  const obsoleteHint = readPanelWorkspace(JSON.stringify(record({
    fileTabs: [{ filePath: "/repo/app/a.ts", label: "a.ts", displayMode: "edit", displayModePicked: false, initialDisplayMode: "source" }],
  })));
  assert.equal(obsoleteHint?.fileTabs[0].displayMode, "edit",
    "an obsolete open hint must not hide a supported viewer mode");
  assert.equal(obsoleteHint?.fileTabs[0].displayModePicked, false,
    "the fallback mode must not inherit the obsolete hint's choice status");

  const openedIn = readPanelWorkspace(JSON.stringify(record({
    fileTabs: [{ filePath: "/repo/app/a.ts", label: "a.ts", initialDisplayMode: "diff" }],
  })));
  assert.equal(openedIn?.fileTabs[0].displayMode, "diff", "the record that names the view the file opened in still reads");
  assert.equal(openedIn?.fileTabs[0].displayModePicked, true,
    "a caller that opened the file in a view named a view, which is a choice");

  const junk = readPanelWorkspace(JSON.stringify(record({
    fileTabs: [{ filePath: "/repo/app/a.ts", label: "a.ts", displayMode: "edit", displayModePicked: "yes" }],
  })));
  assert.equal(junk?.fileTabs[0].displayModePicked, false, "a value that is not a boolean is not a choice");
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

// ── the documents the disk does not know ─────────────────────────────────────
//
// A file tab is a pointer: the record names a path and the reopened tab reads the
// bytes back. A scratch buffer and a file the browser picked have no bytes on disk,
// so the record is the only place they exist — and a record that skipped them threw
// the reader's draft away at the refresh.

test("a pathless document is recorded with its text, and comes back", async () => {
  const { readPanelWorkspace } = await loadSubject();
  const workspace = readPanelWorkspace(JSON.stringify(record({
    documentTabs: [
      { id: "untitled:1", label: "Untitled-1", text: "a draft, in progress", persistence: "scratch" },
      { id: "untitled:7", label: "notes.txt", text: "bytes the browser handed over", persistence: "browser-file-readonly" },
    ],
    tabOrder: ["untitled:1", "untitled:7"],
    activeTabId: "untitled:7",
  })));
  assert.ok(workspace, "a record with documents reads");
  assert.deepEqual(workspace.documentTabs.map((tab) => tab.label), ["Untitled-1", "notes.txt"]);
  assert.equal(workspace.documentTabs[0].text, "a draft, in progress", "the text is the record's job");
  assert.equal(workspace.documentTabs[1].persistence, "browser-file-readonly", "and so is what a Save may promise");
  assert.equal(workspace.activeTabId, "untitled:7", "the document the reader was on is the tab that reopens");
  assert.deepEqual(workspace.tabOrder, ["untitled:1", "untitled:7"], "the strip's order keeps the documents");
});

test("a record with no documents is the old record, and reads as an empty list", async () => {
  const { readPanelWorkspace } = await loadSubject();
  const workspace = readPanelWorkspace(JSON.stringify(record()));
  assert.deepEqual(workspace.documentTabs, [], "an older build wrote no such field; nothing is invented");
});

test("a document record cannot claim a file, a path, or somebody else's tab", async () => {
  const { readPanelWorkspace } = await loadSubject();
  const workspace = readPanelWorkspace(JSON.stringify(record({
    documentTabs: [
      // A workspace file belongs to `fileTabs`: the disk owns its bytes, and a tab
      // whose text came from a record instead of a read is the empty editor the
      // compare and the diff would then argue about.
      { id: "untitled:1", label: "a.ts", text: "stale bytes", persistence: "workspace-file" },
      // An id the shell cannot rebuild is a tab no control can close.
      { id: "file:/repo/app/a.ts", label: "a.ts", text: "not a document", persistence: "scratch" },
      { id: "agent:session-1", label: "a side chat", text: "not a document", persistence: "scratch" },
      // A missing piece: no label, no text, no kind.
      { id: "untitled:2", text: "no label", persistence: "scratch" },
      { id: "untitled:3", label: "no text", persistence: "scratch" },
      { id: "untitled:4", label: "no kind", text: "x" },
      // The one that is whole.
      { id: "untitled:5", label: "draft.md", text: "kept", persistence: "scratch" },
    ],
  })));
  assert.deepEqual(workspace.documentTabs.map((tab) => tab.id), ["untitled:5"], "only the whole pathless document survives");
});

test("the record's text is capped, and the cap keeps the rest of the panel", async () => {
  const { readPanelWorkspace, MAX_PANEL_DOCUMENT_TABS, MAX_PANEL_DOCUMENT_TEXT } = await loadSubject();
  const huge = "x".repeat(MAX_PANEL_DOCUMENT_TEXT * 4);
  const tabs = Array.from({ length: MAX_PANEL_DOCUMENT_TABS + 6 }, (_, index) => ({
    id: `untitled:${index + 1}`,
    label: `Untitled-${index + 1}`,
    text: huge,
    persistence: "scratch",
  }));
  const workspace = readPanelWorkspace(JSON.stringify(record({ documentTabs: tabs })));
  assert.ok(workspace.documentTabs.length <= MAX_PANEL_DOCUMENT_TABS, "the number of drafts is capped");
  for (const tab of workspace.documentTabs) {
    assert.ok(tab.text.length <= MAX_PANEL_DOCUMENT_TEXT, `${tab.id} keeps its cap`);
  }
  assert.ok(workspace.fileTabs.length === 1, "the file tabs of the same record survive a fat draft");
});

test("an active tab naming a document the record dropped is not restored", async () => {
  const { readPanelWorkspace, panelActiveTabId } = await loadSubject();
  const workspace = readPanelWorkspace(JSON.stringify(record({
    documentTabs: [{ id: "untitled:9", label: "gone", text: "stale kind", persistence: "workspace-file" }],
    activeTabId: "untitled:9",
  })));
  assert.equal(workspace.documentTabs.length, 0, "the record refused it");
  assert.equal(panelActiveTabId(workspace), "file:/repo/app/a.ts", "the panel opens on the file it can really show");
});

test("the draft the reader was writing is the tab the panel reopens on", async () => {
  const { readPanelWorkspace, panelActiveTabId } = await loadSubject();
  const workspace = readPanelWorkspace(JSON.stringify(record({
    documentTabs: [{ id: "untitled:2", label: "Untitled-2", text: "in progress", persistence: "scratch" }],
    activeTabId: "untitled:2",
  })));
  assert.equal(panelActiveTabId(workspace), "untitled:2");
  // No active tab recorded at all: a draft beats a shell, because the reader was in
  // the draft, and a shell reopens as a shell with no process.
  const bare = readPanelWorkspace(JSON.stringify(record({
    documentTabs: [{ id: "untitled:3", label: "Untitled-3", text: "in progress", persistence: "scratch" }],
    activeTabId: null,
    fileTabs: [],
    terminalTabs: [{ id: "a".repeat(32), cwd: "/repo/app" }],
  })));
  assert.equal(panelActiveTabId(bare), "untitled:3");
});

test("the Git view's folder is recorded beside the file list's, not under it", async () => {
  const { readPanelWorkspace } = await loadSubject();
  const workspace = readPanelWorkspace(JSON.stringify(record({
    cwd: "/repo/app",
    gitCwd: "/wt/topic",
  })));
  // Two views the reader switches on their own: the tree shows `/repo/app` while the
  // Git view reads the `/wt/topic` worktree. One shared folder made the file list's
  // project pick switch the checkout under the reader's branch list.
  assert.equal(workspace.cwd, "/repo/app", "the file list's folder is its own");
  assert.equal(workspace.gitCwd, "/wt/topic", "the Git view's folder is its own");
  // A record written before the two were split names one folder: the Git view starts
  // there, so the upgrade opens a panel on nothing.
  const legacy = readPanelWorkspace(JSON.stringify(record()));
  assert.equal(legacy.gitCwd, null, "an older record carries no Git folder");
  // A relative path names nothing, and a Git folder is a path the panel will read.
  const relative = readPanelWorkspace(JSON.stringify(record({ gitCwd: "wt/topic" })));
  assert.equal(relative.gitCwd, null, "a relative Git folder is refused, as the file list's is");
});

test("the record carries the Git view's page, so the repository switch lands where the reader left", async () => {
  const { readPanelWorkspace, EMPTY_PANEL_WORKSPACE } = await loadSubject();
  assert.equal(EMPTY_PANEL_WORKSPACE.gitTab, "branches", "the fresh panel starts on the branch tree, as it always did");
  // The picker remounts the view to read the new repository. A reader on the commit
  // workflow who switches worktrees was sent to the branch tree by that remount; the
  // page is the panel's, so it rides the record beside the view's folder.
  const commit = readPanelWorkspace(JSON.stringify(record({ gitOpen: true, gitCwd: "/wt/topic", gitTab: "commit" })));
  assert.equal(commit?.gitTab, "commit", "the Commit page survives the reload");
  const log = readPanelWorkspace(JSON.stringify(record({ gitOpen: true, gitTab: "log" })));
  assert.equal(log?.gitTab, "log", "the commits log page survives too");
  const branches = readPanelWorkspace(JSON.stringify(record({ gitOpen: true, gitTab: "branches" })));
  assert.equal(branches?.gitTab, "branches", "and so does the branch tree");
  const junk = readPanelWorkspace(JSON.stringify(record({ gitOpen: true, gitTab: "settings" })));
  assert.equal(junk?.gitTab, "branches", "a page the record does not know falls back, never trusted");
  const legacy = readPanelWorkspace(JSON.stringify(record({ gitOpen: true })));
  assert.equal(legacy?.gitTab, "branches", "a record from before the field opens on the page the panel has always started on");
});
