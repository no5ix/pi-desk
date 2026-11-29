import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { SOURCE_HIGHLIGHT_MAX_LINES, sourceHighlightWindow } from "./source-highlight-window.ts";

/**
 * The `Source` view's colouring window.
 *
 * The pane has a limit because highlighting is not free: the elements
 * react-syntax-highlighter builds from Prism's tokens cost 109 ms at 1000 lines,
 * 195 ms at 3000 and 418 ms at 6000, before the browser builds the DOM. What the
 * pane must not do is colour *nothing* past the limit — that is how a
 * 5946-line file reads as "the app has no highlighting", and it is the report
 * this file exists to keep.
 */

test("a file inside the window is coloured whole, and says nothing", () => {
  assert.deepEqual(sourceHighlightWindow(1), { highlightedLines: 1, capped: false });
  assert.deepEqual(sourceHighlightWindow(900), { highlightedLines: 900, capped: false });
  // The limit is inclusive: a file of exactly the limit is not a cliff.
  assert.deepEqual(sourceHighlightWindow(SOURCE_HIGHLIGHT_MAX_LINES), {
    highlightedLines: SOURCE_HIGHLIGHT_MAX_LINES,
    capped: false,
  });
});

test("a file past the window keeps the top coloured, and the strip appears", () => {
  assert.deepEqual(sourceHighlightWindow(SOURCE_HIGHLIGHT_MAX_LINES + 1), {
    highlightedLines: SOURCE_HIGHLIGHT_MAX_LINES,
    capped: true,
  });
  // The file from the report: a 5946-line userscript, coloured where the reader
  // lands and plain below, with the strip naming the line.
  assert.deepEqual(sourceHighlightWindow(5946), {
    highlightedLines: SOURCE_HIGHLIGHT_MAX_LINES,
    capped: true,
  });
});

test("the limit is the measured number, not a rounded guess", () => {
  // 1000 is the number that started the report: every real project has a file
  // past it. The current number is where the measured render cost (242 ms at
  // 4000 lines, in the module's note) is still a pane that opens at once.
  assert.equal(SOURCE_HIGHLIGHT_MAX_LINES, 4_000);
});

test("an empty, negative, fractional or unknown length colours nothing", () => {
  for (const lineCount of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, undefined, null]) {
    assert.deepEqual(
      sourceHighlightWindow(lineCount),
      { highlightedLines: 0, capped: false },
      `${String(lineCount)} colours nothing and promises no strip`,
    );
  }
  assert.deepEqual(sourceHighlightWindow(12.9), { highlightedLines: 12, capped: false });
});

test("the viewer colours the window, numbers the plain rows on, and says where it stops", () => {
  // The rule lives in the module; the viewer is the reader. A prop, a class and a
  // sentence are the whole contract, and each has been lost before.
  const viewer = readFileSync("components/FileViewer.tsx", "utf8");
  assert.match(viewer, /from "@\/lib\/source-highlight-window"/, "the viewer reads the rule from one place");
  assert.match(viewer, /sourceHighlightWindow\(sourceLines\.length\)/, "the window is the file's own length");
  assert.match(viewer, /sourceLines\.slice\(0, sourceWindow\.highlightedLines\)\.join\("\\n"\)/, "Prism receives the window, not the whole file");
  assert.match(viewer, /sourceLines\.slice\(sourceWindow\.highlightedLines\)/, "the plain rows are the rest of the file, not the whole of it");
  assert.match(
    viewer,
    /const lineNumber = sourceWindow\.highlightedLines \+ index \+ 1;/,
    "the plain rows are numbered on from the line the colour stopped at",
  );
  assert.match(viewer, /className="file-source-highlight-note"/, "the pane shows the strip");
  assert.match(viewer, /t\("files\.sourceHighlightStops", \{ lines: SOURCE_HIGHLIGHT_MAX_LINES \}\)/, "the strip is said in the app's words, with the line in it");
  assert.doesNotMatch(
    viewer,
    /const SOURCE_HIGHLIGHT_MAX_LINES = /,
    "the limit is not restated in the viewer, where a second number is a cliff waiting to move",
  );
});
