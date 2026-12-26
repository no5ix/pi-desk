import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = async (file) => (await readFile(new URL(file, import.meta.url), "utf8")).replace(/\r\n/g, "\n");

/**
 * The file tree asks for a directory once.
 *
 * Measured on a production build, a warm directory listing is 12–26 ms: the cost a
 * reader feels is the requests the tree itself makes twice — the development double
 * effect, a refresh bump, an expansion that races a prefetch — and the folders
 * fetched one at a time as the reader opens them. The listings now go through
 * `lib/file-listing-cache.ts`, and a folder's children are prefetched behind it.
 *
 * These assertions keep the wiring: every listing goes through the cache, the
 * tree's refresh is a force and not a bypass, a write ends the window it opened,
 * and the prefetch stays a bounded courtesy.
 */

test("every listing goes through the cache, and the raw request lives in one place", async () => {
  const explorer = await read("./FileExplorer.tsx");
  assert.match(explorer, /import \{ childDirectoriesOf, directoryCache \} from "@\/lib\/file-listing-cache";/,
    "the tree uses the fork-owned cache, not an upstream file");
  assert.match(explorer, /const entries = await directoryCache\.list\(dirPath, showHidden, \(\) => fetchRawEntries\(dirPath, showHidden, options\), \{ force \}\);/,
    "one request per directory per window, and the fetcher is the raw listing");
  assert.match(explorer, /const res = await fetchWithDeadline\(\s*`\/api\/files\/\$\{encodeFilePathForApi\(dirPath\)\}\?type=list[\s\S]{0,400}PANEL_READ_TIMEOUT_MS/,
    "the tree's one raw listing carries the panel deadline");
});

test("the tree's refresh asks again; a mount paints from the cache and converges", async () => {
  const explorer = await read("./FileExplorer.tsx");
  assert.match(explorer,
    /const promise = bumped\n\s*\? fetchEntries\(cwd, showHidden, true, \{ deadlineMessage: words\(\) \}\)/,
    "a refresh bump — the reader's, a write's, a git event's — is a forced read: the cache window never hides a refresh");
  assert.match(explorer, /const refreshKeys = `\$\{refreshKey\}\|\$\{treeRefreshKey\}`;/,
    "the bump is what tells a refresh from an opening");
  assert.match(explorer,
    /: fetchEntries\(cwd, showHidden, false, \{ deadlineMessage: words\(\) \}\)[\s\S]{0,400}if \(cached\) settle\(cached\);/,
    "an opening takes the listing the cache already has: a project, a session, a panel tab, a hidden-switch flip");
  assert.match(explorer,
    /\.then\(\(cached\) => \{[\s\S]{0,300}return fetchEntries\(cwd, showHidden, true, \{ deadlineMessage: words\(\) \}\);/,
    "and asks for a fresh photograph in the same tick, so a folder changed while the tree was closed converges — and the forced read retires the answer that was on its way");
  // The request itself outlives the effect's own re-run, and an answer for a signature
  // that has been superseded is dropped: a re-run that cancelled its own fetch and then
  // reported the signature answered is the file list that showed no files after a reload.
  assert.match(explorer, /listingRequestRef\.current = \{ signature, promise \};/,
    "the listing is recorded while it is in flight, for the re-run to attach to");
  assert.match(explorer, /if \(listingRequestRef\.current\?\.signature !== signature\) return;/,
    "a superseded answer never paints the tree");
});

test("a folder's children are prefetched, within a bound", async () => {
  const explorer = await read("./FileExplorer.tsx");
  assert.match(explorer, /const PREFETCH_CHILD_DIRS = 6;/, "a big folder lends six of its folders to the prefetch");
  assert.match(explorer, /const PREFETCH_ALL_UNDER = 12;/, "a small one is prefetched whole");
  assert.match(explorer, /children\.length <= PREFETCH_ALL_UNDER \? children : children\.slice\(0, PREFETCH_CHILD_DIRS\)/,
    "a home directory with a hundred folders is not prefetched hundred-wide: the reader opens one");
  assert.match(explorer, /void directoryCache\.prefetch\(prefetchable, showHidden, \(child\) => fetchRawEntries\(child, showHidden, options\)\);/,
    "the prefetch runs behind the listing, and it fetches raw (the cache joins it, it does not recurse)");
});

test("writing in the tree ends the window it opened", async () => {
  const explorer = await read("./FileExplorer.tsx");
  const ops = explorer.match(/const runFileOp = useCallback\(async \(target: string[\s\S]*?\}, \[\]\);/);
  assert.ok(ops, "the row menu's operations run through one funnel");
  assert.match(ops[0], /const payload = await requestFileOperation\(target, body\);\s*setTreeRefreshKey/,
    "the shared call invalidates, then the refresh bump re-lists");
  const client = await read("../lib/file-ops-client.ts");
  assert.match(client, /directoryCache\.invalidate\(target\);\s*directoryCache\.invalidateTree\(target\);/,
    "a create, rename, delete or move forgets the folder, its subtree and the listings above it");
  assert.match(explorer, /applyUploadResult\(data, directory\);\s*\/\/[^\n]*\n\s*directoryCache\.invalidate\(directory\);/,
    "an upload ends the window of the folder the files landed in");
});

test("the cache's own bounds are the tree's, and the lib keeps them honest", async () => {
  const lib = await read("../lib/file-listing-cache.ts");
  assert.match(lib, /export const LISTING_TTL_MS = 15_000;/,
    "the window covers the reader, not only the burst: the app invalidates the moment it changes something");
  assert.match(lib, /export const PREFETCH_CONCURRENCY = 3;/,
    "three prefetched directories in flight: the browser's own budget is smaller than a folder's list");
  assert.match(lib, /\/\/ A refused or failing listing is not an answer: the next caller asks again\./,
    "a 403 is not cached as a listing");
  assert.match(lib, /const keyFor = \(dirPath: string, showHidden: boolean\) => `\$\{showHidden \? "1" : "0"\}\|\$\{dirPath\}`;/,
    "showing generated files is a different answer, not the cached one");
});
