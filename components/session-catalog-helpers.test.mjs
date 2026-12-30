import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { mergeCatalogRow, checkUnlistedRunningSessions } = await jiti.import("./session-catalog-helpers.ts");

function row(overrides = {}) {
  return {
    path: "/s.jsonl", id: "s1", cwd: "/p", created: "2026-01-01", modified: "2026-01-02",
    messageCount: 0, firstMessage: "", transient: false, ...overrides,
  };
}

test("a hydrated row clears the pending marker the first paint set", () => {
  // The catalogue omits detailsPending once details arrive, so a plain spread
  // would leave the selected session marked pending forever.
  const pending = row({ detailsPending: true, messageCount: 0, firstMessage: "" });
  const hydrated = row({ messageCount: 12, firstMessage: "real first message" });
  const merged = mergeCatalogRow(pending, hydrated);
  assert.equal(merged.detailsPending, undefined);
  assert.equal(merged.messageCount, 12);
  assert.equal(merged.firstMessage, "real first message");
});

test("dropped optional keys are cleared, not inherited", () => {
  const current = row({
    relation: { kind: "fork" },
    branch: "feature/x",
    isWorktree: true,
  });
  const merged = mergeCatalogRow(current, row());
  assert.equal(merged.relation, undefined);
  assert.equal(merged.branch, undefined);
  assert.equal(merged.isWorktree, undefined);
});

test("a locally applied title survives until the catalogue carries it", () => {
  // AppShell writes an auto-generated name onto the selected session before the
  // next listing has picked it up off disk.
  const named = row({ name: "auto-generated title" });
  const merged = mergeCatalogRow(named, row());
  assert.equal(merged.name, "auto-generated title");
  // ...and the catalogue wins once it does carry one.
  assert.equal(mergeCatalogRow(named, row({ name: "renamed on disk" })).name, "renamed on disk");
});

test("values the catalogue does carry always win", () => {
  const merged = mergeCatalogRow(row({ modified: "2026-01-02", messageCount: 1 }), row({ modified: "2026-06-01", messageCount: 99, relation: { kind: "subagent", parentSessionId: "p1" } }));
  assert.equal(merged.modified, "2026-06-01");
  assert.equal(merged.messageCount, 99);
  assert.deepEqual(merged.relation, { kind: "subagent", parentSessionId: "p1" });
});

test("checkUnlistedRunningSessions waits for initial summary load before checking running sessions", () => {
  // 1. Cold load: summary still in flight (allSessions empty), the first frame sees A running.
  //    A reload here would supersede the fast summary with a full scan.
  const duringColdLoad = checkUnlistedRunningSessions({
    summaryInFlight: true,
    checkedAfterInitialLoad: false,
    runningSessionIds: new Set(["A"]),
    newlyRunningSessionIds: ["A"],
    listedSessionIds: new Set(),
  });
  assert.deepEqual(duringColdLoad, { shouldReload: false, nextCheckedAfterInitialLoad: false });

  // 2. Summary lands containing A -> no reload needed.
  const landedWithA = checkUnlistedRunningSessions({
    summaryInFlight: false,
    checkedAfterInitialLoad: false,
    runningSessionIds: new Set(["A"]),
    newlyRunningSessionIds: [],
    listedSessionIds: new Set(["A", "B"]),
  });
  assert.deepEqual(landedWithA, { shouldReload: false, nextCheckedAfterInitialLoad: true });

  // 3. Summary lands missing A -> reload once, then stay quiet without looping.
  const landedMissingA = checkUnlistedRunningSessions({
    summaryInFlight: false,
    checkedAfterInitialLoad: false,
    runningSessionIds: new Set(["A"]),
    newlyRunningSessionIds: [],
    listedSessionIds: new Set(["B"]),
  });
  assert.deepEqual(landedMissingA, { shouldReload: true, nextCheckedAfterInitialLoad: true });

  const afterReloadWait = checkUnlistedRunningSessions({
    summaryInFlight: false,
    checkedAfterInitialLoad: true,
    runningSessionIds: new Set(["A"]),
    newlyRunningSessionIds: [],
    listedSessionIds: new Set(["B"]),
  });
  assert.deepEqual(afterReloadWait, { shouldReload: false, nextCheckedAfterInitialLoad: true });

  // 4. Steady state: new unlisted running session C triggers reload.
  const steadyNewUnlisted = checkUnlistedRunningSessions({
    summaryInFlight: false,
    checkedAfterInitialLoad: true,
    runningSessionIds: new Set(["A", "C"]),
    newlyRunningSessionIds: ["C"],
    listedSessionIds: new Set(["A", "B"]),
  });
  assert.deepEqual(steadyNewUnlisted, { shouldReload: true, nextCheckedAfterInitialLoad: true });

  // 5. Steady state: already-listed session B starts running -> no reload needed.
  const steadyListed = checkUnlistedRunningSessions({
    summaryInFlight: false,
    checkedAfterInitialLoad: true,
    runningSessionIds: new Set(["A", "B"]),
    newlyRunningSessionIds: ["B"],
    listedSessionIds: new Set(["A", "B"]),
  });
  assert.deepEqual(steadyListed, { shouldReload: false, nextCheckedAfterInitialLoad: true });
});

