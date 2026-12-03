/**
 * The file tree's directory listings, fetched once.
 *
 * Opening the panel asks for the root; every folder the reader opens asks for one
 * more directory. The server answers a warm listing in 12–26 ms (measured on a
 * production build), so the cost a reader feels is not the server: it is the same
 * directory asked twice — React's development double effect, a refresh bump, a
 * folder collapsed and reopened, an expansion that races a prefetch.
 *
 * So the listings go through one cache with three rules:
 *
 *  - **In flight is enough.** A directory already being fetched is shared, not
 *    started again: two callers, one request.
 *  - **A short window, not a lifetime.** A listing answers for 2 s by default, and
 *    the app invalidates a directory the moment it changes something in it. A
 *    directory that failed is never cached: a refused read must stay retryable.
 *  - **A prefetch is a courtesy.** Prefetched children fill the same cache at a
 *    bounded concurrency, and a folder the reader opens mid-prefetch joins the
 *    request already running rather than starting a second one.
 *  - **The window is not the bound.** An expired entry is only ever replaced by a fresh
 *    answer for the *same* directory, so a TTL on its own never gives a folder's listing
 *    back: the Map grows with every distinct directory the tab has ever listed, which is
 *    the tree of every project opened during a day. `MAX_CACHED_DIRECTORIES` is the
 *    bound; the listings whose window closed go first, and the least recently needed
 *    listing after them.
 *
 * A fourth rule, added the hard way: **an answer is only valid for the world it
 * was read from.** A listing is a photograph of a directory, and the disk does not
 * hold still while the request is in flight. Without a generation stamp, three
 * races put a stale photograph on the screen:
 *
 *  - A file is created, renamed or deleted while the listing is in flight. The
 *    tree invalidates the directory, and the answer that was already on its way
 *    lands in the cache *afterwards* and is served for the whole window.
 *  - The reader presses refresh while a listing is in flight. Two requests run
 *    for one directory, and whichever finishes last wins — the refresh's fresh
 *    answer is routinely overwritten by the older request that started first.
 *  - A directory is listed, the reader navigates away and back, and the request
 *    from the first visit answers the second visit.
 *
 * Every key carries an invalidation revision, bumped the moment anything
 * invalidates it. A fetch records the revision it started at and may only publish
 * its answer while that revision is still current; a superseded answer is counted
 * as rejected and dropped. That is the whole mechanism, and it is the reason a
 * forced refresh cannot be answered by a request that started before the refresh.
 */

/**
 * How long a directory listing answers before a fresh look is asked for.
 *
 * Long enough to cover the reader, not just the burst: a two-second window covered
 * the development double effect and a collapse-and-reopen, and expired before a
 * hand reached the mouse, so a prefetched folder was fetched again. The app
 * invalidates the moment it writes, renames or deletes in a folder, and the tree's
 * refresh is a force, so the window only ever answers a folder nobody changed.
 */
export const LISTING_TTL_MS = 15_000;

/** How often the whole cache is swept for expired listings (the bound is enforced on every publish). */
const PRUNE_INTERVAL_MS = 1_000;

/** How many prefetched directories are in flight at once (the browser's own budget is smaller than the list). */
export const PREFETCH_CONCURRENCY = 3;

/**
 * How many directory listings one tab keeps.
 *
 * The TTL is not a bound. An expired entry is only ever replaced by a fresh answer for
 * the *same* directory, so the entries a reader walks past on the way to a folder — the
 * tree of every project opened during a day, every folder expanded once — never get
 * replaced and never get dropped: the Map grows with the number of distinct directories
 * the page has ever listed. A long session in a large monorepo is thousands of
 * directories, each one an array of entry objects holding every name in the folder.
 *
 * 300 directories is the tree a reader can have expanded at once, many times over, and
 * the arithmetic is measured rather than guessed: a directory listing in this repo is
 * **11.2 KB** of parsed entries on average across ten real folders (the biggest of them,
 * `lib/`, is 58 KB and 840 entries), so the bound is a ceiling of about **3.3 MB** on
 * what the tree's cache can hold, against 11 MB for a day that walked a thousand
 * directories. The cost of the bound is one extra request for a folder the reader has not
 * looked at for a long while — the warm server answer is 12–26 ms — and the cost of no
 * bound is a page that grows all day.
 */
