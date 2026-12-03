# Editors, diffs, compare and search

Four features the app borrowed from the desktop editors, and the rules that keep
them honest. Each one has one place where the truth lives; the second copy is
where a regression starts.

## 1. The diff layout is one app-wide choice

`lib/diff-view-mode.ts` is the store: `readDiffViewMode()`, `writeDiffViewMode()`,
`subscribeDiffViewMode()`, `diffViewModeListenerCount()`, `resolveDiffLayout()`.
It persists to `APP_PREF_KEYS.diffViewMode` (`pi-diff-view-mode`) and is a React
external store, so **every open diff changes when the switch moves** — a tab that
remembers its own layout is the disagreement this rule prevents.

- `hooks/useDiffViewMode.ts` → `useEffectiveDiffViewMode()` is the only reader.
- `components/DiffView.tsx` is the only diff renderer (`DiffView`, the unified/split
  layouts). `components/FileViewer.tsx`,
  `components/git/log/CommitDetail.tsx` and `components/git/dialogs/GitDialogs.tsx`
  render through it. A new diff surface renders through it too.
- **Settings › General owns the layout's control** (its row writes
  `writeDiffViewMode()`). A diff pane carries no Split/Unified switch: a row of one file's
  header repainting every diff in the app read as a per-tab control, which is the
  disagreement the store above exists to prevent.
- The split layout's CSS is `.diff-split-*` in `app/native-theme.css`.

Tests: `lib/diff-view-mode.test.mjs`, `components/patch-layout.test.mjs`.

## 2. Select for Compare, Compare With

The workflow is VS Code's, and the baseline is **the shell's**: `AppShell` holds
`compareSource`, and `components/FileExplorer.tsx` (the row menu) and the tab menu
are surfaces of it. Two baselines means two answers to "compare with what".

`lib/file-compare-ui.ts` holds the rules:

- `compareActionFor(hasBaseline, target, baseline)` — the row's menu entry
  (`Compare With` when a file is marked, `Select for Compare` when it is not).
- `compareTabId(left, right)` — the tab is `compare:<left>:<right>`, its own view;
  the same file opened plainly is a different question and one tab id cannot carry
  both. `compareTabLabel` / `comparePathsLabel` are the tab's words.
- `compareSourceAfterMove` / `compareSourceAfterDelete` — **a rename moves the
  mark, a delete drops it**. A folder prefix moves everything under it.
- Comparing a file with itself is refused, not drawn as an empty diff.

`AppShell.handleCompareFiles(left, right)` opens the pair with
`{ modeHint: "diff", compareWith: right }`, and **the tab's `compareWith` travels
to the viewer**: `renderPanelGroupBody` passes `compareWith={editorTab.compareWith}`
beside the diff props. The tab's id, its label and its mode are all built from the
pair, and only that prop makes the pane ask `/api/files/compare` — so the line is
load-bearing, and losing it (a merge of one line is enough) opens the second file
as a plain text editor while the tab is labelled `a ↔ b`. That is the failure
`lib/file-compare-ui.ts` names in its own header.

`components/FileViewer.tsx` keeps the compare contract in every outcome:
`pending`, `ok`, `identical`, `failed` — with the path pair and the reason shown
for denied, missing, too large, binary and load-failed. A failure is never shown
as a plain file, and an identical pair says so instead of drawing an empty patch.

Tests: `lib/file-compare-ui.test.mjs`, `components/FileViewer.diff-denied.test.mjs`,
and `components/AppShell.panel-body-kinds.test.mjs` for the prop that reaches the
viewer. `node e2e/ayu-theme.mjs` measures the pane the second press opens — the
caption naming both files, the pair's patch in the Split layout's added and
removed plates, and the `+`/`-` ink of the rows once the layout is switched to
Unified — because a tab that opens the file as text passes every structural check
above.

## 3. Split editors

`lib/editor-groups.ts` is the layout engine (`MAX_EDITOR_GROUPS = 2`;
`openInGroup`, `focusTab`, `showTab`, `splitGroup`, `moveTab`, `closeTabs`,
`dropGroup`, `withSplitRatio`, `persistedEditorLayout`, `layoutFromPersisted`).
`AppShell`'s `editorLayout` state is authoritative:

- `activeFileTabId` is a **reader** of the active column
  (`activeGroup(editorLayout).activeTabId`), and `setActiveFileTabId` writes
  through the layout (`showTab`, `focusTab`, `closeTabs`). Panel code that reads
  the active tab keeps working; there is no second source of truth.
- **A split moves a tab, it never copies it.** One document with two editors is
  two unsaved drafts of one file.
- Each column has its own active tab — reading two documents at once is the point.
- Terminals and the Git view stay panel-level: a terminal is one pty kept mounted,
  the Git view is repository state. A column renders through
  `AppShell.renderPanelGroupBody(group)`.
