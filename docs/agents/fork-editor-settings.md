# Settings › Editor — Monaco's options, keyboard and record

One entry in Settings, and everything the code editor can be told lives under it:
the option sections, the Keyboard Shortcuts page, and the JSON record. That is the
shape VS Code's own settings page has, and it is the reason the shortcuts are not a
Settings section: a shortcut is a setting, and the two pages write into the same
three layers.

The feature exists because Monaco's option set is large (283 documented options in
the installed 0.52.2) and its keyboard is bigger (228 default chords across 127
commands). Nothing here is a hand-written list: **every id, label, key code, chord
and default is read out of the installed `monaco-editor` package**, so a Monaco
upgrade moves the list, and a page that has fallen behind the editor fails a test
instead of quietly describing an editor that is not installed.

## Files

```
scripts/generate-monaco-keys.mjs        the generator (run it after a Monaco bump)
scripts/lib/monaco-source-scan.mjs      the scanning helpers it reads the ESM build with
lib/editor/settings/monaco-generated.ts generated: version, key codes, modifier bits,
                                        default chords, action labels, option schemas
lib/editor/settings/catalog.ts          249 rows in 10 sections; defaults; normalise;
                                        the id → nested Monaco option writer; exclusions
lib/editor/settings/keys.ts             chord ⇄ number codec, platform labels
lib/editor/settings/store.ts            the record: three layers, globs, precedence,
                                        indentation rule, the settings.json form, events
lib/editor/settings/keybindings.ts      VS Code's keybinding model: the command catalog,
                                        the effective keyboard, conflicts, the JSON form
lib/editor/settings/apply.ts            the live editors: registry, updateOptions,
                                        model indentation, keybinding rules, app commands
lib/editor/auto-save-settings.ts        Pi Desk's own switch beside the record (auto save)
lib/editor/auto-save.ts                the machine that writes: the quiet period, the
                                        one-write-per-file rule, the refusals
lib/editor/settings/*.test.mjs          the seam, the record, the keyboard, the apply
components/EditorSettings.tsx           the section: scope switch, search, rows, layers
components/EditorKeybindings.tsx        commands, chords, recorder, conflicts, filters
components/EditorSettingsJson.tsx       the record as JSON, both forms, with apply
components/CodeEditor.tsx               creates the editor from the record, registers
                                        the app's commands, follows every change
components/EditorSettings.section.test.mjs  the acceptance criteria, as source shape
e2e/editor-settings.mjs                 the whole thing measured in a live Monaco
e2e/editor-settings.fixture.jsx           the real `CodeEditor`, the store's writers, probes
```

## The generated layer is the contract

`scripts/generate-monaco-keys.mjs` reads the installed package and writes
`lib/editor/settings/monaco-generated.ts`:

| source | what it answers |
| --- | --- |
| `monaco.d.ts` | the `KeyCode` enum (name → number); the rows carry trailing comments, so the pattern must not anchor after the number |
| `esm/vs/base/common/keyCodes.js` | the scan-code table: the key code number, its enum name, and the user-settings labels (`Down`, `[`, `OEM_MINUS`) — the words a `keybindings.json` uses |
| `esm/vs/base/common/keybindings.js` | the modifier bits, read from the `/* KeyMod.CtrlCmd */` annotations |
| `esm/vs/editor/**` | every command: id, English label, `primary`/`secondary`/`win`/`linux`/`mac` chords, weight, `kbExpr` |
| `new RawContextKey('name')` | the context-key names, so a `kbExpr` in the source becomes a real `when` clause |

Six rules the generator enforces, each of which is a bug class:

- **A registration is read inside its own braces.** The scan starts at an `id: '…'`
  and reads the object literal that carries it — never a fixed number of characters
  after it. A window runs into the *next* registration's `kbOpts` and hands this command
  its neighbour's chords: `cancelSelection` was listed twice on `escape` (the second row
  was `removeSecondaryCursors`'), `undo` owned redo's `mod+y`, `marker.nextInFiles` owned
  `marker.prevInFiles`' `shift+f8`, and the Keyboard Shortcuts page rendered two React
  children with one key. The body's own `id` field must match the id scanned, so a stray
  `id:` in a string cannot borrow anything.
