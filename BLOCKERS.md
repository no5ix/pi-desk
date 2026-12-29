# BLOCKERS — plugin dual-instance architecture (wt/plugin-both-side)

- **Real Seatbelt plugin invocation verification is blocked by the environment.** `sessionSandboxActive()` is false: the shell has no trusted `PI_DESK_CHILD_LAUNCH_TOKEN`, and no Pi runtime is running. The test process is also already nested in Seatbelt; `lib/sandbox/session-executor.test.mjs` skips with `macOS refused nested sandbox-exec from this already sandboxed test process`. A normal unsandboxed terminal or a trusted runtime launcher is required to verify direct ctx_execute/ctx_batch/bg_run execution inside the actual per-session executor. Do not claim this OS-level criterion is verified from metadata or host-only tests.

## Recovery verification limitation

- The final focused run passed 260 of 264 tests. Four OS-level tests were skipped: the macOS Seatbelt proof and three executor tests because this process is already sandboxed and nested sandbox-exec is refused.
- Required manual verification: use a normal unsandboxed terminal with a trusted PI_DESK_CHILD_LAUNCH_TOKEN and a running Pi runtime. Start npm run dev, invoke ctx_execute, ctx_batch, and bg_run in one session, then verify task list, logs, stop, rerun, and the /bg-tasks interactive UI. The in-process dual-instance harness is not OS-level Seatbelt verification.

---

# (Inherited) BLOCKERS — mission: whole-project optimization (wt/optimization-whole-project)

No unresolved mission blockers at start. (Worktree had no node_modules; installing with `npm run ci:safe`.) Content below inherited from other tasks.

---

# (Inherited) BLOCKERS — merged: `wt/dt1-left-right-independent` into `test-merge/test-merge-pi-desk-main`

- **Two checks were already red at the target, and stay red.** Both are measured, not assumed:
  `hooks/usePopTransition.test.mjs` → "the popups route through the hook, and keep their node only
  while closing" fails on `ChatInput.tsx holds its popup for the exit` (the file contains no
  `usePopTransition(` at `eabe911f`, `10d2a3a9`, `ce496cff` or the merged tree — the composer's
  popups were never migrated to the hook), and `e2e/git-panel.mjs` fails at `:199`,
  `desktop: the picked file shows its diff`, identically at `10d2a3a9` in a detached worktree built
  and run the same way (the spec bundles `components/GitPanel.tsx` through
  `e2e/git-panel.fixture.jsx`; this merge changes no Git component). Neither side of this merge
  touched either file. What would close them: the composer migration the hook's test asks for; and
  for the Git spec, a fixture run that opens a commit's file row and reports the `.file-diff-line`
  count it drew, since the fixture answers the panel's own commands.
- **The panel's reload round trip is measured in Node and in Chromium at a desktop width, not on a
  phone or in the desktop shell.** `lib/panel-workspace.test.mjs` covers the record's parser, caps
  and active-tab rule; `e2e/mobile-panel-expand.mjs` and `e2e/popover-menu-layer.mjs` drive the
  panel and its menu in real Chromium; `e2e/popover-menu-layer.mjs`'s pass covers the resolved
  rows' click targets. What is **not** measured in a browser: a reload that restores a record with
  word wrap and a scroll position (`FileViewer`'s report is asserted at source level, and the
  `pagehide` flush has no harness), a restored folder refused by `/api/cwd/validate` (the probe and
  its notice are source-level assertions), and the Tauri window's own reload.
- **The full unit suite was not run on the merged tree.** Level 1 — Routine. The focused run is
  78 files / 515 tests (514 pass, 1 pre-existing fail), and it includes every suite that reads the
  files this merge rewrote (`AppShell.tsx`, `ChatWindow.tsx`, `FileViewer.tsx`, `CodeEditor.tsx`,
  `useDesktopWorkspaceTabs.ts`, `app-prefs.ts`, `lib/i18n/locale-plugins.ts`) plus
  `components/fork-extractions.test.mjs`, the upstream-movement sentinel. The other 41 `test:e2e`
  specs (chat, sidebar, MCP, relay, offline) were not run: the change surface is the panel, the
  header, and the composer's older-history loader.

---

# BLOCKERS — merged: `wt/hp2-open-file-header` into `test-merge/test-merge-pi-desk-main`

- **The language menu can list an app-grammar language only once it has been registered
  (open, observed by reading, not measured).** The merged `CodeEditor.tsx` builds the menu
  from `monaco.languages.getLanguages()` after importing Monaco's full basic-languages set
  (the incoming's rule), while the target's app grammars — `json`, `diff`, `makefile`,
  `erlang`, `groovy`, `vim` — are registered by `registerAppGrammarForLanguage` the first
  time a file of that language is opened. So on a fresh page the menu can
  omit `json` — the app’s grammar is not registered yet — and after one `.json` file
  has been opened it offers it. Neither parent shipped this combination. What would close it: an
  `e2e/editor-document.mjs` row that opens a `package.json` and asserts its language is in
  the menu, then a registration pass over `appGrammarIds` at menu open if it fails.
- **The incoming's open items carry, unchanged.** The browser's DOM-level "reopen lands
  where I left off" (the store's contract is measured, the DOM round trip is not green in
  the fixture), and the Tauri open/save panels, which no web harness in this checkout can
  drive. Both are written in the incoming's section below.
- **The full unit suite was not run on the merged tree.** Level 1. The incoming's last full
  run — 6 176 tests, 6 136 pass, 37 fail — matched a fresh baseline at `3530c3d0` name for
  name; the merged tree adds no new failure to the focused surface, and the one browser
  failure the merge did find (`e2e/markdown-editor-ink.mjs`) is fixed and green.
- **The merged tree's `e2e` surface beyond the editor is unmeasured.** The four specs that
  drive `CodeEditor`/`FileViewer`/`TabBar` ran; the other 44 in `test:e2e` cover chat,
  sidebar, MCP, relay and offline, which this merge does not touch.

---
# BLOCKERS — Settings › Editor, all of Monaco (`wt-monaco-conf-expose`)

No open blocker. The acceptance criteria in `PLAN.md` are implemented and verified
(`PROGRESS.md`), the unit suites and typecheck pass, and the browser measurement runs
inside `npm run test:e2e`.

## Accepted limits, printed here (not open work)

- **The branch's starting tree is not green: 37 tests fail at `a8b6ca6f`.** Measured in a
  clean worktree (`../wt-monaco-baseline`, `npm ci`, `npm test` → 6 389 pass / 37 fail /
  14 skipped, exit 1). They are the composer family (`components/ChatInput.*`,
  `ModelSelector`, `MobilePwaLayout`, `SideChatIcon`, `CostRouting.wiring`,
  `SessionSidebar.project-row`, `hooks/usePopTransition`,
  `lib/composer-panel-placement`), one `lib/next-config` port/distDir test and the
  `scripts/ui-menu-consistency` inventory — source-shape guards over files this task does
  not touch. My tree was compared to that set by name: 9 additions, all mine, all fixed,
  none of the 37 traded away. Not fixed here because they are not this feature's and
  fixing them blind would mean rewriting the composer's guards.
- **A suite piped into `tail` reports `tail`'s exit code.** The first "full suite exit 0"
  in `PROGRESS.md` is withdrawn for that reason; the entry says so.
- **A headless browser does not deliver the letter of a modifier chord.** Control and Alt
  keydowns arrive, the `K` does not, and `mod+shift+o` is Chrome's bookmark manager.
  `e2e/editor-settings.mjs` therefore measures the bound chord through Monaco's own
  keybinding service, using the key code a real keydown of that letter reported, and the
  file's checks say so. What is *not* covered by a browser is Chromium's own delivery of
  exotic chords; the resolver, the command service and the editor are covered.
- **The platform the harness runs on is a Mac reporting as Linux.** Monaco's
  `platform.OS` comes from `navigator.userAgent`, so the e2e pins the UA per page and
  asserts both mappings of `mod` (`ctrl` on the Linux page, `meta` on the Mac page)
  instead of trusting the machine. A real macOS/Windows desktop is not driven here.
- **A page hosting Monaco reports `Uncaught [object Event]`.** Pre-existing: measured
  against the pre-task `CodeEditor` in the same harness, at the same Monaco line, with
  none of this feature loaded. The e2e tolerates exactly that signature and fails on
  anything new; upstream Monaco's `Emitter.unexpectedErrorHandler` is where it comes from.
- **One watcher test can wedge the runner under load.** `app/api/files/watch-all-route.test.mjs`
  ("a change names the file that moved, and a sibling's change names nothing") timed out at
  8 004 ms in a full-suite run that had an unrelated dev server loading the machine, and the
  runner never advanced past that file — 33 minutes, no lint. Alone it passes 3 / 3, and the
  suite finishes in under 2 minutes on an idle machine. Not this feature's code
  (`lib/file-watch-registry.ts`); reported here so the next reader does not re-investigate it.