- **The panel's tab list is wider than its editors, and the renderer knows the
  difference.** One `Tab[]` lists files, terminals, artifacts, side chats and the Git
  view, and three of them carry a `filePath`: a terminal tab's is the shell's cwd, the
  Git view's is the project. So "has a path" is not "is a document": the viewer branch
  is gated on `editorTab` — a file tab (no `kind`) with a path, or a temp buffer
  (`kind === "untitled"`) — and a column whose tab is a terminal answers `null` *before*
  that branch. Gate on `tab.filePath` alone and a load that restored a terminal tab
  mounts a text viewer for a **directory**: the viewer reports a dirty flag for a tab id
  the shell has no file tab for, the shell's `setFileTabs` answers a `prev.map` (a brand
  new array every call), the array renders the shell, the render hands the viewer a fresh
  report callback, the report effect fires again — React's "Maximum update depth
  exceeded", one cycle per frame, with the Git panel's reads caught in the same flush.
  Three defences, all pinned: the kind gate, `components/file-tab-state.ts`
  (`setTabDraft` / `setTabDirty` return the **same** array when the id matches no file
  tab, or the value already matches — an answer the list cannot use changes nothing),
  and `FileViewer`'s dirty effect, which reports through `onDirtyChangeRef` and
  depends on `[dirty]` alone, because the shell hands the report as a fresh arrow per
  render. Pinned by `components/AppShell.panel-body-kinds.test.mjs`,
  `components/file-tab-state.test.mjs` and `e2e/panel-terminal-tab-loop.mjs`.
- The viewer's answers travel by tab id (`handleFileDraftChange`,
  `handleFileDirtyChange`, `handleFileViewerStateChange`), so the id is the address:
  two columns are two documents, and an answer addressed to an unknown tab is dropped,
  not appended to.
- Closing a column asks the shell's close handlers first, so a dirty editor is
  confirmed and never thrown away.
- Persistence is optional fields on `PersistedWorkspace` (`editorGroups`,
  `activeGroupId`, `splitRatio`) restored by `hooks/useDesktopWorkspaceTabs.ts`.
  A workspace saved before the split restores as one column.

Tests: `lib/editor-groups.test.mjs`, `components/AppShell.file-viewer-state.test.mjs`,
`components/AppShell.panel-body-kinds.test.mjs`, `components/file-tab-state.test.mjs`,
`components/AppShell.git-panel.test.mjs`, `components/side-chat.test.mjs`,
`e2e/panel-terminal-tab-loop.mjs`.

## 4. Find and replace

**`lib/text-search.ts` is the matcher, and it is the only one the app owns.** The
workspace route and the results panel ask it; a second matcher written by this app
would answer the same query twice, differently. The **open file** is the exception
by design: its Find and Replace is Monaco's widget, with Monaco's own matching (see
below) — one find surface per editor, so there is no second field to keep in step.

- Literal queries are escaped; regex queries keep JavaScript's syntax. Inline
  flags `(?i) (?s) (?m) (?u)` lead the pattern; an unsupported one is named.
- Whole word uses Unicode-aware boundaries, not `\b` (which cuts a word at a
  non-ASCII letter).
- The glob dialect: `*`, `?`, `**`, `{a,b}`, root-relative slash paths, and a
  trailing slash for a folder. `globMatchesPath` makes a bare `node_modules`
  exclude everything under it, which is what the reader means.
- Matches carry line, column (1-based), `matchText` and a `preview` row with
  `previewColumn`, so a result row is one render.
- A replacement is expanded by `expandReplacement`, not `String.replace`:
  `$&`, `$0`, `$1`–`$99`, `$<name>`, `\n`, `\r`, `\t`. `preserveCase` keeps the
  source's shape (`FOO`/`Foo`/`foo` → `BAR`/`Bar`/`bar`) for a case-insensitive
  literal.
- Caps: `MAX_QUERY_LENGTH`, `PREVIEW_MAX_CHARACTERS`, `MAX_MATCHES_PER_FILE`,
  `MAX_SEARCH_FILE_BYTES`, `MAX_TOTAL_MATCHES`, `MAX_FILE_PREVIEW_MATCHES`. A
  search that stops early says so (`truncated`, `listingTruncated`) — the panel
  never presents a partial answer as the whole answer.
- `fingerprint` + `checkReplacementTarget` are the safety rule a replacement is
  built on: bytes that moved since the search are refused.

### The workspace search

`lib/workspace-file-list.ts` lists the workspace once for everybody: `git ls-files`
where there is a repository (so `.gitignore` is honoured), a bounded shallow walk
elsewhere. `app/api/file-index` and the search route share it.

`app/api/files/search/route.ts` (`POST /api/files/search`) is the only thing that
touches the disk:

- authorized through the file-access roots, `cwd` resolved by realpath, `.git` and
  the credential stores skipped, bounded read concurrency;
- **search** answers `files` (each with `absPath`, `mtimeMs`, `fingerprint`),
  `totalMatches`, `scannedFiles`, `skippedFiles`, `skippedBinary`, `truncated`,
  `listingTruncated`, `durationMs`, `pattern`;
- **replace** refuses a file that is stale, missing, **dirty**, too large, binary
  or outside the writable roots, writes the rest through `writeProjectFile`, and
  answers `written` / `refused` / `totalReplacements`. `MAX_REPLACE_TARGETS` caps
  one request.

`lib/workspace-search.ts` is the client's protocol and its words (a refusal
reason is a label key, never the route's English sentence). `hooks/useWorkspaceSearch.ts`
debounces (`SEARCH_DEBOUNCE_MS`), drops a late reply by request token, and reads
through `fetchWithDeadline`/`PANEL_READ_TIMEOUT_MS`, because a request queued
behind the page's streams has no server to time it out.

