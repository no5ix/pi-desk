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
- `components/DiffView.tsx` is the app's patch renderer: the unified/split layouts,
  and the renderer for every surface that has a patch and nothing else —
  `components/git/log/CommitDetail.tsx`, `components/git/dialogs/GitDialogs.tsx`,
  and the file panel's Diff tab when the answer carries no two sides (a
  session's record of a file).
- **The file panel's Diff tab is Monaco's diff editor**
  (`components/MonacoDiffView.tsx`), not a column of DOM rows: a large file's
  patch used to be thousands of rows the Source-tab technology painted, and the
  tab never finished loading. The server answers carry both sides for it —
  `original` / `modified` on `GET /api/git/diff` (the index's blob, or the
  commit's parent; `""` for a file with no earlier side; a file past the patch's
  size cap answers with the pair and **no patch**), `aContent` / `bContent` on
  `GET /api/files/compare` — and Monaco computes the changes and virtualizes the
  result. `FileViewer` picks the renderer by what the answer carries
  (`diffHasSides`), and an answer is accepted when it carries **a patch or the
  two sides** — a rule that asks only for a patch throws the large file's answer
  away, and the tab then reads as "no changes" on a file the repository says is
  modified (`components/FileViewer.diff-sides.test.mjs`). The patch stays in the
  answer for the fallback and for the surfaces that read it. Both renderers read
  the one layout setting, so the switch repaints either.
- **Monaco's worker ask is answered by one module, and every loader asks it**
  (`components/monaco-worker-environment.ts`). Monaco's fallback for a page with
  no `MonacoEnvironment` is to run `editorWorkerService` **on the main thread**,
  and for the diff editor that service is the diff algorithm: a 24,000-line diff
  there freezes the tab (measured on `app/native-theme.css`, 795 KB — the report
  that the Diff tab of a large file "is very laggy"). A Diff tab opened before
  any `Edit` tab is exactly the case where no other loader has installed the
  global, so `MonacoDiffView` installs it too. The stub worker goes to the
  *language* labels only: a silent worker for `editorWorkerService` makes the
  diff computation never answer, and the pane paints both sides with no changes.
  The asset rule that `new URL("./editor-worker.js", import.meta.url)` names a
  file beside the module that asks is load-bearing (`.js`, not `.ts`) — that
  lives in `components/editor-worker.js` and the shared module, never in a
  component.
- **The split layout is decided on the box the diff lives in, measured, not on the
  window.** Two rules can take two columns away, and both were wrong here. Monaco's own
  (`renderSideBySideInlineBreakpoint`, default **900px**) is wider than a file panel, so
  the panel's Diff tab rendered one merged column at 620px, 520px and 360px while the
  app's setting said Split — the report that the tab "should be a split diff, and is
  not". The app's own is the layout store's phone clamp (`useIsMobile`), a **viewport**
  rule, and a 1500px window with the right panel open leaves a ~600px diff: the same
  lesson the header's row learned ("the window is not the header",
  `components/AppShell.tsx`). So `MonacoDiffView` switches Monaco's rule off
  (`renderSideBySideInlineBreakpoint: 0`), measures its host with a `ResizeObserver`,
  and paints two columns when the reader's setting says Split, the window is not a
  phone, and the box is at least `DIFF_SPLIT_MIN_WIDTH` — **300px**, the number the
  reference viewer [kaishuu0123/text-diff-view](https://github.com/kaishuu0123/text-diff-view)
  ships, and the width below which two columns stop being readable. `automaticLayout`
  is on, so the widget follows a panel that opens, resizes, splits and expands.
  Measured in the real viewer: 700/700 px per pane at 1400, 450/450 at 900, 310/310 at
  620, 240/240 at 480, one column at 280 and on a phone.
- **A diff marks a whitespace-only change** (`ignoreTrimWhitespace: false`). `git diff`
  counts a trailing-space edit as a change and the app's changed-files list calls that
  file modified; with Monaco's default the reader opened the file and saw a pane with no
  marks at all — "the diff is not correct". No whitespace folding belongs in this renderer.
- **Settings › General owns the layout's control** (its row writes
  `writeDiffViewMode()`). A diff pane carries no Split/Unified switch: a row of one file's
  header repainting every diff in the app read as a per-tab control, which is the
  disagreement the store above exists to prevent.
- The split layout's CSS is `.diff-split-*` in `app/native-theme.css`.
- **A tab's diff is one source, written and cleared as a unit.** A file tab can carry
  the diff a session recorded, the change a commit made, and a comparison pair; the pane
  shows one (`diffSource` prefers the session, then the commit, then the pair). The shape
  that merged the three fields made a commit row clicked on a tab from an `Edited files`
  card keep showing the **session's** diff, silently, and the card opening a tab that
  remembered a commit kept the commit. `components/file-tab-state.ts` treats them as one
  choice: naming one source writes all three, and a plain open (no mode hint) clears them,
  because clicking a file is the reader asking for the file.
- **A commit's diff is that commit's record, and the tab's SHA is a dependency.** The
  working tree's status cannot describe a commit in history: a file the commit added has
  no working-tree entry, a deleted one is gone from disk, and a rename has its old path in
  the parent and its new one in the commit. `getGitFileDiff(ref:)` reads
  `git show --name-status --find-renames` for the commit and answers sides from the two
  blobs (parent → commit); a commit that did not touch the file answers `supported: false`
  and **borrows no unscoped patch**. Rename records are matched in code, because a pathspec
  filters **before** rename detection (`show -M <sha> -- new.md` reports `A`, not `R`), and
  a rename's patch scopes **both** paths or git's `similarity index` block becomes a full
  add/delete pair. Binary sides are refused (a side containing NUL is not text), never
  shipped as mojibake. `FileViewer` reads the SHA from **state**, and `diffCommitSha` is
  in the fetch's and the effect's dependencies: a SHA read from a ref is not a dependency,
  and the tab asked for the commit it opened with, forever.
- **A comparison is a pair, in one tab, read-only, with codes that name the refusal.**
  `compareTabId` is order-insensitive, so `b ↔ a` lands on the tab `a ↔ b` opened (two
  spellings, two live tabs, two pairs of models, two copies of both files), and the panel's
  own record (`lib/panel-workspace.ts`) asks the same builder. A comparison tab has no
  `Edit`: a tab labelled `a ↔ b` that offered Edit opened a second live draft of the left
  file, each on its own auto-save. Existence is asked **before** the authorization gate —
  the gate resolves symlinks, `fs.realpath` throws on a path that is not there, and the
  app's "the file is not on disk" sentence was unreachable: a file deleted between marking
  and comparing answered "Both files must be inside a browsable folder". A git failure is a
  code (`DIFF_FAILED`), never an exception escaping into a route with no handler (a 500
  with no JSON body). The pair is fetched by its own fetcher: the panel's folder and the
  finished-run signal move a **working-tree** diff and say nothing about two files on disk,
  and the shared shape re-read the whole pair on every folder switch. Both ends say
  `no-store`: a cached comparison is a pane showing bytes the disk no longer holds.