- **One more test fails in a loaded full-suite run than in a clean one.**
  `lib/background-tasks/integration.test.mjs` ("a conversation with background tasks is
  announced once, when it ends — never when a task does") failed once in the 6 496-test run
  and passes **4 / 4 standalone, three times over**. Timers at the pi-package integration
  seam, in the class this branch already records (`PROGRESS.md`, the wedge above); no file
  in this diff touches background tasks. Not investigated further.
- **The catalog is 249 rows of a 283-option documented surface.** The 34 others are
  entries in `EDITOR_OPTION_EXCLUSIONS` (an app-owned option, a diagnostic, an internal,
  a duplicate of a row), each with its reason, and the test fails when a Monaco bump adds
  an id nobody has judged.

---

# Inherited blockers (previous task, superseded)

# BLOCKERS — merged: `wt/fix-md-list` into `test-merge/test-merge-pi-desk-main`
No blocker opened by this merge. `git merge --no-ff` found no conflict; the merged delta equals the
source's delta line for line; and every check Level 1 asks for ran and passed on the merged tree
(`PROGRESS.md`, the section above): `check:deps`, `tsc --noEmit`, `npm run lint` (0 errors, 71 warnings
— the recorded count), 669 focused tests, `e2e/markdown-commands.mjs` over real Monaco, and a red/green
measurement of the reported gesture in real Chromium.

## Accepted limit, printed here (not open work)
- **The bottom-up scenario lives in a scratch harness, not in the committed suite.** The behaviour is
  pinned in the tree by two structural expectations in `components/MarkdownEditorIntegration.test.mjs`
  and measured here by `test-results/md-list-bu.mjs`, which is gitignored. The browser scenario for the
  cursor factory belongs in `e2e/markdown-commands.fixture.jsx` beside the list-key scenarios, in a
  change of its own — not smuggled into a merge commit. Adding it is the first move of the next
  Markdown task, and the scratch harness shows the shape: a real upward mouse drag, the toolbar's
  *Bulleted list*, the selection read back through `__range()`.

## Inherited, and deliberately not closed
- **The full-suite tail**, unchanged from the parents: `PROGRESS.md` at `3530c3d0` records 19 tail
  files, 259 tests, 40 fail (composer and source-shape guards, `lib/server-memory`,
  `lib/rpc-manager-idle-timeout`, `lib/next-config`, `lib/mcp-host`), and the recorded `npm test` on
  `wt/fix-md-all-in-one` records 38 failures in the same families. Those numbers are **stale by SHA** —
  the target has advanced since — so they are context, not a gate. Level 1 does not re-run the full
  suite, and this merge touches no composer, sidebar, session, relay, scheduled, file panel, Git,
  desktop or Tauri file.
- **`AGENTS.md`'s file lists under-name the surface** (open, doc only), recorded at the previous merge:
  `lib/editor/app-grammars.ts`, `lib/editor/language.ts` and `lib/source-highlight-window.ts` are not
  listed in its `fork-editor-theme` / `editors-and-search` entries. This merge adds no new file, so it
  leaves that entry exactly as inherited.
- **11 upstream Markdown cases stay "not representable"** (`zola` slugify mode, `toc.omittedFromToc`) —
  printed by `node scripts/markdown-compat-report.mjs`, and the same 11 counted as skipped in the 669.

# BLOCKERS — merged: `wt/hp1-cmp-highlight` into `test-merge/test-merge-pi-desk-main`
No blocker opened by this merge. `git merge --no-ff` found no conflict; the merged delta equals the
source's delta line for line; and every check Level 1 asks for ran and passed on the merged tree
(`PROGRESS.md`, the section above): `check:deps`, `tsc --noEmit`, `npm run lint` (0 errors, 71
warnings — the recorded count), 394 focused tests, the generated-theme regeneration, and three browser
E2E at exit 0.

## Accepted limit, printed by the tests (not open work)
- **Six languages stay flat in the Edit panel.** `zig`, `nix`, `haskell`, `ocaml`, `latex` and `m` are
  coloured by the read route's Prism set while Monaco has no tokenizer and the app has written none, so
  `Edit` keeps them in the document's ink while `Source` is bright. The gap is named in
  `components/CodeEditor.tsx` and in `lib/editor/language.ts`, and the grammar test keeps it from
  growing silently: every id the map names must be tokenized by Monaco or by `app-grammars.ts`, and
  `plaintext` is the only id allowed none. Writing those six grammars is a feature of its own.
- **Colour stops at 4 000 lines in the Source view.** The window is a measurement (109 ms at 1 000
  lines, 195 at 3 000, 418 at 6 000 in the element build, before the DOM), and the pane says so in one
  row. Not a defect, and the fix is not a bigger number.

## Inherited, and deliberately not closed
- **The full-suite tail.** Recorded on the parents as pre-existing: `PROGRESS.md` at `3530c3d0` — 19
  tail files, 259 tests, 40 fail (composer and source-shape guards, `lib/server-memory`,
  `lib/rpc-manager-idle-timeout`, `lib/next-config`, `lib/mcp-host`); the source branch's own recorded
  `npm test` — 6 414 tests, 38 fail in the same families (`BLOCKERS.md:696`, `:708`). Those numbers are
  **stale by SHA** — the target has advanced twice since — so they are context, not a gate. Level 1 does
  not re-run the full suite, and this merge touches no composer, sidebar, session, relay, scheduled,
  desktop or Tauri file.
- **`AGENTS.md`'s theme/panel entry now under-names the surface (open, doc only).** The merge adds
  `lib/editor/app-grammars.ts`, `lib/editor/language.ts` and `lib/source-highlight-window.ts`, and the
  `fork-editor-theme` / `editors-and-search` entries in `AGENTS.md` do not list them. Deliberately not
  edited inside the merge commit (`DECISIONS.md`, the section above: `next dev` rewrites that file, and
  a hand edit in a merge commit is how a generated block ends up in a merge diff). Next task that
  touches the file panel should extend those two file lists.
# BLOCKERS — merged: `wt/fix-md-all-in-one` into `test-merge/test-merge-pi-desk-main`
No blocker opened by this merge. `git merge --no-ff` found no conflict, and every check that Level 1
asks for ran and passed on the merged tree (`PROGRESS.md`, the section above).
## Inherited, and deliberately not closed
- **`zola` slugify mode and `toc.omittedFromToc`** — 11 upstream cases this app cannot score. Both are
  printed as "not representable" by `node scripts/markdown-compat-report.mjs`, so the parity number
  cannot hide them. Details and the reason each is a feature of its own: `BLOCKERS.md:678`.
- **The full-suite tail** — 36 composer/sidebar source-shape guards plus the `lib/next-config`
  port-scoped `distDir` case, recorded as pre-existing on **both** parents (`PROGRESS.md` at
  `3530c3d0`: 19 tail files, 259 tests, 40 fail; the source branch's `npm test`: 6 414 tests, 38 fail,
  classified at `BLOCKERS.md:696`). Level 1 does not re-run the full suite, so this merge did not
  re-measure them; the merged tree's markdown suites, callers, guards, typecheck and lint are green.

---

# BLOCKERS — the file editor task (`wt/hp2-open-file-header`)

- **The header's "reopen lands where I left off" is not green in the browser fixture (open).**
  The store contract is measured and passes: leaving a document writes its place under the
  document's key, that place is a line far down the file (118, with the caret at 120), and
  handing that stored state to a fresh editor in the page puts the editor on that line. What
  is not green is the *automatic* leg: after the fixture's Close → Reopen, the reopened
  editor paints the top of the file while the store holds the right place. Measured so far:
  the widget's layout at the moment of restore is the variable (a scroll applied to a layout
  that is not final is clamped, and Monaco keeps the caret visible inside the smaller
  viewport), the write side was fixed to record the place **as the reader moves** and on
  blur, and the restore is applied immediately and again on the settled frame, guarded so a
  dependency change cannot cancel the only queued restore. `e2e/editor-document.mjs`
  therefore asserts the store leg and says in a comment what it does not measure. Next look:
  the app's own panel, which keeps its geometry across a tab switch — the case the fixture
  cannot build — and Monaco's `restoreViewState` behaviour on a document with wrapped rows.
- **Desktop-only paths are not exercisable in the web harness (recorded, not open).** The
  native **open** panel, the native **Save As** panel, and the path grant through
  `/api/desktop/open-path` are Tauri. They are pinned at the source seam
  (`components/AppShell.untitled-save.test.mjs`: the in-place tab conversion, no
  close-and-reopen, the grant before the write) and the browser half is tested
  (`lib/browser-file-open.test.mjs`). The caret, undo stack and buffer surviving a real native
  Save As is asserted by construction, not by a run: this checkout cannot open a Tauri
  window.
- **`e2e/file-editor.mjs` stays out of `npm run test:e2e` (inherited).** Its completion
  assertion has never passed in the bundle (see the diagnosis at the top of that file). The
  editor's browser coverage this task adds is `e2e/editor-document.mjs`, which is registered
  in `test:e2e`.