`components/WorkspaceSearchPanel.tsx` is the panel. It lives in the explorer's
search box as a second mode (`Names` / `Content`), so the box never grows a second
control surface. The switch is the section's **first** row and only the search that is
on renders under it: `Names` puts the "Search files…" field in the row the content
panel's "Search in files" field takes (its switches, filters and the replace row are
not there), `Content` takes the names field away and the panel fills the section. That
row is **one box for all three fields**: `.file-search-input`, `.workspace-search-input`
and `.workspace-search-filter-input` share one rule (24px tall, `--fs-caption`,
`--radius-xs`, `--bg-hover` — the fill the Git view's "Search branches" field wears, so
the two ends of the workbench draw one control; the pressed-in `--bg-field` well these
three used to paint is gone) and the names field adds only its 24px gutters
for the magnifier and the clear button, plus the panel's mono. Sized on their own they
measured 28.5px against 24px, so the field grew and slid when the mode switched — the
same control in the same slot read as two controls.

The
strip is **shorter than the field it switches** and **centred over it**: `--file-search-mode-h`
is **20px** (28px for a thumb, where the field is 36px), not the panel header's
`--panel-header-control-h` it used to share. The strip is not a header row — it is a choice
floating above a box that spans the panel — and at the header's 24px it was taller than that
box while sitting flush left, so the pair read as a label of its first segment. The row now
answers `justify-content: center` (`.file-search-mode`), and its outside corner follows the
shorter box: `--file-search-mode-radius` is **4px** (5px on a thumb), because the header's
`--radius-sm` reads as a pill on a 20px segment (the tab strip's `--strip-control-radius` is
the same rule at its own height). Names leading, Content trailing, and
the seam between the segments stays square. `e2e/file-search-mode-strip.mjs` mounts the real
`FileExplorer` and measures the strip's box against the field's, the centring, and the corner
stack, in both pointer classes and both themes. The plates mix `--text` at the palette's
strengths (`--tab-plate-strength`, `-hover`, `-deep`, `-deep-hover`: **13 / 19 / 17 / 23%**
in the light theme, **7 / 13 / 11 / 16%** in `html.dark`), so every segment strip in the app
— the file header's tabs, the Git view's `Log` / `Commit`, this strip — deepens together with
the page it sits on. **The file header's lit tab wears no plate of its own** (2026-12, second
pass): its `[aria-pressed="true"]` rule paints `--tab-plate`, the fill every tab at rest already
wears, and its glyph goes to `--accent` — the ink every other switch in that row wears when it is
on. Picking a view therefore moves no background: the strip stays one band of equal boxes and the
open view is named by the lit mark, which is also the row's own language ("the plate is the
pointer's, never the control's"). The pointer's stronger plate lands on every tab, the open one
included, and the open tab keeps its accent glyph under the cursor. The tab used to be filled
deeper than its neighbours — `--tab-plate-active` at 7%, then the row's deep
`--file-header-plate-on` (17%, deeper than the outline column it opens), and the raised `--surface`
before that, the whitest thing on the row, a hole opened for the view it names. Today
`--file-header-plate-on` is the **outline's toggle** alone, the row's one plate-paying switch, and
the light theme asks even it for no plate. Pinned by `app/native-theme-panel-headers.test.mjs`
(the declarations, the strengths, the rule order) and measured in a browser by
`e2e/file-header-active-plate.mjs` (one fill across the strip, the accent glyph, the pointer's
lift, the outline's states). The dark theme's open outline is a known gap named in that run: the
row's on-plate is `var(--surface)` and `.file-viewer-shell` rebinds `--surface` to the file's own
page, so the fill paints nothing over the header.
The light theme needs the strong pair because a near-white panel hides
a 7% film; the dark theme keeps the shallow one because 13% of light ink over near-black is
a lit box that outshines the raised `--segment-selected` and inverts the strip.
`Content`'s plate is the **deep** pair, a step under `Names`' at rest: the mode that walks
the workspace and brings switches, filters and a replace row reads as the heavier segment
before anything is clicked, while the lit state stays one rule for both
(`.file-search-mode-content` overrides only the two plate vars). None of the three fields — names, "Search
in files", "Replace with" — takes a line on focus: `--accent` is near-white in the dark
theme, so the `inset` ring they used to draw was a white border on the box the user is
typing into. It opens from the panel strip's magnifier, from a folder row's
**Find in Folder** (which scopes the search to that folder), and from
⌥⇧F / Alt+Shift+F (Option/Alt **and** Shift, and no primary key: plain ⌘F / Ctrl+F
belongs to Monaco's Find and Replace, and a bare ⌘⇧F sits one keypress from it, so the
workspace search takes the one modifier pair no editor accelerator of ours uses). A focused
Monaco that answers `Shift+Alt+F` on its own (its Format Document chord) prevents the key,
and `handleWorkspaceSearchShortcut` refuses a key something nearer already took: the editor
keeps its formatter, and every other surface gets the search.
A replace-all asks once and confirms on the second press, and
every refusal is listed under its own name.

### Clicking a result: the file opens **at the line**

A result row and the file's own row (its first match) both go through
`handleOpenSearchResult`, which writes `revealLine` and a **`revealToken`** onto
the tab (`components/file-tab-state.ts`, `TabBar`). The line is the address and the
token is the asking: without the token a second click on the same row, or a row in
the file that is already the active tab, restates a line the tab already carries and
the viewer never moves — which is exactly how this first shipped.

`components/FileViewer.tsx` honours the request in every view that can show a line:

- **source** — the row is scrolled to the middle and flashed (`.is-revealed`);
  a file past the `Source` view's colouring window (4000 lines, see
  `docs/agents/fork-editor-theme.md`) has its tail drawn as plain rows, and those
  rows carry the same `data-line-number`, **numbered on from the line the colour
  stopped at** — a reveal, a selection-mention and a range in a 5946-line file
  address the right line in both halves, which is what the offset exists for.
  The row is asked for over a bounded number of frames (`REVEAL_RETRY_FRAMES`) and the
  request is **spent only when the row has a box**: a panel that is still opening has no
  scroll position to move to, and a latch set before the jump is the report that clicking
  a result opened the file and went nowhere;