- **Every descriptor shape is read.** 0.52 ships `kbOpts: { kbExpr, primary, … }`,
  `kbOpts: (platform.isNative ? { … } : undefined)` (how the clipboard commands skip
  the browser), `keybinding: { when, primary, … }`, `keybinding: [ {…}, {…} ]` — an
  array of rules, each with its own clause — and the flat form where `primary`, `when`
  and `weight` sit beside the `id`. Labels come from `label:` or from `title:`, and the
  newer one is often `{ …nls.localize2('k', "Go to References") }`. A chord value may
  be an array (`secondary: [a, b]`); a `win`/`linux`/`mac` entry is a bare number **or** a
  `{ primary, secondary }` object that often spans lines; and the last property of a block
  has no trailing comma. Miss one shape and chords are lost in silence; read a
  platform-scoped rule as a global one and a Mac-only key is shown on every platform.
- **An object with an `id` is not necessarily a command.** The configuration registry
  registers `{ id: 'editor', title: nls.localize(…, "Editor"), properties: … }`, and a
  menu item carries a bare `{ id: 'editor' }`; reading their title as an action label
  invents a command called "editor" and puts it on the keyboard page.
- **The three key code maps agree.** `name → code`, `code → name`, `code → label`
  are kept in step by dropping the codes Monaco gives no user label
  (`MAX_VALUE`, `KEY_IN_COMPOSITION`, and the modifier key codes). A word list that
  accepts `max_value` and a decoder that cannot print it are both fixed by this.
- **Escaped literals are parsed.** The `Backslash` and `Quote` rows carry `'\\'` and
  `'\\''`; a regex that stops at the inner quote silently loses those key codes, and
  the keyboard has no word for `\` or `'`.
- **A command that owns a chord has a label.** The editor's navigation primitives
  (`cursorLeft`, `cursorWordLeftSelect`, `cancelSelection`) are registered with a
  constant id and no title. Their titles are spelled from the id — hiding them would
  hide the chords a reader most often collides with. Commands registered as core
  navigation primitives *with no keybinding of their own* are not in the table: the
  window scan had invented chords for them, so `cursorWordAccessibilityLeft` "owned"
  `mod+right`.

`lib/editor/settings/monaco-generated.test.mjs` regenerates the file into a scratch
path and fails on any byte of drift, naming the first differing line. The checked-in
table and the shipped editor are not allowed to disagree.

`lib/editor/settings/monaco-source.test.mjs` guards the seam from the other side:
the version string equals the installed package, every catalog row is an option
Monaco documents, every value the page hands Monaco is in the schema's own enum, and
every documented option is a row **or** an entry in
`EDITOR_OPTION_EXCLUSIONS` with a sentence of reason. The exclusion list is the
difference between "249 rows" and "the whole option set": a Monaco bump that adds an
option fails the test, and the new id has to be judged.

## The record: three layers, one editor

`store.ts` keeps one versioned record under `pi-web:editor-settings`:

```
{ version, global, language: { typescript: {…} }, files: { "*.md": {…} } }
```

Precedence is **files → language → global → the Pi Desk default**, and a setting
whose source default is not a literal (font family, line height, lightbulb mode) has
`default: null`: the app writes nothing and Monaco computes it for the platform. A
row with no value shows "Automatic — Monaco decides" rather than an invented number.

Globs are the app's own matcher (`globToRegExp`): `*` is one segment, `**/` spans any
number including none, `?` is one character, `{a,b}` is a choice, and a pattern with
no `/` is tried against the file name as well as the path — which is what makes
`*.md` do what a reader expects, in a Windows path too. No dependency was added for
this.

