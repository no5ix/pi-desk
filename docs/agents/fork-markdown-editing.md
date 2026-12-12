# Markdown All in One

The editor's Markdown editing layer: the feature set of the VS Code extension
`yzhang-gh/vscode-markdown` (Markdown All in One), rebuilt as pi-desk commands. The
extension is not bundled and no VS Code code is ported — its behaviour is the
reference, and the implementation is this app's own, on Monaco.

Start from the shape, because everything else follows from it:

```
lib/editor/markdown/document.ts     plain text: lines, positions, ranges, cursors, edits
        ↑ pure, no editor
lists.ts formatting.ts toc.ts headings.ts tables.ts slugify.ts
        ↑ each answers `CommandResult` = edits + cursors + an optional notice key
commands.ts                         the command list: id, title key, chords, and the answer
bridge.ts                           the translation to Monaco, and back
keybindings.ts                      "cmd+shift+7" → the editor's keybinding number
        ↑
components/CodeEditor.tsx           registers the commands, the keys and the paste rule
components/MarkdownToolbar.tsx      the row above a Markdown buffer
components/MarkdownEditingSection.tsx  Settings › General › Markdown
hooks/useMarkdownSettings.ts        the switches, live, in every place that needs them
```

Nothing above the `bridge.ts` line knows Monaco exists. That is the load-bearing
decision: the whole feature is tested with `node --test` on plain strings, and the
editor boundary is one small file with a structural interface.

## The rules that are not obvious from the code

- **The header's Markdown menu is offered for the document being edited, and for no
  other.** The commands live in one icon button in the **file's own header**
  (`components/MarkdownMenuButton.tsx`, drawn by `components/FileViewer.tsx` left of
  the outline's toggle), and the viewer gates it on
  `markdownMenuShown = isMarkdown && canEdit && effectiveDisplayMode === "edit"`. The
  menu and the editor are one component, so a row calls `editorRef.current?.runCommand(id)`
  directly — the change is one undo step in the editor that is on screen, and there is no
  command channel to keep in sync. It used to sit in the panel's top strip, which the shell
  gated through `panelMarkdownCommands`/`editorCommandsRef`: that row is shared with the Git
  view and the terminals, and a control that edits this buffer belongs with this buffer.
  `components/panel-file-workflow.test.mjs` and
  `components/MarkdownEditorIntegration.test.mjs` pin the gate.
- **`isMarkdown` asks the document, not the read.** The gate above reads
  `documentLanguage = languageOverride ?? language`, because the editor's language and the
  reader's language-mode pick are one thing (`CodeEditor` resolves
  `languageOverride ?? languageForPath(filePath)`, and a new temp tab starts on
  `UNTITLED_DEFAULT_LANGUAGE`, Markdown). A temp buffer has no extension, so the read answers
  `plaintext`: gating on the read alone hid the commands, the outline and the Markdown ink
  from the one document whose language is always a choice, while a `.md` file on disk showed
  all of them. With no pick the read's language still decides, so a file with a path is
  untouched. The outline's toggle is gated by the same `isMarkdown`.

- **The reference suite is the arbiter, and it is checked in.** Upstream
  `yzhang-gh/vscode-markdown` ships ~300 editor scenarios built from its own
  `testCommand` calls. `scripts/import-upstream-markdown-tests.mjs` reads that
  TypeScript with a small JS parser (no compiler dependency), writes them to
  `lib/editor/markdown/upstream/upstream-scenarios.mjs`, and
  `upstream-compat.test.mjs` runs every one through this app's real command layer
  against `buffer-editor.mjs` — a synchronous editor that owns type, deleteLeft,
  tab, indent/outdent, insertLine and move/copy lines, because the reference's
  list commands are half editor and half Markdown. `npm run markdown:compat` (or
  `node scripts/markdown-compat-report.mjs`) prints the table by feature; `--failures`
  prints every case with its document diff. `npm run markdown:tests:import` re-parses
  a clone. Re-run the importer with `--check`
  after pulling a newer upstream to see what moved. A scenario is only as good as
  the harness that runs it: the buffer editor once dropped every line after a
  multi-line delete, which scored a whole family of renumbering cases as passing.
