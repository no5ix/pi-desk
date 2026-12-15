# The Git panel — Branchshift, ported into pi-desk

The right sidebar's Git panel is Branchshift (`github.com/no5ix/branchshift`, a VS
Code extension) ported into pi-desk. This note is the feature map: where each
Branchshift feature lives here, what was reused, what was rewritten, and why.

## Architecture

Branchshift's shape was:

```
webview React  →  postMessage bridge (webview/src/shared/bridge)
               →  MessageRouter (src/messages/messageRouter.ts)
               →  GitService + services (src/git/**)
               →  the repository
```

Here it is:

```
components/git/**  →  components/git/git-api.ts (fetch + SSE)
                   →  POST /api/git/execute  (app/api/git/execute/route.ts)
                   →  lib/git/commands.ts    (the command table)
                   →  lib/git/** (GitService + services)
                   →  the repository / worktree
```

| Branchshift | pi-desk | note |
| --- | --- | --- |
| `src/git/**` (pure Node, no VS Code imports) | `lib/git/**` | copied by `scripts/port-branchshift.mjs` with kebab-case file names; keep the transform idempotent so a later refresh can be diffed |
| `src/test/git/**` (mocha) | `lib/git/tests/**` + `lib/git/*.test.mjs` wrappers | `scripts/port-branchshift-tests.mjs`; the `.mjs` wrapper jiti-imports the TS suite, which is what `node --test` picks up |
| `src/messages/protocol.ts` command names | `lib/git/commands.ts` | the same names, so the ported UI keeps calling them |
| `src/messages/messageRouter.ts` | `lib/git/commands.ts` + the route | the router's repo gate becomes the allowed-root gate plus the workspace discovery check |
| `src/messages/logHandlers.ts` | `lib/git/log-queries.ts` | graph paging, ref availability probes |
| `src/watchers/gitWatcher.ts` | `lib/git/events.ts` + `lib/git/watch-stream.ts` | VS Code FileSystemWatcher → `fs.watch` + SSE |
| VS Code `Memento` (favourites, view prefs) | `lib/git/dashboard-store.ts` | JSON file at `<agentDir>/git-dashboard.json`, same key `branchshift.branchDashboard.v1` |
| `RepoRegistry` fed by workspace folders | `lib/git/workspace.ts` | repositories discovered from an authorized project cwd: its checkout, its sibling worktrees, its nested checkouts |
| webview `shared/bridge/vscode-bridge.ts` | `components/git/git-api.ts` | one `request(command, params, repoId)` → `POST /api/git/execute`, plus `EventSource` on `/api/git/events` |

## The repository boundary (read this before adding a command)

Every request carries a project `cwd`; the repository is resolved from it
(`resolveRepoRuntime`), and a browser-supplied `repoId` is honoured only when
discovery reached it from that cwd. A command therefore cannot aim at an
arbitrary path.

Inside a command, three validators stand between a parameter and `argv`:

- `refName` — a plain branch/tag name. Rejects option-shaped values (`--help`),
  ranges (`a..b`), placeholders (`@{u}`), and trailing `/`, `.`, `.lock`.
- `revisionArg` — a ref/hash plus git's ancestry suffixes (`HEAD^`, `<sha>~3`),
  which the commit-detail diff needs.
- `repoPath` — a file inside the checkout. Rejects absolute paths, `..`
  segments, and `.git`; it resolves symlinks through the nearest existing
  ancestor, because some path parameters are written with `fs` directly
  (`saveMergedContent`, `deleteFiles`) where git's own "outside repository"
  check does not run.
- `stashRef` — `stash@{n}` (or a bare index). A shell-ish string in that slot
  never reaches git.
- `shelfName` — one path segment. Idea Shelves are a directory under
  `.idea/shelf/`, and unshelving runs `git apply` on the patch found there.

Commands never build a shell string: the ported `GitExecutor` runs
`execFile("git", argv)` with `LC_ALL=C`, `GIT_TERMINAL_PROMPT=0`, a
per-process timeout (60s local, 300s for network commands), and
`GIT_EDITOR=true` / `GIT_SEQUENCE_EDITOR=true` / `GIT_MERGE_AUTOEDIT=no` —
a server has no terminal, and `git rebase --continue` opens Vim otherwise.

## Fork changes to the ported backend

Each one fixes something that only bites outside VS Code:

- `GitService.rebase` pulls the upstream **only when the branch has one**.
  Branchshift always pulled; on a local-only branch the rebase had already
  succeeded and the command still reported failure.
- `GitService.merge` passes `--no-edit`.
- `RefService.parseBranchOutput` skips the `(HEAD detached at <sha>)` line
  `git branch` prints when HEAD is detached — it has no refname, and the old
  code fed it to the ref parser, so the branch list threw in detached HEAD.
- `GitExecutor.commandError` falls back to stdout when stderr is empty: git
  reports a merge conflict on stdout with exit code 1, and the panel needs that
  text to explain why a merge stopped.
- `parseFilesFromPatchPath` is async (`require()` in an ESM module).

## Feature map

Status: **ported** = present and tested; **adapted** = present, with the UI
shape changed for the sidebar; **client** = Branchshift asked the extension
host, the browser does it here.

### Git Log panel

| Feature | Branchshift | pi-desk | Status |
| --- | --- | --- | --- |
| Branch tree (Local / Remote / Tags), folders for `/`-separated names | `panel/branches/BranchTree.tsx`, `model/branchTreeModel.ts` | `components/git/branch/*` | adapted (same tree, sidebar width) |
| Search branches, expand/collapse, favourite star | `BranchSidebar.tsx`, `branchTreeState.ts` | `components/git/branch/BranchSidebar.tsx` | ported |
| Current branch, ahead/behind, upstream, checked-out-in-worktree | `gitService.getBranches` (`%(upstream:track)`) | same, `lib/git/refs/ref-service.ts` | ported |
| Checkout, update, push, force push, pull, fetch | branch context menu → `checkoutBranch`, `updateBranch`, `pushBranch`, `pullBranch`, `fetchBranch` | same commands | ported |
| New / rename / delete branch, new branch from a branch, delete remote | `createBranch`, `renameBranch`, `deleteBranch` | same | ported |
| New branch **and Push** (the branch row's menu) | — | the row menu reads **New branch and Push** (`git.branchNewAndPush`, 2026-07, by request): it opens the same create box with the push switch already on (`git.branchPushAfter`; the panel's `+` opens the box with it off, and the box keeps the switch either way, so the press can stop at the branch), and the pair runs as **one** command, `createBranchAndPush` → `GitService.createBranch` then `git push --set-upstream origin <name>` — `-u` is the half that matters, because a plain push of a branch the remote has never seen leaves it **untracked** and the next "Push" asks the same question. One running line (`git.op.createBranchAndPush`), one refresh, scope `branches`. The push is asked of the branch just made, never of the row's start point. When git refuses the push the branch is **not** rolled back: the ref is what the reader asked for, and the panel's error row says the push failed | client (no Branchshift press) |
| Open the **worktree folder** in Finder / Explorer (the branch row's menu) | — | a row for a branch a linked checkout holds carries two rows under "Compare with the current branch" (2026-07, by request): **Open the worktree that holds it** moves the conversation to that checkout **inside the app**, and **Open the worktree folder** (`git.openWorktreeFolder`) leaves the conversation alone and raises the folder in the OS file manager — `/usr/bin/open` on macOS, `explorer.exe` on Windows, `xdg-open` elsewhere, through the desktop shell's `open_path`; a browser page asks `POST /api/open-in-explorer` with `cwd`, and the route authorizes the folder against the app's file roots (a worktree path is a root: `/api/worktrees` calls `allowFileRoot` for every checkout it lists, and a worktree with a session is a session cwd). The browser probes `GET /api/open-in-explorer` **once** (`fileManagerSupport` in `components/git/branch/BranchSidebar.tsx`): a page reached over the relay or Tailscale, and a platform with no file manager, answer `supported: false`, and the folder row is **left out of the menu** — a row that opens nothing is a row the reader has to test. A refusal (a folder outside the roots, a file manager that failed to start) is one sentence in the panel's status row, never a silent press | client (no Branchshift press) |
| Delete many branches at once | — | the search row's bin plate leads the `add branch` `+` in `components/git/branch/BranchSidebar.tsx`: press it and every row grows a checkbox in front of its branch icon; the plate **stays the bin** (its own second press, Escape, or the strip's cross leaves the list), and the strip's **check mark** deletes the picked rows one command at a time. **Local branches, remote branches and tags are one batch**, each row carrying the command that removes it — `deleteBranch` for a local ref, `deleteRemoteBranch` for a remote-tracking row (`git push origin --delete feature`, then the tracking ref; a new server command, because the remote row's name is the short one and `deleteBranch` of it would destroy a *local* branch of that name — the branch row's menu used to do exactly that), `deleteBranch -D` for a tag. A strip under the field offers **Force delete** (2026-12: the `{count} selected` line that used to lead it is **gone** — mounted the moment the bin opens, it read "0 selected" at the reader who has picked nothing, and the number is on the check mark's own label at the press that is about to delete them; `git.bulkDeletePicked` and `.git-bulk-count` went with it, and **Force** leads the strip), because `git branch -d` refuses a branch with a commit its upstream has never seen (the ordinary shape of a finished feature branch); the switch is stated per batch, reset on leave, on a finished run and on a repository switch. The strip's **second** box is **Both** (2026-12, by request): a branch is two rows of this tree — the local branch and its remote-tracking row, under a section that starts folded — and one press per name is what cleaning up after a merge costs. On, a box answers its partners: checking local `feat/x` checks every remote row of `feat/x` (two remotes are two boxes, and `bulkRemoteKeysByBranch` is built from the rows the REMOTE section paints, so a partner key always names a visible row), and checking `origin/feat/x` checks local `feat/x` — its local partner skipped when that row cannot be picked (the current branch, the main checkout's), because the plan drops those and a box checked for a dropped row lies. The same press unchecks the partners, so a pick taken back leaves nothing in the batch; the coupling is stated per batch exactly as Force is (off by default, reset on leave, on a finished run, on a repository switch), and the strip's rule is one `.git-bulk-switch` for both boxes. The current branch, and a branch the project's **main** checkout holds, carry a **disabled** box naming its reason (`git.bulkDeleteSkipCurrent`, `git.bulkDeleteSkipMainWorktree`) — the main checkout is the project's own folder and nothing in the app removes it, so the branch behind it cannot be deleted. A branch a **linked worktree** holds is picked (2026-08, by request): its box's tip names the pair (`git.bulkDeletePickWorktree`, in the checkout's **folder name** — `worktreeFolderName` — not a 90-character path a tooltip has no room for), and the batch removes that checkout **first**, through the app's own removal (`removeProjectWorktree` → `DELETE /api/worktrees`: deregister, folder to the system Trash, `git worktree prune`), because `git branch -d` refuses a branch a standing checkout holds — deleting the branch *is* removing the worktree. One picked row stays one line of the count and one refusal: the removal is a step inside the row, named by the `git.op.removeWorktree` hint through the one operation table, and a row whose checkout would not move (git's dirty refusal, answered `needs-force` while **Force** is off) reports that once and does not also report a branch git refused. A folder the Trash would not take, or a record git kept, is said on the status row and never retried against git, and the removed checkout's cached branch goes with it (`invalidateProjectBranch`). `lib/worktree.ts::removeWorktree` answers a checkout whose folder is already gone with `git worktree prune` — the record is the only thing left holding the branch and `git worktree remove` refuses a path that is not a working tree — so a worktree emptied by hand does not stall the batch. Git's own `-d` guard answers a question the pair press was never asking (2026-12, by request): it compares the ref against **this** checkout's HEAD, and for a branch whose only standing checkout the press itself removed, HEAD is an unrelated branch — so the ordinary finished feature branch was refused, its folder was already in the Trash, the ref stayed, and the row quoted only git's `not fully merged`. The row states the fact it knows (`worktreeRemoved` — a boolean the app asserts about its own press, never a string that reaches git), and the service finishes the pair: `-D`, and **only** when the tip is provably reachable elsewhere — merged into its upstream, contained in a remote-tracking ref, or contained in another local branch (`isTipHeldElsewhere`, git's own `merge-base --is-ancestor` and `branch --contains`). A tip that lives on no other ref is refused under a code of its own (`BRANCH_WORKTREE_UNMERGED`) and said in the app's words naming the folder that is gone, the branch that is not, and the **Force** switch that answers it (`git.bulkDeleteWorktreeUnmerged`) — never a silent `-D` of somebody's work. The row menu's **Delete** presses the same pair: a linked checkout's row removes the checkout through `removeProjectWorktree` first, names the folder in the menu row's tip (`git.branchDeleteWorktreeTitle`), asks the branch with `worktreeRemoved`, and a checkout git will not move without force is one sentence naming the dead end (`git.branchDeleteWorktreeDirty`) with nothing deleted. The clean summary counts both halves (`git.bulkDeleteDoneWorktrees`: `{count} branches and {worktrees} worktrees have been deleted.`). The server answers the pair: `checkedOutWorktreePath` and `checkedOutWorktreeIsMain`, the main checkout being the first block of `worktree list --porcelain`, the same rule `lib/git/workspace.ts` reads by. While git has the batch the plate is a turning arrow and answers nothing, the panel's status row carries `Deleting branches (2 of 5)` beside each ref's own operation label, a clean batch answers it with the shared `GitSuccessIcon` and `{count} branches have been deleted.` in `--success` ink for `BULK_SUCCESS_STATUS_MS` (six seconds, 2026-12, by request — the tree hands up a `GitStatusMessage` { text, tone, ms }, so the tone and the length are the press's own: `success` for the finished count, `info` for the progress line and a batch that met refusals), a refusal is counted there **and** said there in git's own words — the shared `GitWarningIcon` in `--warning` ink ahead of the sentence, in the status row for `BULK_REFUSAL_STATUS_MS` (six seconds, 2026-12, by request; the tree paints no refusal line of its own), and when the last call answers the plate is the bin again with the picks cleared. Escape leaves the list; a repository switch drops the picks; the batch's target is taken at the press, and a remote delete gets `GIT_FETCH_DEADLINE_MS`. The strip under the field carries the batch's **own two presses** after the switch (2026-08, by request): the check mark runs it, the cross leaves the list with nothing deleted (Escape's way out, made visible); both are silent while git has the batch, and the check mark cannot fire on an empty plan | client (no Branchshift press) |
| Merge into current, rebase current onto, checkout and rebase, compare with current | `mergeBranch`, `rebaseBranch`, `checkoutAndRebase`, `openCompareWithCurrent` | same; compare is a panel section. `checkoutAndRebase` is a **pair** and its base is not a parameter: the row's branch is checked out, then rebased onto the branch the checkout stood on at the press, read **before** it moves (see "Checkout and rebase onto the current branch") | ported |
| Mark as favourite | `setFavorite` + `BranchDashboardStateStore` | `lib/git/dashboard-store.ts` | ported — the star's **menu check** reads `isFavorite` (the whole key) and the **row** reads `favoritesFor` (the list per kind), so both must parse the stored key with the same one function: `favoriteKey` / `splitFavoriteKey` in `lib/git/branch-dashboard-state.ts`. The separator is a NUL, not a colon — a branch name is arbitrary text and carries `:` and `/` freely (`test-merge/pi-desk-main`). A reader that guesses its own prefix matches nothing, and a miss is indistinguishable from "no overrides yet", so the press writes a record the read path never sees: the panel keeps showing only `main`/`master`, the menu row stays `Mark as favourite`, and the click looks dead. Pinned by `lib/git/tests/branch-dashboard-state.test.ts` |
| Graph, commit list, columns, filters (search / author / date / branch chip) | `GitGraphPanel.tsx`, `GitGraphSvg.tsx`, `CommitList.tsx`, `Toolbar.tsx` | `components/git/log/*` | ported |
| Commit detail (message, author, date, refs) and its changed-file tree | `CommitDetail.tsx`, `FileChangeTree.tsx`, `shared/components/CommitInfo.tsx` | `components/git/log/*` | ported |
| Commit context menu: copy revision, cherry-pick, checkout revision, reset mixed/soft/hard, revert, drop, new branch, new tag | `CommitContextMenu.tsx` | `components/git/log/CommitContextMenu.tsx` | ported |
| Changed-file context menu: diff, file at revision, history, copy path/name, revert/cherry-pick selected changes | `FileContextMenu.tsx` | `components/git/log/CommitFileContextMenu.tsx`; diff/history open in the panel's file tabs | adapted |
| Repo switching | `shared/components/RepoSwitcher.tsx` | `components/git/GitRepoSwitcher.tsx` over `/api/git/repos` | adapted |
| Refresh on external git change | `gitWatcher.ts` → `gitStateChanged` | `/api/git/events` SSE + the in-process bus | ported |
| Changed-file count on the view's way in (the strip button's badge) | — | `GitPanel` reads `getWorkingTreeChanges` for its own repository and reports it (`onChangesCountChange`) to `components/AppShell.tsx`. Its number is the badge **only while the view is on screen**: a hidden view reads nothing and reports nothing, so a commit made in the view left the badge at the count of the last time the view was open. While the view is closed the badge is the file list's live count, and the view's `onRepositoryChanged` (every stage/commit/push/shelve, and the reload after a fetch) asks the tree to re-read, because a commit changes no working file and the tree's watchers never hear about it | adapted |