---


# BLOCKERS — merged: `wt/vsc-jb-compare-find-split` into `fix/agent-stream-readiness-liveness`

- **The incoming branch's browser e2e is not measured by this merge (open).**
  `e2e/workspace-search-reveal.mjs`, `e2e/sidebar-project-report.mjs` and the
  `checkPanelTerminalTabLoop` step the incoming added inside `e2e/run.mjs` were not run here:
  the incoming's own notes record the dev-mode suite aborting **before** the panel section on
  its branch (`e2e/run.mjs:419`, the `test/E2E Model` label, count 0 — reproduced with the
  branch's own files stashed, so it predates the fix), and `E2E_SERVER_MODE=start` needs a
  production build, which is a Level 3 cost. What *is* verified here is the same behaviour at
  the unit seam: the panel's tab-kind gate, the reveal-at-line contract, the search route, and
  the project-report render (`components/AppShell.panel-body-kinds.test.mjs`,
  `components/workspace-search.test.mjs`, `app/api/files/search/route.test.mjs`,
  `components/SessionSidebar.projects-report.test.mjs`). CI runs the suite; the panel section
  is where to look first if it is still red.
- **An outside actor aborted the first merge in this checkout (resolved, recorded 2026-11-29).**
  The merge reached the conflict state and, mid-resolution, `git reflog` recorded
  `40fce743 HEAD@{0}: reset: moving to HEAD` — the markers disappeared and the conflicted files
  returned to `HEAD`. VS Code's Git SCM is open on this working tree, and its *Abort Merge*
  command is exactly this reset. Nothing of the merge survived that first pass; the second pass
  resolved the same 9 hunks and staged each file as it was resolved. What it costs: a merge
  driven in this checkout must stage files as it goes, and check `git status` before committing.
- **The incoming's uncommitted files in its own worktree are not part of this merge (not a
  defect).** `wt-vsc-jb-compare-find-split` carries an uncommitted `package-lock.json` and
  `tsconfig.json`. A merge takes commits, not a checkout's working tree, so they stay where
  they are; `npm ci` comparability for this merge is the **committed** lockfile, which did not
  move.

## Carried from the sections below, unchanged by this merge

- The desktop halves of the native panels are still not exercised in a Tauri runtime, and the
  web `Open File` path stays desktop-only by construction.
- The dev-mode E2E suite's `test/E2E Model` assertion (the bullet above) and the
  provider-credential / launcher-path test families the notes describe stay open.

---

# BLOCKERS — `wt/aimerge-openfilefolder`

## Desktop-only behaviour is not exercised in a Tauri runtime (open)

The native open-file / save-file panels, the token-gated `/api/desktop/open-path`
authorization, and the desktop's in-place project switch are implemented on the existing
`desktopNative` bridge and reviewed against it, but this session has no desktop app to click
them in. What is verified here is the web flow, the shared code path, and the route tests.
Needed before claiming the desktop half by experience: run the Tauri app and drive the `+`
menu, the temp-file save, Open File outside a project, and the project row.

## Web browsers cannot give a path to `Open File` (accepted, not a defect)
**Superseded.** The web's `Open File` now opens the app's own file window
(`DirectoryPicker` `mode="file"`, `/api/cwd/browse?files=1`), which reads the server's
disk and answers with a path; the tab is a normal file tab that reads and auto-saves
there. The device-sheet flow below no longer answers for the row (see DECISIONS.md).

`<input type=file>` gives a `File`, not a filesystem path, and the File System Access API
writes only through a handle the user picked. So `Open File` is desktop-only by construction
and disabled on web, and a web temp-file save in Safari/Firefox is a download. Pinned by
`components/AppShell.open-anything.test.mjs` so the row cannot silently become clickable again.
- **No open blocker for the terminal-tab render loop (2026-11-29, later).** Reproduced at
  `9681fdc0` in a real browser (6 `Maximum update depth exceeded` warnings on a load that
  restores a terminal tab), fixed, and measured at 0 in the fixed tree. The suite's
  pre-existing failures are listed below and are unrelated to the files this fix touched.
- **The dev E2E suite on this branch aborts before the panel checks (2026-11-29, later).**
  `E2E_SERVER_MODE=dev node e2e/run.mjs` stops at `e2e/run.mjs:419` (`test/E2E Model` label,
  count 0, expected 1). With this fix's source files and the `run.mjs` wiring stashed, the same
  suite in the same worktree stops at `run.mjs:418` — the same assertion, one line earlier from
  the added import — and clearing the shell's provider environment (`ANTHROPIC_*`, `PI_*`) does
  not change it. So it is pre-existing on the branch, not this fix, and `E2E_SERVER_MODE=start`
  needs a production build to compare with CI. Consequence: the suite's panel section,
  including the new `e2e/panel-terminal-tab-loop.mjs` in-suite, has not been measured end to
  end; the new check was measured on its own against a dev server (fails at `9681fdc0`, passes
  here). No external decision is needed for this task's acceptance criteria.

# BLOCKERS — `wt/vsc-jb-compare-find-split` (this task, 2026-11-29)

No open blocker. The list below this line belongs to earlier merged tasks.

- **Two delegate investigations failed / timed out** (an architecture map of the
  search infrastructure and of the editor tab layer): tasks `da0f9a28…`,
  `dff169a1…` exit 1; `d4e40485…`, `dc4eab88…` exit 143 after 1200 s.
  Alternative taken: read the code directly (`AppShell`, `FileExplorer`,
  `FileViewer`, `TabBar`, `CodeEditor`, `file-tab-state`, `workspace-state`,
  `file-index`, the compare route). Every integration point used here came from
  that reading. No external decision is needed.
- **The full unit suite fails 38 tests on the base commit.** Reproduced on a
  detached worktree of `c8468580` at `/tmp/wt-base-baseline` with the identical
  command, Node and lockfile. The branch's failing-title set is identical
  (composer / sidebar / port-scoping), so none of them belong to this work.
- **`e2e/editor-find.mjs` cannot run here.** It imports
  `lib/editor-find-layout.mjs` and `lib/editor-find-theme.mjs` (absent), reads
  `e2e/editor-find.fixture.jsx` (absent), and needs a vite bundle in
  `e2e/fixtures/node_modules` plus a Chromium download (unavailable). It measures
  `.find-widget` (Monaco's widget) while this task's widget is `.editor-find`.
  Left untouched as the user's draft; its static contract was rewritten as
  `components/workspace-search.test.mjs`, and the gap is recorded in
  `docs/agents/editors-and-search.md`.


---

# BLOCKERS

## A side-chat integration test fails only under the suite's concurrency (observation)

`lib/rpc-manager-side.integration.test.mjs` → "a side chat of a Read-only parent has no
shell" failed in the 5 642-test run at `--test-concurrency=4`, and passes when the file
runs alone (7/7). None of the files this branch changes (streams, `lib/fetch-timeout.ts`,
the panel reads, i18n, docs) is read by that test's subject. Recorded as an observation
for the next run, not as a blocker of this work; the baseline run at `6d17757c` did not
show it, so it is timing-sensitive rather than absent.

## 2026-11-28 — the reported thinking `HTTP 404` is not reproduced (open)

The report: clicking a thinking block in the chat sometimes shows `HTTP 404` in the
card. The card's text is `components/MessageView.tsx`'s `HTTP ${response.status}` from
the entry route, so the request went out with a session id and an entry id and the
route answered "no such entry".

What was measured, and what it showed:

- Every deferred thinking block of 60 session files was fetched through the real route
  with `?deferThinking=1`: **1582 blocks, 0 non-200**.
- A live run started through `POST /api/agent/new` (`type: "prompt"`, thinking high) and
  polled with `GET /api/sessions/[id]` + the entry route: all 200; the run finished
  before the polling path had thinking blocks to read, so the live window was not
  covered. A browser run that sends a prompt through the composer and clicks every
  thinking card (streaming, after the run, after a reload) reached **0 thinking cards**
  with the configured local model, so that path is not covered either.
- The client's invariant (`entryIds[i]` parallel to `messages[i]`, an unknown id is
  `""`, and the sliding window drops ids with their rows, `hooks/useAgentSession.ts`)
  holds in the code that owns it, and the route reads the live wrapper before the file
  (`lib/session-entry-read.ts`), so the not-yet-flushed session is already on the
  wrapper's side of that boundary.

What was done without the reproduction, and why it is defensible: a 404 is now retried
once after 400 ms — the flush of a brand-new session is the one window that explains a
404 against an entry the stream named — and a card that stays empty says
"Thinking content unavailable" in words. `e2e/thinking-deferred-404.mjs` pins all three
shapes. The code the user photographed is gone from that card; the cause is not proven.
The next step, if it comes back: a machine where it happens, with the card's
`sessionId`/`entryId` (the DevTools request line names both) and the session file open
beside it.

