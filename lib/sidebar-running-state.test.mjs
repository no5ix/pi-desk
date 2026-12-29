import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { reconcileRunningSessionIds } = await jiti.import("./sidebar-running-state.ts");

test("unchanged running-session snapshots preserve the current Set identity", () => {
  const current = new Set(["session-a", "session-b"]);
  const next = reconcileRunningSessionIds(current, ["session-b", "session-a", "session-a"]);
  assert.equal(next, current);
});

test("changed running-session snapshots return a new Set without mutating the old one", () => {
  const current = new Set(["session-a"]);
  const next = reconcileRunningSessionIds(current, ["session-a", "session-b"]);
  assert.notEqual(next, current);
  assert.deepEqual([...next], ["session-a", "session-b"]);
  assert.deepEqual([...current], ["session-a"]);
});

test("empty snapshots preserve an already-empty Set", () => {
  const current = new Set<string>();
  assert.equal(reconcileRunningSessionIds(current, []), current);
});