### Commit panel

| Feature | Branchshift | pi-desk | Status |
| --- | --- | --- | --- |
| Commit / Shelf / Stash tabs | `commit/App.tsx`, `CommitTab`, `ShelfTab` | `components/git/commit/*` | ported |
| Changes / Staged / Unversioned groups with checkboxes, directory grouping, `N files` counts, status letters | `FileItem.tsx`, `commit-store` selection slices | `components/git/commit/*` | ported |
| Stage, unstage, stage all, unstage all, per-file and directory selection | `stageFile`, `unstageFile`, `stageAll`, `unstageAll` | same | ported |
| Commit, Amend, Commit and Push…, `Cmd/Ctrl+Enter` | `commitChanges`, `commitAndPush`, `CommitMessageArea.tsx` | same | ported |
| Partial commit of the selected files | `CommitService.commitSelected` + `IndexTransaction` | same (index is prepared and restored around the commit) | ported |
| Selected-hunk commit | Branchshift rejects it (`PARTIAL_FILE_SELECTION_UNSUPPORTED`); hunks are shown in the diff and committed per file | same | ported (same limit) |
| Rollback a file / the selected files | `rollbackFile`, `rollbackFiles` + `openRollbackPanel` | same command; the rollback panel is a dialog | adapted |
| Shelve Changes, shelf list, unshelve, unshelve one file, delete, patch export, import from clipboard | `NativeShelfService` (git stash) | same | ported |
| Idea Shelf (`.idea/shelf`, patch files, XML descriptors) | `PatchShelfService` | same, kept on disk in the same format | ported |
| Toolbar (refresh, rollback, shelve, stage all, unstage all, expand all, view menu) | `commit/components/Toolbar.tsx` | same | ported |
| Operation error banner with git's message and the recovery hint | `OperationErrorBanner.tsx` | same | ported |

### Operation panels and dialogs

| Feature | Branchshift | pi-desk | Status |
| --- | --- | --- | --- |
| Push dialog: remote, target branch, force, ahead list, draggable divider | `push/App.tsx`, `RemoteBranchSelector.tsx` | `components/git/dialogs/PushDialog.tsx` (modal; the divider is the same idea) | adapted |
| Merge conflicts: list, open, Accept Yours / Theirs, three-way editor, continue, abort | `conflicts/App.tsx`, `MergeStandaloneApp.tsx`, `mergeEditorManager.ts` | `components/git/dialogs/ConflictDashboard.tsx` (list + accept + continue/abort) with the diff shown in the file panel | adapted |
| Three-way merge editor | `conflicts/MergeColumn/Gutter/Container.tsx` | declined as a standalone editor: the sidebar has no room for three columns, and the file panel's editor covers manual merging. Accept Yours / Theirs, the conflict list, base/ours/theirs content and continue/abort are all present | declined in favour of the sidebar layout |
| Rebase: state, continue, skip, abort; cherry-pick: state, continue, skip, abort | `getRebaseState`, `rebaseAction`, `getCherryPickState`, `cherryPickAction` | same, surfaced as an operation banner with its buttons | ported |
| Rollback panel (files, working/index states, checkout from) | `rollback/App.tsx` | rollback dialog over `rollbackFiles` | adapted |
| Compare panel (a range, its commits and files) | `compare/App.tsx`, `CompareSurface.tsx` | `components/git/panels/ComparePanel.tsx` | ported |
| Blame panel (blocks, age, syntax colour) | `blame/App.tsx`, `BlameBlock.tsx` | `components/git/panels/BlamePanel.tsx` over `getGitBlame` | ported |
| File history to a commit | `revealFileHistory`, `getLog({file})` | `getFileHistory` + the file panel | ported |
| `showInputBox`, `showConfirmMessage`, `copyToClipboard`, `revealInSystemExplorer`, `openFile`, `openDiffEditor` | extension host (`logHandlers.ts`, views) | the client: pi-desk dialogs, `navigator.clipboard`, `lib/desktop-native.ts`, the panel's file tabs | client |

## Conventions this panel follows

- The panel is a right-panel tab (`git:<cwd>`), beside the file tabs, and keeps
  Branchshift's two surfaces: **Log** (branch tree · graph and commit list ·
  commit detail) and **Commit** (Commit · Shelf · Stash). Its sub-columns are
  resizable with pi-desk's `panel-resize-handle`, and they stack in a
  single-pane layout when the panel is too narrow, so nothing overflows.
- Styling is in `app/native-theme.css` under `.git-panel`, using pi-desk's
  tokens. Branchshift's own CSS reads `--vscode-*` variables; the panel scope
  defines those from pi-desk tokens, so the ported components keep their
  structure without inventing a second palette, and the app's own theme system
  stays untouched.
