import assert from "node:assert/strict";
import test from "node:test";

/**
 * The panel's editor groups.
 *
 * A split editor fails in ways that are all state, not paint: the same tab in two
 * groups, a group showing a tab its strip does not list, closing a tab in one
 * column closing an editor in the other, a layout that survives a reload pointing
 * at tabs that are not there. Each case below is one of those, and the layout is
 * plain data, so the answer is a function's return value.
 */

async function load() {
  return import("./editor-groups.ts");
}

test("one group is the unsplit panel, and a split takes the active tab into a column of its own", async () => {
  const { createEditorLayout, splitGroup, isSplit, activeGroup, layoutTabIds } = await load();
  const one = createEditorLayout(["file:a.ts", "file:b.ts"], "file:a.ts");
  assert.equal(one.groups.length, 1);
  assert.equal(isSplit(one), false);
  assert.equal(activeGroup(one).activeTabId, "file:a.ts");

  const split = splitGroup(one, one.activeGroupId);
  assert.equal(isSplit(split), true, "the panel is two columns");
  assert.deepEqual(split.groups.map((group) => group.tabIds), [["file:b.ts"], ["file:a.ts"]],
    "the active tab moves into the new column: two views of one buffer would be two drafts");
  assert.equal(split.activeGroupId, split.groups[1].id, "the new column takes the focus");
  assert.deepEqual(layoutTabIds(split), ["file:b.ts", "file:a.ts"], "no tab is lost and none is duplicated");
});

test("a tab lives in exactly one group, so opening it in the other column focuses it there", async () => {
  const { createEditorLayout, splitGroup, openInGroup, groupOfTab, layoutTabIds } = await load();
  const one = createEditorLayout(["file:a.ts", "file:b.ts"], "file:a.ts");
  const split = splitGroup(one, one.activeGroupId);
  const opened = openInGroup(split, "file:a.ts", { groupId: split.groups[0].id });
  assert.equal(groupOfTab(opened, "file:a.ts").id, split.groups[0].id, "one home, one strip");
  assert.equal(opened.groups[1].tabIds.includes("file:a.ts"), false);
  assert.equal(opened.groups[1].activeTabId, null, "the column it left shows nothing it does not hold");
  assert.equal(layoutTabIds(opened).filter((id) => id === "file:a.ts").length, 1);
  assert.equal(opened.activeGroupId, split.groups[0].id, "and it is the focused column's active tab");
});

test("each column keeps its own active tab, and switching columns does not move anyone's pane", async () => {
  const { createEditorLayout, splitGroup, focusTab, focusGroup, activeGroup } = await load();
  const one = createEditorLayout(["file:a.ts", "file:b.ts", "file:c.ts"], "file:a.ts");
  const split = splitGroup(one, one.activeGroupId, { tabId: "file:c.ts" });
  const left = split.groups[0];
  const right = split.groups[1];
  assert.deepEqual([left.tabIds, right.tabIds], [["file:a.ts", "file:b.ts"], ["file:c.ts"]]);

  const focused = focusTab(split, left.id, "file:b.ts");
  assert.equal(activeGroup(focused).activeTabId, "file:b.ts", "the left column shows b");
  assert.equal(focused.groups.find((g) => g.id === right.id).activeTabId, "file:c.ts",
    "the right column is still on c: a tab switch in one column never touches the other");

  const back = focusGroup(focused, right.id);
  assert.equal(activeGroup(back).id, right.id);
  assert.equal(activeGroup(back).activeTabId, "file:c.ts", "the column comes back to the tab it had");

  const forth = focusGroup(back, left.id);
  assert.equal(activeGroup(forth).activeTabId, "file:b.ts", "and so does the first one");
});

