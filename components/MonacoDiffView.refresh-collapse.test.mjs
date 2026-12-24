import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./MonacoDiffView.tsx", import.meta.url), "utf8");

test("an external change hands the widget a fresh pair, never a setValue on the live one", () => {
  // The agent edits the file under an open Diff tab, the watcher refetches it,
  // and the props move. setValue on the live pair destroys the models'
  // decorations, and Monaco's unchanged-region state transfer reads those
  // decoration ranges to decide what stays collapsed: with none left it
  // treats the whole file as visible and expands every identical stretch on
  // the next recompute. A fresh pair carries no region state, so
  // hideUnchangedRegions collapses from scratch. The only setValue left in
  // the file is the typing echo's baseline move, which must keep the pair so
  // the caret and undo stack survive the keystroke.
  assert.match(source, /const createPair = \(\): DiffModel\[\] \| null =>/);
  assert.match(source, /const handOverPair = \(created: DiffModel\[\]\) =>/);
  assert.match(source, /handOverPair\(created\);\s*\n\s*retirePair\(current\);/);
  assert.equal(
    (source.match(/\.setValue\(/g) ?? []).length,
    1,
    "only the self-reported echo may write the live pair in place",
  );
  assert.match(source, /if \(currentOriginal\.getValue\(\) !== original\) currentOriginal\.setValue\(original\);/);
});

test("a retired pair is released on a macrotask, after Monaco retires the view model", () => {
  // Disposing a pair's models in the same tick as the swap races Monaco's
  // asynchronous diff worker: a render can still be asking the old pair for
  // its result after its models have been disposed ("no diff result
  // available"). Monaco retires the old view model with its own
  // setTimeout(..., 0), so the release waits for the same macrotask, and the
  // unmount cleanup releases whatever is still waiting.
  assert.match(source, /const retiredPairsRef = useRef<DiffModel\[\]\[\]>\(\[\]\);/);
  assert.match(
    source,
    /const retirePair = \(pair: DiffModel\[\]\) => \{[\s\S]*?setTimeout\(\(\) => \{[\s\S]*?disposeDiffModels\(pair\);[\s\S]*?\}, 0\);/,
  );
  assert.match(source, /for \(const pair of retiredPairsRef\.current\) disposeDiffModels\(pair\);/);
});