- Menus use the shared `.app-menu` surface (see AGENTS.md's UI rule); a context
  menu on a branch, commit, shelf row or file row is a DOM menu, not a native one.
- **The panel's tab strip is the file header's strip, in glyphs — with the plate ordering
  swapped** (`.git-tabs` / `.git-tab`): the same two plates and the same
  `--tab-plate-hover`, no shadow, the resting weight in both states, square corners, and
  segments as tall as the row that carries them (the strip stretches in the row and the tab
  fills it, so the plate stops on the row's own rule; a strip centred in a dialog form
  keeps the base `--panel-header-control-h` cap). Deliberately **not** the file header's:
  every Git strip's segments at rest wear `--tab-plate-active` and the one that is on wears
  `--git-tab-plate-active` (by request) — the file header's page is the light surface, so
  its lit tab is the lightest plate, while the Git row's emphasis is the filled tab. That
  lit plate is a token, answered per theme: `--tab-plate` (the fill) in the light theme,
  the raised `--segment-selected` in the dark one — over a near-black page the fill is a 7%
  wash of light ink and landed within a couple of steps of the resting `--surface` plate
  (#242424), so the tab in use receded into the row instead of standing out of it. The ink
  carries the state on top of the plate (`--text-muted` at rest, `--text` lit);
  `.git-tab.is-active` follows `.git-tab:hover` in source order, so the lit tab keeps its
  plate under the pointer. One ordering in the shared
  rules, pinned with the file header's own ordering by
  `app/native-theme-panel-headers.test.mjs`.
  The commit page's strip is its row's **only content**, so it takes the row and closes it
  on both edges: `padding-inline: 0`, plus a 0,4,0 reset of the side column's
  `padding-right: var(--git-side-column-edge)` (the full-bleed band is the exception to the
  edge air; a band is one surface the reader taps anywhere along), and three segments at
  `flex: 1 1 0` with a full-height divider between the presses, in **the strip's own seam
  ink** `--git-tab-seam` — the same ink as the divider between the toolbar's Log / Branch /
  Commit presses, because the two strips sit one under the other down the same column and
  by request (2026-12) their seams are one line in both themes. The band briefly overrode
  it with the app's `--border` (text ink at the separator alpha): in the dark theme that is
  a **light** hairline, so the phone's band divided itself the opposite way from the row
  above it, which kept the deep groove. No per-strip override — the shared `.git-tabs`
  seam rule is the whole answer. The toolbar's strip is **its presses and nothing else, and it
  closes the row on the column's border** (2026-12, by request): `flex: 0 0 auto` with every tab
  at `width: var(--panel-header-control-h)` and
  `margin-inline-end: calc(-1 * var(--git-toolbar-pad-inline-end))`, so the last press (`Commit`)
  ends on the row's rule and `Log` meets it edge to edge. It used to be a third of the row
  (`flex: 0 0 calc((100% + var(--git-toolbar-pad-inline-end)) / 3)`, tabs at `flex: 1 1 0`, floor
  `min-width: fit-content`) floated off the border by the row's trailing padding: the lit `Commit`
  plate sat mid-row with a band of empty plate on each side, so the page switch read as two
  separate squares. The commit band one row below already closes its row, and the two rows are read
  against each other down the column, so both end on one line; the split handle overlaps this tab's
  outer 6px exactly as it overlaps that band's last segment, with the glyph centred clear of it.
  The row's own **independent presses** keep the column's edge:
  `--git-toolbar-pad-inline-end` is
  `var(--git-side-column-edge)` — **14px**, the air that clears the split handle's 6px reach
  (2026-12, by request: the row's fetch button sat flush on the column's `border-right`, so
  its outer 6px belonged to the divider, drawn over the line and unreachable). The row's free space is the
  `.git-toolbar-spacer` placed **in front of** the strip in the markup. The picker (`min-width: 0`, an ellipsizing name) gives at the
  split's minimum. **That minimum is a head row's own width**: the Commit page's row is seven
  glyph presses of the header pair's control cap, their 2px gaps and the 14px edge air on each
  side — `7×24 + 6×2 + 14 + 14 = 208px` — and nothing in that row ellipsizes, so
  `SPLIT_MIN` in `components/GitPanel.tsx` is 208 (it was 168, where the row's seventh glyph
  ended 28px outside the column, over the border and under the handle); that arithmetic is
  pinned by `components/git/panel-reports-2.test.mjs`. `.git-commit-toolbar` keeps **no** edge
  air and clips (`overflow: hidden`): its presses grow from a `flex-basis: 0` to fill the row's
  width and sit centred in the column (2026-12, by request), so the row's width belongs to the
  presses and no plate reaches the column's border at any width.
  The toolbar's tabs carry no seam in the **dark** theme
  (`html.dark .git-panel-toolbar > .git-tabs > .git-tab + .git-tab::before { display: none }`,
  by request) — the resting `--surface` and the lit `--segment-selected` plates already
  meet at a visible step there — while the light theme keeps its gray line, whose plates
  are translucent films and would read as one tab without it.
  **On a phone (≤640px) the dark theme's toolbar seam is restored** (`display: block`,
  source order after the dark rule): there the strip is three bare glyph squares and the
  line is the only thing that says where a press ends, so both Git strips draw the same
  `--git-tab-seam` line in both themes — pinned by
  `app/native-theme-panel-headers.test.mjs`.
- Every string goes through `useI18n`/`translate` with `en`, `zh-CN`, `zh-TW`.

## What the history page walks, and what the status row says while git runs

- **The commits log asks for `--branches --remotes --tags`, never `--all`.** `--all`
  is every ref under `refs/`, and `refs/stash` is one of them — so a Shelve (the Shelf
  tab is `git stash push`) put **two commits** at the top of the graph: the stash commit
  (`On <branch>: Shelve: tsconfig.json`) and its index parent (`index on <branch>: …`).
  A reader who had just merged a worktree branch saw those two rows above the branch and
  read them as "the merge added commits"; the merge was a clean fast-forward. Measured in
  the reported repository: `git rev-list --all --count` 2515 against
  `git rev-list --branches --remotes --tags --count` 2513, the two extra rows exactly the
  shelf pair. A shelf is read where it belongs — the Shelf tab (`getShelves`) — and the
  history page is a graph of branches, remotes and tags (the scope also keeps
  `refs/bisect/*` and a `refs/original/` backup out of it).
  `lib/git/git-service-log-refs.test.mjs` pins the scopes, the shelf's absence, and that
  a merge is `git merge --no-edit` and **shelves nothing on the user's behalf** — the app
  has no auto-stash in any merge path (AI Merge refuses an uncommitted tree by name,
  before git runs).
- **A running operation says so.** The panel's bottom row printed the bare label
  (`Fetch its remote`), which reads as a fact about the repository a second after the
  press; and the glyph meant to move beside it never painted, because `.git-panel-spin`
  sat on an empty `<span>` — an animation on a box with no content and no size. The row
  now turns the refresh arrow (`GitRefreshIcon`, exported from `components/git/git-ui.tsx`
  — the panel and the commit page each carried their own copy) and writes the label with
  the ellipsis (`Fetch its remote…`), appended **at render** so the shared translation stays
  usable as a menu item (`git.branchFetch` labels the branch row's menu too) and through
  **one** function (`lib/git/running-label.ts`) because a few labels already trail off —
  `gitPanel.fetchRunning` is "Fetching the remotes…" in `en` and "正在拉取远端…" in
  `zh-CN`, and a second ellipsis is a typo. The
  header button's arrow turns for the same fetch, and `GitState kind="loading"` — the
  branches tree, the working-tree list, the shelves — turns it while a read runs, for the
  same reason. `components/GitPanel.busy-status.test.mjs` pins the markup, that the CSS
  box is laid out, and the reduced-motion opt-out;
  `lib/git/running-label.test.mjs` pins the mark's one-and-only rule across the three
  locale packs.
- **Every operation reports itself, from the hook that runs it.** The next report was
  "when I do **any** git operation, the row should say `Pushing the branch main … [spinning
  icon]`". The words had been a label each call site handed up (`onBusy(t("git.branchPush"))`),
  which broke twice over: the label was that row's **menu item** (`Push it`, `Delete`,
  `Fetch its remote`), so a second later it read as a fact about the repository; and the
  presses whose call site passed no label at all — `stageAll`, a conflict's
  `acceptOurs`/`acceptTheirs`, `setFavorite`, a shelf apply, the merge banner's
  continue/abort — left the row showing the branch's news **while git worked**. So the words
  come from one table, `lib/git/operation-labels.ts` (command + its params → the progressive
  sentence and its subject: `Pushing the branch main`, `Force-pushing …` for `force: true`,
  `Rolling back 2 files` for a count, `Resetting to 0123456 and discarding the files` per
  `mode`, `<verb>` per `action` of a merge/rebase/cherry-pick), and the **funnel** is
  `useGitMutation`: `run()` reports before the request and settles in its `finally`, so a
  call site cannot be silent and cannot name the work with its own label. The `onBusy`
  prop is **gone** from `CommitPanel`/`BranchSidebar`/`LogPanel`/`CommitDetail` (their
  `act(command, params)` takes no label), which is what keeps the rule true — a view with a
  label channel is a view that will use it. Two facts the command name cannot speak go as a
  third argument, `GitOperationHint` (`{ key, params }`, never a git parameter): a tag is
  deleted through `deleteBranch`, so the tag row names `git.op.deleteTag`, and an AI merge
  names its **level** (`git.op.mergeBranchForAgent`) — git runs the same merge for every
  level, so the level is the reader's word, not git's. `GitOperationBanner` runs its own
  `gitCommand`, so it calls `describeGitOperation` and the host itself; the panel's
  `fetchAll` reports through the same host.
  The panel's state is a **counted list** (`operations` → newest label), because presses
  overlap (a commit-and-push chain, two rows' presses): a settle removes only its own
  report, and the row clears when the last one lands. The row is `role="status"` (announced)
  with the glyph `aria-hidden`; `.git-status-busy` keeps `min-width: 0` so a long branch
  name **ellipsizes** in a narrow side column instead of pushing the row's news out of the
  panel. `lib/git/operation-labels.test.mjs` pins that every command in the server's
  `MUTATION_SCOPES` has words, in all three locales with the same placeholders, that those
  words are progressive (`-ing` / 正在), that the subject travels, and that an unknown
  command falls back to `git.op.running` (never a silent row);
  `components/GitPanel.busy-status.test.mjs` pins the funnel (report/`finally` settle, no
  `onBusy` and no `act(t(…` left in the views);
  `e2e/git-operation-status.mjs` measures `Pushing the branch <name>…` and
  `Staging all the changes…` mid-flight, in a browser, with the arrow turning and the
  narrow-column ellipsis.
- **An operation git refused is said in the foot row, never in the merge/rebase/cherry-pick
  banner** (2026-12, by request: a rebase that stopped at step 1 of 39 filled the branch
  column in red). The banner is the recovery presses' row — Continue / Skip / Abort — and
  git's answer to a refused `continue` is a wall: its progress token, the `error:` line, six
  `hint:` lines and a restatement. Printed in the banner, that wall covered the branches the
  reader was at. `GitOperationBanner` therefore keeps `failed` as the press's own answer and
  hands it to the panel with `onOperationError`; the foot row prints it in the shape the
  row already owns for a refused ref (`GitStatusWarningItem` in `components/git/git-ui.tsx`:
  `GitWarningIcon` + `.git-status-item` in `--warning`), and a hover, a focus **or a tap**
  opens the app's own tip (`components/TopbarTip.tsx`, portalled — the same surface the
  commit row's ref chips open from inside this panel) with git's answer whole, line breaks
  kept by `.git-operation-tip-value`. **The tip opens only when it carries more than the row
  already prints** (`tipCarriesNews`: a trimmed comparison of `fullText` and `text`). git's
  answer is often exactly the one line the row shows — a refused merge whose whole sentence
  is `Merging x failed: The working tree has uncommitted changes…` — and a hover that paints
  that sentence a second time in a box over the panel repeats news the reader is looking at
  (2026-12, by request: "don't show the small tip"). A refusal the row can print whole is
  printed and nothing opens; the anchor keeps no `hoverProps`, so there is no tip to dismiss. The one line is `gitOperationErrorSummary`
  (`lib/git/operation-labels.ts`): the first line naming the failure, taken from the word
  `error`/`fatal`/`warning` so git's `Rebasing (1/39)` progress token — which the banner
  says better — is cut, and a `hint:`-only answer falls back to its first non-`hint:` line.
  **One refusal, one anchor, one tip** (2026-02, by request: a refused `git continue` opened a
  second, smaller box beside the app's tip, repeating git's words): the same refusal reaches the
  row from two surfaces — `GitOperationBanner` hands its own words up through `onOperationError`,
  and the request also passed through the mutation hook's keyed notice — so the banner's copy is
  printed only when `sameNewsAsStatusNotice` (`components/GitPanel.tsx`) says the row is not
  already wearing that sentence. The comparison is the row's own one line, plus a notice whose
  whole text starts with the banner's message (the same refusal with the recovery line added);
  a banner refusal naming a **different** failure keeps its place. And **the foot row wears no
  native `title` at all**: the watcher's dot carries `aria-label` and nothing else, because a
  native tooltip is slow, lands under the pointer, is clipped mid-word by the browser, and for a
  refusal repaints the sentence the row already prints — the app's portalled `TopbarTip` is the
  row's only tip. `components/GitPanel.busy-status.test.mjs` pins both rules.
  The refusal belongs to the operation, so it leaves when the operation ends (`operating`
  false clears it) and when the view switches repository. `.git-operation-error` is gone
  from `app/native-theme.css` with the markup; `.git-status-warning > .git-status-item` is
  the `min-width: 0` that makes git's long words ellipsize inside the item.
- **A tap pins a tip on a non-button anchor; the checkbox tick is drawn by the app.**
  (2026-02, by request: "click the error, i cant see the detail", "the check mark should be
  black in dark mode".) `TopbarTip` exports `hoverTapProps` — the hover pair plus the press
  that pins the tip open — for a row anchor that is not itself a button; `GitStatusWarningItem`
  wears it when the tip carries news, and the panel's `branchWarning` (the ref/watcher refusals)
  reaches the foot row through the same item, so a finger gets the same whole answer a hover
  does, and the warning row's own action button keeps its press (the anchor is a `span`, the
  button is not swallowed by the tap). A phone has no hover, so a row whose detail lives only
  in a hover tip is a row whose detail does not exist. The commit tab's selection checkboxes
  (`git-checkbox`) are `appearance: none` boxes drawn by `app/native-theme.css`: an accent-filled
  plate when checked or indeterminate, and a tick/dash in `var(--bg)` ink — on the dark theme's
  near-white accent plate a native `accent-color` tick lands near-white too and reads as an
  empty box, which is what "the check mark should be black" was. The 14px box and the coarse-
  pointer 20px box share the one rule. Pinned by the source pins in
  `components/git/branch/BranchSidebar.bulk-delete.test.mjs`.
- **Every git refusal in the Git view rides that one foot row** (2026-12, by request: a
  `fatal: 'wt/simple-load-easy-top-pi' is already used by worktree at '…'` printed as a red
  block with a `Read again` box, over the branches it covered). The rule the banner started is
  now the panel's: a view paints **no** failure row of its own — not the panel body (one failed
  slice of the opening snapshot used to replace every column), not the branch tree, the commit
  page, its Shelf tabs, the commits log, nor the commit detail's diff box, and `GitErrorLine`
  and the hidden `clear` buttons are gone from them.
  The funnel is `GitStatusContext` / `useGitStatusNotice` (`components/git/git-api.ts`): a
  **keyed** notice per surface, newest worn by the row, the rest counted by
  `git.statusMoreNotices`; `useGitMutation` reports its own `error` (so no call site can skip
  it, exactly as it reports the running label), and `useGitReadStatusNotice` carries a failed
  read. The press the red block owned moves with the sentence — `.git-status-action` in the row
  reads the failed read again (`gitPanel.reload`), clears a refused command
  (`git.statusDismiss`), and re-reads a commit's patch through the pane's own ref, because the
  hook runs above the pane's early return and `loadPatch` is written below it. Reports compare
  the **words**, never the object's identity, and the press is read through a ref: a view that
  builds its notice inline re-creates it every render, and a host keyed on identity re-renders
  the panel forever (`components/SessionSidebar.projects-report.test.mjs` is the same loop).
  A notice is cleared by the surface that wrote it (its settle, its unmount) and by a repository
  switch. **Dialogs are the exception**: `BlameDialog` / `CompareDialog` / the conflict dialog
  are rendered outside the panel's `GitStatusContext.Provider`, so they keep their own
  `GitState`/`GitErrorLine` — a modal's message cannot go to a row behind its own backdrop.

## When the panel reads, and when it keeps what it read

The report was that opening the Git view read the repository from disk **every time**:
the panel went empty, re-walked the graph, and the reader watched it rebuild what they had
just been looking at. The view is now kept mounted, and the rule is small:

- **Opened once, kept.** `components/AppShell.tsx` mounts the view for its project folder
  (`{visibleProjectCwd ? …`) and hides it with `hidden={!rightPanelOpen || !gitPanelOpen}`.
  Closing the view's tab, moving to a file tab, and closing the whole right sidebar are
  all *looks away*: the component is not unmounted, so its branches, its commit page, its
  selected commit and its scroll are what the reader comes back to.
- **The Log / Commit tabs are the same look.** The Log pane is not unmounted when Commit is
  shown: `GitPanel` renders it in `.git-panel-tab-pane` with `hidden={tab !== "log"}`, so
  switching back is a look at the history the view already read. A remount there asked for
  the graph walk, the page of commits and the branch tree again — the report was the log
  reloading itself on a tab click. `.git-panel-tab-pane` is `display: contents` (its
  columns stay the body's own flex items, so the split and the phone's stack are laid out
  as before) and `[hidden]` is `display: none`. The Git view as a whole is on screen, so
  `GitPanelActiveContext` is unchanged by the tab, and the pane is not a second hidden view.
  The Commit panel keeps its own mount rule (`tab === "commit"`), so the Log tab pays none
  of the commit workflow's reads.
- **The Commit page reads on its tab.** That mount rule is what makes the page's mount the
  reader's request: opening Commit is "show me the working tree", so the page reads it. The
  panel's badge read is handed over as a **paint-only** seed (`useGitQuery`'
  `seedPaintOnly`) — the rows appear at once from what the panel already has, and git's
  answer replaces them, with no empty flash. Before this, the tab *consumed* the seed (the
  rule the branch tree uses for the opening snapshot) and listed the tree as of the panel's
  opening read: the report was that switching to the Commit tab showed files that had since
  been committed, shelved, or edited by a command run elsewhere, and nothing short of the
  header's refresh made the list current (2026-08). This is not the "tab click reloads the
  log" regression above: the log and the branch tree stay hidden-but-mounted and a tab switch
  asks them for nothing; only the page that mounts on the tab reads.
- **Hidden means silent.** The shell passes `active={rightPanelOpen && gitPanelOpen}` and
  `GitPanel` publishes it as `GitPanelActiveContext` (`components/git/git-api.ts`).
  `useGitQuery` then answers nothing while the view is hidden — and keeps the answer it
  has, so hiding is not a reset — and `useGitEvents` closes the watcher's SSE, which is a
  long-lived connection in the browser's six (`docs/agents/client-platform.md`). A read
  already in flight when the view hides still lands.
- **The panel's own hooks sit above its provider.** `GitPanel` renders `GitPanelActiveContext`
  around its views, so the context answers for `BranchSidebar`, `LogPanel` and `CommitPanel`;
  the panel's own reads are earlier than the provider and name the value: `useGitEvents(target,
  onEvent, { active })` and `useGitInitialState(target, { deps: [refreshToken], active })` —
  the one-request opening snapshot (`getGitInitialState`, the branch list, the remote groups,
  the merge / rebase / cherry-pick state and the conflicts, HEAD's fix for the panel's six
  opening requests). The snapshot has the same signature rule (repository · refresh bumps ·
  `reload()`), so a hidden panel walks none of it and a shown panel re-walks none of it.
- **A look is not a request.** `useGitQuery` records the signature it answered
  (repository · command · parameters · refresh bumps · `reload()`), and an effect that
  re-runs only because the view was shown again keeps the answer. `LogPanel` reads the
  commit page through `gitCommand`, so it carries the same rule by hand
  (`graphReadRef`, `graphSignature`).
- **The one automatic reload is the project.** The view is keyed by `visibleProjectCwd`:
  picking a session of a *different project* on the left sidebar, with the right sidebar
  open, hands the panel a new repository, and that remounts it and reads. Nothing else
  reloads it by itself.
- **Two measurements hide in it.** A hidden panel measures **0 wide**, and answering that
  folds the columns into the phone's stacked layout: the branch sidebar and the log remount,
  and a remounted view has fresh hooks, so reopening the sidebar read the repository again.
  `measure()` ignores a 0 width and keeps the layout the reader left. The switcher's
  repository list follows the same rule (`reposReadForRef`): read for a folder on its first
  show, re-read by the switcher's own reload, never by a look.
- **What does move its data:** the panel's refresh buttons, a filter / ref / page change,
  and the git watcher's bursts (`useGitEvents`, one read per burst) while the view is on
  screen. The panel owns no timer — `components/git/hook-order.test.mjs` keeps it that way.

Pinned by `components/panel-keepalive.test.mjs` (the shell, the transport and the tree
together), `components/TabBar.git-tab.test.mjs` (a tab switch is not a read),
`components/GitPanel.initial-state.test.mjs` (the Log pane is hidden, not unmounted, and the
Commit panel is mounted only on its tab) and
`components/AppShell.git-panel.test.mjs` (the keepalive's `hidden` and `active`).

## The Log's commit row: one line, and a graph the width of its lanes

`components/git/log/LogPanel.tsx` draws the graph as one absolutely placed SVG
and the rows as absolutely placed rows in `.git-log-rows`, so a row is indented
by the graph's width. Two rules keep that honest, and both came from a panel that
shipped broken:

- **The row's classes are the Log's own**: `.git-log-row`, `.git-log-refs`,
  `.git-log-subject`, `.git-log-author`, `.git-log-hash`, `.git-log-date`.
  `.git-commit-row` and `.git-commit-subject`/`-author` belong to the project
  panel's commit list, which is a **two-line column** (`flex-direction: column`,
  `align-items: flex-start`). Sharing the name made the Log's row a column: the
  subject at zero height, the sha on top of the author, no message on screen.
  `.git-log-row` writes `flex-direction: row` out for that reason.
- **The graph is as wide as the page's lanes**: `GRAPH_PADDING * 2 + columns *
  COLUMN_WIDTH`, capped at `GRAPH_MAX_WIDTH` and at 42% of the panel
  (`GRAPH_PANEL_FRACTION`, measured with a `ResizeObserver` on the scroll box —
  no timer). The same number is set on the scroll box as `--git-graph-width` and
  read as the row's `padding-left`, so the drawing and the indent cannot drift.
  A fixed 76px box drew eighteen lanes outside itself: lines arriving from
  nowhere.
- **A lane line leaves its lane in one row of diagonal, in both directions**
  (`linePath`). The left-going case used to run vertical down its **own** lane to
  the row above its target and only bend across there, while `computeGraphLayout`
  hands a finished lane to the next branch at once (`findFreeOrAppend` takes the
  first free slot; `compactLanes` trims only trailing nulls). So one branch's
  rail was painted straight through another branch's node: five tips over the same
  base commit, in the date order the panel reads, each ending its lane on a merge
  into that base — and the panel drew `wt/2fe-memory-optmz →
  wt/2-scroll-up-no-load` as parent and child, two tips that share one parent. The
  right-going case already left its lane in one row, which is why only the common
  case (a tip merging into the older lane to its left) lied. A line that leaves
  its lane immediately runs down the lane it lands in, and that lane already holds
  the target, so it meets no node that is not its own endpoint. Measured on
  `git log --all --date-order` of this repository (a 200-commit page): 4 lanes and
  **0** nodes painted on a rail, against the same 4 lanes and **5** nodes on a rail
  before
  — three `merge-left` cases and one `fork-left`, including the reported pair.
  The same rule reaches the **stub** a filtered page draws for a parent that is not
  on screen: a full-row straight stub ended on the next row's node and read as the
  hidden link, so it stops at `ROW_HEIGHT * 0.6` now (a slanted stub already ended
  at a column midpoint). `lib/git/graph-layout.test.mjs` measures the panel's own
  geometry — it reads `ROW_HEIGHT`/`COLUMN_WIDTH`/`GRAPH_PADDING`/`linePath` out of
  `LogPanel.tsx` and evaluates them — and asserts no node sits on a rail: for
  sibling tips over one base, for a merge's two parents, on a filtered page, and
  across a joined two-page read. Run against HEAD's `LogPanel.tsx` that suite fails
  5 of 9 tests, naming the false links; that is the pin.

`e2e/git-panel.mjs` measures both, on a `?wide=1&commits=200&lanes=18` page
(`e2e/git-panel.fixture.jsx`): columns on one line (centres aligned), no
overlap, the subject readable, the indent equal to the graph's width, the graph
within its cap and budget, no sideways page scroll — before and after picking a
branch, which is how the breakage was reported.

## A row's press and the detail's box: the log scrolls to what was clicked

`.git-log-scroll` is `flex: 1 1 55%` and `.git-commit-detail` is `flex: 0 1 45%` with the
`border-top` seam, and an empty detail is `display: none` — so the **first** selection is a
layout change, not a paint: the log's viewport collapses from the whole column to just over
half of it. A row pressed in the band the detail takes is left under the commit message, and
the panel answered a click with a list that no longer shows the clicked row (2026-12, by
request). `pressCenterRef` + its `useLayoutEffect` in `components/git/log/LogPanel.tsx` is the
rule: the press records the row's index, the effect runs after React wrote the DOM of the same
commit (so `clientHeight` is the **shorter** log, measured, not the full-height box the click
happened in), and a row that is not wholly inside that box is centred in it. Three edges of it
are the point: only a **covered** row moves (a row inside the shorter box stays where the
finger left it, so the list never jumps under a press that asked for nothing); a press that
**closes** the detail records nothing and never scrolls (the log grows back and keeps the
reader's offset); and the centring arithmetic is `centeredScrollTop` — the same one
implementation `Locate` uses, `index * ROW_HEIGHT` minus half the viewport, clamped to the list
because the first and last rows have no room to centre.

## The view's scrollbars answer the wheel, not the eye

**No Git scroll box carries a bar at rest.** The thumb is painted while the box moves and
fades 800ms after its last scroll, the rule the sidebar's lists, the file tree, the Artifacts
list and **the conversation's own scrollport** keep. `is-scrolling` is the state and the sheet
paints it; the hook that sets it is one listener, not a dozen.
`hooks/useOverlayScrollbar.ts` puts the class on the box that scrolled from a **capture-phase**
`scroll` listener on the panel's root — `scroll` never bubbles, so a bubbling listener on the
root hears the root and none of the twelve boxes inside it (the branches tree, the commits log,
the commit page's lists, one commit's message, files, diff, blame, compare, the row menus, the
dialogs) — and `Node.contains` answers true for the root itself, which is what makes the same
hook the conversation's rule (`useOverlayScrollbars(scrollContainerRef, { userScrollOnly: true })`
in `components/ChatWindow.tsx`). A scroll box added to the view later needs only its CSS:
`app/native-theme.css` paints the thumb for an `:is()` group, and
`hooks/useOverlayScrollbar.test.mjs` enumerates every git class the sheet makes scrollable —
plus `.chat-scroll-container` — and fails on one the group does not name.

Three traps are in the rule, and each one is a report that would come back:

- **Only `background-color` is ever set on the Git block's thumb.** The sheet's
  `::-webkit-scrollbar-thumb` carries `border: 2px solid transparent` with
  `background-clip: padding-box`; the `background` shorthand resets the clip, the thumb fills
  the box, the bar steps wider and every row re-flows under the pointer at the moment the
  reader starts scrolling. (The shared group above it names its own 7px bar and its own radius,
  so its `background` shorthand is its own geometry — that is the file list's thumb.)
- **The standard properties are the technology, and they are set at the top level** of the shared
  group (`scrollbar-width: thin` + `scrollbar-color`): that is what makes the thumb an **overlay**
  that takes no layout (measured 0px reserved in Chromium), with the group's 7px
  `::-webkit-scrollbar` rules as the fallback for an engine without them. The Git block's own
  `scrollbar-color` stays inside `@supports not selector(::-webkit-scrollbar)`: a computed
  `scrollbar-color` other than `auto` disables the legacy WebKit pseudo-elements on the same
  element, and the 8px bar — with the section header's plate that reaches across its gutter —
  is geometry the panel is built on where the pseudo-elements are the only way to paint a bar.
  Nothing transitions it: a WebKit bug flickers the bar on every `scrollbar-color` change.
- **A scroll the reader did not cause paints nothing.** Locating a commit slides the log and the
  branches tree by itself, and a session landing at its bottom, a position restored and a stream
  followed scroll the conversation by themselves; the row's own one-second `Locate` flash is the
  news, so the reveal is gated on real intent (a wheel, a touch, a pointer press, a key within
  the last 800ms) — the hook's `userScrollOnly` option, one implementation for both roots.

The gutter stays reserved (`scrollbar-gutter: stable`, or the `padding-right` in the
`@supports not (scrollbar-gutter: stable)` block above the rule), so a thumb appearing never moves
a row. WebKit before 26 draws no thumb there at all — that engine keeps the bar's footprint
padded away, and the wheel scrolls the list.

`e2e/git-scrollbar.mjs` measures the paint in Chromium over the fixture's repository: the thumb
is `rgba(0, 0, 0, 0)` at rest in every column, non-transparent while a wheel moves the box, with
the 2px inset and `padding-box` intact, back to transparent after the fade, and a branch row's
box the same width with a thumb and without one.

## The branch filter, the search box, and the row's date

**A branch row's filter is the name git takes.** The panel sends `branch:
"bak/4pi-desk-main"` — the same string a person would type after `git log`. The
service resolves a plain name in git's own order (`refs/heads/`, then
`refs/remotes/`) before answering, in `probePlainBranch`
(`lib/git/log-queries.ts`), because the availability probe speaks in full refs
(`resolveCommitRef` refuses anything that is not `refs/…`). Deriving the identity
from a `refs/…` prefix alone threw `Invalid Git branch ref: bak/4pi-desk-main`,
and the panel answered *"No commit matches this filter."* for a branch with
hundreds of commits. A slash in a name does **not** mean "remote": a local branch
is allowed to have one. The query itself runs on the plain name, validated by
`check-ref-format --branch` in the service.

A failed read is shown as a failed read. The Log used to swallow the rejection
and paint the empty state, which sent the reader hunting for a filter they had
not set.

**The search box searches messages and hashes.** git's `--grep` matches the
message, case-insensitively (`-i`, because `Memory` and `memory` are one search).
A word made of 4–40 hex digits is also the short hash the reader just read in the
row, and `--grep` says nothing about hashes: `getLog` reads a wider page and picks
the rows whose hash starts with the word or whose message contains it, then cuts
back to the page (`lib/git/git-service.ts`). The field says so: *Search the
message or the hash*.

**The date column states the moment.** `formatLogDate` (`components/git/git-ui.tsx`)
renders `2026-11-25 23:21`, local time, zero padded, so the column sorts as it
reads; the full time stays as the cell's title. The relative form (`14h`) belongs
to a feed, not to a list read across a week. A **phone** paints the short form of
the same moment, `formatLogDateCompact` → `11-25 23:21`, and shows the date **instead
of the short hash**: at 390px the hash's eight mono characters and the date's 104px
together took most of the row from the subject, and a hash is not what a thumb
scrolls for (the row's ⋮ menu, the commit detail, and the search box all carry it).
Both forms are in the cell and the phone media query picks one, so no JavaScript
watches the viewport and the virtualised list never re-renders a row mid-scroll
(`app/native-theme.css`, `@media (max-width: 640px)`).

**The filter chip is on the row that names the view** (`.git-panel-section-header`),
not in a row of its own: a row under the title cost the log a line of commits, and
the chip is the title's state. Its name truncates (`.git-chip-label`), its × does
not.

## The panel on a phone

Upstream's mobile CSS hides the strip's expand button (the panel already spans the
width). The fork shows it again (`app/native-theme.css`, phone media query) because
the Git panel is the view that wants the whole screen, and the top-right corner of
the mobile panel was empty: **expanded** is the full viewport, **not expanded**
leaves the chat's topbar above it, so the button changes what you see.

The header's project chip is **the same control on every device**: a label, its glyph, and a
tap that opens the app's `Path` tip (`components/TopbarProjectChip.tsx`). It used to be a
**project switcher on the phone** — it listed every project the sidebar lists, marked the one
this session works in, and opened a session in the one you tapped. On the user's machine that
list is 22 folders, a column taller than the phone, and it hung under a label the row had cut
to one letter (`p`), beside the branch: a tap in that row produced a screen-covering menu the
tap did not ask for. Projects are switched in the **sidebar** (on a phone the header's first
button opens it) and in the **Git panel's** repository switcher, which has the room for the
list; the header keeps its labels and its tips. The desktop always kept the path tip — its
sidebar is open.
The branch chip is desktop-only: on a phone it is the first thing cut and the last
thing a reader needs, with the Git panel one tap away.

## The panel's geometry on a phone, and the row menus (bs2)
- **The phone's panel is the screen, and the conversation's header goes behind it.** Opened at ≤640px, the card starts at the viewport top (`top: 0 !important; height: var(--app-viewport-height, 100dvh) !important`) so the chat's header — the session title, the project chip, the bar's actions — disappears behind it, the same way it does behind the left drawer. It used to sit `top: 52px` down with the header painted above a panel the reader had just opened, and the strip's expand button switched between those two boxes (`rightPanelViewportFull = rightPanelOpen && rightPanelExpanded && isMobile`, `rightPanelExpandedVisual` for the button's pressed state, icon and word — `files.expandViewport` / `files.shrinkPanel`, three packs). With the header covered there is no card/screen pair left, so the button is **hidden at phone width** (upstream's rule: the card already spans the width) and the card's own `×` in the strip's right end is the way out. The shell's expand state and its words stay for the desktop, and are cleared when the panel closes and when the shell kind crosses — clearing it on every phone render is what once made the press do nothing.
- The phone's CSS must carry `!important` to be seen at all: the panel's phone block pins the card with `top: 0 !important; height: 100dvh !important`, so the plain open state needs the same weight (`components/AppShell.mobile-expand.test.mjs` and `components/git/panel-reports-2.test.mjs` pin the pair). `e2e/mobile-panel-expand.mjs` measures the boxes at 390px — the card spans the viewport from its top, the hit test at the header's centre answers the panel, the expand control is `display: none` — and ends with a pass that pushes the card back down 52px, where the header must be the top layer again, so the check cannot pass by being blind.
- **The Git view's head rows are a tier of their own under a thumb: 36px of row around a 32px control.** The panel stacks three of them in one phone column — its own row (repository, fetch, page strip), the branches' search row, the commit workflow's presses — and the panel's heads are token-sized (`height: var(--panel-header-h)`), so the view re-declares the pair on `.git-panel` inside `@media (pointer: coarse)` (`--panel-header-h: 36px; --panel-header-control-h: 32px`) and every head moves with it: the repository row, the branches head, the Commits head, the commit and shelf toolbars, the commit's files header. At the root's 44/36 those three rows ate a fifth of a phone's screen and were three measures (a strip stretched to 44 beside a field of 36 beside seven 36px plates). The controls re-take the cap in the panel's scope (`.git-panel .git-icon-button`, `.git-panel .git-tabs .git-tab`, `.git-panel .git-search-input`), because the thumb's 36px plate is taller than the row it now stands in; glyphs go to 18px (the desktop's 13-in-24 ratio), the repository's folder and caret to 16px. Nothing else changes: the file header on its own page, a shell, the file list and the outline keep 44/36 (a diff's header is inside the panel and takes 36 with its rows), and a dialog's Git strip keeps its 36px plates. Pinned by `app/native-theme-panel-headers.test.mjs` (the scoped pair) and `e2e/git-panel.mjs` — which reads `--panel-header-h` **at the row**, not at `:root`, because the row's token is the box it is built from, and asserts the three phone heads are one 36px measure with the commit toolbar.
- **A head that is a label over a list carries no bottom rule; a head that is a row of controls closes with the file header's hairline** (2026-12, by request). `.git-panel-section-header` paints nothing under itself: it is a label over the rows it introduces, and the line read as a divider between a head and its own list — the same reason `.git-change-group-header` gave its rule up for STAGED / CHANGES / UNVERSIONED — while down the side column the heads stacked one rule per row. The commit and shelf toolbars (`.git-commit-toolbar`) **do** close with the rule (2026-12, by request): that row is seven presses, not a label, and the reader reads it across the split against the **Commits** head, so it takes the panel's `--hairline` in `--separator` and the two heads end on one line; the labels under it (`STAGED` / `CHANGES` / `UNVERSIONED`) stay rule-less for the section heads' own reason. The boxes are untouched (`--panel-header-h`, the rule drawn *inside* by `* { box-sizing: border-box }`), so the heads stay level across the split. The rows that keep their `--hairline` in `--separator` are the repository row (`.git-panel-toolbar`), the commit and shelf toolbars, the **Commits** head (its rule is named on `.git-log-panel > .git-panel-section-header`, because the filter row below it carries no rule of its own and that line is the log's seam), the file list's row and the file header; the branches search row already painted none. Pinned by `app/native-theme-panel-headers.test.mjs` (the section head's base rule asserts no `border-bottom`, the kept heads — the commit toolbar among them — assert theirs).
- **One expand control in the right bar, and it is the panel header row's.** The Git view's header used to carry a copy of the strip's expand button (`onToggleFullWidth`), so the panel had two buttons for one width and the reader had to find which one was lit. `GitPanel` takes no `onToggleFullWidth`/`fullWidth` prop and draws no expand glyph; `components/AppShell.mobile-expand.test.mjs` keeps the copy out.
- **One "read again" in the Git view, and it fetches.** The panel header, the Branches header and the Commits header each carried a refresh, and all three re-read only what git knows **locally** — the opening snapshot names itself local-only (`useGitInitialState`) — so a branch pushed on another machine never appeared and every button answered "nothing changed". The header's button is the one press (`gitPanel.reloadFetchTitle`): `fetchAndReload` runs `fetchAll` (a `git fetch` of the checkout's remotes, on `GIT_FETCH_DEADLINE_MS` — the 20 s reads' deadline is measured against local git), then the panel's `refresh()`, and the answer (fetched, or git's words about why not) sits in the panel's status row until the next press. The panel owns **no timer**, so the sentence does not fade on a clock (the `nothing reads git on a timer` assertion in `components/git/panel-reports.test.mjs`). `BranchSidebar`/`LogPanel` have no refresh button and no `RefreshIcon`; `components/git/panel-reports-2.test.mjs` pins one label, one button. The button is **`plain`** — no plate at rest, under the pointer, or on the press (`.git-icon-button.is-plain`, pinned by `app/native-theme-panel-headers.test.mjs`): the head of the row is a picker that wears no box and a band of tabs, so the ink (which lifts on the hover) is the whole affordance.
- **Three presses fetch the remotes themselves, and only then is the repository read again**
  (2026-12, by request): **delete a local branch**, **delete a remote branch**, **reset a
  branch**. All three move refs the panel reports from the **remote-tracking** ones — ahead/
  behind, and whether the branch survives upstream at all — and the re-read every mutation
  already gets reads what git knows **locally**, so the tree redrew with the numbers the press
  was meant to change. The fetch is the **handler's last statement** (`fetchRemotesAfterMutation`
  in `lib/git/commands.ts`, over `GitService.fetchRemotes` = `git fetch --all --prune`), which is
  what puts it **before** the scope event the dispatcher publishes and the panel's own
  `refreshGitState` + `refreshAll`; `--prune` is the half that drops a tracking ref whose branch
  the remote deleted while the app was quiet. Two rules keep it honest: it is **best effort**
  (the mutation already happened, so a remote that wants a credential, an offline machine, or a
  checkout with no remote never reports as a failed delete — the fetch's failure is swallowed),
  and it is **not per ref in a batch** (the bulk delete passes `skipFetch: true` and runs one
  `fetchAll` — with `GIT_FETCH_DEADLINE_MS` — ahead of its single re-read, the same way the
  re-read is the batch's, not one per branch). Because the three now end on a round trip, all
  three are in `NETWORK_GIT_MUTATIONS`, so the client's deadline is the fetch's 120 s and not
  the 20 s a local ref write gets: a delete the browser gave up on mid-fetch is a red row over a
  branch that is really gone. Files: `lib/git/git-service.ts` (`fetchRemotes`),
  `lib/git/commands.ts` (`fetchRemotesAfterMutation` and the three handlers),
  `components/git/git-api.ts` (`NETWORK_GIT_MUTATIONS`), `components/git/branch/BranchSidebar.tsx`
  (the batch), pinned by `components/git/branch/BranchSidebar.bulk-delete.test.mjs`.
- **The REMOTE section opens folded** (`DEFAULT_SECTION_COLLAPSED` in `components/git/branch/BranchSidebar.tsx`): a real remote lists every branch anyone ever pushed, and the rows a reader taps are the local ones. The folded header keeps its count, and the fold opens itself for anything the reader asked for — a search that matches a remote branch, or a remote ref the log is filtered by — because a result behind a fold is a tree that answers nothing. A repository switch re-applies the default (a search typed for the last repository hides every row of this one).
- Two harness facts that cost hours once: a phone viewport needs `<meta name="viewport">` (without it the page lays out at 980px and every `max-width: 640px` rule misses), and the app's three stylesheets must be served as three `<link>`s — concatenated into one sheet, one parse error takes the rest down and the phone rules silently stop applying.
- **Row menus open at their row.** `anchorTo` (`components/git/git-ui.tsx`, exported for the check) places a branch/commit menu at `max(MENU_MARGIN, row.left)`, from the row's left edge and not the kebab's; the pop-in transform means a browser check measures the settled box, after the animation. `e2e/git-menu-alignment.mjs` measures three panel widths × every row, and a kebab-anchored pass shows the old placement so the check can see the bug.
- **A mouse menu opens under the pointer; a keyboard menu keeps the row's left edge.** The row is the anchor when a key opened the menu — the reader is reading the row, and a menu at the row continues that line. When a mouse opened it, the pointer is the anchor: a right-click at the row's right end, in a row that runs the panel's width, opened a menu 400px away from the hand that asked for it, and the eye had to find the menu before the second click. `pointerFrom(event)` (`components/git/git-ui.tsx`) returns the click's point and returns nothing for a click the keyboard synthesised (`detail === 0`), so Enter on a focused row is a keyboard menu; `anchorTo` takes the point, clamps it into the viewport and keeps the box off the window's edges. Measured in `e2e/git-menu-alignment.mjs`: a menu must land within a short step of the pointer and inside the window, at every row and panel width, while the keyboard pass stays at the row's edge.
- **The branch menu's two network rows are always pressable, and they name the remote.**
  "Update from its upstream" and "Fetch its remote" used to be `disabled` on the row of
  the branch checked out here (and "Fetch its remote" on every local row), and
  `GitMenu` renders a disabled row as a disabled `<button>`: the click landed on a
  control that answers nothing, so pressing either row on the current branch was the
  report "nothing happened". Both are real operations for every row — `updateBranch`
  pulls the current branch into the checkout it is standing in, and a remote-tracking
  row is updated by fetching the remote that owns it — and `git fetch` takes a
  **remote**, never a branch, so the remote is derived, never guessed:
  `branchRemoteName` (`components/git/branch/branch-remote.ts`) reads it from the row's
  ref (`refs/remotes/origin/feature`) or its configured upstream (`origin/feature`),
  falling back to `origin`, and the row names it in its tooltip. Passing the branch name
  (the old `{ branch: row.name }`) asked git for a remote called `feature`, so even the
  enabled row did nothing visible. A branch git itself refuses to move — checked out in
  another worktree, no configured upstream, a non-fast-forward — answers with git's own
  sentence in the panel's error row, which is the honest version of a silent click.
- **A menu's labels start at the row's left edge, not its middle.** A `<button>` is `text-align: center` in the browser's own sheet, and a menu row's label inherits that: the branch menu read as a column of centred headlines whose left edges line up with nothing, widest in the widest menu. The shared row rule in `app/native-theme.css` (`.app-menu :is(button[role="menuitem" | menuitemcheckbox | menuitemradio | option])`) says `text-align: start`, so every menu in the app is a list. It is a rule of the shared surface, not of the Git panel: `.git-repo-row` and `.project-picker-option` had already declared their own `text-align: left`, which is why those lists looked right while the branch and commit menus did not. `e2e/git-menu-alignment.mjs` measures every label box against its row's content edge (past the row's 2px focus-ring border and its padding) and fills its content width, and a centred pass reproduces the old look so the check can see it.

## The repo switcher's Projects group

The header's repo button opens one menu: the checkouts this folder can reach (its
worktrees — a worktree is its own checkout, so each is a row with its branch and
its `worktree` tag), and below them the **Projects** group, which is the app's own
project list.

- **The picker wears no box and fills the row it heads.** No plate, no corners, no
  border: the folder, the name and the chevron are the control, and the plate is only the
  pointer's and the open list's answer (`:hover`, `.is-open`), so a box-less control in a
  header of glyphs is not read as the row's label. Its box is the row's height (the tab
  strip fills the row the same way; the glyph buttons stay at the control cap on the
  centre line) and it starts on the row's left edge — the toolbar carries no left padding.
  The row's 8px of trailing air is the split handle's reach. Files: `.git-panel-toolbar`,
  `.git-repo-button` in `app/native-theme.css`.

- **What it switches is the Git view, and nothing else.** The panel keeps two folders:
  `panelCwd` (gated as `panelFolder`) is the file list's and a new shell's, `gitCwd`
  (gated as `gitFolder`) is the Git view's. The switcher writes `gitCwd` — the view
  remounts on the new repository, the tree keeps its folder — and the file list's
  `Open Project/Folder` writes `panelCwd` and never touches the checkout the reader has
  open in the Git view. Both folders are recorded (`gitCwd` beside `cwd` in
  `pi-web:panel-workspace-v1`), both are probed through `/api/cwd/validate` before
  their view reads them, and `gitCwd` is seeded once from the panel's folder (then from
  the conversation's project for a panel that never had one) so a first run opens a
  Git view on something. The one gesture that moves both is a file menu's "Show File
  Git History": it names a file in the tree, so the view goes to the tree's folder to
  answer it. Pinned by `components/AppShell.git-panel.test.mjs`,
  `components/panel-keepalive.test.mjs`, `components/TabBar.git-tab.test.mjs`,
  `lib/panel-workspace.test.mjs`.
- **A file's "Git blame" is GitHub's page, not a panel.** The file list's row menu and the
  editor's right-click menu (`pi.editor.gitBlame`, beside "Save file" and "Find in file")
  both open `https://<host>/<owner>/<repo>/blame/<ref>/<path>` in the browser — in the
  desktop shell through `openExternal`, so the system browser answers, not a webview tab.
  Nothing is fetched: `lib/git/github-url.ts` builds the URL from three facts git reports
  locally, and `GitService.getGitHubBlameUrl` asks for them (`remote get-url`,
  `rev-parse --abbrev-ref --symbolic-full-name @{upstream}`, `branch --show-current`,
  `rev-parse HEAD`) through the new `getGitHubBlameUrl` command.
  **The ref is the fact that cannot be guessed.** A checkout on
  `test-merge/test-merge-pi-desk-main` that tracks `origin/pi-desk-main` has no blame page
  under its own name — that branch was never pushed — so the order is the upstream branch,
  then the local branch, then HEAD's commit id for detached work, each one a ref GitHub can
  answer for. The remote is asked for in the same order (the tracking remote, `origin`, the
  first remote that reports a URL), because a fork's checkout lives on the fork.
  A remote that names no GitHub repository — none at all, a `file://` path, GitLab or
  Bitbucket whose blame pages sit at other paths — answers `url: null`, and the caller says
  so in its own words: the tree's notice row (`files.gitBlameNoGithub`,
  `files.gitBlameNoFolder`), the editor's status row beside the read failure. The path
  arrives **absolute** (the tree and the viewer know the path the shell opened, and the
  panel's folder can be a subfolder of the checkout, or a linked worktree of it), so
  `clientRepoPath` in `lib/git/commands.ts` resolves it, enforces the same containment
  `repoPath` does, and answers it repository-relative. The Git panel's in-app blame dialog
  stays — opened from a commit's menu (`git.blameOpen`) — and the file menu's blame request
  into the panel is gone with this gesture, `blameRequestPath` included. The URL is a pure
  function of three strings, so it reads without a checkout.
- **The menu is the window's, not the panel's.** It is a `position: fixed` popover placed from the button and clamped into the viewport, sized by its rows (`width: max-content`, `max-width: calc(100vw - 16px)`). Built inside the panel, its width was the panel's: the panel is a side card, and a project name or a branch name — `wt-ui-enhancement`, `feature/relay-pairing-approval` — is longer than that, so the list the reader uses to choose a repository arrived with every name cut short. A popover that can be wider than the card that opens it is the same rule the composer's menus follow (`lib/composer-panel-placement.ts`). Escape and a pointerdown outside close it; `components/AppShell.git-panel.test.mjs` (12) pins the placement, the viewport clamp and the closing.
- **The list is the sidebar's list.** `AppShell` builds `appProjectList` from
  `availableProjectRoots` (the sidebar's roots, in the sidebar's order, named by
  `getProjectDisplayName`) and hands it to `GitPanel` as `projects`. The panel's
  `?projects=1` answer is the same list read on the server
  (`listProjectRepos()` in `lib/git/workspace.ts`) and stays as the fallback for a
  surface with no sidebar to ask. The two must not drift: `appProjectList` is the one
  memo the app's project list is read from (the sidebar's rows, the Git panel's picker).
- **A project row carries its name and nothing else** — no branch, no worktree
  tag. The group answers *which project*; the branch is the header chip's job for
  the project that is open. With a second column, the names were cut to four
  characters (`pi-…`, `auto…`) and a list whose rows the reader cannot name is not
  a project list.
- **All of it, including the projects with no repository.** `listProjectRepos()`
  answers `isRepo: false` for a project folder that is not a checkout and leaves it
  in; dropping those folders made the panel's list disagree with the sidebar's. A
  project whose folder is gone, or that the app is not allowed to read, is left
  out — there is nothing to switch to. Opening a project with no repository is a
  real answer: the panel says `git.repoNone` / shows git's own error, rather than
  hiding the project.
  `lib/git/workspace.test.mjs` measures both shapes against a real worktree and a
  plain folder, and `components/git/panel-reports.test.mjs` (10, 10b) pins the
  names-only row and the shell handing the list down.


### AI Merge (`git.branchAiMergeL1` / `L2` / `L3`) — the merge git cannot finish on its own

- **Where it lives.** The row menu of `components/git/branch/BranchSidebar.tsx`,
  three rows beside the plain `merge`, built by one `AI_MERGE_LEVELS.map`: L1
  Routine, L2 Significant, L3 High risk. They are the same three levels as
  `docs/merge-verification.md`, so a merge the app verifies and a merge a
  developer verifies are read the same way. git runs the **same** merge for all
  three: the level is what the reader that finishes a conflicted merge is told
  to verify at, so a clean merge and a refusal are worded identically at every
  level. `AI_MERGE_LEVEL_KEYS` is the one source of the words (the row's label,
  the level inside a sentence, the checks), and the panel runs git and knows
  nothing about sessions; the shell starts sessions and knows nothing about git;
  `lib/ai-merge.ts` is the seam between them, and it is pure, so every answer is
  testable with no repository, no browser and no model (`lib/ai-merge.test.mjs`).
- **What each level asks the reader to run** (`git.aiMergeVerifyL1/L2/L3`, in
  every locale pack, dropped into the prompt's step 3):
  - **L1 Routine** — review the source-to-target diff and the resolution, run
    the tests that cover the change and its direct callers, typecheck/lint where
    the change calls for them, and say in words that the target-baseline run and
    the full unit suite are *not* run.
  - **L2 Significant** — focused tests per affected area on the merged tree,
    lint and typecheck, the relevant integration tests. The full unit suite is
    **never** part of it: the level raises how much focused coverage the merge
    needs, and CI carries the whole-tree result.
  - **L3 High risk** — establish the target baseline **from CI** (the policy's
    record: `target_sha`, `node_version`, `lockfile_sha256`, `test_command`,
    `platform`, `result`, `report_location`, `completed_at`), focused tests for
    every affected area, the integration/E2E/build checks the changed surface
    calls for, and every failure classified against the baseline (new regression,
    pre-existing, fixed, environment/flaky, infrastructure). No level, in any
    language, asks the reader to run the full suite — `git.aiMergeVerifyL1/2/3`
    each say so out loud, and `components/git/branch/BranchSidebar.ai-merge.test.mjs`
    pins that across all three packs.
- **The states are refused *before* git runs, by name.** `mergeWithAgentHandoff`
  probes first and returns an `AgentMergeFailureReason`: `mergeInProgress`,
  `rebaseInProgress`, `cherryPickInProgress`, `detachedHead`, `sameBranch`,
  `refGone`, `uncommittedChanges` (tracked only — untracked files never block a
  merge), `other`. The old code ran `git merge --no-edit` and then asked
  "is `MERGE_HEAD` there?" to tell a conflict from a refusal — and a merge that
  was **already** in progress answers yes, so the app opened a session prompted
  to finish "the merge the app just started" inside a merge it had not started,
  in a tree that was dirty on purpose. `MERGE_HEAD` is still the classifier, but
  only for the merge this call started and lost.
- **A clean merge is verified, then pushed.** `headMergeCommit()` reads
  `git rev-list --parents -n 1 HEAD`: two parents means git made the merge commit,
  and the notice names it. One parent is a fast-forward, which made no commit, and
  the notice says that instead. `getUpstreamBranch()` supplies the push target;
  `planAiMergePush` words the result, and a refused push says the merge is in the
  tree and the push is what failed. With no upstream the branch is named — the
  app does not invent a remote or set an upstream the user never chose.
- **A conflicted merge is left mid-merge, and the handoff is by session id.**
  `lib/ai-merge-session.ts` creates the session through `POST /api/agent/new`
  with `type: "ensure_session"` (so a no-model / no-credentials failure answers
  before any prompt) and `toolNames: PRESET_FULL` (a chat-only session can read a
  conflict and change nothing), opens it, and sends the prompt to that id.
  The composer's `pendingAutoPrompt` is gone from this path: a prompt that never
  reached a composer left no session, no error, and a merge in progress with
  nobody named to finish it. A session that cannot start, and a prompt the server
  refuses, each raise a notice that states the merge is still in progress and
  gives the two commands (`git merge --abort`, `git merge --continue`).
  Nothing here ever runs `git merge --abort`, a `reset --hard`, or a discard.
- **The two network rows are always pressable, and they name the remote.** "Update from
  its upstream" and "Fetch its remote" used to be `disabled` on the row of the branch
  checked out here (and "Fetch its remote" on every local row): `GitMenu` renders a
  disabled row as a disabled `<button>`, so the click landed on a control that answers
  nothing — the report was "nothing happened". Both are real operations for any row:
  `updateBranch` pulls the current branch into the checkout it is standing in, and a
  remote-tracking row is updated by fetching the remote that owns it. `git fetch` takes
  a **remote**, never a branch, so the remote is derived and never guessed:
  `branchRemoteName` (`components/git/branch/branch-remote.ts`) reads it out of the
  row's ref (`refs/remotes/origin/feature`) or its configured upstream
  (`origin/feature`), falling back to `origin`, and the row says which remote it
  fetches in its tooltip. Passing the branch name (the old `{ branch: row.name }`)
  asked git for a remote called `feature`, so even the enabled row did nothing visible.
  A branch git itself refuses to move — checked out in another worktree, no configured
  upstream, a non-fast-forward — answers with git's own sentence in the panel's error
  row, which is the honest version of a silent click.
- **Remote rows are first-class.** The plain merge is disabled for a remote row
  because git's DWIM would invent a local branch; AI Merge merges the
  remote-tracking ref (`refs/remotes/origin/feature`) and names it as such in the
  prompt, which is the question the row is really asking.
- **The prompt is a contract, not a sentence** (`git.aiMergePrompt`, in all three
  locale packs, filled with the real paths, refs, conflicted list and the level's
  verification block): read the
  state, resolve all three sides (never one side wholesale, never a surviving
  conflict marker), verify at the level the row chose, commit the merge git
  prepared (no `--no-verify`, no squash), push, report. `git merge --abort` and
  `git push --force` appear only as the things the reader must never do.
- **Tests.** `lib/git/tests/git-service-ai-merge.test.ts` (a real repository: the
  merge commit verified, a fast-forward reported as one, the upstream read from a
  bare remote, and every refusal with the working tree, index and refs unchanged),
  `lib/ai-merge.test.mjs` (the plans, the push's wording, the prompt's contents,
  the empty conflict list pointing at `git status`),
  `components/git/branch/BranchSidebar.ai-merge.test.mjs` (the row, the chain up,
  the pre-flight, the mid-merge rule, the prompt's rules in every pack).

### AI Rebase (`git.branchAiRebaseOnto`) — the rebase git cannot finish on its own

- **Where it lives.** One row in the same menu, directly under the plain
  `Rebase the current branch onto it`, and the same three-layer shape as `AI Merge`:
  `rebaseWithAgentHandoff` (`lib/git/git-service.ts`) runs git, `lib/ai-rebase.ts` is
  the pure seam that turns git's answer into a notice and a session, the row hands the
  outcome up (`BranchSidebar` → `GitPanel` adds the repository → `handleAiRebase` in
  `components/AppShell.tsx`). The command is `rebaseBranchForAgent`
  (`lib/git/commands.ts`, scope `all`), and its running row is
  `git.op.rebaseBranchForAgent`.
- **It is one row, not three.** `AI Merge` offers the three verification levels
  because a merge is graded by what it carries. The rebase row makes no such choice, so
  `AI_REBASE_LEVEL` is fixed to the repository's **L2 Significant** and
  `AI_REBASE_LEVEL_KEYS` is `AI_MERGE_LEVEL_KEYS.significant` — the level's words and
  its checks come from the merge's own key set, so the two items cannot drift, and a
  row cannot promise a level the prompt does not ask for. The level is in the tooltip
  and in the notice, so what the reader is told to check is on screen.
- **The states are refused *before* git runs, by name.** `AgentRebaseFailureReason`
  **is** `AgentMergeFailureReason` (one union, on purpose): `mergeInProgress`,
  `rebaseInProgress`, `cherryPickInProgress`, `detachedHead`, `sameBranch`, `refGone`,
  `uncommittedChanges`, `other`. The order of the probes is the merge's: a stopped
  rebase is detached by design, so the sequence checks come before the detached HEAD.
  A rebase is long-lived state that outlives the request — a sequence the user started
  an hour ago answers `isRebasing`, so running git and reading its exit code would
  report it as "the rebase this row started" and open a session told to finish it. The
  rebase directory (`.git/rebase-merge` / `.git/rebase-apply`) is the classifier, and
  only for the rebase this call started and lost.
- **A clean rebase is never pushed.** This is the one real difference from a merge, and
  the reason `AiRebasePlan` has **no `push` field at all**: a rebase rewrites the
  branch's commits, so the only push that fits is `--force-with-lease` over history the
  remote still holds, and the app never makes that call for the user. `git.aiRebaseRebased(Commit)`
  therefore says both facts — the rewrite is in the tree, on this computer, unpushed —
  and the prompt's step 5 forbids the session from pushing. The menu's plain `rebase`
  keeps its own behaviour (`rebase()` pulls the upstream afterwards); the AI path does
  not pull and does not push.
- **A stopped rebase is left mid-rebase, and the handoff is by session id.** Exactly
  the merge's rule: `createAgentHandoffSession` / `sendAgentHandoffPrompt`
  (`lib/ai-merge-session.ts`, one implementation for both verbs — the merge keeps
  `createAiMergeSession` / `sendAiMergePrompt` as names for them) create the session
  with `type: "ensure_session"` and `toolNames: PRESET_FULL`, open it, and send the
  prompt to that id. A session that cannot start, and a prompt the server refuses, each
  raise `git.aiRebaseSessionFailed`, which names the mid-rebase state left behind. The
  app never runs `git rebase --abort`, a `reset --hard`, or a discard.
- **Remote rows are first-class,** as with AI Merge: a remote row rebases onto
  `refs/remotes/origin/feature` (the row's `fullRef`), never a short name git's DWIM
  would invent as a local branch — which is why the plain `rebase` row is disabled for a
  remote row and this one is not.
- **The prompt is a contract, not a sentence** (`git.aiRebasePrompt`, in all three
  locale packs): read the state (`git status --short`, `git diff --diff-filter=U`,
  `git log --oneline -1 REBASE_HEAD`, and `head-name`/`msgnum`/`end` under
  `.git/rebase-merge/` so the reader knows how many commits are left), resolve all three
  sides (never one side wholesale, never a surviving conflict marker), verify at the
  level, then `git add` + `git rebase --continue` and **repeat to the end of the
  sequence** — a rebase is a loop, so one `--continue` is not the whole job; no
  `--no-verify`, and no `--skip` for a commit not provably already in the target.
  `git rebase --abort` and the push appear only as the things the reader must never do.
- **The notice distinguishes "nothing to do" from a rewrite.** git exits 0 for a branch
  that is already based on the target and says "up to date"; `isRebaseUpToDate` reads
  that, so the app says "{current} is already based on {branch}" instead of claiming it
  replayed commits, and `headShortHash()` (never git's own stdout) supplies the new HEAD
  for the real rebase.
- **Tests.** The words are covered by the gates every Git message passes: `lib/i18n/registry.test.mjs`
  (all three packs carry the same key set), `lib/i18n/usage.test.mjs` (every
  `t("git.aiRebase…")` call site resolves and supplies each placeholder),
  `lib/git/operation-labels.test.mjs` (every mutating command in `MUTATION_SCOPES`
  names itself, in all three locales, with the same placeholders — so
  `rebaseBranchForAgent` cannot ship with English-only words). The row and the chain up
  sit inside the slices `components/git/branch/BranchSidebar.ai-merge.test.mjs` reads, so
  the menu's shape and the merge's rules are pinned around it.
  **The rebase's own git half has no dedicated suite yet** —
  `lib/git/tests/git-service-ai-merge.test.ts` (real repository: every refusal with the
  working tree, index and refs unchanged) is the model for one, and writing it is the
  follow-up this change deliberately left open. The pair's git half has one now
  (`lib/git/tests/git-service-checkout-rebase.test.ts`, and `lib/ai-rebase.test.mjs` for
  the plan): it is the same shape, and the model for filling this gap.

### Checkout and rebase onto the current branch (`git.branchCheckoutAndRebase`) — a pair, run where the branch is

- **Where it lives.** Two rows of the branch menu, side by side under
  `AI Rebase the current branch onto it`: the plain **Checkout and rebase onto the
  current branch** (`checkoutAndRebase`) and **AI Checkout and rebase onto the current
  branch** (`checkoutAndRebaseBranchForAgent`, scope `all`, running row
  `git.op.checkoutAndRebaseBranchForAgent`). Both press the same pair — check the row's
  branch out, then rebase **it** onto the branch the checkout stood on at the press — and
  differ only in what happens when git stops: the plain row reports in the foot row, the
  AI row hands the mid-rebase checkout to a session. The AI row rides the existing
  rebase channel (`onAiRebase` → `GitPanel` → `handleAiRebase`), so no second session
  path exists.
- **The base is read before the checkout moves, and the caller cannot supply it.** The
  row shipped as a no-op once: it passed `onto: "HEAD"`, and `git rebase HEAD` ran
  **after** `git checkout B`, when `HEAD` *was* `B`. git answered "Current branch B is up
  to date.", the command reported success, and the reader was left on a branch that had
  been checked out and never rebased. `runCheckoutAndRebase`
  (`lib/git/git-service.ts`) reads `branch --show-current` first; `HEAD` and an empty
  string mean "the branch at the press", and `commands.ts` no longer forwards the
  caller's `onto` to git at all (it stays the running row's words). The base and the
  branch clicked are both verified as `refs/heads/<name>^{object}`: a tag, a detached
  HEAD and a remote-tracking ref all resolve to a commit, and none of them has a branch
  for `git rebase` to move — which is why both rows are disabled for a remote row.
- **No upstream pull for this pair.** `rebase()` (the menu's plain
  `Rebase the current branch onto it`) pulls the rebased branch's upstream afterwards,
  which is the news for the branch you are standing on. Here `git pull` would merge the
  branch's upstream — the **pre-rebase** commits the remote still holds — straight back
  in, and the merge commit would undo the replay the row asked for. `runRebase` is the
  shared half, with `pullUpstream` the switch: `true` for the plain rebase, `false` for
  the pair and for `rebaseWithAgentHandoff`.
- **A worktree branch is rebased in its worktree, and the session opens there** — the
  half that makes the AI row worth having. A branch checked out in a linked worktree
  cannot be checked out a second time (`git checkout` refuses with "already checked out
  at …"), and it does not need to be: it is already the current branch **there**. So
  `checkoutOwningBranch` resolves the branch through
  `readWorktreeBranchCheckouts(worktree list --porcelain)` (the one reading every other
  caller uses — it sees the branch a stopped rebase hides under a detached HEAD), builds
  a `GitService` for that checkout (`workTreeRoot` = its folder, `gitDir` = its own
  `--absolute-git-dir`, where its `rebase-merge` lives, `commonDir` shared), and skips
  the checkout. The pre-flight (merge / rebase / cherry-pick in progress, tracked
  changes) is then run **in that checkout**: a sequence stopped in a worktree is
  invisible from the panel's checkout, and it is somebody else's state. The outcome
  carries the folder (`cwd`) and `inLinkedWorktree`, the command emits
  `emitGitStateChanged(worktree, "all")` so that checkout's panels redraw, and
  `handleAiRebase` builds the plan for `outcome.cwd ?? cwd` — the session is **created in
  the worktree**, so it opens on the right project and the right branch. A session opened
  in the folder the row was pressed in would be handed a rebase its own checkout is not
  in.
- **The plan is the rebase's, unchanged in shape.** Every sentence reads "rebased
  {current} onto {branch}", so the row hands the plan its **base** as the display ref
  (`outcome.targetBranch`), not the row it was pressed on — the clicked row is the branch
  that *moved*, and naming it would print the pair backwards. When
  `outcome.inLinkedWorktree` is set, `planAiRebase` (`lib/ai-rebase.ts`) answers with
  `git.aiRebaseConflictsWorktree` (the folder named), appends `git.aiRebasePromptWorktree`
  to the prompt (`git -C {cwd}`, the state under `.git/worktrees/…`, leave the other
  checkouts alone), and the shell says `git.aiRebaseStartedWorktree`. L2 Significant, the
  no-push rule, and the refusal vocabulary are the AI Rebase's, unchanged.
- **The plain row's failure names the state it leaves.** A stopped rebase with no session
  to hand it to is reported as what it is: `{B} is checked out and left mid-rebase onto
  {A}` plus git's own words. A refusal that ran no git at all leaves the checkout where it
  was, and says so.
- **Tests.** `lib/git/tests/git-service-checkout-rebase.test.ts` (real repositories) is
  the pair's suite: the regression itself (`main` becomes an ancestor of the checked-out
  branch — the old `git rebase HEAD` left it outside, and the test is verified to see the
  difference), no upstream pull with a real `origin`, every refusal with the refs, the
  index and the reader's own edits untouched, a worktree branch rebased in its own
  checkout with `cwd`/`inLinkedWorktree` named, a worktree's conflicted rebase handed over
  mid-rebase (`rebase-merge/head-name` says which branch, in which checkout), and a
  reader's own rebase in a worktree refused and left untouched. `lib/ai-rebase.test.mjs`
  covers the plan (which answers earn a session, the folder in the notice and the prompt,
  the pair's sentence direction), and
  `components/git/branch/BranchSidebar.ai-merge.test.mjs` pins both rows, the command
  shapes, and the cwd handoff in `AppShell`.
