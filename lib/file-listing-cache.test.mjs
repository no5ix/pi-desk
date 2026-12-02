import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const {
  createDirectoryCache,
  childDirectoriesOf,
  ancestorDirectories,
  estimateListingBytes,
  PREFETCH_CONCURRENCY,
  MAX_CACHED_DIRECTORIES,
  MAX_CACHED_LISTING_BYTES,
  LISTING_SIZE_MAX_NODES,
  LISTING_TTL_MS,
} = await jiti.import("./file-listing-cache.ts");

/**
 * The tree's listings, fetched once.
 *
 * The server answers a warm directory in 12–26 ms; what the reader waits for is
 * the same directory asked twice — the development double effect, a refresh bump, a
 * folder collapsed and reopened, an expansion that races a prefetch. These
 * assertions are the three rules the cache is built on: in flight is enough, a
 * short window is not a lifetime, and a failure is never an answer.
 */

/**
 * The request tally, without the byte accounting.
 *
 * The stats object carries the cache's bytes beside the counters, and a whole-object
 * assertion here is about the request rules, not about a number that moves with the fixture.
 * The byte numbers are asserted by name in the checks that are about them.
 */
function tally(cache) {
  const { hits, fetches, inflightJoins, prefetched, staleRejected, invalidations, expired, evicted } = cache.stats();
  return { hits, fetches, inflightJoins, prefetched, staleRejected, invalidations, expired, evicted };
}

function counter() {
  const state = { calls: 0, inFlight: 0, maxInFlight: 0 };
  const fetch = (dir, delay = 5) => async () => {
    state.calls += 1;
    state.inFlight += 1;
    state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
    await new Promise((resolve) => setTimeout(resolve, delay));
    state.inFlight -= 1;
    return [{ dir }];
  };
  return { state, fetch };
}

test("two callers asking for one directory are one request", async () => {
  const cache = createDirectoryCache();
  const { state, fetch } = counter();
  const [a, b] = await Promise.all([cache.list("/p/src", false, fetch("/p/src")), cache.list("/p/src", false, fetch("/p/src"))]);
  assert.equal(state.calls, 1, "the second caller joined the running request");
  assert.equal(state.maxInFlight, 1);
  assert.deepEqual(a, b);
  assert.deepEqual(tally(cache), {
    hits: 0, fetches: 1, inflightJoins: 1, prefetched: 0, staleRejected: 0, invalidations: 0,
    expired: 0, evicted: 0,
  }, "the tally carries the bound's own counters from the first request");
});

test("a directory answered inside the window is not asked for again", async () => {
  const cache = createDirectoryCache(30);
  const { state, fetch } = counter();
  await cache.list("/p/src", false, fetch("/p/src"));
  const again = await cache.list("/p/src", false, fetch("/p/src"));
  assert.equal(state.calls, 1, "a folder collapsed and reopened answers at once");
  assert.deepEqual(again, [{ dir: "/p/src" }]);

  await cache.list("/p/src", true, fetch("/p/src/hidden-visible"));
  assert.equal(state.calls, 2, "showing hidden files is a different answer, not the cached one");

  await new Promise((resolve) => setTimeout(resolve, 40));
  await cache.list("/p/src", false, fetch("/p/src"));
  assert.equal(state.calls, 3, "the window ends and the next look is a fresh one");
});

test("peek answers a folder switch from the shelf, synchronously", async () => {
  // The tree switches folders in the click's own commit: the rows swap to the photograph
  // the cache already holds, instead of painting a skeleton for the length of a request.
  const cache = createDirectoryCache(30);
  const { fetch } = counter();

  assert.equal(cache.peek("/p", false), null, "a folder never listed has nothing to paint");
  await cache.list("/p", false, fetch("/p"));
  assert.deepEqual(cache.peek("/p", false), [{ dir: "/p" }], "a listed folder's photograph is there, with no request and no await");
  assert.equal(cache.peek("/p", true), null, "the hidden variant is a different photograph");

  cache.invalidate("/p");
  assert.equal(cache.peek("/p", false), null, "a write in the folder ends the photograph: no stale tree from the shelf");

  const running = cache.list("/p/new", false, fetch("/p/new", 20));
  assert.equal(cache.peek("/p/new", false), null, "a request in flight is not a peek answer — the caller asks normally and joins it");
  await running;
  assert.deepEqual(cache.peek("/p/new", false), [{ dir: "/p/new" }], "and it answers once the request has landed");

  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(cache.peek("/p/new", false), null, "the window ends, and the peek says so rather than serving the old photograph");
});

