import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  clearSessionViewCache,
  deleteSessionViewSnapshot,
  getSessionViewSnapshot,
  resetSessionViewCacheForTests,
  setSessionViewSnapshot,
  snapshotCoversLoadedEntries,
} = await jiti.import("./session-view-cache.ts");

function snapshot(overrides = {}) {
  return {
    sessionId: "s1",
    revision: "rev-1",
    messages: [{ role: "user", content: "hello" }],
    entryIds: ["e1"],
    leafId: "e1",
    oldestEntryId: "e1",
    hasMore: false,
    thinkingLevel: "off",
    model: null,
    loadedEntryIds: ["e1"],
    ...overrides,
  };
}

test("stores, reads, and deletes one snapshot with LRU touch", () => {
  resetSessionViewCacheForTests();
  assert.equal(setSessionViewSnapshot(snapshot()), true);
  assert.equal(getSessionViewSnapshot("s1")?.revision, "rev-1");
  assert.equal(getSessionViewSnapshot("missing"), null);
  deleteSessionViewSnapshot("s1");
  assert.equal(getSessionViewSnapshot("s1"), null);
});

test("refuses snapshots without a session id or revision", () => {
  resetSessionViewCacheForTests();
  assert.equal(setSessionViewSnapshot(snapshot({ sessionId: "" })), false);
  assert.equal(setSessionViewSnapshot(snapshot({ revision: "" })), false);
  assert.equal(getSessionViewSnapshot("s1"), null);
});

test("evicts least-recently-used sessions beyond the session cap", () => {
  resetSessionViewCacheForTests();
  for (let i = 0; i < 9; i++) {
    setSessionViewSnapshot(snapshot({ sessionId: `s${i}`, revision: `rev-${i}` }));
  }
  assert.equal(getSessionViewSnapshot("s0"), null, "oldest session evicted");
  assert.equal(getSessionViewSnapshot("s8")?.revision, "rev-8");
});

test("reading a snapshot refreshes its recency", () => {
  resetSessionViewCacheForTests();
  for (let i = 0; i < 8; i++) {
    setSessionViewSnapshot(snapshot({ sessionId: `s${i}`, revision: `rev-${i}` }));
  }
  // Touch s0 so it becomes most-recently used.
  assert.ok(getSessionViewSnapshot("s0"));
  setSessionViewSnapshot(snapshot({ sessionId: "s8", revision: "rev-8" }));
  assert.ok(getSessionViewSnapshot("s0"), "touched session survives eviction");
  assert.equal(getSessionViewSnapshot("s1"), null, "untouched oldest is evicted");
});

test("clearSessionViewCache drops every entry (logout path)", () => {
  resetSessionViewCacheForTests();
  setSessionViewSnapshot(snapshot({ sessionId: "a" }));
  setSessionViewSnapshot(snapshot({ sessionId: "b" }));
  clearSessionViewCache();
  assert.equal(getSessionViewSnapshot("a"), null);
  assert.equal(getSessionViewSnapshot("b"), null);
});

test("coverage check treats paged-in entries as covered only when recorded", () => {
  const base = snapshot({ entryIds: ["e1", "e2"] });
  assert.equal(snapshotCoversLoadedEntries(base, []), true);
  assert.equal(snapshotCoversLoadedEntries(base, ["e1"]), true);
  assert.equal(snapshotCoversLoadedEntries(base, ["e9"]), false);
  assert.equal(
    snapshotCoversLoadedEntries({ ...base, loadedEntryIds: ["e1", "e2", "e3", "e4"] }, ["e3", "e4"]),
    true,
  );
});

test("snapshot sizing does not serialize or allocate a second copy", () => {
  resetSessionViewCacheForTests();
  let serialized = 0;
  const counted = { toJSON() { serialized += 1; return {}; } };
  for (const id of ["a", "b", "c", "d"]) {
    assert.equal(setSessionViewSnapshot(snapshot({ sessionId: id, stats: counted })), true);
  }
  assert.equal(serialized, 0, "the byte estimator walks values without invoking JSON serialization");
});

