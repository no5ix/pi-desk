import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const loadSubject = () => jiti.import("./history-window.ts");

test("older navigation evicts the newer edge and exposes both retained boundaries", async () => {
  const { trimBidirectionalHistoryWindow } = await loadSubject();
  const result = trimBidirectionalHistoryWindow(
    Array.from({ length: 8 }, (_, i) => `m${i}`),
    Array.from({ length: 8 }, (_, i) => `e${i}`),
    { maxRows: 5, direction: "older" },
  );
  assert.deepEqual(result.messages, ["m0", "m1", "m2", "m3", "m4"]);
  assert.deepEqual(result.entryIds, ["e0", "e1", "e2", "e3", "e4"]);
  assert.equal(result.beforeCursor, "e0");
  assert.equal(result.afterCursor, "e4");
  assert.equal(result.evictedFromHead, 0);
  assert.equal(result.evictedFromTail, 3);
  assert.equal(result.overCapacity, false);
});

test("newer navigation evicts the older edge", async () => {
  const { trimBidirectionalHistoryWindow } = await loadSubject();
  const result = trimBidirectionalHistoryWindow(
    Array.from({ length: 8 }, (_, i) => `m${i}`),
    Array.from({ length: 8 }, (_, i) => `e${i}`),
    { maxRows: 5, direction: "newer" },
  );
  assert.deepEqual(result.messages, ["m3", "m4", "m5", "m6", "m7"]);
  assert.deepEqual(result.entryIds, ["e3", "e4", "e5", "e6", "e7"]);
  assert.equal(result.beforeCursor, "e3");
  assert.equal(result.afterCursor, "e7");
  assert.equal(result.evictedFromHead, 3);
  assert.equal(result.evictedFromTail, 0);
  assert.equal(result.overCapacity, false);
});

test("older trimming never evicts the viewport anchor", async () => {
  const { trimBidirectionalHistoryWindow } = await loadSubject();
  const result = trimBidirectionalHistoryWindow(
    Array.from({ length: 8 }, (_, i) => `m${i}`),
    Array.from({ length: 8 }, (_, i) => `e${i}`),
    { maxRows: 5, direction: "older", anchorEntryId: "e6" },
  );
  assert.deepEqual(result.entryIds, ["e0", "e1", "e2", "e3", "e4", "e5", "e6"]);
  assert.equal(result.overCapacity, true,
    "an anchor in the eviction range is preserved; caller must defer trimming or move the anchor");
});

test("newer trimming never evicts the viewport anchor", async () => {
  const { trimBidirectionalHistoryWindow } = await loadSubject();
  const result = trimBidirectionalHistoryWindow(
    Array.from({ length: 8 }, (_, i) => `m${i}`),
    Array.from({ length: 8 }, (_, i) => `e${i}`),
    { maxRows: 5, direction: "newer", anchorEntryId: "e1" },
  );
  assert.deepEqual(result.entryIds, ["e1", "e2", "e3", "e4", "e5", "e6", "e7"]);
  assert.equal(result.overCapacity, true);
});

test("mismatched message and entry arrays are not silently truncated", async () => {
  const { trimBidirectionalHistoryWindow } = await loadSubject();
  const result = trimBidirectionalHistoryWindow(["m0", "m1"], ["e0"], {
    maxRows: 1,
    direction: "older",
  });
  assert.deepEqual(result.messages, ["m0", "m1"]);
  assert.deepEqual(result.entryIds, ["e0"]);
  assert.equal(result.overCapacity, true);
});
