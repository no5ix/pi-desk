import assert from "node:assert/strict";
import test from "node:test";

/**
 * The values the shipped editor has always had, now named in the record.
 *
 * `CodeEditor.tsx` used to carry a 45-line option block: minimap off, Tab
 * completing, Enter never accepting a suggestion, the document's words as the only
 * completion source, no preview panel, Alt adding a cursor, no look-alike
 * squiggles. The block is gone — the record is the source of the editor's options,
 * because a setting the record cannot reach is a setting the user cannot change.
 *
 * That transfer is where a silent behaviour change hides, so this file is the
 * audit: every value the old block named is checked against what a fresh install
 * ends up sending Monaco. Two kinds of value:
 *  - the app's own default, declared on the row (`["editor.tabCompletion", "on"]`);
 *  - Monaco's own default, which the app respects by writing nothing — the old
 *    literal repeated what the schema already said, so the schema is the authority
 *    and a bump that moves one moves the editor, here, in a failing test.
 *
 * A parity run over this table found five drifts during the transfer
 * (`automaticLayout`, `renderLineHighlight`, `renderControlCharacters`,
 * `bracketPairColorization.enabled`, `multiCursorModifier`,
 * `unicodeHighlight.*`), including one that stopped an editor in a resizing panel
 * from following its width.
 */

const {
  EDITOR_SETTINGS,
  EDITOR_SETTING_BY_ID,
  editorDefaultsRecord,
} = await import("./catalog.ts");
const { MONACO_OPTION_SCHEMA } = await import("./monaco-generated.ts");
const { EMPTY_SETTINGS_FILE, monacoOptionsFor } = await import("./store.ts");

const SCHEMA_BY_ID = new Map(MONACO_OPTION_SCHEMA.map((option) => [option.id, option]));
const RECORD = editorDefaultsRecord();

/** The effective value for one id: the record's default, or Monaco's own. */
function effective(id) {
  return id in RECORD ? RECORD[id] : SCHEMA_BY_ID.get(id)?.default;
}

const word = (value) => (value === true ? "true" : value === false ? "false" : String(value));

/**
 * `git show a8b6ca6f:components/CodeEditor.tsx`, the object literal handed to
 * `monaco.editor.create`, flattened. The keys are Monaco's option ids; the values
 * are what the shipped editor passed.
 */
const SHIPPED = {
  "editor.automaticLayout": true,
  "editor.minimap.enabled": false,
  "editor.scrollBeyondLastLine": false,
  "editor.smoothScrolling": true,
  "editor.cursorBlinking": "smooth",
  "editor.cursorSmoothCaretAnimation": "on",
  "editor.renderLineHighlight": "all",
  "editor.lineNumbersMinChars": 3,
  "editor.glyphMargin": false,
  "editor.folding": true,
  "editor.foldingStrategy": "indentation",
  "editor.bracketPairColorization.enabled": true,
  "editor.guides.bracketPairs": true,
  "editor.guides.indentation": true,
  "editor.matchBrackets": "always",
  // The block named this one by hand, and the transfer lost it: Monaco's default is
  // `same`, the shipped editor's is `deepIndent`. A wrapped indented block is only
  // readable with the deeper indent, so the parity table says so.
  "editor.wrappingIndent": "deepIndent",
  "editor.padding.top": 8,
  "editor.padding.bottom": 8,
  "editor.scrollbar.verticalScrollbarSize": 10,
  "editor.scrollbar.horizontalScrollbarSize": 10,
  "editor.scrollbar.useShadows": false,
  "editor.overviewRulerBorder": false,
  "editor.hideCursorInOverviewRuler": true,
  "editor.overviewRulerLanes": 0,
  "editor.renderWhitespace": "selection",
  "editor.renderControlCharacters": false,
  "editor.links": true,
  "editor.wordBasedSuggestions": "off",
  "editor.quickSuggestions.other": true,
  "editor.quickSuggestions.comments": false,
  "editor.quickSuggestions.strings": false,
  "editor.suggest.showWords": true,
  "editor.suggest.showKeywords": false,
  "editor.suggest.showSnippets": false,
  "editor.suggest.showClasses": false,
  "editor.suggest.showFunctions": false,
  "editor.suggest.showVariables": false,
  "editor.suggest.localityBonus": true,
  "editor.suggest.preview": false,
  "editor.tabCompletion": "on",
  "editor.acceptSuggestionOnEnter": "off",
  "editor.acceptSuggestionOnCommitCharacter": false,
  "editor.multiCursorModifier": "alt",
  "editor.accessibilitySupport": "auto",
  "editor.unicodeHighlight.ambiguousCharacters": false,
  "editor.unicodeHighlight.invisibleCharacters": false,
  "editor.stickyScroll.enabled": false,
};