- **edit** — Monaco reveals the line, puts the caret on it and flashes it
  (`.editor-revealed-line`, one `createDecorationsCollection`, cleared on the
  flash's timer and on unmount). The request travels to `CodeEditor` as `revealLine` plus
  `revealToken`, and the **widget's** effect carries it, gated on the editor being created
  and applied again on the frame the panel's box settles: the frame a file's read lands in
  is not a frame Monaco exists in, so the viewer's own effect answers only for the views
  that draw rows (it used to fire the imperative handle into a frame with no editor, spend
  the request, and leave the file at its top);
- **preview** — the rendered document has no lines, so the viewer **switches to
  source** first: a reader who clicked line 1284 asked for a line. (The outline's
  own jump stays in the preview, where a heading *is* an element.)
- **diff** — a line of the file is not a row of a diff; the file opens and the
  reader switches, which is the honest outcome and not a silent miss.

A large file is read in chunks, so a line past the loaded text asks for the rest
**once per request** (`revealChunkRef`) and lands when the answer arrives. The flash
length is one token (`--reveal-flash`) and one keyframe in `app/native-theme.css`;
the component's timer (`REVEAL_FLASH_MS`) is the same number. No reveal bumps the
viewer's `viewerRevision`: a tab does not remount for a jump, so an unsaved buffer
keeps its undo history.

A markdown preview's image goes through `lib/image-src.ts`: a document that writes
`![]()` has no target, and `src=""` is the page's own URL — the browser downloads
the app's HTML into the element and React calls it out. The guard answers `null`
and the attribute is left off (the chat's markdown, the file preview, and the user
message's image gallery all go through it).

### The open file's Find and Replace: Monaco's own widget

`components/CodeEditor.tsx` draws **no** find row. The record's `pi.editor.find`
chord (⌘/Ctrl+F), the context-menu row and the handle's `openFind()` all call the
one helper `openMonacoFind()`, which focuses the editor and runs Monaco's
`actions.find`. The widget, its field, the case / whole-word / regex switches, the
`x of n`, the query history, Find in selection and Replace are Monaco's. Monaco
seeds the field from the caret's word (`editor.find.seedSearchStringFromSelection`,
`always` by default), hides the replace half of the widget in a read-only editor,
caps its own highlighting and says what it stopped at, and Escape is its own key.
Its Replace edits **the model**, so:

- an unsaved draft is searched and replaced as the reader sees it,
- the tab's dirty mark and its save path stay the editor's,
- nothing reaches disk behind the reader's back,
- and the workspace panel **refuses that file by path** (`getDirtyPaths` →
  `dirtyPaths`), because writing the file under the buffer would eat the draft.

One find surface per editor is the rule: the app's own row beside Monaco's was the
regression — two fields, two key sets, a subset of the switches, and ⌘F that opened
the app's row instead of the widget the reader asked for. The app's only CSS for the
widget is the row's centring (`e2e/editor-find.mjs` measures the field, the buttons
and the close glyph on one centre line, and the gesture: ⌘F opens it, the field
counts the buffer, Escape closes it, `.editor-find` exists nowhere) and its radius
and shadow. The ink is the editor theme's (`editorWidget.background`,
`editor.findMatchBackground`, `editor.findMatchHighlightBackground`).

Tests: `lib/text-search.test.mjs`, `app/api/files/search/route.test.mjs`,
`lib/workspace-search.test.mjs`, `components/workspace-search.test.mjs`,
`components/file-tab-state.test.mjs`, `lib/image-src.test.mjs`,
`e2e/editor-find.mjs`.

### Attribution

The search and replace rules (inline flags, the word-boundary rule, the glob
dialect, the preview-row shape, the case-preserving replacement, the
version/fingerprint guard) are modelled on JetBrains' Find in Files and on
`jbsearch`, which is MIT-licensed. The engine here is written in TypeScript for
this app's constraints (files on disk **and** in editors at once), not copied.

## 5. One document, one identity: the tab id

The panel renders one viewer at a time, so switching tabs **unmounts** the editor.
Monaco keeps a document's *text* in its own model registry (keyed by URI), which is
why the words survive a tab switch; its **view state** — scroll, caret, selection,
folded regions — lives on the widget, the part that is unmounted. Both are keyed here
by the **document key the shell passes, the tab id**, never by the path:

- a temp buffer and a browser-picked file have no path, and keying pathless tabs by
  `Uri.file("")` gave every one of them the same model — text typed in `Untitled-2`
  appeared in `Untitled-1`, and the Markdown layer read the wrong document;
- saving a temp file **converts its tab in place** (`convertUntitledTabToFile`), keeping
  the id, so the model, the caret, the undo stack and the stored position follow the
  document onto the new path. The flow that closed the tab and opened a new one emptied
  the editor of the words the reader had just typed and saved;
- a language mode and an indentation choice are the **document's** too, and ride on the
  tab (`languageOverride`, `indentOverride`).