`toFlatJson`/`fromFlatJson` are the settings.json shape: a bare id is Global,
`[typescript]` is a language layer, a glob is a files layer. Reading reports
`unknownIds` and `unknownScopes` by name; a key shaped like a setting
(`editor.minimap.enbled`) is reported as a mistyped setting, not as a scope.

### Indentation is the one case the app writes into a model — and the trap in it

`resolveIndentation` implements VS Code's documented rule: detection on and the file
has indentation → the file wins; detection on and nothing detected → the settings;
detection off → the settings; a language or files layer that names the indentation
keys for this file → the layer wins.

Applying that rule exposed a trap in the standalone build, measured in the browser and
pinned by `apply.test.mjs`: **an editor's options are fed into the page's shared editor
configuration, and the model service applies that configuration to every model.** Put a
per-file `tabSize` in the editor options and two open editors fight over it — the one
that wrote last decides the whole page (measured: a `*.ts` tabSize-8 layer and a Markdown
editor on the same page, and the TypeScript model came out 5/on-tabs). So:

- the **editor options carry the Global layer's indentation only** (`sharedIndentation`);
- a language/files layer that names the indentation keys is written into **that file's
  model**, and the app answers the model service's own writes: the registration listens
  to `model.onDidChangeOptions` and writes its numbers back, only when they differ (an
  equal write is a no-op, so the two cannot ping-pong);
- a file with no such layer is detection's, and the app writes nothing to its model;
- when the layer that decided a file is taken away, the app hands the model back with
  `model.detectIndentation(defaults)` — otherwise the buffer keeps typing a number the
  user just removed.

A **third** surface decides the same numbers and is narrower than all of them: the file
viewer's header row, `Indentation`, which belongs to one document and prints the numbers
the model carries (`components/CodeEditor.tsx`'s `applyIndentToModel`, the tab's
`indentOverride`). Its choice is therefore the claim that wins: `applyIndentToModel`
calls `claimModelIndentation(model, true)`, a claimed model gets no write from a layer
and no hand-back to detection, and `"Detect indentation"` in the same row releases the
claim so the layers and the file's own shape take it back. Without the claim the row
lies — the header says `Tab: 2`, the language layer writes 8 into the same model on the
next settings change, and the Tab key does 8. Pinned by
`apply.test.mjs` → "the file viewer's Indentation row outranks the record's layers".

Detection off in the Global layer needs no model write at all: the shared configuration
says "no detection, these numbers", and the model service applies that to every model
itself. That is the case `apply.test.mjs` checks from the other side — the app must add
nothing.

## Pi Desk's own switches, beside the record

Most of this page is Monaco's, and the rule that keeps it honest is the generated
catalog: a row is an id Monaco documents, so the page cannot grow a control the
installed editor ignores. That same rule is why a **Pi Desk behaviour cannot be a row of
the three-layer record**: `store.ts` drops ids the catalog does not know, the JSON page
would print a key no editor can act on, and the setting would silently do nothing.

Auto save is such a behaviour — the writing is the app's, not Monaco's
(`lib/editor/auto-save.ts`), and Monaco has no auto-save to configure. It lives in
`lib/editor/auto-save-settings.ts`, under its own pref key, in the shape every other app
preference has: read at the moment of the decision, never cached at module scope, so a
flip in Settings takes the next keystroke in every window with nothing remounted. The
page renders it as `EditorAutoSaveRow` at the head of **General**, for the **Global**
scope only — a language layer and a files layer have nothing to say about whether files
are written at all — and a search reaches it, because "save" is a query this row answers
and none of the Monaco rows is. Its `code` line says `piWeb.autoSave` and its hint names
VS Code's `files.autoSave`: that is the word the searcher brings, and the honest answer
is that the JSON page takes no such key.

**Two gates, kept apart — this is the trap.**

- `enabled` answers *can this document be written where it lies*: a scratch buffer the
  shell cannot write, a paused editor. No save of any kind, a press included.