- **A Diff view's two documents have one address rule and one owner.**
  `components/monaco-diff-models.ts` builds the URI from the whole normalized path, per
  segment, under a side's own scheme, inside a pair id from a monotonic counter
  (`diff-original://pair7/repo/src/index.ts`), and releases models in one walk. A URI built
  from the **basename** made `src/index.ts` and `tests/index.ts` ask for one key —
  `createModel` throws on a URI the registry holds, and the pane fell to its "no diff"
  state; the counter is what lets the same path sit in two editor groups, a comparison
  beside a git diff, and a refreshed pair take its address over. Models created with
  `monaco.editor.createModel` live in Monaco's **page-global** registry until their owner
  disposes them: the widget's disposal is not enough, so the pair is created as a unit
  (a half-built pair is released), the pair a swap replaces is released, and the pair the
  view holds is released at unmount. A model left there is a document the page can never
  free **and** a key the next pair cannot take.
- **A git command the Git view ran is a reason for every open diff to be re-read.** A
  commit, a stage, an unstage, a stash or a checkout moves what `git diff` answers for
  every open file, and moves **no** file-watcher event, so a Diff tab left open after the
  reader committed kept painting the change the commit had retired. `AppShell` bumps the
  viewers' `gitRefreshKey` from the same event that refreshes the file list (the bump is
  untyped state — it moves no `useMemo` cache of file paths).

- **A pair's two documents are tokenized as the two files they are.** "Select for
  Compare" is a gesture across kinds of file: `config.json` beside `schema.ts` is one
  pair and **two** languages. The view is handed the right file (`modifiedPath`), and the
  loader takes a list: both tokenizers are loaded (one language loads once), the right
  model is created with the right file's language and addressed by its path. A git or
  session diff passes nothing, so both sides keep one language, as they should. The
  widget's rebuild key is a **string** (`languageKey`), not a fresh array: an array is a
  new value every render, and a diff editor rebuilt per render is a pane that never
  settles.
- **The panel's editors are bounded where the list is written.** `MAX_PANEL_FILE_TABS`
  (60) bounds what a reload **restores**; the live list had no bound, and the cost is not
  the strip — the model registry's closer is the tab list, so a day of clicking through a
  large tree grew the strip, the parked text and Monaco's live models together. The live
  bound (`MAX_LIVE_EDITOR_TABS`, 80) sits **above** the record's cap, so it never drops a
  tab the panel would restore; it never takes the tab just opened, and never one with a
  draft or the dirty mark — closing the reader's typing to make room is data loss, so an
  all-dirty overflow goes over the cap by design. Shells, artifacts, the Git view, side
  chats and chats are not editors and are never taken.

