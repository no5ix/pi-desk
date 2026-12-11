import assert from "node:assert/strict";
import test from "node:test";

// The temp file's save, in the app's own windows: the folder window picks a folder,
// this window picks a name, and the write is the editor's write route — so the file
// lands on the server's computer, where the tab can read it back and the editor can
// open it. The helpers here are the parts with no DOM: the name the app offers, the
// names a disk refuses, and the extension a buffer's syntax implies.
//
// What they replace is the operating system's sheet: a browser's panel names a file
// and never the folder, so a saved temp tab carried a name and no path. A name built
// from the buffer's own syntax, in a folder the app's window answered with, is the
// difference.

import {
  extensionForLanguage,
  isSaveableFileName,
  nameStemOf,
  suggestedSaveFileName,
} from "./save-untitled-file.ts";

test("the suggested name follows the tab's id and the buffer's syntax, not its translated label", () => {
  // The label is translated (`未命名-3`), so a name built from it lands as a Chinese
  // filename on a filesystem, a shell and a Git repo that all handle ASCII worse. The
  // tab id carries the number in one shape, and it is the shape the app has always
  // counted by.
  assert.equal(
    suggestedSaveFileName({ id: "untitled:3", label: "未命名-3", languageOverride: "markdown" }),
    "untitled-3.md",
    "the number from the id, the extension from Markdown",
  );
  assert.equal(
    suggestedSaveFileName({ id: "untitled:1", label: "Untitled-1", languageOverride: null }),
    "untitled-1.txt",
    "a buffer with no language picked is a text file",
  );
  assert.equal(
    suggestedSaveFileName({ id: "untitled:2", label: "Untitled-2", languageOverride: "TypeScript" }),
    "untitled-2.ts",
    "and a buffer switched to TypeScript saves as source",
  );
  assert.equal(
    suggestedSaveFileName({ id: "file:notes.md", label: "notes.md", languageOverride: null }),
    "notes.txt",
    "a tab with no untitled id falls back to its label's stem",
  );
  assert.equal(nameStemOf('a/b:c"bad'), "a-b-c-bad", "the reserved characters become separators");
  assert.equal(nameStemOf("report.final.txt"), "report.final", "only the trailing extension is cut");
});

test("the extension is the syntax's, and a syntax the table does not know is a text file", () => {
  assert.equal(extensionForLanguage("markdown"), "md");
  assert.equal(extensionForLanguage("shell"), "sh");
  assert.equal(extensionForLanguage("  JSON  "), "json");
  assert.equal(extensionForLanguage(undefined), "txt");
  assert.equal(extensionForLanguage("brainfuck"), "txt", "an unknown syntax never invents an extension");
});

test("a name the disk cannot hold is refused in the field", () => {
  assert.equal(isSaveableFileName("notes.md"), true);
  assert.equal(isSaveableFileName("季度报告.md"), true, "a translated page offers translated names");
  assert.equal(isSaveableFileName(""), false, "empty");
  assert.equal(isSaveableFileName("   "), false, "blank");
  assert.equal(isSaveableFileName("."), false);
  assert.equal(isSaveableFileName(".."), false, "the write lands in the folder the window chose");
  assert.equal(isSaveableFileName("a/b"), false, "no separators: the folder is the window's choice");
  assert.equal(isSaveableFileName("a\\b"), false);
  assert.equal(isSaveableFileName("a:b"), false, "Windows reads that as an alternate stream");
  assert.equal(isSaveableFileName('a"b'), false);
  assert.equal(isSaveableFileName("a<b>"), false);
  assert.equal(isSaveableFileName("a|b"), false);
  assert.equal(isSaveableFileName("trailing."), false, "Windows refuses a name that ends in a dot");
  assert.equal(isSaveableFileName("trailing "), false, "or a space");
  assert.equal(isSaveableFileName(`tab\tname`), false, "and a control character is no name at all");
  assert.equal(isSaveableFileName("x".repeat(300)), false, "a name past the filesystem's cap");
});