test("the tree's refresh asks again, and a failure is never an answer", async () => {
  const cache = createDirectoryCache();
  const { state, fetch } = counter();
  await cache.list("/p", false, fetch("/p"));
  await cache.list("/p", false, fetch("/p"), { force: true });
  assert.equal(state.calls, 2, "force is the tree's refresh: the window is not a lock");

  let failed = 0;
  const boom = () => {
    failed += 1;
    return Promise.reject(new Error("Access denied"));
  };
  await assert.rejects(cache.list("/p/secret", false, boom), /Access denied/);
  await assert.rejects(cache.list("/p/secret", false, boom), /Access denied/);
  assert.equal(failed, 2, "a refused directory stays retryable, not cached as an answer");
});

test("a prefetch fills the cache, at a bounded concurrency, and never in the foreground", async () => {
  const cache = createDirectoryCache();
  const state = { calls: 0, inFlight: 0, maxInFlight: 0 };
  const fetch = (dir) => {
    state.calls += 1;
    state.inFlight += 1;
    state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
    return new Promise((resolve) => setTimeout(() => {
      state.inFlight -= 1;
      resolve([{ dir }]);
    }, 12));
  };
  const dirs = ["/p/a", "/p/b", "/p/c", "/p/d", "/p/e", "/p/f", "/p/g"];
  await cache.prefetch(dirs, false, fetch);
  assert.equal(state.calls, dirs.length, "each prefetched directory was asked once");
  assert.ok(state.maxInFlight <= PREFETCH_CONCURRENCY, `the prefetch kept ${state.maxInFlight} requests in flight, the bound is ${PREFETCH_CONCURRENCY}`);

  const before = state.calls;
  const opened = await cache.list("/p/c", false, () => Promise.reject(new Error("should not fetch")));
  assert.deepEqual(opened, [{ dir: "/p/c" }], "the folder the reader opened is already answered");
  assert.equal(state.calls, before, "opening it cost no request");

  await cache.prefetch(["/p/a", "/p/z"], false, (dir) => (dir === "/p/z" ? Promise.reject(new Error("Access denied")) : Promise.resolve([{ dir }])));
  assert.equal(state.maxInFlight <= PREFETCH_CONCURRENCY, true);
  await assert.rejects(cache.list("/p/z", false, () => Promise.reject(new Error("Access denied"))), /Access denied/,
    "a prefetched refusal is swallowed by the prefetch and not cached as an answer");
  const seen = await cache.list("/p/z", false, () => Promise.resolve([{ dir: "reader" }]));
  assert.deepEqual(seen, [{ dir: "reader" }], "the reader who opens it asks for itself and sees the answer");
});

test("writing in a folder ends the window for it and for every listing above it", async () => {
  const cache = createDirectoryCache(60_000);
  const { state, fetch } = counter();
  await cache.list("/p", false, fetch("/p"));
  await cache.list("/p/src", false, fetch("/p/src"));
  await cache.list("/p/src/app", false, fetch("/p/src/app"));
  await cache.list("/p/docs", false, fetch("/p/docs"));
  assert.equal(state.calls, 4);

  cache.invalidate("/p/src/app");
  await cache.list("/p/src/app", false, fetch("/p/src/app"));
  await cache.list("/p/src", false, fetch("/p/src"));
  await cache.list("/p", false, fetch("/p"));
  assert.equal(state.calls, 7, "the file's directory and its ancestors answer afresh: a new file changes the parent's listing");
  await cache.list("/p/docs", false, fetch("/p/docs"));
  assert.equal(state.calls, 7, "a sibling folder keeps its answer");

  cache.invalidateTree("/p/src");
  await cache.list("/p/src/app", false, fetch("/p/src/app"));
  await cache.list("/p/src", false, fetch("/p/src"));
  await cache.list("/p", false, fetch("/p"));
  await cache.list("/p/docs", false, fetch("/p/docs"));
  assert.equal(state.calls, 9, "the subtree and the listings above it answer afresh; a sibling outside the subtree keeps its answer");
});

