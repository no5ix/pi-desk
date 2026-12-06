import assert from "node:assert/strict";
import test from "node:test";

import { diffModelUri, disposeDiffModels } from "./monaco-diff-models.ts";

/**
 * The Diff view's model addresses.
 *
 * `monaco.editor.createModel(uri)` keys a document by its URI in the page-global
 * registry, and asking for a URI the registry holds throws. The rule this replaces
 * named a model by the file's **last segment** — so `src/index.ts` and
 * `tests/index.ts` asked for one key, and the second Diff view of a same-named pair
 * threw its way to the "no diff" pane.
 */
test("two files with the same name in different directories get different addresses", () => {
  const src = diffModelUri("/repo/src/index.ts", "modified", 1);
  const tests = diffModelUri("/repo/tests/index.ts", "modified", 1);
  assert.notEqual(src, tests, "one basename, two documents — the collision is the bug");
  assert.ok(src.includes("src"), "the path is in the address, not just the name");
  assert.ok(tests.includes("tests"));
});

test("a pair's two sides never share an address", () => {
  const original = diffModelUri("/repo/a.ts", "original", 4);
  const modified = diffModelUri("/repo/a.ts", "modified", 4);
  assert.notEqual(original, modified);
  assert.match(original, /^diff-original:\/\//);
  assert.match(modified, /^diff-modified:\/\//);
});

test("the same file open in two Diff views, and a refreshed pair, get fresh addresses", () => {
  // The same path in two editor groups, or a comparison open beside a git diff of
  // the same file: the second view must not ask for the first view's URI.
  const first = diffModelUri("/repo/a.ts", "modified", 1);
  const second = diffModelUri("/repo/a.ts", "modified", 2);
  assert.notEqual(first, second);
  // A refresh swaps a pair while the old one is still registered: same file, same
  // side, later pair.
  const refreshed = diffModelUri("/repo/a.ts", "modified", 3);
  assert.notEqual(refreshed, first);
  assert.notEqual(refreshed, second);
});

test("the address is deterministic, so nothing has to be remembered to build one", () => {
  assert.equal(diffModelUri("/repo/a/b.ts", "original", 7), diffModelUri("/repo/a/b.ts", "original", 7));
  // No random id and no registry: the counter is the only state, and it is a
  // monotonic number the widget owns.
});

test("the Diff view never takes a `file:` address, the editor's space", () => {
  for (const side of ["original", "modified"]) {
    const uri = diffModelUri("/repo/a.ts", side, 9);
    assert.ok(!uri.startsWith("file:"), "an open editor's document is not a diff's to overwrite");
    assert.match(uri, /^diff-[a-z]+:\/\//);
  }
});

test("the path is escaped per segment, so a name with a slash-shaped character cannot forge one", () => {
  const uri = diffModelUri("/repo/we ird/a b.ts", "modified", 2);
  assert.ok(uri.includes("we%20ird"), "a segment is encoded as a segment");
  assert.ok(uri.includes("a%20b.ts"));
  // A null path (a diff with no file behind it) is still a valid, unique address.
  assert.equal(diffModelUri(null, "original", 3), "diff-original://pair3");
});

test("releasing a pair survives a model the widget disposed first", () => {
  // Monaco's `dispose()` on a disposed model is a no-op, and the widget may release
  // a pair before the owner does. What must never happen is a throw escaping a
  // cleanup: it would abandon the rest of the pair.
  const disposedTwice = { asks: 0, dispose() { this.asks += 1; if (this.asks > 1) throw new Error("already gone"); } };
  const throwing = { dispose() { throw new Error("model service is gone"); } };
  const released = { asks: 0, dispose() { this.asks += 1; } };
  const pair = [released, disposedTwice, throwing];
  assert.doesNotThrow(() => disposeDiffModels(pair));
  assert.equal(released.asks, 1, "every model in the pair was asked");
  // A pair released twice: the widget's swap and its owner's unmount, in either
  // order. The second release meets a disposed model and a throwing one, and the
  // loop must reach every entry both times.
  assert.doesNotThrow(() => disposeDiffModels(pair));
  assert.equal(released.asks, 2, "the release walks the whole pair, both times");
  assert.equal(disposedTwice.asks, 2, "the already-gone model was asked, and its throw absorbed");
});