test("moving a tab between columns keeps its id, which is where the shell keeps its buffer", async () => {
  const { createEditorLayout, splitGroup, moveTab, groupOfTab, layoutTabIds } = await load();
  const one = createEditorLayout(["file:a.ts", "file:b.ts"], "file:a.ts");
  const split = splitGroup(one, one.activeGroupId);
  const moved = moveTab(split, "file:b.ts", split.groups[1].id);
  assert.equal(groupOfTab(moved, "file:b.ts").id, split.groups[1].id);
  assert.equal(moved.groups[1].activeTabId, "file:b.ts", "the moved tab is the tab the column shows");
  assert.deepEqual(layoutTabIds(moved).sort(), ["file:a.ts", "file:b.ts"]);
  // A tab id is the shell's key for its draft, its scroll, its diff source. Moving
  // must not mint a new one, or an unsaved buffer is left in the old column.
  assert.ok(moved.groups[1].tabIds.includes("file:b.ts"));
  assert.equal(moved.groups[0].tabIds.includes("file:b.ts"), false);
  assert.equal(moved.groups[0].activeTabId, null, "the column it left shows nothing it does not hold");
});

test("a third column is not on the menu: splitting the second column sends the tab across", async () => {
  const { createEditorLayout, splitGroup, MAX_EDITOR_GROUPS, isSplit } = await load();
  const one = createEditorLayout(["file:a.ts", "file:b.ts", "file:c.ts"], "file:a.ts");
  const split = splitGroup(one, one.activeGroupId, { tabId: "file:c.ts" });
  const again = splitGroup(split, split.groups[1].id, { tabId: "file:b.ts" });
  assert.equal(again.groups.length, MAX_EDITOR_GROUPS, "the panel is two columns wide, not three");
  assert.equal(again.groups[0].tabIds.includes("file:b.ts"), true, "the tab lands in the other column");
  assert.equal(isSplit(again), true);
});

test("closing a tab in one column leaves the other column's editors exactly as they were", async () => {
  const { createEditorLayout, splitGroup, closeTabs, activeGroup } = await load();
  const one = createEditorLayout(["file:a.ts", "file:b.ts", "file:c.ts", "file:d.ts"], "file:a.ts");
  const split = splitGroup(one, one.activeGroupId, { tabId: "file:c.ts" });
  const rightTabsBefore = split.groups[1].tabIds;

  const closed = closeTabs(split, ["file:a.ts"]);
  assert.deepEqual(closed.groups[0].tabIds, ["file:b.ts", "file:d.ts"]);
  assert.equal(closed.groups[0].activeTabId, "file:d.ts", "the column falls back to a tab it still holds");
  assert.deepEqual(closed.groups[1].tabIds, rightTabsBefore, "the other column is untouched");
  assert.equal(closed.groups[1].activeTabId, "file:c.ts");

  const emptied = closeTabs(closed, ["file:b.ts", "file:d.ts"]);
  assert.deepEqual(emptied.groups[0].tabIds, []);
  assert.equal(emptied.groups[0].activeTabId, null, "an empty column shows an empty pane, and stays");
  assert.equal(emptied.groups.length, 2, "closing a tab never closes a group");
});

test("closing a group hands its tabs to its neighbour; returning to one group keeps every tab", async () => {
  const { createEditorLayout, splitGroup, dropGroup, collapseToSingleGroup, isSplit, layoutTabIds, activeGroup } = await load();
  const one = createEditorLayout(["file:a.ts", "file:b.ts", "file:c.ts"], "file:a.ts");
  const split = splitGroup(one, one.activeGroupId, { tabId: "file:c.ts" });

  const dropped = dropGroup(split, split.groups[1].id);
  assert.equal(isSplit(dropped), false, "the split is gone");
  assert.deepEqual(layoutTabIds(dropped), ["file:a.ts", "file:b.ts", "file:c.ts"],
    "closing the split closes the split, not the reader's tabs");
  assert.equal(dropped.activeGroupId, dropped.groups[0].id, "and the focus has somewhere to be");

  const splitAgain = splitGroup(one, one.activeGroupId, { tabId: "file:c.ts" });
  const collapsed = collapseToSingleGroup(splitAgain);
  assert.equal(collapsed.groups.length, 1);
  assert.deepEqual(collapsed.groups[0].tabIds, ["file:a.ts", "file:b.ts", "file:c.ts"]);
  assert.equal(activeGroup(collapsed).activeTabId, "file:c.ts", "the tab that was on screen stays on screen");
});