**2026-12-01 — the report came back ("`Thinking content unavailable` or `404`").** The
cause is still not reproduced, so the card was made to stop lying and to stop dying. A
404 (and any 5xx) is retried down a ladder — 400 ms, 1.6 s, 4 s — because a session being
flushed is not one fixed 400 ms; a card that never gets its text keeps the **preview the
block already carries** with one muted line naming the failure; and no thinking card ever
prints a status code, for a 404 **or** a 500 — the report quoted `404` again, so the
number is off the surface and lives in a `console.warn` with the read's full address
(session, entry, block). A reasoning-only reply's report is fetched too
(`ReasoningAnswerBlock`), where a text cut to its first 240 characters read as complete.
`e2e/thinking-deferred-404.mjs` is rewritten to the new promise (ladder, preview, words,
no code); its old "a 500 keeps its status" assertion is the behaviour the user
photographed, so it is retired, not re-pinned. The route's side of the boundary is
unchanged and still unproven.

**2026-12-02 — resolved: the cause is the row's entry id, not the entry.** The console
line the previous pass added is what found it — a card that failed asked for a **user**
entry. `entryIds` was shifted by one from `messages`, and the shift starts at the
composer's own prompt: the delivered copy of the optimistic prompt **replaces** the last
row, so that row's slot in `entryIds` already exists (the alignment effect handed one
over when the bubble rendered). The id went to `queueLiveEntryId(id, replaceLast)`, the
queue was empty, so it was pushed — and the next live append took the prompt's id for
the answer's row. Every live row after that is addressed by its neighbour: a deferred
thinking card asks the route for a user entry, the route answers 404 (correctly, for the
id it was given), the ladder runs out, and the card calls a complete reply's reasoning
unavailable while the session is still running. The 2026-11-28 measurement missed it
because it asked the route for ids the **file** named, and those are aligned; only the
live pairing shifted.

The fix is in the client (`hooks/useAgentSession.ts`): the id of a row that replaced the
list's last row goes into the array's tail slot (`replaceTrailingEntryId`), and only the
id of a row the page is about to append is queued.
`hooks/useAgentSession.live-entry-ids.test.mjs` drives the real handler, the real queue,
the real tail-slot rule and the real alignment effect through a run (optimistic bubble,
delivery that replaces it, the answer, a tool result, a steering message, an evicted
row); on the old code it fails at the first delivery with the shift printed —
`["", "e-user", "e-asst", "e-steer"]`. Fork and "Branch in new chat" read the same
shifted id, so those two actions silently branched at the wrong entry on live rows; the
same rule fixes them. The route side is unchanged — it was never wrong.

## 2026-11-28 — six e2e checks fail at the base commit (not this batch)

`git worktree add --detach /tmp/pi-wt-base bd7202b1`, this tree's `node_modules`
symlinked, then `node e2e/<name>.mjs` — each fails at `bd7202b1` with the same message
as in the working tree, so none is a regression of this batch:

| check | the assertion, at the base SHA |
|---|---|
| `e2e/composer-expand.mjs`, `e2e/composer-ios.mjs` | "the composer ships `flexDirection: compact ? "column" : "row",`; the fixture must mirror it" — the fixture mirrors a literal that left `ChatInput.tsx` |
| `e2e/scroll-to-bottom-disc.mjs` | "webkit dark: the disc reads what is behind it (over ink 37 vs over the page 31)" |
| `e2e/composer-outbox.mjs`, `e2e/composer-device-copies.mjs` | "Reasoning and tools are in the row at 12px: []" — the row has carried no such control since the `+` hub took them |
| `e2e/git-panel.mjs` | "phone: a finger gets 132×28 on `.right-panel-tab-strip .file-tab--git` (36 required)" |
| `e2e/thinking-latest.mjs` | "B took over: A closed itself and B is open" — `{"0":"0","1":"01","2":"0"}`, expected `{"0":"0","1":"00","2":"1"}` |

Three unit checks fail at `bd7202b1` by name and are left as they were:
"the bar opens from the toolbar's corner, and closes from its own"
(`components/FileViewer.toc.test.mjs`), "every composer menu goes through the helper"
and "a server render falls back to the plain anchoring"
(`lib/composer-panel-placement.test.mjs`).

`components/AppShell.git-panel.test.mjs` had the same kind of staleness and is fixed in
this batch: the assertion asked for `Tab \|\| null` where `AppShell.tsx` writes
`Tab \| null`, and for `aria-controls="git-panel"` in `AppShell.tsx` after the control
moved into the panel's tab strip — the region's own promise (`id="git-panel"
role="region"`) is now checked in `GitPanel.tsx`, where it is made. 12/12.

## The reported `ready_timeout` is not reproduced (open)

The report: `npm run dev` healthy, and

    [browser] Failed to send message: AgentEventConnectionError: Timed out starting the agent session. Please try again.

The defect class it matches is fixed and pinned (the 60 s readiness countdown
ignored the stream's heartbeats — `PROGRESS.md`, and
`lib/agent-event-connection.test.mjs`). What is **not** proven is that this was
that class in that moment, because the failure did not reproduce in this
environment:

- Chromium and WebKit, loopback and the Tailscale HTTPS origin the report used:
  type a prompt, send, `connected` arrives, the reply renders.
- The server's cold start answers `connected` in 30–70 ms, with the pressure valve
  run 1 s in and every 2 s after.
- `eventStreams.total` 1, `wrappers.starting: 0`, four live wrappers: no stuck
  start, no starved stream pool while measuring.

Ruled out by measurement, so nobody re-walks them: the events route's
`connected` encode path; a start blocked by MCP (`prepareForPrompt` runs at the
prompt, not at session start); the pressure valve evicting a wrapper mid-start
(`enforceIdleSessionCap(halve, graceMs: 0)` never produced a stream that closed
without `connected`); Safari's six-connection HTTP/1.1 pool (one agent stream, one
terminal stream, three shared streams at the Tailscale origin).

