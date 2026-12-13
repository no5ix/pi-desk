import assert from "node:assert/strict";
import test from "node:test";

import { mergeSnapshotWidgets, updateExtensionWidgets } from "./extension-widgets.ts";

const agents = { key: "agents", lines: ["Agents: idle"], placement: "belowEditor" };
const fleet = { key: "fleet", lines: ["Fleet: idle"], placement: "belowEditor" };

test("updates competing widgets without changing their order", () => {
  const afterAgentsUpdate = updateExtensionWidgets(
    [agents, fleet],
    "agents",
    ["Agents: running"],
    "belowEditor",
  );
  const afterFleetUpdate = updateExtensionWidgets(
    afterAgentsUpdate,
    "fleet",
    ["Fleet: running"],
    "belowEditor",
  );

  assert.deepEqual(afterFleetUpdate.map((widget) => widget.key), ["agents", "fleet"]);
  assert.deepEqual(afterFleetUpdate.map((widget) => widget.lines), [
    ["Agents: running"],
    ["Fleet: running"],
  ]);
});

test("appends new widgets and removes cleared widgets", () => {
  const withFleet = updateExtensionWidgets([agents], "fleet", fleet.lines, fleet.placement);
  assert.deepEqual(withFleet.map((widget) => widget.key), ["agents", "fleet"]);

  const withoutAgents = updateExtensionWidgets(withFleet, "agents", undefined);
  assert.deepEqual(withoutAgents, [fleet]);
});

test("a state read at an older stamp never paints a stale widget back over the live frame", () => {
  // The page applied the live setWidget at generation 4 for "agents"; a state read taken
  // before it carries generation 3 with the old lines. Wholesale replacement (the lost
  // update) would show the pre-event lines again; the stamp keeps the live row.
  const applied = new Map([["agents", 4]]);
  const live = [{ key: "agents", lines: ["Agents: running"], placement: "belowEditor" }];
  const snapshot = [{ key: "agents", lines: ["Agents: idle"], placement: "belowEditor" }];

  const merged = mergeSnapshotWidgets(live, snapshot, { agents: 3 }, applied);
  assert.deepEqual(merged, live, "the live row survives the stale snapshot");
  assert.equal(applied.get("agents"), 4, "the applied stamp is not moved back by the snapshot");
});

test("a newer snapshot wins and records its stamp, and a live row the snapshot lacks is kept", () => {
  const applied = new Map([["agents", 2]]);
  const live = [
    { key: "agents", lines: ["Agents: 2"], placement: "belowEditor" },
    { key: "task-progress", lines: ["plan rev 9"], placement: "aboveEditor" },
  ];
  const snapshot = [{ key: "agents", lines: ["Agents: 5"], placement: "belowEditor" }];

  const merged = mergeSnapshotWidgets(live, snapshot, { agents: 5 }, applied);
  assert.deepEqual(merged.map((widget) => widget.key), ["agents", "task-progress"]);
  assert.deepEqual(merged[0].lines, ["Agents: 5"], "the snapshot is newer for agents and wins");
  assert.deepEqual(merged[1].lines, ["plan rev 9"], "a widget that only the live events know is not dropped by the read");
  assert.equal(applied.get("agents"), 5, "the accepted snapshot stamp is recorded, so the older event replay is refused next");
});

test("a stamp-less snapshot (older server) keeps the wholesale replacement", () => {
  const applied = new Map([["agents", 9]]);
  const live = [{ key: "agents", lines: ["live"], placement: "belowEditor" }];
  const snapshot = [{ key: "agents", lines: ["snapshot"], placement: "belowEditor" }];
  assert.equal(mergeSnapshotWidgets(live, snapshot, undefined, applied), snapshot);
});
