/**
 * Where this app's Markdown editing deliberately does not match the reference,
 * and the upstream cases that this app cannot represent at all.
 *
 * The compatibility suite reads this file. A scenario with an entry here is
 * scored as an intentional difference or as unsupported, with the reason printed
 * in the report; nothing is silently skipped, and nothing is scored as a pass
 * that was never run.
 *
 * The keys are `<file>::<upstream test name>`, not the numbered scenario id, so
 * an upstream test added at the top of a file does not move every entry.
 */

export const exceptionKey = (scenario) =>
  `${scenario.source.split("/").pop()}::${scenario.name}`;

/**
 * `fork` is what this app does on purpose, in the same shape as the upstream
 * expectation. `skip` names the thing this app cannot express at all.
 */
export const UPSTREAM_EXCEPTIONS = {
  "toc.test.ts::Exclude omitted headings (`toc.omittedFromToc`)": {
    skip: "upstream setting `toc.omittedFromToc` is a per-file-path list of headings to leave out of the table of contents. This app has no per-project settings store: the in-document `<!-- omit in toc -->` comment does that job and is covered by `lib/editor/markdown/toc.test.mjs`.",
  },

  "listEditing.test.ts::Backspace key: '  - [ ] |'": {
    // Upstream's own source deletes the checkbox and leaves the indentation
    // (`onBackspaceKey` reaches the task-box branch before any outdent), which
    // is what this app does. The recorded expectation says the item is also
    // outdented in the same keystroke, which the extension's code does not do.
    fork: {
      lines: ["  - item1"],
      selection: { start: { line: 0, column: 4 }, end: { line: 0, column: 4 } },
    },
    note: "Upstream's expectation of this test does not follow from upstream's own `onBackspaceKey`: the checkbox branch deletes four characters and does not outdent. This app matches the source. See `src/listEditing.ts` (`onBackspaceKey`, the `/^\\s*([-+*]|[0-9]+[.)]) +(\\[[ x]\\] )$/` branch).",
  },

  "tableFormatter.test.ts::Plain pipes should always be cell separators": {
    // The reference formats each row from the cells it parsed, so a row with an
    // extra pipe stays a longer row and the table stays ragged. This app pads
    // every row to the widest one, so the table that comes back is one you can
    // read — and format again without it changing.
    fork: {
      lines: ["| a    | b   |     |", "| ---- | --- | --- |", "| c `a | b`  | d   |"],
      selection: { start: { line: 0, column: 0 }, end: { line: 0, column: 0 } },
    },
    note: "The data row matches the reference character for character; only the short rows are padded out. `lib/editor/markdown/tables.test.mjs` pins the rectangular rule (`a wide cell sets the column, and a short row is padded`).",
  },

  "listRenumbering.test.ts::Tab key. auto renumber on Tab key": {
    note: "Not present in the current upstream file; kept so a re-import that revives the name is noticed.",
  },
};

/**
 * Hand-ported scenarios: upstream cases whose expected text is built at runtime
 * (so the importer cannot read them) and whose behaviour this app does have.
 * The paste-as-link test is the one: it writes the clipboard with the VS Code
 * API and expects `[text](http://just.a.link)`.
 */
export const HAND_PORTED_SCENARIOS = [
  {
    id: "formatting.test.ts::Paste link on selected text. `|text|` -> `[text|](link)` (hand-ported)",
    source: "integration/formatting.test.ts",
    suite: "Formatting.",
    name: "Paste link on selected text. `|text|` -> `[text|](link)`",
    command: "markdown.extension.editing.paste",
    clipboard: "http://just.a.link",
    lines: ["text"],
    selection: { start: { line: 0, column: 0 }, end: { line: 0, column: 4 } },
    expectedLines: ["[text](http://just.a.link)"],
    expectedSelection: { start: { line: 0, column: 5 }, end: { line: 0, column: 5 } },
    config: {},
  },
];