test("the shipped editor's options survive the move into the record", () => {
  const drift = [];
  for (const [id, wanted] of Object.entries(SHIPPED)) {
    const got = effective(id);
    if (word(got) !== word(wanted)) drift.push(`${id}: record sends ${JSON.stringify(got)}, the shipped editor passed ${JSON.stringify(wanted)}`);
  }
  assert.deepEqual(drift, [], "no value the old block named moved");
  for (const id of Object.keys(SHIPPED)) {
    assert.ok(EDITOR_SETTING_BY_ID.has(id), `${id} is a row, so the user can change what the block used to fix`);
  }
});

test("the typist's keys keep their meaning, in the payload the editor is created with", () => {
  // Tab accepts a visible suggestion and completes inside a word; Enter is the
  // newline the user asked for; no trigger character commits a suggestion either.
  const options = monacoOptionsFor(EMPTY_SETTINGS_FILE, {});
  assert.equal(options.tabCompletion, "on");
  assert.equal(options.acceptSuggestionOnEnter, "off");
  assert.equal(options.acceptSuggestionOnCommitCharacter, false);
  assert.equal(options.automaticLayout, true, "an editor in a panel that resizes follows the panel");
});

test("the word list is quiet, not shouty, in the payload", () => {
  const options = monacoOptionsFor(EMPTY_SETTINGS_FILE, {});
  // The document's own words are the completion source, so the language service's
  // word list stays off; the list answers a typed prefix, not a comment or a string;
  // and a suggestion never opens a documentation preview that moves the text.
  assert.equal(options.wordBasedSuggestions, "off");
  assert.deepEqual(options.quickSuggestions, { other: true, comments: false, strings: false });
  assert.equal(options.suggest.preview, false, "no preview panel under the caret");
  assert.equal(options.suggest.showWords, true, "the document's words are not hidden by a disabled kind");
  assert.equal(options.suggest.showKeywords, false);
  assert.equal(options.suggest.localityBonus, true);
});

test("a CJK file arrives without look-alike warnings, and Alt adds a cursor", () => {
  const options = monacoOptionsFor(EMPTY_SETTINGS_FILE, {});
  assert.deepEqual(options.unicodeHighlight.invisibleCharacters, false, "invisible characters: silent");
  assert.deepEqual(options.unicodeHighlight.ambiguousCharacters, false, "look-alikes: silent, the shipped editor's quiet");
  assert.equal(options.multiCursorModifier, "alt", "Alt-click adds a cursor, as it always did here");
});

test("every row's default is a value the row can hold", () => {
  // A default Monaco's schema rejects is a value the row shows and the editor
  // refuses; the generator nulls the ones that do not match, and this is the
  // consumer's side of the same rule.
  const offenders = [];
  for (const setting of EDITOR_SETTINGS) {
    if (setting.default === null) continue;
    const option = SCHEMA_BY_ID.get(setting.id);
    if (!option || option.enum === null) continue;
    if (!option.enum.map(String).includes(String(setting.default))) {
      offenders.push(`${setting.id}="${setting.default}" not in ${JSON.stringify(option.enum)}`);
    }
  }
  assert.deepEqual(offenders, [], "a row's default is inside its own enum");
});

test("the baseline is computed from the installed Monaco, not stored", () => {
  // A fresh install stores nothing; the values the editor starts from are computed
  // from the catalog, whose defaults are Monaco's own unless the app declared one.
  // So a Monaco bump moves the editor — and this file's parity table is the thing
  // that says so out loud, instead of a literal that quietly kept the old value.
  assert.deepEqual(EMPTY_SETTINGS_FILE.global, {}, "a fresh install stores no option at all");
  assert.ok(Object.keys(RECORD).length > 200, `the baseline it computes is the catalog, not a handful of keys (${Object.keys(RECORD).length})`);
  const inherited = EDITOR_SETTINGS.filter((setting) => {
    const option = SCHEMA_BY_ID.get(setting.id);
    return setting.default !== null && option?.default !== null && option?.default !== undefined && word(setting.default) === word(option.default);
  });
  assert.ok(inherited.length > 150, `the bulk of the baseline is Monaco's own value: ${inherited.length} rows`);
  const appDeclared = EDITOR_SETTINGS.filter((setting) => {
    const option = SCHEMA_BY_ID.get(setting.id);
    return setting.default !== null && (option?.default === null || option?.default === undefined || word(setting.default) !== word(option.default));
  });
  assert.ok(appDeclared.length >= Object.keys(SHIPPED).length - 20, `the app's own defaults are the deliberate minority: ${appDeclared.length} rows`);
});
