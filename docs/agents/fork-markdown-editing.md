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

- **A keystroke the Markdown layer does not want goes back to the editor.** Enter
  outside a list, Tab outside a list, Cmd+K on a non-URL selection:
  `commands.ts` calls `bridge.fallback(...)` and Monaco runs its own command. Every
  list/formatting key is a keystroke command for this reason. **The argument travels
  with the hand-back**: Monaco spells the plain Enter as `type` with
  `{ text: "\n" }`, so a bare `type` swallows the key and Enter stops working
  outside a list — the command carries `{ id, args }` for exactly that. A palette
  command (`edit(...)`) never falls back — the reader asked for it by name.
- **The chords were read off the installed editor, not copied from the reference.**
  See the table below: `Cmd+K` is Monaco's chord prefix, `Cmd+Shift+K` is replace
  all, `Cmd+`` is macOS window cycling, `Cmd+Shift+-` is the browser's zoom, `Alt+C`
  is the suggest widget's, `Shift+Alt+F` is format-document. A borrowed chord that
  the editor already owns is a command that never runs.
- **A notice-only answer must not touch the buffer.** `applyResult` returns when
  there are no edits and no cursor moves. An empty `executeEdits` would add an undo
  step that undoes nothing and mark the file dirty for nothing.
- **One command, one undo step.** An answer is applied in a single
  `executeEdits` call, cursors included, so a bold, a list item and a TOC rewrite
  each undo as one move. The cursors are Monaco's own `Selection` instances — plain
  objects are rejected — so the bridge takes a `makeCursor` factory from the
  component that loaded Monaco, and `bridge.ts` never imports Monaco.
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
"github"`, the table formatter on).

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
| Inside a list | Enter continues, Shift+Enter a line inside the item, Cmd+Enter an item above, Backspace outdents then leaves |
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

- `lib/editor/markdown/*.test.mjs` — the pure layer (205 tests): list editing,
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
