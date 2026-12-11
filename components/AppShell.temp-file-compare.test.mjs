import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

/**
 * The tab bar's menu on a **temp file** (`Untitled-2`).
 *
 * The comparison rows are the file rows, and the file rows were gated on
 * `tab.filePath` — a temp buffer has none, so right-clicking the tab answered with
 * Split Right, Close, Close Others and nothing that compares. The rows belong on a
 * temp tab, because the press has an answer for a buffer: write its bytes into the
 * app's own compare folder (`lib/temp-compare-store.ts`) and the pair is two paths.
 *
 * The rows must be the *same* two rows the file tree and a file tab draw
 * (`lib/file-action-items.ts`), and the untitled branch must not grow the file rows
 * that have nothing to name — Reveal, Rename, Delete and the Git rows.
 */

const source = (await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");

function menuBody() {
  const start = source.indexOf("const buildTabMenu = useCallback((tab: Tab): AppPopoverMenuItem[] => {");
  assert.notEqual(start, -1, "the tab menu builder is there");
  const end = source.indexOf("\n  }, [\n    blameTabFile,", start);
  assert.notEqual(end, -1, "and it is a callback with a dependency list");
  return source.slice(start, end);
}

function blockAfter(marker, body) {
  const start = body.indexOf(marker);
  assert.notEqual(start, -1, `${marker} is in the tab menu`);
  const end = body.indexOf("\n    }\n", start);
  assert.notEqual(end, -1, `${marker} has an end`);
  return body.slice(start, end);
}

test("a temp file's menu carries both comparison rows", () => {
  const body = menuBody();
  const untitled = blockAfter('if (tab.kind === "untitled") {', body);
  assert.match(untitled, /compareSelect: \{/, "the mark row is there");
  assert.match(untitled, /compareWith: /, "the pair row is there");
  assert.match(untitled, /translate\("files\.compareSelect"\)/);
  assert.match(untitled, /translate\("files\.compareWith", \{ name: getFileName\(markedTemp\) \}\)/,
    "the pair row names the marked file, as the file tree's row does");
  assert.match(untitled, /translate\("files\.compareWithSelected"\)/,
    "with nothing marked the row reads “Compare with Selected”…");
  assert.match(untitled, /disabled: true,/, "…and says it is unavailable instead of going missing");
});

test("a temp file's menu is the two rows, not the file rows", () => {
  const untitled = blockAfter('if (tab.kind === "untitled") {', menuBody());
  for (const row of ["reveal:", "rename:", "remove:", "history:", "blame:", "download:", "copyPath:"]) {
    assert.ok(!untitled.includes(row), `a buffer has no ${row.replace(":", "")} — no path to name`);
  }
  assert.match(untitled, /buildFileActionItems\(translate, \{/,
    "the rows come from the one menu list the file tree draws");
});

test("the press snapshots the buffer first, and remembers the path on the tab", () => {
  const untitled = blockAfter('if (tab.kind === "untitled") {', menuBody());
  assert.match(untitled, /handleTempCompareAction\(tab, "select"\)/, "the mark row presses the mark");
  assert.match(untitled, /handleTempCompareAction\(tab, "compare"\)/, "the pair row presses the pair");
  const handler = source.slice(
    source.indexOf("const handleTempCompareAction = useCallback("),
    source.indexOf("}, [handleCompareSelect, handleCompareWith, translate]);"),
  );
  assert.notEqual(handler.length, 0, "the handler exists");
  assert.match(handler, /snapshotTempCompareDocument\(tab, tab\.draft \?\? ""\)/,
    "the snapshot is the buffer's own words, the ones on screen");
  assert.match(handler, /setTabCompareSnapshot\(prev, tab\.id, snapshot\.path\)/,
    "the path rides on the tab, so the next press overwrites it and “marked” names this buffer");
  assert.match(handler, /if \(!snapshot\.ok\)[\s\S]*appNotify\.error/, "a refusal is one sentence");
  assert.match(handler, /if \(!snapshot\.ok\)[\s\S]*return;/, "and opens no tab on an empty file");
});

test("a file tab's menu keeps the same two rows", () => {
  const fileTab = blockAfter("if (isFileTab && tab.filePath) {", menuBody());
  assert.match(fileTab, /compareSelect: \{/, "the file tab draws the mark row from the shared list");
  assert.match(fileTab, /compareWith: comparePair\?\.kind === "compare" \? \{/,
    "and the pair row only when there is a pair to open");
});