- **Renumbering is decided on the finished text and emitted as a diff.** A command
  hands the editor ONE edit list, in the document's coordinates, so the numbers are
  chosen on the text the command is about to write and then diffed against it
  (`renumberedCommandEdits` in `lists.ts`). Mapping marker columns back through the
  command's own edits does not work: a copied item's line exists only after the
  copy edit, so no position in the document names it, and an outdent's fix overlaps
  the outdent itself — `normalizeEdits` drops the second of an overlap, and the
  number stayed wrong. The diff is per line and narrows to the columns that differ,
  so a number is still a three-character replace.
- **The reference's boundary is a marker and exactly one space.** `Backspace` on
  `-  x` (two spaces) is the plain delete, not a marker removal, and `- [ ]  x`
  keeps its box; the upstream regexes are anchored (`^([-+*]|[0-9]+[.)]) $`). A
  CJK enumeration marker (`1、`) is written without a space, so it keeps its own
  boundary. Deleting a selection out of a list renumbers it (the reference's
  `asNormal(...).then(() => fixMarker(...))`, here `renumberAfter` on the hand-back).
  **A non-empty primary selection is therefore the editor's delete, before any
  marker rule** (`hasPrimarySelection` in `commands.ts`): the marker rules read the
  **caret's** column, and on a dragged range the caret is one end of the text being
  deleted — with three items selected and the caret resting right after `1. `, the
  marker rule matched, blanked the marker, and the selection survived the keystroke.
  Pinned by `commands.test.mjs`, and by the upstream `Backspace key. Fix ordered
  marker. 5: Selection range` scenario.
- **A table's column is its widest cell, and the delimiter row is not a cell.** The
  dashes are what the formatter generates, so they never widen a column; the
  alignment raises the floor to `:---:`/`:---:` widths (5, 4, 4). Every row of a
  table takes the table's own indentation, and a width is counted in grapheme
  clusters — a Thai syllable is one column times however many code units its marks
  cost, which is why `Intl.Segmenter` is in `displayWidth` and not a code-point loop.
- **A reference link resolves only if the document defines it.** `[text2][label]`
  with no `[label]: url` is literal text to CommonMark, so its slug is `text2label`
  and its TOC label is the escaped `[text2][label]`; `[collapsed][ref]` with
  `[ref]: uri` becomes `collapsed`. `collectHeadings` reads the document's
  definitions and threads the label set through `slugify` and `linkText`.
- **The TOC indents by the marker, not by two spaces.** A nested row lines up under
  the text of the row above it (marker plus one space), so `10.` moves its children
  a column deeper than `1.` does — the reference's adaptive list indentation.