- `autoEnabled` answers *may the machine act unasked*: the quiet-period timer, the
  follow-up a write leaves behind. The switch lands here, and is asked at the tick too,
  because the reader can flip it inside the quiet period.

Fold the switch into `enabled` and Cmd+S stops saving, the header's Save button with it:
a reader who turned the machine off is left with no way to write their file. Pinned by
`lib/editor/auto-save.test.mjs` → "Settings' auto save switch shuts the machine's own
writes, and never a press".

The closing tab's **flush** is the viewer's decision, not the machine's: a flush that was
asked for is a demand, like a press, so `auto-save.ts` leaves it ungated and
`components/FileViewer.tsx` decides whether a closing tab asks. With auto save off a
path-backed document is *not* flushed — closing a tab is not a request to write the file
— while the scratch buffer the shell can write where it lies keeps its temp file, because
that file is how an untitled buffer survives a restart and is not a document the reader
owns. Nothing is abandoned by the switch: the draft keeps the words, the tab keeps its
unsaved dot (the app's standing rule is that the file row speaks only for states with no
safe default, and the dot *is* the unsaved mark), and the row's Save, Cmd+S and the
conflict row's Overwrite all keep writing. The file row's Save button is part of the
feature, not a leftover: it was taken from a file with a path *because* the machine wrote
a second after the typing stopped, so the row shows it again when the switch is off —
labelled `Save`, never `Save As` for a file that has a name, and routed by what the
document is (the editor's own Cmd+S routing), not by which writer prop happens to be set.
`e2e/file-save-lifecycle.mjs` measures all of
it with the page already running, because reading the pref at the decision is what makes
a mid-run flip count.

## The keyboard

`keys.ts` is the codec. `mod` is Monaco's `CtrlCmd` (⌘ on a Mac, Ctrl elsewhere) and
`ctrl` is `WinCtrl` (the Windows key, Ctrl on Windows/Linux) — one entry serves every
platform, and the platform switch only changes the glyphs it prints. A keybinding
number is two 16-bit chords, so `mod+k mod+s` is one number. The canonical word is
Monaco's own user label lowercased (`pgdn` and `down` both arrive as the word the
JSON and the labels print), so `parse → number → words` is a round trip and one key
has one spelling in the record.

`keybindings.ts` is VS Code's model: `{ key, command, when?, args? }` per command,
and the `-command` form for an unbind. **An unbind is a rule at a chord, not a
`key: null` at the command** — that is what `KeybindingResolver.handleRemovals`
reads, and it is the only way to silence one chord of a command that has two
(`cancelSelection`: `escape`, and its secondary `shift+escape`).

**A row of the Keyboard Shortcuts page is one live binding — command, chord, `when`
clause — and that triple is its React key.** Monaco registers a platform rule beside
the rule that applies everywhere (`cursorDown` carries `primary: down` and
`mac: { primary: down }`), and the generated table keeps both, because they are two
rules. `DEFAULTS_BY_COMMAND` collapses them into one row, owned by the rule that
applies on every platform (a `secondary` never beats a `primary`). Without that the
page met two children with one key — `cancelSelection|escape|textInputFocus` — which
React warns about and is free to resolve by dropping a row. `rowKeys` is the page's
own guard above the merge: a repeated identity takes a counter, so the keys stay
unique whatever the data says.

`effectiveKeybindings` is the live keyboard: the user's entries, then the default
rules the record leaves standing. Adding a chord **adds** it — a command keeps the
default chords the user did not take away, which is VS Code's model and Monaco's
resolver. The row's "Change" is `withOnlyChord` (the typed key replaces the row's
key); "Add shortcut" is `withKeybinding` (a chord added beside the others). A
default at the same chord, same command, with no clause, is covered by the user's
entry and the row shows what it took over.

