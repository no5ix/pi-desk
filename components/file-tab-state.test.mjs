import assert from "node:assert/strict";
import test from "node:test";

import { openFileTab, saveFileViewerState, setTabDraft, setTabDirty } from "./file-tab-state.ts";

const tabA = {
  id: "file:/repo/a.ts",
  label: "a.ts",
  filePath: "/repo/a.ts",
  viewerRevision: 0,
  viewerState: {
    displayMode: "edit",
    wrapLines: true,
    scrollTop: 240,
    scrollLeft: 16,
  },
};

const tabB = {
  id: "file:/repo/b.ts",
  label: "b.ts",
  filePath: "/repo/b.ts",
  viewerRevision: 0,
};

const openA = {
  fileName: "a.ts",
  filePath: "/repo/a.ts",
  tabId: "file:/repo/a.ts",
};

test("saving viewer state updates only the matching revision", () => {
  const tabs = [tabA, tabB];
  const nextState = { ...tabA.viewerState, scrollTop: 480 };
  const saved = saveFileViewerState(tabs, tabA.id, 0, nextState);

  assert.notStrictEqual(saved, tabs);
  assert.deepEqual(saved[0].viewerState, nextState);
  assert.strictEqual(saved[1], tabB);

  const stale = saveFileViewerState(saved, tabA.id, 9, tabA.viewerState);
  assert.strictEqual(stale, saved);
});

test("opening an existing tab normally preserves its state and revision", () => {
  const tabs = [tabA, tabB];
  assert.strictEqual(openFileTab(tabs, openA), tabs);
});

test("changing the source session remounts the viewer without losing its state", () => {
  const [next] = openFileTab([tabA], { ...openA, sourceSessionId: "session-2" });
  assert.equal(next.sourceSessionId, "session-2");
  assert.equal(next.viewerRevision, 1);
  assert.strictEqual(next.viewerState, tabA.viewerState);
});

test("opening from the same source session preserves the viewer revision", () => {
  const tab = { ...tabA, sourceSessionId: "session-1" };
  const tabs = [tab];
  assert.strictEqual(
    openFileTab(tabs, { ...openA, sourceSessionId: "session-1" }),
    tabs,
  );
});

test("changing source while forcing diff increments the revision once", () => {
  const [next] = openFileTab([tabA], {
    ...openA,
    sourceSessionId: "session-2",
    modeHint: "diff",
  });
  assert.equal(next.sourceSessionId, "session-2");
  assert.equal(next.viewerRevision, 1);
  assert.equal(next.viewerState.displayMode, "diff");
});

test("every explicit diff activation resets the mode and increments the revision", () => {
  const first = openFileTab([tabA, tabB], { ...openA, modeHint: "diff" });
  assert.equal(first[0].viewerRevision, 1);
  assert.deepEqual(first[0].viewerState, {
    displayMode: "diff",
    displayModePicked: true,
    wrapLines: true,
    scrollTop: 0,
    scrollLeft: 0,
    // The outline is the reader's column, not the mode's: the diff tab inherits the
    // choice the tab had, and a tab that never opened the outline gets a closed one.
    tocOpen: false,
  });

  const returnedTabs = saveFileViewerState(first, tabA.id, 1, tabA.viewerState);
  const second = openFileTab(returnedTabs, { ...openA, modeHint: "diff" });
  assert.equal(second[0].viewerRevision, 2);
  assert.equal(second[0].viewerState.displayMode, "diff");
});

test("an explicit diff open overrides a previously picked Edit mode on an existing tab", () => {
  const previouslyEdited = {
    ...tabA,
    viewerState: { ...tabA.viewerState, displayMode: "edit", displayModePicked: true },
  };
  const [next] = openFileTab([previouslyEdited], { ...openA, modeHint: "diff" });

  assert.equal(next.viewerState.displayMode, "diff");
  assert.equal(next.viewerState.displayModePicked, true);
  assert.equal(next.initialDisplayMode, "diff");
  assert.equal(next.viewerRevision, 1);
});

test("a remounted viewer ignores the previous revision's late cleanup", () => {
  const reopened = openFileTab([tabA], { ...openA, modeHint: "diff" });
  const stale = saveFileViewerState(reopened, tabA.id, 0, tabA.viewerState);
  assert.strictEqual(stale, reopened);
  assert.equal(stale[0].viewerState.displayMode, "diff");
});

test("a PDF page link remounts the viewer so the document jumps", () => {
  const [next] = openFileTab([tabA], { ...openA, page: 12 });
  assert.equal(next.page, 12);
  assert.equal(next.viewerRevision, 1);
  assert.strictEqual(next.viewerState, tabA.viewerState);
});