test("a mutation while a listing is in flight is not answered by the late photograph", async () => {
  // The race that put a stale folder on the screen: the tree invalidated
  // `/p/src` the moment a file was written in it, and the listing that was
  // already on its way landed in the cache *after* the invalidation and was
  // served for the whole window. An answer is only valid for the directory it
  // was read from.
  const cache = createDirectoryCache(60_000);
  let resolveFirst = null;
  const first = new Promise((resolve) => { resolveFirst = resolve; });
  const older = cache.list("/p/src", false, () => first);
  cache.invalidate("/p/src");
  resolveFirst([{ dir: "/p/src", entries: "before the write" }]);
  await older;

  const calls = { n: 0 };
  const fresh = await cache.list("/p/src", false, async () => {
    calls.n += 1;
    return [{ dir: "/p/src", entries: "after the write" }];
  });
  assert.equal(calls.n, 1, "the invalidated directory is asked for again");
  assert.deepEqual(fresh, [{ dir: "/p/src", entries: "after the write" }]);

  const settled = await cache.list("/p/src", false, () => Promise.reject(new Error("must not fetch")));
  assert.deepEqual(settled, [{ dir: "/p/src", entries: "after the write" }], "the fresh answer is what the cache holds, not the late one");
  assert.equal(cache.stats().staleRejected, 1, "the superseded answer is counted, so a probe can see it was dropped");
});

test("a refresh mid-request wins over the request that started first", async () => {
  // The reader pressed refresh while a listing was in flight. Two requests ran
  // for one directory and the *older* one finished last, so the refreshed
  // answer was overwritten by the pre-refresh photograph.
  const cache = createDirectoryCache(60_000);
  let resolveOlder = null;
  const older = cache.list("/p", false, () => new Promise((resolve) => { resolveOlder = resolve; }));
  const forced = cache.list("/p", false, async () => [{ dir: "/p", entries: "refreshed" }], { force: true });
  const refreshed = await forced;
  assert.deepEqual(refreshed, [{ dir: "/p", entries: "refreshed" }]);

  resolveOlder([{ dir: "/p", entries: "stale" }]);
  await older;

  const settled = await cache.list("/p", false, () => Promise.reject(new Error("must not fetch")));
  assert.deepEqual(settled, [{ dir: "/p", entries: "refreshed" }], "the older request that answered last did not repopulate the cache");
  assert.equal(cache.stats().staleRejected, 1);
});

test("two refreshes in a row are one refresh, and a write during a refresh retires its answer", async () => {
  const cache = createDirectoryCache(60_000);
  let calls = 0;
  let settle = null;
  const slow = () => new Promise((resolve) => {
    settle = () => {
      calls += 1;
      resolve([{ dir: "/p", calls }]);
    };
  });
  const first = cache.list("/p", false, slow, { force: true });
  const second = cache.list("/p", false, slow, { force: true });
  cache.invalidate("/p");
  settle();
  const both = await Promise.all([first, second]);
  assert.equal(calls, 1, "the second force joined the request the first force started");
  assert.deepEqual(both[0], both[1]);
  assert.equal(cache.stats().staleRejected, 1, "the answer that raced the write never reached the cache");

  const after = await cache.list("/p", false, async () => [{ dir: "/p", calls: 2 }]);
  assert.deepEqual(after, [{ dir: "/p", calls: 2 }], "the tree asks again and gets the fresh listing");
});

test("clear() retires an answer that is in flight, not only the ones on the shelf", async () => {
  const cache = createDirectoryCache(60_000);
  let resolveFirst = null;
  const older = cache.list("/p", false, () => new Promise((resolve) => { resolveFirst = resolve; }));
  cache.clear();
  resolveFirst([{ dir: "/p", entries: "before clear" }]);
  await older;
  const after = await cache.list("/p", false, async () => [{ dir: "/p", entries: "after clear" }]);
  assert.deepEqual(after, [{ dir: "/p", entries: "after clear" }]);
  assert.equal(cache.stats().staleRejected, 1);
});