The smallest next step is the page, not the code: the next time the line appears,
`GET /api/agent/debug?session=<id>` (the Debug panel's connection row) says
`state`, `readyState`, `opens`, `retries`, `lastError`, and the notice itself now
carries the stream's own words — "the stream never opened", "stayed silent for 60s"
or "took more than 300s to start" — which separate a request that never left the
browser from a server that is slow, from a proxy that ate the stream.

## Resolved

- **`git rebase --continue` hung (60s timeout).** git opened Vim for the commit
  message. The executor now sets `GIT_EDITOR=true`,
  `GIT_SEQUENCE_EDITOR=true`, `GIT_MERGE_AUTOEDIT=no` (test:
  "rebase continue through a conflict").
- **A successful rebase reported failure on a local-only branch.**
  `GitService.rebase` always pulled; with no remote, `git pull` failed after the
  rebase had finished. The pull is conditional on an upstream.
- **The branch list threw in detached HEAD.** `git branch` prints
  `(HEAD detached at <sha>)`; the ref parser rejected it. Entries without a
  `refs/` refname are skipped.
- **Merge conflicts reported "Git exited with code 1".** git writes the
  CONFLICT text to stdout, so the failure message fell back to stdout.
- **`next build` and a fresh `next dev` from this shell.** Per AGENTS.md,
  `__NEXT_PRIVATE_ORIGIN` / `__NEXT_PRIVATE_STANDALONE_CONFIG` and
  `NODE_ENV=production` come from the Pi desktop app's environment; they are
  unset for every build/e2e run here.

## The completion popup is not proven in a browser (open)

`e2e/file-editor.mjs` mounts Monaco the way the app does and measures it: the
file painted in the panel's box, the Ayu Monokai ink, the auto-save writing the
buffer against the read's `mtime`, Cmd/Ctrl+S answering at once, Tab accepting a
completion, no sideways page scroll, at four widths and both themes. Every
assertion passes except one:

    desktop: typing a prefix opens the completion list

No `.suggest-widget` exists in the page after the prefix is typed and
`Control+Space` is pressed.

**An earlier reading of this blocker was wrong, and is recorded so it is not
repeated.** The probes reported a widget node classed
`editor-widget sw visible shows-details` and rows reading
`formatCommitTime / in this document`. That node is the **sticky-scroll** widget
(`sw`), and the rows were the editor's own `.view-lines` text. In Monaco 0.52.2
the suggest widget is classed `editor-widget suggest-widget`
(`suggestWidget.js:105`), so the harness's selector is right and no probe ever
showed the popup opening. The probes' provider log is the honest signal: only a
formatting participant was called — `provideCompletionItems` was never reached.

Ruled out, each by inspection of the installed Monaco (0.52.2) and of the built
harness bundle:

- the selector: `.suggest-widget` is the class Monaco adds;
- two Monacos in the bundle: `editor.widget.suggestWidget` appears once, and
  `registerWordCompletion` is in the bundle (definition + call) — one instance,
  our provider registered on it for `"*"`;
- the trigger's own rules (`suggestModel.js`): `_onCursorChange` →
  `_doTriggerQuickSuggest` → `LineContext.shouldAutoTrigger` needs a word at the
  caret, the caret at the word's end, and a non-numeric word. Typing `format`
  satisfies all three, and `quickSuggestions: { other: true }` is on;
- the kind filter: the items are `CompletionItemKind.Text` and
  `suggest.showWords` is `true`, so `SuggestModel`'s disabled-kinds set does not
  drop them (this was a real defect and is fixed);
- the worker: `components/editor-worker.js` is reached through the literal
  `new URL("./editor-worker.js", import.meta.url)`, and the harness serves the
  whole output directory, so the chunk resolves. The file is `.js` because a
  worker asset is emitted as JavaScript: neither Turbopack (`next dev`) nor
  webpack maps a `.js` request onto a `.ts` sibling, so a `.ts` source there is
  a "Module not found" build warning and an editor with no worker.

The next step, in the harness and not in the app: log from inside the provider in
`e2e/file-editor.fixture.jsx`, drive the manual command
(`editor.trigger("keyboard", "editor.action.triggerSuggest")`), and read
`_languageFeaturesService.completionProvider.has(model)` — the branch between
`_doTriggerQuickSuggest` and a provider call is `hasModel() && hasWidgetFocus()
&& completionProvider.has(model)`, and that last term is the one no probe has
looked at.

Consequence, stated plainly: the completion *logic* is tested
(`lib/editor/word-completions.test.mjs`, 9 tests) and its wiring is asserted at
the source level (`components/FileViewer.editor.test.mjs`, which pins
`wordBasedSuggestions: "off"`, `showWords: true`, `CompletionItemKind.Text`, the
provider for `"*"`, `tabCompletion: "on"`). That the popup appears in the app's
own build is not shown. `e2e/file-editor.mjs` is not in `npm run test:e2e` until
it passes; the file says so at the top.

## The composer's source-shape guards (pre-existing, listed so they are not mistaken for this batch's)

37 unit tests fail at this branch's HEAD and the same 37 with the fifth batch
applied (5121/39 → 5131/37 at HEAD/work). They are guards over `ChatInput.tsx`
and friends, and they broke when the composer's model, reasoning, tools and
session-automation controls moved into the `+`'s menu (`ComposerPlusMenu.tsx`)
and when the popups were routed through `usePopTransition`. `AgentsConfig.test.mjs`,
`SessionSidebar.file-search.test.mjs` and `FileViewer.editor.test.mjs` were
updated with the fifth batch because this batch's work moved under them; the rest
are the same one-line-of-source moves, unmade:

- `ChatInput.composer-row` (10), `ChatInput.automation` (2),
  `ChatInput.compaction` (2), `ChatInput.composer-expand` (3),
  `ChatInput.streaming-thinking` (2), `ChatInput.mobile-thinking-menu` (1),
  `ChatInput.test` (6), `CostRouting.wiring` (1) — the controls the guards look
  for are now in `ComposerPlusMenu.tsx` / `ComposerReasoningRows.tsx`;
- `ModelSelector` (1), `lib/composer-panel-placement` (2), `usePopTransition` (1),
  `SideChatIcon` (1), `MobilePwaLayout` (2), `SessionSidebar.project-row` (1),
  `SessionSidebar.test` (1), `useAgentSession` (1) — same family: a moved import,
  a renamed helper, a host element that changed.

The rule that applies to them is the one in DECISIONS.md: follow the behaviour to
the file that carries it, and keep the assertion able to fail.

## e2e probes red at HEAD, measured 2026-11-28 (bs3)

Measured by stashing the bs3 work and running the probes at `0b419910`: both are
red there, unchanged by the batch, and both are source/fixture drift, not the app.

- `e2e/composer-expand.mjs` — `the composer ships flexDirection: compact ?
  "column" : "row",; the fixture must mirror it` (line 90). The composer no longer
  writes that literal, so the probe's mirror check needs the shape the composer
  uses now.
- `e2e/option-controls.mjs` — the in-page script asserted at line 78 returns 1
  (`1 !== 0`). It walks the `AppSelect` / `AppCombobox` keyboard, geometry and
  row-gap rules, and the harness reports only the exit code, so the walk has to be
  bisected by hand (drop sections until it goes green) to name the rule.

- **The shared dev server compiles the whole tree, so any agent's half-written file
  blinds every measurement.** Twice during item 11 every page of
  `http://127.0.0.1:30141` came back blank — first an unfinished expression in
  `components/TopbarTip.tsx`, then `components/ProjectPicker.tsx:429`
  (`Expected '</', got '{'`). Both belong to the popup-transition pass, not to the Git
  view. `node_modules/.bin/tsc --noEmit` is the check that sees it before the browser
  does; run it before reading a blank page as a bug in something else.
- **`git checkout -- <file>` is only safe for a file that was clean before you
  touched it.** `components/ProjectPicker.tsx` was clean at `HEAD`, so it restored
  exactly; `components/ProjectContextMenu.tsx`, `ProjectViewMenu.tsx` and
  `ChatsSectionMenu.tsx` carried the phone pass's uncommitted `closing`/`popClass`
  lines, so those were reverted by hand, line by line, to keep that work.

## Memory release (branch `fix/memory-release`)

- **RSS is not the number to chase on its own.** With a 1 GB ceiling and a
  1024 MB budget, a measured browsing run took the heap from 71 MB to 268 MB and
  gave back **0 MB** of RSS after 45 s idle: V8 returns pages only when its heap
  is tight, so a ceiling far above the live set is a licence to keep them. The
  lever is the live set (caps, the valve, release on switch) plus a ceiling that
  is close to it; `--expose-gc` is the dev-only confirmation that the bytes are
  really unreachable.
- **`app/globals.css stays byte-identical to pi-web f130910a` fails on clean
  `pi-desk-main`** (reproduced in a detached worktree at HEAD). Not from this
  work; the CSS baseline needs `node scripts/upstream-css-baseline.mjs update`.
- **`e2e/git-panel.mjs` fails on the phone tier: the Git tab's touch plate is 132×28, the floor
  is 36** (`.right-panel-tab-strip .file-tab--git`, `panel` line 123 → `touchPlates` line 87).
  Reproduced in a detached worktree at `bd7202b1`, the branch tip before
  `fix/panel-connection-budget-streams` was merged: the tab strip's plate, not the merge. The
  strip's CSS is `app/native-theme.css`'s `.right-panel-tab-strip` / `.file-tab` block.
- **`e2e/offline-navigation.mjs` cannot reach its starved-refresh scenario on the merged
  connection model.** On the pre-merge tip `saturate` times out — 8 hog streams, and 12, never
  reach 4 open + 2 queued in 30 s, because the old page's own streams hold the six sockets. On
  the merged tree `saturate` succeeds and "a refresh with every connection taken cannot load
  the app" is false: the refresh loads. The spec asks the page to be simultaneously light
  enough for a second tab to open streams and heavy enough to starve its own navigation; with
  the app's page-wide news on one shared stream and one Git stream per repository, the scenario
  must be rebuilt on the new model. That is the production navigation policy
  (AGENTS.md's offline / unavailable rules, `public/sw.js`), so it stays open. The hog bump to
  12 was measured and reverted — it does not make the spec green.
- **`hooks/useAgentSession.test.mjs` → "keeps the compaction control reachable
  while a turn is auto-compacting" fails at HEAD** (ChatInput's source assert,
  reproduced in a detached worktree). Not from this work.
The rule that applies is DECISIONS.md's: follow the behaviour to the code that
carries it and keep the assertion able to fail — do not widen a tolerance to
silence either one.

## 2026-02-12 — Markdown All in One: what is deliberately not covered (limits, not open work)

- **A keyboard Ctrl+V is not a DOM paste in this Monaco.** The key resolves to
  Monaco's paste action, which reads the clipboard asynchronously and dispatches no
  `paste` event — measured in `e2e/markdown-commands.mjs`, where a real Meta+V
  reached Monaco and the Markdown listener logged nothing. Paste-as-link therefore
  fires for the pastes that do dispatch the event (context menu, middle click, the
  desktop Edit › Paste menu, a scripted paste). Covering the keystroke would mean
  binding `Cmd+V` and reading the clipboard from the command, i.e. a permission
  prompt on every paste; the reference extension uses the paste event for the same
  reason. Decision recorded in `DECISIONS.md`, behaviour in
  `docs/agents/fork-markdown-editing.md`.
- **No `zola` anchor mode** — upstream's slugifier needs a transliterating wasm
  module that is not in this tree.

## 2026-02-12 — `e2e/file-editor.mjs` cannot open the completion list here (pre-existing)

`desktop: typing a prefix opens the completion list` fails at `e2e/file-editor.mjs:224`
with `{"widgets":[],"contextViews":2,...}`: Monaco's suggest widget never produces a
`.suggest-widget` node after typing a prefix and `Control+Space`.

Reproduced **twice** in a detached worktree at `5f9bace19493e817acbd34afa02e13c6f8bd8ed7`
(the base of `wt/md-all-in-one`), and on this branch, identically. The provider the
scenario exercises is registered by `e2e/file-editor.fixture.jsx`, and the app's
completion provider is registered in `components/CodeEditor.tsx` — neither is changed
by the Markdown work, and the widget-gate added here only *reads* the editor's classes.

Not chased further: the failure predates this branch. A future pass should look at the
widget's render path (`.context-view` exists, the widget does not) — most likely the
Monaco build's async suggest/worker wiring in this harness, not the app's editor.
---
## History — earlier branches (inherited notes, not this task)

Kept for provenance. The sections above are this merge
(`wt/vsc-jb-compare-find-split` into `fix/agent-stream-readiness-liveness`),
`wt/vsc-jb-compare-find-split` (the diff layout, Select for Compare, split editors, Find and
Replace, workspace search) and `wt/aimerge-openfilefolder`; everything below was written by
the branches these were cut from and is labelled by them.

# BLOCKERS

## A side-chat integration test fails only under the suite's concurrency (observation)

`lib/rpc-manager-side.integration.test.mjs` → "a side chat of a Read-only parent has no
shell" failed in the 5 642-test run at `--test-concurrency=4`, and passes when the file
runs alone (7/7). None of the files this branch changes (streams, `lib/fetch-timeout.ts`,
the panel reads, i18n, docs) is read by that test's subject. Recorded as an observation
for the next run, not as a blocker of this work; the baseline run at `6d17757c` did not
show it, so it is timing-sensitive rather than absent.

## 2026-11-28 — the reported thinking `HTTP 404` is not reproduced (open)

The report: clicking a thinking block in the chat sometimes shows `HTTP 404` in the
card. The card's text is `components/MessageView.tsx`'s `HTTP ${response.status}` from
the entry route, so the request went out with a session id and an entry id and the
route answered "no such entry".

What was measured, and what it showed:

- Every deferred thinking block of 60 session files was fetched through the real route
  with `?deferThinking=1`: **1582 blocks, 0 non-200**.
- A live run started through `POST /api/agent/new` (`type: "prompt"`, thinking high) and
  polled with `GET /api/sessions/[id]` + the entry route: all 200; the run finished
  before the polling path had thinking blocks to read, so the live window was not
  covered. A browser run that sends a prompt through the composer and clicks every
  thinking card (streaming, after the run, after a reload) reached **0 thinking cards**
  with the configured local model, so that path is not covered either.
- The client's invariant (`entryIds[i]` parallel to `messages[i]`, an unknown id is
  `""`, and the sliding window drops ids with their rows, `hooks/useAgentSession.ts`)
  holds in the code that owns it, and the route reads the live wrapper before the file
  (`lib/session-entry-read.ts`), so the not-yet-flushed session is already on the
  wrapper's side of that boundary.