Conflicts are split by whose they are: two of the user's commands on one chord is
news (a notice with the keys named); two rules under a `when` clause are a
conditional, and Monaco's own multi-command keys are reported as a fact about the
editor, never as something the user broke.

What `mod` means is measurable, and is measured: Monaco 0.52's resolver keys its map
by a chord's **words** (`"ctrl+alt+K"`, `"shift+meta+O"`) after translating the number
for the platform it detected from `navigator.userAgent`. `e2e/editor-settings.mjs` runs
the same record on a Linux page and on a Mac page and asserts the two keys — `ctrl` on
the first, `meta` on the second. That is the whole `mod` promise, checked in the
editor's own resolver rather than argued.

`keybindingRulesOf` emits **only the user's entries**. Pi Desk's commands
(`pi.editor.save`, `pi.editor.find`) and the Markdown commands carry their chords on
their `addAction` registrations; registering them as dynamic rules as well puts two
rules of equal weight on one key and makes the winner the order the registrations
happened to run in. `apply.ts` re-registers the user's batch on every change,
disposing the previous batch first.

The Markdown commands are in the catalog **with their chords only while the
Markdown feature's own switch is on** — the page must not offer keys the editor does
not have. `markdownChordOverrides` hands `registerMarkdownCommands` the user's
chords; an unbound command gets an empty list and registers with no key.

## Applying, live

`apply.ts` keeps the registered editors on `globalThis` (like `lib/rpc-manager.ts`'s
sessions): a Next hot reload re-evaluates the module and the page's editors are still
alive, so a module-level `Set` would be replaced by an empty one and the next change
would find nothing.

- A settings change calls `editor.updateOptions()`. **Never recreate an editor**: a
  recreated editor loses cursor, selection, undo stack and scroll position, so a font
  size change would cost the user their place.
- Registration applies the record at once, so an editor created after a change is
  born with it. `onDidDispose` removes the registration, so a viewer that unmounts
  without its teardown cannot leave a dead editor.
- The scope is a function, re-read on every change: the same editor shows another
  file, and the language and files layers follow the buffer, not the mount.
- `registerMonacoEditor(monaco, editor, scope, overrides)` takes a fourth function:
  the **view's own layer**, applied over the record on every apply. The file header's
  word-wrap toggle is the case that demanded it. Registration hands the record over
  the moment the editor is created, so a `wordWrap: "on"` written only in
  `monaco.editor.create` was reset to the record's `off` before the first paint, and
  the toolbar's wrap button did nothing in `Edit` while it worked in `Source`. An
  override that returns `{}` says nothing and leaves the record in charge — which is
  right for the registry and **wrong for a toggle**: `CodeEditor`'s `wordWrap` prop is
  three-state, `true` → `"on"`, `false` → `"off"`, `undefined` → say nothing. A viewer
  with a wrap button always passes a definite boolean, so its `off` outranks a record
  of `editor.wordWrap: "on"`; the `off` that handed the record its value back left such
  a reader clicking a button that moved its light and never moved the text.
- `onDidUpdateEditorModel` re-wires the model the registration owns, so a viewer that
  swaps the buffer in the same editor re-reads the layers and starts owning the new
  model's indentation.
- Registration is **one per live editor**: a second `registerMonacoEditor` for the same
  editor replaces the older entry (its listeners are disposed, the editor is never
  disposed). The registry lives on `globalThis` and outlives the module, so a hot
  reload registers the editor that is still on screen — and an entry left behind applies
  with the *old* module's closure, which knows nothing about the view's layer and writes
  the record over the tab's toggle for the life of that editor.
- `syncMonacoWithEditorSettings(monaco)` runs **once per Monaco module**: the keybinding
  service and the option registry are global to the page, so a second editor
  mounting must not add a second subscription that registers the same rules again.
  Its returned stop is the **page's** handle — every editor gets the same function, so
  an editor's teardown must not call it: closing one viewer would unsubscribe the page
  and leave the open editors following nothing.