- **The table of contents is a list, not a code block.** `listRuns` skips fenced
  regions: a bullet list inside ``` is a sample the reader wrote, and the update
  command that "fixes" it rewrites documentation.
- **Move and copy a line carry no default chord, by measurement.** `alt+up` in the
  browser is Monaco's `editor.action.moveLinesUpAction`: an `addAction` keybinding
  sits below the built-in's weight, so the Markdown command never sees the key.
  Overriding with `addCommand` would take `alt+up`/`alt+down` from the autocomplete
  list too, and the registration gate has no context keys for "a widget is open".
  The commands stay (palette, toolbar) and renumber; the chord stays the editor's,
  which is what the reference does. `e2e/markdown-commands.mjs` measures both.
- **A caret follows the text out.** Outdenting an empty list item on Enter leaves the
  caret at the new end of the line, not at its pre-outdent column; paste-as-link
  leaves the caret at the end of the link's text, inside the brackets.

- **A keystroke the Markdown layer does not want goes back to the editor.** Enter
  outside a list, Tab outside a list, Cmd+K on a non-URL selection:
  `commands.ts` calls `bridge.fallback(...)` and Monaco runs its own command. Every
  list/formatting key is a keystroke command for this reason. **The argument travels
  with the hand-back**: Monaco spells the plain Enter as `type` with
  `{ text: "\n" }`, so a bare `type` swallows the key and Enter stops working
  outside a list — the command carries `{ id, args }` for exactly that. A palette
  command (`edit(...)`) never falls back — the reader asked for it by name.
- **A phone's Enter is a switch of its own, and its default is off.**
  `config.ts` `enterMode(settings, isPhone)` answers what Enter does in a Markdown
  buffer: `"continuation"` (the list's Enter — every precise pointer, and a phone
  with `phoneListContinuation` on), `"insertLine"` (a phone with it off, the default:
  a line that carries the **item's own prefix** — the checkbox included, and the
  editor's own newline off an item, so Enter never starts a list a thumb did not ask
  for), `"plain"` (the master `listContinuation` off, which outranks the phone's
  switch everywhere). The routing is in `runMarkdownCommand` alone: when the tier
  says `insertLine`, `pi.markdown.list.newline` runs
  `pi.markdown.list.newlinePhone` — a registered command (the palette reaches it) with
  no chord of its own and no menu row, because it *is* Enter. The list's other keys —
  Tab, Backspace, Shift+Enter, Cmd+Enter — keep working on a phone either way, and the
  carried line is a row of the command menu (`pi.markdown.list.insertLine`,
  `Cmd+Shift+O`) so it is reachable by key on every device. Pinned by
  `lib/editor/markdown/commands.test.mjs` and the wiring assertions in
  `components/MarkdownEditorIntegration.test.mjs`.
- **The chords were read off the installed editor, not copied from the reference.**
  See the table below: `Cmd+K` is Monaco's chord prefix, `Cmd+Shift+K` is replace
  all, `Cmd+`` is macOS window cycling, `Cmd+Shift+-` is the browser's zoom, `Alt+C`
  is the suggest widget's, `Shift+Alt+F` is format-document. A borrowed chord that
  the editor already owns is a command that never runs. Measured on this family:
  `Tab` (taken only on an item's marker, and handed back to `tab` everywhere else),
  `Cmd+Enter` = the editor's *insert line after*, which is why the reference's
  "item below" is `pi.markdown.list.insertBelow` and not `insertAbove`, and
  `Alt+Up`/`Alt+Down`, which belong to the editor's move and to the suggest list —
  so the four move/copy commands ship with no chord. `shift+enter` is not bound
  either: in this app it is the composer's newline.
- **A notice-only answer must not touch the buffer.** `applyResult` returns when
  there are no edits and no cursor moves. An empty `executeEdits` would add an undo
  step that undoes nothing and mark the file dirty for nothing.
- **One command, one undo step.** An answer is applied in a single
  `executeEdits` call, cursors included, so a bold, a list item and a TOC rewrite
  each undo as one move. The cursors are Monaco's own `Selection` instances — plain
  objects are rejected — so the bridge takes a `makeCursor` factory from the
  component that loaded Monaco, and `bridge.ts` never imports Monaco.
- **`Selection` is an orientation, `(anchor, caret)` — not `(start, end)`.** The
  layer's `CursorState.selection` is an ordered range with the caret in `active`, so
  a bottom-up drag carries its caret at the range's *start*. A factory that passes
  `start` then `active` names one place twice for that drag, and Monaco answers with
  a bare caret: a toolbar bulleted/numbered list click on a selection dragged from
  the bottom up deleted the selection, while a top-down drag kept it. The anchor is
  the end `active` is not. Pinned by `components/MarkdownEditorIntegration.test.mjs`.
- **The edit list Monaco receives is sorted and disjoint.** `executeEdits` sorts the
  ranges itself and throws `Overlapping ranges are not allowed!` when the next one
  starts before the previous ends. A command that works per caret emits one edit per
  caret, so two carets inside the same word (Alt+click adds the second) ask for the
  same range twice — a bold over them threw, and the whole command was lost. The one
  rule lives in `document.ts`'s `normalizeEdits`: sort by start, keep the first of
  any overlap, drop the rest — and `applyEdits` skips exactly the same pieces, so the
  editor writes the text the pure tests assert on. The caret a dropped edit asked for
  names a place in a document that never existed, so the bridge clamps the cursors
  to the text the kept edits produce.
- **A switch that is off means the key is not registered at all.** The registration
  effect is rebuilt on every settings change and disposes the whole set, so a
  disabled switch cannot leave a key behind and no Markdown command is in the
  palette. The master switch also removes the toolbar.
- **The clipboard is handed to the commands, never asked for.** The paste listener
  stores the text it saw; Cmd+Shift+A reads it through the bridge. A keystroke that
  asked the browser for the clipboard would raise a permission prompt.
- **The paste listener sits on the wrapper above the container Monaco is mounted
  in** (`editorShellRef` in `components/CodeEditor.tsx`). Monaco owns paste: it
  handles the event in the **capture phase on its own container** and stops it
  there, so a listener on that container — the editor's DOM node, the
  `overflow-guard`, the textarea's shell — runs after Monaco's and never sees the
  event. Measured, not reasoned: a listener on `editor.getDomNode()` logged nothing
  while Monaco pasted. On the wrapper the capture phase arrives here first, and the
  paste is taken over (or left alone, which is the answer most of the time).
- **A keyboard Ctrl+V is Monaco's command, not a DOM paste.** This Monaco resolves
  the key to its paste action, which reads the clipboard asynchronously, and no
  `paste` event is dispatched. So paste-as-link fires for the pastes that *do*
  dispatch one: the context menu, the middle click, the desktop Edit › Paste menu,
  and a scripted paste. Making the keystroke work would mean binding `Cmd+V` and
  reading the clipboard from the command — a permission prompt on every paste, and
  the reason the reference extension uses the paste event too. The e2e measures the
  DOM path and says so in its comment.
- **The paste rule answers every cursor, not only the primary one.** `pasteAsLink` walks
  all of the editor's selections. Monaco reports the caret the reader placed last
  **first** (`getSelections()[0]`), and the capture-phase listener prevents the event
  whenever this layer answers — so an answer written for `selections[0]` alone was a
  multi-cursor paste that landed at the last cursor only, because Monaco's own paste
  (which does walk every selection) never ran. A cursor the rule has nothing to say
  about — a bare caret, a selection across lines, text that is already a link — is
  answered with the plain insert the editor would have made there, so the clipboard
  reaches every cursor all the same. `null` (the editor's own paste) stays the answer
  for a clipboard that is not one link and for a set of cursors where none of them
  carries words to link, so one bare caret behaves exactly as it always did.
  Pinned by the multi-cursor cases in `lib/editor/markdown/formatting.test.mjs` and the
  three-cursor paste in `e2e/markdown-commands.mjs` (Alt+Click, `Shift+End`, a DOM
  `ClipboardEvent`).
- **A keystroke command yields its chord while a keyboard widget is open.** The
  completion list, the parameter hints, the find bar and the rename box own the keys
  — Enter in the completion list accepts a completion, and Enter in the find bar
  repeats the search. `registerMarkdownCommands` watches the editor's DOM for a
  visible widget and re-registers the set **without its keybindings**, so the
  commands stay callable (the toolbar, the palette) and the chord belongs to the
  widget. Re-registration is the only way with Monaco's public API: a registered
  keybinding consumes the key, and gating it on "the widget is closed" needs a
  context-key expression over keys this app does not own. `sync()` is guarded
  against the editor's own class churn (the blinking cursor, the active line) —
  re-registering an id Monaco already has throws, and a throw in that callback
  leaves every Markdown key unregistered.
- **The value the parent hands back never overwrites a newer buffer.**
  `reportedRef` in `components/CodeEditor.tsx` keeps the last text this editor
  reported; the `value` effect skips a value equal to it. Without that guard the
  controlled-Monaco loop rewinds the buffer: an Enter that continued a list item,
  then a typed word, left `three` where `- three` belonged, because React applied
  the pre-Enter text after the model had moved on. The guard is pre-existing
  behaviour in the file's own words ("typing never flows back here") made true.
- **The instrument a test reads is the handle, not Monaco.** `CodeEditorHandle`
  answers `getCursor()`, `getSelectionRange()`, `hasCommand(id)`, `runCommand(id)`
  and `isMarkdown()`, in the layer's 0-based coordinates. A caret the command left
  is a caret the reader types into, and a scenario that cannot say what it selected
  cannot say what a command did.
- **Paste-as-link needs a selection and one URL.** No selection, prose, or a
  clipboard with prose: the paste is the editor's own.
- **Renumbering is reported in the document's coordinates.** `continuationOnEnter`
  replays its own edits on a scratch copy, keeps a `source[]` map from working lines
  to document lines, and skips the lines its Enter created. A renumber pass that
  used working line numbers wrote numbers one line off after an inserted item.
  **The list commands renumber inside themselves** — the command layer must not run
  the pass again, or the items below get numbered against the item the first pass
  just wrote.
- **The TOC is replaced in place, and only when it is a table of contents.**
  `detectTocRanges` accepts a run of list items that is anchor-shaped, and replaces
  it only when `commonPrefixRatio + bigramSimilarity > 0.5`. A hand-written bullet
  list of the reader's own is never overwritten, not by a save.
- **Updating a table of contents never creates one.** `updateToc` says
  `markdown.notice.noTocFound`; a create is the explicit command
  (`Cmd+Alt+T`). The save hook (`tocUpdateOnSave`) is the update, so saving a file
  with no list never grows one.
- **`<!-- omit in toc -->` is honoured, and an unclosed fence hides the rest of the
  file from the heading scan** — CommonMark's rule, and what keeps a stray ``` from
  putting code comments in the TOC.
- **The table formatter measures display columns**, not `String.length`: CJK cells
  and emoji pad to the width a reader sees. `delimiterRowNoPadding` packs
  `|---|---|` instead of padding `| --- | --- |`.
- **The chord a tooltip shows is the chord that is bound.** `commands.ts` spells
  chords as text (`"cmd+shift+7"`); `keybindings.ts` turns them into the editor's
  numbers, and an unresolvable chord is reported in `unknownChords` rather than
  guessed. The toolbar reads `titleKey` and `keybindings` off the same record.
- **`wordRangeAt` is token-based, not word-character based.** A token is a maximal
  run of non-space characters, so `**text|**` unwraps the whole `**text**` token.
  Word-character semantics split the token at the asterisks and the toggle writes
  the markers back.
- **The toolbar is part of the feature.** The app's palette is not one keystroke
  away the way VS Code's is, so the row above a Markdown buffer lists the commands
  and carries the chords in its tooltips. It draws nothing of its own: the ids come
  from `MARKDOWN_COMMANDS`.

## Settings

`Settings › General › Markdown` (`components/MarkdownEditingSection.tsx`), stored
under `APP_PREF_KEYS.markdownEditing` (`pi-web:markdown-editing`) in localStorage,
merged over `MARKDOWN_DEFAULT_SETTINGS` by `mergeMarkdownSettings` — an unusable
stored value falls back to its default and the rest of the record survives.
Defaults follow the reference extension where the app has the same concept
(`listContinuation`, `autoRenumber`, `orderedListMarker: "ordered"`,
`listIndentationSize: "adaptive"`, `**`/`*`, `pasteAsLink`, `tocSlugifyMode:
"github"`, the table formatter on) — with one fork rule that is not the reference's,
`phoneListContinuation: false`: the phone's Enter (see the rule above), asked of a
touch device alone. A desktop never sees that switch and always continues the list.

`saveMarkdownSettings` dispatches `MARKDOWN_SETTINGS_CHANGED`; `useMarkdownSettings`
listens to it and to the `storage` event, so a switch flipped in one tab is applied
in every tab's keybinding set.

No `zola` anchor mode: upstream's slugifier leans on a transliterating wasm module
that is not in this tree. The modes shipped are `github`, `gitlab`, `gitea`,
`vscode`, `azureDevops`, `bitbucket-cloud`.

## Keys, and how they were chosen

`Cmd` is `Ctrl` off macOS. A chord is kept only when the editor does not already
own it: Monaco's standalone keybindings were read from the installed build, and
the reference extension's chords were moved where they collide.

| | |
| --- | --- |
| Bold / Italic / Strikethrough / Code span | `Cmd+B` / `Cmd+I` / `Alt+S` / `Cmd+Alt+S` |
| Code block | `Cmd+Shift+\`` |
| Heading cycle / up / down | `Cmd+Shift+H` / `Ctrl+Shift+]` / `Ctrl+Shift+[` |
| Blockquote / Rule / Math | `Alt+Q` / `Cmd+Shift+E` / `Cmd+Shift+M` |
| Bulleted / Numbered / Task | `Cmd+Shift+8` / `Cmd+Shift+7` / `Alt+T` |
| Indent / Outdent | `Cmd+]` / `Cmd+[` |
| Link / Image / Table | `Cmd+Shift+A` / `Cmd+Shift+D` / `Cmd+Alt+G` |
| TOC create / Section numbers | `Cmd+Alt+T` / `Cmd+Alt+N` |
| Inside a list | Enter continues, Shift+Enter or `Cmd+Shift+O` a line inside the item, Cmd+Enter an item above, Backspace outdents then leaves. **On a phone, Enter carries the item's prefix and starts no item** until `Continue lists on Enter on a phone` is turned on |
| Paste | a single URL over a selection becomes a link (the paths that dispatch a `paste` event: the menu, the middle click, the desktop Paste item) |

What moved, and why: `Cmd+K` is Monaco's chord prefix (the folding and
anchor-select bindings start with it), so a lone `Cmd+K` waits for a second key
and the link command never runs — the link is `Cmd+Shift+A`. `Cmd+Shift+K` is the
find widget's replace-all, so the image is `Cmd+Shift+D`. `Cmd+`` is macOS window
cycling, so the code span is `Cmd+Alt+S`. `Cmd+Shift+-` is the browser's zoom, so
the rule is `Cmd+Shift+E`. `Alt+C` is the suggest widget's, so the task list is
`Alt+T`. `Shift+Alt+F` is the editor's format-document, so the table is
`Cmd+Alt+G`.

The toolbar shows the chord in every tooltip, and `settings.markdownShortcuts`
takes the whole set off, so a key the reader wants back is one switch away.

## Command ids

`pi.markdown.*` — see `MARKDOWN_COMMANDS` for the list, the chords and the title
keys. The ids are stable: they are Monaco's action ids, and the palette shows them.

## Tests

- `lib/editor/markdown/upstream/*.test.mjs` — the imported reference suite (305
  scenarios: list editing, renumbering, formatting, blockquotes, tables, TOC,
  slugify modes, link recognition). It runs in `node --test` next to the rest, so a
  drift from the reference is a test failure and not a story. Two kinds of entry are
  visible in the report, never silent: an **intentional difference** (`fork:` in
  `upstream-exceptions.mjs`, scored against this app's expectation, with the reason
  and the test that pins it) and **not representable** (`skip:`, e.g. the upstream
  `toc.omittedFromToc` per-path setting, and the `zola` slugify mode this app has
  never shipped — upstream vendors a Rust crate compiled to WASM for it).
- `lib/editor/markdown/*.test.mjs` — the pure layer: list editing,
  formatting toggles, slugify, headings, TOC, tables, the command layer against a
  fake editor, the bridge against a fake Monaco, the chord translation. The fake
  Monaco enforces `executeEdits`' contract — it sorts the ranges, throws on the ones
  that overlap, and returns the text it would write — so an edit list Monaco would
  reject fails in `node --test`, not in the browser, and the bridge's own tests
  assert that the text it hands over is `applyEdits`' text.
- `components/MarkdownEditorIntegration.test.mjs` — the wiring: registration and its
  gates, the paste listener's capture phase, one-undo-step application, the save
  hook's order, the toolbar's mount and its notice, the settings section's mount,
  and that **every command title and every notice key has English words** (a missing
  key prints its own name in the palette, and neither tsc nor the registry test sees
  it — the keys are built in the command list, not at a `t()` call site).
- `e2e/markdown-commands.mjs` (`node e2e/markdown-commands.mjs`, fixture
  `e2e/markdown-commands.fixture.jsx`) — the real Monaco: the row's buttons, Enter
  continuation and its prose hand-back, bold by key and by button with one undo
  step, the list switch, the TOC, the table, a DOM paste becoming a link, the
  notice's words, the master switch, and two carets inside one word bolded by the
  toolbar (the second added with Alt+click held down — Playwright's per-click
  `modifiers` arrives as a plain click, so the key is held around it), which is what
  catches a doubled range reaching the real editor. Two things the harness has to get right, both
  pinned in that file:
  - the fixture bundles Monaco's stylesheet (`fixture.css`, linked next to the app's
    sheet) — with the CSS read as text, `.overflow-guard` loses its `position:
    relative` and Monaco's line-number margin floats up over the toolbar;
  - `Cmd` in this Chromium is **Meta** (Monaco labels the editor `mac`), so the
    scenario resolves its `CMD+…` chords against the platform the editor reports.
    `MD_E2E_TRACE=1` prints the caret, the model and the editor's commands at every
    step — the first thing to know when a key does nothing is whether the caret is
    where the script put it and whether the command is registered at all.
- `lib/i18n/registry.test.mjs` keeps `zh-CN` and `zh-TW` level with the English key
  set; `lib/i18n/usage.test.mjs` checks the static `t()` call sites.