test("a folder the reader re-enters mid-request joins the request already running", async () => {
  // Navigation is not a reason to ask twice: the first visit's request is
  // already on its way, and a second one for the same directory is the duplicate
  // the cache exists to prevent. What a *stale* answer may not do is publish
  // over a mutation — that is the two tests above.
  const cache = createDirectoryCache(60_000);
  let calls = 0;
  let settle = null;
  const visitOne = cache.list("/p/a", false, () => {
    calls += 1;
    return new Promise((resolve) => { settle = () => resolve([{ dir: "/p/a", visit: 1 }]); });
  });
  const visitTwo = cache.list("/p/a", false, () => {
    calls += 1;
    return Promise.reject(new Error("the second visit must not start a second request"));
  });
  settle();
  const both = await Promise.all([visitOne, visitTwo]);
  assert.equal(calls, 1);
  assert.deepEqual(both[0], both[1]);
  assert.equal(cache.stats().inflightJoins, 1);
});

test("the helpers name the tree's own shapes", () => {
  assert.deepEqual(ancestorDirectories("/p/src/app/file.ts"), ["/p/src/app", "/p/src", "/p", "/"]);
  const entries = [{ name: "src", isDir: true }, { name: "README.md", isDir: false }, { name: "app", isDir: true }];
  const nameOf = (e) => e.name;
  const isDirOf = (e) => e.isDir;
  assert.deepEqual(childDirectoriesOf(entries, "/p", nameOf, isDirOf), ["/p/src", "/p/app"]);
  assert.deepEqual(childDirectoriesOf(entries, "/", nameOf, isDirOf), ["/src", "/app"]);
});

// ---------------------------------------------------------------- the bound, not just the window
//
// A TTL is a window, not a bound: an expired listing is only ever replaced by a fresh
// answer for the *same* directory, so the folders a reader walks past on the way to the
// one they wanted are never replaced and never dropped. A day of exploration in a large
// repo is thousands of directories, each an array of every name in the folder, held for
// the rest of the page's life. These are the rules that keep the cache the size of the
// tree the reader is looking at.

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("an expired listing leaves the cache, and the reader's next look is a fresh request", async () => {
  const cache = createDirectoryCache(20);
  const { state, fetch } = counter();
  await cache.list("/p/src", false, fetch("/p/src"));
  assert.equal(cache.size().cached, 1, "the answer is on the shelf");
  await sleep(40);
  assert.equal(cache.peek("/p/src", false), null, "its window closed");
  assert.equal(cache.size().cached, 0, "and the entry is gone, not an expired row in the Map");
  assert.ok(cache.stats().expired >= 1, "the sweep is counted, so a probe can see it run");
  await cache.list("/p/src", false, fetch("/p/src"));
  assert.equal(state.calls, 2, "the directory is read again, as it should be");
});

test("the cache holds at most its bound, whatever the reader explored on the way", async () => {
  const max = 10;
  const cache = createDirectoryCache(LISTING_TTL_MS, max);
  const { fetch } = counter();
  const sizes = [];
  for (let i = 0; i < 60; i += 1) {
    const dir = `/p/dir${i}`;
    await cache.list(dir, false, fetch(dir));
    sizes.push(cache.size().cached);
  }
  assert.ok(
    Math.max(...sizes) <= max,
    `the cache never went over its bound across 60 directories (${Math.max(...sizes)} ≤ ${max})`,
  );
  assert.equal(cache.size().cached, max, "the listings that remain are the bound, not the day's walk");
  assert.ok(cache.stats().evicted >= 50, `the listings the bound gave back are counted (${cache.stats().evicted})`);
});