Tests: `lib/diff-view-mode.test.mjs`, `components/patch-layout.test.mjs`,
`components/FileViewer.diff-sides.test.mjs` (the answer is accepted for a patch **or**
the two sides; one module answers Monaco's worker ask, and both Monaco loaders ask
it), `components/MonacoDiffView.layout.test.mjs` (the layout's measured-box rule, Monaco's
own width rule off, the phone clamp kept, a whitespace-only change marked,
`automaticLayout`, the model swap and its release), `components/monaco-diff-models.test.mjs`
(the pair's address: one basename two directories, two views of one path, a refreshed pair,
a side's own scheme, the per-segment escape, and a release walk that survives a model disposed
first, and the line-read guard: the clamp past the end, every reader guarded, an in-range
read untouched, the count read at the call, `NaN`, the guard on the instance and never the
prototype, and the widget guarding both sides), `components/FileViewer.diff-identity.test.mjs` (the commit's SHA is a dependency, a
new identity clears the previous diff and its denial, the late-reply guards stay, a comparison
is read-only), `components/file-tab-state.diff-source.test.mjs` (one source per tab, in every
direction, and the comparison's id in either order), `lib/git-changes.commit-diff.test.mjs`
(a commit's own record for added, modified, deleted, renamed, initial, merge, binary, and a
commit that never touched the file), `lib/file-compare.test.mjs` (existence before
authorization, a folder named as a folder, a git failure as a code, the pair's text beside
the patch, `no-store`), `components/file-tab-state.tab-cap.test.mjs` (the live bound: the
newest tab kept, a draft and a dirty tab never closed for room, the non-editors untouched,
the bound above the record's cap), `e2e/file-diff-large.mjs` with
`e2e/file-diff-large.fixture.jsx` (the real `FileViewer` over the app's own 795 KB
stylesheet: the Monaco widget, its first line and its change marks inside a budget,
both changes marked in both panes — the second is a trailing-space edit — the Source
column absent, the painted rows bounded by virtualization, the layout swept by resizing
the panel's box, the model addresses of two same-named files open at once, and the
commit tab's own request carrying `ref=`). Disposal is **not** measured in that harness:
esbuild's bundle of a partial Monaco puts the widget in the graph
`lib/editor/start-failure.ts` names (`[createInstance] … depends on UNKNOWN service`),
and a widget built there throws `InstantiationService has been disposed` out of its
cleanup, so a registry count there measures the harness. The release rule is pinned by
the two unit files above.

Files: `lib/diff-view-mode.ts`, `hooks/useDiffViewMode.ts`, `components/DiffView.tsx`,
`components/MonacoDiffView.tsx`, `components/monaco-diff-models.ts`,
`components/monaco-worker-environment.ts`,
`components/editor-worker.js`, `components/FileViewer.tsx`, `lib/patch.ts`,
`lib/editor/language.ts` (`languageForPath`, the pair's two tokenizers),
`lib/git-changes.ts`, `lib/git-types.ts`, `app/api/git/diff/route.ts`,
`lib/git-log.ts` (a commit's file records, with both sides of a rename),
`lib/file-compare.ts`, `lib/file-compare-ui.ts`, `components/file-tab-state.ts`,
`lib/panel-workspace.ts` (`panelFileTabId`), `app/api/files/compare/route.ts`,
`app/native-theme.css` (`.file-diff-monaco*`).

## 2. Select for Compare, Compare With

The workflow is VS Code's, and the baseline is **the shell's**: `AppShell` holds
`compareSource`, and `components/FileExplorer.tsx` (the row menu) and the tab menu
are surfaces of it. Two baselines means two answers to "compare with what".

`lib/file-compare-ui.ts` holds the rules:

- `compareSelectAction(baseline, target)` and `compareWithBaselineAction(baseline, target)`
  — **the two presses are two menu rows**, in the order they are used: `Select for
  Compare` marks the pressed file (and clears the mark when it lands on the marked
  file, which is the only way the mark goes away), `Compare with X` opens the marked
  baseline against it. The second answers `null` when it can do nothing — nothing
  marked, or the press landed on the marked file itself — and the menu draws that row
  **disabled with the tip naming the press that unlocks it**, never missing. One row
  whose label flipped between the two is the report "the file's menu should have
  `Select for Compare` **and** `compare with [selected file]`": the reader with a
  baseline marked saw a single choice and could not tell that pressing it opened the
  pair. Both surfaces — the file tree's row menu and the panel's file-tab menu — go
  through `lib/file-action-items.ts` (`compareSelect`, `compareWith`), so right-clicking
  the file and right-clicking its tab answer with the same two rows.
- `compareActionFor(baseline, target)` — the collapsed single-row form of the same
  pair, defined from the two above so the three answers cannot drift.
- `compareTabId(left, right)` — the tab is `compare:<left>:<right>`, its own view;
  the same file opened plainly is a different question and one tab id cannot carry
  both. `compareTabLabel` / `comparePathsLabel` are the tab's words.
- `compareSourceAfterMove` / `compareSourceAfterDelete` — **a rename moves the
  mark, a delete drops it**. A folder prefix moves everything under it.
- Comparing a file with itself is refused, not drawn as an empty diff.

### A temp file (`Untitled-2`) is comparable by snapshot

The comparison is a pair of **paths** — `GET /api/files/compare` reads both sides from
disk, and the tab's id, its label and the pane's caption are built from paths — and a
temp file is a buffer with **no path**, so the pair cannot name it. The file rows are
therefore gated on `tab.filePath`, and the temp tab's menu carried no comparison row at
all: the report "right-clicking my temp file gives me no `Select for Compare` and no
`compare with [selected file]`".

The press answers it. `handleTempCompareAction` writes the tab's **current buffer**
(`tab.draft`) into the app's own folder under the machine's temp root
(`lib/temp-compare-store.ts`, `pi-web-compare`, one file per tab index, named
`untitled-2.md` by `lib/temp-compare-snapshot.ts` — the tab id's number, never the
translated label, and the extension of the syntax the buffer is read in, Markdown by
default), through `POST /api/files/compare-temp`. From there the workflow is the ordinary
one, and the tab keeps the snapshot's path in `tab.compareSnapshotPath` so the next press
overwrites the same file and the row's `marked` names this buffer.

Three rules keep that from becoming a hole, pinned by
`app/api/files/compare-temp/route.test.mjs` and `lib/temp-compare-store.test.mjs`: the
route writes **only** in that folder (the name is validated as one file name, so `../` is
refused, never resolved); the size cap is the comparison's own `MAX_COMPARE_BYTES`; and
the folder's grant is `allowFileRootForRun` — the compare route can read both sides for
the run, and a disposable folder is never written to the durable allow-list. A snapshot a
restart dropped is the answer the compare route already gives, "one of the two files is
no longer on disk", never a pane of an empty file. A press that fails says so in one
notice and moves no mark.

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

Tests: `lib/file-compare-ui.test.mjs` (the two presses, each row on its own),
`lib/file-action-items.test.mjs` (the two rows in the one menu list, in order, the
unavailable pair drawn disabled), `lib/temp-compare-store.test.mjs`,
`lib/temp-compare-snapshot.test.mjs` and `app/api/files/compare-temp/route.test.mjs`
(the temp file's snapshot: its folder, its name, its refusals),
`components/AppShell.temp-file-compare.test.mjs` (the temp tab's menu carries the two rows
and none of the file rows), `components/FileViewer.diff-denied.test.mjs`,
and `components/AppShell.panel-body-kinds.test.mjs` for the prop that reaches the
viewer. `node e2e/ayu-theme.mjs` measures the pane the comparison row opens — the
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
- **A terminal lives in the column that holds its tab**, the same way a file does, so
  the tab's `Split Right` puts a shell beside a document. The layout keeps a tab in one
  column, so that column is the one place that mounts the shell's pty; the shells the
  column is not showing stay mounted in it, hidden, with their commands running. The
  old panel-level terminal layer is what made `Split Right` on a shell useless: the
  layer hid the whole column block, so the split collapsed into one full-width shell.
  The Git view stays panel-level — it is repository state, not a document. A column
  renders through `AppShell.renderPanelGroupBody(group)`.
- **The panel's tab list is wider than its editors, and the renderer knows the
  difference.** One `Tab[]` lists files, terminals, artifacts, side chats and the Git
  view, and three of them carry a `filePath`: a terminal tab's is the shell's cwd, the
  Git view's is the project. So "has a path" is not "is a document": the viewer branch
  is gated on `editorTab` — a file tab (no `kind`) with a path, or a temp buffer
  (`kind === "untitled"`) — and a column whose tab is a shell is refused by the
  `shellTab` gate *before* that branch. Gate on `tab.filePath` alone and a load that
  restored a terminal tab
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
- **The buffer and its dirty flag are one answer, and the machine has the last word.**
  The tab's `dirty` is exactly `draft !== null` (the viewer derives its own flag that
  way), so `setTabDraft` writes both; `setTabDirty` stays for the reports that name
  dirtiness alone. Reported apart they desynced on the one transition that matters: a
  tab switch **unmounts** the viewer, its auto-save flush writes the file, the settle
  reports the empty buffer, and the report that carried the flag is an *effect*, which a
  component that is gone never runs — so the tab went on wearing the unsaved dot over a
  file the disk already held, and the dot is not decoration: closing the tab asked about
  bytes the disk had, and the workspace's Find and Replace refused that file as dirty
  (`getDirtyPaths`) for the rest of the session. The reader's words landed, and every
  sign said they had not, until the tab was opened again. The closing report is the
  machine's `isPending()` — the buffer against the revision the disk is known to hold —
  said *after* `autoSave.stop({ flush })` settles, so it answers clean for a flush that
  wrote and stays dirty for the flush auto save refuses, a scratch buffer with no writer,
  and a write the server refused. Pinned by `components/file-tab-state.test.mjs` and
  `components/FileViewer.auto-save.test.mjs`.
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

### The editor's right-click menu: "Git Blame" opens the file on GitHub

The menu the reader gets inside the editor — "Change All Occurrences", "Save file",
"Find in file", Cut / Copy / Paste — carries a fourth app row, `pi.editor.gitBlame`, and it
opens the file's **GitHub blame page** in the browser (`https://<host>/<owner>/<repo>/blame/
<ref>/<path>`), the same page the file list's row menu opens. `components/CodeEditor.tsx`
registers it beside the other two through `registerEditorCommands`, with
`contextMenuGroupId: "1_modification"`, **no chord**, and no entry in `PI_DESK_COMMANDS` —
it is a gesture of the menu the reader is already in, so Settings › Editor lists no key for
it. The handler is read through a ref, because Monaco's menu is built once with the editor
and a viewer's handler is a new function on every render.

The editor owns no repository, so the press goes up to `TextFileViewer`, which hands the
server the **absolute** path it opened (its `cwd` is the panel's folder, which can be a
subfolder of the checkout or a linked worktree of it) and reports what came back on the
editor's own status row, beside the read failure — a repository with no GitHub remote, and a
file opened with no folder behind it, are sentences, not a silent no-op. The URL itself, the
remote it reads and the ref it picks (the upstream branch first, because a local-only branch
name has no page) are the Git view's rules: see
[branchshift-git.md](branchshift-git.md) — "A file's `Git blame` is GitHub's page, not a
panel".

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
  buffer wears the **same chip** in the same slot (`.file-viewer-save-button`), and
  the two gates are disjoint: a buffer with no name is never gated by the auto save
  switch, because nothing writes it on its own. The words are the chip's name alone —
  `Save As…` for a buffer with no place of its own (the gesture opens a panel), `Save`
  for a scratch document the shell can write where it lies, the browser's picked file,
  whose `saveLabelKey` the shell passes. It used to be a word painted in the row's
  status span (`.file-viewer-mode-button`): a permanent control wearing the shape of a
  complaint, spending the width a path's name needs. A file with a path never wears the
  `Save As` word.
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

- The machine's life is **re-opened by the mount that owns it**, not only closed by the
  cleanup. A React development mount (`StrictMode`, on by default for the App Router) runs
  each effect's cleanup and setup once more, and that cleanup is `stop()`. A stop is the
  document going away; the setup that follows is the document still being here, so the
  seed ends with `activate()` — it clears `stopped` and re-arms the quiet period the stop
  cleared (the seed's own `setContent` is a no-op for a buffer it already holds, so it
  cannot arm it). Without that, every write still reached the disk but its answer was
  dropped as stale: the base never moved, the buffer never cleared, and the watcher's
  frame for the app's own save raised "the file changed on disk while you were editing"
  on a file the app had just written. A stop that is still flushing when `activate()` runs
  leaves the writes it started to the live document and does not land its flag. The same
  reasoning quiets the watcher's echo by carrying a unique write ID from the editor's PUT
  through the server's self-write registry into the watcher frame. A viewer ignores only
  the frame carrying its own in-flight ID: another browser window shares the server
  process but has a different ID and remains an external change. The viewer also gives
  external-change notifications a generation; a successful save clears only the
  generation it observed when it began, never a newer notification.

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
`resolveFileViewerHost` / `defaultFileDisplayModeForPath` / `resolveInitialFileDisplayMode`,
keyed on the `FileViewerHost` the viewer reads once at mount). The question is **computer or
phone**, not "packaged app or browser" (2026-12, by request): the desktop app, a browser tab on a
computer and the installed web app on one are one shell with a mouse, and there **every** file
opens in **`Edit`** — the buffer is the first view for a `.md` exactly as for a `.ts`, and the
header's one **File Mode** button is the reader's way to **Preview** or **Source** from there.
`resolveFileViewerHost` answers from `isTauriDesktop()` and `(pointer: coarse)`: a finger is a
phone, and a phone opens a file to be **read** — **`Preview`** for the Markdown/HTML/table files
the viewer can render, **`Source`** for everything else, which has no Preview tab in the strip to
open; a pointer that was never measured (a server render) takes the read view, and the client's
first render answers again. A file the editor cannot hold (bytes, a deleted diff) falls back to
**`Source`** in the same way a preview default falls back for a file with no rendered form:
`effectiveDisplayMode` is the one place that answers, and the one that knows the binary answer the
read endpoint reports.

**A restored tab restores a *choice*, not a default.** The panel's record carries `displayMode`
with `displayModePicked`, and the flag is true only for a view the reader chose (a row of the
File Mode menu) or a caller that named the view it opened the file in (a diff row, a search jump,
"New file", "Open in editor"). A record that only reports the mode the viewer was showing may
carry the shell's default, so it must not outrank the default on the next open: a record written
from yesterday's default is how every file the reader ever touched stayed in the old view long
after the default moved. A record from before the flag exists is a choice only when it names the
view the file was opened in. The pins are `lib/file-viewer-state.test.mjs`,
`lib/panel-workspace.test.mjs` and `components/FileViewer.state.test.mjs`.

**The view is one button, not a strip of four tabs** (2026-12, by request). A file's header
closes with `components/FileViewModeMenu.tsx`: the current view's glyph (`FileViewModeIcon`) and
a caret — **no word painted** (by request): `files.fileMode` ("File Mode") is the button's
accessible name, kept in the clipped `.file-viewer-mode-label`, and `i18n.fileViewMode` ("File
view mode") is its tooltip — and the file's own views, named in words, in a menu under the
button: `AppPopoverMenu` rows, portalled, with
`useAnchoredMenu`'s placement/outside-click/Escape and `useMenuNavigation`'s arrows. The four
glyph tabs cost the row ~120px and read as four controls; picking a row moves the button's
glyph to that view, and the button carries `data-mode={current}` so the view is readable
without opening the list. Which views exist stays the viewer's answer (`displayModes`: a `.ts`
file has no Preview, a deleted file has only Diff, a scratch buffer has only Edit), and a file
with a single view draws **no** control at all, as before. In the sheet the button is
`.file-viewer-mode-menu`, inside the same `.file-viewer-mode-switch` wrapper (kept: the outline
floor measures it): **no background in any state**, the row's chip plate under the pointer, the
row's accent ink while its list is open — the language of the row's other switches, not the
strip's filled tabs. The artifact panel keeps its two-tab Source/Preview strip
(`.artifact-panel-toolbar .file-viewer-mode-switch`); its row is followed by Copy and Download
and is not this row. The glyph set, the words behind each glyph
(`DISPLAY_MODE_LABEL_KEYS`) and the diff row's tooltip (`files.diffFromSessionTitle`) are
unchanged.

**The `Source` view is switched off** (2026-12, by request): `SOURCE_VIEW_ENABLED` in
`lib/file-viewer-state.ts` is the **one** switch, and it is a switch, not a deletion — the
read view's renderer, its label and glyph keys, its persistence and its tests all stay, so
flipping that constant back to `true` restores the view with no other edit. With it off,
nothing in the app offers or lands in `Source`: `offeredFileDisplayModes` filters the menu's
list, `defaultFileDisplayModeForPath` answers the buffer for a text file with no rendered
form (a file the editor cannot hold, i.e. bytes, is the one case that keeps the read view,
where the binary card is the only renderer and **no control** is drawn for it),
`resolveInitialFileDisplayMode` re-resolves a stored record that names it, and every
"the asked view is gone" rule — the diff that resolved to no change (the reader **staged**
the file, the agent committed it), the preview whose bytes have not all arrived, the buffer
a binary has no place in — asks `fallbackFileDisplayMode` for this file's own next view
(`Preview` for a rendered document, `Edit` for a buffer). `effectiveDisplayMode` carries the
same predicate as the demote effect (`diffDemoted`), so a tab never paints the read view for
a frame while the effect settles. The scope is the **file viewer**: the artifact panel's
Source/Preview strip and the chat's code-fence Source toggles are the preview/code pair of a
rendered artifact, not this mode, and they stay.

**The `Diff` row is a question the click asks, and the buffer is a diff record of its own**
(2026-01, by request). The list's rows are the views this file **has**, and `Diff` is one of them
only while some record says the file changed. Two answers were stale at the moment the reader
asked: the tab opened on a clean file, the file was edited (auto save wrote it, the agent wrote
it, a second window wrote it), and the click opened the same list as the first — no `Diff` row on
bytes git calls modified; and a buffer with **unsaved** edits contributed nothing at all, because
`/api/git/diff` and `/api/sessions/[id]/file-diff` are both asked of the disk, so typing into a
clean file left the list with Source, Preview and Edit over words that are not the disk's. So:

- `FileViewModeMenu` takes `onOpen`, fired as the list opens (never on the press that closes it),
  and `FileViewer` answers with `refreshDiff()` — the working tree, the comparison pair, the
  session's record, whichever this tab reads. The rows re-render when the answer lands; the
  fetch keeps the previous answer in state, so a re-check never blanks the pane, and the
  demote-to-`Source` effect now waits on `!diffLoading` (a re-check on its way is not an answer).
- A settled write calls `refreshDiff()` through `refreshDiffRef`. The watcher's frame for the
  app's own save is swallowed as our own echo, so nothing else re-reads the working tree after
  the panel's own save — and the save machine must not gain a dependency whose identity moves
  (a rebuilt machine has lost the buffer it protects), which is why the ref, not the callback,
  is what `onSettled` calls.
- `diffSource` is `"buffer" | "session" | "git"`. The reader's buffer leads while it is dirty and
  its words differ from the read that produced them (`hasBufferDiff`), the session's record next,
  the working tree last; `preferGitDiff` — the header's `files.diffSwitchToGit` press, a named
  choice of the repository — lifts git above both. A buffer diff is synthesized as
  `{ supported: true, original: <disk bytes>, modified: <draft> }`, so it rides the existing
  two-sided `MonacoDiffView` branch with no new renderer, and it is offered only over a
  **complete** read (`!data.truncated`): a prefix beside a whole buffer is a diff that is one
  enormous deletion, the same rule the preview view applies.

The pane and the row say which record is on screen: `files.diffFromBuffer` ("Unsaved changes in
this editor") as the diff's source note, `files.diffFromBufferTitle` as the row's tooltip, and the
row's switch names the record the press **takes you to** (`diffSource === "git"` asks for the
session's, anything else asks for the working tree's).

**The outline's column is the reader's, and its floor is the header's.** Its width is dragged
from the column's left edge (`panel-resize-handle` + `hooks/useResizablePanel`, the width kept
per device in `pi-file-toc-width`, written as `--file-toc-width`, 268px by default) and capped
at 45% of the document's row, so an outline can never starve the text it points at. The floor
is not a number the component invented: it is the **measured** width of the header's
`Source / Preview / Diff / Edit` control (the `.file-viewer-mode-switch` wrapper, `modeStripRef`,
which now carries the single `File Mode` button and is measured child-by-child), the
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
`components/FileViewModeMenu.tsx`, `components/FileViewModeIcons.tsx`,
`components/CodeEditor.tsx`, `lib/editor/document-settings.ts`,
`lib/browser-file-open.ts`, `hooks/useResizablePanel.ts`, `app/native-theme.css`.

Tests: `components/FileViewer.header.test.mjs`,
`lib/editor/document-settings.test.mjs`, `lib/browser-file-open.test.mjs`,
`components/FileViewer.toc.test.mjs`, `app/native-theme-panel-headers.test.mjs`,
`e2e/editor-document.mjs`, `e2e/editor-layout.mjs`, `e2e/file-header-active-plate.mjs`,
`e2e/git-tab.mjs`.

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

## 9. The typing surface belongs to the document, not to the read

The report that followed section 8: `when` typed fast becomes `wen`, `whn` — a letter
**missing**, not moved — and only while Settings › Editor › Auto save is on. With the
switch off, the same typing is clean. Auto save adds exactly one thing to the typing path:
**the read a clean save asks for** (`onSettled` re-reads the file, so a formatter that
rewrote it on save shows up the way it does in the read view). That read lands in the
middle of typing, and in a running app it fails often enough to matter — the read route's
own 500, a file that moved out of the app's folder, a dev server that restarted, a
connection pool the page's long-lived streams already hold (six per origin over HTTP/1.1).

A failed read used to be the document's `error`, and the viewer answers `error` with a
card: `if (error) return <div className="file-viewer-loading is-error">`. That card
**replaces the viewer's whole tree**, and the tree is where Monaco lives. Measured from
inside the page (a `MutationObserver` over a typing session): the nodes removed are
`.file-viewer-body` and `.monaco-editor …`; the create effect's cleanup runs,
`editor.dispose()` and `releaseEditorModel()` park the model, and the textarea the reader
is typing into is gone. Every key pressed while the card is up is typed into the *page*,
never into the model; when the tree comes back the document is what it was, minus those
characters, and auto save writes the file without them. Nothing is reordered and no text
is replaced, which is why no rule in section 8 could catch it: the character is absent,
and the writer is the browser, not the app.

The rule now: **the cards are for the first paint.** `firstPaint = !data && !isDeletedDiff`
gates the loading card and the error card; once the document's bytes are on screen the
tree owns them, and a read's failure is said in the header's status row
(`.file-editor-status … is-error`, `files.editorReadFailed`, and the one gesture that can
act on it — the read, asked again, which never hands the buffer to the disk). A read that
answers takes the sentence away, in every branch that answers, including the two that take
nothing from the answer. `hasBytesRef`
is a ref because the answer arrives long after the render that asked for it, and the
closure's `data` is the render in which this document had no bytes at all. The row's two
status shapes are named (`saveNews` — the conflict row, the decision the reader acts on;
`bufferNews` — the row that carries the buffer's own controls) and the read's sentence
joins whichever is on the row.

Two more async answers of the same family were in that path, and are decided in one place:

- **`readOutcomeOf`** (`lib/editor/document-sync.ts`) answers every read with `apply` /
  `base` / `drop`. A confirmation whose stamp the disk left behind is dropped, stamp and
  bytes together — that is the false "the file changed on disk" measured against the app's
  own write. A confirmation of a buffer the reader has moved past moves the **base only**:
  its stamp is the newest word on the disk and the next write goes out against it, and its
  bytes are an older snapshot of the document the reader is editing — taking them handed
  the editor an older text wearing a fresh `contentSource` name, and cost a whole-document
  `getValue()`, a viewer re-render, and a rule the editor has to refuse once per save, in
  the reader's keystrokes. A deliberate read (an open, a Reload, a watcher's change) is
  applied in both directions, a disk that went *backwards* included: refusing it left the
  editor showing bytes the disk no longer holds.
- **`loading` is in the value effect's dependencies** (`components/CodeEditor.tsx`). That
  effect skips the parent's text while `loading` says the file has not arrived, and marks
  nothing (a placeholder is not a document the editor applied). The read's answer and the
  clearing of that flag are two React passes, so without the flag in the list a model built
  from the placeholder was never given the file's bytes: the reader typed into an empty
  buffer, and auto save wrote that buffer as the file.

What this does **not** change, on purpose: the auto-save machine (its revision,
one-write-per-file and stale-answer rules were measured intact — scenarios 1-7 of the
harness pass before and after); the confirmation read itself (a formatter's rewrite is
still read back, and it stays non-authoritative); the watcher's rule that an outside change
to a **dirty** buffer is offered, never applied; undo, redo, manual Save, Save As, the
browser's file handles, the split groups and the tab strip.

Measured in the harness's own browser (`e2e/editor-autosave-typing.mjs`, a 24-character
burst typed at 30 ms through a read that fails at the save's settle):

| | auto save off | auto save on |
| --- | --- | --- |
| editor DOM unmounted during typing | 0 | **1**, and it never came back (before) → **0** (after) |
| characters of the 24-character burst that reached the document | 24 / 24 | **0 / 24** (before) → **24 / 24** (after) |
| whole-document model writes while typing | 0 | 0 |
| keystroke → next frame, median / p95 (ms) | 7 / 15 | 10 / 16 (after) |
| long tasks | 0 | 0 |

The same in a 40 KB Markdown document: 40 keystrokes, median 5 ms / p95 18 ms (off) and
7 / 15 (on), no long task, no whole-document write, 8 saves. The save cycle's cost that the fix removes from the
typing path is one full HTTP round trip's payload: a clean save's confirmation read of a
dirty buffer no longer writes the whole document into `data`, no longer bumps
`contentSource`, and no longer makes the editor read the whole text back to refuse it.

### The live document is Monaco's; React's copy is a report

The architecture rule this file's worst bugs taught the hard way, written down: **the
editor's in-memory model is the document while the reader types**, and React's `draft` is a
report of it, and the save cycle persists a snapshot without commanding the editor. The
whole editing surface was walked against that rule, and the sites that can change a
document are these three — no more:

| site | what it does | when it is allowed |
| --- | --- | --- |
| `CodeEditor.tsx` the model effect, gated by `modelFileRef.current !== documentId` | `acquireEditorModel` + `editor.setModel` — the model's identity | a document/tab switch, and nothing else. The model comes back from the registry with its text, its undo stack, its language and its indentation; the tab list is the closer. |
| `CodeEditor.tsx` the value effect: `model.applyEdits([{ range: getFullModelRange(), text: value }])` | replaces the document, as one **undoable** change | only bytes the model has never carried, named by a fresh `contentSource` (`documentValueSyncOf` → `external`). A keystroke's report answers `none`/`echo`, an older snapshot `stale` — all three write nothing. |
| `CodeEditor.tsx` `replaceDocument(text)` (the imperative handle) | the same undoable replacement | a gesture that means it: a panel find-and-replace-all, a programmatic document swap. |

`model.setValue` / `editor.setValue` — the full-model flush that takes the undo stack with
it (`_setValueFromTextBuffer`) — appears **nowhere** in the editing surface. That is not a
reading: `components/FileViewer.read-failure.test.mjs` lists the sources of
`components/`, `lib/editor/` and `lib/editor/markdown/` at run time and fails on any
`*.setValue(` on a model, an editor, a `editorRef`, a text model, an instance or a widget,
so a file added next month is covered by the same sentence.

Nothing else in the cycle writes content. A save's phase transition (`dirty → saving →
saved`) is two `setSaveState` calls; the watcher's metadata is a stamp; the Markdown heading
ink reads the document (`model.getValue()`) and paints **decorations**; `applyIndentToModel`
writes model **options**; the Markdown commands write **ranges** (one `executeEdits` = one
undo step); the TOC save hook is a range edit inside the `pi.editor.save` **press**, not the
auto-save machine; the registry keeps models per tab and parks them with their text.

What the audit did find was a violation, and it is a character-loss of exactly the reported
kind. The save's confirmation read is issued as

```ts
fetchContent(filePath, { reason: "save-confirmation", diskIsUnversioned: !settledBase?.version });
```

and the rule used to read a boolean named `authoritative`, which describes a read's
*timing*, not who asked. A server that answers the write with no version (an older build, a
proxy that answered the route) made that read authoritative, and `readOutcomeOf` returned
`apply` for it — so a completed save pushed the disk's bytes into the live model over words
the reader typed after that save started. The rule now takes the **reason** as its input:

- `open` / `reload` / `watcher` / `page` — the reader asked for the disk, so its bytes are
  applied, in both directions (a `git checkout` that took the file backwards is the disk);
- `save-confirmation` — a stamp the disk left behind is dropped; a buffer the reader moved
  past keeps its words and takes the **stamp** only; a clean buffer is confirmed, and a
  formatter's rewrite goes in as the genuine external change it is. `diskIsUnversioned`
  buys the machine's base, and never the editor.

`authoritative` survives exactly where it always belonged: the machine's `setBase(stamp,
{ authoritative })`, derived from the reason.

Measured in the harness's browser, with the instrument in the page and Monaco untouched
(`e2e/editor-autosave-typing.mjs`):

| criterion | how it is measured | result |
| --- | --- | --- |
| ordinary keystrokes do not replace the document | every mutation of a burst, `flush`/`full` flags from `onDidChangeContent` | 0 flushes, 0 full writes, auto save on and off, in 40 KB too |
| React renders and auto-save state transitions do not reset the model | `window.__identity` (uri, serial, version id) before and after, `onDidCreateModel` / `onWillDisposeModel` | same model, 0 created, 0 disposed, across 4 save cycles |
| save completion cannot overwrite edits made after it started | scenario 12: the write answers with **no version**, the confirmation read lands mid-burst | 24 of 24 characters kept; scenario 8's failing read likewise |
| undo/redo survives ordinary editing and auto-save | scenario 13 walks the stack after 3 typed words and 3 saves, and gives the document back | **60 steps, the probe's cap** — the stack is deeper than the walk; a cycle that replaced the document would leave one |
| genuine external change is still synchronized | the existing suites: `editor-typing-sync`, `file-save-lifecycle`, `editor-document`, `editor-model-lifecycle`, `editor-undo` | all pass |

The instrument is deliberately passive. Wrapping `executeEdits`, `applyEdits` or `setValue`
on the editor and model instances — the obvious way to count those calls — changes what
Monaco's own command executor gets back (`inverseEditOperations is not iterable`, measured),
and an instrument that changes the program is worth nothing. So the page records what Monaco
already exposes: the model registry's create/dispose events, every content mutation with the
range that names its author, and the model a document is showing right now. The same lesson
applies to the fixture: the probe installs **after** the editors exist, because touching the
editor service from the fixture's module body evaluates Monaco's API before its services are
registered, and the editor then dies on `CodeLensContribution2 depends on UNKNOWN service
ICodeLensCache`.

What is **not** changed, and why: the per-keystroke report. `onDidChangeModelContent` →
`model.getValue()` → `setDraftAndDirty` hands React the whole text and the save machine its
content in the same tick, synchronously from the model — so persistence never reads a React
render, and the copy is never older than the model at the moment the save fires. React then
renders that text straight back, where the rule answers `echo`/`none` and the editor writes
nothing: the loop is closed, and measured. The keystroke's cost, in the browser's own units
(mutation → the next frame): a 24-character burst at **median 7 ms / p95 15 ms** with auto
save off and **10 / 16** with it on and five saves in the window; in a 40 KB Markdown
document, 40 keystrokes at **5 / 18** off and **7 / 15** on with eight saves. No long task in
any of them, and no whole-document write. Making React hold a revision token instead of the text would
remove one string copy per keystroke; it would move the machine's content source off the
change event and put it behind a pull, which is the shape that has produced every
"the file lost my typing" report this file has recorded. Kept, measured, guarded by the
rule.

Files: `components/FileViewer.tsx` (`firstPaint`, `readFailure`, `hasBytesRef`,
`saveNews` / `bufferNews`, `readFailureNotice`, and every read naming its `reason`),
`lib/editor/document-sync.ts` (`readOutcomeOf`, `ReadReason`), `components/CodeEditor.tsx`
(the value effect's `loading` dependency, and the accounted-for source answered before the
document is read), `lib/i18n/messages/{en,zh-CN,zh-TW}.ts` (`files.editorReadFailed`).

Tests: `lib/editor/document-sync.test.mjs` (the read's answer as a decision table — apply /
base / drop, in both directions of time — and the lemma that an accounted-for source is never
a write); `components/FileViewer.read-failure.test.mjs` (the cards are first paint only, the
row carries a read's failure, every call site names its reason, and no source of the editing
surface calls a full-model flush); `components/CodeEditor.loading-sync.test.mjs` (the
`loading` dependency, and the guard before the document is read);
`components/FileViewer.auto-save.test.mjs` (the machine's contract, and the save's read named
as a confirmation); and `e2e/editor-autosave-typing.mjs` with
`e2e/editor-autosave-typing.fixture.jsx` — real Monaco, real `page.keyboard` typing, a files
API whose read and write answer at a latency the test sets and can fail on purpose, a write
answer that can carry **no version**, a page-side `MutationObserver` counting every time the
typing surface is taken away, and the model's own instruments (the registry's create and
dispose events, every content mutation with its range and its `flush` / `full` flags, the
model a document is showing, the undo depth walked and given back). Scenarios: auto save off,
auto save on, slow persistence, a save response mid-typing, a save that settles and then
immediate typing, the report's repeated-word burst at three key rates, the same in a 40 KB
document with the cost measured apart, a read that fails in the middle of typing (the route's
500 and a transport failure), an unversioned save answer, the undo stack across three save
cycles, the disk taken on purpose twice (the failed read's Retry, which keeps the reader's
words, and the conflict row's Reload, which takes the disk and is the one case where a
whole-document replacement is the correct outcome), undo and redo after an auto-save.

Two stamping defects in the same machinery are known and **not** fixed here, because both
need a rule about which bytes a source names, not a smaller patch: a **Load more** that
lands while a draft is open stamps the appended file as already shown, so when the draft
clears the appended chunk is refused as `stale` and never reaches the editor until some
other read moves the identity; and a document re-attached after a mode switch stamps the
parent's bytes as applied while the registry hands back its own text, so a disk change that
arrived while the tab was in `Source` is not painted when `Edit` returns (the version stamp
moves, so the next auto save is accepted over the outside change). Both are in the
`contentSource` contract, and a fix there must keep the typing rule intact —
`lib/editor/document-sync.test.mjs` and `e2e/editor-typing-sync.mjs` are the two guards it
has to pass.

**A save always carries the whole file, even when the editor holds a prefix.** A large
file arrives in 256 KB chunks with "Load more", so the buffer is the loaded prefix plus
the reader's edits — writing that buffer as the document truncated every byte past the
prefix (the first 256 KB saved over a 776 KB file, and the dev build then failing on a
half-written CSS file). `writeBuffer` now splices: it reads the disk's tail past the
buffer's base prefix (`coverageRef`, which advances only while no draft is open, so a
Load more landing mid-draft cannot open a gap) and writes buffer + tail; when the tail
cannot be read the write is **refused** (`files.savePartialRefused`), never a partial
save that reports success. The splice lives in the write path — the read view, the
`contentSource` contract and the machine's revision rules are untouched.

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

## 10. An editor that does not start is the page's problem, said in the page's words

Monaco builds every editor contribution **inside** `editor.create()`, and its
instantiation service is strict: a contribution whose service is not in the
registry throws, and the widget is never made.

```
[createInstance] CodeLensContribution depends on UNKNOWN service ICodeLensCache.
```

Five of these in one page load is one shape, seen on a long-lived `npm run dev`:
the code lens cache, the inlay-hints cache, the suggest memory, the action widget
and the tree-view drag service. Each is registered by `registerSingleton` in a
leaf module, so the classes exist, the contributions exist, and the *registry* the
editor reads does not know them. That is the signature of a page holding **two
copies** of `vs/platform/instantiation`: the registrations ran in one copy's
registry and the editor asks the other's. The graph reaches that state when the
page's modules and the server's stop agreeing — a hot update that re-emits a
shared chunk, a dev server restarted underneath a page that stayed open, a
`.next-dev-<port>` build directory that outlived a dependency change (a merge that
moves Next, seen here at 16.4.4 → 16.4.6). A measured fresh compile does **not**
produce it: the same source, a clean build directory, and the panel opens.

The app cannot repair a module graph, and it must not pretend to. What it owes the
reader is the news, and the one gesture that works — taken on their behalf, bounded,
and said out loud when the budget is spent:

- `lib/editor/start-failure.ts` is the classifier. It matches Monaco's whole
  phrase (`depends on UNKNOWN service`), never the word "service" alone, and keeps
  unrecognised failures in their own words — a chunk that failed to fetch, a broken
  tokenizer and a stale page are three different sentences.
- The same module owns the **self-reload**: a page whose modules are stale is rebuilt
  by a reload and by nothing else, and the reader is staring at an empty box, so the
  editor reloads the page itself — after painting the row, in that order, because a
  reload the browser refuses must leave news on the screen and not the empty box. The budget is the whole design — the reload *causes*
  the next page load, so a counter in a module variable is no budget at all. The
  record of reload timestamps lives in `pi-web:editor-stale-reload` (`lib/app-prefs.ts`)
  and allows `STALE_RELOAD_MAX` inside `STALE_RELOAD_WINDOW_MS`, written **before** the
  reload, and read by the page the reload produced: the same shape as
  `public/offline-recovery.js`, for the same reason. A page that fails twice on its own
  fresh compile stops reloading and leaves the row, because that is a build directory
  to clear, not a page to refresh. Storage that throws (private mode, quota) costs the
  budget and never the reload.
- `components/CodeEditor.tsx` handles **both** halves of starting, in one reporter
  (`reportStartFailure`): the module import and the construction, whose rejection used
  to vanish into the browser and leave an empty editor box as the only trace. The
  failure state carries a reason, not a bare string; the row (`role="alert"`) says what
  happened and carries the gesture that fits the reason — Reload for the stale graph, a
  `Try again` (a `startNonce` bump that re-runs the start) for everything a reload
  cannot fix.
- A **failed module load is never sticky**. `monacoPromise` is the shared promise every
  later editor awaits, so a rejection left in it makes the first failed start the last
  one in the page: every file opened after it reports the same dead modules, tokenizer
  included. It is cleared on rejection, exactly as `languageRegistrations` drops a
  registration that failed, and that is what makes the row's `Try again` more than a
  redraw — a chunk that failed to fetch because the server was restarting can succeed.
- The operator's repair is the directory, not the code: stop the server, delete the
  stale `.next-dev-<port>` output directories, start again, reload the page. A
  webview pointed at a dev server caches its chunks, so the page that reported the
  error is part of the state and is reloaded, not left open.

Tests: `lib/editor/start-failure.test.mjs` (the five reported messages, the
over-matching guard, the shapes a rejected promise takes, the self-reload's budget —
two reloads in the window then silence, the write-before-reload ordering, the expired
window, the stamps a broken clock leaves, storage that throws) and
`components/CodeEditor.start-failure.test.mjs` (both halves reported through the one
reporter, the reload taken through the budget rather than a bare `location.reload`, the
shared promise cleared on rejection, the retry's nonce, the row's strings in all three
locales, the row styled in the sheet with no inline style).

`e2e/editor-start-failure.mjs` measures the same failure in a **real dev page**, against
a running `npm run dev` (`PI_DESK_URL=http://127.0.0.1:30141 node
e2e/editor-start-failure.mjs`). It does not simulate the component: it registers a
throwing factory for Monaco's `editor.api` module **before** the dev chunk registers its
own — the dev runtime keeps the first registration — so the app's own dynamic import
rejects with Monaco's sentence, and the page is the subject. It asserts a healthy page
opens the editor and is never reloaded; a poisoned page reloads **exactly** its budget
of times, lands on the row (`role="alert"`, the stale wording, the Reload button), stops
reloading there, leaves the record at the budget, and reports no uncaught error.

## 11. The Diff pane's right column is the file

The report: a file opened in the `Diff` view mode **cannot be edited** — not by typing, not
by `Cmd/S+S`, not by auto save — while the pane's right column is the file's own bytes. The
reader came to the change to read it, and could not fix it where it was written.

- The rule: the Diff pane is editable exactly when its **right column is the reader's
  document** — the working tree's diff (its right side is the file as it lies on disk) and
  the buffer diff (its right side is the reader's unsaved words). One named verdict,
  `diffEditable` in `components/FileViewer.tsx`, and it refuses every shape whose right side
  is somebody else's text: a **commit** tab (its pair is the commit's copy and its
  parent's — writing those bytes to the working file pastes history into the present), a
  **comparison** (`a ↔ b`: two files on disk, neither the reader's document, and a second
  live draft of the left file is the regression section 2 names), a **session's record**
  (the bytes that session wrote, not the file as it is now), a deleted file, a binary, a
  read that has not landed or stopped at a prefix, a path the editor will not hold — and the
  app-wide `editor.readOnly` of Settings › Editor, which is the reader's standing order
  about every editor: an editable Diff column is exactly as writable as the `Edit` tab of
  the same file, never more.
- **One buffer, one writer.** A keystroke in the right column is reported —
  `onDidChangeModelContent` on the *modified* editor, so it follows a model swap — into
  `setDraftAndDirty`, the same setter the `Edit` tab's `onChange` uses. Auto save, the
  version base (section 6), the tab's unsaved dot, the Save chip, the conflict row, the
  watcher's `externalChange` and the closing flush all answer to it unchanged. The machine's
  `enabled` gate names `diff` beside `edit` — no other view writes anything — and
  `saveFromGesture`, the window's capture-phase `Cmd/S+S`, widens the same way. Inside the
  widget the app's own `pi.editor.save` is registered on the modified editor, on the
  record's chord, exactly as `CodeEditor` registers it, so there is no second write path and
  no press that answers nothing.
- **The baseline does not move under the typing hand.** The source rule lets a dirty buffer
  outrank the working tree, and for a reading view that is right. In a pane you type in, the
  same rule moves the **left** column from HEAD's copy to the disk's on the first keystroke:
  the diff changes shape under the hand that is editing it. While the pane is editable the
  pair is read from one source (`diffPaneSource`), the left side stays the record's copy and
  only the right side follows the buffer (`diffPaneModified`). The pane's note row, its
  record switch and the File Mode list's title are read from that same source, so the pane
  tells one story about what it shows.
- **The round trip never rebuilds the pair.** A keystroke travels widget → buffer → prop.
  Rebuilding the model pair on that return takes the caret, the selection and the undo stack
  away in the middle of a word, so `components/MonacoDiffView.tsx` recognises its own text
  (`selfReportedRef`; the pair's URI names the pair, which is what the e2e reads) and moves
  only the baseline, with `setValue` on the left document. The right side is the **viewer's
  read of the file** under the reader's words (`draft ?? diskContent`), never the diff
  answer's `modified`: a write's settle clears the buffer a beat before the working tree is
  re-read, and painted from the record the column shows the **pre-write** text for that beat
  — the reader's words vanishing at the moment they are saved.
- **A line number the text has given up is answered by the document's last line.** Monaco
  computes the diff in its worker, so the change list the widget paints lags the text by one
  computation, and the right column is the file: a delete that takes the tail away leaves a
  short model while the list computed for the **old** text still names lines the file gave
  up. The widget's change gutter renders from that list — `EditorGutter.render` →
  `getBottomForLineNumber(mapping.modified.end - 1)` → `getLineMaxColumn(line)` — and
  `TextModel` throws `Illegal value for lineNumber` inside the observable transaction that
  renders the pane. In a development build (the app's dev server, the page the report came
  from) the throw escapes Monaco's observer and the reader gets a crash overlay over the diff
  they were editing; in a production build the observer files it as a constraint and the
  change toolbar quietly stops updating. Monaco guards the range's start and not its end, so
  the app guards the documents it owns: `guardDiffModelLineReads`
  (`components/monaco-diff-models.ts`) is applied to both sides at the one place the pair is
  created — the left side too, because the round trip above writes a refetched baseline into
  it under a live diff, which is the same shrink on the other side. The clamp reads
  `getLineCount()` at the call, so it answers about the text the document has **now**, and a
  number that is not a number goes to the last line (Monaco's own bounds test passes `NaN`).
  The guard is an own property of the instance, never the prototype: the `Edit` panel's
  documents keep the strict answer, so a bad line in the app's own code stays a bug. Pinned
  by `components/monaco-diff-models.test.mjs` (the clamp, every reader guarded, an in-range
  read untouched, the count read at the call, `NaN`, the guard on the instance and not the
  prototype, and the widget applying it to both sides) and `e2e/file-diff-edit.mjs`, whose
  `?big=1` scenario runs the real widget over a 426-line pair on a **development** bundle (a
  production bundle swallows the throw), deletes the file below a five-line change block, and
  reads the ask for a line the file no longer has.
- The left side is never typed in: `originalEditable: false` in every shape, and Monaco's
  `readOnly` reaches only the right column. The revert arrows and the gutter menu that an
  editable side brings apply changes **into** the right side (discard a change), and the save
  machine treats that as typing, which is what it is.
- **`Cmd/S+S` writes, and `Cmd/Ctrl+Z` gives words back.** The window's capture-phase
  handler answers the save for the Diff pane's Monaco textarea as it does for the editor, and
  the pane registers the app's `pi.editor.save` on the writable column, so there is no press
  that answers nothing. Undo is the harder half: Monaco's core `undo` is a `MultiCommand`
  whose first implementation asks the **code editor service** which editor has text focus,
  and in a standalone page that service does not know a diff editor's sub-editors — the
  keystroke falls through to the `generic-dom-input-textarea` implementation and runs the
  browser's `execCommand('undo')` on Monaco's hidden textarea. Measured: twelve `Cmd/Ctrl+Z`
  in the right column, `model.canUndo()` true the whole time, nothing given back, and the
  textarea's own undo occasionally handing an old snapshot of one line back to the buffer —
  a mangling, not an undo. (Asked of the editor directly — `modified.trigger("undo")` — the
  command works, and so does the document's own `model.undo()`. It is the **keystroke** that
  cannot find the editor.) So the widget registers `pi.editor.undo` / `pi.editor.redo` on the
  writable side, running the document's `undo()` / `redo()`, and **hands the two gestures up to
  the viewer**: `undoRedoFromGesture` answers the key in the capture phase, the same family as
  the save, behind the same ownership gate (`aimsAtThisViewer`) and the pane's verdict
  (`editableDiffRef`), reading the chord from the record (`piDeskChords()`) with the shipped
  `mod+z` / `mod+shift+z` under it. `PI_DESK_COMMANDS` names those chords, so the Keyboard
  Shortcuts page edits them and a rebind moves both doors — the key and the context menu, the
  command palette and the widget's registration. The `Edit` tab is outside this gate: it is a
  `CodeEditor`, Monaco's chord reaches it, and the app has never intercepted its undo.
- The pane says what it is before the reader types: the note row (`files.diffEditableAuto`
  / `files.diffEditableManual`) names the right column as the file and how it gets written.
  A buffer diff's own row already says the words are unsaved, so the sentence is not said twice.

Tests: `components/FileViewer.diff-edit.test.mjs` (the verdict and every exclusion, the
auto-save, `Cmd/S+S` and undo/redo gates, one buffer with one writer, the stable baseline and
the round-trip guard, which side is writable, the chords in the Pi Desk table, the sentence in
all three locales) and `e2e/file-diff-edit.mjs` with `e2e/file-diff-edit.fixture.jsx`, which
types into the real
`FileViewer`'s Diff pane over a disk the page owns and asserts: the typed bytes on the disk,
the pair's URI and the caret's column unchanged across the typing and the save, HEAD's copy
unmoved on the left, the unsaved mark lighting and clearing, undo giving the words back and
the machine writing that, the redo giving them back and the machine writing that too, `Cmd/S+S` and the Save chip each writing with auto save off, and a
commit tab's and a comparison's columns closed. The undo press is taken from the **page's**
platform (`navigator.platform` → `Meta` on the Mac, `Control` elsewhere) because `mod` is the
platform's primary key: a run that hard-codes `Control+z` on a Mac host measures the browser's
textarea undo and nothing else. The undo assertions carry Monaco's own facts in their failure
detail (`__undoFacts`: text focus, `model.canUndo()`, the side's `readOnly`), because the three
doors an undo can take fail for three different reasons.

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
