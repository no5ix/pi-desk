/**
 * The workspace search client: what travels on the wire, and what the panel says
 * about an answer.
 *
 * The matching itself belongs to `lib/text-search.test.mjs`. These are the rules
 * the panel adds: a query travels with its switches; a replace carries the
 * fingerprint of every file it may write and the paths of the editors that hold a
 * draft; a truncation is news; and every refusal is named, because "Done" over a
 * refused file is how a search-and-replace becomes the bug report.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import {
  DEFAULT_SEARCH_OPTIONS,
  REFUSAL_KEYS,
  SEARCH_DEBOUNCE_MS,
  describeReplace,
  describeSearch,
  failureCodeOf,
  failureNotice,
  refusalLabel,
  replaceBody,
  searchBody,
  searchNotices,
  targetsOf,
} from "./workspace-search.ts";

const OPTIONS = { ...DEFAULT_SEARCH_OPTIONS };

test("a search carries the query and every switch it was asked with", () => {
  assert.deepEqual(
    searchBody({ cwd: "/work", query: "TODO", options: { ...OPTIONS, caseSensitive: true, include: "src/**" } }),
    {
      cwd: "/work",
      query: "TODO",
      mode: "search",
      options: { caseSensitive: true, wholeWord: false, regex: false, include: "src/**", exclude: "" },
    },
  );
  // A keystroke is not a workspace walk: the panel waits, then asks once.
  assert.ok(SEARCH_DEBOUNCE_MS >= 200, "typing must be debounced, not walked per character");
});

test("a replace carries each file's fingerprint, and only the paths the caller named as dirty", () => {
  const response = {
    ok: true,
    files: [
      { path: "src/a.ts", absPath: "/work/src/a.ts", mtimeMs: 111, fingerprint: "fp-a", count: 2, truncated: false, matches: [] },
      { path: "src/b.ts", absPath: "/work/src/b.ts", mtimeMs: 222, fingerprint: "fp-b", count: 1, truncated: false, matches: [] },
    ],
    totalMatches: 3,
    scannedFiles: 2,
    skippedFiles: 0,
    skippedBinary: 0,
    truncated: false,
    listingTruncated: false,
    durationMs: 4,
    pattern: "TODO",
  };
  assert.deepEqual(targetsOf(response), [
    { path: "src/a.ts", fingerprint: "fp-a", baseMtimeMs: 111 },
    { path: "src/b.ts", fingerprint: "fp-b", baseMtimeMs: 222 },
  ]);
  assert.deepEqual(targetsOf(null), []);
  const body = replaceBody({ cwd: "/work", query: "TODO", options: OPTIONS, replacement: "DONE", targets: targetsOf(response), dirtyPaths: ["/work/src/b.ts"] });
  assert.equal(body.mode, "replace");
  assert.equal(body.replacement, "DONE");
  assert.equal(body.query, "TODO");
  assert.deepEqual(body.targets, targetsOf(response));
  // The editor's unsaved buffer is named by path: the route refuses that file.
  assert.deepEqual(body.dirtyPaths, ["/work/src/b.ts"]);
});

test("the counts a search answers with become the app's own rows", () => {
  const base = {
    ok: true,
    files: [{ path: "a.ts", absPath: "/work/a.ts", mtimeMs: 1, fingerprint: "fp", count: 2, truncated: false, matches: [] }],
    totalMatches: 7,
    scannedFiles: 40,
    skippedFiles: 3,
    skippedBinary: 1,
    truncated: true,
    listingTruncated: false,
    durationMs: 12,
    pattern: "TODO",
  };
  // A search that stopped early says so, and tells the reader the way to finish it.
  assert.deepEqual(searchNotices(base), [
    { key: "search.matchesTruncated", params: { matches: 7, files: 1 } },
    { key: "search.skippedFiles", params: { count: 3 } },
    { key: "search.skippedBinary", params: { count: 1 } },
    { key: "search.narrowTheSearch" },
  ]);
  assert.deepEqual(describeSearch(base), { key: "search.matchesTruncated", params: { matches: 7, files: 1 } });
  // Nothing found is not the same news as nothing to read.
  assert.deepEqual(searchNotices({ ...base, totalMatches: 0, truncated: false, skippedFiles: 0, skippedBinary: 0 }), [
    { key: "search.noMatches", params: { files: 40 } },
  ]);
  assert.deepEqual(searchNotices({ ...base, totalMatches: 0, scannedFiles: 0, truncated: false, skippedFiles: 0, skippedBinary: 0 }), [
    { key: "search.nothingToRead" },
  ]);
  // A workspace larger than one listing is said even when the matches are fine.
  assert.deepEqual(searchNotices({ ...base, truncated: false, listingTruncated: true }).map((notice) => notice.key), [
    "search.matches",
    "search.skippedFiles",
    "search.skippedBinary",
    "search.listingTruncated",
  ]);
});

test("a replace that wrote some files and refused others says both, in numbers", () => {
  const written = [{ path: "a.ts", count: 3 }];
  const refused = [
    { path: "b.ts", reason: "dirty", message: "The editor holds unsaved changes to this file." },
    { path: "c.ts", reason: "stale", message: "The file changed on disk after the search." },
  ];
  assert.deepEqual(describeReplace({ ok: true, written, refused, totalReplacements: 3 }), {
    key: "search.replacePartial",
    params: { files: 1, replacements: 3, refused: 2 },
  });
  assert.deepEqual(describeReplace({ ok: true, written: [], refused, totalReplacements: 0 }), {
    key: "search.replaceAllRefused",
    params: { files: 0, replacements: 0, refused: 2 },
  });
  assert.deepEqual(describeReplace({ ok: true, written, refused: [], totalReplacements: 3 }), {
    key: "search.replaceDone",
    params: { files: 1, replacements: 3 },
  });
  assert.deepEqual(describeReplace({ ok: true, written: [], refused: [], totalReplacements: 0 }), {
    key: "search.replaceNoHits",
  });
});

test("every refusal reason the route answers with has a label, and an unknown one is not silent", () => {
  for (const reason of ["stale", "dirty", "missing", "too-large", "binary", "denied"]) {
    assert.ok(REFUSAL_KEYS[reason], `${reason} needs a label`);
    assert.equal(refusalLabel(reason), REFUSAL_KEYS[reason]);
  }
  assert.equal(refusalLabel("in-plain-sight"), "search.refusal.other");
});

test("a failure becomes the app's sentence, with the route's message where it carries one", () => {
  assert.deepEqual(failureNotice(failureCodeOf({ code: "INVALID_REGEX", message: "boom" }), "boom"), {
    key: "search.invalidRegex",
    params: { message: "boom" },
  });
  const aborted = new Error("The user aborted a request.");
  aborted.name = "AbortError";
  assert.equal(failureCodeOf(aborted), "TIMEOUT");
  assert.equal(failureNotice(failureCodeOf(aborted), "").key, "search.timeout");
  assert.equal(failureCodeOf(new TypeError("fetch failed"), 200), "UNKNOWN");
  assert.equal(failureCodeOf({}, 403), "DENIED");
  assert.deepEqual(failureNotice("TOO_MANY_TARGETS", "501 files"), {
    key: "search.tooManyTargets",
    params: { message: "501 files" },
  });
});

test("the route answers with the shape the client reads: one protocol, not two", async () => {
  const route = await readFile(new URL("../app/api/files/search/route.ts", import.meta.url), "utf8");
  // The response types are this module's, and the route imports them. A field
  // added on one side is then a type error, not a panel that quietly shows
  // nothing — the shape a search and a replace travel in is one definition.
  assert.match(
    route,
    /import type \{ FileMatchRow, ReplaceResponse, SearchResponse \} from "@\/lib\/workspace-search";/,
  );
  assert.ok(!route.includes("SearchRouteResponse"), "the route must not keep its own copy of the answer");
  assert.ok(!route.includes("ReplaceRouteResponse"), "the route must not keep its own copy of the answer");
  // The engine is the matcher; the route only touches the disk.
  assert.match(route, /from "@\/lib\/text-search"/);
});