test("the bound evicts the listing nobody asked for, not the one the reader is standing on", async () => {
  const cache = createDirectoryCache(LISTING_TTL_MS, 3);
  const { fetch } = counter();
  for (const dir of ["/p/a", "/p/b", "/p/c"]) await cache.list(dir, false, fetch(dir));
  // The reader looks at /p/a again: that read is the reason it is not the next one to go.
  assert.ok(cache.peek("/p/a", false), "/p/a is on the shelf");
  await cache.list("/p/d", false, fetch("/p/d"));
  const held = cache.size().cached;
  assert.equal(held, 3, "one publish over the bound gives exactly one listing back");
  const calls = { n: 0 };
  const countFetch = (dir) => async () => { calls.n += 1; return [{ dir }]; };
  // The three that remain answer without a request; /p/b is the one the walk left behind.
  for (const dir of ["/p/a", "/p/c", "/p/d"]) {
    assert.ok(cache.peek(dir, false), `${dir} is kept: it was needed most recently`);
  }
  assert.equal(cache.peek("/p/b", false), null, "/p/b is the least recently needed listing, so it is the one that went");
  await cache.list("/p/b", false, countFetch("/p/b"));
  assert.equal(calls.n, 1, "and the folder the reader came back to is one warm request, not a lost tree");
});

test("the bound is configurable, and the default is the one the module names", async () => {
  const cache = createDirectoryCache();
  assert.equal(cache.size().max, MAX_CACHED_DIRECTORIES, "the tree's own cache reports the bound it keeps");
  assert.equal(createDirectoryCache(LISTING_TTL_MS, 4).size().max, 4, "a probe may ask for a smaller one");
  assert.ok(MAX_CACHED_DIRECTORIES >= 100, `the default is a tree, not a handful (${MAX_CACHED_DIRECTORIES})`);
});

test("requests in flight while the bound bites all answer, and none is dropped by eviction", async () => {
  const cache = createDirectoryCache(LISTING_TTL_MS, 2);
  const settle = [];
  const slow = (dir) => () => new Promise((resolve) => settle.push(() => resolve([{ dir }])));
  const running = ["/p/a", "/p/b", "/p/c"].map((dir) => cache.list(dir, false, slow(dir)));
  assert.equal(cache.size().inflight, 3, "three directories are being read");
  settle.forEach((done) => done());
  const answers = await Promise.all(running);
  assert.deepEqual(answers.map((entries) => entries[0].dir), ["/p/a", "/p/b", "/p/c"], "every caller got its own directory");
  assert.ok(cache.size().cached <= 2, `the cache is the bound once the requests land (${cache.size().cached})`);
  assert.equal(cache.size().inflight, 0, "and no request is left in flight");
  assert.equal(cache.peek("/p/c", false) !== null, true, "the newest answer is on the shelf");
});

test("an evicted listing is re-read, and a refresh of it is still a fresh read", async () => {
  const cache = createDirectoryCache(LISTING_TTL_MS, 2);
  const { state, fetch } = counter();
  for (const dir of ["/p/a", "/p/b", "/p/c"]) await cache.list(dir, false, fetch(dir));
  assert.equal(cache.peek("/p/a", false), null, "/p/a was evicted");
  await cache.list("/p/a", false, fetch("/p/a"));
  assert.equal(state.calls, 4, "the evicted folder is read again");
  await cache.list("/p/a", false, fetch("/p/a"), { force: true });
  assert.equal(state.calls, 5, "and a forced refresh of it asks again, bound or not");
});

test("eviction does not invalidate: a listing evicted mid-request is still a valid answer", async () => {
  const cache = createDirectoryCache(LISTING_TTL_MS, 2);
  let settleFirst = null;
  const first = cache.list("/p/a", false, () => new Promise((resolve) => { settleFirst = () => resolve([{ dir: "/p/a", v: 1 }]); }));
  // The bound evicts everything on the shelf while /p/a is in flight.
  for (const dir of ["/p/b", "/p/c", "/p/d"]) await cache.list(dir, false, async () => [{ dir }]);
  settleFirst();
  const answer = await first;
  assert.deepEqual(answer, [{ dir: "/p/a", v: 1 }], "the caller gets the listing it asked for");
  assert.ok(cache.peek("/p/a", false), "and the answer is on the shelf: eviction is not invalidation");
  assert.equal(cache.stats().staleRejected, 0, "nothing was rejected; no revision moved");
});

test("a prefetch fills the cache and stays inside the bound, at the same bounded concurrency", async () => {
  const max = 6;
  const cache = createDirectoryCache(LISTING_TTL_MS, max);
  const dirs = Array.from({ length: 40 }, (_, i) => `/p/d${i}`);
  let inFlight = 0;
  let maxInFlight = 0;
  await cache.prefetch(dirs, false, async (dir) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 3));
    inFlight -= 1;
    return [];
  });
  assert.equal(maxInFlight, PREFETCH_CONCURRENCY, "the prefetch's own concurrency rule is untouched");
  assert.equal(cache.stats().prefetched, dirs.length, "every directory was prefetched");
  assert.ok(cache.size().cached <= max, `and the cache is the bound afterwards (${cache.size().cached} ≤ ${max})`);
});

