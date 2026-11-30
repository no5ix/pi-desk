import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { orderPanelTabs, movePanelTab } = await jiti.import("./panel-tab-order.ts");
const ids = (tabs) => tabs.map((tab) => tab.id);

test("move panel tabs before or after across file, terminal and agent tabs", () => {
  const initial = ["file:a", "file:b", "terminal:1", "agent:1"];
  assert.deepEqual(movePanelTab(initial, "agent:1", "file:a", false), ["agent:1", "file:a", "file:b", "terminal:1"]);
  assert.deepEqual(movePanelTab(initial, "file:a", "terminal:1", true), ["file:b", "terminal:1", "file:a", "agent:1"]);
  assert.deepEqual(initial, ["file:a", "file:b", "terminal:1", "agent:1"]);
  assert.equal(movePanelTab(initial, "file:a", "file:a", true), initial);
  assert.equal(movePanelTab(initial, "missing", "file:a", false), initial);
});

test("removed tabs disappear and newly opened tabs append without breaking saved order", () => {
  const tabs = ["file:a", "terminal:1", "agent:1"].map((id) => ({ id }));
  const order = ["agent:1", "file:closed", "file:a", "terminal:1"];
  assert.deepEqual(ids(orderPanelTabs(tabs, order)), ["agent:1", "file:a", "terminal:1"]);
  assert.deepEqual(ids(orderPanelTabs([...tabs, { id: "file:new" }], order)), ["agent:1", "file:a", "terminal:1", "file:new"]);
  assert.equal(orderPanelTabs(tabs, []), tabs);
});

// ── the pinned tab: the Git view ─────────────────────────────────────────────
//
// The panel's strip carries one row the app owns: the Git view. The app appends it
// itself each time the view opens, so an order that moved it is an order the app
// overwrites, and a drop beside it is a place that does not exist. `movePanelTab`
// refuses both, and — the part a caller can act on — hands back **the same array**,
// so a shell that writes the result to its record writes nothing for a move that
// did not happen.

test("a pinned tab is not a tab to drag", () => {
  const initial = ["file:a", "file:b", "git:panel"];
  const pinned = new Set(["git:panel"]);
  // The identical reference: not an equal copy. A shell that persists its order
  // has to be able to tell "nothing moved" from "it moved, and came back here".
  assert.equal(movePanelTab(initial, "git:panel", "file:a", false, pinned), initial);
  assert.equal(movePanelTab(initial, "git:panel", "file:b", true, pinned), initial);
});

test("a pinned tab is not a slot to drop into", () => {
  const initial = ["file:a", "file:b", "git:panel"];
  const pinned = new Set(["git:panel"]);
  assert.equal(movePanelTab(initial, "file:a", "git:panel", false, pinned), initial, "before the pinned row");
  assert.equal(movePanelTab(initial, "file:a", "git:panel", true, pinned), initial, "after the pinned row");
});

test("the documents move among themselves, with the pinned set in hand", () => {
  const initial = ["file:a", "file:b", "git:panel"];
  const pinned = new Set(["git:panel"]);
  assert.deepEqual(
    movePanelTab(initial, "file:b", "file:a", false, pinned),
    ["file:b", "file:a", "git:panel"],
    "the pinned row is not disturbed by a move that does not involve it",
  );
});

test("no pinned set is the old behaviour: every tab moves", () => {
  assert.deepEqual(
    movePanelTab(["file:a", "git:panel"], "file:a", "git:panel", true),
    ["git:panel", "file:a"],
    "a caller that passes no set gets the mover it always had",
  );
});