test("the panel's tab set is the groups, in their order", async () => {
  const { createEditorLayout, splitGroup, layoutTabIds, moveTabWithinGroup } = await load();
  const one = createEditorLayout(["file:a.ts", "file:b.ts", "file:c.ts"], "file:a.ts");
  const split = splitGroup(one, one.activeGroupId, { tabId: "file:c.ts" });
  assert.deepEqual(layoutTabIds(split), ["file:a.ts", "file:b.ts", "file:c.ts"],
    "the strips read left to right, and every tab appears once");
  const reordered = moveTabWithinGroup(split, split.groups[0].id, "file:a.ts", "file:b.ts", true);
  assert.deepEqual(reordered.groups[0].tabIds, ["file:b.ts", "file:a.ts"], "a strip reorders inside its own column");
  assert.deepEqual(reordered.groups[1].tabIds, ["file:c.ts"], "and the other column is not touched");
  const across = moveTabWithinGroup(split, split.groups[0].id, "file:a.ts", "file:c.ts", false);
  assert.deepEqual(across.groups[0].tabIds, ["file:a.ts", "file:b.ts"], "a target in the other column is not a drop target");
});

test("a layout restores from the workspace record, and a record that lies restores as one honest group", async () => {
  const {
    createEditorLayout,
    splitGroup,
    persistedEditorLayout,
    layoutFromPersisted,
    DEFAULT_SPLIT_RATIO,
    MIN_SPLIT_RATIO,
    withSplitRatio,
  } = await load();
  const one = createEditorLayout(["file:a.ts", "file:b.ts", "file:c.ts"], "file:c.ts");
  const split = withSplitRatio(splitGroup(one, one.activeGroupId, { tabId: "file:c.ts" }), 0.62);
  const raw = persistedEditorLayout(split);
  assert.equal(raw.ratio, 0.62);

  const back = layoutFromPersisted(raw, ["file:a.ts", "file:b.ts", "file:c.ts"]);
  assert.deepEqual(back.groups.map((group) => group.tabIds), split.groups.map((group) => group.tabIds));
  assert.deepEqual(back.groups.map((group) => group.activeTabId), split.groups.map((group) => group.activeTabId));
  assert.equal(back.activeGroupId, split.activeGroupId);
  assert.equal(back.ratio, 0.62);

  // A record naming tabs that are not open: the tabs are dropped, the columns that
  // are left still open, and a column with nothing in it is a column with nothing in it.
  const partial = layoutFromPersisted(raw, ["file:a.ts", "file:b.ts"]);
  assert.deepEqual(partial.groups.map((group) => group.tabIds), [["file:a.ts", "file:b.ts"], []]);

  // A tab in two columns: it is claimed by the first, once.
  const duplicated = layoutFromPersisted(
    { groups: [{ tabIds: ["file:a.ts"], activeTabId: "file:a.ts" }, { tabIds: ["file:a.ts"], activeTabId: "file:a.ts" }], activeGroupId: "editor-group-2", ratio: 0.5 },
    ["file:a.ts"],
  );
  assert.deepEqual(duplicated.groups.map((group) => group.tabIds), [["file:a.ts"], []]);

  // A stale activeGroupId lands on the first column; a wild ratio lands on the default.
  const wild = layoutFromPersisted(
    { groups: [{ tabIds: ["file:a.ts"], activeTabId: "file:a.ts" }], activeGroupId: "editor-group-7", ratio: 42 },
    ["file:a.ts"],
  );
  assert.equal(wild.activeGroupId, "editor-group-1");
  assert.equal(wild.ratio, DEFAULT_SPLIT_RATIO);
  assert.ok(withSplitRatio(wild, 42).ratio <= 0.8 && withSplitRatio(wild, 0).ratio >= MIN_SPLIT_RATIO);

  // Nothing stored, or a record of an older build: no layout, and the shell opens one group.
  assert.equal(layoutFromPersisted(null, ["file:a.ts"]), null);
  assert.equal(layoutFromPersisted({ groups: [], activeGroupId: "x", ratio: 0.5 }, ["file:a.ts"]), null);
  assert.equal(layoutFromPersisted({ groups: [{ tabIds: ["file:gone.ts"], activeTabId: null }], activeGroupId: "editor-group-1", ratio: 0.5 }, []).groups.length, 1);
});