What was done without the reproduction, and why it is defensible: a 404 is now retried
once after 400 ms — the flush of a brand-new session is the one window that explains a
404 against an entry the stream named — and a card that stays empty says
"Thinking content unavailable" in words. `e2e/thinking-deferred-404.mjs` pins all three
shapes. The code the user photographed is gone from that card; the cause is not proven.
The next step, if it comes back: a machine where it happens, with the card's
`sessionId`/`entryId` (the DevTools request line names both) and the session file open
beside it.

**2026-12-02 — this copy is superseded by the section above, and the blocker is closed:**
the cause is the live row's entry id (a queue/tail-slot rule in `hooks/useAgentSession.ts`),
pinned by `hooks/useAgentSession.live-entry-ids.test.mjs`.

## 2026-11-28 — six e2e checks fail at the base commit (not this batch)

`git worktree add --detach /tmp/pi-wt-base bd7202b1`, this tree's `node_modules`
symlinked, then `node e2e/<name>.mjs` — each fails at `bd7202b1` with the same message
as in the working tree, so none is a regression of this batch:

| check | the assertion, at the base SHA |
|---|---|
| `e2e/composer-expand.mjs`, `e2e/composer-ios.mjs` | "the composer ships `flexDirection: compact ? "column" : "row",`; the fixture must mirror it" — the fixture mirrors a literal that left `ChatInput.tsx` |
| `e2e/scroll-to-bottom-disc.mjs` | "webkit dark: the disc reads what is behind it (over ink 37 vs over the page 31)" |
| `e2e/composer-outbox.mjs`, `e2e/composer-device-copies.mjs` | "Reasoning and tools are in the row at 12px: []" — the row has carried no such control since the `+` hub took them |
| `e2e/git-panel.mjs` | "phone: a finger gets 132×28 on `.right-panel-tab-strip .file-tab--git` (36 required)" |
| `e2e/thinking-latest.mjs` | "B took over: A closed itself and B is open" — `{"0":"0","1":"01","2":"0"}`, expected `{"0":"0","1":"00","2":"1"}` |

Three unit checks fail at `bd7202b1` by name and are left as they were:
"the bar opens from the toolbar's corner, and closes from its own"
(`components/FileViewer.toc.test.mjs`), "every composer menu goes through the helper"
and "a server render falls back to the plain anchoring"
(`lib/composer-panel-placement.test.mjs`).

`components/AppShell.git-panel.test.mjs` had the same kind of staleness and is fixed in
this batch: the assertion asked for `Tab \|\| null` where `AppShell.tsx` writes
`Tab \| null`, and for `aria-controls="git-panel"` in `AppShell.tsx` after the control
moved into the panel's tab strip — the region's own promise (`id="git-panel"
role="region"`) is now checked in `GitPanel.tsx`, where it is made. 12/12.

## The reported `ready_timeout` is not reproduced (open)

The report: `npm run dev` healthy, and

    [browser] Failed to send message: AgentEventConnectionError: Timed out starting the agent session. Please try again.

The defect class it matches is fixed and pinned (the 60 s readiness countdown
ignored the stream's heartbeats — `PROGRESS.md`, and
`lib/agent-event-connection.test.mjs`). What is **not** proven is that this was
that class in that moment, because the failure did not reproduce in this
environment:

- Chromium and WebKit, loopback and the Tailscale HTTPS origin the report used:
  type a prompt, send, `connected` arrives, the reply renders.
- The server's cold start answers `connected` in 30–70 ms, with the pressure valve
  run 1 s in and every 2 s after.
- `eventStreams.total` 1, `wrappers.starting: 0`, four live wrappers: no stuck
  start, no starved stream pool while measuring.

Ruled out by measurement, so nobody re-walks them: the events route's
`connected` encode path; a start blocked by MCP (`prepareForPrompt` runs at the
prompt, not at session start); the pressure valve evicting a wrapper mid-start
(`enforceIdleSessionCap(halve, graceMs: 0)` never produced a stream that closed
without `connected`); Safari's six-connection HTTP/1.1 pool (one agent stream, one
terminal stream, three shared streams at the Tailscale origin).

