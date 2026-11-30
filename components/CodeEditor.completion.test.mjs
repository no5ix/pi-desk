import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
/**
 * The keys that complete a word, and the keys that do not.
 *
 * The user types with Tab: it accepts the word the list is offering, and with
 * nothing offered it indents. Enter is the newline they are asking for. Monaco's
 * default commits a selected suggestion on Enter, which turned a finished line
 * into a word from the list — `format` became `formatCommitTime` while the
 * typist was pressing return. A browser cannot see this in the esbuild harness
 * (no suggestion widget opens there; BLOCKERS.md), so the values themselves are
 * under test.
 *
 * They are read from the record, because the record is where they live now:
 * `CodeEditor.tsx` used to carry an option block, and a setting written there is
 * a setting the user cannot change. `monacoOptionsFor(EMPTY_SETTINGS_FILE, {})`
 * is the object the editor is *created* with, so this asserts the payload, not a
 * literal that happens to sit near it.
 */
const editor = readFileSync("components/CodeEditor.tsx", "utf8");
const { EMPTY_SETTINGS_FILE, monacoOptionsFor } = await import("../lib/editor/settings/store.ts");
const options = monacoOptionsFor(EMPTY_SETTINGS_FILE, {});

test("Tab completes; Enter is the newline", () => {
  assert.match(editor, /editorOptionsOf\(/, "the editor is created from the record, so these values reach a live editor");
  assert.equal(options.tabCompletion, "on", "Tab accepts a visible suggestion and completes inside a word");
  assert.equal(options.acceptSuggestionOnEnter, "off", "Enter never accepts a suggestion");
  assert.equal(options.acceptSuggestionOnCommitCharacter, false, "no trigger character commits a suggestion either");
});

test("the word list is quiet, not shouty", () => {
  // The list is the document's own words plus the language's, and it previews
  // nothing: a preview panel that opens under the caret moves the text the
  // typist is reading.
  assert.deepEqual(options.quickSuggestions, { other: true, comments: false, strings: false },
    "the list answers a typed prefix, not a comment or a string");
  assert.equal(options.wordBasedSuggestions, "off", "the document's words are the word list, not the language service's");
  assert.equal(options.suggest.preview, false, "a suggestion does not open a documentation preview");
  assert.equal(options.suggest.showWords, true, "the kind the app's own completions carry is not filtered out");
});