test("reopening the same PDF page keeps the viewer mounted", () => {
  const tabs = [{ ...tabA, page: 12 }];
  assert.strictEqual(openFileTab(tabs, { ...openA, page: 12 }), tabs);
});

test("opening another page of the same PDF increments the revision", () => {
  const [next] = openFileTab([{ ...tabA, page: 12 }], { ...openA, page: 13 });
  assert.equal(next.page, 13);
  assert.equal(next.viewerRevision, 1);
});

test("opening a PDF without a page fragment clears a previous jump", () => {
  const [next] = openFileTab([{ ...tabA, page: 12 }], openA);
  assert.equal(next.page, undefined);
  assert.equal(next.viewerRevision, 1);
});

// The panel's tab list is wider than its editors: a terminal tab carries the shell's
// cwd as its `filePath`, and the Git view carries the project. A viewer mounted for
// one reports a buffer and a dirty flag for a tab the shell has no *file* tab for.
// `tabs.map` answers a brand new array on every call, so such a report hands the shell
// a new state every render, the render re-fires the report, and the page is stuck in
// React's "Maximum update depth exceeded" — one cycle per frame, at every load that
// restored a terminal tab. The reducers refuse the address.
test("an editor's answer with no tab behind it changes nothing", () => {
  const tabs = [tabA, tabB];
  const terminalTabId = "term:9f2c";
  assert.strictEqual(setTabDraft(tabs, terminalTabId, "typed words"), tabs,
    "the same array, not a mapped copy: a new array here is a shell render, and the render re-fires the answer");
  assert.strictEqual(setTabDirty(tabs, terminalTabId, true), tabs,
    "the same rule for the dirty flag");
});

test("the buffer and the flag travel to one tab, and only when they move", () => {
  const tabs = [tabA, tabB];

  const typed = setTabDraft(tabs, tabB.id, "typed words");
  assert.notStrictEqual(typed, tabs);
  assert.equal(typed[1].draft, "typed words");
  assert.strictEqual(typed[0], tabA, "the other tab is untouched: two columns are two documents");
  assert.strictEqual(setTabDraft(typed, tabB.id, "typed words"), typed, "the same buffer twice changes nothing");
  const saved = setTabDraft(typed, tabB.id, null);
  assert.notStrictEqual(saved, typed);
  assert.equal(saved[1].draft, null, "a save clears the buffer");
  assert.strictEqual(saved[0], tabA, "and still touches one tab");

  const dirtied = setTabDirty(typed, tabB.id, true);
  assert.equal(dirtied[1].dirty, true);
  assert.strictEqual(setTabDirty(dirtied, tabB.id, true), dirtied, "a flag the tab already carries is the same news");
  assert.strictEqual(setTabDirty(dirtied, tabA.id, false), dirtied, "a clean tab is not rewritten by a clean report");
});

// The tab switch. The panel renders one viewer at a time, so switching tabs unmounts
// the editor; its auto-save writes the buffer to the disk and reports the empty buffer,
// while the report that carries the dirty flag is an effect that a component that is
// gone never runs. Reported apart, the tab kept its unsaved dot over a file the disk
// already held — and the dot is what the close confirm reads and what the workspace's
// Find and Replace refuses the file for. The buffer's report carries the flag.
test("the buffer's answer retires the dot, because a tab switch answers only that one", () => {
  const tabs = [tabA, tabB];
  const typed = setTabDraft(tabs, tabB.id, "typed words");
  assert.equal(typed[1].dirty, true, "a buffer the tab holds is an unsaved tab");

  const flushed = setTabDraft(typed, tabB.id, null);
  assert.equal(flushed[1].draft, null, "the disk has the words");
  assert.equal(flushed[1].dirty, false, "so the tab no longer claims a byte the disk does not hold");
  assert.strictEqual(setTabDraft(flushed, tabB.id, null), flushed, "the same answer twice changes nothing");
});
test("a reveal on a tab that is already open records the line and keeps the viewer mounted", () => {
  const [next] = openFileTab([tabA], { ...openA, revealLine: 40, revealToken: 1 });
  assert.equal(next.revealLine, 40);
  assert.equal(next.revealToken, 1);
  // The jump is an instruction, not a mode: no revision bump, so a buffer the
  // reader was typing keeps its undo history and its scroll.
  assert.equal(next.viewerRevision, 0);
  assert.deepEqual(next.viewerState, tabA.viewerState);
});
test("the same result pressed again is a new request, and the tab hears it", () => {
  const once = openFileTab([tabA], { ...openA, revealLine: 40, revealToken: 1 });
  const twice = openFileTab(once, { ...openA, revealLine: 40, revealToken: 2 });
  assert.notStrictEqual(twice, once, "a repeated request must not be swallowed");
  assert.equal(twice[0].revealToken, 2);
  assert.equal(twice[0].revealLine, 40);
  assert.equal(twice[0].viewerRevision, 0);
});
test("a new result in the open file moves the line without remounting the viewer", () => {
  const once = openFileTab([tabA], { ...openA, revealLine: 40, revealToken: 1 });
  const next = openFileTab(once, { ...openA, revealLine: 128, revealToken: 3 });
  assert.equal(next[0].revealLine, 128);
  assert.equal(next[0].viewerRevision, 0);
});
test("an ordinary open keeps a previous reveal alone", () => {
  const tabs = [{ ...tabA, revealLine: 40, revealToken: 1 }];
  assert.strictEqual(openFileTab(tabs, openA), tabs);
});