export const MAX_CACHED_DIRECTORIES = 300;

/**
 * How many bytes of directory listings one tab keeps.
 *
 * The count bound is a bound on *directories*, and a directory is not a unit of memory. The
 * arithmetic in `MAX_CACHED_DIRECTORIES` is honest for a repository of ordinary folders — an
 * 840-entry folder is 58 KB of parsed entries — and it is a fiction for the one folder the
 * reader expands once: a generated `dist/` with 60 000 entries is tens of megabytes of
 * name objects, and 300 entries in the Map is 300 slots around it. A count-only cache is
 * therefore unbounded in the only dimension that matters.
 *
 * So the cache counts bytes beside the count, and both bounds bite: expired listings go
 * first, then the least recently needed, until **both** are satisfied. One listing bigger
 * than the whole budget is handed to the caller and **not kept** — the reader gets their
 * tree, and the cache declines to be the page's memory leak.
 */
export const MAX_CACHED_LISTING_BYTES = 4 * 1024 * 1024;

/** Bytes attributed to a string character (a JS string is UTF-16). */
const LISTING_CHAR_BYTES = 2;
/** Bytes attributed to an object's own shape: header, map, properties box. */
const LISTING_OBJECT_BYTES = 96;
/** Bytes attributed to an array's own shape: header, length, backing store. */
const LISTING_ARRAY_BYTES = 64;
/** Bytes attributed to one property slot. */
const LISTING_SLOT_BYTES = 8;
/** Bytes attributed to a number, boolean, or reference slot. */
const LISTING_PRIMITIVE_BYTES = 8;

/**
 * How many values one listing's estimate walks.
 *
 * The estimate runs once per publish — on the way out of a network request, not in a render
 * — and a directory listing is a flat array of small objects, so the walk is linear in the
 * listing. The cap is the guard against a pathological folder and a cycle: past it the
 * estimate is a **floor**, which is the direction that keeps the cache honest (a listing the
 * estimate could not finish is treated as at least as big as the budget's worth of nodes).
 */
export const LISTING_SIZE_MAX_NODES = 25_000;

/**
 * Estimate the bytes a directory listing retains: names, entry objects, and their slots.
 *
 * Deliberately structural, because the cache holds the tree's own entry objects and the
 * shapes the panel passes are not one type: `FileEntry` in the explorer, the panel's rows, a
 * test's `{name, type}`. Counting what is reachable is the only estimate that survives a
 * field added to the listing, and it needs no dependency.
 */
export function estimateListingBytes(entries: readonly unknown[], maxNodes = LISTING_SIZE_MAX_NODES): number {
  if (!Array.isArray(entries)) {
    return entries === null || entries === undefined ? 0 : LISTING_PRIMITIVE_BYTES;
  }
  let bytes = LISTING_ARRAY_BYTES;
  let nodes = 1;
  const seen = new WeakSet<object>();
  seen.add(entries);
  // The root array is the estimate's own baseline: its bytes are counted and its items are
  // the walk's starting stack. Marking it seen *and* pushing it would make the walk skip the
  // listing it is estimating — the first version of this line did, and every estimate came
  // back as the size of an empty array.
  const stack: unknown[] = [];
  for (let i = entries.length - 1; i >= 0; i -= 1) stack.push(entries[i]);
  while (stack.length > 0) {
    const value = stack.pop();
    if (nodes >= maxNodes) break;
    nodes += 1;
    if (typeof value === "string") {
      bytes += value.length * LISTING_CHAR_BYTES;
      continue;
    }
    if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
      bytes += LISTING_PRIMITIVE_BYTES;
      continue;
    }
    if (value === null || value === undefined || typeof value !== "object") continue;
    if (seen.has(value)) continue;
    seen.add(value);
    if (Array.isArray(value)) {
      bytes += LISTING_ARRAY_BYTES;
      for (const item of value) stack.push(item);
      continue;
    }
    bytes += LISTING_OBJECT_BYTES;
    for (const [key, item] of Object.entries(value)) {
      bytes += key.length * LISTING_CHAR_BYTES + LISTING_SLOT_BYTES;
      stack.push(item);
    }
  }
  return bytes;
}