test("CJK-heavy snapshots spend the cache budget conservatively", () => {
  resetSessionViewCacheForTests();
  const cjk = (id) => snapshot({
    sessionId: id,
    messages: [{ role: "user", content: "字".repeat(9 * 1024 * 1024) }],
  });
  assert.equal(setSessionViewSnapshot(cjk("cjk-a")), true);
  assert.equal(setSessionViewSnapshot(cjk("cjk-b")), true);
  assert.equal(getSessionViewSnapshot("cjk-a"), null, "the older snapshot is evicted when UTF-16 heap bytes exceed the cap");
  assert.ok(getSessionViewSnapshot("cjk-b"));
});

test("evicts the oldest sessions once stored sizes pass the byte budget", () => {
  resetSessionViewCacheForTests();
  // The estimator charges a long string the wide (two-byte) representation it may cost on the heap,
  // so a 6M-char snapshot is ~12 MB: two fit the 32 MB budget and the third pushes the oldest out.
  const big = (id) => snapshot({ sessionId: id, messages: [{ role: "user", content: "x".repeat(6 * 1024 * 1024) }] });
  assert.equal(setSessionViewSnapshot(big("a")), true);
  assert.equal(setSessionViewSnapshot(big("b")), true);
  assert.equal(setSessionViewSnapshot(big("c")), true);
  assert.equal(getSessionViewSnapshot("a"), null);
  assert.ok(getSessionViewSnapshot("b"));
  assert.ok(getSessionViewSnapshot("c"));
});

test("an oversized replacement preserves the last valid session snapshot", () => {
  resetSessionViewCacheForTests();
  assert.equal(setSessionViewSnapshot(snapshot()), true);
  const oversized = snapshot({
    messages: [{ role: "user", content: "字".repeat(17 * 1024 * 1024) }],
  });
  assert.equal(setSessionViewSnapshot(oversized), false, "a snapshot larger than the whole cache budget is refused");
  assert.equal(getSessionViewSnapshot("s1")?.revision, "rev-1", "the previous valid snapshot remains available");
});

test("a window with no rows is never a snapshot", () => {
  // Restoring an empty window is the blank conversation area, and `revisionUnchanged` refuses to
  // repair a cached window on the same revision — so an empty snapshot is a blank that outlives
  // the visit that produced it. Refusing it makes the next read answer for real.
  resetSessionViewCacheForTests();
  assert.equal(setSessionViewSnapshot(snapshot({ messages: [], entryIds: [] })), false);
  assert.equal(getSessionViewSnapshot("s1"), null, "nothing is stored for an empty window");
  assert.equal(setSessionViewSnapshot(snapshot()), true, "a window with rows is still cached");
});

test("refuses snapshots with an unaddressable older cursor", () => {
  resetSessionViewCacheForTests();
  const invalid = snapshot({ hasMore: true, oldestEntryId: null });
  assert.equal(setSessionViewSnapshot(invalid), false);
  assert.equal(getSessionViewSnapshot("s1"), null);
});

test("refuses snapshots whose message and entry-id arrays are misaligned", () => {
  resetSessionViewCacheForTests();
  const invalid = snapshot({ messages: [{ role: "user", content: "hi" }], entryIds: [] });
  assert.equal(setSessionViewSnapshot(invalid), false);
});

test("refuses a cursor that does not name the first retained entry", () => {
  resetSessionViewCacheForTests();
  const invalid = snapshot({ messages: [{ role: "user", content: "one" }, { role: "assistant", content: "two" }], entryIds: ["e1", "e2"], oldestEntryId: "e2" });
  assert.equal(setSessionViewSnapshot(invalid), false);
});