The position is recorded **as the reader moves** — on scroll and caret change, 100 ms
trailing, and immediately when the editor is blurred, which is what clicking a tab bar
row does — and *not* at unmount. Measured in the browser: by unmount time the widget's
layout has shrunk with the panel and Monaco has pulled the caret into the smaller
viewport, so a state captured there names a scroll the reader never had, three lines off
on a document with wrapped rows. The store is bounded (64 entries; the least recently
shown document is the one that forgets).

Restoring that state asks Monaco for a cancellation the app cannot own. The saved state
carries the word highlights the reader had on screen, so `restoreViewState` hands them to
the word-highlight contribution; its `restore()` cancels its own 50 ms delayer — on the
promise that contribution's cursor listener created and **discarded** when this very
restore moved the caret. The `CancellationError` has no handler, so it reaches `window`
and the dev overlay prints `⨯ unhandledRejection: Canceled: Canceled` under a stack whose
last application frame is the restore. Upstream fixed it inside its own file
(monaco-editor #4702 and #4904, vscode#285887 — suppress the `runDelayer` triggers), which
leaves a consumer no seam. `lib/cancellation-gate.ts` is the app's answer, on the
cancellation's **own shape** — `name` and `message` both `Canceled`, the shape of Monaco's
`CancellationError` and of WebKit's cancelled-operation `DOMException`:
`preventDefault()` (the browser's own `Uncaught (in promise)` report) **and**
`stopImmediatePropagation()`, because the event is dispatched to every listener on
`window` and the dev overlay forwards whatever its listener is handed, without asking
whether the page handled it — measured: with only `preventDefault`, the terminal keeps
printing `⨯ unhandledRejection: Canceled: Canceled`. Everything else flows on: a rejected
`Error`, a `RequestTimeoutError`, an `AbortError`, a string reason. The stated cost of
cutting the chain: a page listener registered after the gate (an error reporter, an
analytics sink) does not see cancellations. The gate must be **first**, hence the document
head. Which listener is first is Next's own code, so this is stated as the measurement it
is: in the reader's scenario on a real dev server, a gate installed from the editor's
module silenced the browser and left the `[browser] ⨯ unhandledRejection: Canceled:
Canceled` line in the terminal, and the same gate installed from the head printed nothing.
The module-side install remains, for a page that hosts the editor without the root layout;
both share one install flag, and only the install that added the listener owns its stop.
`e2e/editor-view-state-cancel.mjs` measures the page-side half of the same fact: a
listener registered after the gate is never handed a cancellation. **Never widen the rule:** the
shape is a cancellation, and a gate that swallows more is how a real failure goes
unreported (`lib/fetch-timeout.ts` solved its sibling case by handling the app's own
promise, which is what to prefer wherever the promise is the app's). The structural cure
is a Monaco built with that upstream change in it — the installed 0.52.2 has the leak, and
`e2e/editor-view-state-cancel.mjs` fails the day a bump fixes it.

Files: `components/CodeEditor.tsx`, `lib/editor/view-state.ts`,
`components/file-tab-state.ts`, `lib/untitled-tab.ts`, `components/AppShell.tsx`,
`lib/cancellation-gate.ts`, `app/layout.tsx` (the head script).

Tests: `lib/editor/view-state.test.mjs`, `lib/cancellation-gate.test.mjs`,
`components/AppShell.untitled-save.test.mjs`,
the store leg of `e2e/editor-document.mjs`, and `e2e/editor-view-state-cancel.mjs` for
the restore in a live Monaco: the cancellation is seen by the page, marked handled, not
reported by the browser, and the caret and scroll come back to the line the reader left.

## 6. The save's base is a version string, not a timestamp

`stats.mtimeMs` is a float on APFS and ext4, and the app used to print it two ways that
do not agree: `stat.mtime.toISOString()` — a Date Node builds by **rounding** the float —
and `new Date(mtimeMs).toISOString()`, which **truncates** it. The write guard compared
`Math.round(fresh stat.mtimeMs)` with `Date.parse(the string the client echoed back)`, so
a file whose fraction is .5 or more answered one millisecond apart for its own unchanged
bytes: the save that had just succeeded made the **next** save a 409, and the app told the
reader the file had changed on disk when the only thing that had touched it was their own
save. Files with a fraction under .5 answered "equal", which is why the report named some
files and never others, and why a probe whose fraction was .2 did not reproduce it.

- `lib/file-version-stamp.ts` builds the version the server answers with
  (`v<trunc(mtimeMs)>.<size>`) and owns the one print form of a modification time,
  `mtimeIso` — the rounded millisecond, which is what `stat.mtime` has always said. The
  read, the meta, the watcher's frame and a write's answer all carry `version`,
  `mtimeMs` and `size`.
- `lib/file-write.ts` compares `baseVersion` **by equality** — no arithmetic to lose a
  digit in — and refuses. `allowOverwrite` is the reader's explicit "write over it", and
  the only way past a refusal. The older `baseMtime` shape is kept, and it rounds both
  sides, because its wire form is the rounded `stat.mtime`.
- `lib/file-self-writes.ts` records the path and version this server wrote, and the
  watcher's frame says `self`. The frame is a hint; the **client** decides, because a
  second window's save is a real outside change to this one.
- `lib/editor/auto-save.ts` keeps one save in flight, queues the newest buffer behind it,
  drops an answer whose token is stale, and moves the base forward by version — a late
  read can never move it backwards, which is the other half of the false conflict.
- **Settings › Editor › Auto save** (`lib/editor/auto-save-settings.ts`) is the app's
  switch for that machine. On is everything above. Off shuts every write the machine
  starts *by itself* — the quiet-period timer (asked at the tick, so a flip inside the
  reader's second counts), the follow-up a write leaves behind, and the closing tab's
  flush for a document that has a path — and it never shuts a save the reader asked for:
  Cmd+S, the header's Save, the conflict row's Overwrite all write. It is Pi Desk's own
  pref, not a Monaco option, so the three-layer record and the Settings JSON have no key
  for it (`store.ts` drops ids Monaco does not document, and a key no editor can act on
  is the setting that silently does nothing); the row sits at the head of **General**,
  for the Global scope. Nothing is abandoned with it off: the draft keeps the words, the
  tab keeps its unsaved dot — the dot is the mark the row never duplicating — and the
  scratch buffer the shell can write where it lies keeps its temp file, which is how an
  untitled buffer survives a restart. The header row answers the switch too: its Save
  control was taken from a file with a path *because* the machine wrote a second after
  the typing stopped, so with the switch off the row carries it again — an icon (the
  disk, `FileSaveIcon`) at the row's leading edge, **before** the Markdown commands, on
  the row's one square-chip family (`.file-viewer-icon-button`), the word kept as
  tooltip and accessible name and painted nowhere (`.file-viewer-mode-label`). A scratch
  buffer keeps its words (`Save As…`), because the gesture it offers opens a panel; a
  file with a path never wears that word.
- **Command-S is scoped by ownership, never by a broadcast.** Monaco owns
  the chord inside its own buffer (`pi.editor.save`, chord from the Keyboard Shortcuts
  record) and its command calls the viewer's `onSave`; the viewer's own **capture
  listener on `window`** answers the same key when the press is aimed at it — the event's
  target inside that viewer's `.file-viewer-shell`, or the focus that viewer holds —
  because a chord Monaco has registered can answer nothing (its precondition is not met,
  a webview hands the event to the document) and the press is gone before any viewer is
  asked. Capture runs in every viewer the panel keeps mounted, so **ownership** is the
  gate: the window capture listener this family replaced saved every open file at once
  and asked the OS panel for every scratch buffer in the strip. A press the viewer takes
  calls `preventDefault` and `stopPropagation`, so the browser's Save dialog and the
  inert chord both stay out. With the app's auto save off, this gesture plus the row's
  chip is the whole way to save, so it answers on the toolbar, the preview and the row,
  not only on the caret.

- The machine is **one per document identity**, and its memo deps are the seam. It owns
  the buffer, the revision count, the write in flight and the disk's version, and a
  rebuild loses all four. `onDraftChange` is an inline arrow in every caller (AppShell
  passes one per tab), so the viewer's `setDraftAndDirty` identity moves on most renders
  — and a memo that named it in its deps rebuilt the machine on most renders. Auto save
  on hid that completely: the dying machine flushed the buffer on its way out, so the
  words reached the disk and the reader never saw the machine die. With the switch off
  the flush is not asked for, and a Save press on the fresh machine answered *nothing* —
  measured in `e2e/file-save-lifecycle.mjs`, which also found the header row's Ctrl+S
  silent for a file with a path for the same reason. So: the setter reaches the machine
  through a ref, the machine's deps name the document, and a machine born in the middle
  of a document's life is **seeded** — the disk's version first (a write must carry the
  version it was read at, and the mirror reads the machine's answer back, never the offer
  it refused), then the buffer.

Files: `lib/file-version-stamp.ts`, `lib/file-write.ts`, `lib/file-self-writes.ts`,
`lib/editor/auto-save.ts`, `lib/editor/auto-save-settings.ts`, `lib/file-watch-stream.ts`,
`lib/file-watch-channel.ts`, `app/api/files/[...path]/route.ts`, `components/FileViewer.tsx`,
`components/EditorSettings.tsx`.

Tests: `lib/file-version-stamp.test.mjs`, `lib/file-self-writes.test.mjs`,
`lib/editor/auto-save.test.mjs`, `lib/editor/auto-save-settings.test.mjs`,
`components/FileViewer.auto-save.test.mjs`, `components/FileViewer.editor.test.mjs`,
`e2e/file-save-lifecycle.mjs`,
`app/api/files/write-route.test.mjs`.

## 7. The header row, and the document's two menus

The row is 29px on the pointer tier (`app/native-theme.css`) — the 44px it replaced was
mostly air, and the controls in it are 28px — and keeps **44px on `pointer: coarse`**,
where the mode buttons are thumb-sized and a short row clips them. The row carries no
inline style: the sheet owns its height, ink and border, and its padding.

The row says **which file this is**: the name, then the folder it lives in in muted ink,
with the whole path on the tooltip and the name truncating last. The caption
(`markdown · 81 lines · 3.5 KB`) is out, onto the tooltip; so are the words "Saving…" and
"Saved" — the editor saves itself a second after the typing stops, so that sentence
reported a machine doing its job. What the row keeps in words is the one state with no
safe default: `files.editorConflict`, the file changed under the editor. Its buttons answer
only the states the app cannot resolve by itself — Reload, Overwrite; the **Revert** button
is out, because with auto-save the buffer trails the typing by a second, so it undid edits
the reader had not looked at, and the tab's dot is already the mark that says an edit is on
its way to disk. The outline starts closed, because a column that opens by itself takes
width from the file the reader opened.

**The mode a file opens in is the shell's answer, not the file's** (`lib/file-viewer-state.ts`:
`defaultFileDisplayModeForPath` / `resolveInitialFileDisplayMode`, keyed on the
`FileViewerHost` the viewer reads once at mount). The **desktop app** opens a file in
**`Edit`** — it is an editor over the repository, so the buffer is the first view, and a file
the editor cannot hold (bytes, a deleted diff) falls back to **`Source`** in the same way a
preview default falls back for a file with no rendered form (`effectiveDisplayMode` is the one
place that answers). The **web app** — a browser, a phone, a paired phone — opens a file to be
**read**: **`Preview`** for the Markdown/HTML/table files the viewer can render, **`Source`**
for everything else, which has no Preview tab in the strip to open. A restored tab, an open
hint (a diff row, a search result, "New file" in the explorer, "Open in editor"), and
`initialState.displayMode` all win over the platform default, as they always did; only a file
opened with no prior choice follows it. The pins are `lib/file-viewer-state.test.mjs` and
`components/FileViewer.state.test.mjs`.

**The outline's column is the reader's, and its floor is the header's.** Its width is dragged
from the column's left edge (`panel-resize-handle` + `hooks/useResizablePanel`, the width kept
per device in `pi-file-toc-width`, written as `--file-toc-width`, 268px by default) and capped
at 45% of the document's row, so an outline can never starve the text it points at. The floor
is not a number the component invented: it is the **measured** width of the header's
`Source / Preview / Diff / Edit` strip (`.file-viewer-mode-switch`, `modeStripRef`), the
narrowest row the file's header can be, so the outline narrows to exactly that and the document
under the header keeps a column the header fits; 160px is the fallback a file with a single
view gets, before anything is measured. The floor reaches the **layout** as a variable, not only
as the drag's clamp: the component writes `--file-toc-min-width` (the strip) and `--file-toc-cap`
(45% of the row, **raised to the floor** when the row cannot pay), and the sheet reads
`min-width: var(--file-toc-min-width, 160px)` with `max-width: var(--file-toc-cap, 45%)`. A static
`max-width: 45%` alone cut the column *narrower* than the strip in a narrow panel — a cap under
the minimum is not a minimum — while the share is what keeps the document readable. The strip and
the row are both observed, and `reclampWidth` answers the cap when
the panel, the expand button or the viewport moves the row. A drag and the separator's `Home`
key both stop at the strip.

**The panel's two side columns are one plate, and no rules.** The file list and the outline
paint the same token, `--file-list-bg`, a clear notch deeper than the sidebar's plate in both
themes (light `#e8e8ea` under `--bg-panel`'s `#f0f0f1`, dark `#131314` under the page's
`#19191a`), with the document's page (`--editor-bg`) as the surface between them. Neither column
carries a hairline on its inner edge — the step in the plate *is* the separation, and a rule
drew a second line beside it — and the resize handle in the seam stays invisible (`app/native-theme.css`).
A file's own header rows (`.file-viewer-toolbar`, `.file-workbench-toolbar`) paint
`--file-header-bg`, which is `var(--editor-bg)` in **both** themes: the header is the top of the
file's page, and the dark theme used to ride the panel's page (`#242424`) over the file's
near-black (`#0b0e14`), which put a band across the top of every open file. The pins are
`components/FileViewer.toc.test.mjs` and `app/native-theme-panel-headers.test.mjs`.

The tab's **trailing slot** (`file-tab-trailing`, `app/native-theme.css`) is a fixed 20px
box that carries the unsaved dot and the close `×` in the same place, never both. A dirty
tab at rest is the dot alone — the `×` is at `opacity: 0` with `pointer-events: none`, so
an unsaved buffer is never closed by a stray press, and a `×` printed beside a dot read as
a saved document — and the pointer on the slot swaps in the `×`, centred where the dot
was. Both marks stay laid out, so the first keystroke, the hover and the Save all leave
the tab the same width. The swap is `opacity` and not `visibility` on purpose: an element
at `visibility: hidden` is not a tab stop, so a keyboard user could never reach the `×`;
`:focus-visible` reveals it and the `~` sibling rule takes the dot out of the way.
`e2e/git-tab.mjs` measures the rest state, the swap, the shared centre and the slot that
does not move.

`components/EditorDocumentMenus.tsx` puts the document's two settings beside Download.
The language list is **Monaco's registry** (internal ids filtered, aliases preferred, a
filter box because the list is eighty rows), so an id the menu offers is an id the editor
can be told; the tokenizer is loaded before `setModelLanguage`, so the choice arrives
with its colours. A language choice re-colours the file and marks nothing dirty. A kind
and a size are the model's setting, re-applied after each edit because Monaco re-reads
indentation from content; "Convert indentation" and "Trim trailing whitespace" are
edits — one `applyEdits`, undoable, and the tab takes its unsaved mark.

Files: `components/FileViewer.tsx`, `components/EditorDocumentMenus.tsx`,
`components/CodeEditor.tsx`, `lib/editor/document-settings.ts`,
`lib/browser-file-open.ts`, `hooks/useResizablePanel.ts`, `app/native-theme.css`.

Tests: `components/FileViewer.header.test.mjs`,
`lib/editor/document-settings.test.mjs`, `lib/browser-file-open.test.mjs`,
`components/FileViewer.toc.test.mjs`, `app/native-theme-panel-headers.test.mjs`,
`e2e/editor-document.mjs`, `e2e/editor-layout.mjs`, `e2e/git-tab.mjs`.

## 8. The model is the document while the reader types

Typing fast used to corrupt the text: `test` became `tset`, `tst`, a word with a letter
missing, characters in the wrong order. Typing slowly was fine. The keystrokes are not
the part that breaks — a full-document write is, and the write came from the app. The
editor's value effect took any `value` that was neither the model's text nor the text of
the editor's last report and replaced the whole document with it. A render carrying an
**older snapshot of the same document** is exactly that: the disk's bytes a save's settle
is about to replace, a read that was in the air while the reader typed on, a parent that
clears its draft one render before it states the new content. The replacement deletes the
keystrokes, and `editor.setPosition` puts the caret at a column the older text does not
have, so the *next* character lands inside the word — `tset`. What the auto-save then
writes to disk is the truncated buffer, because the replacement fired the change report
that feeds the draft.

The rule is `lib/editor/document-sync.ts`, and it needs one fact the text cannot carry:
**what the parent's bytes are**. The parent names them with `contentSource` — the document
plus the read that produced them (`contentSourceSeq` in `FileViewer` moves on every
accepted read and nowhere else; typing, a save's settle and a clear of the draft never
move it). A prop whose source is the one the editor already applied is an older snapshot
of text the model owns, and the model stands; a prop with a new source is the document
moving — the first read, a Reload, a watcher's change, a tab's document — and it is
applied. A parent that names no source keeps the old contract, which is what the editor's
test fixtures do. Marking the source is part of the rule: a render whose text the model
already matches marks it applied, because that is how the disk's older bytes arrive the
first time, and the settle that re-states them must be refused.

Consequences worth keeping: the auto-save machine needed no change (its revision and
one-write-per-file rules already held — measured in the harness, scenarios 1-4 pass
before and after), and the document replacement that survives is the document's own, so
the caret, the selection and the undo stack are untouched by ordinary typing.

Files: `lib/editor/document-sync.ts`, `components/CodeEditor.tsx`,
`components/FileViewer.tsx`, `lib/editor/auto-save.ts`.

Tests: `lib/editor/document-sync.test.mjs` (the decision table),
`e2e/editor-typing-sync.mjs` with `e2e/editor-typing-sync.fixture.jsx` (real Monaco,
real typing, a files API whose read and write answer at a latency the test sets: typing
before the debounce, across it, a write response mid-typing, a read mid-typing, a stale
render between keystrokes, the settle in two passes, the `tset` sequence, and the reload,
external update, undo/redo and two-document isolation that must keep working).

## The header's word wrap, in both text views

The row's wrap button is the view's switch for any text the tab shows, and the two views
answer it in different languages: the read view wraps in CSS (`.file-source-view`,
`white-space: pre-wrap`), the `Edit` tab wraps through Monaco's `wordWrap`. Monaco is the
harder half, because the tab's toggle is a layer **over** the Settings › Editor record:
the editor registry applies the record to a live editor on registration and on every
change, so a toggle written only at creation is reset to the record's `off` before the
first paint, and the button appears to do nothing in `Edit` while `Source` keeps wrapping.
`registerMonacoEditor`'s `overrides` argument is that layer, read on every apply, and a
live editor has exactly one registration (see
[editor settings](fork-editor-settings.md)).

**The layer answers in both directions.** `CodeEditor`'s `wordWrap` prop is three-state:
`true` writes `wordWrap: "on"`, `false` writes `wordWrap: "off"`, and only `undefined` (a
caller with no wrap switch of its own) says nothing and leaves the record in charge.
`FileViewer` hands over a definite boolean, so the header owns this tab's wrap exactly as
its `Source` half does. The `off` that used to "say nothing and hand the record its value
back" is the bug: a reader whose record sets `editor.wordWrap: "on"` (the global layer, or
a `*.md` layer) saw the button's light move while the prose stayed wrapped, in every
direction, on every click — and `Source` kept wrapping the whole time, because CSS never
asked the record. An `off` is an answer, not a shrug.

Files: `components/FileViewer.tsx` (the button and the tab's `wrapLines`),
`components/CodeEditor.tsx`, `lib/editor/settings/apply.ts`.

Tests: `e2e/editor-word-wrap.mjs` with `e2e/editor-word-wrap.fixture.jsx` (the real
`FileViewer` in the `Edit` tab, over a served Markdown file: a long paragraph is one row
overflowing the editor's box with wrapping off, several rows inside it with wrapping on,
and the button's `aria-pressed` moves with the text; the second pass runs the same
gestures with `?record=on`, a record of `editor.wordWrap: "on"`, where the `off` gesture
has to win); `lib/editor/settings/apply.test.mjs` pins the override layer and the
one-registration rule.

## What is not verified

- `e2e/editor-find.mjs` needs a Chromium download and an esbuild bundle of the
  fixture (`e2e/editor-find.fixture.jsx`); it is in `npm run test:e2e`, and it
  measures Monaco's `.find-widget` — the widget the app now uses, opened both by the
  record's chord and by `window.openFindInEditor`.
- No browser run happened in that session, so no pixel of the split editors, the
  floating widget, the split diff or the results panel was looked at there.
  (Since then: `e2e/editor-document.mjs` runs the header's menus, the wrapped-text
  indentation and the view-state store in Chromium, and
  `e2e/editor-view-state-cancel.mjs` measures the caret and the scroll coming back after
  a tab switch in a live Monaco. A DOM-level restore through the real panel — a file row
  clicked, not a prop moved — is the open item; see `BLOCKERS.md`.)
- Large-workspace behaviour (the caps, the truncation notices, the bounded walk)
  is unit-tested, not measured on a real repository.
