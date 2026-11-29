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
- `components/DiffView.tsx` is the only diff renderer (`DiffView` + `DiffLayoutSwitch`,
  the unified/split layouts). `components/FileViewer.tsx`,
  `components/git/log/CommitDetail.tsx` and `components/git/dialogs/GitDialogs.tsx`
  render through it. A new diff surface renders through it too.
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

**`lib/text-search.ts` is the matcher, and it is the only one.** The workspace
route, the results panel and the editor's widget all ask it; a second matcher
would answer the same query twice, differently.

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
control surface. It opens from the panel strip's magnifier, from a folder row's
**Find in Folder** (which scopes the search to that folder), and from
⌘⇧F / Ctrl+Shift+F. A replace-all asks once and confirms on the second press, and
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
  address the right line in both halves, which is what the offset exists for;
- **edit** — Monaco reveals the line, puts the caret on it and flashes it
  (`.editor-revealed-line`, one `createDecorationsCollection`, cleared on the
  flash's timer and on unmount);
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

### The open file's Find widget

`components/CodeEditor.tsx` draws it. Cmd/Ctrl+F opens it (with the selection as
the query); Enter is the next match, Shift+Enter the previous, Escape closes.
Enter in the replace field replaces all. Its replace edits **the model**, through
one `executeEdits` call built from the engine's own offsets, so:

- an unsaved draft is searched and replaced as the reader sees it,
- the tab's dirty mark and its save path stay the editor's,
- nothing reaches disk behind the reader's back,
- and the workspace panel **refuses that file by path** (`getDirtyPaths` →
  `dirtyPaths`), because writing the file under the buffer would eat the draft.

Decorations are capped (`FIND_DECORATION_CAP`) and the widget says what it stopped
at. A query the engine cannot run is reported with the engine's reason.

Tests: `lib/text-search.test.mjs`, `app/api/files/search/route.test.mjs`,
`lib/workspace-search.test.mjs`, `components/workspace-search.test.mjs`,
`components/file-tab-state.test.mjs`, `lib/image-src.test.mjs`.

### Attribution

The search and replace rules (inline flags, the word-boundary rule, the glob
dialect, the preview-row shape, the case-preserving replacement, the
version/fingerprint guard) are modelled on JetBrains' Find in Files and on
`jbsearch`, which is MIT-licensed. The engine here is written in TypeScript for
this app's constraints (files on disk **and** in editors at once), not copied.

## What is not verified

- `e2e/editor-find.mjs` is an untracked draft: it needs a fixture
  (`e2e/editor-find.fixture.jsx`), two harness modules
  (`lib/editor-find-layout.mjs`, `lib/editor-find-theme.mjs`), a vite bundle in
  `e2e/fixtures/node_modules` and a Chromium download. It does not run here, and
  it measures `.find-widget` (Monaco's widget), not this app's `.editor-find`.
  It was left untouched, and its static assertions were not ported into a suite
  that runs.
- No browser run happened in this session, so no pixel of the split editors, the
  floating widget, the split diff or the results panel has been looked at.
- Large-workspace behaviour (the caps, the truncation notices, the bounded walk)
  is unit-tested, not measured on a real repository.