`CodeEditor.tsx` creates the editor from
`editorOptionsOf(readEditorSettings(), { languageId, fileName })` and overrides only
`value`/`language`/`theme`/`readOnly`/`wordWrap`/`ariaLabel`. The `wordWrap` override is
registered as the registry's `overrides` layer (`wordWrapRef`) as well as written at
creation, because the registry applies the record after the create and on every change
after that; the layer names `"on"` **or** `"off"` for a viewer that passed a boolean, and
stays silent only for a caller that passed nothing. There is no second
path: the old hard-coded option block and the two `editor.addCommand(...)` calls are
gone, and `components/EditorSettings.section.test.mjs` fails if they come back.

## Rules

- **One Settings entry.** The keyboard and the JSON are pages of `EditorSettings`. A
  second sidebar entry for shortcuts is the regression this pins
  (`EditorSettings.section.test.mjs`).
- **No hand-written Monaco list.** A new option id, key word or chord goes through
  the generator; the catalog may only *narrow* what Monaco documents, and a narrowing
  needs a sentence in `EDITOR_OPTION_EXCLUSIONS`.
- **After a Monaco bump**: `node scripts/generate-monaco-keys.mjs`, then read the
  drift in the generated file — new options are rows, new commands appear on the
  keyboard page, and `monaco-source.test.mjs` tells you what has to be judged.
- **Changes are written and applied immediately** (no Save button), the Markdown
  settings' precedent; every page subscribes to the store's event and to the
  `storage` event, so a second window's change lands here.
- **The shipped editor's values are a parity table, and it is a test.**
  `CodeEditor.tsx` used to carry a 45-line option block. The record is the source of
  an editor's options now, and a transfer like that is where a silent behaviour change
  hides: the parity run over `lib/editor/settings/catalog.defaults.test.mjs` (the old
  literal on one side, `monacoOptionsFor(EMPTY_SETTINGS_FILE, {})` on the other) found
  six drifts — `automaticLayout` (an editor in a resizing panel stops following its
  width), `renderLineHighlight` (`all` → `line`), `renderControlCharacters`,
  `bracketPairColorization.enabled` (the schema default is not a literal, so the
  generator nulls it and nothing else says "on"), `multiCursorModifier` (Alt-click
  cursors) and `unicodeHighlight.{ambiguousCharacters,invisibleCharacters}` (every CJK
  file arrives with look-alike squiggles). Keep that table honest when a default
  moves: the file says why each value is the app's and why the rest are Monaco's.
- **No native popups, and no invented ink.** `scripts/ui-menu-consistency.test.mjs`
  refuses `<select>` and `<datalist>` in `components/*.tsx` — a free-text field with
  suggestions is `AppCombobox`, a fixed choice is `AppSelect`. And the CSS guards in
  `components/AppShell.git-panel.test.mjs` read the *tail* of `app/native-theme.css`,
  so a new section inherits them: no hex, no `rgb()`, no `font-size: Npx` — use
  `--fs-micro/caption/small/body/title` and the existing palette tokens.
- **The auto-save machine's memo deps name the document, never a prop callback.** The
  machine owns the buffer, the revision count, the write in flight and the disk's version;
  a rebuild loses them, and the caller's `onDraftChange` is an inline arrow, so naming the
  draft setter in the deps rebuilt the machine on most renders. Auto save on hid it (the
  dying machine flushed the buffer); with the switch off a Save press answered nothing.
  Ref-route the setter and seed a machine born mid-life — base first, then the buffer.
- **A Pi Desk behaviour is never a row of the record.** `store.ts` keeping to Monaco's
  documented ids is load-bearing: a key Monaco has no name for is a row the page shows,
  a key the JSON carries, and a setting no editor can act on. Such a switch gets its own
  store beside the record (`lib/editor/auto-save-settings.ts`), gates the machine's *own*
  writes and never a press, and leaves a closing tab's flush to the viewer.