test("the whole tree is invalidated, tree-invalidated and cleared with a bounded cache", async () => {
  const cache = createDirectoryCache(LISTING_TTL_MS, 8);
  const { fetch } = counter();
  for (const dir of ["/p", "/p/src", "/p/src/app", "/p/src/app/x", "/p/other"]) {
    await cache.list(dir, false, fetch(dir));
  }
  cache.invalidate("/p/src/app/file.ts");
  // The folder, its listings, and every listing above it that shows it.
  assert.equal(cache.peek("/p/src/app", false), null);
  assert.equal(cache.peek("/p/src", false), null);
  assert.equal(cache.peek("/p", false), null);
  assert.ok(cache.peek("/p/other", false), "a listing that does not show the folder keeps its answer");
  cache.invalidateTree("/p/src");
  assert.equal(cache.peek("/p/src/app/x", false), null, "the tree's own rule reaches every listing below");
  assert.ok(cache.peek("/p/other", false));
  cache.clear();
  assert.equal(cache.size().cached, 0, "clear is still everything, bound included");
});

test("repeated exploration of unique directories keeps the cache flat", async () => {
  const max = 25;
  const cache = createDirectoryCache(30, max);
  const { fetch } = counter();
  const samples = [];
  for (let round = 0; round < 6; round += 1) {
    for (let i = 0; i < 50; i += 1) {
      const dir = `/p/r${round}/dir${i}`;
      await cache.list(dir, false, fetch(dir));
    }
    samples.push(cache.size().cached);
  }
  assert.ok(Math.max(...samples) <= max, `six rounds of 50 new directories: ${samples.join(",")} ≤ ${max}`);
  assert.equal(cache.size().inflight, 0, "no request was left behind");
  const stats = cache.stats();
  assert.ok(stats.expired > 0 && stats.evicted > 0, `both sweeps ran: expired=${stats.expired} evicted=${stats.evicted}`);
});

// ---------------------------------------------------------------------------
// The byte budget.
//
// `MAX_CACHED_DIRECTORIES` counts directories, and a directory is not a unit of memory.
// The arithmetic behind 300 is honest for ordinary folders (a 58 KB folder is 840 entries)
// and a fiction for the one folder the reader expands once: a generated `dist/` with tens of
// thousands of entries is tens of megabytes of name objects, and it fits in 300 slots. These
// checks are the bound in the dimension that matters.
// ---------------------------------------------------------------------------

/** A listing of `count` entries shaped like the tree's own rows. */
const listing = (dir, count, pad = 0) =>
  Array.from({ length: count }, (_, i) => ({
    name: `file-${i}${"x".repeat(pad)}`,
    path: `${dir}/file-${i}${"x".repeat(pad)}`,
    type: "file",
    size: i,
    mtimeMs: 1_700_000_000_000 + i,
  }));

test("the estimate is the listing's own shape, not a fixed guess", () => {
  const small = listing("/p", 10);
  const big = listing("/p", 100);
  assert.ok(estimateListingBytes(big) > estimateListingBytes(small) * 6, "bytes scale with the entries");
  assert.ok(estimateListingBytes(listing("/p", 10, 500)) > estimateListingBytes(small), "a long name is real memory");
  assert.equal(estimateListingBytes([]) > 0, true, "an empty array is still an array");
  assert.ok(estimateListingBytes([{ name: "a", child: { name: "b", child: null } }]) > 0, "nested values are counted");
  const cyclic = { name: "loop" };
  cyclic.self = cyclic;
  assert.ok(Number.isFinite(estimateListingBytes([cyclic])), "a cycle does not hang the estimate");
  assert.ok(estimateListingBytes([{ name: "a" }], 2) <= estimateListingBytes([{ name: "a" }]), "the node cap truncates, it never inflates");
  assert.equal(estimateListingBytes(null), 0);
});