test("swapping a tab's id keeps the reader on that tab: a restarted shell stays shown", async () => {
  const { createEditorLayout, swapTab, closeTabs, showTab, splitGroup, activeGroup, layoutTabIds } = await load();
  // A workspace shell restarted from its own header is a new process, and the
  // shell's id is the tab's id, so the tab changes identity under the reader.
  const one = createEditorLayout(["file:a.ts", "terminal:old", "file:b.ts"], "terminal:old");

  const swapped = swapTab(one, "terminal:old", "terminal:new");
  assert.deepEqual(swapped.groups[0].tabIds, ["file:a.ts", "terminal:new", "file:b.ts"],
    "the slot and the order survive: the row does not jump to the end of the strip");
  assert.equal(activeGroup(swapped).activeTabId, "terminal:new",
    "the panel stays on the shell the reader restarted");
  assert.equal(swapped.activeGroupId, one.activeGroupId, "no column steals the focus");

  // Why the obvious close-then-show pair is the shape that loses the reader:
  // closeTabs falls the column back to the tab that is last in its strip, and the
  // "keep the active tab unless it is the tab that closed" updater reads the layout
  // *after* that write, so it is handed that fallback, never the closed id, and
  // keeps it. The reader lands on a document; the shell sits mounted, listed, hidden.
  const closed = closeTabs(one, ["terminal:old"]);
  assert.equal(activeGroup(closed).activeTabId, "file:b.ts", "closeTabs' own answer is the strip's last tab");
  const carried = activeGroup(closed).activeTabId !== "terminal:old"
    ? activeGroup(closed).activeTabId
    : "terminal:new";
  assert.equal(carried, "file:b.ts", "the guard keeps the fallback, which is the bug swapTab removes");

  // A shell in the split's right column stays in the split's right column.
  const split = splitGroup(one, one.activeGroupId, { tabId: "terminal:old" });
  const splitSwapped = swapTab(split, "terminal:old", "terminal:new");
  assert.deepEqual(layoutTabIds(splitSwapped), ["file:a.ts", "file:b.ts", "terminal:new"]);
  assert.equal(splitSwapped.groups[1].activeTabId, "terminal:new");
  assert.equal(splitSwapped.activeGroupId, split.groups[1].id);

  // A tab no column holds has no slot to inherit: the replacement joins the active
  // column and is shown, the rule showTab uses for a tab that arrives unowned.
  const unowned = swapTab(createEditorLayout(["file:a.ts"], "file:a.ts"), "terminal:gone", "terminal:new");
  assert.deepEqual(unowned.groups[0].tabIds, ["file:a.ts", "terminal:new"]);
  assert.equal(unowned.groups[0].activeTabId, "terminal:new");

  // A record that already lists the replacement id: one tab, one slot, in the
  // column that shows it. The same id in two slots is the same editor painted twice.
  const sameColumn = swapTab(
    createEditorLayout(["file:a.ts", "terminal:new", "terminal:old"], "terminal:old"),
    "terminal:old", "terminal:new",
  );
  assert.deepEqual(sameColumn.groups[0].tabIds, ["file:a.ts", "terminal:new"]);
  assert.equal(sameColumn.groups[0].activeTabId, "terminal:new");

  const twoColumns = splitGroup(
    createEditorLayout(["file:a.ts", "terminal:old", "terminal:new"], "terminal:new"),
    "editor-group-1",
    { tabId: "terminal:new" },
  );
  const merged = swapTab(twoColumns, "terminal:old", "terminal:new");
  assert.deepEqual(merged.groups.map((group) => group.tabIds), [["file:a.ts", "terminal:new"], []]);
  assert.equal(merged.groups[1].activeTabId, null, "the emptied column shows nothing");
  assert.equal(merged.activeGroupId, merged.groups[0].id);

  // The neighbours are untouched: closing falls back, showing focuses the holder.
  assert.equal(activeGroup(showTab(one, "file:a.ts")).activeTabId, "file:a.ts");
  assert.deepEqual(closeTabs(one, ["terminal:old"]).groups[0].tabIds, ["file:a.ts", "file:b.ts"]);
});