The smallest next step is the page, not the code: the next time the line appears,
`GET /api/agent/debug?session=<id>` (the Debug panel's connection row) says
`state`, `readyState`, `opens`, `retries`, `lastError`, and the notice itself now
carries the stream's own words — "the stream never opened", "stayed silent for 60s"
or "took more than 300s to start" — which separate a request that never left the
browser from a server that is slow, from a proxy that ate the stream.

## Resolved

- **`git rebase --continue` hung (60s timeout).** git opened Vim for the commit
  message. The executor now sets `GIT_EDITOR=true`,
  `GIT_SEQUENCE_EDITOR=true`, `GIT_MERGE_AUTOEDIT=no` (test:
  "rebase continue through a conflict").
- **A successful rebase reported failure on a local-only branch.**
  `GitService.rebase` always pulled; with no remote, `git pull` failed after the
  rebase had finished. The pull is conditional on an upstream.
- **The branch list threw in detached HEAD.** `git branch` prints
  `(HEAD detached at <sha>)`; the ref parser rejected it. Entries without a
  `refs/` refname are skipped.
- **Merge conflicts reported "Git exited with code 1".** git writes the
  CONFLICT text to stdout, so the failure message fell back to stdout.
- **`next build` and a fresh `next dev` from this shell.** Per AGENTS.md,
  `__NEXT_PRIVATE_ORIGIN` / `__NEXT_PRIVATE_STANDALONE_CONFIG` and
  `NODE_ENV=production` come from the Pi desktop app's environment; they are
  unset for every build/e2e run here.

## The completion popup is not proven in a browser (open)

`e2e/file-editor.mjs` mounts Monaco the way the app does and measures it: the
file painted in the panel's box, the Ayu Monokai ink, the auto-save writing the
buffer against the read's `mtime`, Cmd/Ctrl+S answering at once, Tab accepting a
completion, no sideways page scroll, at four widths and both themes. Every
assertion passes except one:

    desktop: typing a prefix opens the completion list

No `.suggest-widget` exists in the page after the prefix is typed and
`Control+Space` is pressed.

**An earlier reading of this blocker was wrong, and is recorded so it is not
repeated.** The probes reported a widget node classed
`editor-widget sw visible shows-details` and rows reading
`formatCommitTime / in this document`. That node is the **sticky-scroll** widget
(`sw`), and the rows were the editor's own `.view-lines` text. In Monaco 0.52.2
the suggest widget is classed `editor-widget suggest-widget`
(`suggestWidget.js:105`), so the harness's selector is right and no probe ever
showed the popup opening. The probes' provider log is the honest signal: only a
formatting participant was called — `provideCompletionItems` was never reached.

Ruled out, each by inspection of the installed Monaco (0.52.2) and of the built
harness bundle:

- the selector: `.suggest-widget` is the class Monaco adds;
- two Monacos in the bundle: `editor.widget.suggestWidget` appears once, and
  `registerWordCompletion` is in the bundle (definition + call) — one instance,
  our provider registered on it for `"*"`;
- the trigger's own rules (`suggestModel.js`): `_onCursorChange` →
  `_doTriggerQuickSuggest` → `LineContext.shouldAutoTrigger` needs a word at the
  caret, the caret at the word's end, and a non-numeric word. Typing `format`
  satisfies all three, and `quickSuggestions: { other: true }` is on;
- the kind filter: the items are `CompletionItemKind.Text` and
  `suggest.showWords` is `true`, so `SuggestModel`'s disabled-kinds set does not
  drop them (this was a real defect and is fixed);
- the worker: `components/editor-worker.js` is reached through the literal
  `new URL("./editor-worker.js", import.meta.url)`, and the harness serves the
  whole output directory, so the chunk resolves. The file is `.js` because a
  worker asset is emitted as JavaScript: neither Turbopack (`next dev`) nor
  webpack maps a `.js` request onto a `.ts` sibling, so a `.ts` source there is
  a "Module not found" build warning and an editor with no worker.

The next step, in the harness and not in the app: log from inside the provider in
`e2e/file-editor.fixture.jsx`, drive the manual command
(`editor.trigger("keyboard", "editor.action.triggerSuggest")`), and read
`_languageFeaturesService.completionProvider.has(model)` — the branch between
`_doTriggerQuickSuggest` and a provider call is `hasModel() && hasWidgetFocus()
&& completionProvider.has(model)`, and that last term is the one no probe has
looked at.

Consequence, stated plainly: the completion *logic* is tested
(`lib/editor/word-completions.test.mjs`, 9 tests) and its wiring is asserted at
the source level (`components/FileViewer.editor.test.mjs`, which pins
`wordBasedSuggestions: "off"`, `showWords: true`, `CompletionItemKind.Text`, the
provider for `"*"`, `tabCompletion: "on"`). That the popup appears in the app's
own build is not shown. `e2e/file-editor.mjs` is not in `npm run test:e2e` until
it passes; the file says so at the top.

## The composer's source-shape guards (pre-existing, listed so they are not mistaken for this batch's)

37 unit tests fail at this branch's HEAD and the same 37 with the fifth batch
applied (5121/39 → 5131/37 at HEAD/work). They are guards over `ChatInput.tsx`
and friends, and they broke when the composer's model, reasoning, tools and
session-automation controls moved into the `+`'s menu (`ComposerPlusMenu.tsx`)
and when the popups were routed through `usePopTransition`. `AgentsConfig.test.mjs`,
`SessionSidebar.file-search.test.mjs` and `FileViewer.editor.test.mjs` were
updated with the fifth batch because this batch's work moved under them; the rest
are the same one-line-of-source moves, unmade:

- `ChatInput.composer-row` (10), `ChatInput.automation` (2),
  `ChatInput.compaction` (2), `ChatInput.composer-expand` (3),
  `ChatInput.streaming-thinking` (2), `ChatInput.mobile-thinking-menu` (1),
  `ChatInput.test` (6), `CostRouting.wiring` (1) — the controls the guards look
  for are now in `ComposerPlusMenu.tsx` / `ComposerReasoningRows.tsx`;
- `ModelSelector` (1), `lib/composer-panel-placement` (2), `usePopTransition` (1),
  `SideChatIcon` (1), `MobilePwaLayout` (2), `SessionSidebar.project-row` (1),
  `SessionSidebar.test` (1), `useAgentSession` (1) — same family: a moved import,
  a renamed helper, a host element that changed.

The rule that applies to them is the one in DECISIONS.md: follow the behaviour to
the file that carries it, and keep the assertion able to fail.

## e2e probes red at HEAD, measured 2026-11-28 (bs3)

Measured by stashing the bs3 work and running the probes at `0b419910`: both are
red there, unchanged by the batch, and both are source/fixture drift, not the app.

- `e2e/composer-expand.mjs` — `the composer ships flexDirection: compact ?
  "column" : "row",; the fixture must mirror it` (line 90). The composer no longer
  writes that literal, so the probe's mirror check needs the shape the composer
  uses now.
- `e2e/option-controls.mjs` — the in-page script asserted at line 78 returns 1
  (`1 !== 0`). It walks the `AppSelect` / `AppCombobox` keyboard, geometry and
  row-gap rules, and the harness reports only the exit code, so the walk has to be
  bisected by hand (drop sections until it goes green) to name the rule.

- **The shared dev server compiles the whole tree, so any agent's half-written file
  blinds every measurement.** Twice during item 11 every page of
  `http://127.0.0.1:30141` came back blank — first an unfinished expression in
  `components/TopbarTip.tsx`, then `components/ProjectPicker.tsx:429`
  (`Expected '</', got '{'`). Both belong to the popup-transition pass, not to the Git
  view. `node_modules/.bin/tsc --noEmit` is the check that sees it before the browser
  does; run it before reading a blank page as a bug in something else.
- **`git checkout -- <file>` is only safe for a file that was clean before you
  touched it.** `components/ProjectPicker.tsx` was clean at `HEAD`, so it restored
  exactly; `components/ProjectContextMenu.tsx`, `ProjectViewMenu.tsx` and
  `ChatsSectionMenu.tsx` carried the phone pass's uncommitted `closing`/`popClass`
  lines, so those were reverted by hand, line by line, to keep that work.

## Memory release (branch `fix/memory-release`)

- **RSS is not the number to chase on its own.** With a 1 GB ceiling and a
  1024 MB budget, a measured browsing run took the heap from 71 MB to 268 MB and
  gave back **0 MB** of RSS after 45 s idle: V8 returns pages only when its heap
  is tight, so a ceiling far above the live set is a licence to keep them. The
  lever is the live set (caps, the valve, release on switch) plus a ceiling that
  is close to it; `--expose-gc` is the dev-only confirmation that the bytes are
  really unreachable.
- **`app/globals.css stays byte-identical to pi-web f130910a` fails on clean
  `pi-desk-main`** (reproduced in a detached worktree at HEAD). Not from this
  work; the CSS baseline needs `node scripts/upstream-css-baseline.mjs update`.
- **`e2e/git-panel.mjs` fails on the phone tier: the Git tab's touch plate is 132×28, the floor
  is 36** (`.right-panel-tab-strip .file-tab--git`, `panel` line 123 → `touchPlates` line 87).
  Reproduced in a detached worktree at `bd7202b1`, the branch tip before
  `fix/panel-connection-budget-streams` was merged: the tab strip's plate, not the merge. The
  strip's CSS is `app/native-theme.css`'s `.right-panel-tab-strip` / `.file-tab` block.
- **`e2e/offline-navigation.mjs` cannot reach its starved-refresh scenario on the merged
  connection model.** On the pre-merge tip `saturate` times out — 8 hog streams, and 12, never
  reach 4 open + 2 queued in 30 s, because the old page's own streams hold the six sockets. On
  the merged tree `saturate` succeeds and "a refresh with every connection taken cannot load
  the app" is false: the refresh loads. The spec asks the page to be simultaneously light
  enough for a second tab to open streams and heavy enough to starve its own navigation; with
  the app's page-wide news on one shared stream and one Git stream per repository, the scenario
  must be rebuilt on the new model. That is the production navigation policy
  (AGENTS.md's offline / unavailable rules, `public/sw.js`), so it stays open. The hog bump to
  12 was measured and reverted — it does not make the spec green.
- **`hooks/useAgentSession.test.mjs` → "keeps the compaction control reachable
  while a turn is auto-compacting" fails at HEAD** (ChatInput's source assert,
  reproduced in a detached worktree). Not from this work.
The rule that applies is DECISIONS.md's: follow the behaviour to the code that
carries it and keep the assertion able to fail — do not widen a tolerance to
silence either one.

## The e2e suite's composer-row contract contradicts the fork's UI rule (pre-existing, open)

12 of the 45 specs in `npm run test:e2e` fail at the base commit `c8468580` and identically in
this tree (per-spec lists `/tmp/audit/e2e-base.txt`, `/tmp/audit/e2e-mine.txt`). The chain is
`&&`-joined, so `e2e/composer-outbox.mjs`'s failure at `e2e/composer-geometry.mjs:286`
("Reasoning and tools are in the row at 12px: []") hides the 41 specs behind it. The assertion
demands labelled reasoning/tools controls in the composer's card row at ≥700px; `AGENTS.md`'s
hard rule is that the row carries **only** the `+`, the prompt and Send, with model, reasoning
level and tool preset as rows of the `+`'s menu. The e2e suite is the stale side. Not this
task's to settle: no file it touches is read by that check.

## Markdown parity: the two upstream features this app cannot score (2026-02, `wt/fix-md-all-in-one`)

Both are printed by `node scripts/markdown-compat-report.mjs` as "not
representable" with the reason, so the compatibility number cannot hide them.

- **`zola` slugify mode** — 10 imported cases. Upstream vendors
  `src/zola-slug/`, a Rust crate compiled to WASM, and its slugify is Zola's
  algorithm (percent-encoding rules this app's `slugify.ts` has no counterpart
  for). Adding the mode is a feature with its own acceptance criteria: a ported
  algorithm, a value in `SLUGIFY_MODES`, the settings row, and the i18n strings.
  Not attempted in this task; the cases stay in the fixture so the day the mode
  lands, the suite scores it for free.
- **`toc.omittedFromToc`** — 1 imported case. A per-file-path map of headings to
  leave out of the table of contents. This app has no per-project settings store;
  the in-document `<!-- omit in toc -->` comment does the job and is covered by
  `lib/editor/markdown/toc.test.mjs` (and by the numbering, which now counts what
  the TOC counts).

## Full-suite failures on the Markdown parity branch (measured 2026-02, `wt/fix-md-all-in-one`)

`npm test` at `3530c3d0` + this task's work: **6414 tests, 6363 pass, 37 fail**.
None of the 37 is Markdown, and none is this task's:

- **36 are the composer/sidebar source-shape guards already listed above**
  (`ChatInput.composer-row` 10, `ChatInput.test` 6, `ChatInput.composer-expand` 3,
  `ChatInput.streaming-thinking` 2, `ChatInput.compaction` 2,
  `ChatInput.automation` 2, `ChatInput.mobile-thinking-menu` 1,
  `CostRouting.wiring` 1, `ModelSelector` 1, `lib/composer-panel-placement` 2,
  `usePopTransition` 1, `SideChatIcon` 1, `MobilePwaLayout` 2,
  `SessionSidebar.project-row` 1, `SessionSidebar.test` 1) — the counts match the
  recorded baseline list line for line.
- **1 is `lib/next-config.test.mjs` — "uses a port-scoped output directory for
  concurrent development servers"** (`config.distDir` is `undefined`, expected
  `.next-dev-30142`). Not in the baseline list, and not this task's: measured by
  stashing every file this task changed and running the file at HEAD, where it
  fails identically. Clearing `NODE_ENV` and the `__NEXT_PRIVATE_*` variables does
  not change it, so it is not the app-shell config trap.
