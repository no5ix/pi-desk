import assert from "node:assert/strict";
import test from "node:test";

import { readFile } from "node:fs/promises";
import { diffModelUri, disposeDiffModels, guardDiffModelLineReads } from "./monaco-diff-models.ts";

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

/**
 * A document that answers line numbers the way Monaco's `TextModel` does: a line
 * outside the text throws `Illegal value for lineNumber`, and the answer for a line
 * inside it comes from the line itself.
 */
function strictModel(lines) {
  const text = [...lines];
  const at = (lineNumber) => {
    if (lineNumber < 1 || lineNumber > text.length) throw new Error("Illegal value for lineNumber");
    return text[lineNumber - 1];
  };
  return {
    getLineCount: () => text.length,
    setLines: (next) => {
      text.length = 0;
      text.push(...next);
    },
    getLineMaxColumn: (n) => at(n).length + 1,
    getLineMinColumn: (n) => (at(n).trim().length ? at(n).search(/\S/) + 1 : 1),
    getLineLength: (n) => at(n).length,
    getLineContent: (n) => at(n),
    getLineFirstNonWhitespaceColumn: (n) => (at(n).trim().length ? at(n).search(/\S/) + 1 : at(n).length + 1),
    getLineLastNonWhitespaceColumn: (n) => (at(n).trimEnd().length ? at(n).trimEnd().length + 1 : 1),
  };
}

const LINE_READS = [
  "getLineMaxColumn",
  "getLineMinColumn",
  "getLineLength",
  "getLineContent",
  "getLineFirstNonWhitespaceColumn",
  "getLineLastNonWhitespaceColumn",
];

test("a line the document no longer has is answered for its last line, not a throw", () => {
  // The report: a Diff pane whose right column is the file, select-all and Delete.
  // The keystroke lands in the model while the diff the worker computed for the old
  // text is still what the widget paints, and the widget's change gutter renders
  // that old list: `EditorGutter.render` → `getBottomForLineNumber(end - 1)` →
  // `getLineMaxColumn(line)` → a throw inside Monaco's own render transaction, over
  // a diff the reader was editing. Measured live in `e2e/file-diff-edit.mjs`.
  const model = strictModel(["one", "two", "three"]);
  assert.throws(() => model.getLineMaxColumn(400), /Illegal value for lineNumber/,
    "the document is strict before the guard — that is the shape of the crash");
  guardDiffModelLineReads(model);
  assert.equal(model.getLineMaxColumn(400), model.getLineMaxColumn(3), "past the end is the last line");
  assert.equal(model.getLineMaxColumn(0), model.getLineMaxColumn(1), "a line below the first is the first");
  assert.equal(model.getLineContent(999), "three");
});

test("every line-taking reader is guarded", () => {
  const model = strictModel(["  a line  ", "second"]);
  guardDiffModelLineReads(model);
  for (const read of LINE_READS) {
    assert.doesNotThrow(() => model[read](9999), `${read} asked past the end`);
    assert.doesNotThrow(() => model[read](0), `${read} asked below the first line`);
  }
});

test("a line the document has is answered by the document, untouched", () => {
  const model = strictModel(["alpha", "beta gamma"]);
  guardDiffModelLineReads(model);
  assert.equal(model.getLineContent(2), "beta gamma");
  assert.equal(model.getLineMaxColumn(2), "beta gamma".length + 1);
  assert.equal(model.getLineLength(1), 5);
  assert.equal(model.getLineFirstNonWhitespaceColumn(1), 1);
});

test("the guard answers about the text the document has now", () => {
  const model = strictModel(["a", "b", "c", "d"]);
  guardDiffModelLineReads(model);
  assert.equal(model.getLineContent(4), "d");
  model.setLines(["only"]);
  assert.equal(model.getLineContent(4), "only", "shrunk to one line: the ask lands on the line that is left");
  assert.throws(() => strictModel(["only"]).getLineContent(4), /Illegal value for lineNumber/,
    "the same ask on an unguarded document is the throw");
  model.setLines(["x", "y"]);
  assert.equal(model.getLineContent(4), "y", "and it follows the document back out");
});

test("a line number that is not a number never reaches the document", () => {
  const model = strictModel(["first", "last"]);
  // Monaco's own bounds test passes NaN (`NaN < 1` and `NaN > n` are both false), so
  // an unguarded ask walks into the line projection with garbage.
  assert.notEqual(model.getLineCount(), 0);
  guardDiffModelLineReads(model);
  assert.equal(model.getLineContent(Number.NaN), "last");
  assert.equal(model.getLineMaxColumn(Number.POSITIVE_INFINITY), model.getLineMaxColumn(2));
});

test("the guard belongs to the document, never to every document", () => {
  const guarded = strictModel(["one", "two"]);
  const untouched = strictModel(["one", "two"]);
  guardDiffModelLineReads(guarded);
  assert.ok(Object.getOwnPropertyNames(guarded).includes("getLineMaxColumn"),
    "the guard is an own property of the instance, not TextModel's prototype");
  assert.ok(!Object.keys(guarded).includes("getLineMaxColumn"),
    "and it is not enumerable, so copying the document does not carry it");
  assert.throws(() => untouched.getLineMaxColumn(999), /Illegal value for lineNumber/,
    "the `Edit` panel's documents keep the strict answer: a bad line in the app's own code stays a bug");
});

test("the Diff view guards both documents of the pair it creates", async () => {
  // The pair's documents are born in one loop in the widget; guarding them anywhere
  // else (only the modified side, say) leaves the other side's stale ranges — the
  // baseline is rewritten under a live diff when a watcher's read arrives.
  const source = (await readFile(new URL("./MonacoDiffView.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
  assert.match(source, /import \{[^}]*guardDiffModelLineReads[^}]*\} from "\.\/monaco-diff-models"/,
    "the widget asks the module that owns the pair's documents");
  assert.match(source, /guardDiffModelLineReads\(monaco\.editor\.createModel\(/,
    "the guard is on the model as it is created, so no pair reaches the widget unguarded");
});