- **Storage goes through the store**, under `pi-web:editor-settings` and
  `pi-web:editor-keybindings`. Components never touch `localStorage` themselves.
- **Styling is `app/native-theme.css`** with the shared `SettingsUi` blocks
  (`ConfigSplitView`, `ConfigScopeSwitch`, `ConfigNotice`, `ConfigFooterStatus`,
  `ConfigButton`, `AppSelect`, `AppCombobox`); no inline styles, no new sheet.

## Row labels, and the ~250 names

A row's label is derived from the id (`editor.guides.bracketPairs` → "Guides bracket
pairs") and the id is printed under every row, because the id is the string a reader
copies into the JSON and the string Monaco's documentation names. A translation table
of 249 entries would drift with the generator, so locale names are **optional
overrides**: `EditorSettings` looks up `editor.setting.<key>` directly
(`getLocalePlugin(locale)?.messages[key] ?? getLocalePlugin("en")?.messages[key]`) and
falls back to the derived label — no missing-translation warnings, and a language can
name the rows it cares about. Enum values are shown with Monaco's own
`enumDescriptions` when the schema carries them.

## Checks

```
node --experimental-strip-types --test lib/editor/settings/*.test.mjs
node --experimental-strip-types --test lib/editor/auto-save.test.mjs \
  lib/editor/auto-save-settings.test.mjs components/FileViewer.auto-save.test.mjs
node --experimental-strip-types --test components/EditorSettings.section.test.mjs
node --experimental-strip-types --test lib/i18n/usage.test.mjs lib/i18n/registry.test.mjs
node --experimental-strip-types --test lib/editor/markdown/bridge.test.mjs
node --experimental-strip-types --test components/CodeEditor.completion.test.mjs \
  components/FileViewer.editor.test.mjs components/MarkdownEditorIntegration.test.mjs \
  components/workspace-search.test.mjs scripts/ui-menu-consistency.test.mjs
node e2e/editor-settings.mjs           # in the `npm run test:e2e` list
node e2e/file-save-lifecycle.mjs        # the same list: the switch, flipped with the page running
node scripts/generate-monaco-keys.mjs   # after a Monaco bump
```

The four `CodeEditor.tsx` guards are the fork's existing layers: the typist's Tab and
Enter, the document's words as the completion source, the Markdown command set, the
save and Find commands. What they pin **moved** — the values into the record, the keys
into the shortcuts page — so they read the payload the editor is created with
(`monacoOptionsFor(EMPTY_SETTINGS_FILE, {})`) and the record's default chords. When one
of them fails, restore the behaviour at the new place; putting the literal back in
`CodeEditor.tsx` is the regression, because the record is then not the source.

The e2e is the check that a setting reaches what the user sees: the record is written
by the store's own writers, and the assertions read the **rendered** font size, the
painted minimap's width, the rendered line count under word wrap, the model's
tabSize/insertSpaces under every layer, the resolver's chord words on a Linux and a
Mac page, and what a bound chord and its unbind do to the selection. It also measures
the two paths separately — a record in `localStorage` before the editor is created (the
create-time path) and a change to an open editor (the subscription path) — because
either one can regress without the other noticing. Two notes for whoever reads a
failure there:

- Chromium in this harness swallows the **letter** of a modifier chord (the Control and
  Alt keydowns arrive, the `K` does not), so the chord is dispatched through Monaco's
  own keybinding service using the key code a real keydown of that letter reported.
  Chromium's chord delivery is not what is under test.
- The chord has to be one no browser takes. `mod+shift+o` is Chrome's bookmark manager,
  and a keystroke the browser eats measures nothing; the file uses `mod+alt+k`.
- A page that hosts Monaco reports `Uncaught [object Event]` from Monaco's own
  `Emitter.unexpectedErrorHandler`. Measured against the pre-task `CodeEditor` in the
  same harness: pre-existing, so the file tolerates that one signature and fails on
  anything new.