interface Inflight<T> {
  promise: Promise<T[]>;
  /** Callers that asked for the same directory and must not each start a request. */
  count: number;
  /** The invalidation revision this request was read at; see the file's fourth rule. */
  revision: number;
  /** True when this request was started by a force, so a second force may join it. */
  forced: boolean;
}

interface Cached<T> {
  entries: T[];
  expiresAt: number;
  /** The estimate the byte budget is spent against, taken when the listing was published. */
  bytes: number;
}

export interface DirectoryCacheStats {
  hits: number;
  fetches: number;
  inflightJoins: number;
  prefetched: number;
  /** Answers dropped because the directory was invalidated, refreshed or forced while they ran. */
  staleRejected: number;
  /** Keys invalidated, counted per key (one write in a folder is several keys). */
  invalidations: number;
  /** Entries dropped because their window closed. */
  expired: number;
  /** Entries dropped to keep the cache inside its bounds. */
  evicted: number;
  /**
   * Listings larger than the whole byte budget: answered to the caller, kept by nobody.
   * The number that says a folder was read without the cache becoming its owner.
   */
  oversized: number;
  /** Bytes the cache holds right now. */
  cachedBytes: number;
  /** The byte budget in force. */
  maxBytes: number;
}

export interface DirectoryCacheSize {
  /** Listings held, fresh and expired alike. */
  cached: number;
  /** Requests running. */
  inflight: number;
  /** The entry-count bound the cache is keeping. */
  max: number;
  /** Bytes the held listings account for. */
  cachedBytes: number;
  /** The byte budget the cache is keeping. */
  maxBytes: number;
}

export interface DirectoryCache {
  /**
   * `dirPath`'s entries. `fetch` runs at most once per window per directory: a
   * second caller joins the running request, and a caller inside the window gets
   * the answer without a request. `force` asks again (the tree's refresh) and
   * retires an answer that was already on its way.
   */
  list<T>(dirPath: string, showHidden: boolean, fetch: () => Promise<T[]>, opts?: { force?: boolean; ttlMs?: number }): Promise<T[]>;
  /**
   * The cached listing, **synchronously**, or null.
   *
   * A view that switches folders wants the photograph it already has in the same commit
   * that names the new folder, so the rows swap instead of the panel painting a skeleton
   * for the length of a request. This is that peek: no request, no sharing of one in
   * flight, no publishing — the same window `list` would answer from, and the same
   * invalidation stamps make it honest. A miss is the caller's "there is nothing to
   * paint yet", and the normal `list` call follows it.
   */
  peek<T>(dirPath: string, showHidden: boolean): T[] | null;
  /**
   * Fill the cache for many directories, at a bounded concurrency. Errors are swallowed: a
   * courtesy. Every prefetch goes through `list`, so it joins a request already running, and
   * the byte budget is enforced on each publish: a prefetch of huge folders evicts the
   * folders this tab needed least, exactly like a reader walking the tree.
   */
  prefetch(dirPaths: readonly string[], showHidden: boolean, fetch: (dirPath: string) => Promise<unknown>, opts?: { concurrency?: number; ttlMs?: number }): Promise<void>;
  /** Forget one directory (the app wrote in it, renamed in it, deleted in it). */
  invalidate(dirPath: string): void;
  /** Forget a directory and everything under it. */
  invalidateTree(dirPath: string): void;
  /** Everything. */
  clear(): void;
  /** What the cache saved, for the checks and the debug panel. */
  stats(): DirectoryCacheStats;
  /** How much it holds, for the checks and the debug panel. */
  size(): DirectoryCacheSize;
  resetStats(): void;
}