- **The final tree measured 38, one more than 37:**
  `lib/background-tasks/integration.test.mjs` — "a conversation with background
  tasks is announced once, when it ends — never when a task does" failed once at
  15 646 ms (`the sentence ends with the conversation, not the answer`), with the
  lint run competing for CPU. It passes 3/3 standalone in well under a second and
  passed in the earlier full run of the same branch. Flaky under load, and it is a
  timing assertion in a scheduler test with no Markdown in sight.

---

# BLOCKERS — the panel's file list, its editors, and what Save may promise (`wt/bg-file-scroll`)

- **`app/api/background-tasks/running/route.test.mjs` is red, and hangs the suite.** Measured at
  `ae66b10f`, the base of this branch, and not touched by it: the route's running frame carries
  `"cwd":null`
  (`lib/background-tasks/running-index.ts:38,91,103` at the base) while the file's first expectation is
  the regex `^data: \{"type":"running","sessions":\{"session-c":\{"running":1,"unseenFailed":0,
  "observedAt":500\}\}\}\n\n$` — the shape from before the frame grew `cwd`. Two of its three tests
  fail, and the file then never exits ("Promise resolution is still pending but the event loop has
  already resolved"), so `npm test` — which runs with `--test-timeout=0` — blocks there and prints
  nothing after it. `git diff --name-only` over this task covers no file under `app/api/` and no file
  under `lib/background-tasks/`. What would close it: the expectation updated to the frame the
  running index actually publishes, and the subscription closed on the test's own teardown so the
  process ends. This branch's full-suite run therefore excludes this file and the one below (787 of
  788 files run, listed in `PROGRESS.md`).
- **`e2e/run.mjs` stops at the transcript's "Process details" count, and the base cannot be measured
  here.** In this tree it passes two checks and fails `assert.equal(await processDetails.count(), 1)`;
  at `ae66b10f` in a detached `/tmp` checkout the suite never reaches that check — "Server readiness
  timed out; see server.log". No transcript file (`components/MessageView.tsx`, `lib/message-display.ts`)
  is in this task's diff, so the claim is only that this task did not make it red. What would close it:
  a base run in a normal checkout, where the dev server boots.
- **`app/api/files/watch-all-route.test.mjs` occupies a worker forever under suite load.** Run by
  itself: 7 tests, exit 0. In a suite run it stalled — one worker sat on this file for 40 minutes
  with `--test-timeout=180000` in force, because the timeout applies to a test, not to a process that
  will not exit (the file's own "Ignores its signal" race leaves a promise that never settles). It is
  already listed as a load flake in this file's history (the PROGRESS notes at the merged runs name a
  title from this file that appeared only in a merged run). Not this task's surface: no `app/api/`
  file is in its diff. What would close it: the route's subscription released on the test's teardown,
  so the file's process ends.

## Mission (whole-project optimization) — current blockers

- **RESOLVED — `node e2e/run.mjs` no longer dies at the runtime seam.** The harness now owns a
  Pi SDK runtime of its own: `scripts/e2e-server-env.mjs` strips the inherited `PI_RUNTIME_*`
  coordinates (a worktree run from the desktop shell used to point the test server at the user's
  main-checkout runtime), `e2e/run.mjs` boots `bin/runtime.mjs start` with its own temp env and
  stops it in teardown, and the external-append section is gated on the runtime-availability
  handshake the runtime split ships. Measured on this branch: the harness runtime starts
  (`status 0`), and both sections PASS —
  "bounded history, branch context, pagination root, and API errors" and
  "external session-file appends are visible on force/mount reads" (the #632 regression, which
  had run red in CI from this base). The driver then proceeds into the browser sections, which
  had never executed from this base, and met three stale upstream UI expectations — the assistant
  head strip (the fork's strip carries the model's *time*; per-model figures live in
  `lib/usage-breakdown.ts`), the thinking rows (the fork's disclosures preview the thinking in
  the accessible name, the newest opens by position, short blocks ride the session load so the
  `/thinking` route stays untouched), and the sidebar's project tree (rows sit inside groups
  that fold by default, so the treeitem opens them before a row is clicked). All three aligned
  to the fork's shape and pass live.
- **RESOLVED — the More → Branches dropdown.** The driver stopped at `e2e/run.mjs` ~605 because a
  live, long session's branch rows were labeled by entry **type** ("message",
  "thinking_level_change"), not by the branch prompts. Root cause chain, all fixed at
  `96a45b96`: the runtime's flat tree wire dropped `branchPreview`/`compressedEntryIds`
  (the labels died on the socket), `tree=summary` carried no role (turn vs transcript
  system entry indistinguishable client-side), and the branch projection counted every
  root/child as a branch (the runtime appends model/thinking leaves; a windowed read
  hangs chains on system entries). Verified live: rows are
  "U E2E alternate history branch" / "A +4999 E2E message 0001", the alternate click
  restores the leaf, and the driver prints
  "PASS: session reading offsets, collapsed process details, and cancelled branch
  restoration".
- **OPEN — the driver's next section: the file-panel HTML preview.** `e2e/run.mjs` ~619
  (`e2e/file-panel.mjs:41`) opens the panel, clicks the fixture `.html` file, and waits
  for the preview `iframe`; it never appears. The fork's panel file viewer is a
  **mode** surface (`FileViewModeMenu`: Source / Edit / Preview, with the HTML preview's
  auto-run and sandbox rules) where upstream auto-mounted the preview; the alignment is
  one live investigation of the fork's open-a-file-to-preview flow (and its settings
  switches), not a weakening. CI's full driver remains the whole-tree gate.
- **RESOLVED — `app/api/agent/debug-route.integration.test.mjs`.** The two inherited failures
  were not the provider-env story first suspected: at this base the debug route *delegates* the
  live session registry, wrapper counts, the sessions list, and the live memory bucket to the
  Pi SDK runtime, and no runtime answers a bare Node test process. The cases now assert the
  shipped split (a `runtimeUnavailable` snapshot for the refuse case; the runtime's empty view
  and the `sessions.live (runtime)` bucket label for the read-only cases, stream-label checks
  running only when a real runtime is present). Focused: 4/4 pass.
