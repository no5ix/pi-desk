import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const {
  RELEASE_ON_COLLAPSE_CHARS,
  RetainedTextCache,
  announceContentPressure,
  contentCacheStats,
  registerContentCache,
  shouldReleaseOnCollapse,
  unregisterContentCache,
} = await jiti.import("./content-retention.ts");

/**
 * The retention of expanded content (Phase 6, and the byte accounting on top of it).
 *
 * A thinking block, a shell log, a tool result whose live copy the stream cut: expanding a
 * card fetches bytes a collapsed card does not need, and they sit in a cache while the row
 * is mounted — and a row stays mounted while the reader scrolls. The count bound was the
 * old shape of the bug (24 entries of a 3 MB block is 72 MB), and the byte bound is the
 * shape that follows it (24 small entries of huge payloads, and one entry that is bigger
 * than the whole budget). These checks are the arithmetic of that policy.
 */

test("a collapsed card gives its big text back and keeps its small text", () => {
  assert.equal(shouldReleaseOnCollapse("x".repeat(RELEASE_ON_COLLAPSE_CHARS)), true, "the threshold is the rule, not a suggestion");
  assert.equal(shouldReleaseOnCollapse("x".repeat(RELEASE_ON_COLLAPSE_CHARS - 1)), false, "a few hundred characters is not worth a round trip");
  assert.equal(shouldReleaseOnCollapse(null), false, "a card that fetched nothing has nothing to release");
  assert.equal(shouldReleaseOnCollapse("x".repeat(1000), 500), true, "the threshold is a caller's to name");
});

test("the cache is bounded by entries", () => {
  const cache = new RetainedTextCache(3, 1024 * 1024);
  for (const key of ["a", "b", "c", "d"]) cache.set(key, "small", 10);
  assert.equal(cache.size(), 3, "the coldest entry is gone, not a fourth row in the Map");
  assert.equal(cache.get("a"), undefined, "and it is not answerable");
  assert.equal(cache.bytes(), 30, "the byte total moved with it");
});

test("the cache is bounded by bytes, and replacement counts a listing once", () => {
  const cache = new RetainedTextCache(100, 1000);
  cache.set("a", "x".repeat(100), 200);
  cache.set("b", "x".repeat(100), 200);
  assert.equal(cache.bytes(), 400);
  // The reader re-expands the same card and the cache replaces its entry.
  cache.set("a", "y".repeat(400), 800);
  assert.equal(cache.size(), 2, "the key is one entry, not two");
  assert.equal(cache.bytes(), 1000, "the old entry's bytes went, the new ones arrived, and nothing was double counted");
  cache.set("c", "z".repeat(100), 300);
  assert.ok(cache.bytes() <= 1000, `the byte bound bites, not the count (${cache.bytes()})`);
  assert.equal(cache.get("b"), undefined, "the coldest entry pays for the fattest one");
});

test("an entry larger than the whole budget is not kept", () => {
  const cache = new RetainedTextCache(24, 1024);
  cache.set("huge", "x".repeat(100_000), 200_000);
  assert.equal(cache.size(), 0, "the caller got its text; the cache declines to own it");
  assert.equal(cache.bytes(), 0, "and the accounting does not claim bytes the cache does not hold");
  cache.set("small", "ok", 4);
  assert.equal(cache.get("small"), "ok", "an oversized entry leaves the cache usable, not poisoned");
});

test("reading a key is a reason to keep it", () => {
  const cache = new RetainedTextCache(2, 1024);
  cache.set("a", "1", 10);
  cache.set("b", "2", 10);
  assert.equal(cache.get("a"), "1", "a read answers");
  cache.set("c", "3", 10);
  assert.equal(cache.get("b"), undefined, "the key nobody read is the one evicted");
  assert.equal(cache.get("a"), "1", "and the key that was read stays");
});

test("a byte total never goes negative across delete, replace and clear", () => {
  const cache = new RetainedTextCache(10, 4000);
  cache.set("a", "one", 100);
  cache.set("b", "two", 100);
  cache.delete("a");
  cache.delete("a");
  cache.delete("nope");
  cache.set("a", "one", 100);
  cache.clear();
  assert.equal(cache.bytes(), 0);
  assert.equal(cache.size(), 0);
});

test("the pressure report names what the expanded-content caches hold", () => {
  const cache = new RetainedTextCache(10, 1000);
  const before = contentCacheStats();
  cache.set("a", "x".repeat(50), 100);
  cache.set("b", "x".repeat(50), 100);
  registerContentCache(cache);
  const during = contentCacheStats();
  assert.ok(during.caches >= 1, "the registered cache is counted");
  assert.ok(during.entries >= 2, "the entries it holds are counted");
  assert.equal(during.bytes - before.bytes, 200, "so are the bytes: the probe's retained-thinking number is a fact");
  // The page's own memory pressure is the release the caches answer to.
  announceContentPressure();
  const after = contentCacheStats();
  assert.equal(after.bytes - before.bytes, 0, "a pressure report empties them");
  assert.equal(cache.size(), 0, "and the cards refill on the next expand, from the server");
  unregisterContentCache(cache);
});