test("the byte budget bounds the cache, not only its entry count", async () => {
  const maxBytes = 40_000;
  const cache = createDirectoryCache(LISTING_TTL_MS, 300, maxBytes);
  for (let i = 0; i < 10; i += 1) {
    const dir = `/p/d${i}`;
    await cache.list(dir, false, async () => listing(dir, 60));
  }
  const size = cache.size();
  assert.ok(size.cachedBytes <= maxBytes, `the held bytes stay inside the budget (${size.cachedBytes})`);
  assert.ok(size.cached < 10, `the byte budget evicted before the count bound did (${size.cached} of 10)`);
  assert.ok(cache.stats().evicted > 0, "and the evictions are counted, so a probe sees the budget bite");
  assert.equal(size.maxBytes, maxBytes, "the budget a probe reads is the budget in force");
});

test("a directory larger than the whole budget is returned and not kept", async () => {
  const cache = createDirectoryCache(LISTING_TTL_MS, 300, 1000);
  const dir = "/p/generated";
  const entries = await cache.list(dir, false, async () => listing(dir, 500));
  assert.equal(entries.length, 500, "the reader gets their folder: the budget never truncates the answer");
  assert.equal(cache.size().cached, 0, "and the cache declines to be its owner");
  assert.equal(cache.size().cachedBytes, 0, "so the listing costs the page nothing after the caller is done with it");
  assert.equal(cache.stats().oversized, 1, "the refusal is a number, not a comment");

  const again = await cache.list(dir, false, async () => listing(dir, 500));
  assert.equal(again.length, 500, "a second visit asks again: an oversized folder is not cached, not poisoned");
  assert.equal(cache.stats().oversized, 2);
});

test("a refreshed listing replaces the old one's bytes, and does not add to them", async () => {
  const cache = createDirectoryCache(LISTING_TTL_MS, 300, 10 * 1024 * 1024);
  const dir = "/p/src";
  await cache.list(dir, false, async () => listing(dir, 10));
  const before = cache.size().cachedBytes;
  assert.equal(before, estimateListingBytes(listing(dir, 10)), "the estimate is the published listing's own");
  await cache.list(dir, false, async () => listing(dir, 200), { force: true });
  const after = cache.size();
  assert.equal(after.cached, 1, "one directory, one listing");
  assert.equal(after.cachedBytes, estimateListingBytes(listing(dir, 200)), "the folder's bytes are the new listing's, not the sum of both");
  assert.ok(after.cachedBytes > before);
});

test("the byte budget evicts the least recently needed folder, not the one just read", async () => {
  const probe = createDirectoryCache(LISTING_TTL_MS, 300, 10 * 1024 * 1024);
  await probe.list("/p/a", false, async () => listing("/p/a", 10));
  const one = estimateListingBytes(listing("/p/a", 10));
  // A budget for exactly two of these listings.
  const cache = createDirectoryCache(LISTING_TTL_MS, 300, one * 2);
  await cache.list("/p/a", false, async () => listing("/p/a", 10));
  await cache.list("/p/b", false, async () => listing("/p/b", 10));
  // Reading a is the reader's news: it moves to the back of the LRU.
  assert.equal(cache.peek("/p/a", false)?.length, 10, "the folder the reader is standing in is the last to go");
  await cache.list("/p/c", false, async () => listing("/p/c", 10));
  assert.equal(cache.size().cached, 2);
  assert.equal(cache.peek("/p/b", false), null, "the folder nobody asked for is the one the budget spent");
  assert.notEqual(cache.peek("/p/a", false), null, "the folder the reader read stays");
  assert.notEqual(cache.peek("/p/c", false), null);
});

test("an expired listing gives its bytes back", async () => {
  const cache = createDirectoryCache(5, 300, 10 * 1024 * 1024);
  await cache.list("/p/a", false, async () => listing("/p/a", 20));
  await cache.list("/p/b", false, async () => listing("/p/b", 20));
  assert.ok(cache.size().cachedBytes > 0);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(cache.peek("/p/a", false), null, "its window closed");
  assert.equal(cache.size().cachedBytes, estimateListingBytes(listing("/p/b", 20)), "and the bytes went with it, not with the whole cache");
  assert.ok(cache.stats().expired >= 1);
});