test("a failed initial summary stops the wait, so running sessions still get their rows", () => {
  // A failed (or stalled-out) summary clears summaryInFlight with the check
  // never taken: the next run reloads for the missing running session, once.
  const afterFailure = checkUnlistedRunningSessions({
    summaryInFlight: false,
    checkedAfterInitialLoad: false,
    runningSessionIds: new Set(["A", "B"]),
    newlyRunningSessionIds: [],
    listedSessionIds: new Set(),
  });
  assert.deepEqual(afterFailure, { shouldReload: true, nextCheckedAfterInitialLoad: true });
});

test("the first check after the summary catches sessions that started before any frame", () => {
  // The summary's snapshot missed a session that began running during the fetch
  // and no running frame named it as newly-running afterwards; the once-over-all
  // first check still finds it.
  const missed = checkUnlistedRunningSessions({
    summaryInFlight: false,
    checkedAfterInitialLoad: false,
    runningSessionIds: new Set(["A", "X"]),
    newlyRunningSessionIds: [],
    listedSessionIds: new Set(["A"]),
  });
  assert.deepEqual(missed, { shouldReload: true, nextCheckedAfterInitialLoad: true });
});

test("an empty first catalogue scan cannot overwrite a newly submitted session title", () => {
  const submitted = row({
    transient: true,
    messageCount: 1,
    firstMessage: "Fix the optimistic session prompt",
  });
  const earlyEmptyScan = row({ transient: false, messageCount: 0, firstMessage: "(no messages)" });
  const kept = mergeCatalogRow(submitted, earlyEmptyScan);
  assert.equal(kept.firstMessage, "Fix the optimistic session prompt");
  assert.equal(kept.messageCount, 1);
  assert.equal(kept.transient, true);

  const persisted = row({ transient: false, messageCount: 1, firstMessage: "Fix the optimistic session prompt" });
  const caughtUp = mergeCatalogRow(kept, persisted);
  assert.equal(caughtUp.firstMessage, "Fix the optimistic session prompt");
  assert.equal(caughtUp.messageCount, 1);
  assert.equal(caughtUp.transient, false);

  // Send Later creates a real in-memory session but deliberately has no transcript
  // messages yet. Its provisional title must survive the same empty disk scan.
  const scheduled = row({
    transient: true,
    messageCount: 0,
    firstMessage: "Review the architecture tomorrow",
  });
  const scheduledEmptyScan = row({
    transient: false,
    messageCount: 0,
    firstMessage: "(no messages)",
  });
  const scheduledKept = mergeCatalogRow(scheduled, scheduledEmptyScan);
  assert.equal(scheduledKept.firstMessage, "Review the architecture tomorrow");
  assert.equal(scheduledKept.messageCount, 0);
  assert.equal(scheduledKept.transient, true);

  const scheduledPersisted = row({
    transient: false,
    messageCount: 1,
    firstMessage: "Review the architecture tomorrow",
  });
  const scheduledCaughtUp = mergeCatalogRow(scheduledKept, scheduledPersisted);
  assert.equal(scheduledCaughtUp.firstMessage, "Review the architecture tomorrow");
  assert.equal(scheduledCaughtUp.messageCount, 1);
  assert.equal(scheduledCaughtUp.transient, false);
});

test("an unchanged catalogue row preserves the selected session identity", () => {
  const current = row({ relation: { kind: "fork", parentSessionId: "parent" }, branch: "feature/x" });
  const refreshed = row({ relation: { kind: "fork", parentSessionId: "parent" }, branch: "feature/x" });
  assert.notStrictEqual(current.relation, refreshed.relation);
  assert.strictEqual(mergeCatalogRow(current, refreshed), current);
});

test("a changed catalogue field still returns a new selected session", () => {
  const current = row({ messageCount: 2 });
  const refreshed = row({ messageCount: 3 });
  const merged = mergeCatalogRow(current, refreshed);
  assert.notStrictEqual(merged, current);
  assert.equal(merged.messageCount, 3);
});