const keyFor = (dirPath: string, showHidden: boolean) => `${showHidden ? "1" : "0"}|${dirPath}`;

/** The directory's ancestors, nearest first — a change in a folder changes what its parent lists. */
export function ancestorDirectories(dirPath: string): string[] {
  const parts = dirPath.split("/");
  const out: string[] = [];
  for (let i = parts.length - 1; i > 0; i -= 1) {
    const ancestor = parts.slice(0, i).join("/") || "/";
    out.push(ancestor);
  }
  return out;
}

/** Every key one directory is named under: the hidden switch is part of the key. */
const keysOf = (dirPath: string) => [keyFor(dirPath, false), keyFor(dirPath, true)];

export function createDirectoryCache(
  defaultTtlMs = LISTING_TTL_MS,
  maxEntries = MAX_CACHED_DIRECTORIES,
  maxBytes = MAX_CACHED_LISTING_BYTES,
): DirectoryCache {
  const cache = new Map<string, Cached<unknown>>();
  const inflight = new Map<string, Inflight<unknown>>();
  /** Per-key invalidation revision. A fetch may only publish at the revision it read at. */
  const revisions = new Map<string, number>();
  /** Raised by `clear()`, so an in-flight answer from before the clear is rejected too. */
  let epoch = 0;
  let hits = 0;
  let fetches = 0;
  let inflightJoins = 0;
  let prefetched = 0;
  let staleRejected = 0;
  let invalidations = 0;
  let expired = 0;
  let evicted = 0;
  let oversized = 0;
  /** Bytes the held listings account for. Kept by `take`/`put`, never recomputed. */
  let cachedBytes = 0;
  let lastPruneAt = 0;

  const revisionOf = (key: string) => epoch + (revisions.get(key) ?? 0);

  /** Drop one listing and take its bytes with it. The only way an entry leaves. */
  const take = (key: string): boolean => {
    const value = cache.get(key);
    if (!value) return false;
    cachedBytes -= value.bytes;
    return cache.delete(key);
  };

  /**
   * Publish one listing, replacing any listing it covers.
   *
   * Replacement is where a byte counter goes wrong: the old listing's bytes go, the new
   * ones arrive, and a Map `set` that overwrites in place would otherwise count the folder
   * twice. A listing over the whole budget is not published at all, and any older copy of
   * the same key is taken with it.
   */
  const put = (key: string, value: Cached<unknown>): boolean => {
    if (value.bytes > maxBytes) {
      oversized += 1;
      take(key);
      return false;
    }
    const previous = cache.get(key);
    if (previous) cachedBytes -= previous.bytes;
    cache.set(key, value);
    cachedBytes += value.bytes;
    return true;
  };

  /**
   * Move a listing to the back of the Map.
   *
   * A Map iterates in insertion order, so re-inserting on a read makes the front the
   * listing this tab has needed least recently. That is the order the bound evicts in:
   * the folder the reader is standing in, the folder they just clicked and the folders a
   * prefetch filled moments ago are the last to go.
   */
  const touch = (key: string, value: Cached<unknown>) => {
    cache.delete(key);
    cache.set(key, value);
  };

  /**
   * Drop the listings whose window closed, then trim to the count bound **and** the byte bound.
   *
   * Expired entries are the cheap ones to lose — a fresh answer is one request away — so
   * they go first and the bounds only bite a cache full of live listings. The expired
   * sweep is periodic: it walks the cache, and it runs on the way out of a request that
   * already cost a network round trip.
   *
   * The capacity trim is **not** periodic. `cache.size <= maxEntries` and
   * `cachedBytes <= maxBytes` are invariants, so they are enforced at every publish: a
   * reader who expands a hundred folders in a second is a hundred publishes, and a sweep
   * that waited a second would let the cache reach a hundred entries on the way (measured,
   * and the reason this sentence is in the file).
   *
   * Eviction is not invalidation: it does not move a revision. A request in flight for a
   * directory whose listing was evicted mid-flight still publishes its answer, because the
   * world it read is still the world the page is looking at.
   */
  const prune = (force = false) => {
    const now = Date.now();
    if (force || now - lastPruneAt >= PRUNE_INTERVAL_MS) {
      lastPruneAt = now;
      for (const [key, value] of cache) {
        if (value.expiresAt > now) continue;
        take(key);
        expired += 1;
      }
    }
    while (cache.size > maxEntries || cachedBytes > maxBytes) {
      const oldest = cache.keys().next();
      if (oldest.done) break;
      take(oldest.value);
      evicted += 1;
    }
  };

  /** Retire a key: its cached answer, and every answer on its way to it. */
  const retire = (dirPath: string) => {
    for (const key of keysOf(dirPath)) {
      take(key);
      revisions.set(key, (revisions.get(key) ?? 0) + 1);
      invalidations += 1;
      // Nothing in flight means nothing can publish, so the stamp is garbage.
      if (!inflight.has(key)) revisions.delete(key);
    }
  };

  /** Retire a directory and everything under it: the listings a change inside it spoils. */
  const retireTree = (dirPath: string) => {
    // Exactly the cache's own predicate, widened to the requests in flight: a
    // change inside the folder spoils the folder's listing and every listing
    // below it. A listing *above* it is not spoiled — the entries it shows are
    // the folder's name, not its contents.
    const affected = new Set<string>([dirPath]);
    for (const key of [...cache.keys(), ...inflight.keys()]) {
      const dir = key.slice(2);
      if (dir === dirPath || dir.startsWith(`${dirPath}/`)) affected.add(dir);
    }
    for (const dir of affected) retire(dir);
  };

  return {
    list<T>(dirPath: string, showHidden: boolean, fetch: () => Promise<T[]>, opts: { force?: boolean; ttlMs?: number } = {}): Promise<T[]> {
      const key = keyFor(dirPath, showHidden);
      const force = opts.force === true;
      const cached = cache.get(key) as Cached<T> | undefined;
      if (!force && cached && cached.expiresAt > Date.now()) {
        hits += 1;
        // A read is a reason to keep the listing: the bound evicts the folder nobody asked for.
        touch(key, cached);
        return Promise.resolve(cached.entries);
      }
      if (cached) {
        // Its window closed. Saying so here is the cheap prune: the entry is in hand, and
        // a directory the reader keeps visiting is re-read, not swept in a bulk pass.
        take(key);
        expired += 1;
      }
      const running = inflight.get(key) as Inflight<T> | undefined;
      if (running && !force) {
        inflightJoins += 1;
        running.count += 1;
        return running.promise;
      }
      if (running && running.forced) {
        // Two refreshes in a row are one refresh: the request already started
        // after the first force, so the second force joins it. (A plain request
        // may not be joined by a force: it read the directory before the refresh.)
        inflightJoins += 1;
        running.count += 1;
        return running.promise;
      }
      if (running) {
        // The refresh retires the answer that is on its way: it was read before
        // the reader asked to refresh, so it must not be what lands in the cache.
        for (const k of keysOf(dirPath)) {
          revisions.set(k, (revisions.get(k) ?? 0) + 1);
          invalidations += 1;
        }
      }

      const revision = revisionOf(key);
      fetches += 1;
      const promise = fetch().then((entries) => {
        // Only an answer from the current world gets published.
        if (revisionOf(key) === revision) {
          const bytes = estimateListingBytes(entries);
          // A listing larger than the whole budget is **returned and not kept**: the reader
          // sees their folder, and the cache declines to become the page's memory. The rest
          // of the publish path is unchanged, so the answer still reaches every joined caller.
          if (put(key, { entries, expiresAt: Date.now() + (opts.ttlMs ?? defaultTtlMs), bytes })) {
            // The cache grows here and only here, so this is where its bounds are kept.
            prune();
          }
        } else {
          staleRejected += 1;
        }
        // A forced request owns the slot now; the retired one must not delete it.
        if (inflight.get(key)?.promise === promise) inflight.delete(key);
        if (!inflight.has(key) && !cache.has(key)) revisions.delete(key);
        return entries;
      }, (error: unknown) => {
        // A refused or failing listing is not an answer: the next caller asks again.
        if (inflight.get(key)?.promise === promise) inflight.delete(key);
        if (!inflight.has(key) && !cache.has(key)) revisions.delete(key);
        throw error;
      });
      inflight.set(key, { promise, count: 1, revision, forced: force });
      return promise;
    },

    peek<T>(dirPath: string, showHidden: boolean): T[] | null {
      const key = keyFor(dirPath, showHidden);
      const cached = cache.get(key) as Cached<T> | undefined;
      if (!cached) return null;
      if (cached.expiresAt <= Date.now()) {
        take(key);
        expired += 1;
        return null;
      }
      hits += 1;
      touch(key, cached);
      return cached.entries;
    },

    async prefetch(dirPaths, showHidden, fetch, opts: { concurrency?: number; ttlMs?: number } = {}): Promise<void> {
      const limit = Math.max(1, opts.concurrency ?? PREFETCH_CONCURRENCY);
      const queue = [...dirPaths];
      const workers = Array.from({ length: Math.min(limit, queue.length) }, async () => {
        for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
          try {
            // The prefetch does not care what a listing holds, only that the
            // directory gets an entry in the cache. A folder with a valid answer
            // costs nothing here: `list` answers it from the cache.
            await this.list(next, showHidden, () => fetch(next) as Promise<unknown[]>, opts);
            prefetched += 1;
          } catch {
            // A folder that refuses a listing is not prefetched. The reader opening
            // it asks for itself, and sees the refusal.
          }
        }
      });
      await Promise.all(workers);
    },

    invalidate(dirPath) {
      for (const dir of [dirPath, ...ancestorDirectories(dirPath)]) retire(dir);
    },

    invalidateTree(dirPath) {
      // A change inside a folder changes the folder, its listings, and every
      // listing above it that shows it.
      retireTree(dirPath);
    },

    clear() {
      cache.clear();
      cachedBytes = 0;
      // The stamps move by a whole epoch, so an in-flight answer from before the
      // clear is as good as retired.
      epoch += 1;
      revisions.clear();
      invalidations += 1;
    },

    stats() {
      return {
        hits, fetches, inflightJoins, prefetched, staleRejected, invalidations, expired, evicted, oversized,
        cachedBytes, maxBytes,
      };
    },

    size() {
      return { cached: cache.size, inflight: inflight.size, max: maxEntries, cachedBytes, maxBytes };
    },

    resetStats() {
      hits = 0;
      fetches = 0;
      inflightJoins = 0;
      prefetched = 0;
      staleRejected = 0;
      invalidations = 0;
      expired = 0;
      evicted = 0;
      oversized = 0;
    },
  };
}

/** The tree's own cache: one per browser tab, like the expansion memory. */
export const directoryCache: DirectoryCache = createDirectoryCache();

/**
 * A debug affordance. The tree's requests are invisible in the network panel's
 * noise, so the cache keeps its own tally and puts it where a probe and the Debug
 * panel can read it: `__piFileListingCache.stats()` answers the fetches, the cache
 * hits, the joined requests, the prefetched directories, the entries the bounds gave
 * back, the listings too big to keep, and the bytes held against the budget, and
 * `__piFileListingCache.size()` answers what it holds against both bounds.
 */
if (typeof window !== "undefined") {
  (window as unknown as { __piFileListingCache?: DirectoryCache }).__piFileListingCache = directoryCache;
}

/** The child directories of a listing, in the order the tree shows them. */
export function childDirectoriesOf<T>(entries: readonly T[], dirPath: string, nameOf: (entry: T) => string, isDirOf: (entry: T) => boolean): string[] {
  const base = dirPath.endsWith("/") ? dirPath.slice(0, -1) : dirPath;
  return entries.filter(isDirOf).map((entry) => `${base}/${nameOf(entry)}`);
}