test("invalidating a directory subtracts its bytes, and an in-flight answer cannot repopulate them", async () => {
  const cache = createDirectoryCache(LISTING_TTL_MS, 300, 10 * 1024 * 1024);
  const dir = "/p/src";
  await cache.list(dir, false, async () => listing(dir, 30));
  // Exactly what the tree does after a write: the folder and its ancestors (`invalidate`),
  // and everything below it (`invalidateTree`).
  cache.invalidate("/p/src/deep");
  cache.invalidateTree("/p/src/deep");
  assert.equal(cache.size().cachedBytes, 0, "a change below a folder retires the folder's listing and its bytes");
  assert.equal(cache.size().cached, 0);

  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const running = cache.list(dir, false, async () => { await gate; return listing(dir, 99); });
  cache.invalidate(dir);
  release();
  await running;
  assert.equal(cache.size().cachedBytes, 0, "the answer that raced the write is dropped, and it never writes bytes back");
  assert.equal(cache.stats().staleRejected, 1);
});

test("concurrent callers of one directory publish one listing with one byte count", async () => {
  const cache = createDirectoryCache(LISTING_TTL_MS, 300, 10 * 1024 * 1024);
  const dir = "/p/src";
  const [a, b] = await Promise.all([
    cache.list(dir, false, async () => listing(dir, 40)),
    cache.list(dir, false, async () => listing(dir, 40)),
  ]);
  assert.deepEqual(a, b);
  assert.equal(cache.size().cached, 1);
  assert.equal(cache.size().cachedBytes, estimateListingBytes(listing(dir, 40)), "two callers, one listing, counted once");
});

test("a prefetch respects the byte budget as surely as a reader walking the tree", async () => {
  const dirs = Array.from({ length: 12 }, (_, i) => `/p/d${i}`);
  const one = estimateListingBytes(listing("/p/d0", 40));
  const cache = createDirectoryCache(LISTING_TTL_MS, 300, one * 3);
  await cache.prefetch(dirs, false, (dir) => Promise.resolve(listing(dir, 40)));
  const size = cache.size();
  // Twelve folders of roughly the estimate's size, a budget for three: the cache holds a
  // handful, not the tree. (The folders' own paths differ by a character, so the byte
  // figures are not exactly equal and the count is a range, not a digit.)
  assert.ok(size.cached >= 1 && size.cached <= 3, `the prefetch fills the budget and stops there (${size.cached})`);
  assert.ok(size.cachedBytes <= one * 3, `the held bytes are inside the budget (${size.cachedBytes})`);
  assert.ok(cache.stats().evicted > 0, "and the evictions are counted");
  assert.equal(size.inflight, 0, "no request is left behind");
  assert.equal(cache.stats().prefetched, dirs.length, "every directory was asked for, at the prefetch's own concurrency");
});

test("clear empties the bytes, and an in-flight answer from before the clear adds none back", async () => {
  const cache = createDirectoryCache(LISTING_TTL_MS, 300, 10 * 1024 * 1024);
  await cache.list("/p/a", false, async () => listing("/p/a", 25));
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const running = cache.list("/p/b", false, async () => { await gate; return listing("/p/b", 25); });
  cache.clear();
  assert.equal(cache.size().cachedBytes, 0, "clear leaves no bytes claimed");
  assert.equal(cache.size().cached, 0);
  release();
  await running;
  assert.equal(cache.size().cachedBytes, 0, "the answer from the world before the clear is retired, bytes and all");
  assert.equal(cache.size().cached, 0);
  assert.equal(cache.stats().staleRejected, 1);
});

test("the tree's own cache reports both bounds it keeps", () => {
  const size = directoryCacheSize();
  assert.equal(size.max, MAX_CACHED_DIRECTORIES, "the count bound is reported");
  assert.equal(size.maxBytes, MAX_CACHED_LISTING_BYTES, "and so is the byte budget");
  assert.equal(createDirectoryCache(LISTING_TTL_MS, 4, 1000).size().maxBytes, 1000, "a probe may ask for a smaller one");
});

/** The app's own cache instance, through the module the panel imports. */
function directoryCacheSize() {
  return createDirectoryCache().size();
}