test("retains a valid newer boundary for a bidirectional window", () => {
  resetSessionViewCacheForTests();
  const value = snapshot({
    messages: [{ role: "user", content: "one" }, { role: "assistant", content: "two" }],
    entryIds: ["e1", "e2"],
    loadedEntryIds: ["e1", "e2"],
    oldestEntryId: "e1",
    newestEntryId: "e3",
    lastRetainedEntryId: "e2",
    newerBoundaryEntryId: "e1",
    hasMore: true,
    hasLater: true,
  });
  assert.equal(setSessionViewSnapshot(value), true);
  assert.equal(getSessionViewSnapshot("s1")?.newestEntryId, "e3");
  assert.equal(getSessionViewSnapshot("s1")?.newerBoundaryEntryId, "e1",
    "the insertion boundary remains distinct from both the last retained row and raw cursor");
  assert.equal(getSessionViewSnapshot("s1")?.hasLater, true);
});

test("rejects a forward insertion boundary outside the retained window", () => {
  resetSessionViewCacheForTests();
  const invalid = snapshot({
    messages: [{ role: "user", content: "one" }, { role: "assistant", content: "two" }],
    entryIds: ["e1", "e2"],
    firstRetainedEntryId: "e1",
    lastRetainedEntryId: "e2",
    newestEntryId: "e3",
    hasLater: true,
    newerBoundaryEntryId: "missing",
  });
  assert.equal(setSessionViewSnapshot(invalid), false);
});

test("rejects a newer cursor that does not name the last retained entry", () => {
  resetSessionViewCacheForTests();
  const invalid = snapshot({ newestEntryId: "not-retained", hasLater: true });
  assert.equal(setSessionViewSnapshot(invalid), false);
  assert.equal(getSessionViewSnapshot("s1"), null);
});

test("rejects a forward-history claim without a newer cursor", () => {
  resetSessionViewCacheForTests();
  const invalid = snapshot({ hasLater: true, newestEntryId: null });
  assert.equal(setSessionViewSnapshot(invalid), false);
  assert.equal(getSessionViewSnapshot("s1"), null);
});


test("persists the active-branch fingerprint with the cached history window", () => {
  resetSessionViewCacheForTests();
  const value = snapshot({ branchToken: "e1" });
  assert.equal(setSessionViewSnapshot(value), true);
  assert.equal(getSessionViewSnapshot("s1")?.branchToken, "e1");
});


test("rejects cached history without a usable branch fingerprint when one is supplied", () => {
  resetSessionViewCacheForTests();
  assert.equal(setSessionViewSnapshot(snapshot({ branchToken: "" })), false);
  assert.equal(getSessionViewSnapshot("s1"), null);
});


test("rejects a cached branch token that does not match its leaf", () => {
  resetSessionViewCacheForTests();
  assert.equal(setSessionViewSnapshot(snapshot({ branchToken: "other-leaf" })), false);
  assert.equal(getSessionViewSnapshot("s1"), null);
});

test("caches raw cursors separately from the visible retained boundaries", () => {
  resetSessionViewCacheForTests();
  const value = snapshot({
    messages: [{ role: "user", content: "one" }, { role: "assistant", content: "two" }],
    entryIds: ["e1", "e2"],
    leafId: "e2",
    oldestEntryId: "hidden-before-e1",
    firstRetainedEntryId: "e1",
    hasMore: true,
    newestEntryId: "hidden-after-e2",
    lastRetainedEntryId: "e2",
    hasLater: true,
    branchToken: "e2",
  });
  assert.equal(setSessionViewSnapshot(value), true);
  const cached = getSessionViewSnapshot("s1");
  assert.equal(cached?.oldestEntryId, "hidden-before-e1");
  assert.equal(cached?.newestEntryId, "hidden-after-e2");
  assert.equal(cached?.firstRetainedEntryId, "e1");
  assert.equal(cached?.lastRetainedEntryId, "e2");
});

test("rejects raw-cursor snapshots whose visible retained boundaries are misaligned", () => {
  resetSessionViewCacheForTests();
  const invalid = snapshot({
    messages: [{ role: "user", content: "one" }, { role: "assistant", content: "two" }],
    entryIds: ["e1", "e2"],
    oldestEntryId: "hidden-before-e1",
    firstRetainedEntryId: "wrong-first",
    newestEntryId: "hidden-after-e2",
    lastRetainedEntryId: "e2",
  });
  assert.equal(setSessionViewSnapshot(invalid), false);
  assert.equal(getSessionViewSnapshot("s1"), null);
});