test("a viewer report of the state the tab already carries changes nothing", () => {
  // The loop the browser console measured: TextFileViewer's reset/report effect re-reports a
  // fresh object on every deps change, `handleFileViewerStateChange` answers with a new tab
  // array, the shell re-renders, the deps churn re-fires the report — "Maximum update depth
  // exceeded" at one cycle per frame. `saveFileViewerState` was the one tab reducer without
  // the equality rule its siblings (setTabDraft, setTabDirty, setTabLanguage) all state.
  const tabs = [tabA];
  assert.strictEqual(saveFileViewerState(tabs, tabA.id, 0, { ...tabA.viewerState }), tabs);
  // undefined-vs-missing fields are the same news, in both directions.
  const tocTabs = [{ ...tabA, viewerState: { ...tabA.viewerState, tocOpen: undefined } }];
  assert.strictEqual(saveFileViewerState(tocTabs, tabA.id, 0, { ...tabA.viewerState, tocOpen: undefined }), tocTabs);
  const saved = saveFileViewerState(tabs, tabA.id, 0, { ...tabA.viewerState, scrollTop: 999 });
  assert.notStrictEqual(saved, tabs, "a moved scroll still lands");
  const modeSaved = saveFileViewerState(tabs, tabA.id, 0, { ...tabA.viewerState, displayModePicked: true });
  assert.notStrictEqual(modeSaved, tabs, "a picked mode is news");
});

test("a git view diff tab carries the repository the click named", () => {
  // The Git view reads **its own** checkout, not the panel's file-list folder. The
  // diff request must be asked under the repository the click named — asking under
  // the panel's folder is what answered "outside the project the panel has open"
  // for a file the Git view had just listed (the package-lock.json report, 2026-01).
  const tabs = openFileTab([], {
    fileName: "package-lock.json",
    filePath: "/repo/package-lock.json",
    tabId: "file:/repo/package-lock.json",
    modeHint: "diff",
    diffCommitSha: null,
    diffCwd: "/repo",
  });
  assert.equal(tabs[0].diffCwd, "/repo");

  // The same path in another checkout is another question: the tab moves with it.
  const moved = openFileTab(tabs, {
    fileName: "package-lock.json",
    filePath: "/repo/package-lock.json",
    tabId: "file:/repo/package-lock.json",
    modeHint: "diff",
    diffCommitSha: null,
    diffCwd: "/worktree/other",
  });
  assert.equal(moved[0].diffCwd, "/worktree/other");

  // A plain open of the file clears the repository beside the other diff sources.
  const plain = openFileTab(moved, {
    fileName: "package-lock.json",
    filePath: "/repo/package-lock.json",
    tabId: "file:/repo/package-lock.json",
  });
  assert.equal(plain[0].diffCwd, null);
});

test("a diff source carried only by the repository is cleared by a plain open", () => {
  // A working-tree diff from the commit panel names no commit and no session — the
  // repository is the whole diff source, and tabCarriesDiffSource must know it, or a
  // plain open leaves a tab claiming a diff view of a repository nobody asked for.
  const tabs = openFileTab([], {
    fileName: "a.ts",
    filePath: "/repo/a.ts",
    tabId: "file:/repo/a.ts",
    modeHint: "diff",
    diffCwd: "/repo",
  });
  assert.equal(tabs[0].diffCwd, "/repo");
  const plain = openFileTab(tabs, { fileName: "a.ts", filePath: "/repo/a.ts", tabId: "file:/repo/a.ts" });
  assert.equal(plain[0].diffCwd, null);
  assert.equal(plain[0].initialDisplayMode, undefined);
});
