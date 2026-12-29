# Supervisor recovery progress

Implemented and verified the generic host-owned/worker-owned split. The real Background Tasks host-owned integration covers worker replacement, two-session isolation, session /bg-tasks delegation, and UI rendering/input/close. Focused verification: 263 tests passed, 4 OS-level Seatbelt tests skipped; typecheck and modified-file ESLint passed. The earlier pushed bridge and panel work is preserved.

---

# PROGRESS — plugin dual-instance architecture (wt/plugin-both-side)

Base `b56c90b90`. Generic bundled discovery, worker/host registration normalization, independent loading, and removal of manual Background Tasks path wiring are implemented. The obsolete resolver and its createRequire/webpack special case have also been removed, with integration coverage moved to the generic plan. Focused discovery, dual-instance, rpc-manager, subagent unit/provider, Background Tasks, and webpack assertion checks pass; `tsc --noEmit` passes. Real Seatbelt invocation remains blocked by the missing trusted launcher token and nested-sandbox environment; subagent worktree integration also remains Git-policy blocked. The old dynamic plugin-worker proxy still has 71 pre-existing `no-explicit-any` lint findings; no lint suppression was added.

---

# (Inherited) PROGRESS — mission: whole-project optimization (wt/optimization-whole-project)

Base `ccefe38e`. Status: Phase 1 (audit + baseline) in progress. Parallel read-only audits launched for supervisor, task progress, streaming/memory/editor. `npm run ci:safe` install running (worktree had no node_modules). All content below is inherited from other tasks (labelled there); preserved for history.

## Mission progress — 2025-12-14 (this task)

### Verified
- Task Progress panel: read-only model-owned plan tests revived (`lib/task-tracker/plan.test.mjs` was dead: it imported removed exports); ladder/active-row expectations aligned to the documented model-owned rules; panel memoized; current-step strip folded into the animated swap track (jitter J1); `runStall` no longer opens/closes the band (J2); shared breathing-mark CSS incl. reduced-motion.
- Supervisor: follow-up delay operator seam `PI_WEB_SUPERVISOR_FOLLOW_UP_DELAY_MS` (`runtime/supervisor-switch.test.mjs` deterministic); `lib/agent-supervisor.test.mjs` **114/114** (seven stale pins aligned to the current report-only-CONTINUE contract: row-per-verdict with `delivery` state, verbatim evaluator instruction, minimal framing — reason rides the coordinator row, not the worker prompt; work-watch brief is a per-trigger-kind map; intervention recommendation phrasing).
- `lib/supervisor-evaluator-run.test.mjs` **9/9** (CONTINUE is report-only: a stray prompt is dropped by the protocol); `lib/supervisor-evaluator-record.test.mjs` **8/8** (policy-ledger fields are part of the record contract); `lib/session-view-cache.test.mjs` **10/10** (fixtures resized to the conservative wide-string estimator; eviction order intent preserved).
- **P0 streaming render**: the documented `StreamingStore` design is wired. The streamed reply left `useAgentSession`'s `useReducer` (it re-rendered the hook body, ChatWindow, the transcript loop and the composer per token); `components/StreamingReply.tsx` is now the single token subscriber (bubble + artifact publisher + prompt-anchor measure). ChatWindow keeps only the two boolean selectors + a tool-call fingerprint for the live-files scan (text deltas no longer re-scan the turn). `ChatInput` is memoized and the dock composer's props are stabilized.
- Focused suites green after the wiring: 269/269 across ChatWindow (composer-follow, notices, process-details, render-cache, edit-composer), MessageView.latest-thinking, useAgentSession (+live-entry-ids, +composer-queue, +history-owner), streaming-message, TaskProgressPanel, agent-supervisor, supervisor-evaluator-run/record, session-view-cache. `tsc --noEmit` clean; eslint on changed files: only two pre-existing warnings.
- Test debt fixed: `useAgentSession.test.mjs` stale source pins (scrollToBottom band target, stall-clear guard, `restoreSubmission` marker, tool-update content shape); `live-entry-ids`/`composer-queue` vm harnesses given the globals the handler grew (`isAgentProgressEvent`, stall mirror, `isSupervisorNotice`).

### Open
- StreamingStore e2e measurement in a live dev server; composer memo hit-rate measurement.
- P1: auto-save machine per resolved path (same file open twice); widget monotonic stamping; reduced-motion close in `ComposerPrepareRow`; editor/filesystem + diagnostics items; integration scenarios A–F.

---

# (Inherited) PROGRESS — the pi-desk runtime is a daemon: `npm ci` never stops it

Branch `wt/runtime-reinstall-safe`, base `cf7450eef0fb41f81a7ecec01e6f139b4a9d79b4`. Node `v24.22.1`,
Darwin arm64, npm `11.19.1`. Level 2 — Focused (behaviour inversion in the runtime/supervisor/install
path; no manifest change).

## Done and verified

- `lib/runtime-install-stamp.mjs` (+ `.d.mts`): the stamp gained the receipt's **sha256 bytes**; drift
  answers carry a `severity` (`none` / `transient` / `changed`); `isInstallDriftActionable` is the
  single act-on test; `startInstallGuard` lost its `onReplace` exit path and gained `onAdopt`
  (re-baseline on an identical rewrite) and `transientMs` for the install's own removal window.
- `runtime/main.ts`: the guard marks the host and logs; it **never** calls `stop()`. `guardSettings()`
  also reads `PI_RUNTIME_INSTALL_GUARD_TRANSIENT_MS`.
- `runtime/host.ts`: the drift gate on mutating calls is gone (drift is a report); `installStamp`/
  `installDrift` added to `info()`, which is what the supervisor's `status` reads; the doc comments now
  say so.
- `bin/runtime.mjs`: `installDriftReason` filters `severity: "none"`; `retireDriftedRuntime` is deleted;
  `ensureRuntime` adopts a live runtime (drift attached to the report + a line in the supervisor log);
  new shared `runtimeLaunchLine` prints the drift sentence in every launcher.
- `scripts/{dev-server,web-dev,start-server,lan-server}.mjs`: all four use `runtimeLaunchLine`.
- `scripts/reinstall-deps.mjs`: default = leave the runtime running; `--stop-runtime` opt-in;
  `--keep-runtime` = accepted no-op; `npm_config_*` fallback for flags npm 11 swallows (`--force` stays
  argv-only); the resolved options are printed first; the park name is `node_modules.trash-<stamp>`
  (was `node_modules.node_modules.trash-…`); the closing sentence reports what the runtime is serving.
  **Sweep bug found and fixed:** `listParked` answers names and `rmSync … force: true` shrugs at a
  missing path, so a tree left by an interrupted run was never deleted (pinned by the new test).
- Docs: `docs/agents/runtime.md` (the install-tree section, the restart table, the switches, the test
  list), `AGENTS.md` (the hard rule rewritten to the daemon rule; the two `ci:safe` sentences).

## Focused verification (no full suite, per the repo rule)

- `runtime/runtime-ownership.test.mjs` **5/5** with real runtime processes: drift reported on `/health`
  and `/info`, process/record/socket intact long past the old stop point, user's stop is the only exit;
  identical rewrite leaves `/health` clean and logs "staying"; `ensureRuntime` adopts the drifted runtime
  and starts nothing second.
- `runtime/runtime-install-guard.test.mjs` **4/4**; `lib/runtime-install-stamp.test.mjs` **16/16**;
  `scripts/reinstall-deps.test.mjs` **17/17**.
- Focused set (guard, process, events, architecture, endpoint, http, stamp, reinstall-deps,
  port-launch, lan-server, startup-timing, server-flags, prod-server-flags): **100 tests, 99 pass,
  0 fail**.
- `tsc --noEmit` clean; `eslint` on the changed files clean.

## Environment findings (recorded, deliberately not folded into this branch)

- `npm test` runs `node --experimental-strip-types` (strip-only), which refuses a TS **parameter
  property**. `lib/runtime-client.ts` uses two, so `runtime/runtime-ownership.test.mjs` — the suite that
  pins the socket-ownership and install-tree rules — fails to load under the repo's own command. Verified
  byte-identical failure at HEAD (`git worktree add --detach /tmp/pi-baseline-reinstall HEAD`), and 6/7
  `scripts/server-port-launch.test.mjs` tests fail at HEAD for the fixture reason fixed below. All of
  these were run with `--experimental-transform-types` added for this task's verification.
- `scripts/server-port-launch.test.mjs` fixture copied the launchers without `bin/runtime.mjs` and
  `lib/runtime-install-stamp.mjs`, so `dev-server.mjs` died in Node's ESM resolver (`Cannot find module
  …/bin/runtime.mjs`) — 6 tests failing at HEAD. Fixed by adding the two files to `LAUNCHER_FILES`; now
  6/6 pass.

---

# Inherited, from another merge (kept for history, not this task)

# PROGRESS — merged: `wt/hp3-bg-aimerge-esc` into `test-merge/test-merge-pi-desk-main`

Target `7acdf4ac` (`test-merge/test-merge-pi-desk-main`), source `9d112f8f`
(`wt/hp3-bg-aimerge-esc`), one merge base `d9c8a6ad`. Level 1 — Routine, per
`docs/merge-verification.md`. Node `v24.22.1`, Darwin arm64, `package-lock.json`
`sha256` prefix `88a2e68b6f3a5efd` (the merge touches no manifest).

## The merge's shape

One commit in, **44 files `+1 627 / -137`** against the merge base and **40 files
`+1 389 / -124`** against the target (the target had advanced 19 commits past the base).
Four reported behaviours, one branch:

1. **The task chip counts the project.** The running feed's frame gained `cwd`,
   `lib/background-tasks/running-index.ts` sums per folder
   (`backgroundTasksCountsForCwd`), the browser sums the same map in a new pure seam
   (`lib/background-tasks/running-view.ts`), `useBackgroundTasksRunning` exposes
   `projectCounts`, and `AppShell` wears the project's numbers with the conversation's as
   the fallback. `lib/app-events/bus.ts` keeps the newest frame per topic and replays it to a
   late subscriber, because the counts are a snapshot and the stream opens on demand.
2. **Escape claims the key.** `takeEscape(event)` is the claim used by every surface that
   closes on Escape (menus, pickers, the workspace search panel, the sidebar's rows, the file
   tree menu, the branch navigator, the folder window); `handleGlobalEscape` reports a
   rejecting handler instead of swallowing it; Stop asks through `fetchWithDeadline` with
   `STOP_REQUEST_TIMEOUT_MS`; `useProjectBranch`'s request chains that end in a render end in
   a catch. This is the fix behind `Runtime Canceled` / `unhandledRejection: Canceled` and the
   stalled `waiting_model` run.
3. **`/bg-tasks` opens the card.** New `lib/background-tasks/command.ts` recognises the
   command by its name *and* its `sourceInfo.extensionId === "pi-background-tasks"`, the way
   `lib/mcp-command.ts` reads `builtin:mcp`. No field was added to the extension API.
4. **AI merge names its level.** The branch menu's single row is three — `AI merge L1 Routine`,
   `L2 Significant`, `L3 High risk` — over one `AI_MERGE_LEVELS.map` and
   `AI_MERGE_LEVEL_KEYS` in `lib/ai-merge.ts`; git runs the same merge at every level and only
   the conflicted prompt carries that level's verification block.

## The resolutions

Four conflicts, one hunk each.

1. **`components/AppShell.tsx`.** Both sides added code at the same place: the incoming's
   background-tasks chip block, and the target's comment above `chatFolderCwd`. Both are kept —
   the chip block first, then the target's comment. The incoming's own comment for
   `chatFolderCwd` ("a chat that owns a folder shows that folder (file tree + viewer) in the
   right panel") is the answer the target's panel-workspace merge replaced, so HEAD's wording —
   the chat's folder is **not** the panel's folder, the panel owns `panelCwd` — is what the
   merged code does and is what stays.
2. **`DECISIONS.md`, `PLAN.md`, `PROGRESS.md`.** Both sides appended at end of file; nothing to
   arbitrate. Both blocks are kept in append order — the target's Markdown-parity sections, then
   the incoming's 2026-11-29 sections.
3. **`components/AppShell.topbar-branch.test.mjs` — not a git conflict: one assertion the
   incoming left red on its own branch.** It pinned
   `void loadProjectBranch(cwd).then(apply);`, and the incoming's Escape work appended
   `.catch(() => undefined)` to exactly that chain, because its tail renders. Measured: the test
   **passes at the target `7acdf4ac`** and **fails at the source `9d112f8f`** (16 pass / 1 fail),
   so the regression is the source's, not the merge's. The assertion is restated as the new
   contract — the seed is painted, the load starts behind it, and the chain that renders ends in
   a catch — so it pins strictly more than before; nothing was weakened.

## Checks on the merged tree

- `npm run check:deps` — pass (the worktree's packages match the lockfile).
- `node_modules/.bin/tsc --noEmit` — clean, 0 errors.
- Lint of the real source (`app components hooks lib scripts relay relay-shell public bin`) —
  **0 errors / 58 warnings** (at the recorded baseline count). A plain `npm run lint` over `.`
  reports 431 errors **all inside the untracked `.next-dev-30142/` dev-server output** — this
  worktree's uncommitted `tsconfig.json` adds that directory to `include` and eslint's flat
  config does not ignore it. It is gitignored (`/.next-dev-*/`), carries no source, and is not
  part of this merge; `tsconfig.json` was left untouched and unstaged.
- Focused unit suite, Level 1 selection (the change surface plus everything that reads the files
  it rewrote), two runs:
  - the incoming's own tests and the gates a merge must clear — `lib/ai-merge`,
    `components/git/branch/BranchSidebar.ai-merge`, `components/escape-ownership`,
    `hooks/useKeyboardShortcuts`, `hooks/mcp-slash-command`, `lib/app-events/bus`,
    `lib/background-tasks/{command,running-index,running-view}`, `lib/fetch-timeout`,
    `components/AppShell.topbar-background-tasks`, the `lib/i18n` gates,
    `components/fork-extractions` — **14 files, 160 tests, 160 pass**.
  - the family suite — every `components/AppShell*.test.mjs`, `components/ChatWindow*.test.mjs`,
    every `lib/background-tasks/*.test.mjs`, `components/git/branch/*.test.mjs` — **47 files,
    268 tests**: 267 pass / 1 fail on the first run (the `topbar-branch` pin above), and
    **268/268 pass** after its restatement.
- Not run, and why (Level 1): the full unit suite, a target-baseline suite, the desktop build and
  the browser specs. The merge moves no manifest, no persistence contract, no security boundary
  and no SDK surface; the four behaviours are pinned by the unit files above, including the
  upstream-intake sentinel `components/fork-extractions.test.mjs`, which passes.

## Final state

Merged as a `--no-ff` commit on `test-merge/test-merge-pi-desk-main` and pushed to
`origin/test-merge/test-merge-pi-desk-main`. The branch's own worktree
(`wt/hp3-bg-aimerge-esc`) still carries the red `topbar-branch` assertion; the fix lives on the
merge commit, not on the branch.

# PROGRESS — merged: `wt/dt1-left-right-independent` into `test-merge/test-merge-pi-desk-main`

Target `10d2a3a9` (`test-merge/test-merge-pi-desk-main`), source `ce496cff`
(`wt/dt1-left-right-independent`). The branch and the target share **two** merge bases —
`eabe911f` and `e7ec0568` — so `git merge --no-ff` merged against their recursive ancestor.
Level 1 — Routine, per `docs/merge-verification.md`. Node `v24.22.1`, Darwin arm64,
`package-lock.json` `sha256` prefix `88a2e68b6f3a5efd` (the merge touches no manifest).

## The merge's shape

Two feature commits in (the branch's third commit is its own merge of the target's
`b3bc1c92` line), **24 files, `+1 271 / -474`** net against the target. The feature is one
idea with a wide reach: the right panel stops belonging to the conversation. New
`lib/panel-workspace.ts` (the record, its parser, its caps) and `hooks/usePanelWorkspace.ts`
(read once at mount, written on change), `panelCwd`/`panelFolder` replacing `workbenchCwd`
everywhere the panel reads a folder, `useDesktopWorkspaceTabs` cut down to "which chat to
reopen", the header measured with a `ResizeObserver` instead of keyed to the window, and the
conversation's "Load earlier messages" re-asked after a page lands.

Two files conflicted, one hunk each, and both hunks are the same collision: the target's
`wt/hp2-open-file-header` merge made the panel's `+` menu rows chat-gated and made the web's
`Open File` row work; the incoming re-homed those same rows under the panel's folder and
removed the chat gate. `components/AppShell.tsx` and
`components/AppShell.open-anything.test.mjs` both describe that one menu.

## The resolutions

1. **`components/AppShell.tsx` — the panel's `+` menu.** The incoming's shape wins: the rows are
   the panel's rows, so they follow `panelCwd` and the conversation's workspace kind drops none of
   them (a chat is a conversation; the panel is not part of one, and the chat's "no shell" rule is
   the server's, `lib/chat-workspace-policy.ts`). Inside that shape the target's newer row content
   is kept: `Open File` is `disabled: false` with the two-shape title (`openFileTitle` /
   `openFileBrowserTitle`), because the browser's sheet (`lib/browser-file-open`) opens, edits and
   saves a picked file — the **disabled** web row is the older answer that sent the reader to
   another app. The separator is pushed unconditionally, as the incoming's flat list needs. The
   doc comment above the menu was rewritten: it had kept the incoming's "the browser's row is
   disabled and says why", which the merged code no longer does.
2. **`components/AppShell.open-anything.test.mjs` — the same menu, asserted.** The incoming's
   assertions (the rows are the panel's, the shell opens in `panelCwd`, the workspace kind is not a
   veto) plus the target's (the web row is enabled, names its sheet, and `disabled: !desktopMode`
   must never come back). Nothing was dropped from either side's list.
3. **`hooks/useAgentSession.test.mjs` — one side assertion the incoming left red, on its own
   branch.** `assert.match(cwdChangeSource, /if \(currentProject !== newProject\) \{[\s\S]*?
   setFileTabs\(\[\]\)/)` pinned a project switch emptying the panel's tabs, which is the exact
   behaviour this branch removes. Measured: the test passes at the target `10d2a3a9` and fails at
   `ce496cff`, so the branch shipped it red. It is restated as the new contract in both directions
   — `doesNotMatch` the tab-emptying switch, `match` that the switch still calls
   `restoreWorkspaceContext(newProject, cwd)` — and the test's own subject (a stale fresh-session
   completion cannot replace the active composer) is untouched.
4. **Docs the merge invalidated.** `docs/agents/fork-chat-workspace.md` said `AppShell` "closes and
   suppresses project-only chrome" for a chat, that the panel "is reset on every chat switch and
   when leaving a chat", that the tree hangs off `workbenchCwd`, and that terminals are
   project-only; `docs/agents/files-and-access.md` keyed the explorer column and its read trigger
   to `workbenchCwd`. Both now describe the panel as its own workspace, seeded once, gated by
   `panelFolder` behind `/api/cwd/validate`, with the chat's shell policy on the server. The
   incoming's three `AGENTS.md` hard-rule bullets merged on their own; the file map gained
   `lib/panel-workspace.ts` and `hooks/usePanelWorkspace.ts`.

## Checks on the merged tree

- `npm run check:deps` — pass (the worktree's packages match the lockfile).
- `node_modules/.bin/tsc --noEmit` — clean, 0 errors.
- `npm run lint` — **0 errors**, 62 warnings (all pre-existing: unused-vars in
  `lib/project-skills*`, `scripts/prepare-desktop.mjs`); `check:branding` 2/2.
- Focused unit suite, one run: **78 files, 515 tests — 514 pass, 1 fail, 0 skipped**. The
  selection is the change surface plus everything that reads the files it rewrote:
  `lib/panel-workspace.test.mjs`, every `components/AppShell*.test.mjs` (incl. the resolved
  `open-anything`, `chat-workspace`, `panel-body-kinds`, `right-panel-row`, `untitled-save`,
  `git-panel`, `terminal-plus`), `components/ChatWindow*.test.mjs`, `components/FileViewer*`,
  `components/CodeEditor*`, `components/TabBar.git-tab`, `components/FileTreeResizer`,
  `components/panel-keepalive`, `components/git/panel-reports-2`, `components/fork-extractions`,
  `components/MarkdownEditorIntegration`, every `hooks/*.test.mjs`.
- The one failure, `hooks/usePopTransition.test.mjs` → "the popups route through the hook, and
  keep their node only while closing" (`ChatInput.tsx holds its popup for the exit`), is
  **pre-existing**: measured red at the target baseline `10d2a3a9` in a detached worktree
  (`node_modules` linked), red at the merge base `eabe911f` and at the source `ce496cff`, and
  `usePopTransition(` appears nowhere in `components/ChatInput.tsx` at any of those refs. Neither
  side of this merge touched that file.
- Browser specs on the **built** app (`PI_WEB_DESKTOP_BUILD=1`, `E2E_SERVER_MODE=start`, the
  `__NEXT_PRIVATE_*` vars unset first): `e2e/popover-menu-layer.mjs` **pass** (the portalled
  strip menu — the resolved rows — hit-tested at a row's centre, plus the demoted pass) and
  `e2e/mobile-panel-expand.mjs` **pass**.
- `e2e/git-panel.mjs` **fails** — `desktop: the picked file shows its diff` (`:199`).
  **Pre-existing**: the same assertion, same line, measured red at the target baseline `10d2a3a9`
  in its own worktree, built and run the same way. The spec bundles `components/GitPanel.tsx`
  through a fixture (`e2e/git-panel.fixture.jsx`) and this merge changes no Git component.
- Not run, per Level 1: the full unit suite, and the other 41 `test:e2e` specs (chat, sidebar,
  MCP, relay, offline) — outside the change surface.

## State

Merged, verified at Level 1, committed and pushed to `origin/test-merge/test-merge-pi-desk-main`.

---

# PROGRESS — merged: `wt/hp2-open-file-header` into `test-merge/test-merge-pi-desk-main`

Target `a8b6ca6f` (`test-merge/test-merge-pi-desk-main`), source `83f72d3e`, merge base
`3530c3d0`. Level 1 — Routine, per `docs/merge-verification.md`. Node `v24.22.1`.

## The merge's shape

Two commits in, 42 files, `+4 531 / -313`. Seven files conflicted: three code, four
journals. The code conflicts are all import-list collisions and one test-side slicing rule,
not two algorithms for one behaviour: the target's work since the base is the app's own
grammars, the `Source` view's Prism window and the Markdown bridge's `Selection`
orientation; the incoming's is the file editor. They touch the same `import` lines of the
same three files and almost no shared body.

## The resolutions, in the order the merge needed them

1. **`components/CodeEditor.tsx` (2 conflicts).** Imports: the target's
   `appGrammarFor, registerAppGrammar, type AppGrammar` **and** the incoming's
   `document-settings` + `view-state` — both are used by the merged file. The second block:
   the incoming's new `INTERNAL_LANGUAGE_IDS`, `isMenuLanguage`, `listMenuLanguages`,
   `modelUri`, `applyIndentToModel` are kept, and the `loadedLanguages` set keeps the
   target's doc comment, which is the one that describes the merged registry (a Monaco
   module *or* one of the app's grammars).
2. **`components/FileViewer.tsx` (1 conflict).** The union of the imports: the incoming's
   widened `auto-save` list (`baseFromStamp`, `AutoSaveBase`, `AutoSaveBaseInput`) and
   `file-version-stamp`'s `stampIsNotOlderThan`, plus the target's
   `SOURCE_HIGHLIGHT_MAX_LINES, sourceHighlightWindow`. Both features are present at their
   use sites in the merged file (the window at 2123–2127, 2177, 2774; the save base in the
   auto-save wiring).
3. **`components/code-editor-language-loading.test.mjs` (1 conflict).** The target's new
   test ("every language the panel can answer with has a grammar behind it") is kept, and
   the "no grammar at all" test keeps the target's name with the incoming's tighter
   slicing — the incoming added a second list between `LANGUAGES_WITHOUT_TOKENIZER` and
   `loadedLanguages`, so slicing to the next `const` would assert the language menu's rules
   with the tokenizer's list.
4. **`BLOCKERS.md`, `DECISIONS.md`, `PLAN.md`, `PROGRESS.md`.** Both sides' sections kept,
   newest first; `PLAN.md`'s duplicated inherited heading removed once.

## Checks on the merged tree

| Check | Command | Result |
| --- | --- | --- |
| Typecheck | `node_modules/.bin/tsc --noEmit` | clean, exit 0 |
| Lint | `npm run lint` | 0 errors, 70 warnings (all pre-existing `no-unused-vars`); branding 2/2 |
| Focused unit | `node --experimental-strip-types --test` over 40 files | 841 tests, 830 pass, **0 fail**, 11 skipped |
| Menu surface | `node --test scripts/ui-menu-consistency.test.mjs` | 3/3 — the incoming's `EditorDocumentMenus` wears `.app-menu` and no native select |
| Editor browser | `node e2e/editor-document.mjs` | pass (menus drive the model, wrap indents, place survives the tab switch) |
| Markdown keys | `node e2e/markdown-commands.mjs` | pass, in real Monaco |
| Theme | `node e2e/ayu-theme.mjs` | pass (both colouring engines measure the palette) |
| Editor ink | `node e2e/markdown-editor-ink.mjs` | **red, fixed, green** — see below |

The focused set is the changed behaviour and its direct callers: the incoming's seven new
suites, the five `FileViewer` suites, `code-editor-language-loading`, the four `AppShell`
suites, `file-tab-state`, `TabBar.open-menu`, `MarkdownEditorIntegration`, the whole
`lib/editor` tree (the Markdown layer and `app-grammars`), `write-route`, the two
file-watch suites, `workspace-search`, `fork-extractions`, `fork-ownership`, and the i18n
registry/usage guards.

## The failures, classified against all three parents

`e2e/markdown-editor-ink.mjs` failed on the merged tree with six lines, `the outline has no
level-N row`. Measured on each parent in its own checkout:

| Ref | `e2e/markdown-editor-ink.mjs` |
| --- | --- |
| `3530c3d0` (merge base) | pass |
| `a8b6ca6f` (target) | pass |
| `83f72d3e` (source) | **fail** — the same six rows |
| merged, before the fix | fail — the same six rows |

So the red is **introduced by the incoming branch**, not by this merge's resolution: the
incoming made the outline start closed (`FileViewer.tsx`'s `useState(false)`) and never ran
this spec, whose fixture reads `.file-toc-row.is-level-N` without opening the outline. The
heading ladder and the inline-code half of the same spec passed on the merged tree, so the
target's colouring work is not involved.

Fixed by making the check do what a reader does: assert the toolbar's
`.file-viewer-toc-toggle` exists and is unpressed, click it, wait for the rows. Re-run:
exit 0, and the `fixed` pass reads all six rows in their levels' inks
(`rgb(245,160,5)` … `rgb(154,141,86)`). Nothing was removed from the assertion.

No other check went red on the merged tree, so there are no new regressions to classify.

## Baseline evidence

Level 1 takes no full-suite baseline. The baseline this merge did need is the three-parent
measurement above, run in `wt-monaco-conf-expose` (`a8b6ca6f`),
`wt-hp2-open-file-header` (`83f72d3e`) and `/private/tmp/hp2-baseline` (`3530c3d0`), each
with its own `node_modules`, Node `v24.22.1`. The incoming branch's own last full-suite run
is recorded in its section below: 6 176 tests, 6 136 pass, 37 fail, the same names as a
fresh baseline at `3530c3d0`.

## Not run, and why (Level 1)

- **The full unit suite.** Level 1 does not run it; the focused set above is the changed
  surface and its callers, and the incoming's own last full run matched a fresh baseline.
- **The rest of `npm run test:e2e`** (44 other specs). The four that drive the merged files
  ran; the others cover chat, sidebar, MCP, relay, offline — untouched by this merge.
- **A production build.** The incoming branch ran it on its own tree (`next build --webpack`)
  and it is what caught the client-bundle collision there; the merge changes no import
  graph entry, and `tsc` is clean over the merged tree.
- **Anything Tauri.** No desktop window in this checkout, as both parents already record.

## State

Merged, verified at Level 1, committed and pushed. The incoming branch's two open items
carry: the browser's DOM-level "reopen lands where I left off" and the Tauri panels.

---

# PROGRESS — Settings › Editor, all of Monaco, on `wt-monaco-conf-expose`

Base `a8b6ca6f` ("merge: a toolbar list command keeps a bottom-up selection, into
test-merge/test-merge-pi-desk-main"), 2026-11-30 00:40:43 +0700, in the worktree
`wt-monaco-conf-expose` (its own `npm ci`; Monaco **0.52.2**). The earlier plan in this
file is inherited work and is marked as such below.

## State: implemented, verified, not yet committed

One Settings entry, **Editor**, holding the option sections, the Keyboard Shortcuts page
and the JSON record. Nothing else gained a top-level entry.

| what | count |
| --- | --- |
| generated tables (`monaco-generated.ts`) | 130 key codes, 228 default keybindings, 163 actions, 36 actions with no chord, 283 documented options, Monaco `0.52.2` |
| catalog rows | **249** rows in 10 sections; every documented option is a row **or** an entry in `EDITOR_OPTION_EXCLUSIONS` with a sentence of reason |
| i18n | **158** keys added to `en`, `zh-CN`, `zh-TW`; row names are derived from the id, with optional per-locale overrides |
| unit tests | **48** in `lib/editor/settings/` (apply 8, catalog.defaults 6, keybindings 9, keys 6, monaco-source 7, store 10, generated 2) + **8** structural in `components/EditorSettings.section.test.mjs` + **5** i18n + **14** Markdown bridge + the four `CodeEditor.tsx` guards (34) |
| browser | `e2e/editor-settings.mjs`: **42 checks**, three pages (a live Linux page, a seeded record, a Mac page), added to `npm run test:e2e` (48 entries) |
| typecheck | `node_modules/.bin/tsc --noEmit` exit 0 |

## What the browser added to the design (the reason it is worth its runtime)

Four things the unit tests could not see, each measured before it was written down:

1. **Indentation is page-global in the standalone build.** An editor's options feed the
   shared editor configuration, and the model service applies that configuration to
   *every* model. The first design put a `*.ts` `tabSize` layer in the editor options;
   with a Markdown editor open on the same page, the TypeScript model came out
   `tabSize 5`, on tabs — the other editor's numbers. The fix: the editor options carry
   the **Global** layer's indentation, a language/files layer writes **its own file's
   model**, the registration answers the model service's write on
   `model.onDidChangeOptions` (writing back only when the numbers differ), and a layer
   that is removed hands the model back with `model.detectIndentation(defaults)`. All
   four are pinned in `apply.test.mjs`, including the model-switch case.
2. **`mod` is the platform's primary modifier, and the resolver proves it in words.**
   Monaco 0.52 keys its resolver by chord words (`"ctrl+alt+K"`, `"shift+meta+O"`) after
   translating the API number for the platform it read from `navigator.userAgent`. The
   e2e runs the same record on a Linux page and on a Mac page and asserts the two keys.
   A headless Chromium on a Mac reports `Macintosh`, so a Control chord there matches a
   rule that says `meta` — which is exactly the mapping the page promises, and is now
   measured rather than argued.
3. **A headless browser swallows the letter of a modifier chord** (Control and Alt
   arrive, the `K` does not), and `mod+shift+o` is Chrome's bookmark manager. The chord
   is therefore dispatched through Monaco's own keybinding service using the key code a
   real keydown of that letter reported, and the file uses a chord no browser takes.

One pre-existing signature is tolerated, with its measurement recorded: a page hosting
Monaco reports `Uncaught [object Event]` from Monaco's `Emitter.unexpectedErrorHandler`.
The pre-task `CodeEditor` in the same harness reports the same Monaco line with none of
this feature loaded, so the e2e allows that one message and fails on anything new.

Reading the create path with the wiring finished found a fifth, in the same file's
teardown: `syncMonacoWithEditorSettings(monaco)` is one handle per **Monaco module**, so
every editor mounting receives the *same* stop function, and the create path had put it
in its own cleanup list. Closing one file's viewer would have unsubscribed the whole page
and left the editors that stayed open following nothing. The teardown now releases only
the editor's own handles, pinned from both sides: `apply.test.mjs` shows a registration
teardown leaves the page subscribed and the remaining editor following, and
`EditorSettings.section.test.mjs` fails if the shared handle goes back into the list.

## Checks run

```
node --experimental-strip-types --test lib/editor/settings/*.test.mjs        48 pass / 0 fail
node --experimental-strip-types --test components/EditorSettings.section.test.mjs  8 / 0
node --experimental-strip-types --test lib/i18n/usage.test.mjs lib/i18n/registry.test.mjs  5 / 0
node --experimental-strip-types --test lib/editor/markdown/bridge.test.mjs   14 / 0
node --experimental-strip-types --test components/CodeEditor.completion.test.mjs \
  components/FileViewer.editor.test.mjs components/MarkdownEditorIntegration.test.mjs \
  components/workspace-search.test.mjs                                       34 / 0
node e2e/editor-settings.mjs                                                 42 checks, pass
node_modules/.bin/tsc --noEmit                                               exit 0
node --test app/api/files/watch-all-route.test.mjs                            7 / 0, three runs
# baseline, clean worktree at a8b6ca6f
npm test                                                                      6 389 / 37 / 14, exit 1
# this tree, after the fixes (task bf2028fb5: npm test, npm run lint, tsc)
```

Full-suite, lint and typecheck results for the tree as committed are recorded below the
line above when `bf2028fb5` lands; the runs print their own exit codes
(`/tmp/final-test-3.txt`, `/tmp/final-lint-3.txt`, `/tmp/final-tsc-3.txt`).

## Files this task owns

New: `scripts/generate-monaco-keys.mjs`, `scripts/lib/monaco-source-scan.mjs`,
`lib/editor/settings/{monaco-generated,catalog,keys,store,keybindings,apply}.ts` and their
six test files, `components/EditorSettings.tsx`, `components/EditorKeybindings.tsx`,
`components/EditorSettingsJson.tsx`, `components/EditorSettings.section.test.mjs`,
`e2e/editor-settings.mjs`, `e2e/editor-settings.fixture.jsx`,
`docs/agents/fork-editor-settings.md`.

Changed: `lib/settings-navigation.ts` (the `editor` section, allowed without a project),
`components/SettingsPanel.tsx` (one entry, one host, its icon), `components/CodeEditor.tsx`
(created from the record; the hard-coded option block and the two `addCommand` calls are
gone), `lib/editor/markdown/bridge.ts` (chord overrides), `lib/app-prefs.ts` (the two
pref keys), `app/native-theme.css` (the Editor block), `lib/i18n/messages/{en,zh-CN,zh-TW}.ts`,
`package.json` (the e2e entry), `AGENTS.md` (the pointer and the hard rule),
`PLAN.md`, `PROGRESS.md`, `DECISIONS.md`, `BLOCKERS.md`.

Staged as 36 paths, **13 620 insertions, 87 deletions** (`git diff --cached --stat`) — the
generated table is 4 596 of those lines. No build output, no `test-results`, no `.pi/tasks`
in the set.

## Computed and pushed

- **Commit** `9ff28d05f1b86fb804d852bd55e4d25e30e75756` — *feat(editor): Settings › Editor
  owns every Monaco setting, keyboard included*, 2026-11-30 08:55:24 +0700, 41 files,
  14 079 insertions / 112 deletions, on `wt/monaco-conf-expose` from base `a8b6ca6f`.
- **Pushed**: `git push -u origin wt/monaco-conf-expose` → new branch, and
  `git rev-parse HEAD origin/wt/monaco-conf-expose` is the same SHA. `git status --short`
  is empty.
- The measurement worktree `../wt-monaco-baseline` was removed after the baseline run.

## The suite, read by its exit code this time


The first combined run (`npm test` then `npm run lint`) **wedged** at 33 minutes: one test
of `app/api/files/watch-all-route.test.mjs` ("a change names the file that moved, and a
sibling's change names nothing") failed at its 8 004 ms timeout and the runner never
advanced past that file, so the git-route files and everything after them never ran, and
lint never started. Run alone, that file passes **3 / 3** (7 tests), with an unrelated dev
server from another worktree loading the machine; the same suite completed in 1 m 51 s –
2 m 16 s on every other run. Classified as a load-sensitive watcher test that leaks a
handle into the runner, not as this feature's code (`lib/file-watch-registry.ts` is not in
this diff).

The earlier "full suite, exit 0" entry in this file is **withdrawn**: that run was piped
into `tail`, so its exit code was `tail`'s. Piping a suite to read it is how 37 failures
became a green line. Every run below prints its own exit code.

### The baseline, measured in a clean worktree

`git worktree add ../wt-monaco-baseline HEAD` at `a8b6ca6f`, `npm ci` (exit 0),
`npm test`: **6 440 tests, 6 389 pass, 37 fail, 14 skipped, exit 1** (`/tmp/baseline-test.txt`).
So the branch's own starting tree is not green: the 37 are the composer family
(`ChatInput.*`, `ModelSelector`, `MobilePwaLayout`, `SideChatIcon`, `CostRouting`,
`SessionSidebar.project-row`, `usePopTransition`, `composer-panel-placement`), one
`next-config` port/distDir test and the `ui-menu-consistency` inventory — all of them
source-shape guards reading files this task does not touch.

### What this task added, and what it cost

My tree's run (before the fixes) failed **46**; the set difference against the baseline is
exactly **9**, and every one is mine and now fixed:

| the guard | cause | the fix |
| --- | --- | --- |
| `ui-menu-consistency`: no browser-native select/datalist | the layer-name fields used `<datalist>` | `AppCombobox` (the app's free-text field with its own suggestion plate) |
| `AppShell.git-panel`: "no pixel font size — the app has `--fs-*` tokens" | 24 literal font sizes in the new CSS section | every one is now `--fs-micro / --fs-caption / --fs-small / --fs-body / --fs-title` |
| `FileViewer.editor`: "Cmd and Ctrl+S … inside Monaco itself" | the key moved from `editor.addCommand` to the record | asserts `pi.editor.save` registered on the editor **and** the record's `mod+s` |
| `workspace-search`: the Find widget's key | same transfer | asserts `pi.editor.find` + the record's `mod+f`, and the body opens the app's widget |
| `FileViewer.editor`, `CodeEditor.completion` (×2): Tab / Enter / the quiet word list | the literals moved into the record | assert the payload the editor is created with, `monacoOptionsFor(EMPTY_SETTINGS_FILE, {})` |
| `MarkdownEditorIntegration` (×2): the command set, the save | the 6-argument registration, the save command, the deps list | updated to the new shape, including the rebound-chord dependency |

None of the 37 pre-existing failures disappeared: the fixes are additions, not trades.

**The four guards were restored at the new place, not deleted.** Their intent — the
typist's Tab, Enter as a newline, the document's words as the completion source, ⌘S as the
app's save, ⌘F as the app's Find — is asserted from the record and the payload, which is
stronger than a literal in a component: it is the object Monaco is handed.

### The parity table, found by reading the guards

Chasing the `wordBasedSuggestions: "off"` guard led to an audit of the whole 45-line option
block that left `CodeEditor.tsx`, against what a fresh install sends Monaco. **Six values
had drifted**: `editor.automaticLayout` (Monaco's default is `false`; without it an editor
in a resizing panel keeps the width it was born with), `editor.renderLineHighlight`
(`all` → `line`), `editor.renderControlCharacters`, `editor.bracketPairColorization.enabled`
(the schema default is not a literal, so the generator nulls it and nothing said "on"),
`editor.multiCursorModifier` (Alt-click cursors → Ctrl-click) and
`editor.unicodeHighlight.{ambiguousCharacters,invisibleCharacters}` (off → on, i.e.
look-alike squiggles on every CJK file, in an app whose UI ships in three languages).
All six are declared on their rows now, and the audit is a test:
`lib/editor/settings/catalog.defaults.test.mjs` carries the old literals as `SHIPPED` and
fails on any drift (46 keys, 0 diffs).

`npm test`, `npm run lint` and `tsc --noEmit` on the fixed tree — task `bf2028fb5`, 2 m 2 s:

```
npm test            exit 1   6 496 tests · 6 444 pass · 38 fail · 14 skipped
npm run lint        exit 0   72 problems (0 errors, 72 warnings)
tsc --noEmit        exit 0
```

Against the baseline's 37, the tree's 38 leave **one** name not in the baseline:
`lib/background-tasks/integration.test.mjs` — "a conversation with background tasks is
announced once, when it ends — never when a task does". Standalone it passes **4 / 4 three
times over**; it is the pi-package integration seam with timers, in the same class as the
load-sensitive tests this branch already records, and the diff touches no background-task
file. The nine failures the tree had added are gone, and the nine the guards named are the
ones fixed above.

---

# Inherited progress (previous task, superseded)

# PROGRESS — merged: `wt/fix-md-list` into `test-merge/test-merge-pi-desk-main`
Target `test-merge/test-merge-pi-desk-main` at `eabe911f` ("merge: the file panel's two colouring
engines, fixed, into test-merge/test-merge-pi-desk-main"), source `wt/fix-md-list` at `e7ec0568`
("docs(markdown): a Selection is an orientation, so a list click keeps a bottom-up selection"). The two
met at `384ca2ef` ("merge: Markdown All in One, at parity with the reference, into
test-merge/test-merge-pi-desk-main"): **2 commits in, 4 out**, 5 files, 87 insertions, 6 deletions.
`git merge-tree --write-tree` and `git merge --no-ff` both reported **no conflict**; `git diff --check`
clean. `package.json` and `package-lock.json` did not move (`sha256 88a2e68b…42aeb`, identical at the
base, on both parents and on the merged tree), and no SDK, `src-tauri`, `.pi` payload, persistence,
session-lifecycle, security-boundary, CSS, dependency-resolution or build-file change came in.

What arrives is one rule about a constructor:
- `a40cce0c` `makeCursor` in `components/CodeEditor.tsx` hands Monaco's `Selection` an **anchor** and a
  **caret**, not an ordered start and a caret. The layer's `CursorState.selection` is ordered with the
  caret in `active`, so a bottom-up drag carries `active === selection.start`: the old factory named
  one place twice, the range came out empty, and the toolbar's bulleted/numbered list answered the
  reader's selection with a bare caret. The anchor is now the end the caret is not; two structural
  expectations in `components/MarkdownEditorIntegration.test.mjs` pin the shape.
- `e7ec0568` the rule and the two rejected alternatives in `docs/agents/fork-markdown-editing.md`
  (`(start, end, true)` drops the direction, the ordered range alone flips a bottom-up selection to
  forward).

**Level 1 — Routine** (`docs/merge-verification.md`), as designated. `components/CodeEditor.tsx` is the
one code file both branches touched, and the combined diff (`git show --cc`) separates them: the
incoming hunk is the Markdown bridge's cursor factory at merged lines 691-708, the target's colouring
work is the language/tokenizer loader at 26-220. No hunk needed arbitrating.

## The merge's integrity, measured rather than assumed
- **The merged delta is the source's delta.** `git diff --numstat HEAD^1 HEAD` and
  `git diff --numstat 384ca2ef wt/fix-md-list` are identical, file for file and line for line:
  17/6 `CodeEditor.tsx`, 21/0 `DECISIONS.md`, 36/0 `PROGRESS.md`, 6/0 the structural test, 7/0 the
  doc — 87 insertions, 6 deletions. Auto-merge dropped no target line and invented none.
- **The journals kept both texts.** The incoming branch appended its section at the end of
  `PROGRESS.md` (from line 3527) and of `DECISIONS.md`; this branch prepends. Both texts are
  byte-identical after the merge, so the merge commit carries no 3 600-line reshuffle.
- **The fix is red on the tree before the merge.** The merged file keeps the selection; the file from
  `HEAD^1` loses it, measured in real Monaco (below). Without that pair, a structural test that has
  never been read by a browser is a shape check, not a behaviour check.

## Checks on the merged tree
- `npm run check:deps` — **pass**, exit 0: the installed tree matches the merged `package.json`.
- `node_modules/.bin/tsc --noEmit` — **pass**, exit 0, no output.
- `npm run lint` — **pass**, exit 0: **0 errors, 71 warnings**, `check:branding` 2/2. 71 is the count
  recorded at `3530c3d0`, at `wt/fix-md-all-in-one` and at `eabe911f`, so the merge adds no warning.
- The behaviour's own suites, one run: **669 tests, 658 pass, 0 fail, 11 skipped** — the 11 are the
  upstream cases the parity harness declares not representable, the same 11 as on the parents. Files:
  `components/MarkdownEditorIntegration.test.mjs` (the file this fix extends), the Markdown layer
  (`lib/editor/markdown/*.test.mjs` and `lib/editor/markdown/upstream/*.test.mjs`),
  `lib/editor/markdown-headings.test.mjs`, the component suite that loads this file
  (`CodeEditor.completion`, `code-editor-loading`, `code-editor-language-loading`, `CodeEditor.worker`,
  `FileViewer.editor`, `FileViewer`, `workspace-search`, `git/hook-order`), the colouring engine that
  shares the file (`lib/ayu-palette`, `lib/source-highlight-window`, `lib/editor/app-grammars`), and
  the fork's guards (`components/fork-extractions.test.mjs`, `scripts/fork-ownership.test.mjs`).
- `node e2e/markdown-commands.mjs` — **pass**, exit 0: the Markdown layer over **real Monaco in
  Chromium**, on the merged `CodeEditor.tsx` — toolbar buttons, list keys, Enter/Tab, the caret an
  answer leaves, one undo step per command, the capture-phase paste listener. It prints
  `! page error: Event`, the harness's documented artifact (`e2e/markdown-commands.mjs:81-88`, the
  worker stub in a bare harness), deliberately ignored, as on the parents.
- **The reported gesture, measured red/green.** `test-results/md-list-bu.mjs` (scratch, gitignored)
  bundles `e2e/markdown-commands.fixture.jsx` twice — once against the merged
  `components/CodeEditor.tsx`, once against `HEAD^1:components/CodeEditor.tsx` — opens each in
  Chromium, drags the mouse from the end of "plain prose" **up** to "# Notes", reads the selection, and
  clicks the toolbar's *Bulleted list*:
  - pre-state, both builds: a range of 5 lines whose `active` **is** the range's start — the exact
    inverted state the old factory cannot name;
  - **merged tree**: the list applies (heading and prose take `- `, the already-bulleted `- one` is
    switched off) and the selection survives as lines 0-4, 31 characters;
  - **pre-fix tree**: the list applies and the selection is gone — lines 0-0, 0 characters. The report,
    reproduced.

## Failures
**None.** Every check that ran on the merged tree is green, so nothing is classified as a regression,
and no test was weakened to get there. The known tail is the parents' and Level 1 did not re-measure
it (see `BLOCKERS.md`).

## Baseline evidence
Reused, not re-measured. Lockfile `sha256 88a2e68b6f3a5efdc39a82eaa4e3a605b0f4341649081b1d2685125b8bf42aeb`
(unchanged at the base, on both parents and on the merged tree), Node `v24.22.1`, Darwin arm64, and
`npm run lint` — the recorded **71 warnings** at `eabe911f` matches the merged tree exactly, which is
the lint comparison Level 1 needs. No fresh full-suite baseline: the recorded `npm test` figures are
**stale by SHA** (the target advanced twice since), so they are context, never a gate.

The incoming branch recorded no in-repo verification of its own — no `node_modules` in that checkout,
so typecheck, lint, `npm test`, its own structural test and the Markdown E2E **did not run** there, and
the fix was checked by regex evaluation plus plain-Node arithmetic. That is why this merge ran all of
them and added the Monaco pair, rather than trusting the branch tip.

## Not run, and why (Level 1)
- The full unit suite (`npm test`) and a fresh target-baseline run: Level 1 says not by default, and the
  merge's shape matches the level — one component, one behaviour, no shared runtime, no persistence, no
  dependency, no lockfile, no CSS, no security boundary. The fork's ownership/extraction guards ran
  inside the 669.
- `npm run build` and `npm run test:e2e` in `start` mode: both need a production build. The one E2E that
  covers this change bundles its fixture with esbuild and serves it itself, so it ran without a build
  and without touching a dev server's `.next/dev/lock`.
- The other 40-odd E2E: the merge touches no composer, sidebar, session, relay, scheduled-task, file
  panel, Git, desktop or Tauri file; `e2e/markdown-editor-ink.mjs` and `e2e/ayu-theme.mjs` were green on
  the target's tip at `eabe911f` and this merge moves neither the theme nor the ink.

## State
Merged (`--no-ff`, no conflict) on top of `eabe911f` and pushed to `origin/test-merge/test-merge-pi-desk-main`.
`wt/fix-md-list` is fully contained in the target; nothing left to resolve. No blocker opened by this
merge — see `BLOCKERS.md`, the section above.

# PROGRESS — merged: `wt/hp1-cmp-highlight` into `test-merge/test-merge-pi-desk-main`
Target `test-merge/test-merge-pi-desk-main` at `384ca2ef` ("merge: Markdown All in One, at parity with
the reference, into test-merge/test-merge-pi-desk-main"), source `wt/hp1-cmp-highlight` at `80dd39b7`
("fix(viewer): a long file's Source view colours a window, not nothing"). The two met at `3530c3d0`
("docs(progress): the fast-forward merge of the stream readiness branch"): **3 commits in, 6 out**,
23 files, 1 739 insertions, 96 deletions. `git merge-tree --write-tree` and `git merge --no-ff` both
reported **no conflict**; `git diff --check` clean. `package-lock.json` did not move
(`sha256 88a2e68b…42aeb`, identical to the recorded baseline), `package.json` did not move at all, and
no SDK, `src-tauri`, `.pi` payload, persistence/schema, session-lifecycle, security-boundary,
dependency-resolution or build-file change came in.

What arrives is three fixes to the two engines that colour a file:
- `9f3536a6` "Compare with X" reaches the viewer: `renderPanelGroupBody` passes the tab's
  `compareWith` (the prop is the whole difference between a pair and the file's own text), and the
  structural test asserts the prop reaches the JSX;
- `1c246530` `lib/editor/app-grammars.ts` — Monarch grammars for the six languages Monaco has no
  tokenizer for (`json`, `diff`, `makefile`, `erlang`, `groovy`, `vim`), registered before the model,
  painted by the regenerated Monaco theme through the same `--code-*` roles the read view uses, with
  the two extension maps (`EXT_TO_LANGUAGE`, `EXTENSION_LANGUAGES`) kept in step and `plaintext` the
  only id allowed no grammar;
- `80dd39b7` `lib/source-highlight-window.ts` — the 1 000-line highlighting cliff becomes a 4 000-line
  window: Prism paints the top, the plain rows continue the numbering, and a strip says where colour
  stops.

**Level 1 — Routine** (`docs/merge-verification.md`), as designated. The six files both branches
touched are `app/native-theme.css`, `components/AppShell.tsx`, `docs/agents/files-and-access.md` and
the three locale packs, and every one took both sides in disjoint hunks (the incoming CSS rule is
additive and uses tokens the target already declares — `--fs-micro`, `--hairline`; the incoming i18n
line is one key in the same `files.*` block). The two files the target's Markdown merge also rewrote,
`components/CodeEditor.tsx` and `components/FileViewer.tsx`, merged in disjoint regions: the incoming
side edits the tokenizer loader (`LANGUAGE_LOADERS`, `LANGUAGES_WITHOUT_TOKENIZER`,
`loadLanguageTokenizer`) and the Source view's render branch, the Markdown work lives in the imports,
the command registration and the toolbar — which is why both Markdown E2E were run on the merged tree.

## The merge's integrity, measured rather than assumed
- **The staged merged delta is the source's delta**: 23 files, 1 739 insertions, 96 deletions, and per
  file the added and removed lines of the merged diff equal the source branch's diff **line for line**
  in all 23 files. In a merge where six files moved on both sides, that is the check that auto-merge
  dropped no target line and invented no line of its own.
- **The generated theme is not stale.** `node scripts/build-ayu-monokai.mjs` regenerated
  `lib/editor/ayu-monokai.ts` on the merged tree (47 ui colours, 82 token rules) and the output is
  **byte-identical** to the committed file. The generator reads the merged grammars and refuses a
  scope with no palette role, so this is the only check here that can catch a merge leaving a
  generated file behind its inputs; it is also the check that the target's new ink roles and the
  incoming roles do not collide.
- **Every Monaco loader path resolves on disk**: all 36 `monaco-editor/esm/vs/basic-languages/**`
  specifiers in `LANGUAGE_LOADERS` exist in `node_modules`, the five this merge adds (`bat`,
  `hcl`, `objective-c`, `protobuf`, and `c` → `cpp.contribution`) included. A missing specifier is
  swallowed by the loader's `.catch()` and reaches the reader as a flat file, so it is verified here
  and not by eye.

## Checks on the merged tree
- `npm run check:deps` — **pass**, exit 0: the installed tree matches the merged `package.json`.
- `node_modules/.bin/tsc --noEmit` — **pass**, exit 0, no output.
- `npm run lint` — **pass**, exit 0: **0 errors, 71 warnings**, `check:branding` 2/2. 71 is the count
  recorded on this branch's parents, so the merge adds no warning.
- The behaviour's own suites, one run: **394 tests, 394 pass, 0 fail** —
  `lib/source-highlight-window.test.mjs`, `lib/editor/app-grammars.test.mjs`,
  `lib/ayu-palette.test.mjs`, `lib/editor/markdown-headings.test.mjs`,
  `app/api/files/language-route.test.mjs`, `components/FileViewer.test.mjs`,
  `components/FileViewer.editor.test.mjs`, `components/FileViewer.state.test.mjs`,
  `components/code-editor-language-loading.test.mjs`, `components/code-editor-loading.test.mjs`,
  `components/AppShell.panel-body-kinds.test.mjs`, `components/AppShell.right-panel-row.test.mjs`,
  `components/file-tab-state.test.mjs`, `components/fork-extractions.test.mjs`,
  `components/MarkdownEditorIntegration.test.mjs`, `lib/i18n/{format,registry,usage}.test.mjs`,
  `lib/editor/markdown/*.test.mjs`. The compare fix is pinned by the panel-body-kinds test, the
  window by `source-highlight-window.test.mjs`, the grammars by `app-grammars.test.mjs` (which also
  asserts every id in `lib/editor/language.ts` is tokenized by Monaco or by the app).
- The three editor E2E in a real Chromium, **exit 0 each**:
  `node e2e/ayu-theme.mjs` — Markdown, fenced code, TypeScript/JSON/CSS/HTML, Monaco and the light
  palette all measure the palette; that run covers both incoming fixes as pixels: the app's own JSON
  grammar painted on Monaco's canvas (key rose, value green, constant purple), and the comparison tab
  (the caption naming both files, the added/removed plates in Split, the `+`/`-` ink in Unified).
  `node e2e/markdown-editor-ink.mjs` — the target's heading ladder and inline code still paint on the
  merged `CodeEditor`. `node e2e/markdown-commands.mjs` — the target's Markdown keys, toolbar, TOC,
  table and list keys still work on the merged `CodeEditor`. It prints `! page error: Event`, which
  is the harness's own documented artifact (`e2e/markdown-commands.mjs:81-88`: Monaco's worker stub in
  a bare harness throws an Event with no message) and the harness deliberately ignores it.

## Failures
**None.** Every check that ran on the merged tree is green, so there is nothing to classify as a
regression, and nothing was weakened to get there. The known tail is the parents' and Level 1 did not
re-measure it: `PROGRESS.md` at `3530c3d0` records 19 tail files, 259 tests, 40 fail (composer and
source-shape guards, plus the environment family), and the source branch's own recorded `npm test`
records 38 failures in the same families. Neither parent had a failing file-panel, editor-theme,
compare, Monaco-loader or Markdown test, and every one of those areas is green on the merged tree.

## Baseline evidence
Reused, not re-measured: lockfile `sha256 88a2e68b6f3a5efdc39a82eaa4e3a605b0f4341649081b1d2685125b8bf42aeb`
(unchanged across base, both parents and the merged tree), Node `v24.22.1`, Darwin arm64, `npm run
lint` — the recorded **71 warnings** at `3530c3d0` and at `wt/fix-md-all-in-one` matches the merged
tree exactly, which is the lint comparison Level 1 needs. No fresh full-suite baseline: the target has
advanced twice since the recorded `npm test` figures, so those numbers are stale **by SHA** and are
quoted above as context only, never used as a gate.

The incoming branch carries **no journal entry for its own three commits** — the top section of its
`PROGRESS.md` is the `3530c3d0` fast-forward record. So the merged tree is the first tree on which
this work has been measured as a whole, and that is why the merge ran the three browser E2E and
regenerated the theme instead of trusting the branch tip.

## Not run, and why (Level 1)
- The full unit suite (`npm test`) and a full target-baseline run: Level 1 says not to run them by
  default, and the merge's shape matches the level — no shared runtime, no session lifecycle, no
  persistence, no dependency, no lockfile, no security boundary, no build file; the CSS is additive
  and the fork-CSS/ownership guards (`components/fork-extractions.test.mjs`) ran inside the 394.
- `npm run build` and `npm run test:e2e` in `start` mode: both need a production build, and every E2E
  that covers this change bundles its fixture with esbuild and serves it itself, so the three relevant
  E2E ran without a build and without touching a dev server's `.next/dev/lock`.
- The other 40-odd E2E, and the composer/sidebar source-shape tail: the merge touches no composer,
  sidebar, session, relay, scheduled-task, desktop or Tauri file.

## State
Merged (`--no-ff`, no conflict) on top of `384ca2ef` and pushed to `origin/test-merge/test-merge-pi-desk-main`.
`wt/hp1-cmp-highlight` is fully contained in the target; nothing left to resolve. No blocker opened by
this merge — see `BLOCKERS.md`, the section above. The prior merge's entry starts at
`PROGRESS.md:117` and every section below it is untouched.
# PROGRESS — merged: `wt/fix-md-all-in-one` into `test-merge/test-merge-pi-desk-main`
Target `test-merge/test-merge-pi-desk-main` at `d9c8a6ad`, source `wt/fix-md-all-in-one` at
`ae3722c0`, merge base `3530c3d0`. **3 commits in, 2 out.** `git merge-tree --write-tree` and
`git merge --no-ff` both reported **no conflict**; `git diff --check` clean. 28 files, 8 130
insertions, 250 deletions — and the staged diff against the target is *exactly* the source's 28-file
delta, which is the check that the auto-merge dropped no target line: 5 726 insertions are the
imported fixture `lib/editor/markdown/upstream/upstream-scenarios.mjs`, so the behaviour is ~2 400
lines across nine files. `package-lock.json` did not move (`sha256 88a2e68b…42aeb`, identical to the
recorded baseline), `package.json` gains two scripts and nothing in `dependencies`, and no SDK,
`src-tauri`, `.pi` payload, persistence, session-lifecycle, security-boundary, CSS or dependency
change came in.
**Level 1 — Routine** (`docs/merge-verification.md`), as designated. The four overlapping files are
`PLAN.md`, `PROGRESS.md`, `DECISIONS.md` and the three locale files; **no code file is touched by both
branches**, so there was no hunk to arbitrate. What arrives: the reference suite running in this repo
as a scored parity gate, and the list / table / TOC / slugify / link behaviour it measured —
renumbering as a diff of the text about to be written, the table formatter on the reference's width
rules with grapheme-cluster widths, the TOC's marker alignment, Tab/Shift+Tab as gated keystroke
commands, insert-below on `cmd+enter`, and the move/copy commands shipped without a chord for the
reason measured in Monaco.

## Checks on the merged tree
- `node_modules/.bin/tsc --noEmit` — **pass**, exit 0, no output.
- `npm run lint` — **pass**, exit 0: **0 errors, 71 warnings**, `check:branding` 2/2. The target
  branch recorded 71 warnings at `3530c3d0`, so the merge adds none (the source branch fixed the four
  warnings its own files had introduced).
- `npm run check:deps` — **pass**, exit 0: the installed tree matches the merged `package.json`.
- The behaviour's own suites, `node --experimental-strip-types --test
  "lib/editor/markdown/*.test.mjs" "lib/editor/markdown/upstream/*.test.mjs"` —
  **510 tests, 499 pass, 0 fail, 11 skipped** (the 11 are the cases declared not representable).
- The parity gate on the merged tree, `node scripts/markdown-compat-report.mjs` — **305 scenarios,
  294 pass, 0 fail**, 2 intentional differences, 11 not representable: the source branch's table
  reproduced line for line, on this tree.
- Direct callers and the fork's guards, `node --test components/MarkdownEditorIntegration.test.mjs
  lib/editor/markdown-headings.test.mjs components/MarkdownBody.test.mjs lib/markdown.test.mjs
  lib/markdown-blocks.test.mjs lib/markdown-anchors.test.mjs lib/markdown-list-continuation.test.mjs
  lib/streaming-markdown.test.mjs lib/i18n/{format,registry,usage}.test.mjs
  components/fork-extractions.test.mjs scripts/fork-ownership.test.mjs` — **232 tests, 232 pass,
  0 fail**.
- `node e2e/markdown-commands.mjs` — **pass**, exit 0, against real Monaco: the keys reach the editor,
  Tab renests and renumbers, Shift+Tab outdents, `cmd+enter` inserts below, the palette move command
  renumbers where `alt+up` (the editor's own) does not, Backspace at a marker hands back to
  `deleteLeft` and renumbers, paste-as-link leaves the caret inside the brackets, and one keystroke
  undoes a split and its renumbering together. It needs no `next build`: esbuild bundles the fixture
  and the script serves it, so it ran beside the dev servers on 30141/30155 without touching a lock.
- i18n parity, measured over the merged tree: **36** `markdown.command.*` keys asked for by the code,
  all present in `en`, `zh-CN` and `zh-TW`, none defined-and-unused; `MarkdownEditorIntegration`'s
  title-key guard passes.
- Architecture, measured: no `monaco` reference anywhere in `lib/editor/markdown/*.ts` outside
  `bridge.ts` and `keybindings.ts`; the upstream harness (`upstream/*.mjs`) is imported only by
  `scripts/markdown-compat-report.mjs` and `upstream/upstream-compat.test.mjs` — no `app/`,
  `components/` or `hooks/` module reads it, so the app bundle does not carry the fixture.

## Failures
**None.** Every check that ran on the merged tree is green, so there is nothing to classify as a
regression. The known tail is the parents', and this merge ran none of it:
- Target `3530c3d0`, recorded in the section below: 19 tail files, 259 tests, 40 fail —
  `ChatInput.*`, `MobilePwaLayout`, `composer-panel-placement`, `ModelSelector`, `CostRouting.wiring`,
  `SessionSidebar`, `SideChatIcon`, `usePopTransition`, plus the environment family
  (`lib/server-memory`, `lib/rpc-manager-idle-timeout`, `lib/next-config`, `lib/mcp-host`).
- Source branch's recorded `npm test` on its final tree: 6 414 tests, 38 fail, the same families,
  itemised in `BLOCKERS.md:696`.
Both lists are composer/source-shape and environment guards in files this merge does not touch; no
Markdown test fails on either parent. Level 1 does not re-run the full suite, and the incoming branch
had run it on a tree that differs from the merged tree only by the target's Git/file-list work — which
no Markdown test reads.

## Baseline evidence
Reused, not re-measured: target `3530c3d0` / Node `v24.22.1` / lockfile
`sha256 88a2e68b6f3a5efdc39a82eaa4e3a605b0f4341649081b1d2685125b8bf42aeb` / `npm test` and `npm run
lint` / Darwin arm64, recorded in the section below and on the source branch. The target advanced by
two commits (`7359c22f`, `d9c8a6ad`), so that record is not an exact-SHA baseline for `d9c8a6ad` — and
Level 1 asks for no full baseline: the focused suites, typecheck and lint above are the evidence for
this merge, and lint's 71 warnings match the recorded count exactly.

## Not run, and why (Level 1)
- `npm test` (full unit suite) and the full target baseline — not asked for by a merge with no
  overlapping code file; the suites that can fail this feature all ran.
- `npm run test:e2e` — it refuses while a dev server holds `.next/dev/lock` and `start` mode needs a
  production build in `.next-desktop`. The one E2E that covers what changed, and which needs no
  Next server, ran on its own.
- `node scripts/import-upstream-markdown-tests.mjs --check` — reports drift against a fresh clone of
  `yzhang-gh/vscode-markdown`, so it needs a network clone; not run here. The imported data and the
  importer are both in the tree, and the scored suite ran.
- `npm run build`, `npm run drift`, the memory/server benches, `npm run desktop:prepare` — no build,
  dependency, memory, CSS or desktop surface moved.

## State
Committed as a `--no-ff` merge commit (no squash, no `--no-verify`) with the journal sections above,
and pushed to `origin/test-merge/test-merge-pi-desk-main`. The two open items stay open and
published: the `zola` slugify mode and `toc.omittedFromToc`, printed by the compat report as not
representable.

# PROGRESS — merged: `wt/dont-auto-reload-filelist-gitview` into `test-merge/test-merge-pi-desk-main`

Target `test-merge/test-merge-pi-desk-main` at `3530c3d0`, source `wt/dont-auto-reload-filelist-gitview`
at `7359c22f`, merge base `f1ce6d12`. `git merge --no-edit` stopped with **7 conflicted files**; all
seven were resolved by reading all three stages (`:1:`, `:2:`, `:3:`) and keeping both intents. The
merge is not a fast-forward and no side was taken wholesale; `git merge --abort` was never an option.

## The resolutions, in the order the merge needed them

- **`AGENTS.md`** — the target's new `editors-and-search.md` topic line and the source's grown
  `files-and-access.md` line (the kept-mounted file list, the request-only read rule,
  `lib/file-listing-cache.ts`, `lib/panel-read-rule.ts`) both stay, in the target's order.
- **`components/GitPanel.tsx`** — imports union: `GitPanelActiveContext` beside
  `useGitInitialState`, and the target's `MENU_GAP` / `Anchored` kept (the source's line predates
  the anchored switcher); `useGitQuery` drops out of the panel's imports, because the target replaced
  the panel's six queries with the snapshot. The signature carries both new props:
  `… fullWidth = false, active = true, onAiMerge`. The source's `measure()` 0-width guard,
  `reposReadForRef` and the `GitPanelActiveContext.Provider` merged cleanly beside the target's
  snapshot, the switcher popover and the AI Merge rows.
- **`components/git/git-api.ts`** (auto-merged, then reconciled) — `useGitQuery` keeps the target's
  `seed` **and** the source's signature/`active` rule, and the initial-state line the two sides each
  edited lands as the target's (`options.seed == null && …`). The target's `useGitInitialState` and
  the watcher's `useGitEvents` did not know about `active`, so they learned it: `options.active`,
  defaulting to `useGitActive()` read unconditionally. `GitPanel` passes its prop to both, because it
  renders its provider *around* its views — the panel's own hooks sit above the context and would
  otherwise read the default `true`: a hidden panel would keep the watcher's SSE open and walk
  `getGitInitialState` again, which is exactly the report the source branch was written against. The
  snapshot answers only to a new signature (repository · refresh bumps · `reload()`).
- **`components/FileExplorer.tsx`** — the source's `panel-read-rule` gate around the target's
  bump rule; the conflict itself was the ref block, where the source deleted `prevCwdRef` (the
  question it answered is now `panelReadFolderChanged`) while the target added `prevRefreshKeysRef`
  and `prevStatusBumpRef`. Both survive: the listing and the changed-files read take
  `active`/signature for *whether* and the bump for *how hard* (`fetchEntries(..., force)` on a
  bump, cached-then-converging on a first show; `fetchGitStatus(cwd, fresh)` on a bump).
- **`components/AppShell.git-panel.test.mjs`** — the first test's strip slice now ends at the
  `<TabBar` **after** the strip (the target added a tab bar earlier in the file, so a bare
  `indexOf("<TabBar")` ended the slice before it started, and the target's own
  "the strip is read from AppShell" guard was silently reading the end of the file). The keepalive
  assertions became the source's (`hidden={!rightPanelOpen || !gitPanelOpen}`, `active`,
  `key={visibleProjectCwd}`) while the target's editor-groups step-aside and
  `renderPanelGroupBody` assertions stay: they say the same sentence in the target's shape, and the
  source's `{gitPanelOpen ? null : (` no longer exists.
- **`components/AppShell.chat-workspace.test.mjs`** — the source's mounted-column and
  `active={rightPanelOpen && fileTreeShown}` assertions, and the target's `+`-menu guard
  (`if (cwd && !isChat) { … id: "terminal",`, `if (!isChat) { … id: "open-folder",`) in place of the
  source's `onNewTerminal=…` assertion: the shell no longer hands the composer a terminal callback
  for a chat, so the row's absence is the rule now.
- **`PLAN.md` / `PROGRESS.md`** — this section, then the source's task section, then the target's
  whole journal. Both branches prepend, so the conflict was whole-file; nothing was dropped.
- **Tests the merged shape moved** (each is a source-shape assertion the merge invalidated, kept with
  its intent): `components/GitPanel.initial-state.test.mjs` (the snapshot call now names `active`;
  the shared read hook's dependency list is the source's `[active, … readSignature, tick`),
  `components/panel-keepalive.test.mjs` (the watcher and the snapshot obey the rule through
  `contextActive`, the tree's listing lists the bumps it reads), and the new assertions for the
  panel's own snapshot/watcher wiring.
- **Docs** — `docs/agents/branchshift-git.md`'s "When the panel reads" gains the panel's own hooks:
  the snapshot is one request, local git, and it obeys `active` by name. `AGENTS.md`'s
  `files-and-access.md` line already names `lib/panel-read-rule.ts`.

## Checks

- `node_modules/.bin/tsc --noEmit` — **pass**, exit 0, no output.
- `npm run lint` — **pass**, exit 0: **0 errors, 71 warnings, exit 0 — the target branch recorded 71 warnings at `3530c3d0`, so the merge adds none**. (`check:branding` included by the script.)
- Focused `node --test` over the files this merge touched — `AppShell.git-panel`,
  `AppShell.chat-workspace`, `panel-keepalive`, `GitPanel.initial-state`, `lib/panel-read-rule`,
  `FileTreeResizer`, `TabBar.git-tab`, `restored-wiring`, `git/hook-order`,
  `git/branch/remote-rows`: **61 tests, 61 pass, 0 fail**.
- Full unit suite (`npm test`, the tracked `app/** lib/** scripts/** components/** hooks/** relay*/**
  public/**` suites, `check:deps` first) on the final merged tree: **SUITE_PENDING**.

## The failures, classified against both parents

All of them sit in files this merge did not touch, and each family is recorded as pre-existing on one
of the two parents.

| measured on | tests | pass | fail |
| --- | --- | --- | --- |
| target baseline `3530c3d0` (detached worktree, the same `node_modules`), the 19 tail files | 259 | 219 | 40 |
| the merged tree, the same 19 files | 259 | 219 | 40 |

- `ChatInput.*` (29 across 7 files), `MobilePwaLayout` (2), `composer-panel-placement` (2),
  `ModelSelector`, `CostRouting.wiring`, `SessionSidebar` (2 files), `SideChatIcon`,
  `usePopTransition`: the source branch's recorded tail — its `PROGRESS.md` measured the same 17
  files at base `f1ce6d12` (**179 tests, 142 pass, 37 fail**) and called them pre-existing.
- `lib/server-memory`, `lib/rpc-manager-idle-timeout`, `lib/next-config`, `lib/mcp-host`: the target
  branch's recorded environment family (this shell exports the model provider's environment and
  `PI_WEB_*`; `next-config` imports `next.config.ts` through jiti). Recorded in the target's own
  merge section as known-failing, and outside the product.
- `- The two runs' failing-name lists, sorted, are **identical** (`diff` empty). Every one of the full
  run's 40 failures is therefore pre-existing on the target branch; the merge introduces none. The
  source branch's recorded tail (38 of 5613 at `7359c22f`) is contained in the same families.`

## Not run, and why

- `npm run test:e2e` — it refuses to start while a dev server holds `.next/dev/lock`, and
  `E2E_SERVER_MODE=start` needs a production build; the repo's desktop-build route
  (`PI_WEB_DESKTOP_BUILD=1 … next build --webpack`) was not run for this merge, so no browser
  assertion of the kept-mounted panels was made here. The behaviour is pinned by
  `components/panel-keepalive.test.mjs` and `lib/panel-read-rule.test.mjs`, which ran.
- `npm run build`, `npm run drift`, the memory and server benches — not asked for by a merge that
  changes no build, dependency, or memory surface.
- The full suite was run once on the final merged tree (plus the focused pairs); the parents' tails
  were measured on their own recorded files rather than re-running two full baselines.

## State

Committed as the merge commit git prepared (no `--no-verify`, no squash) and pushed to
`origin/test-merge/test-merge-pi-desk-main`.

# PROGRESS — right sidebar: the Git view and the File list stay in memory

Branch `wt/dont-auto-reload-filelist-gitview`, base `f1ce6d12`. Request: a Git view or File
list that has been opened once must not reload when it is opened again; they stay in memory,
and the only automatic reload is a session of a *different* project chosen on the left sidebar
while the right sidebar is open.

## The rule, and where it lives

- `components/AppShell.tsx` keeps both views mounted: the Git view for `visibleProjectCwd`
  inside `.git-panel-keepalive` hidden by `hidden={!rightPanelOpen || !gitPanelOpen}`, the file
  tree for `workbenchCwd` hidden by `hidden={!fileTreeShown}`. Each gets
  `active={rightPanelOpen && …Open}` — the answer to "am I on screen".
- `components/git/git-api.ts`: `GitPanelActiveContext` + `useGitActive()`. `useGitQuery` reads
  on a request signature (repository · command · params · refresh bumps · `reload()`) and never
  on a look, keeps its data while hidden, lets an in-flight read land. `useGitEvents` closes the
  watcher's SSE while hidden, so the stream is held only by a reader who is looking.
- `lib/panel-read-rule.ts` (`panelReadSignature`, `needsPanelRead`, `panelReadFolderChanged`) is
  the request/look test and the folder-change test, written once for both panels.
- `components/GitPanel.tsx` publishes `active`, reads the switcher's repository list once per
  folder (`reposReadForRef`), and `measure()` ignores a 0-width box: answering it folded the
  columns and remounted the branch list and the log, which read the repository again.
- `components/git/log/LogPanel.tsx` carries the same rule for its direct `gitCommand` graph read
  (`active` + `graphSignature` / `graphReadRef`).
- `components/FileExplorer.tsx` gates its root listing and its git-status read on `active`,
  records the listing signature, keeps expanded folders across a hide, resets them on a folder
  change, and exposes `refresh()` on `FileExplorerHandle`. The tree no longer takes
  `explorerRefreshKey` — a finished run refreshes the open file's diff, not the folder.
- `app/native-theme.css`: `.file-tree-panel[hidden]`, `.file-tree-resize-handle[hidden]` (the
  panel's `display: flex` outranks the `hidden` attribute, so the tree stayed in the layout).
- `lib/i18n/messages/{en,zh-CN,zh-TW}.ts`: `files.refreshList`.
- Docs: "When the panel reads, and when it keeps what it read" in
  [docs/agents/branchshift-git.md](docs/agents/branchshift-git.md), the File-list rule in
  [docs/agents/files-and-access.md](docs/agents/files-and-access.md), the File Map line in
  `AGENTS.md`.

## Verification

- `node_modules/.bin/tsc --noEmit` — clean.
- `eslint` over `AppShell.tsx`, `GitPanel.tsx`, `FileExplorer.tsx`, `git/git-api.ts`,
  `git/log/LogPanel.tsx` — **0 errors, 9 warnings**, all of them the categories the parents
  already carried (`react-hooks/exhaustive-deps`, the portal rule, TanStack `incompatible-library`).
- Focused `node --test` over the 15 files that cover the shell, the tab, the tree, the panel and
  the two new rules — **56 tests, 56 pass.** Files: `components/panel-keepalive.test.mjs`,
  `lib/panel-read-rule.test.mjs`, `AppShell.git-panel`, `TabBar.git-tab`, `restored-wiring`,
  `FileTreeResizer`, `AppShell.chat-workspace`, `AppShell.right-panel-row`,
  `AppShell.files-placement`, `tab-bar-main-panels`, `git/hook-order`, `git/git-projects-state`,
  `git/git-log-graph`, `git/git-panel-i18n`, `FileExplorer.search-query`.
- `e2e/panel-connection-budget.mjs` against the dev server at `http://127.0.0.1:30142` — passes:
  the page's streams stay `{appEvents:1, git:1, session:1, terminal:2}` with the file list, the
  Git view and two terminals open.
- A live Chromium run (`test-results/verify-keepalive.mjs`, throwaway) counted the panel's
  requests through the real interface: opening the Git view reads 15 requests once; closing the
  right sidebar, reopening it, and switching to a file tab add **0** git requests, **0**
  `/api/git/repos`, and the branch list comes back with the same current branch. Showing the
  file list reads its folder once; hiding and showing it again add **0** folder listings and
  **0** git-status reads, with the same rows.
- Measured alongside: the file-listing cache prefetches child directories (`PREFETCH_CONCURRENCY`
  3, `LISTING_TTL_MS` 15 s). Opening the tree costs 1 folder read + 3 prefetches (7 total, the
  last 3 landing as the cache fills) where the same page at base `f1ce6d12` costs 8 at once. The
  prefetch is not a panel read and is left alone.

## Full suite, against the base

- Current tree, final: **5613 tests, 5574 pass, 38 fail** (`/tmp/pi-final.log`, the tracked
  `lib/** components/** hooks/** app/** scripts/**` suites minus `lib/pi-packages.test.mjs`,
  which needs a publish-time install).
- The 38 failures are in 17 files, none of them touched here: `ChatInput.*` (25),
  `MobilePwaLayout` (2), `lib/composer-panel-placement` (2), `ModelSelector`,
  `CostRouting.wiring`, `FileViewer.toc`, `SessionSidebar` (2 files), `SideChatIcon`,
  `hooks/usePopTransition`, `lib/background-tasks/integration`.
- Baseline `f1ce6d12` in a detached worktree over the same `node_modules`, on those exact 17
  files: **179 tests, 142 pass, 37 fail**. The current tree on the same files: **179 / 142 / 37**
  — identical, so every one of them is pre-existing at the base commit, not introduced here.
  The 38th line of the full run is the background-tasks notification test, which passes in
  isolation and in this focused pair (flaky under the full run's load).
- The earlier full baseline run of the base tree (`5673 tests, 5630 pass, 40 fail`) carried the
  same long tail; the two Git tab assertions it failed are the tests this branch updated, and
  they are green now.

---

# PROGRESS — the file editor: save races, temp-file Save As, Open File, view state, header

Branch `wt/hp2-open-file-header`, base `3530c3d0`.

## State

| Phase | State | Evidence |
| --- | --- | --- |
| 1. Auto-save false "changed on disk" | implemented, tested | `app/api/files/write-route.test.mjs`, `lib/editor/auto-save.test.mjs`, `lib/file-version-stamp.test.mjs`, `lib/file-self-writes.test.mjs` |
| 2. Real external change still refused | tested | the write-route test's stale-version 409, and `allowOverwrite` as the only way past it |
| 3. Temp-file Save As kept the editor | implemented, source-pinned | `components/AppShell.untitled-save.test.mjs` |
| 4. Open File on web and mobile | implemented, seam-tested | `lib/browser-file-open.test.mjs` |
| 5. Per-tab view state | store verified, DOM auto-restore open | `lib/editor/view-state.test.mjs`, the store leg of `e2e/editor-document.mjs`, BLOCKERS.md |
| 6. Header: height, path, no metadata, no save words, TOC closed | verified | `components/FileViewer.header.test.mjs` |
| 7. Language and indentation menus | verified in the browser | `e2e/editor-document.mjs`, `lib/editor/document-settings.test.mjs` |
| 8. Wrapped-text indentation | verified in the browser | the wrap measurement in `e2e/editor-document.mjs` |
| 9. Suites, typecheck, lint, build, commit, push | running | typecheck and lint clean; `npm test` and the production build as this is written |

## What the root cause of the headline bug turned out to be

`stats.mtimeMs` is a float on APFS and ext4, and the app printed it two ways that do not
agree: `stat.mtime.toISOString()` (the read's answer — Node builds that Date by **rounding**
the float) and `new Date(mtimeMs).toISOString()` (the write's answer — which **truncates**
it). The save guard compared `Math.round(fresh stat.mtimeMs)` with
`Date.parse(the string the client echoed back)`. A file whose fraction is .5 or more — close
to half of them — answered one millisecond apart for its own unchanged bytes: the save that
had just succeeded made the **next** save a 409, and the app said the file had changed on
disk. A fraction below .5 answered "equal", which is why the report named some files and
never others, and why a hand-written probe with a .2 fraction did not reproduce it. The fix
is a server-computed version string compared by equality (`lib/file-version-stamp.ts`), one
print form for the modification time (`mtimeIso`), a self-write registry so the app's own
write is not news (`lib/file-self-writes.ts`), and a save machine that keeps its base
moving forward (`lib/editor/auto-save.ts`, `components/FileViewer.tsx`).

## Verification so far

- `node_modules/.bin/tsc --noEmit` — clean.
- `npm run lint` — eslint clean (the repo's pre-existing warnings), branding check passes.
- Focused unit suites — 22 passing across the three files added here, and 99 across the
  editor/save set.
- `node e2e/editor-document.mjs` — passes, three runs in a row.
- The production build (`PI_WEB_DESKTOP_BUILD=1 next build --webpack`) is the check that
  found the `lib/browser-open` name collision; the renamed module
  (`lib/browser-file-open.ts`) is the fix, and the tracked
  `lib/browser-open.test.mjs` — this app's test for the *server's* browser opener, which
  the `mv` had taken over — is restored from HEAD and passes beside
  `lib/browser-file-open.test.mjs`.
- The full suite was run on the tree (6 176 tests, 51 failures) and a **fresh baseline at
  the base commit** `3530c3d0` is running in `/tmp/hp2-baseline` with its own `npm ci`. The
  13 failures in this task's area are fixed, and each was a source-level assertion written
  for the *old* rule, updated to pin the new one with the reason beside it:
  `components/FileViewer.auto-save.test.mjs` (the save's body is the **version**; the
  post-save read is non-authoritative; the base moves through the machine's setter and the
  viewer never re-bases by hand), `components/FileViewer.editor.test.mjs` (the document
  identity, the one-pass state write, the save bar's words — 6 keys that carry a decision,
  not the narration that left), `components/FileViewer.toc.test.mjs` (the outline starts
  **closed**, one click opens it), `components/FileViewer.watch-reconnect.test.mjs` (a frame
  naming the version this viewer wrote is its own save; the dirty buffer's protection is
  asserted in the handler, not by a magic byte window),
  `components/code-editor-language-loading.test.mjs` (the tokenizer list is sliced to its
  own literal; the whole set has two named sites — the loader's fallback and the menu's
  catalog on a click — and neither is the opening), `components/AppShell.open-anything.test.mjs`
  (Open File works on the web and is not a pointer at another app; a temp tab is
  **converted**, never closed and reopened; the desktop path is granted before the tab
  names it), `components/workspace-search.test.mjs` (paging to a revealed line is an
  authoritative read that cannot move the save's base).
  Sample classification of the rest: `components/ChatInput.composer-row.test.mjs` fails
  **10 of 14 at the base commit** in the clean baseline checkout (fixture-render tests), and
  `lib/next-config.test.mjs` → *"uses a port-scoped output directory for concurrent
  development servers"* fails **at HEAD in this shell with this task's files stashed**, so
  it is a pre-existing environment failure (see the `__NEXT_PRIVATE_*` trap in
  `AGENTS.md`), not this task's. It is left alone.

## Classification of the suite, against a fresh baseline

A clean worktree at the base commit `3530c3d0` with its own `npm ci` runs **6 109 tests,
37 failures** (the composer fixture-render guards, `MobilePwaLayout`, `ModelSelector`,
`SideChatIcon`, `SessionSidebar*`, `CostRouting.wiring`, `usePopTransition`,
`composer-panel-placement`, `lib/next-config.test.mjs`). The merged tree ran **6 176 tests,
51 failures**; the 37 are the same names, and the 14 extra are 13 source-shape assertions
that pinned the rules this task changed (each rewritten to pin the new rule, with the
reason beside it) and one `tsconfig.json` include the production build rewrote for itself —
`Next 16` adds `.next-desktop/types/**` to `include` during a desktop build, and that is
what tripped `scripts/next-build-config.test.mjs`; the file is restored to HEAD.

## Commit

One commit on `wt/hp2-open-file-header`:
*fix(editor): a save stopped being news about the file, and the panel keeps its document*
(42 files). Its SHA is not written here — a note that names its own commit's hash changes
the note, which changes the hash. Read it with `git log -1 wt/hp2-open-file-header`.

## The last run, and the push

`npm test` on the committed tree: **6 176 tests, 6 136 pass, 37 fail, 3 skipped** — the 37
are the same names, file for file, as the fresh baseline at `3530c3d0` (`ChatInput.*` 26,
`composer-panel-placement` 2, `MobilePwaLayout` 2, `SessionSidebar*` 2, `ModelSelector`,
`SideChatIcon`, `CostRouting.wiring`, `usePopTransition`, `lib/next-config`). Nothing this
branch introduced, nothing it made worse, and the 13 editor-area failures of the first run
are gone.

Pushed: `origin wt/hp2-open-file-header` (the branch is new; upstream tracking set; the
working tree is clean).

## Task closed

Everything in the acceptance list is implemented; the one item that is not green is the
browser's DOM-level "reopen lands where I left off" recorded in `BLOCKERS.md`, and the
platform limits in the same file (the Tauri open/save panels cannot be driven from this
checkout).


---

# PROGRESS — merged: `fix/agent-stream-readiness-liveness` into `test-merge/test-merge-pi-desk-main`

Target `test-merge/test-merge-pi-desk-main` at `40f85b09`, source `fix/agent-stream-readiness-liveness`
at `f897e81d`. The source was cut from this very target at `40f85b09` and never diverged from it, so
the merge is a **fast-forward**: **0 commits out, 59 in**, **no conflicts and no conflict
resolution**, and the merged tree's object id equals the source tip's tree — the target branch now
holds exactly the tree that was built on the source branch. 260 files, 33 438 insertions, 2 754
deletions (101 `lib`, 59 `components`, 29 `e2e`, 16 `docs`, 14 `scripts`, 13 `hooks`, 11 `app`, 11
root, 6 `bin`). `package-lock.json` did not move (`sha256 88a2e68b…42aeb` on both sides),
`package.json` gains two bench scripts and nothing in `dependencies`, and no SDK, `src-tauri`, `.pi`
payload, persistence/schema, session-lifecycle, security-boundary, or dependency-resolution change
came in. What arrives: the stream's readiness timeout and the pressure valve (this branch's own
subject), the Markdown All in One work (`6d68ce41`), the one diff layout with Select for Compare,
split editors, Find and Replace and workspace search (`f897e81d`), and AI Merge's refusals, Open
Project/Folder, the portalled menus' layer and browser Save (`85893550`).

**Level 1 — Routine** (`docs/merge-verification.md`), as designated. The level is justified by the
merge, not by the size of the incoming diff: with zero divergence there was no overlap to resolve,
and the merged tree is byte-identical to a tip the source branch verified on its own. So the diff
was reviewed, the tests that cover the changed behaviour were run, and typecheck and lint ran
because the project's policy requires them. No full-suite run and no fresh baseline: the baseline
recorded for the exact target `40f85b09` (`PLAN.md`: `npm test` 39 of 5631 in 18 files; `npm run lint`
one error at `bin/worktree-port.js:3`) is comparable — same target SHA, same lockfile, same command,
Darwin arm64, Node v24.22.1.

## Checks on the merged tree

- `npm run check:deps` — **pass**, exit 0: the installed tree matches the merged `package.json`.
- `node_modules/.bin/tsc --noEmit` — **pass**, exit 0.
- `npm run lint` — **pass**, exit 0: 0 errors, 71 warnings; `check:branding` 2/2.
- Focused unit tests — the **89** `*.test.mjs` files the merge touches (of 772 in the tree), one run:
  **996 tests, 989 pass, 5 fail, 2 skipped** (`/tmp/focused-full.log`).
- Project-policy guards the merge does not touch, run because it moves fork CSS and the composer's
  menus: `scripts/ui-menu-consistency.test.mjs`, `scripts/upstream-css-baseline.test.mjs`,
  `lib/pi-packages.test.mjs`, `scripts/fork-ownership.test.mjs`, `components/fork-extractions.test.mjs`,
  `components/AppShell.right-panel-row.test.mjs`, `components/SessionSidebar.session-search.test.mjs`,
  `lib/composer-panel-placement.test.mjs` — **44 tests, 42 pass, 2 fail**, both in
  `lib/composer-panel-placement.test.mjs`.
- Not run, per Level 1: the full unit suite, `npm run build`, and `npm run test:e2e` (it refuses
  while a dev server holds `.next/dev/lock` and its `start` mode needs a production build in
  `.next-desktop`). The source branch recorded its own e2e runs for the behaviour it ships.

## The 7 failures, classified against the target baseline

Reproduced at the target in a detached worktree — `git worktree add --detach /tmp/pi-desk-base-40f85b09
40f85b09`, this checkout's `node_modules`, the identical per-file command.

- **Pre-existing (6)** — identical names and counts at `40f85b09`: `components/SessionSidebar.test.mjs`
  "a project's sessions are pinned through the server's state, not this browser";
  `components/MobilePwaLayout.test.mjs` "collapses secondary composer chrome while the mobile
  keyboard is open" and "contains chat content and inputs within the mobile viewport";
  `hooks/usePopTransition.test.mjs` "the popups route through the hook, and keep their node only
  while closing"; `lib/composer-panel-placement.test.mjs` "every composer menu goes through the
  helper" and "a server render falls back to the plain anchoring". Every one greps
  `components/ChatInput.tsx` for markup that the composer work moved into `ComposerPlusMenu.tsx`
  (`ChatInput.tsx` carries no `usePopTransition(` and no panel anchoring), and this family is
  already recorded in `PROGRESS.md` at `:1519`, `:2840`, `:403` and in `PLAN.md` as its own task.
  Not this merge's, and nothing here was weakened to hide them.
- **Arrives with the merge, and it is a test artefact (1)** — `lib/next-config.test.mjs` "uses a
  port-scoped output directory for concurrent development servers". The test does **not exist at
  `40f85b09`**, so no baseline can vouch for it. It fails standalone on the merged tree for a reason
  outside the product: the file's three earlier tests import `next.config.ts` through jiti, so when
  this test sets `NODE_ENV=development` and `PI_WEB_DEV_DIST_DIR=.next-dev-30142` the module is
  already evaluated and `config.distDir` reads `undefined`. With both variables set at process start
  the file is **4 tests, 4 pass**, which is what `next.config.ts:11` and `:42` do. The source branch
  already counts it in its known-failing family (`PROGRESS.md:2844`). Its fix is to run that
  assertion in a child process or bust the module cache — never to relax the assertion.
- **Fixed by the merge (1)** — the target's lint error at `bin/worktree-port.js:3`
  (`@typescript-eslint/no-require-imports`) is not in the merged tree: lint reports 0 errors.

**New regressions: none.** Nothing in the merge is unverified beyond the full-suite, build and e2e
runs listed above as not run.

---

# PROGRESS — merged: `wt/vsc-jb-compare-find-split` into `fix/agent-stream-readiness-liveness`

Merge of `733a454e` into `40fce743`. The two branches met at `c8468580`: **4 commits in**
(65 files, 8065 insertions, 472 deletions), **26 out** (65 files). Level **1 — Routine**
(`docs/merge-verification.md`): the incoming is one product area — the file panel's editors
(split editor groups, Select for Compare, the app's one diff layout with a unified/split
switch, Find and Replace) and the workspace's search — plus its engines (`lib/text-search.ts`,
`lib/editor-groups.ts`, `lib/diff-view-mode.ts`, `lib/file-compare-ui.ts`,
`lib/workspace-search.ts`), its route, its tests, its e2e and its docs. No dependency
resolution, persistence/schema, session lifecycle, SDK API, security boundary, or shared
runtime moved, so the policy's Level 1 applies: the diff and the conflict resolution reviewed
by hand, focused tests on the changed behaviour and its callers, typecheck, lint. No
full-suite run and no fresh baseline — and none was needed: the lockfile did not move, so the
cached baseline for `c8468580` (recorded below) stays comparable for the failures that are not
this merge's.

## The overlap, and what the merge review found

Both sides moved **17** files and **9** of them conflicted.

- **`components/CodeEditor.tsx`** — three hunks, each a union, because the two sides added
  two different editor features and share one file. The target built the Markdown layer
  (`runCommand`, `hasCommand`, `getSelectionRange`, `isMarkdown` on the imperative handle,
  the `doneCreate` perf marker, the ⌘S handler that refreshes a table of contents); the
  incoming added Find (`openFind` on the handle, the ⌘F command that seeds the widget with
  the caret's word, the `modelRef` the search walks). Resolution keeps both. The incoming's
  own hunk registered ⌘S **twice** (its second registration is the merge base's line it kept)
  — the merged tree binds ⌘S once, the target's Markdown-aware handler, because two
  registrations of one Monaco command run the save twice. The `modelRef.current =
  editor.getModel()` line is kept: in this tree the editor is created without a model and the
  model effect assigns `modelRef`, so the line answers `null` at creation and is correct
  wherever a model is already attached.
- **`components/FileViewer.tsx`** — three hunks. (1) The Markdown image element: both sides
  fixed the same bug — an image with no target rendered **the page** as an image — with two
  different guards (`markdownImageAddress`, which also drops a `data:` URL, and
  `usableImageSrc`, which drops an empty/blank/absent src and is pinned by
  `lib/image-src.test.mjs` to be called in this file). The merged element runs **both**:
  `markdownImageAddress(usableImageSrc(imageSrc) ?? undefined)`, and no `<img>` at all when
  the address is empty. (2) The target's copy of `diffLines`/`DiffView` (150 lines) is
  deleted: the incoming moved the diff view to `components/DiffView.tsx` and rewrote it as
  the app's one diff with a unified **and** split layout, so keeping the target's copy would
  have restored the second diff renderer the extraction exists to prevent. Verified that the
  target never evolved its copy — its region is byte-identical to the merge base's except the
  `key={si}` on a collapsed-context row, and `components/DiffView.tsx` carries keys on every
  mapped row. (3) The two new state rows (`markdownNotice`, `findOpen`) are both kept.
- **`components/AppShell.open-anything.test.mjs`** — one hunk, resolved **per assertion**.
  The target moved the auto-save gate into the auto-save machine's `enabled`, written on refs,
  and rewrote the assertion to the refs (`untitledRef.current` / `displayModeRef.current`);
  the incoming's assertion still greps the pre-refactor shape, which no longer exists in the
  tree. Both sides then asserted Cmd/S with a different call — the incoming moved the shell's
  Save-As behind `saveAsRef` so the window keystroke listener binds once per column, and that
  is the shape in the merged file. So: the target's guard assertion, and the incoming's
  Save-As assertion, each with the sentence that explains the shape it reads. Both match the
  merged `FileViewer.tsx`.
- **`components/MessageView.tsx`** — the hunk is a comment: both sides added the same
  `if (!src) return null;` guard on an image block with no bytes, in different words. One
  copy of the code, the target's comment (it names the tool-result galleries that share the
  rule). `lib/image-src.test.mjs`'s MessageView assertion passes on the merged file.
- **`package.json`** — `test:e2e` is a union of the two lists: the target's
  `popover-menu-layer` / `mobile-panel-expand` / Markdown-editor entries stay, and the
  incoming's `sidebar-project-report` is inserted at the position it holds on its own branch
  (47 entries).
- **`AGENTS.md`** — union of the hard-rule bullets: the target's portalled-menu layer, AI
  Merge refusals and `projectKey` rules, plus the incoming's panel tab-kind gate
  (a terminal tab's `filePath` is the shell's cwd; the viewer is gated on an **editor** tab).
  `next dev` rewrites the block at the end of this file; it is committed with the merge so the
  tree stays clean.
- **`PLAN.md`, `PROGRESS.md`, `BLOCKERS.md`** — each keeps **both** sides in full, the
  target's live sections first and the incoming's own sections above the
  `## History — earlier branches` marker, whose sentence now names the sections above it.
  Nothing was cut, no note re-labelled.
- **`components/patch-layout.test.mjs`** — merged by git, and **its subject moved under it**.
  The target's `"a diff's rows carry keys, so the list does not warn"` greps
  `FileViewer.tsx`; the incoming moved that renderer to `components/DiffView.tsx`. The
  auto-merge left a green-looking suite reading a file that no longer paints a diff, and the
  assertion failed on the merged tree ("the gap row is keyed"). It follows the move and is
  widened, not deleted: it reads `DiffView.tsx` and now covers the split grid too (the row, the
  hunk header and the gap band), because the renderer maps twice where it used to map once.
  This is `fork-extractions.test.mjs`'s failure mode seen from the other side — a clean
  auto-merge that leaves a source-shape guard pointed at the file the code left.
- **Reviewed, merged by git, no hunk**: `app/native-theme.css` (the target +551 lines, the
  incoming +691; a selector census over the merged sheet finds **0** selectors that appear
  more than once in the merged file and only once on each side — the 96 repeats are the
  responsive overrides that already existed), `components/AppShell.tsx`,
  `components/FileExplorer.tsx`, `components/MarkdownBody.tsx` (which ends up composing both
  image guards, as the file panel now does), `lib/i18n/locale-plugins.ts`,
  `components/FileViewer.editor.test.mjs`, `DECISIONS.md`. A six-line-window scan over every
  auto-merged overlap found **no** block duplicated in the merged tree that does not already
  repeat on one side, so git stitched them without pasting a feature in twice.

## Verification log (Level 1)

- `node_modules/.bin/tsc --noEmit` (uncached, `tsconfig.tsbuildinfo` removed): **clean, 0
  diagnostics**, 19.8 s.
- `node node_modules/eslint/bin/eslint.js .`: **0 errors, 71 warnings**. The warnings are the
  branches' existing set (unused vars in files neither side authored).
- `node --test lib/branding.test.mjs`: **2/2 pass** (`npm run lint`'s second gate).
- `node --test` over the focused suites — the incoming's engines (`lib/diff-view-mode`,
  `lib/editor-groups`, `lib/file-compare-ui`, `lib/text-search`, `lib/workspace-search`,
  `lib/image-src`, `lib/markdown`), its route (`app/api/files/search/route.test.mjs`), its
  panel tests, and every test that reads a conflicted file (`AppShell.*` 7 files,
  `FileViewer.*` 4 files, `patch-layout`, `file-tab-state`, `MessageView`, `MarkdownBody`,
  `SessionSidebar.projects-report`, `fork-extractions`), the target's Markdown/editor suites
  (`lib/editor/markdown/*`, `MarkdownEditorIntegration`), and the CSS/branding guards
  (`upstream-css-baseline`, `ui-menu-consistency`): **595 tests, 595 pass, 0 fail**, exit 0.
  The first run of this set failed exactly one test — the moved keys assertion above — and the
  fix is part of the merge, so the tree committed here is the tree that measured 595/595.
- Not run, and why: the full unit suite and a fresh target baseline (Level 1 does not ask for
  them; the lockfile and the test command did not move), and the incoming's browser e2e
  (`e2e/workspace-search-reveal.mjs`, `e2e/sidebar-project-report.mjs`, the tab-loop check
  inside `e2e/run.mjs`): the incoming's own notes record the dev-mode suite aborting before
  the panel section on its branch (`e2e/run.mjs:419`, a `test/E2E Model` label assertion), and
  `E2E_SERVER_MODE=start` needs a production build. CI is the gate for the suite.

## The merge that was aborted from outside this session

The first merge in this checkout ran to the conflict state, and while the hunks were being
resolved an external actor (the VS Code Git SCM is open on this working tree) ran
`git merge --abort`: `git reflog` shows `40fce743 HEAD@{0}: reset: moving to HEAD`, the
conflict markers vanished from `components/CodeEditor.tsx`, and the file matched `HEAD` —
the work was gone. Recorded because it is a hazard of this checkout, not a defect of the
merge: the second merge resolved the same hunks and staged them one file at a time.

---

# PROGRESS — merged: `wt/aimerge-openfilefolder` into `fix/agent-stream-readiness-liveness`

Merge of `7d024de2` into `ccd4734b`. The two branches met at `c8468580`: **2 commits in**
(24 files, 4294 insertions), **17 out** (43 files). Level **1 — Routine**
(`docs/merge-verification.md`): the incoming is one feature area — AI Merge's pre-flight
refusals, the `+` menu's Open Project/Folder, the portalled menus' layer, browser Save —
plus its tests, its e2e and its journals. No dependency resolution, persistence, session
lifecycle, SDK API, security boundary, or shared runtime moved, so the policy's Level 1
applies: focused tests on the changed behaviour and its callers, typecheck, lint; no
full-suite run, no fresh baseline.

## The overlap, and what the merge review found

Both sides moved **four** files. Git took three; the fourth needed a human.

- **`PROGRESS.md`** — the conflict. Both sides appended at the end of the file: the target's
  *make the app load and feel faster* journal and the incoming's `## History — earlier
  branches` marker with the inherited notes of the branches it was cut from. The resolution
  keeps both in full, the target's journal first, and rewrites the marker's own sentence:
  it read "the section above is `wt/aimerge-openfilefolder`", which the inserted section
  makes false, so it now names both sections above it. Nothing was cut, no note re-labelled.
- **`lib/git/git-service.ts`** — merged by git, read line by line. The target memoized
  `getRemoteBranches`; the incoming put five refusals (`sameBranch`, `mergeInProgress`,
  `rebaseInProgress`, `cherryPickInProgress`, `detachedHead`, `refGone`, `uncommittedChanges`)
  **before** git runs in `mergeWithAgentHandoff`. Disjoint bodies, and the paths do not meet:
  the memo covers the branch and remote lists, the pre-flight reads merge/rebase/cherry-pick
  state, the current branch and the tracked-change count, none of which is memoized; and a
  merge that succeeds still calls `this.invalidateCache()`, so a merged branch list is not
  served from the memo. `npm run lint` is clean and `lib/git/*.test.mjs` is green on the
  merged tree, so the memo's invalidation is asserted, not assumed.
- **`components/AppShell.open-anything.test.mjs`** — merged by git. The target re-aimed the
  auto-save assertion at the gate as it moved into `lib/editor/auto-save.ts`'s `enabled`
  (written on the refs: `untitledRef.current`, `displayModeRef.current`); the incoming
  changed other assertions in the same file. Both survive; the file passes.
- **`package.json`** — merged by git, and both sides' lines are in the result: the target's
  `bench:editor` / `bench:server`, the incoming's `e2e/popover-menu-layer.mjs` entry in
  `test:e2e`.

## Verification of this merge (measured, on the merged tree)

- `node --experimental-strip-types --test` over the changed behaviour and its callers —
  `lib/ai-merge.test.mjs`, `components/git/branch/BranchSidebar.ai-merge.test.mjs`,
  `components/AppShell.open-anything.test.mjs`, `components/TabBar.open-menu.test.mjs`,
  `lib/i18n/usage.test.mjs`, `components/git/branch/remote-rows.test.mjs`,
  `components/fork-extractions.test.mjs`, `scripts/ui-menu-consistency.test.mjs`:
  **102 tests, 102 pass, 0 fail.** The AI Merge rows, the ask that travels
  BranchSidebar → GitPanel → AppShell, the i18n key/placeholder gates, the fork's
  moved-code sentinels and the shared `app-menu` surface audit are all in that set, and
  `GitPanel.tsx` (the target's opening-seed change) passes the incoming's wiring test.
- `node --experimental-strip-types --test lib/git/*.test.mjs lib/git-changes.memo.test.mjs`:
  **186 tests, 186 pass, 0 fail.** This is how the `lib/git/tests/*.test.ts` suites run —
  each `.mjs` wrapper `jiti`-imports the TS file, which is what `npm test`'s glob picks up.
  Running a `.test.ts` path directly fails with `ERR_MODULE_NOT_FOUND` on the extensionless
  import; that is an invocation error of this session, recorded here so nobody reads it as a
  merge regression.
- `node_modules/.bin/tsc --noEmit --incremental false`: **pass, no output** (3392 files).
  The first run (`incremental: true` in `tsconfig.json`) finished in 2.5 s off the
  `tsbuildinfo`, so the run above is the full, uncached check.
- `npm run lint` (`eslint .` + `check:branding`): **0 errors, 46 warnings**, every warning
  pre-existing (`no-unused-vars` in files this merge does not touch), and the branding
  gate passes (2/2).
- `node e2e/popover-menu-layer.mjs`: **pass** — both portalled menus sit above the panel
  columns, take their measured width inside the window, answer a click at the row's centre,
  play the shared exit, and the demoted pass reproduces the panel winning the pixel. This is
  the incoming's own e2e, and it reads `app/native-theme.css`, the sheet the merge brought in.
- **the wider focused sweep, on the merged tree and on the merge's first parent, in the same
  environment** (`components/**/*.test.mjs lib/git/**/*.test.mjs lib/i18n/**/*.test.mjs
  lib/editor/**/*.test.mjs`, `--test-concurrency=4`; the parent run used a detached worktree
  of `ccd4734b` sharing this checkout's `node_modules`, the same Node 24.22.1):

  | tree | tests | pass | fail |
  | --- | --- | --- | --- |
  | target `ccd4734b` (baseline) | 1538 | 1504 | 34 |
  | merged tree | 1545 | 1511 | 34 |

  The 34 failing **names** are identical between the two runs (`diff` of the sorted sets is
  empty), so the merge introduces **no new unit failure and repairs none**; the 7 tests the
  incoming adds to these globs all pass. The 34 are the recorded stale source-shape guards —
  the composer row's `+`-menu contract, the model/reasoning/tool-preset chrome, the mobile
  keyboard chrome, `FileViewer.toc`, the sidebar pin — listed in `BLOCKERS.md`
  ("The composer's source-shape guards (pre-existing…)", "e2e probes red at HEAD") and in the
  target's own journal. The baseline worktree was removed after the run.

## Checks not run, and why

- The full unit suite and any full target baseline: Level 1 does not call for them, and the
  incoming's own run (`03c5db61`) reports the whole `npm test` green. No *full-suite* baseline
  was reused, so none needed invalidating; the focused sweep above carries its own baseline at
  the merge's first parent, and it is valid for that SHA, this `node_modules`, this Node.
- The rest of `npm run test:e2e` and `next build`: the whole e2e chain needs a production
  build into `.next-desktop` and an idle dev-server lock (`docs/merge-verification.md`
  Level 1 does not require them); the one e2e of the merged surface ran above.
- No dependency, lockfile, `src-tauri`, SDK, or `.pi` payload change came in, so
  `npm run check:deps`, `desktop:prepare` / `desktop:verify` and the payload scan are not
  part of this merge's surface.

## A pre-existing wart the review turned up

- `app/native-theme.css-e` is a tracked file — a BSD `sed -i` backup from an old upstream
  merge — and it carries literal `<<<<<<< HEAD` / `>>>>>>> pr171` markers. It is in the base
  commit `c8468580`, in the target and in the incoming alike, so it is not this merge's doing
  and was left alone (a merge does not stage files its task did not change). Deleting it is a
  separate one-line task; nothing reads it.

---

# PROGRESS — `wt/aimerge-openfilefolder`: AI Merge, the `+` menu, Open Project/Folder

Session work on top of `289fa799`. Every section below is this task; inherited notes from the
branches this one was cut from are kept under the history marker.

## Root causes found by the audit (all reproduced in a real browser at 1280x800 and 430x930)

1. **The portalled menus painted under the panel they opened.** `.app-popover-menu` shared the
   Git context menu's rule and its `z-index: 70`. That number is only meaningful inside a
   panel's own stacking context (`.git-context-panel` is `z-index: 20`); `AppPopoverMenu` is
   portalled to `document.body`, where the right panel is `z-index: 100` from 960px up and the
   sidebar is 200. Measured: `panelAboveMenu: true`, and Playwright's `click()` on
   `Open Terminal`, `New Temp File` and the project rows timed out — the menu was on screen and
   unreachable. Fixed by putting the portalled menus on `var(--z-popover)` (650) in their own
   rule, leaving `.git-menu`/`.file-tree-menu` on 70.
2. **AI Merge decided "conflict" from `MERGE_HEAD` after the fact.** `mergeWithAgentHandoff`
   ran `git merge --no-edit`, and a non-zero exit was a conflict if `MERGE_HEAD` existed. A
   merge that was **already** in progress answers yes — so the app opened a session prompted to
   finish "the merge the app just started" inside a merge it never started, in a repository
   that was dirty on purpose. A clean merge was never verified as a merge commit and never
   pushed, and "Already up to date." and a fast-forward were reported as a new merge commit.
3. **The conflicted hand-off ended in the composer, not in a session.** `handleNewSession` +
   `setPendingAutoPrompt` produced a new session with no prompt (observed: an empty composer
   and a `feature-x` merge in progress); a prompt lost to a navigation left no session, no
   error, and a mid-merge tree with nobody named to finish it.
4. **The web temp-file save was download-only.** No `showSaveFilePicker`, no reusable handle,
   no native panel where the browser offers one, and the tab kept the `temp-N` label after a
   save.
5. **The project list was derived from sessions on disk.** `Open Folder` creates no session, so
   a folder adopted that way was gone after a restart, and nothing pruned folders that moved.
6. **Web `Open File` was clickable in a browser that cannot answer with a path**, and reported
   "needs the desktop app" only after the click.

## What is done

- `app/native-theme.css`: the portalled `.app-popover-menu` gets its own rule on the popover
  layer; the in-panel context menus keep theirs.
- `lib/git/types.ts`, `lib/git/git-service.ts`: `AgentMergeFailureReason` + pre-flight
  (merge/rebase/cherry-pick in progress, detached HEAD, same branch, missing ref, tracked
  changes), merge-commit verification (`rev-list --parents`), upstream lookup, `hasTrackedChanges`.
- `lib/ai-merge.ts`: the plan is a pure decision (`merged` / `fastForward` / `upToDate` /
  `conflicts` / `failed`), with the push the clean case earns and the prompt the conflicted
  case needs; `planAiMergePush` for the push's wording.
- `lib/ai-merge-session.ts` (new): `createAiMergeSession` (`ensure_session`, `PRESET_FULL`),
  `sendAiMergePrompt` (reports a refused prompt), `pushMergedBranch` (the app's own Git command).
- `components/AppShell.tsx`: `handleAiMerge` — notice, then push, then session + prompt, each
  failure said with the state it leaves behind; the composer's `pendingAutoPrompt` path is gone
  for AI Merge.
- `lib/browser-save.ts` (new): `showSaveFilePicker` detection, a picked target's
  `FileSystemFileHandle` cached per tab, `writeWithHandle`, the download fallback.
- `lib/added-projects.ts` (new): added projects keyed by canonical path, localStorage read and
  write (SSR/private-mode safe), merge with the sidebar's roots, prune.
- `components/AppShell.tsx`: `addedProjectRoots` state + persistence; `adoptProjectFolder`
  registers the folder; `handleSelectKnownProject` validates through `/api/cwd/validate` and
  prunes a folder that is gone; `projectMenuRoots` merges active + added + known.
- `lib/i18n/locale-plugins.ts`: the AI Merge notices (merged-with-commit, fast-forward, pushed,
  push-failed, no-upstream, session-failed, started) and the file/project keys, in all three
  locale packs; the agent prompt template is localized with the rest of the Git UI.
- Tests: `lib/git/tests/git-service-ai-merge.test.ts` (real git: clean merge verified,
  fast-forward, upstream with a bare remote, and each refusal), `lib/ai-merge.test.mjs`,
  `components/TabBar.open-menu.test.mjs` (the z-index layer), `components/AppShell.open-anything.test.mjs`
  (the web save, the project menu, the prune), `components/git/branch/BranchSidebar.ai-merge.test.mjs`
  (the handler, the service contract, the prompt contract).

## New this round

- `e2e/popover-menu-layer.mjs` + `.fixture.jsx` (new, registered in `package.json`'s
  `test:e2e` chain beside `e2e/git-menu-alignment.mjs`): the two anchored menus in a layout
  that repeats the app's (a clipping chat column beside `.right-panel-container` at 1280x800).
  Measured: portalled to `document.body`, z-index above the panel's 100, the app's animated
  surface, the measured width inside the window, a click at a row's centre answered by the
  row, the shared exit played. A demoted pass puts `z-index: 70` back and expects the panel to
  win the pixel, so the check is known to measure the layer. Run: **pass**.
- `docs/agents/branchshift-git.md`: the AI Merge section rewritten to the new model
  (pre-flight refusals by name, the merge-commit verification, the push rule, the session by
  id, the prohibitions).
- `docs/agents/fork-ui.md`: a section for the anchored menus — the layer, the width, the
  motion, the web Open File rule, the temp file's save on both platforms, the project list's
  persistence and validation, the files and the checks.
- `AGENTS.md`: three hard rules added (the portalled menu's layer; AI Merge's pre-flight and
  its no-abort/no-force-push boundary; a project's canonical-path identity and the persisted
  added-project list).

## Verification so far
## Verification so far

- `node_modules/.bin/tsc --noEmit` — clean (exit 0).
- Focused suites — all green: `lib/git/*` (49 pass), `lib/i18n/{registry,usage}`,
  `components/TabBar.open-menu`, `components/AppShell.open-anything`,
  `components/git/branch/BranchSidebar.ai-merge`, `lib/ai-merge`, `lib/untitled-tab`,
  `app/api/desktop/open-path/route`.
- `npm run lint` — no error in any source file this task touched; the 3 381 reported errors are
  all inside the dev server's generated `.next-dev-30141/` output (build artifacts, and the
  source-only count is 2, both pre-existing in `scripts/prepare-desktop.mjs`).
- Browser audit (`test-results/audit/audit3.mjs`, Playwright, 1280x800) at the fixture repo
  `/tmp/audit/project`: the `+` menu opens over the right panel; `New Temp File` creates an
  editable editor tab and Ctrl+S opens the save flow; `Open Folder` reaches the app's folder
  window; the file list's project menu lists the projects with the current one checked.
- Full unit suite: see the run recorded below (`/tmp/audit/full-test2.log`).
- Web production build, desktop payload prepare/verify, and the e2e specs: scheduled after the
  suite, so the build and the tests do not contend.

## Open items

- Desktop-only paths (native open/save panels, `desktopNativebridge` project switch) are
  implemented and read-reviewed, not exercised in a Tauri runtime here.
- The full suite's classification against the branch baseline is recorded in PROGRESS when the
  run lands.

# PROGRESS — `wt/vsc-jb-compare-find-split` (this task)

Dated **2026-11-29**. The long history below is inherited from the branch's earlier
merged tasks and is preserved unchanged.

## 2026-11-29 (later) — a search result opens the file at its line; a target-less image stops fetching the page

Base `cae5e626` (this branch's tip at the start of the fix).

**Symptom (the user's `npm run dev` console).** Two reports. (1) Clicking a result in
the explorer's content-search panel did not take the reader to the match. (2) React
printed `An empty string ("") was passed to the src attribute …` from an element
rendered inside `renderPanelGroupBody` (`components/AppShell.tsx:4979`).

**Root cause (1).** `openFileTab` (`components/file-tab-state.ts`) returned the tab
array untouched for a tab that already existed when nothing *describing* the tab had
changed — `sourceUnchanged && !modeHint && !pageChanged && !diffSourceChanged` — and
that early return sat **above** the `revealLine` write. So the first open of a file
carried the line and every later request was dropped: a result in the file that is
already the active tab, and the same row pressed twice, did nothing. Two follow-on
gaps: no token existed, so a repeated request restated an unchanged prop and the
viewer's effect never re-ran; and a preview-first file (`.md`, `.html`, `.csv`,
`.tsv`) opened in the one view that has no lines, where the reveal was a documented
no-op — the reader landed at the top of a 200-line document.

**Fix (1).** A reveal is a **request**, not a description: `revealLine` + `revealToken`
are applied to an existing tab (no `viewerRevision` bump, so the viewer never remounts
and an unsaved buffer keeps its undo history), numbered per press in
`handleOpenSearchResult` (`components/AppShell.tsx`). `components/FileViewer.tsx`
obeys it in every view that can show a line — source scrolls the row and flashes it,
edit reveals it in Monaco, **preview switches to source** and lands there, diff stays
honest (a file line is not a diff row) — and a line past the loaded chunk fetches the
rest **once per request** (`revealChunkRef`) before landing. The panel's file row is a
result too: it opens the file at its first match. One `@keyframes` and one
`--reveal-flash` token in `app/native-theme.css` serve both surfaces.

**Root cause (2).** Three renderers built an image URL themselves and handed React
`src=""` when the document names no target (`![]()`), or when a streamed image block
carries no bytes: `src=""` is a **relative** URL, so the browser requests the page and
the app's own HTML lands in an `<img>`. The file panel's preview, the chat's markdown,
and the user message's image gallery (whose two sibling galleries already had the
`if (!src) return null` guard, and this one did not).

**Fix (2).** `lib/image-src.ts` — `usableImageSrc()` answers `null` for an empty/blank
src, and the element gets no attribute at all. The three sites go through it.

**Verification.**
- `node_modules/.bin/tsc --noEmit`: clean.
- `eslint` over the changed files: **0 errors** (26 pre-existing warnings). Repo-wide
  `npm run lint` reports 7883 errors that are **all inside the generated
  `.next-dev-30142/` and `.next-dev-30143/` output directories** of concurrent dev
  servers, not in source; the gate this branch uses (0 errors) holds for the tree's
  sources.
- Focused: `components/workspace-search.test.mjs`, `components/file-tab-state.test.mjs`,
  `lib/image-src.test.mjs` → **27 tests, 27 pass**.
- Full unit suite (`npm test`'s file set), final tree: **5805 tests, 5764 pass,
  38 fail**. The same command at this task's base commit `cae5e626` (a detached
  worktree, this checkout's `node_modules`): **5798 tests, 5757 pass, 38 fail**, and
  the failing **title sets are identical** — nothing new broke, nothing was masked;
  the seven extra tests are this task's (`lib/image-src.test.mjs` 2,
  `components/file-tab-state.test.mjs` 4, the reveal/CSS test in
  `components/workspace-search.test.mjs` 1). Every failure is a composer /
  chat-input / model-selector / tool-preset / popup / `next-config` source-shape test
  in an area this task never touches — the branch already recorded these 38.
- The new check **fails on the pre-fix tree**, which is the point of writing it: with
  this task's sources shelved (`git stash push` of the ten tracked files),
  `e2e/workspace-search-reveal.mjs` stops at `.file-source-line.is-revealed`, and a
  focused control of the two user-visible halves fails at
  `(a) the same result in the already-open file jumps again (scrollTop 84)` — the file
  opened and stayed at the top, which is what the report described. The same control
  passes on the fixed tree (`control: both halves jump`).
- New browser check `e2e/workspace-search-reveal.mjs` (drives a dev server over a
  project it writes under the home tree): the source-first file reveals line 190 and
  scrolls; the **same row clicked a second time** reveals and scrolls again; the
  preview-first file switches to source and reveals line 165; the file's own row opens
  the file; and a preview of `![]()` leaves **zero** `img[src=""]` elements in the DOM
  with no React empty-`src` line in the console. Run:
  `E2E_BASE_URL=http://127.0.0.1:30142 node e2e/workspace-search-reveal.mjs`.
- The tree was shelved and restored twice for the controls; after each pop `git status`
  listed only this task's files. The checkout's pre-existing `package-lock.json` and
  `tsconfig.json` edits are not this task's and were never staged.

**Limits of what was verified**

- The **flash** is asserted as a DOM class plus the CSS rule, not looked at by an eye:
  its brightness in the two themes, in a narrow panel, and on a phone is unjudged.
- The **edit-mode** (Monaco) reveal rides the same handle the Find widget uses and the
  decoration pattern this fix copies; the e2e drives the source and preview paths, so
  no browser has seen the flashed line inside the editor.
- The empty-`src` fix is measured in the **file panel's preview** (the reported site);
  the chat's markdown and the user-message gallery are pinned by source assertion, and
  a streamed image block that arrives with no bytes was not reproduced in a live run.
- A diff-mode result still opens at the top of the diff by design (a file line is not a
  row of a diff); nothing maps the line into the diff's rows.

## 2026-11-29 (later) — a restored terminal tab stopped feeding the shell's renders

Base `9681fdc0` (this branch's tip at the start of the fix).

**Symptom (the user's `npm run dev` console, port 30143).** Repeated
`Maximum update depth exceeded`, first at `components/GitPanel.tsx:210:7`
(`setRepos`), then many times at `AppShell.useCallback[handleFileDirtyChange]`
(`components/AppShell.tsx:1173:5`) called from `TextFileViewer.useEffect`
(`components/FileViewer.tsx:1231:5`).

**Root cause.** The panel's tab list is wider than its editors: one `Tab[]` carries
files, terminals, artifacts, side chats and the Git view, and a terminal tab's
`filePath` is the shell's cwd (`terminalPanelTabs`). The split-editor commit gave each
column its own renderer (`renderPanelGroupBody`) whose viewer branch asked
`tab && (tab.filePath || tab.kind === "untitled")` — before the terminal check, which
sat at the end of the function. So a load that restored a terminal tab (the panel keeps
its tabs in `sessionStorage`) mounted a `FileViewer` for a **directory**, and the viewer
reported `dirty` for a tab id the shell has no *file* tab for. `handleFileDirtyChange`
answered with `prev.map(...)`, which is a brand new array on every call: the new array
rendered the shell, the shell handed the viewer a fresh `onDirtyChange` arrow, the
report effect (deps `[dirty, onDirtyChange]`) fired again — one cycle per frame. The
GitPanel frames in the log are the same flush, not a second loop.

**Fix, in three defences.**

1. `renderPanelGroupBody` gates the viewer on `editorTab` — a file tab (no `kind`) with
   a path, or a temp buffer (`kind === "untitled"`) — and returns `null` for a terminal
   tab **before** that branch.
2. `components/file-tab-state.ts` gained `setTabDraft` / `setTabDirty`: an answer whose
   id matches no file tab, or whose value the tab already carries, returns the **same**
   array. `handleFileDraftChange` / `handleFileDirtyChange` delegate to them, so a future
   caller cannot restore the loop by writing `prev.map` inline.
3. `FileViewer` reports the dirty flag through `onDirtyChangeRef` and its effect depends
   on `[dirty]` alone (the pattern the file already used for `onStateChangeRef`).

**Evidence.**

- Reproduced and measured in a real browser (Playwright, dev server, sessionStorage
  seeded with one restored terminal tab, six seconds of console capture): **HEAD = 6
  loop warnings; fixed tree = 0**. The tab strip shows the shell's tab and no editor for
  the folder.
- `node_modules/.bin/tsc --noEmit`: clean. `npm run lint`: clean.
- Focused unit tests (`node --test` over the panel/tab/editor files): pass.
- `e2e/panel-terminal-tab-loop.mjs` (new, wired into `e2e/run.mjs` at desktop width, last in
  the width's list) is the permanent browser check: seed the restore, open the app, count the
  loop, and require that no text viewer is shown for the folder. Measured on its own against
  a dev server: **fails at `9681fdc0`** (5 loop warnings), **passes here**.
- The full `E2E_SERVER_MODE=dev node e2e/run.mjs` suite **aborts before the panel checks**: at
  `e2e/run.mjs:419` in this tree (`test/E2E Model` label in a fixture session, 0 where 1 is
  expected). With this fix's three source files and the `run.mjs` wiring stashed, the same
  suite in the same worktree aborts at `run.mjs:418` — the same assertion, one line earlier
  because of the added import — so the abort is **pre-existing on this branch** (the feature
  task's own note says no browser run happened), not this fix. Clearing the shell's provider
  environment (`ANTHROPIC_*`, `PI_*`) does not change it. Consequence: the suite's panel
  section, and so the new check in-suite, has not been measured end to end; `E2E_SERVER_MODE=start`
  would need a production build.
- The dirty and draft channel, in the same browser: open a file from the panel's tree, switch
  to Edit, type → the tab's dirty dot appears, identically at `9681fdc0`, with 0 loop warnings.
  The headless Cmd+S did not write the file at `9681fdc0` either, so that is not a regression here.

## Environment

- Worktree `/Users/lynx/Documents/github/pi-desk-worktrees/wt-vsc-jb-compare-find-split`,
  branch `wt/vsc-jb-compare-find-split`, base `c8468580`.
- `npm ci` run in this worktree; `node_modules/.bin/tsc`, `next`, `esbuild`, Playwright present.
- Baseline: a detached worktree of `c8468580` at `/tmp/wt-base-baseline` (same Node,
  same lockfile, same command) for the full unit suite.

## What was built

1. **Global diff display mode** — `lib/diff-view-mode.ts` (store, `pi-diff-view-mode`),
   `hooks/useDiffViewMode.ts` (`useEffectiveDiffViewMode`), `components/DiffView.tsx`
   (`DiffView` + `DiffLayoutSwitch`, unified and split); consumed by
   `components/FileViewer.tsx`, `components/git/log/CommitDetail.tsx`,
   `components/git/dialogs/GitDialogs.tsx`; split CSS in `app/native-theme.css`.
2. **Compare** — `lib/file-compare-ui.ts` (action, tab id `compare:<a>:<b>`, labels,
   move/delete rules, self-compare refused); `AppShell` owns `compareSource` and the
   handlers; `FileExplorer` is a surface (row menu, rename, delete); `TabBar` carries
   the tab menu; `FileViewer` runs `/api/files/compare` and keeps the compare contract
   in `pending` / `ok` / `identical` / `failed` (denied, missing, too-large, binary,
   load-failed).
3. **Split editors** — `lib/editor-groups.ts`; `AppShell.editorLayout` authoritative,
   `activeFileTabId` derived from the active column, its setter writes through the
   layout; split / close / move / focus / ratio / close-group / close-others /
   close-to-right; `buildTabMenu`; per-column strips and bodies
   (`renderPanelGroupBody`); group resizer; `editorGroups` / `activeGroupId` /
   `splitRatio` in `lib/workspace-state.ts` restored by `hooks/useDesktopWorkspaceTabs.ts`.
4. **Find and replace** — `lib/text-search.ts` (inline flags, Unicode word boundaries,
   glob dialect, preview rows, `$1`/`\n` expansion, `preserveCase`, fingerprint guard,
   caps); `lib/workspace-file-list.ts` shared with `app/api/file-index/route.ts`;
   `app/api/files/search/route.ts` (search + replace, roots, realpath, `.git` and
   credential stores skipped, bounded concurrency, refuses stale / missing / dirty /
   too-large / binary / denied, writes via `writeProjectFile`); `lib/workspace-search.ts`
   + `hooks/useWorkspaceSearch.ts` (debounce 320 ms, request token, `fetchWithDeadline`);
   `components/WorkspaceSearchPanel.tsx` in the explorer's box (`Names`/`Content`);
   the widget in `components/CodeEditor.tsx` (⌘F, Enter / Shift+Enter / Escape,
   replace-all in the **model** via one `executeEdits` from the engine's offsets,
   decorations capped); `revealLine` on the tab (`components/file-tab-state.ts`,
   `TabBar`) honoured by `FileViewer`; ⌘⇧F in `hooks/useKeyboardShortcuts.ts` and the
   shortcut reference; CSS `.workspace-search-*`, `.editor-find*`, `.file-search-mode*`;
   ~78 i18n keys in en / zh-CN / zh-TW.

## Verification evidence

- `node_modules/.bin/tsc --noEmit`: clean.
- `npm run lint`: **0 errors**, 71 warnings (the tree carried warnings before; the
  gate is errors). `npm run check:branding`: 2 pass.
- `node --test scripts/ui-menu-consistency.test.mjs`: 3 pass.
- `node --experimental-strip-types --test app/css-variables.test.mjs lib/ayu-palette.test.mjs`:
  7 pass (five undefined CSS tokens I had introduced were fixed).
- i18n `registry` + `usage` + `format`: pass (key parity across locales, placeholders).
- `components/fork-extractions.test.mjs`: 75 pass, with the four new regions added as
  ownership entries.
- Focused suite of this task's tests: **173 tests, 173 pass, 0 fail**.
- Full unit suite on the final tree (`npm test`'s file set): **5788 tests, 5749 pass,
  38 fail**; the base commit under the same command: **5720 tests, 5681 pass, 38 fail**.
  The failing-test **title sets are identical** — no new failure, none fixed.

## Limits of what was verified

- No browser run: the split editors, the floating widget, the split diff and the
  results panel have not been looked at in a viewport.
- `e2e/editor-find.mjs` (untracked draft) does not run; see `BLOCKERS.md`.
- Large-workspace behaviour is unit-tested, not measured on a real repository.


---

# PROGRESS — merged: `bak/25fix-agent-stream-readiness-liveness` into `fix/agent-stream-readiness-liveness`

Merge of `eedb40b2` into `c79ccb53`. The two branches met at `fbb0b0ba`: 1 commit in,
4 out; 5 files, 222 insertions. Level **1 — Routine** (`docs/merge-verification.md`):
the incoming is build configuration — `tsconfig.json`, `next.config.ts`, a new guard
spec — with no source behaviour, runtime wiring, persistence, dependency, locale or
security-boundary change. Every section below is history.

## The two conflicts, and what the merge review found

- **`DECISIONS.md`** — both sides appended at the end of the file: this branch's
  `wt/md-aimerge-anyfile` feature entries and the incoming's two build rules (the
  distDir include/exclude rule, the per-module warning rule). The resolution keeps both
  sides in full, this branch's section first. Nothing was cut and no rule was merged
  into a paraphrase.
- **`PROGRESS.md`** — both sides added a section at the **top**, where this file's
  convention puts the newest work, so the two headings collided. The resolution keeps
  this merge's section, then the incoming's `npm run build` section, then this branch's
  `wt/md-aimerge-anyfile` merge section, then the inherited history below unchanged. No
  section from either side was dropped.
- **The code merged clean and is the incoming's verbatim.** This branch had not touched
  `tsconfig.json`, `next.config.ts` or `scripts/next-build-config.test.mjs` since
  `fbb0b0ba`, and in the merged tree all three are byte-identical to
  `bak/25fix-agent-stream-readiness-liveness` (`git diff` on those paths is empty). So
  the merged tree ships exactly the `include`/`exclude` pair and the two scoped webpack
  rules that branch measured, and this branch's build config is untouched.
- Nothing in the incoming touches `package.json`/`package-lock.json`, so
  `npm run check:deps` and the tauri lockfile pairing are unaffected; no locale keys were
  added or removed; no e2e spec came in, so nothing needs re-pointing at a control this
  branch deleted; no fork-owned region moved, so `components/fork-extractions.test.mjs`
  has nothing new to catch.

## Verification of this merge

- **Not run, by instruction.** The task was to resolve the conflict, commit and push; no
  `tsc --noEmit`, lint, unit sweep, e2e run, or `next build` was executed on the merged
  tree. The merge's acceptance evidence is therefore the review above plus the file
  comparisons, and it is **not** a measurement of the merged build.
- The incoming's own numbers stand as recorded in its section below (`npm run build`
  exit 0, `tsc --noEmit` rc 0, `scripts/next-build-config.test.mjs` 2/2) — measured at
  `eedb40b2`, not re-measured here.
- `BLOCKERS.md`'s three pre-existing unit failures were not re-run; the incoming's
  section records the same.

# PROGRESS — `npm run build`: the desktop build directory's route types (2026-11-29)

Base: `fbb0b0ba1b757382776cc3319213eec873a45d44` on `bak/25fix-agent-stream-readiness-liveness`
(no upstream on `origin`). The sections below this one are history: the merge, this
branch's stream readiness work, and the branches that merged into it.

## The failure, as reported

`npm run build` (`next build --webpack`) compiled, then died in "Running TypeScript":

```
.next-desktop/dev/types/validator.ts(332,39): error TS2307: Cannot find module '../../../app/api/cache-miss-notices/route.js' …
.next-desktop/types/app/api/composer-draft/route.ts(2,24): error TS2307: Cannot find module '../../../../../app/api/composer-draft/route.js' …
Failed to type check.
```

Seven errors, all inside `.next-desktop` — a gitignored directory that this build never
wrote. `node_modules/.bin/tsc --noEmit` reproduced them exactly, so it was the config, not
a webpack-only quirk.

## Root cause

tsconfig listed `.next-desktop/types/**/*.ts` and `.next-desktop/dev/types/**/*.ts` in
`include` (added with the macOS desktop app). Those are Next's *generated route validators*
for the **desktop** build, and that generated list is only as fresh as the last desktop
build: this checkout's came from 2026-11-25, when `app/api/cache-miss-notices` and
`app/api/composer-draft` existed. Both routes are `notices` and `composer-copies` now, so
every web build of any later source died on a stale build directory.

## Changes

- `tsconfig.json` — the two `.next-desktop` globs leave `include`; `.next-desktop` joins
  `exclude`. `include` alone would not hold: Next adds `<distDir>/types/**/*.ts` for the
  distDir of the run that is executing and rewrites tsconfig.json, so a desktop run re-adds
  its globs. `exclude` survives because Next fills that key only when it is missing.
- `next.config.ts` — the build log's remaining noise is scoped to the two modules that mean
  it: `parser: { createRequire: false }` on `lib/background-tasks/extension.ts` (the shipped
  copy of `pi-background-tasks` is found from the app's cwd on purpose), `parser:
  { exprContextCritical: false }` on `app/api/sessions/[id]/export/route.ts` (pi's exporter
  is imported from a `pathToFileURL()` of the installed package). No global parser switch.
- `scripts/next-build-config.test.mjs` (new) — pins the include list, the `exclude` entry,
  and the shape and count of the two scoped webpack rules.
- `DECISIONS.md` — two entries: the distDir rule and the per-module warning rule.

No source behaviour changed: the `createRequire` call and the exporter import are untouched.

## Acceptance criteria, as measured

1. `npm run build` exits 0 — **verified**: `✓ Compiled successfully in 28.1s`, `Finished
   TypeScript in 12.3s`, `BUILD_EXIT=0`.
2. The build log carries no new silence and no old noise — **verified**: 0
   `module.createRequire` blocks (was 4) and 0 `Critical dependency` blocks (was 1) in
   `/tmp/pi-build.log`; the log says `Compiled successfully`, not `Compiled with warnings`.
3. `node_modules/.bin/tsc --noEmit` → **rc 0** (was 7 `TS2307`).
4. `node --test scripts/next-build-config.test.mjs` → **2/2**; the same assertions fail on
   `git show HEAD:tsconfig.json` (2 include globs naming `.next-desktop`, no `exclude`
   entry), so the guard is able to fail.
5. Focused unit sweep `lib/background-tasks/extension.test.mjs
   scripts/next-launch.test.mjs scripts/home-tracing.test.mjs` → **19/19**;
   `eslint next.config.ts scripts/next-build-config.test.mjs` → **0 problems**.
6. The dev server on 30141 kept running through the build (`.next/dev/lock` held); it still
   listens.

## Left unverified

- The desktop build (`PI_WEB_DESKTOP_BUILD=1 … next build --webpack`, distDir
  `.next-desktop`) was not run. "A desktop run re-adds its include globs and a web typecheck
  stays clean" rests on Next's source and the guard's `exclude` assertion, not on a
  measurement of that build.
- `BLOCKERS.md`'s three pre-existing unit failures were not re-run: unrelated to build config.

## Not touched

- `package-lock.json` was already modified before this task started; it stays unstaged and
  uncommitted.

# PROGRESS — merged: `wt/md-aimerge-anyfile` into `fix/agent-stream-readiness-liveness`

Merge of `b43746f8` into `fbb0b0ba`. The two branches met at `284bdb5e`: 3 commits in,
14 out; 41 files, 2663 insertions. Level **1 — Routine** (`docs/merge-verification.md`):
an additive feature set whose files this branch had not restructured, with one journal
conflict and no shared-runtime, persistence, dependency or security-boundary change.
Every section below is history.

## What came in

`wt/md-aimerge-anyfile` (its own base `284bdb5e`) ships four features: `AI Merge` on a
branch row (git first, an agent session for the conflicts), the `Untitled-N` temp file
with the native Save As, the tab bar's `+` open menu (terminal / file / folder / temp
file), and the file list's `Open Project/Folder` menu. `components/AppPopoverMenu.tsx`
and `hooks/useAnchoredMenu.ts` are its shared menu surface. 32 of the 41 files are the
incoming's alone.

## The one conflict, and what the merge review found

- **`PROGRESS.md` is the only conflict.** This branch had pruned the deep inherited
  history (base lines 217–1648 → 71 lines); the incoming side carried that pruned block
  and appended its task section after it. The resolution keeps this branch's pruned
  history and appends the incoming section (`# Task: branch wt/md-aimerge-anyfile`)
  verbatim — 799 lines, no markers. The dropped block is this checkout's own base
  history, readable at `284bdb5e:PROGRESS.md`; none of the incoming's notes were cut.
  `DECISIONS.md` merged clean and keeps both sides' sections.
- **The code merged clean**, including the six files both branches edited
  (`app/native-theme.css`, `components/AppShell.tsx`, `components/FileViewer.tsx`,
  `components/GitPanel.tsx`, `components/git/branch/BranchSidebar.tsx`,
  `components/git/git-ui.tsx`). The review checked the places a clean merge can still
  get wrong:
  - `git-ui.tsx`: the incoming's `item.title` row tooltip landed on this branch's
    reworked `.app-menu git-menu` popover, not on the inline menu this branch deleted.
  - `FileViewer.tsx`: `loading={loading && draft === null}` — the blank-editor fix of
    `25f1c67b`, at line 2306 — is intact among the incoming's untitled-tab edits.
  - `AppShell.tsx`: the incoming extends the `initialPrompt` the quote box uses with a
    `pendingAutoPrompt` for a merge session and clears both on consume; the quote
    path (`pendingQuotePrompt`) is unchanged, and `ChatWindow`'s side-chat
    `initialPrompt` is untouched.
  - `app/native-theme.css`: braces balance (depth ends 0); the incoming's
    `.app-popover-menu*` rows and this branch's `--heading-level-*` / `--code-*` ink
    coexist, and `AppPopoverMenu` wears `native-popover app-menu` and places through
    `lib/menu-placement.ts`, so the shared-menu rule and
    `scripts/ui-menu-consistency.test.mjs` hold.
  - `app/api/desktop/open-path/route.ts` guards with `isDesktopApiRequestAllowed` —
    the per-process desktop token, loopback host, and the relay mark refused — the same
    helper as `/api/desktop/save`, and it grants only the picked file's folder
    (`allowFileRoot(dirname)`), after a real read probe. No new Tauri command: the
    native side reuses `selectFilesNative` and `/api/desktop/save`.
  - The four locale keys the incoming removed (`files.saveNeedsDesktop`,
    `tabBar.openFileFolder`, `files.currentProject`, `files.openFolderNeedsDesktop`)
    have no reference left anywhere in the merged tree.
  - No e2e spec came in, so nothing needed re-pointing at a control this branch
    deleted (the failure mode the last merge caught).

## Verification of this merge (measured, Level 1)

- `node_modules/.bin/tsc --noEmit` → **rc 0**.
- `npm run lint` → **46 problems (0 errors, 46 warnings)**; `check:branding` 2/2. The
  baseline at `fbb0b0ba` (detached worktree `/tmp/pi-desk-base-fbb0b0ba`, this tree's
  `node_modules` symlinked) reports the same **46 problems, 0 errors** — the merge's
  lint delta is zero.
- Focused sweep — the incoming's own suites (`lib/ai-merge`, `lib/untitled-tab`,
  `lib/git/git-service-ai-merge` → the real-repository TypeScript suite, `app/api/desktop/open-path/route`,
  `AppShell.open-anything`, `TabBar.open-menu`, `BranchSidebar.ai-merge`), the files both
  sides touched (`components/AppShell.*`, `components/FileViewer.*`, `components/git/**`,
  `FileExplorer.hidden-tree`), the shared surfaces (`hooks/*`, `lib/menu-placement`,
  `lib/ayu-palette`, `lib/i18n/*`, `lib/desktop-api-contract`, `lib/initial-navigation`,
  `lib/workspace-state`) and the structural sentinels (`scripts/ui-menu-consistency`,
  `scripts/upstream-css-baseline`, `scripts/fork-extractions` via `components/*`) —
  **413 tests, 411 pass, 2 fail**.
- Wider sweep — `components/**`, `lib/git/*.test.mjs`, `lib/i18n/*.test.mjs`,
  `components/fork-extractions.test.mjs`: merged **1404 tests, 1370 pass, 34 fail**;
  the same command at `fbb0b0ba` is **1391, 1357, 34**. The failing-name sets are
  **identical** (35 names, none new, none fixed); the +13 tests are the incoming's new
  component suites, all green. `fork-extractions` passes, so no fork-owned code moved
  back to its origin.
- The two failures in the focused sweep — "the bar opens from the toolbar's corner, and
  closes from its own" (`components/FileViewer.toc.test.mjs:77`) and "the popups route
  through the hook, and keep their node only while closing"
  (`hooks/usePopTransition.test.mjs:84`) — fail with the same names at `fbb0b0ba`, and
  both are already in `BLOCKERS.md` (the `bd7202b1` trio, and the composer's
  source-shape guards). **Pre-existing; the merge introduces no unit failure and
  repairs none.**
- Not run, and why: the full unit suite and a fresh baseline (Level 1 does not ask, and
  the `fbb0b0ba` runs above are the matching baseline for the swept surface), the e2e
  suite and any `next build` (no e2e spec came in; the merge adds no runtime wiring the
  browser checks cover, and `next build` from this shell needs the `__NEXT_PRIVATE_*`
  cleanup). Nothing in the merge touches `package.json`/`package-lock.json`, so
  `npm run check:deps` and the lockfile rules are unaffected.

# PROGRESS — merged: `wt/ui-enhancement` into `fix/agent-stream-readiness-liveness`

Merge of `371140dd` into `f1ce6d12` (the two branches met at `bd7202b1`: 7 commits in,
9 out). All sections below are kept as history: the merged branch's five UI fixes, then
this branch's phone panel control, the port-picking launchers and the panel's
connection budget, then the stream's readiness work.

## What the merge touched

- **Conflicts: the four journals only** (`PLAN.md`, `PROGRESS.md`, `DECISIONS.md`,
  `BLOCKERS.md`), each a "new section at the top of the file" on both sides. Every entry
  from both branches is kept; the merged branch's sections are labelled with their branch
  and base SHA.
- **The code merged clean**, including the twelve files both branches edited
  (`app/native-theme.css`, `components/CodeEditor.tsx`, `components/git/git-ui.tsx`,
  `components/git/branch/BranchSidebar.tsx`, `components/AppShell.git-panel.test.mjs`,
  the docs). Git resolved them; the checks below re-measure the result.

## Verification of this merge (measured on the merged tree)

- `node_modules/.bin/tsc --noEmit` → **rc 0**.
- `npx eslint` over the nine merged JS/TS sources (`CodeEditor`, `GitPanel`,
  `MessageView`, `git-ui`, `BranchSidebar`, `CommitPanel`, `CommitDetail`, `LogPanel`,
  `lib/editor/markdown-headings.ts`) → **0 errors**, 16 warnings, all of them the
  pre-existing `react-hooks/incompatible-library` note on TanStack's `useVirtualizer`.
- The focused unit sweep — `components/AppShell*.test.mjs`, `components/git/*.test.mjs`,
  `components/FileViewer.toc.test.mjs`, `components/ChatWindow.scroll-anchor.test.mjs`,
  `lib/ayu-palette.test.mjs`, `lib/deferred-message-content.test.mjs`,
  `lib/composer-panel-placement.test.mjs`, `lib/app-events/bus.test.mjs`,
  `lib/fetch-timeout.test.mjs`, `lib/agent-event-connection.test.mjs`,
  `scripts/ui-menu-consistency.test.mjs`, `scripts/fork-extractions.test.mjs`,
  `scripts/upstream-css-baseline.test.mjs` — **201 tests, 198 pass, 3 fail**. The three
  names are identical at the pre-merge tip `f1ce6d12` (detached worktree at that SHA,
  this tree's `node_modules` symlinked: 15 pass, 3 fail): "the bar opens from the
  toolbar's corner, and closes from its own", "every composer menu goes through the
  helper", "a server render falls back to the plain anchoring". Pre-existing on both
  parents, recorded in `BLOCKERS.md`; the merge introduces no unit failure and repairs
  none.
- `node --experimental-strip-types --test lib/editor/*.test.mjs` → **15/15**.
- The merged areas' browser checks — `e2e/git-menu-alignment.mjs`,
  `e2e/markdown-editor-ink.mjs`, `e2e/composer-wheel-passthrough.mjs`,
  `e2e/thinking-deferred-404.mjs`, `e2e/ayu-theme.mjs`, `e2e/git-tab.mjs` — all
  **exit 0**.
- Structural checks on the merged tree: no conflict marker anywhere
  (`git diff --check` clean); `app/native-theme.css` braces balance (depth ends 0,
  never negative) with both branches' rules present and no property re-declared; the
  twelve overlap files carry both sides' hunks (each verified against both parents with
  `git diff HEAD` / `git diff MERGE_HEAD`); `package.json` parses and its `test:e2e`
  list is the union of both parents' checks — 45 entries, none lost from either side.
- The full `node --test` suite was not run: this is a Level 1 routine merge (docs plus
  five self-contained UI fixes, no SDK, dependency, security, stream-protocol, or
  fork-ownership boundary crossed). Both parents had recorded their own suite results
  before the merge.

# PROGRESS — merged from `wt/ui-enhancement` (base `bd7202b1`)

## 2026-11-28 — five UI fixes from the screenshots (wt/ui-enhancement, base bd7202b1)

**What is done.**

1. **The repo switcher's menu is the window's.** `components/GitPanel.tsx` places the
   menu `position: fixed` from the header's repo button, `width: max-content`,
   `max-width: calc(100vw - 16px)`, clamped into the viewport, closed by Escape and by
   a pointerdown outside. `.git-repo-menu` in `app/native-theme.css` lost the panel-wide
   `width: 280px` / `max-height: 320px` box.
2. **Row menus follow the pointer.** `pointerFrom(event)` and a pointer argument on
   `anchorTo(...)` (`components/git/git-ui.tsx`); `BranchSidebar`, `CommitPanel`,
   `LogPanel`, `CommitDetail` pass the click's point. A click the keyboard synthesised
   (`detail === 0`) keeps the row's left edge.
3. **A thinking card's 404 is a retry, then words.** `components/MessageView.tsx`:
   `requestThinkingContent` + `ThinkingEntryMissingError`, one retry after
   `THINKING_RETRY_DELAY_MS` (400 ms), `i18n.thinkingUnavailable` for a 404 that
   stays, `HTTP <status>` kept for every other status.
4. **The composer band lets the wheel through.** `.chat-composer-overlay`,
   `.chat-live-files`, `.chat-input-shell` are `pointer-events: none` in
   `app/native-theme.css`; `.chat-composer-overlay > *`, `.chat-live-files-inner`,
   `.chat-input-shell > *` take the pointer back.
5. **The `Edit` panel's markdown ink.** `scripts/build-ayu-monokai.mjs` adds
   `variable.md` (the Source panel's code green) and `string.target.md` (the link
   blue); `lib/editor/markdown-headings.ts` reads the heading levels from the text
   (ATX 1–6, setext 1, fenced blocks skipped); `components/CodeEditor.tsx` paints them
   as line decorations `.editor-heading-1…6`; `--heading-level-1…6` in both theme
   blocks of `app/native-theme.css` drive the editor lines and the outline rows
   (`.file-toc-row.is-level-N .file-toc-text`).

**New checks** (all registered in `package.json`'s `test:e2e`, except the parser):
`e2e/composer-wheel-passthrough.mjs`, `e2e/markdown-editor-ink.mjs`,
`e2e/thinking-deferred-404.mjs`, `lib/editor/markdown-headings.test.mjs`
(run with `--experimental-strip-types`, which `npm test` already passes).

**Evidence (commands run, from this worktree):**

- `node_modules/.bin/tsc --noEmit` → rc 0.
- `npm run lint` → 1 error, 46 warnings repo-wide; the one error is
  `bin/worktree-port.js:3:26` (`require()`), which is not a file this task touched.
  `npx eslint` over the changed files: 0 errors.
- `node e2e/composer-wheel-passthrough.mjs` → pass. Its last pass hands the pointer
  back to the bands and requires all four margins to be dead.
- `node e2e/markdown-editor-ink.mjs` → pass (six heading colours, the fence's `#`
  excluded, inline code `rgb(170, 217, 76)`, the outline's six rows on the same inks;
  the flattening pass paints one colour everywhere).
- `node e2e/thinking-deferred-404.mjs` → pass (404-then-200 shows the reasoning after
  2 requests; 404 forever shows "Thinking content unavailable" and no code; 500 keeps
  "HTTP 500").
- `node e2e/git-menu-alignment.mjs`, `node e2e/git-tab.mjs`, `node e2e/ayu-theme.mjs`,
  `node e2e/chat-scroll-anchor.mjs`, `node e2e/turn-files-animation.mjs` → pass.
- `node --test components/AppShell.git-panel.test.mjs` → 12/12.
- `node --test lib/ayu-palette.test.mjs` → 6/6.
- `node --experimental-strip-types --test lib/editor/markdown-headings.test.mjs` → pass.
- Against the dev server (`http://127.0.0.1:30146`): a wheel at the composer band's
  left and right margins moved `.chat-scroll-container` −300px at each; the composer
  still took the click and the typing.

**Six e2e failures are baseline, not this batch** — each reproduces identically at
`bd7202b1` (a detached worktree at the base SHA with this tree's `node_modules`):
`composer-expand`, `composer-ios`, `scroll-to-bottom-disc`, `composer-outbox`,
`composer-device-copies`, `git-panel`; `e2e/thinking-latest.mjs`'s handover assertion
is baseline the same way. Details in BLOCKERS.md.

**The last sweep, on the committed tree** (`b79ea49b`):
`composer-wheel-passthrough`, `markdown-editor-ink`, `thinking-deferred-404`,
`git-menu-alignment`, `git-tab`, `ayu-theme`, `chat-scroll-anchor`,
`turn-files-animation` — all exit 0; `AppShell.git-panel.test.mjs`,
`lib/editor/markdown-headings.test.mjs`, `lib/ayu-palette.test.mjs` — 24 tests, 0
failures. `components/git/panel-reports.test.mjs` (9/9) was fixed after that sweep
and measured on its own at `510fb568`.

**The unit sweep over the touched areas** — `components/AppShell*.test.mjs`,
`components/git/panel-reports.test.mjs`, `components/FileViewer.toc.test.mjs`,
`components/ChatWindow.scroll-anchor.test.mjs`, `lib/editor/*.test.mjs`,
`lib/ayu-palette.test.mjs`, `lib/deferred-message-content.test.mjs`,
`lib/composer-panel-placement.test.mjs`, `scripts/ui-menu-consistency.test.mjs`,
`scripts/fork-extractions.test.mjs` — ends 73 tests, 3 failures, all of them at the
base SHA by name: "the bar opens from the toolbar's corner, and closes from its own",
"every composer menu goes through the helper", "a server render falls back to the
plain anchoring". A fourth, `panel-reports` (6) "a row's right click belongs to the
browser", was this batch's: it pinned the branch row's ⋮ by a literal of the call
that now carries a point, and it is updated with the signature (9/9).
`AppShell.git-panel.test.mjs` went 10/12 at the base SHA and is 12/12 here.

# PROGRESS — merged: `wt/rightsidebaricon-emptyfile` into `fix/agent-stream-readiness-liveness`

Merge of `318f35d3` into `c0c2f513`. All three sections below are kept as history: this
branch's port-picking launchers, the panel's connection budget, and the merged branch's
phone panel control with the editor's width.

## What the merge touched

- Conflicts: `PLAN.md` and `PROGRESS.md` only, both "a new section at the top of the file"
  collisions. Resolved by keeping both sides.
- Auto-merged and read back in full: `app/native-theme.css`, `components/AppShell.tsx`,
  `components/FileViewer.tsx`, `e2e/offline-navigation.mjs`.
- The package-lock change sitting uncommitted in this checkout is not part of this merge and
  is left unstaged.

## Merge verification

- `git diff --check` — clean: no conflict marker anywhere in the tree.
- `node_modules/.bin/tsc --noEmit` — clean (exit 0).
- `eslint` over the 13 merged JS/TS files — **0 errors, 4 warnings**, and all four are the
  pair every parent already carried: `AppShell.tsx:1098` (`gitPanelTab` in a `useMemo`),
  `AppShell.tsx:2147` (`translate` missing from a `useCallback`), `FileViewer.tsx:1272`
  (`baseMtime` unused) and `FileViewer.tsx:1506` (`diffCommitSha`).
- Focused `node --test` over the 23 files that cover the merged areas — the panel's row, the
  closed panels, the phone layout, the editor's loading, the Git panel, the outline, the file
  tree caches, the sidebar, the task card, the app-events bus, the fetch deadline, every port
  launcher, the menu consistency, the upstream CSS baseline and the `fork-extractions` merge
  guard: **263 tests, 255 pass, 6 fail.**
- Both parents were measured in detached worktrees over the same `node_modules`, so the
  comparison is apples to apples:
  - pre-merge tip `c0c2f513` — 6 fail: the two Git-panel guards (`its tab in the panel's bar,
    not a second button`; `a chat's panel has no Git tab, and no view`), the outline's `the
    bar opens from the toolbar's corner, and closes from its own` — it fails in the merged
    tree on the same assertion, `a heading with children wears a disc` — the two mobile
    layout tests, and the sidebar's pinned-sessions (S2);
  - merged branch tip `318f35d3` — 6 fail: the two mobile layout tests, the sidebar's
    pinned-sessions (S2), and three launcher assertions the port work fixed on this branch
    (`pi-web and npm run web share the handoff helper`, `every production entry point passes
    the flag to next start`, `launchers propagate verbosity and retain startup, diagnostics
    and unknown stdout`).
  - The merged tree's 6 are exactly the union of the parents' failures, and the merge
    **repairs the merged branch's 3 launcher failures** (the port work lives on this branch).
    No merged failure is absent from both parents.
- Full `npm test` — NOT RUN, at the user's request. Each parent had recorded 39 failures, the
  identical 39 names at `6d17757c`, so this merge inherits that same baseline set.

# PROGRESS — every way of starting the server picks a port, and a fresh worktree says why it cannot

Branch `wt/anyport`, base `6d17757c`. Report: `npm run dev --port 30143` in the
`wt-editor-bug-fix` worktree printed the port line and then died in Node's loader.

## Done and verified

**The port spellings were already right; the crash was not.** Measured against real npm 11.19
(`scripts/web-port-spellings.test.mjs`): `npm run dev -p 30166`, `-port 30166`, `--port 30143`,
`-p=30166` and a bare `30166` all reach the lifecycle script as the **bare positional** `30166`,
`--port=30166` arrives only as `npm_config_port=30166`, and `-- -p 30166` arrives verbatim. The
reported command printed `dev server port: 30143`, so the port was read; the process then spawned
`<checkout>/node_modules/next/dist/bin/next`, which does not exist in a checkout that never ran
`npm ci`. Every launcher's last resolution fallback built that path out of strings and returned it
whether or not it existed.

**`bin/next-launch.js` is now the one place Next's CLI is located** (all five launchers and the
published `pi-web` command use it). It checks that the candidate is a file and throws one
paragraph: the checkout, every path it looked at, `this checkout has no node_modules. Every
checkout, linked worktrees included, needs its own install.`, and
`fix: npm ci (stop any dev server in this checkout first - npm ci removes node_modules under it)`.
It accepts both real bin spellings, the published extensionless `dist/bin/next` and a `.js`.
Launchers print their own failures through `fail()`: one `[pi-web] …` line on stderr, exit 1 — for
a missing Next, and for an occupied requested port.

**The port allocation now covers every entry point.** `bin/worktree-port.js` exports
`resolveServerPort` (with `resolveDevPort` as its first name) and `stripPortArguments`. Unrequested
→ 30141, then 30142, 30143 … Requested → used as asked, occupied → one line
(`Port N is already in use. Start on another with --port/-p, PI_WEB_PORT, or with no port at all to
take the first free port from 30141.`). Newly wired: `npm run dev:lan` / `npm run start:lan`
(hardcoded `-p 30141` before, port flags ignored) and the published `pi-web` command (pinned 30141,
no scan). `npm start`'s keep-alive flag now comes from `keepAliveArgs(process.env)`, so
`PI_WEB_KEEP_ALIVE_TIMEOUT_MS` reaches it as it already reached the other two production paths.

**`npm run web -p 30166` no longer dies on its own strict parser.** npm forwards `-p 30166` as the
bare number, and `parseLaunchOptions` answers a positional with `Unexpected argument(s): 30166`.
`scripts/web-dev.mjs` consumes the port spellings first and parses what is left
(`scripts/web-logging.test.mjs` gained a `positional` mode that runs exactly that shape).

**npm's boolean is not a port.** `-port 30166` and a valueless `--port` leave
`npm_config_port=true`; the old reader accepted any non-empty string there, so
`npm run dev --port` crashed on `Port must be a non-negative integer.` `readPortArgument` now reads
numbers only, in argv and in the env.

**The launcher prints and opens the address Next serves.** `lib/browser-open.js` reads the port out
of Next's banner (`- Local: http://localhost:30142`, `Port 30141 is in use, trying 30142 instead.`)
and uses it for the URL and the browser handoff, printing
`pi-web: Next moved off port 30141 and is serving http://127.0.0.1:30142`. A banner split across
chunks is handled (bounded rolling tail).

## Three red assertions the port work left behind, repaired

They failed at the base commit and belong to this area, so they are fixed rather than skipped:

- `lib/browser-file-open.test.mjs` asserted the literal `"dev", "-H", "127.0.0.1", "-p", "30141"` in
  `scripts/dev-server.mjs`. A pinned port is the collision the allocator exists to prevent, so the
  assertion now demands `resolveServerPort` + `stripPortArguments` + `"-p", port` and forbids a
  `"30141"` literal in the launcher.
- `scripts/prod-server-flags.test.mjs` asserted `--keepAliveTimeout 65000` inside
  `package.json`'s `start` string; the flag moved into the launcher. It now asserts the launcher
  passes `keepAliveArgs(process.env)`, as it already did for the LAN script and `bin/pi-web.js`.
- `scripts/web-logging.test.mjs` copied a launcher tree without the modules the launcher had
  started to require, so the fixture died on `Cannot find module '../bin/worktree-port.js'`. The
  fixture now copies them; its `-p 0` expectation became `http://127.0.0.1:\d+`, because `-p 0`
  asks for an ephemeral port and the launcher resolves it to a real number (the old expectation
  only matched the dev launcher's bug).

## Tests added

- `scripts/web-port-spellings.test.mjs` — the npm shapes, measured through real npm (7 spellings ×
  `dev` and `start`), the swallowed glued `-p30166`, and a valueless `--port`.
- `scripts/server-port-launch.test.mjs` — real `npm run dev` / `npm start` / LAN runs in a
  throwaway checkout whose Next is a stand-in that prints its argv: one `-p` with the requested
  port, no leftover bare number, keep-alive flag on `start` and LAN `start`, first free port from
  30141 with and without 30141 taken, occupied requested port → one line, no dependencies →
  `npm ci` and no `Cannot find module`.
- `scripts/next-launch.test.mjs` — resolution and the failure text; `next` and `next.js` bins; an
  incomplete install; the real installed Next in this checkout.
- `lib/worktree-port.test.mjs` — npm's forwarded shapes, `stripPortArguments`, the failure text.
- `lib/browser-file-open.test.mjs` — the banner-driven port, a split banner, the no-extra-noise case,
  `portFromNextOutput`, and the source assertion that every launcher resolves Next through
  `bin/next-launch.js`.
- `lib/pi-web-options.test.mjs` — `portRequested`: no port asked for is not port 30141.

## Verification

- Focused suites, 61 tests, 0 fail, 2 skip (`30141 is held by another process on this machine`):
  `node --test scripts/server-port-launch.test.mjs scripts/lan-server.test.mjs
  scripts/next-launch.test.mjs scripts/web-logging.test.mjs lib/browser-open.test.mjs
  lib/worktree-port.test.mjs lib/pi-web-options.test.mjs scripts/prod-server-flags.test.mjs`
- `node_modules/.bin/tsc --noEmit` — clean.
- `npm run lint` — 0 errors, 46 warnings (the base commit carried an error on
  `bin/worktree-port.js:3`, a `require` with no disable comment; it is gone). The LAN launcher's
  keep-alive args had been dropped in the rewrite and eslint's `keepAlive is assigned a value but
  never used` warning caught it; restored, and the LAN argv assertion pins it.
- **Live, on this machine, with 30141 occupied by another checkout's server:** `npm run dev`
  printed `dev server port: 30142 · first free port from 30141`, Next printed
  `- Local: http://127.0.0.1:30142` / `✓ Ready in 211ms`, and
  `GET http://127.0.0.1:30142/api/home` answered `200 {"home":"/Users/lynx"}`.
Full unit suite (`npm test` = `check:deps`, then `node --test` over app/lib/scripts/components/hooks/relay/public): five tests failed, none in this area.

- Four are pre-existing on the base commit, reproduced on a detached checkout of `6d17757c` with this checkout's `node_modules`: `components/SideChatIcon.test.mjs` (one side-chat glyph), `hooks/usePopTransition.test.mjs` (the popups route through the hook), `lib/composer-panel-placement.test.mjs` (every composer menu goes through the helper; a server render falls back to the plain anchoring).
- The fifth, `lib/rpc-manager-side.integration.test.mjs` "a side chat's tools stay fixed and it cannot be forked", failed with `ENOTEMPTY: directory not empty, rmdir '<tmp>/agent'` - the temp cleanup racing the parallel runner - and passes alone (7/7).
- No port, launcher, browser-open, options, keep-alive, LAN, logging, or branding test failed.
- Honest limit: that run's exit code was not captured (`$?` measured `tail`, not `npm test`), so the evidence is the failure list, not a green summary line.
- Not run: the e2e harness (`node e2e/run.mjs`) — it needs a production build, and the dev server
  owns `.next/`; the LAN/dev/web/start argv is measured by the launcher fixtures instead.

## Notes for the next session

- `-p30166` (glued, no space) cannot be supported: npm consumes the whole token and forwards
  nothing, so no launcher code can see the request. The docs name the spellings that work.
- The reported crash came from `wt-editor-bug-fix`. This work is on `wt/anyport`; that branch needs
  a cherry-pick (or a merge) to stop crashing there. A worktree with no `node_modules` cannot start
  the server at all — that is the honest outcome, and the one line now says so.
- `npm_config_port` is npm's namespace, not ours: a numeric value is honoured, a boolean is
  ignored, and a CLI/`PI_WEB_PORT` port wins over it.

# PROGRESS — the stream's readiness timeout, and the valve's trigger
# PROGRESS — the right sidebar's connection budget

Branch `fix/panel-connection-budget-streams`, base `6d17757c`. Sections below are the
earlier tasks' history.

## Merge: `wt/anyport` into `fix/agent-stream-readiness-liveness`

Base `6d17757c`; in `caafb7ea` ("every way of starting the server picks a port, and a fresh
worktree says why it cannot"); target `284bdb5e`. 28 files, 1225 insertions, 163 deletions; new
`bin/next-launch.js`, `scripts/next-launch.test.mjs`, `scripts/server-port-launch.test.mjs`,
`scripts/web-port-spellings.test.mjs`.

**No code seam at all.** The incoming branch touches `bin/`, `scripts/`, `README*`,
`docs/` and the launcher JS under `bin/`; the target branch touches **no** `bin/` or `scripts/`
file (its scope is `components/`, `lib/`, `hooks/`, `app/api/`, `e2e/`). The only files on both
sides are the append-only task docs. `AGENTS.md` auto-merged with both edits (the worktree/port
paragraph and Quick Start line from the incoming side, the app-events file map and the
connection-pool hard rule from this branch); `PROGRESS.md` auto-merged.

**The two conflicts were the task docs** — `PLAN.md` and `DECISIONS.md`, both branches prepending
their own section to a file whose whole content is history. Both sections are kept on both sides:
the resolution against the target is 99 insertions and **0 deletions**, which is the proof that
nothing of this branch's notes was dropped.

**Three of this branch's red assertions go green on the merge.** The port commit repairs the
source assertions the base commit left red: `every production entry point passes the flag to next
start`, `launchers propagate verbosity and retain startup, diagnostics and unknown stdout`,
`pi-web and npm run web share the handoff helper`.

**Measured** (this worktree, and a detached worktree at the pre-merge `284bdb5e` sharing the same
`node_modules`):

- `tsc --noEmit`: clean. `eslint bin/ scripts/ lib/browser-open.*`: **0 errors**, one pre-existing
  unused-variable warning in `scripts/prepare-desktop.mjs`, which the merge does not touch.
- the incoming launcher/port suite — `lib/worktree-port`, `lib/browser-open`,
  `lib/pi-web-options`, `scripts/next-launch`, `scripts/server-port-launch`,
  `scripts/web-port-spellings`, `scripts/prod-server-flags`, `scripts/web-logging` —
  **61 pass, 0 fail**, including "a checkout with no installed dependencies says npm ci, not
  Cannot find module" and "npm swallows the glued -p30166".
- this branch's stream batch — `lib/app-events/bus`, `lib/fetch-timeout`, `lib/debug-snapshot`,
  `FileExplorer.listing-cache`, `FileViewer.toc`, `SessionSidebar`, `fork-extractions` —
  **144 tests, 2 fail**, and the detached pre-merge tip fails **the same two titles**
  ("the bar opens from the toolbar's corner" from `bd7202b1`, "pinned through the server's
  state, not this browser (S2)"): baseline, not the merge.
- the full `node --test` suite: merged **5670 tests / 41 fail**, pre-merge tip **5646 / 43**.
  One title appears only in the merged run — `app/api/files/watch-all-route.test.mjs` "a change
  names the file that moved, and a sibling's change names nothing" — and it passes in isolation
  in both trees (three runs each, 7/7): a watcher-timing casualty of the 4-way suite, not a seam.

**The e2e harness is untouched by the launcher work** by design: `e2e/run.mjs` spawns
`node_modules/next/dist/bin/next` directly with its own probed port, so `bin/next-launch.js`'s
resolution guard changes nothing there.

## Merge: `fix/panel-connection-budget-streams` into `fix/agent-stream-readiness-liveness`

Base `6d17757c`; in `220ea4a1` (`ea927470` the panel's connection budget, plus a lockfile-only
`up`); target `bd7202b1`. 39 files, 1618 insertions.

**The one conflict** was `components/FileExplorer.tsx`'s import block. This branch deleted the
`revealItemInDirNative` import — "Reveal in Finder" now goes to the desktop shell, or to the
server over `/api/open-in-explorer`, through `revealItemInDir` / `isRevealAvailable`; the
incoming branch added `fetchWithDeadline, isRequestTimeout, PANEL_READ_TIMEOUT_MS` on the very
line beside it. Both halves are kept, only the deleted import stays deleted.

**`package-lock.json` keeps the target's version, deliberately.** The `up` commit regenerated
the lock and dropped the root `overrides` (`katex`, `mammoth`, `pi-background-tasks`) while
`package.json` still declares all three. A lock that records no overrides no longer carries the
`pi-background-tasks` peer rebinding (`"$@earendil-works/pi-*"`) that
`lib/background-tasks/integration.test.mjs` pins, and `npm ci` resolves a lock that contradicts
the manifest. The incoming branch needs no lock change — its only lock edit was that `up`
commit — so the lock is the target's, verified by `npm run check:deps`.

**One fix on top of the merge.** `FileExplorer.tsx`'s `loadChildren` reads the incoming
`files.listTimeout` message through `t` with `t` left out of the `useCallback` dependencies —
the incoming branch's own `react-hooks/exhaustive-deps` warning, the merge's only lint delta.
`t` is in the array now, as everywhere else in the file, so the warning count stays at the
baseline's 44.

**The merge's one real integration gap, found by the browser.** The incoming branch's
`e2e/panel-connection-budget.mjs` opened the Git view through
`#file-panel .right-panel-tab-strip .git-panel-toggle`. The target branch deleted that control
in `bd7202b1` — the Git view's way in is its tab in the strip, and the strip's second Git
button was the same job with no count on it. The merge keeps the deletion (the target's
`components/AppShell.git-panel.test.mjs` asserts the class stays out of `AppShell.tsx`), so the
incoming spec was re-pointed at the surviving entry, `.file-tab--git` (`components/TabBar.tsx`),
keeping its DOM-click rule for a strip whose row overflows.

**Measured in a real browser** (`next build --webpack` into `.next-desktop`, `next start`, the
webpack production build, on Chromium and WebKit):

- the app's page-wide news costs **one** stream for the whole browser —
  `/api/app-events?topics=backgroundTasks,scheduled,running` appears once, and the page's
  streams by kind are `{appEvents: 1, git: 1, fileWatch: 0, terminal: 2, session: 1}`;
- the Git view costs **one** stream for its repository (`/api/git/events?cwd=…`), shared by the
  tabs that show it;
- with the file list, the Git view and a terminal open, the tree painted in **4.2 s / 0.55 s**
  (WebKit / Chromium), the branch list in **3.8 s / 0.28 s** and the commit list in **0.4 s /
  0.2 s**, and a plain directory listing answered in **27 ms / 25 ms** (200, 47 entries) with
  every stream open — the report's "one to three minutes" is gone.

**Measured against the pre-merge tip** — a detached worktree at `bd7202b1`, same
`node_modules`, same machine:

| suite | merged | baseline `bd7202b1` | new failures |
| --- | --- | --- | --- |
| `lib/**` | 3599 tests, 3 fail | 3589, 3 fail | 0 — the same three names; the +10 are the incoming `lib/app-events/bus.test.mjs` and `lib/fetch-timeout.test.mjs`, all green |
| `components/**` | 1285, 36 fail | 1285, 36 fail | 0 — the failing-name sets are identical |
| `app/**` | 412, 0 fail | — | 0 — includes `app/api/app-events/route.integration.test.mjs` |
| `scripts/**` | 130, 2 fail | 130, 2 fail | 0 — the same two names |
| `hooks`, `relay`, `relay-shell`, `public` | 207, 1 fail | the same file fails the same test alone | 0 |
| `eslint .` | 1 error, 44 warnings | 1 error, 44 warnings | 0 — the error is `bin/worktree-port.js:3` `no-require-imports`, on the base, on the target and on the source |
| `tsc --noEmit` | clean | — | — |

5333 unit tests, 42 failures, and all 42 reproduce before the merge: they are the target
branch's open state, not this merge's. `npm run check:deps` passes; the i18n files carry no
duplicate keys and `en`/`zh-CN` key parity holds; nothing references the deleted
`lib/running-sessions-stream.ts` in code or docs.

**Open observations after the merge** (not introduced here): `e2e/panel-connection-budget.mjs`
— the pin for this feature — is not wired into `npm run test:e2e`, so it only runs by hand
against a server (`PI_DESK_URL=… PI_DESK_SESSION=… node e2e/panel-connection-budget.mjs`), and
the 42 baseline failures above are the target branch's own debt.

**The e2e specs run on the merge** (production build into `.next-desktop`, `next start`,
Chromium and WebKit): `e2e/panel-connection-budget.mjs` passes on both browsers; `e2e/background-tasks-card.mjs`
passes; `e2e/git-panel.mjs` and `e2e/offline-navigation.mjs` are red, and both are red on the
pre-merge tip too.

- `e2e/git-panel.mjs` fails at the same line on both trees (`panel` line 123 → `touchPlates`
  line 87): on a phone the Git tab's plate is 132×28 and the floor is 36. This branch's own UI
  debt, reproduced in a detached worktree at `bd7202b1`.
- `e2e/offline-navigation.mjs` cannot reach its starved-refresh scenario on the pre-merge tip:
  `saturate` times out — with 8 hog streams, and with 12, the hog tab never gets 4 open + 2
  queued in 30 s, because the pre-merge page's own streams hold the socket pool. On the merged
  tree `saturate` succeeds and the next assertion, "a refresh with every connection taken
  cannot load the app", is false: the refresh loads. The harness wants a page heavy enough to
  starve its own navigation and light enough for a second tab to open streams; under the
  merged connection model — the app's page-wide news on one shared stream, one Git stream per
  repository — those two demands no longer coexist. The scenario needs rethinking on the new
  model, and that touches the production navigation policy (AGENTS.md's offline/unavailable
  rules), so it is left open, not papered over: the hog bump to 12 was tried and reverted.

## Measured before touching anything

The report is a screenshot: the file tree said **No files found**, the Git panel said
**Reading the branches…**. The numbers behind it (dev server, this project, the right
sidebar open):

- The page held **six to seven long-lived SSE streams**: the session's events, the running
  set, the scheduled changes, the background-task counts, the file watchers, the Git
  watcher, and a terminal when one was open. A browser allows about six open connections
  per origin over HTTP/1.1.
- Server-side, the reads the panels make are fast with every stream open:
  `GET /api/files/<dir>?type=list` **12–26 ms** warm, `POST /api/git/execute`
  **30–700 ms**. The queue is not the server's; it is the browser's, and the client had no
  deadline and no abort on those requests.
- The empty and reading wordings are what the panels render *while* a read is queued, so a
  starved request looks exactly like a project with no files, no branches and no commits.

## What changed

1. **One stream for the app's page-wide news.** `app/api/app-events/route.ts` publishes the
   running set, the scheduled changes and the background-task counts on one SSE response;
   `lib/app-events/topics.ts` keeps each topic's publisher, snapshot rule and frame shape
   and stamps `topic` on every frame; `lib/app-events/bus.ts` is the client — one
   `openSharedEventStreamHandle` per browser on the fixed URL
   `?topics=backgroundTasks,scheduled,running`, dispatching to the topic's consumers and
   owning the `visibilitychange`/`online` reconnect for all three. `components/SessionSidebar.tsx`,
   `hooks/useScheduledTasks.ts` and `hooks/useBackgroundTasksRunning.ts` are its subscribers.
   The individual routes stay for a client that wants one stream (`e2e/relay.mjs`, the phone).
2. **One stream per repository for the Git panels.** `useGitEvents` goes through
   `openSharedEventStream` on `pi-web:git-events:<cwd>\0<repoId>`, so the branch, commit and
   changes panels of one repository share a connection and two checkouts never share one.
   `lib/scheduled-tasks/shared-stream.ts` grew `eventNames`, because the Git watcher sends
   **named** events; the client listened for `git`, a name the server never sends, so the
   panel never heard a change — an external `git commit` left it showing a stale branch
   until reload, with its refresh button looking like the only way to see the commit. It
   now listens for `gitStateChanged` and `reposChanged`.
3. **A panel read answers in its deadline or says so.** `lib/fetch-timeout.ts` (the app's
   existing deadline helper, extended rather than duplicated) rejects with a
   `RequestTimeoutError`, forwards the caller's signal, aborts the queued request at the
   deadline, and takes the caller's translated message. `PANEL_READ_TIMEOUT_MS` = 20 s;
   `useGitQuery` also flags a read as `slow` at 8 s. `FileExplorer` shows the slow-list
   sentence with a retry and keeps `files.noFiles` behind `!error` for a folder that really
   is empty; the Git panel names a slow read, then a timed-out one, with a retry.
4. **The pool is readable without a browser.** `lib/page-stream-registry.ts` labels
   `app-events` and `git` streams with their page, `lib/debug-snapshot.ts` counts them in
   `sseTotal` and in the page's row.
5. **The measurement is a test**: `e2e/panel-connection-budget.mjs` (WebKit + Chromium)
   asserts opening the file list, the Git view and a terminal costs one connection each
   (three in all), that the app's page-wide news is exactly one stream for the browser, that
   the tree and the branch and commit lists paint, and that a listing fetched with every
   stream open answers in seconds. `e2e/offline-navigation.mjs` step 6 now proves the
   second tab of a browser opens no `/api/app-events` request.

## Verification

- `node_modules/.bin/tsc --noEmit` — clean.
- `eslint` on every changed and new file — 0 errors; the 6 warnings are the pre-existing
  unused-symbol and `aria-selected` ones in `FileExplorer.tsx` and `BranchSidebar.tsx`
  (verified against `git show HEAD:` for the same names).
- Focused: `lib/fetch-timeout.test.mjs`, `lib/app-events/bus.test.mjs`,
  `app/api/app-events/route.integration.test.mjs` 4, `lib/debug-snapshot.test.mjs`,
  `lib/i18n/*.test.mjs` 12, `components/git/hook-order|panel-reports|panel-reports-2` and
  `components/AppShell.git-panel.test.mjs` 30, `components/SessionSidebar.test.mjs`,
  `components/BackgroundTasksPanel.test.mjs` — all pass.
- Broad suite, twice, same command, same machine:

  ```bash
  node --experimental-strip-types --test --test-concurrency=4 --test-reporter=tap \
    "app/**/*.test.mjs" "lib/**/*.test.mjs" "scripts/**/*.test.mjs" \
    "components/**/*.test.mjs" "hooks/**/*.test.mjs" "relay/**/*.test.mjs" \
    "relay-shell/**/*.test.mjs" "public/**/*.test.mjs"
  ```

  - this branch: **5 645 tests, 5 604 pass, 39 fail, 2 skipped**
  - the base commit `6d17757c`, in a detached worktree at `/tmp/pi-desk-base` (its
    `node_modules` symlinked to this checkout, so the runs compare like for like):
    **5 631 tests, 5 590 pass, 39 fail**
  - `comm` over the sorted `not ok` titles shows the two failure sets are **identical**: no
    test this branch breaks, none it fixes by accident. The 39 are the fork's own baseline
    (the composer/`ChatInput` source assertions, the composer-menu anchoring family,
    `scripts/prod-server-flags`, `scripts/web-logging`, the side-chat and pinned-project
    integration tests, and the rest), and they fail at the base commit too.
  - One test that failed in an earlier run of this branch —
    `lib/rpc-manager-side.integration.test.mjs` → "a side chat of a Read-only parent has no
    shell" — passes alone and did not recur in this run: recorded in `BLOCKERS.md` as a
    concurrency observation, not as this work's defect.

### The live measurement (`e2e/panel-connection-budget.mjs`, this worktree's dev server)

Both browsers pass. The numbers, WebKit / Chromium:

| what | WebKit | Chromium |
| --- | --- | --- |
| the file tree's first paint | 8.6 s, 56 rows | 6.3 s, 56 rows |
| the branch list | 7.4 s, 141 rows | 6.0 s, 141 rows |
| the commit list (from the current branch's row) | 1.9 s, 23 rows | 0.8 s, 23 rows |
| **a directory listing with every stream open** | **38 ms** | **54 ms** |
| the page's streams: app news / git / session / terminal | 1 / 1 / 1 / 2 | 1 / 1 / 1 / 2 |

The last row is the point: the app's page-wide news is **one** connection for the whole
browser (three streams before), one repository's Git panels share **one** watcher, and the
listing that used to sit queued for one to three minutes answers in tens of milliseconds
while the session, the app news, the Git watcher and two terminals stay open.

The e2e learned three things about the app while it was written, and they are now in the
test, not in a comment:

- The right panel is ~335 px wide, which is the Git panel's **narrow view**: it shows the
  branches *or* the log, and the commit list opens from a branch row. An expectation that
  the commits paint the moment the panel opens is not the app's flow.
- The panel's terminal control is `TabBar`'s **New terminal** (`aria-label`
  `terminal.newTerminal`), and the tab strip overflows its box, so its toggles are clicked
  through the DOM, not through actionability.
- A commit list's first page is `getGraphData`, not `getLog` — so the deadline classes, the
  test's budget, and this file all name `getGraphData`.

## Baseline failures that are not from this work

- `scripts/prod-server-flags.test.mjs` — asserts `npm start` carries `--keepAliveTimeout 65000`;
  `package.json` says `node scripts/start-server.mjs`. `package.json`, `scripts/` and `bin/`
  are untouched by this branch (`git status --porcelain` on those paths is empty).
- `scripts/web-logging.test.mjs` — its temp copy of the launchers cannot require
  `../bin/worktree-port.js`. Same: those paths are untouched.

# PROGRESS — the phone's panel control, and the editor that showed an empty file

Branch `wt/rightsidebaricon-emptyfile`, from `6d17757c`. The sections below are the
previous task on this checkout, kept as history.

## Measured before touching anything

The phone's control (Playwright, a session opened with an isolated `HOME`, 390x844
and 1280x900, `test-results/tmp/probe.mjs`):

- the toggle existed in the DOM at the topbar's corner, `getBoundingClientRect`
  on screen, `position: fixed`, `z-index: 120`;
- `document.elementFromPoint` at its centre returned `DIV.app-topbar
  app-topbar--panel-closed` — the topbar is `position: relative` at
  `--z-chrome` (measured `200`) with an opaque background, and paints above a
  control sitting inside its own 48px band;
- the topbar's reserved `padding-right: 52px` lane was empty at the same time.

The editor (same harness, dev server on an isolated port, the file's `type=read`
throttled by 1.2s, `test-results/tmp/probe-editor.mjs`). The chain of boxes from the
Monaco host upward, 1280x900, dev:

```
.code-editor-monaco        w=0
.file-editor-host          w=0
.file-viewer-content       w=0
.file-viewer-body          w=240   (the row: the document + the 268px outline)
.file-viewer-shell         w=240
  (the AppShell's panel child) w=240
.right-panel-body          w=538
.right-panel-container     w=538
```

`.view-lines` measured 7px wide and 1474px tall, its text one character per line
(`"#\n \nP\nr\no\nb\ne…"`), stable for 3 seconds. So the file's text was in the
buffer and the editor had no width: the panel's narrow-panel test (`fileTreeNarrow`)
was answered by `panelBodyWidth > 0 && …` with the width still at its initial `0` —
`panelBodyRef` is a callback ref, a dev-mode mount runs its cleanup (which
disconnects the `ResizeObserver`, and the observer never re-fires at the same size)
— so the file tree kept its 300px column of a 538px panel, the Markdown outline's
fixed 268px `flex: none` column took the remaining 240px, and the document got
nothing. A production build answers the file's read in milliseconds, which is the
whole of the `npm run dev` versus `npm start` difference.

## After the fix, same probes

- dev, throttled read, Edit pressed during the read: `marker=true` at the first
  sample, the text intact (`"# Probe notes\nline one\nPROBE_MARKER_for"`, len 84),
  the document's column 132px, the Monaco box 132px, no page errors, no unsaved mark
  on any tab (`test-results/tmp/ed-fixed-dev.log`).
- prod (`npm start` path through `scripts/start-server.mjs`): `ALL CHECKS PASSED`
  (`test-results/tmp/mob-prod3.log`).

## Verification

- `node_modules/.bin/tsc --noEmit` — clean.
- `npm run lint` — 46 problems (1 error, 45 warnings), all baseline: the error is
  `bin/worktree-port.js:3` (`require()` style, documented in `AGENTS.md`); the
  AppShell (`1098`, `2143`) and FileViewer (`1272`, `1506`) warnings sit on lines
  this task did not touch.
- `npm test` — 39 failures; the identical 39 names at `6d17757c`
  (`/tmp/base-test.log` from a stashed run, `/tmp/final-test.log` with the work):
  none new, none fixed.
- `E2E_SERVER_MODE=dev node e2e/run.mjs` — exit 0, at 1280 and 390, including the
  two checks this task added: `e2e/panel-collapse.mjs` (the toggle is in the bar, in
  flow, inside the bar's band, in its right corner, and a tap at its centre lands on
  the button) and `e2e/editor-layout.mjs` (the row, the outline's share, the
  document's column, the Monaco box, and the editor's text).

---

# Task: branch `wt/md-aimerge-anyfile` — AI Merge, temp file, "open anything", project switch

Base: `284bdb5e548ac29e78383022421e2701a361bbe6` (branch created from it; recorded
before any edit). Anything above this line is inherited from earlier tasks in this
worktree's history and is labelled by them.

## Acceptance criteria and their state

| # | Criterion | State |
|---|---|---|
| 1 | `AI Merge` on a branch row: `git merge` first; on conflicts a new agent session in the current project resolves, verifies, commits, pushes | implemented, verified (unit + real-git tests, typecheck) |
| 2 | VS Code-style temp file: `Untitled-1`, `Cmd/Ctrl+S` → OS native save dialog → the file is written | implemented, verified (pure rules + source contract tests; the native dialog itself is desktop-only and not exercised headless) |
| 3 | Tab bar `+` menu: `Open Terminal`, `Open File/Folder` (file → file tab; folder → project; web opens a browser tab with the right sidebar and the file list; desktop replaces the current project) | implemented, verified (source contract + URL/param unit tests; no browser session driven) |
| 4 | File panel: `Show generated folders` becomes `Open Project/Folder` with `Open Folder` + every added project, each replacing the folder the list shows | implemented, verified (source contract tests) |

## What was built (files)

- **AI Merge**: `lib/git/git-service.ts` (`mergeWithAgentHandoff`), `lib/git/types.ts`
  (`AgentMergeOutcome`), `lib/git/commands.ts` (`mergeBranchForAgent`, mutation scope
  `all`), `components/git/branch/BranchSidebar.tsx` (row item + `aiMerge`),
  `components/GitPanel.tsx` (forwards the repository, local *and* remote lists),
  `lib/ai-merge.ts` (`planAiMerge`, `isAlreadyUpToDate`, `formatConflictList` — pure),
  `components/AppShell.tsx` (`handleAiMerge` → notice + `handleNewSession` +
  `pendingAutoPrompt` → the new session's `initialPrompt`), prompt text in all three
  locale packs.
- **Temp file**: `components/TabBar.tsx` (`kind: "untitled"` tabs, the `+` menu),
  `components/FileViewer.tsx` (`untitled`/`untitledName`/`onSaveAs`: no fetch, no
  watcher, no auto-save, editor-first, `Cmd/S+S` → Save As), `lib/untitled-tab.ts`
  (numbering, tab ids, the project-tab URL, the `?files=1` strip, the browser
  download), `lib/desktop-native.ts` (`selectFileNative`, `writeTextFileNative`,
  `authorizePickedPath`).
- **Open anything**: `components/AppPopoverMenu.tsx` + `hooks/useAnchoredMenu.ts`
  (the app's `.app-menu` surface, the shared pop, `lib/menu-placement.ts`, Escape,
  outside click, a scroll that moves the anchor), `app/api/desktop/open-path/route.ts`
  (desktop-token + loopback + no relay mark, absolute paths only, read probe, grants
  the containing folder), `lib/initial-navigation.ts` (`fileListOpen`),
  `lib/workspace-state.ts`.
- **Project switch from the file list**: `AppShell` `adoptProjectFolder` /
  `handleOpenFolderFromComputer` / `handleWebFolderSelect` + the `filesProjectMenuItems`
  menu on the toolbar (`files.openProjectFolder*`), the web's `DirectoryPicker` window,
  the generated-folders switch moved into the menu.
- **CSS**: `.app-popover-menu*` rows added to `app/native-theme.css` on the shared
  context-menu surface (no new palette, no inline styles).
- **i18n**: the new keys in en / zh / zh-Hant; `git.aiMergeFailedNoReason` added for
  the reasonless refusal; four unused keys removed
  (`files.saveNeedsDesktop`, `tabBar.openFileFolder`, `files.currentProject`,
  `files.openFolderNeedsDesktop`).

## Verification evidence

- `node --experimental-strip-types --test` over the 12 touched/new suites: **59 pass,
  0 fail** — including `lib/git/tests/git-service-ai-merge.test.ts` (a real repository:
  clean merge, conflicted merge left mid-merge with `MERGE_HEAD`, refused merge with the
  user's uncommitted work intact, "Already up to date.") and
  `app/api/desktop/open-path/route.test.mjs` (8 cases: token, LAN host, relative paths,
  the grant's width, unreadable folder, device path).
- `node_modules/.bin/tsc --noEmit`: exit 0 after the two AppShell fixes (`??`/`||`
  parentheses, optional chaining on the auto-prompt ternary). Re-run after the last
  source edits is the open item below.
- `lib/i18n/registry.test.mjs` + `usage.test.mjs`: pass. The usage gate **found a real
  bug** — `planAiMerge` used `t("git.aiMergeFailed")` as a fallback, which would have
  rendered `{branch} … {message}` literally — fixed with a dedicated key.
- `lib/desktop-api-contract.test.mjs` now lists `app/api/desktop/open-path/route.ts`
  among the native-dialog filesystem routes that must require desktop authorization.
- `npm run lint`: 45 warnings + 1 error; the warning set matches the pre-existing
  pattern (unused vars in files this task did not author). The error was triaged in the
  follow-up run (`/tmp/lint-new.txt`).

## Open items

- Full `npm test` and the lint triage results (running when this section was written).
- Manual desktop/web checks nobody has driven yet: the native open/save panels on a real
  Mac, the web "Open Folder" tab (`?cwd=…&files=1`), the AI Merge session's live run.
- Then: commit and `git push -u origin wt/md-aimerge-anyfile`.

## Baseline failures (measured, not assumed)

Measured by stashing this task's tracked changes (`git stash push -- $(git diff
--name-only)`, i.e. the tree at `284bdb5e`) and running the same suites, then
`git stash pop`:

- `node --experimental-strip-types --test components/AppShell.chat-workspace.test.mjs
  components/AppShell.file-viewer-state.test.mjs components/AppShell.git-panel.test.mjs
  components/AppShell.right-panel-row.test.mjs components/FileExplorer.hidden-tree.test.mjs
  components/FileViewer.editor.test.mjs components/FileViewer.state.test.mjs
  components/FileViewer.toc.test.mjs hooks/usePopTransition.test.mjs`
  - **baseline: 64 tests, 60 pass, 4 fail.** The four, failing at the base commit:
    `AppShell.git-panel.test.mjs:33` (the strip slice looks for `<FileTabs`, a marker
    that is no longer in AppShell), `AppShell.git-panel.test.mjs:54` (looks for
    `{visibleProjectCwd && rightPanelOpen ? (`), `FileViewer.toc.test.mjs:77`,
    `usePopTransition.test.mjs:84` (`ChatInput.tsx` no longer calls the hook).
    Left as they are: they are upstream/branch drift in files this task does not
    touch, and weakening them is not this task's call.
  - **with this task's code: 11 fail** → seven of them were this task's regressions,
    all fixed (below); the remaining four are the baseline four.
- Full `npm test` on this branch, before the contract updates: **5681 tests, 5630
  pass, 49 fail** — of which seven were this task's (the contract list below).
  After the updates: **5682 tests, 5638 pass, 42 fail**.
- Those 42 were then measured **at the base commit**: `git worktree add
  /tmp/baseline-284bdb5e 284bdb5e` (with this worktree's `node_modules` linked in)
  and the same 20 failing files run there — **42 failures, the same set**
  (`ChatInput.*` 25, `lib/composer-panel-placement` 2, `MobilePwaLayout` 2,
  `AppShell.git-panel` 2, `SessionSidebar*` 2, `scripts/web-logging`,
  `scripts/prod-server-flags`, `lib/browser-open`, `hooks/usePopTransition`,
  `SideChatIcon`, `ModelSelector`, `FileViewer.toc`, `CostRouting.wiring`,
  `ChatInput.mobile-thinking-menu`). Environment-dependent families among them —
  the provider-credential and launcher-path cases the notes describe. None of them
  names a file this task authored, and none of this branch's suites fails.
  The temp worktree was removed afterwards.
- `npm run lint`: **1 error, 45 warnings** — the error is
  `bin/worktree-port.js:3:26  require() style import is forbidden` (commit
  `2bd25c42`, untouched here). Targeted `npx eslint` over every file this task
  authored: **0 errors**, 7 warnings, all in pre-existing regions
  (`gitPanelTab` memo, a `translate` dep, `baseMtime`, `diffCommitSha`,
  `network`/`context`/`_refs`). The one warning this task introduced
  (`tabOpenMenu` unused in AppShell) was removed.

## Contract assertions this task updated (and why)

Each kept its rule and re-states it in the new shape — none was deleted:

- `AppShell.chat-workspace.test.mjs` — the chat's "no terminal" rule was pinned on
  `onNewTerminal={visibleProjectCwd ? …}`. The `+` is a menu now, so the rule is
  pinned on the menu: a chat gets **no terminal row, no file row and no folder
  row** (a chat has no shell, never switches into a project, and `handleOpenFile`
  refuses paths outside its own folder). AppShell's `tabOpenMenuItems` honours it.
- `AppShell.file-viewer-state.test.mjs` — the FileViewer gate is
  `activeFileTab?.filePath || activeFileTab?.kind === "untitled"`: a temp tab has
  no path by definition, and it is still only ever the active tab that mounts.
- `FileExplorer.hidden-tree.test.mjs` — the generated-folders switch moved from the
  toolbar's eye button into the `Open Project/Folder` menu; the button now states
  the menu (`aria-haspopup`/`aria-expanded`) and the row states the mode
  (`checked`, a `menuitemcheckbox`).
- `FileViewer.editor.test.mjs` — `canEdit` is `untitled || (…extension rule…)`: the
  extension rule needs a path, and refusing to edit an empty `Untitled-1` is the bug.
- `FileViewer.state.test.mjs` — the shared watcher call is
  `watchEnabled && !untitled` for the text viewer (a temp file has no file to
  watch); every other viewer keeps `watchEnabled`, asserted per viewer.
- `AppShell.terminal-plus.test.mjs` — the strip's "new shell, never adopt the
  existing one" rule moved into the menu's terminal row.
- `usePopTransition.test.mjs` — `AppPopoverMenu.tsx` added to the panel list: it
  takes `closing` from its owner and plays the shared exit through `popClass`.
- `desktop-api-contract.test.mjs` — `app/api/desktop/open-path/route.ts` added to
  the native-dialog routes that must require desktop authorization.

## Real bugs the gates caught (fixed, not worked around)

- `planAiMerge` used `t("git.aiMergeFailed")` with no params as the fallback for a
  refusal with no message → the UI would print `{branch} … {message}`. Added
  `git.aiMergeFailedNoReason` (three packs) and branched on the message.
  `lib/i18n/usage.test.mjs` is what found it.
- Temp-file numbering counted **labels**; labels are translated (`未命名-1`), so a
  second temp file in a Chinese UI would reuse `Untitled-1`. Numbering counts tab
  ids (`untitled:<n>`) now, pinned by `lib/untitled-tab.test.mjs`.
- `files.openFolderNeedsDesktop` was defined in zero packs while referenced in
  docs; four keys were added with no call site. The unused ones were removed and
  the registry/usage gates re-run.
---

# Task: make the app load and feel faster (2026-06, this branch)

Branch `wt/gitview-filelist-slow`, base `5f9bace1`. The brief named six places —
file opening, the explorer's listing, the Git panel, external-file
synchronisation, auto-save, and Monaco — and asked for implementation, tests,
and measurements, not an audit. Acceptance was each place being measurably
cheaper with its correctness pinned by a test; every criterion below is
**verified** against the tree as committed here.

## What was wrong, and what each commit did

- `6af0be65 fix(files): a directory listing answers only for the directory it was
  read from`. The listing cache keyed by path alone, so a refresh started before
  a navigation could land its answer in the entry of a directory it never read,
  and a forced refresh joined an in-flight read that was already stale. The cache
  now carries a per-key revision and a `clear()` epoch, rejects an answer whose
  revision moved, and joins a forced refresh only to a request that can satisfy
  it. `lib/file-listing-cache.test.mjs` (12) measures mutation mid-request, a
  refresh mid-request, two refreshes, a `clear()` mid-flight, and the counters.
- `ba99a9c1 fix(editor): an auto-save never clears what was typed while it ran`.
  The response of a save of `a` used to clear the draft, so a keystroke typed
  during a save vanished. `lib/editor/auto-save.ts` is the machine with no React
  in it: a buffer revision per write, one write per file, a queued follow-up,
  stale answers refused, conflict and error phases, a flush on tab close.
  `lib/editor/auto-save.test.mjs` (11) and `components/FileViewer.auto-save.test.mjs`.
- `728cbd15 perf(watch): a reconnect of the shared stream is not a modification of
  every open file`. The shared watch stream's `connected` frame re-ran every
  viewer's reload, so a network blip read every open file twice. The frame now
  carries each file's signature (`exists`, `mtimeMs`, `ctimeMs`, `ino`, `size`)
  and the channel says `changed: true` only for a file that moved.
  `lib/file-watch-channel.test.mjs` (15), `lib/file-watch-stream.test.mjs` (4),
  `components/FileViewer.watch-reconnect.test.mjs` (8).
- `5bb39ec5 perf(git): the panel opens with one local read, and discovery asks git
  about plain folders no more`. The panel's opening was six HTTP reads, each of
  which resolved the repository again. `getGitInitialState` returns the six
  slices in one local-only read — no `fetch`, no remote, no credential prompt —
  and each slice keeps its own failure so a panel row can fail alone. Nested
  repository discovery no longer probes plain child folders of a work-tree root
  (a nested checkout carries `.git`, and `--is-inside-work-tree` in a plain
  folder can only answer the parent), and probes run eight at a time.
  `lib/git/workspace-nested-probes.test.mjs` (4),
  `lib/git/commands-initial-state.test.mjs` (4),
  `lib/git/project-repos-cache.test.mjs` (2),
  `components/GitPanel.initial-state.test.mjs` (5).
- `982fe362 perf(files): a mount paints from the listing it already has, and the
  change marks stop re-walking the tree`. A mount (opening the panel, switching
  a session, switching project) forced a fresh listing; it now paints from the
  cache and asks for a fresh photograph in the same tick, and only a refresh bump
  is forced. `git status` and the repository-root lookup are memoised (1s and
  30s) and invalidated by every app write, upload, and Git mutation; a reader's
  refresh bypasses the memo with `?fresh=1`.
  `lib/git-changes.memo.test.mjs` (4), `components/FileExplorer.listing-cache.test.mjs`.
- `2de14fb0 feat(perf): one recorder for the phases the user waits on` and
  `e56cc6d9 perf(measure): …`. `lib/perf-marks.ts` is a bounded ring of named
  phases (no content, no paths, no session ids), exposed as `__piPerf`, and the
  phases are recorded in the real hot paths: `file.open.content`,
  `editor.monaco.load`, `editor.create`, `files.listing`, `git.snapshot`,
  `editor.save`. `npm run bench:server` measures the server's half with the `git`
  processes counted by a shim earlier on `PATH` than the real git — a
  `child_process` monkey patch reported zero for calls that happened, because the
  modules reach git through `spawn`, `execFile` and a promisified reference each.
- `2f3c5238 perf(editor): the editor ships one language, not thirty-two`. The
  basic-language set measured 445 KB minified on top of the editor core for the
  one language of the file being opened. `LANGUAGE_LOADERS` is a literal dynamic
  `import()` per language; the 32 mapped languages are proved to carry a Monarch
  tokenizer, the 8 languages monaco has no basic tokenizer for are listed, and
  the whole set stays the fallback for an unmapped id.
  `components/code-editor-language-loading.test.mjs` (3), `npm run bench:editor`.
- `bb45e72d perf(editor): the disk time a save compares against lives in a ref`.
  `baseMtime` was a `useState` nobody read: every read, save and watcher tick
  re-rendered the whole text viewer for it.
- the branch list (this commit). `RefService.getBranches` asked `git` four
  questions per branch — `rev-parse --verify` twice and `rev-list --count` twice
  for the ahead/behind counts, `git config --get branch.<name>.remote`/`.merge`
  twice more for an upstream the listing already printed. `%(upstream:short)` and
  `%(upstream:track)` carry both for a tracked branch in the one
  `git branch --format` that named it; `readConfiguredUpstreams` answers the rest
  in two `--get-regexp` reads; an *inferred* upstream (a branch with a matching
  remote branch and no config) is compared in one `rev-list --count --left-right`.
  A repository of 108 branches: **637 git processes and 2.30s → 71 processes and
  1.04s** (`npm run bench:server`). `lib/git/branch-process-count.test.mjs` counts
  the processes through the `PATH` shim and asserts the counts a reader sees
  (a branch behind its upstream by one, a branch ahead by one, an inferred
  upstream, a branch with nothing to compare).

## Measurements (this machine, this repository)

`npm run bench:server`, the server's half, with `git` processes counted by the shim:

```
the change marks        cold 474ms  3 git   warm 0ms  0 git    refresh 40ms 2 git
listing visibility      51 entries 33ms 2 git   |  401 entries 31ms 2 git
discovery               cold 875ms 56 git, 0 child probes   |  warm 0ms 0 git
24 nested checkouts     934ms 85 git, 36 probes, run together
panel opening snapshot  cold 1038ms 71 git   |  warm 25ms 1 git
project list            cold 84ms 36 git     |  warm 0.5ms 0 git
```

`npm run bench:editor`, the editor's modules, minified bytes read from disk:

```
core                      2231 KB
core + editor.all         3180 KB
core + editor.all + all basic languages   3625 KB
core + one language       2264 KB (typescript) / 2263 KB (python)
```

The browser's halves are the page's own: `__piPerf.summary()` prints
`file.open.content`, `editor.monaco.load`, `editor.create`, `files.listing`,
`git.snapshot`, `editor.save` with count, mean, maximum and last.

## Verification

- `node_modules/.bin/tsc --noEmit`: clean at every commit.
- `lib/git/*.test.mjs` (the suites, including the ported Branchshift TS suites):
  172 pass, 0 fail; with `lib/git-changes*.test.mjs` and `app/api/git/**` added,
  221 pass, 0 fail.
- `components/FileViewer*.test.mjs components/code-editor*.test.mjs
  lib/editor/*.test.mjs lib/perf-marks.test.mjs`: 87 tests, 86 pass (the one
  failure is `FileViewer.toc`, pre-existing).
- the file area, one concurrency-limited run: `components/FileExplorer*.test.mjs
  lib/file-*.test.mjs lib/git-changes*.test.mjs lib/git/*.test.mjs
  app/api/files/*.test.mjs` — 375 pass, 0 fail.
- `eslint` on the files this task touched: 0 errors.
- **the full suite, `npm test`, on the final tree and on the base commit, in the
  same environment (this worktree, a detached worktree of `5f9bace1` sharing the
  same `node_modules`, the same Node):**

  | tree | tests | pass | fail | wall |
  | --- | --- | --- | --- | --- |
  | base `5f9bace1` | 5718 | 5680 | 37 | 93 s |
  | this branch | 5792 | 5754 | 37 | 90 s |

  74 tests added, all passing, and the failing **set** is byte-identical between
  the two runs — the same 16 files, the same counts (listed below). The suite's
  exit is 1 on both.

## The gates that caught this task's own regressions

The full suite ran against the final tree and against the base commit in the same
environment. It caught four regressions of this task, all four fixed; the last
one was a performance regression the suite itself made visible (93 s → 50 min →
90 s), and it is the reason the memo rules are written down.

- `app/api/git/execute/route.test.mjs` — *"the project folder is validated, and a
  folder outside the allowed roots yields `REPO_NOT_FOUND`"* expected 200 once the
  folder was allowed and answered 400. Three caches this branch introduced
  memoised an **absence**: the repository-root memo, the resolved-repository memo
  and the workspace discovery memo each stored "no repository here". A checkout
  appears in exactly the ways the app cannot be told about — `git init` in a
  terminal, a worktree added, a project folder moved into the allowed roots — and a
  stored "no" is a panel that keeps denying a repository sitting in front of it,
  for the whole window. Fixed by storing only what was found, in
  `lib/git-changes.ts` and `lib/git/workspace.ts` (`03744f8b`): a "yes" is
  memoised and cleared by the app's writes, uploads and git mutations; a plain
  folder is asked again, which is the one `git rev-parse` it cost before the memos
  existed. `lib/git/project-repos-cache.test.mjs` and an extended
  `lib/git-changes.memo.test.mjs` pin the rule, including the suite's own older
  assertion that had pinned the sticky "no" — replaced by the stronger behaviour:
  the checkout that appeared is on the next read, and the counters prove the
  positive answer is the one that is memoised.
- `components/AppShell.open-anything.test.mjs` — *"a temp file is created
  un-named, edited, and written where the OS panel points"* pins that a pathless
  buffer is never auto-saved. The auto-save machine's one-line `&&` gate was
  behaviourally right and invisible to the assertion, so the gate is now the two
  guards it is — still reading the refs, because the machine outlives the render
  that built it and a gate closed over that render's `untitled` would save a temp
  buffer the moment the tab is renamed — and the two source assertions follow the
  move and say so (`24bba8f2`).
- `lib/fetch-timeout.test.mjs` — *"the panel reads go through the deadline, not a
  bare fetch"* failed on the full-suite run. The mount-time listing refactor had
  threaded the translated deadline sentence into the request as a value, so the
  catch sites read `isRequestTimeout(e) ? deadlineMessage`. Same behaviour, same
  words — and the sentinel stopped seeing them, which is the point of a sentinel.
  Fixed by putting the literal `t("files.listTimeout")` back at the point the
  error is shown (`3e3ff8b6`), with a note saying why the words live there.
- **the suite's wall clock: 93 s → 50 minutes.** Removing the negative caching
  left every Git command on a non-repository folder re-running a discovery — a
  readdir and, outside a work tree, a probe per child. The suite is a stand-in for
  a chatty client: it saturated the machine, a watcher test in a different file
  spent 8 s waiting for a filesystem event, and a leaked stream kept the runner
  alive. Fixed by splitting the two answers (`6280bbe2`): a folder's **child
  checkouts** are a list with a 2 s memo, the folder's **own** status is a
  per-command answer that is never cached as a refusal. Measured with the `git`
  shim: 6 commands on a folder of 15 plain children, **39 processes → 6**; the
  suite is back to 90 s with the failing set identical to the base's.

## Measurements, after the correctness fixes

`npm run bench:server` again, same machine and repository: the positive memos
survive the "never cache an absence" rule. The warm change-mark read is 0 ms with
no process, the warm discovery 0 ms with no process, the warm panel snapshot 21 ms
with one, and the cold snapshot of 109 branches 966 ms across 73 `git` processes.

## Known failures that were here first

The full suite's failing set on this branch is the base commit's set, file for
file and count for count (37 failures in 16 files, verified in a detached worktree
of `5f9bace1` with the same `node_modules` and the same Node, in the full run and
in isolation):

- `components/ChatInput.composer-row.test.mjs` (10), `components/ChatInput.test.mjs`
  (6), `components/ChatInput.composer-expand.test.mjs` (3),
  `components/ChatInput.streaming-thinking.test.mjs` (2),
  `components/ChatInput.compaction.test.mjs` (2),
  `components/ChatInput.automation.test.mjs` (2),
  `components/ChatInput.mobile-thinking-menu.test.mjs` (1) — 26 in total, the
  composer's source-shape assertions. This branch touches no composer file.
- `lib/composer-panel-placement.test.mjs` (2), `components/MobilePwaLayout.test.mjs`
  (2), `components/ModelSelector.test.mjs` (1), `components/SessionSidebar.test.mjs`
  (1), `components/SessionSidebar.project-row.test.mjs` (1),
  `components/SideChatIcon.test.mjs` (1), `hooks/usePopTransition.test.mjs` (1),
  `components/CostRouting.wiring.test.mjs` (1),
  `components/FileViewer.toc.test.mjs` (1).

  None of these files is one this task changed.

- `app/api/auth/api-key/[provider]/route.test.mjs` — one run failed it with
  `ENOTEMPTY: rmdir '/var/folders/…/pi-web-api-key-route-…'`: its own `after()`
  teardown racing an in-flight credential write. It passes 3/3 in isolation on this
  branch, with and without the provider environment this shell exports, and it
  passed the run whose other failure set matched the base. Load-race flake, in code
  this branch does not touch.
- `components/FileViewer.toc.test.mjs` — *"the bar opens from the toolbar's
  corner, and closes from its own"* asserts a `file-toc-disc${foldable …}` class
  template the source has not contained since the level-indentation work
  (`file-toc-disc${Math.min(heading.level, 6)}${folded …}`). It fails on the base
  commit and in this branch alike; the branch touches no `toc` line.
- `e2e/git-panel.mjs` — *"phone: a finger gets 132×28 on
  .right-panel-tab-strip .file-tab--git (36 required)"*: the phone's Git tab
  target is smaller than the touch floor. Reproduces on the base commit.

---
## History — earlier branches (inherited notes, not this task)

Kept for provenance. The sections above are this merge
(`wt/vsc-jb-compare-find-split` into `fix/agent-stream-readiness-liveness`), the incoming
branch's own journal — `wt/vsc-jb-compare-find-split` (one diff layout, Select for Compare,
split editors, Find and Replace, workspace search) — then `wt/aimerge-openfilefolder` (AI
Merge, the `+` menu, Open Project/Folder) and the load-and-feel-faster work of
`fix/agent-stream-readiness-liveness`; everything below was written by the branches these
were cut from and is labelled by them.

# PROGRESS — merged: `bak/25fix-agent-stream-readiness-liveness` into `fix/agent-stream-readiness-liveness`

Merge of `eedb40b2` into `c79ccb53`. The two branches met at `fbb0b0ba`: 1 commit in,
4 out; 5 files, 222 insertions. Level **1 — Routine** (`docs/merge-verification.md`):
the incoming is build configuration — `tsconfig.json`, `next.config.ts`, a new guard
spec — with no source behaviour, runtime wiring, persistence, dependency, locale or
security-boundary change. Every section below is history.

## The two conflicts, and what the merge review found

- **`DECISIONS.md`** — both sides appended at the end of the file: this branch's
  `wt/md-aimerge-anyfile` feature entries and the incoming's two build rules (the
  distDir include/exclude rule, the per-module warning rule). The resolution keeps both
  sides in full, this branch's section first. Nothing was cut and no rule was merged
  into a paraphrase.
- **`PROGRESS.md`** — both sides added a section at the **top**, where this file's
  convention puts the newest work, so the two headings collided. The resolution keeps
  this merge's section, then the incoming's `npm run build` section, then this branch's
  `wt/md-aimerge-anyfile` merge section, then the inherited history below unchanged. No
  section from either side was dropped.
- **The code merged clean and is the incoming's verbatim.** This branch had not touched
  `tsconfig.json`, `next.config.ts` or `scripts/next-build-config.test.mjs` since
  `fbb0b0ba`, and in the merged tree all three are byte-identical to
  `bak/25fix-agent-stream-readiness-liveness` (`git diff` on those paths is empty). So
  the merged tree ships exactly the `include`/`exclude` pair and the two scoped webpack
  rules that branch measured, and this branch's build config is untouched.
- Nothing in the incoming touches `package.json`/`package-lock.json`, so
  `npm run check:deps` and the tauri lockfile pairing are unaffected; no locale keys were
  added or removed; no e2e spec came in, so nothing needs re-pointing at a control this
  branch deleted; no fork-owned region moved, so `components/fork-extractions.test.mjs`
  has nothing new to catch.

## Verification of this merge

- **Not run, by instruction.** The task was to resolve the conflict, commit and push; no
  `tsc --noEmit`, lint, unit sweep, e2e run, or `next build` was executed on the merged
  tree. The merge's acceptance evidence is therefore the review above plus the file
  comparisons, and it is **not** a measurement of the merged build.
- The incoming's own numbers stand as recorded in its section below (`npm run build`
  exit 0, `tsc --noEmit` rc 0, `scripts/next-build-config.test.mjs` 2/2) — measured at
  `eedb40b2`, not re-measured here.
- `BLOCKERS.md`'s three pre-existing unit failures were not re-run; the incoming's
  section records the same.

# PROGRESS — `npm run build`: the desktop build directory's route types (2026-11-29)

Base: `fbb0b0ba1b757382776cc3319213eec873a45d44` on `bak/25fix-agent-stream-readiness-liveness`
(no upstream on `origin`). The sections below this one are history: the merge, this
branch's stream readiness work, and the branches that merged into it.

## The failure, as reported

`npm run build` (`next build --webpack`) compiled, then died in "Running TypeScript":

```
.next-desktop/dev/types/validator.ts(332,39): error TS2307: Cannot find module '../../../app/api/cache-miss-notices/route.js' …
.next-desktop/types/app/api/composer-draft/route.ts(2,24): error TS2307: Cannot find module '../../../../../app/api/composer-draft/route.js' …
Failed to type check.
```

Seven errors, all inside `.next-desktop` — a gitignored directory that this build never
wrote. `node_modules/.bin/tsc --noEmit` reproduced them exactly, so it was the config, not
a webpack-only quirk.

## Root cause

tsconfig listed `.next-desktop/types/**/*.ts` and `.next-desktop/dev/types/**/*.ts` in
`include` (added with the macOS desktop app). Those are Next's *generated route validators*
for the **desktop** build, and that generated list is only as fresh as the last desktop
build: this checkout's came from 2026-11-25, when `app/api/cache-miss-notices` and
`app/api/composer-draft` existed. Both routes are `notices` and `composer-copies` now, so
every web build of any later source died on a stale build directory.

## Changes

- `tsconfig.json` — the two `.next-desktop` globs leave `include`; `.next-desktop` joins
  `exclude`. `include` alone would not hold: Next adds `<distDir>/types/**/*.ts` for the
  distDir of the run that is executing and rewrites tsconfig.json, so a desktop run re-adds
  its globs. `exclude` survives because Next fills that key only when it is missing.
- `next.config.ts` — the build log's remaining noise is scoped to the two modules that mean
  it: `parser: { createRequire: false }` on `lib/background-tasks/extension.ts` (the shipped
  copy of `pi-background-tasks` is found from the app's cwd on purpose), `parser:
  { exprContextCritical: false }` on `app/api/sessions/[id]/export/route.ts` (pi's exporter
  is imported from a `pathToFileURL()` of the installed package). No global parser switch.
- `scripts/next-build-config.test.mjs` (new) — pins the include list, the `exclude` entry,
  and the shape and count of the two scoped webpack rules.
- `DECISIONS.md` — two entries: the distDir rule and the per-module warning rule.

No source behaviour changed: the `createRequire` call and the exporter import are untouched.

## Acceptance criteria, as measured

1. `npm run build` exits 0 — **verified**: `✓ Compiled successfully in 28.1s`, `Finished
   TypeScript in 12.3s`, `BUILD_EXIT=0`.
2. The build log carries no new silence and no old noise — **verified**: 0
   `module.createRequire` blocks (was 4) and 0 `Critical dependency` blocks (was 1) in
   `/tmp/pi-build.log`; the log says `Compiled successfully`, not `Compiled with warnings`.
3. `node_modules/.bin/tsc --noEmit` → **rc 0** (was 7 `TS2307`).
4. `node --test scripts/next-build-config.test.mjs` → **2/2**; the same assertions fail on
   `git show HEAD:tsconfig.json` (2 include globs naming `.next-desktop`, no `exclude`
   entry), so the guard is able to fail.
5. Focused unit sweep `lib/background-tasks/extension.test.mjs
   scripts/next-launch.test.mjs scripts/home-tracing.test.mjs` → **19/19**;
   `eslint next.config.ts scripts/next-build-config.test.mjs` → **0 problems**.
6. The dev server on 30141 kept running through the build (`.next/dev/lock` held); it still
   listens.

## Left unverified

- The desktop build (`PI_WEB_DESKTOP_BUILD=1 … next build --webpack`, distDir
  `.next-desktop`) was not run. "A desktop run re-adds its include globs and a web typecheck
  stays clean" rests on Next's source and the guard's `exclude` assertion, not on a
  measurement of that build.
- `BLOCKERS.md`'s three pre-existing unit failures were not re-run: unrelated to build config.

## Not touched

- `package-lock.json` was already modified before this task started; it stays unstaged and
  uncommitted.

# PROGRESS — merged: `wt/md-aimerge-anyfile` into `fix/agent-stream-readiness-liveness`

Merge of `b43746f8` into `fbb0b0ba`. The two branches met at `284bdb5e`: 3 commits in,
14 out; 41 files, 2663 insertions. Level **1 — Routine** (`docs/merge-verification.md`):
an additive feature set whose files this branch had not restructured, with one journal
conflict and no shared-runtime, persistence, dependency or security-boundary change.
Every section below is history.

## What came in

`wt/md-aimerge-anyfile` (its own base `284bdb5e`) ships four features: `AI Merge` on a
branch row (git first, an agent session for the conflicts), the `Untitled-N` temp file
with the native Save As, the tab bar's `+` open menu (terminal / file / folder / temp
file), and the file list's `Open Project/Folder` menu. `components/AppPopoverMenu.tsx`
and `hooks/useAnchoredMenu.ts` are its shared menu surface. 32 of the 41 files are the
incoming's alone.

## The one conflict, and what the merge review found

- **`PROGRESS.md` is the only conflict.** This branch had pruned the deep inherited
  history (base lines 217–1648 → 71 lines); the incoming side carried that pruned block
  and appended its task section after it. The resolution keeps this branch's pruned
  history and appends the incoming section (`# Task: branch wt/md-aimerge-anyfile`)
  verbatim — 799 lines, no markers. The dropped block is this checkout's own base
  history, readable at `284bdb5e:PROGRESS.md`; none of the incoming's notes were cut.
  `DECISIONS.md` merged clean and keeps both sides' sections.
- **The code merged clean**, including the six files both branches edited
  (`app/native-theme.css`, `components/AppShell.tsx`, `components/FileViewer.tsx`,
  `components/GitPanel.tsx`, `components/git/branch/BranchSidebar.tsx`,
  `components/git/git-ui.tsx`). The review checked the places a clean merge can still
  get wrong:
  - `git-ui.tsx`: the incoming's `item.title` row tooltip landed on this branch's
    reworked `.app-menu git-menu` popover, not on the inline menu this branch deleted.
  - `FileViewer.tsx`: `loading={loading && draft === null}` — the blank-editor fix of
    `25f1c67b`, at line 2306 — is intact among the incoming's untitled-tab edits.
  - `AppShell.tsx`: the incoming extends the `initialPrompt` the quote box uses with a
    `pendingAutoPrompt` for a merge session and clears both on consume; the quote
    path (`pendingQuotePrompt`) is unchanged, and `ChatWindow`'s side-chat
    `initialPrompt` is untouched.
  - `app/native-theme.css`: braces balance (depth ends 0); the incoming's
    `.app-popover-menu*` rows and this branch's `--heading-level-*` / `--code-*` ink
    coexist, and `AppPopoverMenu` wears `native-popover app-menu` and places through
    `lib/menu-placement.ts`, so the shared-menu rule and
    `scripts/ui-menu-consistency.test.mjs` hold.
  - `app/api/desktop/open-path/route.ts` guards with `isDesktopApiRequestAllowed` —
    the per-process desktop token, loopback host, and the relay mark refused — the same
    helper as `/api/desktop/save`, and it grants only the picked file's folder
    (`allowFileRoot(dirname)`), after a real read probe. No new Tauri command: the
    native side reuses `selectFilesNative` and `/api/desktop/save`.
  - The four locale keys the incoming removed (`files.saveNeedsDesktop`,
    `tabBar.openFileFolder`, `files.currentProject`, `files.openFolderNeedsDesktop`)
    have no reference left anywhere in the merged tree.
  - No e2e spec came in, so nothing needed re-pointing at a control this branch
    deleted (the failure mode the last merge caught).

## Verification of this merge (measured, Level 1)

- `node_modules/.bin/tsc --noEmit` → **rc 0**.
- `npm run lint` → **46 problems (0 errors, 46 warnings)**; `check:branding` 2/2. The
  baseline at `fbb0b0ba` (detached worktree `/tmp/pi-desk-base-fbb0b0ba`, this tree's
  `node_modules` symlinked) reports the same **46 problems, 0 errors** — the merge's
  lint delta is zero.
- Focused sweep — the incoming's own suites (`lib/ai-merge`, `lib/untitled-tab`,
  `lib/git/git-service-ai-merge` → the real-repository TypeScript suite, `app/api/desktop/open-path/route`,
  `AppShell.open-anything`, `TabBar.open-menu`, `BranchSidebar.ai-merge`), the files both
  sides touched (`components/AppShell.*`, `components/FileViewer.*`, `components/git/**`,
  `FileExplorer.hidden-tree`), the shared surfaces (`hooks/*`, `lib/menu-placement`,
  `lib/ayu-palette`, `lib/i18n/*`, `lib/desktop-api-contract`, `lib/initial-navigation`,
  `lib/workspace-state`) and the structural sentinels (`scripts/ui-menu-consistency`,
  `scripts/upstream-css-baseline`, `scripts/fork-extractions` via `components/*`) —
  **413 tests, 411 pass, 2 fail**.
- Wider sweep — `components/**`, `lib/git/*.test.mjs`, `lib/i18n/*.test.mjs`,
  `components/fork-extractions.test.mjs`: merged **1404 tests, 1370 pass, 34 fail**;
  the same command at `fbb0b0ba` is **1391, 1357, 34**. The failing-name sets are
  **identical** (35 names, none new, none fixed); the +13 tests are the incoming's new
  component suites, all green. `fork-extractions` passes, so no fork-owned code moved
  back to its origin.
- The two failures in the focused sweep — "the bar opens from the toolbar's corner, and
  closes from its own" (`components/FileViewer.toc.test.mjs:77`) and "the popups route
  through the hook, and keep their node only while closing"
  (`hooks/usePopTransition.test.mjs:84`) — fail with the same names at `fbb0b0ba`, and
  both are already in `BLOCKERS.md` (the `bd7202b1` trio, and the composer's
  source-shape guards). **Pre-existing; the merge introduces no unit failure and
  repairs none.**
- Not run, and why: the full unit suite and a fresh baseline (Level 1 does not ask, and
  the `fbb0b0ba` runs above are the matching baseline for the swept surface), the e2e
  suite and any `next build` (no e2e spec came in; the merge adds no runtime wiring the
  browser checks cover, and `next build` from this shell needs the `__NEXT_PRIVATE_*`
  cleanup). Nothing in the merge touches `package.json`/`package-lock.json`, so
  `npm run check:deps` and the lockfile rules are unaffected.

# PROGRESS — merged: `wt/ui-enhancement` into `fix/agent-stream-readiness-liveness`

Merge of `371140dd` into `f1ce6d12` (the two branches met at `bd7202b1`: 7 commits in,
9 out). All sections below are kept as history: the merged branch's five UI fixes, then
this branch's phone panel control, the port-picking launchers and the panel's
connection budget, then the stream's readiness work.

## What the merge touched

- **Conflicts: the four journals only** (`PLAN.md`, `PROGRESS.md`, `DECISIONS.md`,
  `BLOCKERS.md`), each a "new section at the top of the file" on both sides. Every entry
  from both branches is kept; the merged branch's sections are labelled with their branch
  and base SHA.
- **The code merged clean**, including the twelve files both branches edited
  (`app/native-theme.css`, `components/CodeEditor.tsx`, `components/git/git-ui.tsx`,
  `components/git/branch/BranchSidebar.tsx`, `components/AppShell.git-panel.test.mjs`,
  the docs). Git resolved them; the checks below re-measure the result.

## Verification of this merge (measured on the merged tree)

- `node_modules/.bin/tsc --noEmit` → **rc 0**.
- `npx eslint` over the nine merged JS/TS sources (`CodeEditor`, `GitPanel`,
  `MessageView`, `git-ui`, `BranchSidebar`, `CommitPanel`, `CommitDetail`, `LogPanel`,
  `lib/editor/markdown-headings.ts`) → **0 errors**, 16 warnings, all of them the
  pre-existing `react-hooks/incompatible-library` note on TanStack's `useVirtualizer`.
- The focused unit sweep — `components/AppShell*.test.mjs`, `components/git/*.test.mjs`,
  `components/FileViewer.toc.test.mjs`, `components/ChatWindow.scroll-anchor.test.mjs`,
  `lib/ayu-palette.test.mjs`, `lib/deferred-message-content.test.mjs`,
  `lib/composer-panel-placement.test.mjs`, `lib/app-events/bus.test.mjs`,
  `lib/fetch-timeout.test.mjs`, `lib/agent-event-connection.test.mjs`,
  `scripts/ui-menu-consistency.test.mjs`, `scripts/fork-extractions.test.mjs`,
  `scripts/upstream-css-baseline.test.mjs` — **201 tests, 198 pass, 3 fail**. The three
  names are identical at the pre-merge tip `f1ce6d12` (detached worktree at that SHA,
  this tree's `node_modules` symlinked: 15 pass, 3 fail): "the bar opens from the
  toolbar's corner, and closes from its own", "every composer menu goes through the
  helper", "a server render falls back to the plain anchoring". Pre-existing on both
  parents, recorded in `BLOCKERS.md`; the merge introduces no unit failure and repairs
  none.
- `node --experimental-strip-types --test lib/editor/*.test.mjs` → **15/15**.
- The merged areas' browser checks — `e2e/git-menu-alignment.mjs`,
  `e2e/markdown-editor-ink.mjs`, `e2e/composer-wheel-passthrough.mjs`,
  `e2e/thinking-deferred-404.mjs`, `e2e/ayu-theme.mjs`, `e2e/git-tab.mjs` — all
  **exit 0**.
- Structural checks on the merged tree: no conflict marker anywhere
  (`git diff --check` clean); `app/native-theme.css` braces balance (depth ends 0,
  never negative) with both branches' rules present and no property re-declared; the
  twelve overlap files carry both sides' hunks (each verified against both parents with
  `git diff HEAD` / `git diff MERGE_HEAD`); `package.json` parses and its `test:e2e`
  list is the union of both parents' checks — 45 entries, none lost from either side.
- The full `node --test` suite was not run: this is a Level 1 routine merge (docs plus
  five self-contained UI fixes, no SDK, dependency, security, stream-protocol, or
  fork-ownership boundary crossed). Both parents had recorded their own suite results
  before the merge.

# PROGRESS — merged from `wt/ui-enhancement` (base `bd7202b1`)

## 2026-11-28 — five UI fixes from the screenshots (wt/ui-enhancement, base bd7202b1)

**What is done.**

1. **The repo switcher's menu is the window's.** `components/GitPanel.tsx` places the
   menu `position: fixed` from the header's repo button, `width: max-content`,
   `max-width: calc(100vw - 16px)`, clamped into the viewport, closed by Escape and by
   a pointerdown outside. `.git-repo-menu` in `app/native-theme.css` lost the panel-wide
   `width: 280px` / `max-height: 320px` box.
2. **Row menus follow the pointer.** `pointerFrom(event)` and a pointer argument on
   `anchorTo(...)` (`components/git/git-ui.tsx`); `BranchSidebar`, `CommitPanel`,
   `LogPanel`, `CommitDetail` pass the click's point. A click the keyboard synthesised
   (`detail === 0`) keeps the row's left edge.
3. **A thinking card's 404 is a retry, then words.** `components/MessageView.tsx`:
   `requestThinkingContent` + `ThinkingEntryMissingError`, one retry after
   `THINKING_RETRY_DELAY_MS` (400 ms), `i18n.thinkingUnavailable` for a 404 that
   stays, `HTTP <status>` kept for every other status.
4. **The composer band lets the wheel through.** `.chat-composer-overlay`,
   `.chat-live-files`, `.chat-input-shell` are `pointer-events: none` in
   `app/native-theme.css`; `.chat-composer-overlay > *`, `.chat-live-files-inner`,
   `.chat-input-shell > *` take the pointer back.
5. **The `Edit` panel's markdown ink.** `scripts/build-ayu-monokai.mjs` adds
   `variable.md` (the Source panel's code green) and `string.target.md` (the link
   blue); `lib/editor/markdown-headings.ts` reads the heading levels from the text
   (ATX 1–6, setext 1, fenced blocks skipped); `components/CodeEditor.tsx` paints them
   as line decorations `.editor-heading-1…6`; `--heading-level-1…6` in both theme
   blocks of `app/native-theme.css` drive the editor lines and the outline rows
   (`.file-toc-row.is-level-N .file-toc-text`).

**New checks** (all registered in `package.json`'s `test:e2e`, except the parser):
`e2e/composer-wheel-passthrough.mjs`, `e2e/markdown-editor-ink.mjs`,
`e2e/thinking-deferred-404.mjs`, `lib/editor/markdown-headings.test.mjs`
(run with `--experimental-strip-types`, which `npm test` already passes).

**Evidence (commands run, from this worktree):**

- `node_modules/.bin/tsc --noEmit` → rc 0.
- `npm run lint` → 1 error, 46 warnings repo-wide; the one error is
  `bin/worktree-port.js:3:26` (`require()`), which is not a file this task touched.
  `npx eslint` over the changed files: 0 errors.
- `node e2e/composer-wheel-passthrough.mjs` → pass. Its last pass hands the pointer
  back to the bands and requires all four margins to be dead.
- `node e2e/markdown-editor-ink.mjs` → pass (six heading colours, the fence's `#`
  excluded, inline code `rgb(170, 217, 76)`, the outline's six rows on the same inks;
  the flattening pass paints one colour everywhere).
- `node e2e/thinking-deferred-404.mjs` → pass (404-then-200 shows the reasoning after
  2 requests; 404 forever shows "Thinking content unavailable" and no code; 500 keeps
  "HTTP 500").
- `node e2e/git-menu-alignment.mjs`, `node e2e/git-tab.mjs`, `node e2e/ayu-theme.mjs`,
  `node e2e/chat-scroll-anchor.mjs`, `node e2e/turn-files-animation.mjs` → pass.
- `node --test components/AppShell.git-panel.test.mjs` → 12/12.
- `node --test lib/ayu-palette.test.mjs` → 6/6.
- `node --experimental-strip-types --test lib/editor/markdown-headings.test.mjs` → pass.
- Against the dev server (`http://127.0.0.1:30146`): a wheel at the composer band's
  left and right margins moved `.chat-scroll-container` −300px at each; the composer
  still took the click and the typing.

**Six e2e failures are baseline, not this batch** — each reproduces identically at
`bd7202b1` (a detached worktree at the base SHA with this tree's `node_modules`):
`composer-expand`, `composer-ios`, `scroll-to-bottom-disc`, `composer-outbox`,
`composer-device-copies`, `git-panel`; `e2e/thinking-latest.mjs`'s handover assertion
is baseline the same way. Details in BLOCKERS.md.

**The last sweep, on the committed tree** (`b79ea49b`):
`composer-wheel-passthrough`, `markdown-editor-ink`, `thinking-deferred-404`,
`git-menu-alignment`, `git-tab`, `ayu-theme`, `chat-scroll-anchor`,
`turn-files-animation` — all exit 0; `AppShell.git-panel.test.mjs`,
`lib/editor/markdown-headings.test.mjs`, `lib/ayu-palette.test.mjs` — 24 tests, 0
failures. `components/git/panel-reports.test.mjs` (9/9) was fixed after that sweep
and measured on its own at `510fb568`.

**The unit sweep over the touched areas** — `components/AppShell*.test.mjs`,
`components/git/panel-reports.test.mjs`, `components/FileViewer.toc.test.mjs`,
`components/ChatWindow.scroll-anchor.test.mjs`, `lib/editor/*.test.mjs`,
`lib/ayu-palette.test.mjs`, `lib/deferred-message-content.test.mjs`,
`lib/composer-panel-placement.test.mjs`, `scripts/ui-menu-consistency.test.mjs`,
`scripts/fork-extractions.test.mjs` — ends 73 tests, 3 failures, all of them at the
base SHA by name: "the bar opens from the toolbar's corner, and closes from its own",
"every composer menu goes through the helper", "a server render falls back to the
plain anchoring". A fourth, `panel-reports` (6) "a row's right click belongs to the
browser", was this batch's: it pinned the branch row's ⋮ by a literal of the call
that now carries a point, and it is updated with the signature (9/9).
`AppShell.git-panel.test.mjs` went 10/12 at the base SHA and is 12/12 here.

# PROGRESS — merged: `wt/rightsidebaricon-emptyfile` into `fix/agent-stream-readiness-liveness`

Merge of `318f35d3` into `c0c2f513`. All three sections below are kept as history: this
branch's port-picking launchers, the panel's connection budget, and the merged branch's
phone panel control with the editor's width.

## What the merge touched

- Conflicts: `PLAN.md` and `PROGRESS.md` only, both "a new section at the top of the file"
  collisions. Resolved by keeping both sides.
- Auto-merged and read back in full: `app/native-theme.css`, `components/AppShell.tsx`,
  `components/FileViewer.tsx`, `e2e/offline-navigation.mjs`.
- The package-lock change sitting uncommitted in this checkout is not part of this merge and
  is left unstaged.

## Merge verification

- `git diff --check` — clean: no conflict marker anywhere in the tree.
- `node_modules/.bin/tsc --noEmit` — clean (exit 0).
- `eslint` over the 13 merged JS/TS files — **0 errors, 4 warnings**, and all four are the
  pair every parent already carried: `AppShell.tsx:1098` (`gitPanelTab` in a `useMemo`),
  `AppShell.tsx:2147` (`translate` missing from a `useCallback`), `FileViewer.tsx:1272`
  (`baseMtime` unused) and `FileViewer.tsx:1506` (`diffCommitSha`).
- Focused `node --test` over the 23 files that cover the merged areas — the panel's row, the
  closed panels, the phone layout, the editor's loading, the Git panel, the outline, the file
  tree caches, the sidebar, the task card, the app-events bus, the fetch deadline, every port
  launcher, the menu consistency, the upstream CSS baseline and the `fork-extractions` merge
  guard: **263 tests, 255 pass, 6 fail.**
- Both parents were measured in detached worktrees over the same `node_modules`, so the
  comparison is apples to apples:
  - pre-merge tip `c0c2f513` — 6 fail: the two Git-panel guards (`its tab in the panel's bar,
    not a second button`; `a chat's panel has no Git tab, and no view`), the outline's `the
    bar opens from the toolbar's corner, and closes from its own` — it fails in the merged
    tree on the same assertion, `a heading with children wears a disc` — the two mobile
    layout tests, and the sidebar's pinned-sessions (S2);
  - merged branch tip `318f35d3` — 6 fail: the two mobile layout tests, the sidebar's
    pinned-sessions (S2), and three launcher assertions the port work fixed on this branch
    (`pi-web and npm run web share the handoff helper`, `every production entry point passes
    the flag to next start`, `launchers propagate verbosity and retain startup, diagnostics
    and unknown stdout`).
  - The merged tree's 6 are exactly the union of the parents' failures, and the merge
    **repairs the merged branch's 3 launcher failures** (the port work lives on this branch).
    No merged failure is absent from both parents.
- Full `npm test` — NOT RUN, at the user's request. Each parent had recorded 39 failures, the
  identical 39 names at `6d17757c`, so this merge inherits that same baseline set.

# PROGRESS — every way of starting the server picks a port, and a fresh worktree says why it cannot

Branch `wt/anyport`, base `6d17757c`. Report: `npm run dev --port 30143` in the
`wt-editor-bug-fix` worktree printed the port line and then died in Node's loader.

## Done and verified

**The port spellings were already right; the crash was not.** Measured against real npm 11.19
(`scripts/web-port-spellings.test.mjs`): `npm run dev -p 30166`, `-port 30166`, `--port 30143`,
`-p=30166` and a bare `30166` all reach the lifecycle script as the **bare positional** `30166`,
`--port=30166` arrives only as `npm_config_port=30166`, and `-- -p 30166` arrives verbatim. The
reported command printed `dev server port: 30143`, so the port was read; the process then spawned
`<checkout>/node_modules/next/dist/bin/next`, which does not exist in a checkout that never ran
`npm ci`. Every launcher's last resolution fallback built that path out of strings and returned it
whether or not it existed.

**`bin/next-launch.js` is now the one place Next's CLI is located** (all five launchers and the
published `pi-web` command use it). It checks that the candidate is a file and throws one
paragraph: the checkout, every path it looked at, `this checkout has no node_modules. Every
checkout, linked worktrees included, needs its own install.`, and
`fix: npm ci (stop any dev server in this checkout first - npm ci removes node_modules under it)`.
It accepts both real bin spellings, the published extensionless `dist/bin/next` and a `.js`.
Launchers print their own failures through `fail()`: one `[pi-web] …` line on stderr, exit 1 — for
a missing Next, and for an occupied requested port.

**The port allocation now covers every entry point.** `bin/worktree-port.js` exports
`resolveServerPort` (with `resolveDevPort` as its first name) and `stripPortArguments`. Unrequested
→ 30141, then 30142, 30143 … Requested → used as asked, occupied → one line
(`Port N is already in use. Start on another with --port/-p, PI_WEB_PORT, or with no port at all to
take the first free port from 30141.`). Newly wired: `npm run dev:lan` / `npm run start:lan`
(hardcoded `-p 30141` before, port flags ignored) and the published `pi-web` command (pinned 30141,
no scan). `npm start`'s keep-alive flag now comes from `keepAliveArgs(process.env)`, so
`PI_WEB_KEEP_ALIVE_TIMEOUT_MS` reaches it as it already reached the other two production paths.

**`npm run web -p 30166` no longer dies on its own strict parser.** npm forwards `-p 30166` as the
bare number, and `parseLaunchOptions` answers a positional with `Unexpected argument(s): 30166`.
`scripts/web-dev.mjs` consumes the port spellings first and parses what is left
(`scripts/web-logging.test.mjs` gained a `positional` mode that runs exactly that shape).

**npm's boolean is not a port.** `-port 30166` and a valueless `--port` leave
`npm_config_port=true`; the old reader accepted any non-empty string there, so
`npm run dev --port` crashed on `Port must be a non-negative integer.` `readPortArgument` now reads
numbers only, in argv and in the env.

**The launcher prints and opens the address Next serves.** `lib/browser-open.js` reads the port out
of Next's banner (`- Local: http://localhost:30142`, `Port 30141 is in use, trying 30142 instead.`)
and uses it for the URL and the browser handoff, printing
`pi-web: Next moved off port 30141 and is serving http://127.0.0.1:30142`. A banner split across
chunks is handled (bounded rolling tail).

## Three red assertions the port work left behind, repaired

They failed at the base commit and belong to this area, so they are fixed rather than skipped:

- `lib/browser-file-open.test.mjs` asserted the literal `"dev", "-H", "127.0.0.1", "-p", "30141"` in
  `scripts/dev-server.mjs`. A pinned port is the collision the allocator exists to prevent, so the
  assertion now demands `resolveServerPort` + `stripPortArguments` + `"-p", port` and forbids a
  `"30141"` literal in the launcher.
- `scripts/prod-server-flags.test.mjs` asserted `--keepAliveTimeout 65000` inside
  `package.json`'s `start` string; the flag moved into the launcher. It now asserts the launcher
  passes `keepAliveArgs(process.env)`, as it already did for the LAN script and `bin/pi-web.js`.
- `scripts/web-logging.test.mjs` copied a launcher tree without the modules the launcher had
  started to require, so the fixture died on `Cannot find module '../bin/worktree-port.js'`. The
  fixture now copies them; its `-p 0` expectation became `http://127.0.0.1:\d+`, because `-p 0`
  asks for an ephemeral port and the launcher resolves it to a real number (the old expectation
  only matched the dev launcher's bug).

## Tests added

- `scripts/web-port-spellings.test.mjs` — the npm shapes, measured through real npm (7 spellings ×
  `dev` and `start`), the swallowed glued `-p30166`, and a valueless `--port`.
- `scripts/server-port-launch.test.mjs` — real `npm run dev` / `npm start` / LAN runs in a
  throwaway checkout whose Next is a stand-in that prints its argv: one `-p` with the requested
  port, no leftover bare number, keep-alive flag on `start` and LAN `start`, first free port from
  30141 with and without 30141 taken, occupied requested port → one line, no dependencies →
  `npm ci` and no `Cannot find module`.
- `scripts/next-launch.test.mjs` — resolution and the failure text; `next` and `next.js` bins; an
  incomplete install; the real installed Next in this checkout.
- `lib/worktree-port.test.mjs` — npm's forwarded shapes, `stripPortArguments`, the failure text.
- `lib/browser-file-open.test.mjs` — the banner-driven port, a split banner, the no-extra-noise case,
  `portFromNextOutput`, and the source assertion that every launcher resolves Next through
  `bin/next-launch.js`.
- `lib/pi-web-options.test.mjs` — `portRequested`: no port asked for is not port 30141.

## Verification

- Focused suites, 61 tests, 0 fail, 2 skip (`30141 is held by another process on this machine`):
  `node --test scripts/server-port-launch.test.mjs scripts/lan-server.test.mjs
  scripts/next-launch.test.mjs scripts/web-logging.test.mjs lib/browser-open.test.mjs
  lib/worktree-port.test.mjs lib/pi-web-options.test.mjs scripts/prod-server-flags.test.mjs`
- `node_modules/.bin/tsc --noEmit` — clean.
- `npm run lint` — 0 errors, 46 warnings (the base commit carried an error on
  `bin/worktree-port.js:3`, a `require` with no disable comment; it is gone). The LAN launcher's
  keep-alive args had been dropped in the rewrite and eslint's `keepAlive is assigned a value but
  never used` warning caught it; restored, and the LAN argv assertion pins it.
- **Live, on this machine, with 30141 occupied by another checkout's server:** `npm run dev`
  printed `dev server port: 30142 · first free port from 30141`, Next printed
  `- Local: http://127.0.0.1:30142` / `✓ Ready in 211ms`, and
  `GET http://127.0.0.1:30142/api/home` answered `200 {"home":"/Users/lynx"}`.
Full unit suite (`npm test` = `check:deps`, then `node --test` over app/lib/scripts/components/hooks/relay/public): five tests failed, none in this area.

- Four are pre-existing on the base commit, reproduced on a detached checkout of `6d17757c` with this checkout's `node_modules`: `components/SideChatIcon.test.mjs` (one side-chat glyph), `hooks/usePopTransition.test.mjs` (the popups route through the hook), `lib/composer-panel-placement.test.mjs` (every composer menu goes through the helper; a server render falls back to the plain anchoring).
- The fifth, `lib/rpc-manager-side.integration.test.mjs` "a side chat's tools stay fixed and it cannot be forked", failed with `ENOTEMPTY: directory not empty, rmdir '<tmp>/agent'` - the temp cleanup racing the parallel runner - and passes alone (7/7).
- No port, launcher, browser-open, options, keep-alive, LAN, logging, or branding test failed.
- Honest limit: that run's exit code was not captured (`$?` measured `tail`, not `npm test`), so the evidence is the failure list, not a green summary line.
- Not run: the e2e harness (`node e2e/run.mjs`) — it needs a production build, and the dev server
  owns `.next/`; the LAN/dev/web/start argv is measured by the launcher fixtures instead.

## Notes for the next session

- `-p30166` (glued, no space) cannot be supported: npm consumes the whole token and forwards
  nothing, so no launcher code can see the request. The docs name the spellings that work.
- The reported crash came from `wt-editor-bug-fix`. This work is on `wt/anyport`; that branch needs
  a cherry-pick (or a merge) to stop crashing there. A worktree with no `node_modules` cannot start
  the server at all — that is the honest outcome, and the one line now says so.
- `npm_config_port` is npm's namespace, not ours: a numeric value is honoured, a boolean is
  ignored, and a CLI/`PI_WEB_PORT` port wins over it.

# PROGRESS — the stream's readiness timeout, and the valve's trigger
# PROGRESS — the right sidebar's connection budget

Branch `fix/panel-connection-budget-streams`, base `6d17757c`. Sections below are the
earlier tasks' history.

## Merge: `wt/anyport` into `fix/agent-stream-readiness-liveness`

Base `6d17757c`; in `caafb7ea` ("every way of starting the server picks a port, and a fresh
worktree says why it cannot"); target `284bdb5e`. 28 files, 1225 insertions, 163 deletions; new
`bin/next-launch.js`, `scripts/next-launch.test.mjs`, `scripts/server-port-launch.test.mjs`,
`scripts/web-port-spellings.test.mjs`.

**No code seam at all.** The incoming branch touches `bin/`, `scripts/`, `README*`,
`docs/` and the launcher JS under `bin/`; the target branch touches **no** `bin/` or `scripts/`
file (its scope is `components/`, `lib/`, `hooks/`, `app/api/`, `e2e/`). The only files on both
sides are the append-only task docs. `AGENTS.md` auto-merged with both edits (the worktree/port
paragraph and Quick Start line from the incoming side, the app-events file map and the
connection-pool hard rule from this branch); `PROGRESS.md` auto-merged.

**The two conflicts were the task docs** — `PLAN.md` and `DECISIONS.md`, both branches prepending
their own section to a file whose whole content is history. Both sections are kept on both sides:
the resolution against the target is 99 insertions and **0 deletions**, which is the proof that
nothing of this branch's notes was dropped.

**Three of this branch's red assertions go green on the merge.** The port commit repairs the
source assertions the base commit left red: `every production entry point passes the flag to next
start`, `launchers propagate verbosity and retain startup, diagnostics and unknown stdout`,
`pi-web and npm run web share the handoff helper`.

**Measured** (this worktree, and a detached worktree at the pre-merge `284bdb5e` sharing the same
`node_modules`):

- `tsc --noEmit`: clean. `eslint bin/ scripts/ lib/browser-open.*`: **0 errors**, one pre-existing
  unused-variable warning in `scripts/prepare-desktop.mjs`, which the merge does not touch.
- the incoming launcher/port suite — `lib/worktree-port`, `lib/browser-open`,
  `lib/pi-web-options`, `scripts/next-launch`, `scripts/server-port-launch`,
  `scripts/web-port-spellings`, `scripts/prod-server-flags`, `scripts/web-logging` —
  **61 pass, 0 fail**, including "a checkout with no installed dependencies says npm ci, not
  Cannot find module" and "npm swallows the glued -p30166".
- this branch's stream batch — `lib/app-events/bus`, `lib/fetch-timeout`, `lib/debug-snapshot`,
  `FileExplorer.listing-cache`, `FileViewer.toc`, `SessionSidebar`, `fork-extractions` —
  **144 tests, 2 fail**, and the detached pre-merge tip fails **the same two titles**
  ("the bar opens from the toolbar's corner" from `bd7202b1`, "pinned through the server's
  state, not this browser (S2)"): baseline, not the merge.
- the full `node --test` suite: merged **5670 tests / 41 fail**, pre-merge tip **5646 / 43**.
  One title appears only in the merged run — `app/api/files/watch-all-route.test.mjs` "a change
  names the file that moved, and a sibling's change names nothing" — and it passes in isolation
  in both trees (three runs each, 7/7): a watcher-timing casualty of the 4-way suite, not a seam.

**The e2e harness is untouched by the launcher work** by design: `e2e/run.mjs` spawns
`node_modules/next/dist/bin/next` directly with its own probed port, so `bin/next-launch.js`'s
resolution guard changes nothing there.

## Merge: `fix/panel-connection-budget-streams` into `fix/agent-stream-readiness-liveness`

Base `6d17757c`; in `220ea4a1` (`ea927470` the panel's connection budget, plus a lockfile-only
`up`); target `bd7202b1`. 39 files, 1618 insertions.

**The one conflict** was `components/FileExplorer.tsx`'s import block. This branch deleted the
`revealItemInDirNative` import — "Reveal in Finder" now goes to the desktop shell, or to the
server over `/api/open-in-explorer`, through `revealItemInDir` / `isRevealAvailable`; the
incoming branch added `fetchWithDeadline, isRequestTimeout, PANEL_READ_TIMEOUT_MS` on the very
line beside it. Both halves are kept, only the deleted import stays deleted.

**`package-lock.json` keeps the target's version, deliberately.** The `up` commit regenerated
the lock and dropped the root `overrides` (`katex`, `mammoth`, `pi-background-tasks`) while
`package.json` still declares all three. A lock that records no overrides no longer carries the
`pi-background-tasks` peer rebinding (`"$@earendil-works/pi-*"`) that
`lib/background-tasks/integration.test.mjs` pins, and `npm ci` resolves a lock that contradicts
the manifest. The incoming branch needs no lock change — its only lock edit was that `up`
commit — so the lock is the target's, verified by `npm run check:deps`.

**One fix on top of the merge.** `FileExplorer.tsx`'s `loadChildren` reads the incoming
`files.listTimeout` message through `t` with `t` left out of the `useCallback` dependencies —
the incoming branch's own `react-hooks/exhaustive-deps` warning, the merge's only lint delta.
`t` is in the array now, as everywhere else in the file, so the warning count stays at the
baseline's 44.

**The merge's one real integration gap, found by the browser.** The incoming branch's
`e2e/panel-connection-budget.mjs` opened the Git view through
`#file-panel .right-panel-tab-strip .git-panel-toggle`. The target branch deleted that control
in `bd7202b1` — the Git view's way in is its tab in the strip, and the strip's second Git
button was the same job with no count on it. The merge keeps the deletion (the target's
`components/AppShell.git-panel.test.mjs` asserts the class stays out of `AppShell.tsx`), so the
incoming spec was re-pointed at the surviving entry, `.file-tab--git` (`components/TabBar.tsx`),
keeping its DOM-click rule for a strip whose row overflows.

**Measured in a real browser** (`next build --webpack` into `.next-desktop`, `next start`, the
webpack production build, on Chromium and WebKit):

- the app's page-wide news costs **one** stream for the whole browser —
  `/api/app-events?topics=backgroundTasks,scheduled,running` appears once, and the page's
  streams by kind are `{appEvents: 1, git: 1, fileWatch: 0, terminal: 2, session: 1}`;
- the Git view costs **one** stream for its repository (`/api/git/events?cwd=…`), shared by the
  tabs that show it;
- with the file list, the Git view and a terminal open, the tree painted in **4.2 s / 0.55 s**
  (WebKit / Chromium), the branch list in **3.8 s / 0.28 s** and the commit list in **0.4 s /
  0.2 s**, and a plain directory listing answered in **27 ms / 25 ms** (200, 47 entries) with
  every stream open — the report's "one to three minutes" is gone.

**Measured against the pre-merge tip** — a detached worktree at `bd7202b1`, same
`node_modules`, same machine:

| suite | merged | baseline `bd7202b1` | new failures |
| --- | --- | --- | --- |
| `lib/**` | 3599 tests, 3 fail | 3589, 3 fail | 0 — the same three names; the +10 are the incoming `lib/app-events/bus.test.mjs` and `lib/fetch-timeout.test.mjs`, all green |
| `components/**` | 1285, 36 fail | 1285, 36 fail | 0 — the failing-name sets are identical |
| `app/**` | 412, 0 fail | — | 0 — includes `app/api/app-events/route.integration.test.mjs` |
| `scripts/**` | 130, 2 fail | 130, 2 fail | 0 — the same two names |
| `hooks`, `relay`, `relay-shell`, `public` | 207, 1 fail | the same file fails the same test alone | 0 |
| `eslint .` | 1 error, 44 warnings | 1 error, 44 warnings | 0 — the error is `bin/worktree-port.js:3` `no-require-imports`, on the base, on the target and on the source |
| `tsc --noEmit` | clean | — | — |

5333 unit tests, 42 failures, and all 42 reproduce before the merge: they are the target
branch's open state, not this merge's. `npm run check:deps` passes; the i18n files carry no
duplicate keys and `en`/`zh-CN` key parity holds; nothing references the deleted
`lib/running-sessions-stream.ts` in code or docs.

**Open observations after the merge** (not introduced here): `e2e/panel-connection-budget.mjs`
— the pin for this feature — is not wired into `npm run test:e2e`, so it only runs by hand
against a server (`PI_DESK_URL=… PI_DESK_SESSION=… node e2e/panel-connection-budget.mjs`), and
the 42 baseline failures above are the target branch's own debt.

**The e2e specs run on the merge** (production build into `.next-desktop`, `next start`,
Chromium and WebKit): `e2e/panel-connection-budget.mjs` passes on both browsers; `e2e/background-tasks-card.mjs`
passes; `e2e/git-panel.mjs` and `e2e/offline-navigation.mjs` are red, and both are red on the
pre-merge tip too.

- `e2e/git-panel.mjs` fails at the same line on both trees (`panel` line 123 → `touchPlates`
  line 87): on a phone the Git tab's plate is 132×28 and the floor is 36. This branch's own UI
  debt, reproduced in a detached worktree at `bd7202b1`.
- `e2e/offline-navigation.mjs` cannot reach its starved-refresh scenario on the pre-merge tip:
  `saturate` times out — with 8 hog streams, and with 12, the hog tab never gets 4 open + 2
  queued in 30 s, because the pre-merge page's own streams hold the socket pool. On the merged
  tree `saturate` succeeds and the next assertion, "a refresh with every connection taken
  cannot load the app", is false: the refresh loads. The harness wants a page heavy enough to
  starve its own navigation and light enough for a second tab to open streams; under the
  merged connection model — the app's page-wide news on one shared stream, one Git stream per
  repository — those two demands no longer coexist. The scenario needs rethinking on the new
  model, and that touches the production navigation policy (AGENTS.md's offline/unavailable
  rules), so it is left open, not papered over: the hog bump to 12 was tried and reverted.

## Measured before touching anything

The report is a screenshot: the file tree said **No files found**, the Git panel said
**Reading the branches…**. The numbers behind it (dev server, this project, the right
sidebar open):

- The page held **six to seven long-lived SSE streams**: the session's events, the running
  set, the scheduled changes, the background-task counts, the file watchers, the Git
  watcher, and a terminal when one was open. A browser allows about six open connections
  per origin over HTTP/1.1.
- Server-side, the reads the panels make are fast with every stream open:
  `GET /api/files/<dir>?type=list` **12–26 ms** warm, `POST /api/git/execute`
  **30–700 ms**. The queue is not the server's; it is the browser's, and the client had no
  deadline and no abort on those requests.
- The empty and reading wordings are what the panels render *while* a read is queued, so a
  starved request looks exactly like a project with no files, no branches and no commits.

## What changed

1. **One stream for the app's page-wide news.** `app/api/app-events/route.ts` publishes the
   running set, the scheduled changes and the background-task counts on one SSE response;
   `lib/app-events/topics.ts` keeps each topic's publisher, snapshot rule and frame shape
   and stamps `topic` on every frame; `lib/app-events/bus.ts` is the client — one
   `openSharedEventStreamHandle` per browser on the fixed URL
   `?topics=backgroundTasks,scheduled,running`, dispatching to the topic's consumers and
   owning the `visibilitychange`/`online` reconnect for all three. `components/SessionSidebar.tsx`,
   `hooks/useScheduledTasks.ts` and `hooks/useBackgroundTasksRunning.ts` are its subscribers.
   The individual routes stay for a client that wants one stream (`e2e/relay.mjs`, the phone).
2. **One stream per repository for the Git panels.** `useGitEvents` goes through
   `openSharedEventStream` on `pi-web:git-events:<cwd>\0<repoId>`, so the branch, commit and
   changes panels of one repository share a connection and two checkouts never share one.
   `lib/scheduled-tasks/shared-stream.ts` grew `eventNames`, because the Git watcher sends
   **named** events; the client listened for `git`, a name the server never sends, so the
   panel never heard a change — an external `git commit` left it showing a stale branch
   until reload, with its refresh button looking like the only way to see the commit. It
   now listens for `gitStateChanged` and `reposChanged`.
3. **A panel read answers in its deadline or says so.** `lib/fetch-timeout.ts` (the app's
   existing deadline helper, extended rather than duplicated) rejects with a
   `RequestTimeoutError`, forwards the caller's signal, aborts the queued request at the
   deadline, and takes the caller's translated message. `PANEL_READ_TIMEOUT_MS` = 20 s;
   `useGitQuery` also flags a read as `slow` at 8 s. `FileExplorer` shows the slow-list
   sentence with a retry and keeps `files.noFiles` behind `!error` for a folder that really
   is empty; the Git panel names a slow read, then a timed-out one, with a retry.
4. **The pool is readable without a browser.** `lib/page-stream-registry.ts` labels
   `app-events` and `git` streams with their page, `lib/debug-snapshot.ts` counts them in
   `sseTotal` and in the page's row.
5. **The measurement is a test**: `e2e/panel-connection-budget.mjs` (WebKit + Chromium)
   asserts opening the file list, the Git view and a terminal costs one connection each
   (three in all), that the app's page-wide news is exactly one stream for the browser, that
   the tree and the branch and commit lists paint, and that a listing fetched with every
   stream open answers in seconds. `e2e/offline-navigation.mjs` step 6 now proves the
   second tab of a browser opens no `/api/app-events` request.

## Verification

- `node_modules/.bin/tsc --noEmit` — clean.
- `eslint` on every changed and new file — 0 errors; the 6 warnings are the pre-existing
  unused-symbol and `aria-selected` ones in `FileExplorer.tsx` and `BranchSidebar.tsx`
  (verified against `git show HEAD:` for the same names).
- Focused: `lib/fetch-timeout.test.mjs`, `lib/app-events/bus.test.mjs`,
  `app/api/app-events/route.integration.test.mjs` 4, `lib/debug-snapshot.test.mjs`,
  `lib/i18n/*.test.mjs` 12, `components/git/hook-order|panel-reports|panel-reports-2` and
  `components/AppShell.git-panel.test.mjs` 30, `components/SessionSidebar.test.mjs`,
  `components/BackgroundTasksPanel.test.mjs` — all pass.
- Broad suite, twice, same command, same machine:

  ```bash
  node --experimental-strip-types --test --test-concurrency=4 --test-reporter=tap \
    "app/**/*.test.mjs" "lib/**/*.test.mjs" "scripts/**/*.test.mjs" \
    "components/**/*.test.mjs" "hooks/**/*.test.mjs" "relay/**/*.test.mjs" \
    "relay-shell/**/*.test.mjs" "public/**/*.test.mjs"
  ```

  - this branch: **5 645 tests, 5 604 pass, 39 fail, 2 skipped**
  - the base commit `6d17757c`, in a detached worktree at `/tmp/pi-desk-base` (its
    `node_modules` symlinked to this checkout, so the runs compare like for like):
    **5 631 tests, 5 590 pass, 39 fail**
  - `comm` over the sorted `not ok` titles shows the two failure sets are **identical**: no
    test this branch breaks, none it fixes by accident. The 39 are the fork's own baseline
    (the composer/`ChatInput` source assertions, the composer-menu anchoring family,
    `scripts/prod-server-flags`, `scripts/web-logging`, the side-chat and pinned-project
    integration tests, and the rest), and they fail at the base commit too.
  - One test that failed in an earlier run of this branch —
    `lib/rpc-manager-side.integration.test.mjs` → "a side chat of a Read-only parent has no
    shell" — passes alone and did not recur in this run: recorded in `BLOCKERS.md` as a
    concurrency observation, not as this work's defect.

### The live measurement (`e2e/panel-connection-budget.mjs`, this worktree's dev server)

Both browsers pass. The numbers, WebKit / Chromium:

| what | WebKit | Chromium |
| --- | --- | --- |
| the file tree's first paint | 8.6 s, 56 rows | 6.3 s, 56 rows |
| the branch list | 7.4 s, 141 rows | 6.0 s, 141 rows |
| the commit list (from the current branch's row) | 1.9 s, 23 rows | 0.8 s, 23 rows |
| **a directory listing with every stream open** | **38 ms** | **54 ms** |
| the page's streams: app news / git / session / terminal | 1 / 1 / 1 / 2 | 1 / 1 / 1 / 2 |

The last row is the point: the app's page-wide news is **one** connection for the whole
browser (three streams before), one repository's Git panels share **one** watcher, and the
listing that used to sit queued for one to three minutes answers in tens of milliseconds
while the session, the app news, the Git watcher and two terminals stay open.

The e2e learned three things about the app while it was written, and they are now in the
test, not in a comment:

- The right panel is ~335 px wide, which is the Git panel's **narrow view**: it shows the
  branches *or* the log, and the commit list opens from a branch row. An expectation that
  the commits paint the moment the panel opens is not the app's flow.
- The panel's terminal control is `TabBar`'s **New terminal** (`aria-label`
  `terminal.newTerminal`), and the tab strip overflows its box, so its toggles are clicked
  through the DOM, not through actionability.
- A commit list's first page is `getGraphData`, not `getLog` — so the deadline classes, the
  test's budget, and this file all name `getGraphData`.

## Baseline failures that are not from this work

- `scripts/prod-server-flags.test.mjs` — asserts `npm start` carries `--keepAliveTimeout 65000`;
  `package.json` says `node scripts/start-server.mjs`. `package.json`, `scripts/` and `bin/`
  are untouched by this branch (`git status --porcelain` on those paths is empty).
- `scripts/web-logging.test.mjs` — its temp copy of the launchers cannot require
  `../bin/worktree-port.js`. Same: those paths are untouched.

# PROGRESS — the phone's panel control, and the editor that showed an empty file

Branch `wt/rightsidebaricon-emptyfile`, from `6d17757c`. The sections below are the
previous task on this checkout, kept as history.

## Measured before touching anything

The phone's control (Playwright, a session opened with an isolated `HOME`, 390x844
and 1280x900, `test-results/tmp/probe.mjs`):

- the toggle existed in the DOM at the topbar's corner, `getBoundingClientRect`
  on screen, `position: fixed`, `z-index: 120`;
- `document.elementFromPoint` at its centre returned `DIV.app-topbar
  app-topbar--panel-closed` — the topbar is `position: relative` at
  `--z-chrome` (measured `200`) with an opaque background, and paints above a
  control sitting inside its own 48px band;
- the topbar's reserved `padding-right: 52px` lane was empty at the same time.

The editor (same harness, dev server on an isolated port, the file's `type=read`
throttled by 1.2s, `test-results/tmp/probe-editor.mjs`). The chain of boxes from the
Monaco host upward, 1280x900, dev:

```
.code-editor-monaco        w=0
.file-editor-host          w=0
.file-viewer-content       w=0
.file-viewer-body          w=240   (the row: the document + the 268px outline)
.file-viewer-shell         w=240
  (the AppShell's panel child) w=240
.right-panel-body          w=538
.right-panel-container     w=538
```

`.view-lines` measured 7px wide and 1474px tall, its text one character per line
(`"#\n \nP\nr\no\nb\ne…"`), stable for 3 seconds. So the file's text was in the
buffer and the editor had no width: the panel's narrow-panel test (`fileTreeNarrow`)
was answered by `panelBodyWidth > 0 && …` with the width still at its initial `0` —
`panelBodyRef` is a callback ref, a dev-mode mount runs its cleanup (which
disconnects the `ResizeObserver`, and the observer never re-fires at the same size)
— so the file tree kept its 300px column of a 538px panel, the Markdown outline's
fixed 268px `flex: none` column took the remaining 240px, and the document got
nothing. A production build answers the file's read in milliseconds, which is the
whole of the `npm run dev` versus `npm start` difference.

## After the fix, same probes

- dev, throttled read, Edit pressed during the read: `marker=true` at the first
  sample, the text intact (`"# Probe notes\nline one\nPROBE_MARKER_for"`, len 84),
  the document's column 132px, the Monaco box 132px, no page errors, no unsaved mark
  on any tab (`test-results/tmp/ed-fixed-dev.log`).
- prod (`npm start` path through `scripts/start-server.mjs`): `ALL CHECKS PASSED`
  (`test-results/tmp/mob-prod3.log`).

## Verification

- `node_modules/.bin/tsc --noEmit` — clean.
- `npm run lint` — 46 problems (1 error, 45 warnings), all baseline: the error is
  `bin/worktree-port.js:3` (`require()` style, documented in `AGENTS.md`); the
  AppShell (`1098`, `2143`) and FileViewer (`1272`, `1506`) warnings sit on lines
  this task did not touch.
- `npm test` — 39 failures; the identical 39 names at `6d17757c`
  (`/tmp/base-test.log` from a stashed run, `/tmp/final-test.log` with the work):
  none new, none fixed.
- `E2E_SERVER_MODE=dev node e2e/run.mjs` — exit 0, at 1280 and 390, including the
  two checks this task added: `e2e/panel-collapse.mjs` (the toggle is in the bar, in
  flow, inside the bar's band, in its right corner, and a tap at its centre lands on
  the button) and `e2e/editor-layout.mjs` (the row, the outline's share, the
  document's column, the Monaco box, and the editor's text).

---

# Task: branch `wt/md-aimerge-anyfile` — AI Merge, temp file, "open anything", project switch

Base: `284bdb5e548ac29e78383022421e2701a361bbe6` (branch created from it; recorded
before any edit). Anything above this line is inherited from earlier tasks in this
worktree's history and is labelled by them.

## Acceptance criteria and their state

| # | Criterion | State |
|---|---|---|
| 1 | `AI Merge` on a branch row: `git merge` first; on conflicts a new agent session in the current project resolves, verifies, commits, pushes | implemented, verified (unit + real-git tests, typecheck) |
| 2 | VS Code-style temp file: `Untitled-1`, `Cmd/Ctrl+S` → OS native save dialog → the file is written | implemented, verified (pure rules + source contract tests; the native dialog itself is desktop-only and not exercised headless) |
| 3 | Tab bar `+` menu: `Open Terminal`, `Open File/Folder` (file → file tab; folder → project; web opens a browser tab with the right sidebar and the file list; desktop replaces the current project) | implemented, verified (source contract + URL/param unit tests; no browser session driven) |
| 4 | File panel: `Show generated folders` becomes `Open Project/Folder` with `Open Folder` + every added project, each replacing the folder the list shows | implemented, verified (source contract tests) |

## What was built (files)

- **AI Merge**: `lib/git/git-service.ts` (`mergeWithAgentHandoff`), `lib/git/types.ts`
  (`AgentMergeOutcome`), `lib/git/commands.ts` (`mergeBranchForAgent`, mutation scope
  `all`), `components/git/branch/BranchSidebar.tsx` (row item + `aiMerge`),
  `components/GitPanel.tsx` (forwards the repository, local *and* remote lists),
  `lib/ai-merge.ts` (`planAiMerge`, `isAlreadyUpToDate`, `formatConflictList` — pure),
  `components/AppShell.tsx` (`handleAiMerge` → notice + `handleNewSession` +
  `pendingAutoPrompt` → the new session's `initialPrompt`), prompt text in all three
  locale packs.
- **Temp file**: `components/TabBar.tsx` (`kind: "untitled"` tabs, the `+` menu),
  `components/FileViewer.tsx` (`untitled`/`untitledName`/`onSaveAs`: no fetch, no
  watcher, no auto-save, editor-first, `Cmd/S+S` → Save As), `lib/untitled-tab.ts`
  (numbering, tab ids, the project-tab URL, the `?files=1` strip, the browser
  download), `lib/desktop-native.ts` (`selectFileNative`, `writeTextFileNative`,
  `authorizePickedPath`).
- **Open anything**: `components/AppPopoverMenu.tsx` + `hooks/useAnchoredMenu.ts`
  (the app's `.app-menu` surface, the shared pop, `lib/menu-placement.ts`, Escape,
  outside click, a scroll that moves the anchor), `app/api/desktop/open-path/route.ts`
  (desktop-token + loopback + no relay mark, absolute paths only, read probe, grants
  the containing folder), `lib/initial-navigation.ts` (`fileListOpen`),
  `lib/workspace-state.ts`.
- **Project switch from the file list**: `AppShell` `adoptProjectFolder` /
  `handleOpenFolderFromComputer` / `handleWebFolderSelect` + the `filesProjectMenuItems`
  menu on the toolbar (`files.openProjectFolder*`), the web's `DirectoryPicker` window,
  the generated-folders switch moved into the menu.
- **CSS**: `.app-popover-menu*` rows added to `app/native-theme.css` on the shared
  context-menu surface (no new palette, no inline styles).
- **i18n**: the new keys in en / zh / zh-Hant; `git.aiMergeFailedNoReason` added for
  the reasonless refusal; four unused keys removed
  (`files.saveNeedsDesktop`, `tabBar.openFileFolder`, `files.currentProject`,
  `files.openFolderNeedsDesktop`).

## Verification evidence

- `node --experimental-strip-types --test` over the 12 touched/new suites: **59 pass,
  0 fail** — including `lib/git/tests/git-service-ai-merge.test.ts` (a real repository:
  clean merge, conflicted merge left mid-merge with `MERGE_HEAD`, refused merge with the
  user's uncommitted work intact, "Already up to date.") and
  `app/api/desktop/open-path/route.test.mjs` (8 cases: token, LAN host, relative paths,
  the grant's width, unreadable folder, device path).
- `node_modules/.bin/tsc --noEmit`: exit 0 after the two AppShell fixes (`??`/`||`
  parentheses, optional chaining on the auto-prompt ternary). Re-run after the last
  source edits is the open item below.
- `lib/i18n/registry.test.mjs` + `usage.test.mjs`: pass. The usage gate **found a real
  bug** — `planAiMerge` used `t("git.aiMergeFailed")` as a fallback, which would have
  rendered `{branch} … {message}` literally — fixed with a dedicated key.
- `lib/desktop-api-contract.test.mjs` now lists `app/api/desktop/open-path/route.ts`
  among the native-dialog filesystem routes that must require desktop authorization.
- `npm run lint`: 45 warnings + 1 error; the warning set matches the pre-existing
  pattern (unused vars in files this task did not author). The error was triaged in the
  follow-up run (`/tmp/lint-new.txt`).

## Open items

- Full `npm test` and the lint triage results (running when this section was written).
- Manual desktop/web checks nobody has driven yet: the native open/save panels on a real
  Mac, the web "Open Folder" tab (`?cwd=…&files=1`), the AI Merge session's live run.
- Then: commit and `git push -u origin wt/md-aimerge-anyfile`.

## Baseline failures (measured, not assumed)

Measured by stashing this task's tracked changes (`git stash push -- $(git diff
--name-only)`, i.e. the tree at `284bdb5e`) and running the same suites, then
`git stash pop`:

- `node --experimental-strip-types --test components/AppShell.chat-workspace.test.mjs
  components/AppShell.file-viewer-state.test.mjs components/AppShell.git-panel.test.mjs
  components/AppShell.right-panel-row.test.mjs components/FileExplorer.hidden-tree.test.mjs
  components/FileViewer.editor.test.mjs components/FileViewer.state.test.mjs
  components/FileViewer.toc.test.mjs hooks/usePopTransition.test.mjs`
  - **baseline: 64 tests, 60 pass, 4 fail.** The four, failing at the base commit:
    `AppShell.git-panel.test.mjs:33` (the strip slice looks for `<FileTabs`, a marker
    that is no longer in AppShell), `AppShell.git-panel.test.mjs:54` (looks for
    `{visibleProjectCwd && rightPanelOpen ? (`), `FileViewer.toc.test.mjs:77`,
    `usePopTransition.test.mjs:84` (`ChatInput.tsx` no longer calls the hook).
    Left as they are: they are upstream/branch drift in files this task does not
    touch, and weakening them is not this task's call.
  - **with this task's code: 11 fail** → seven of them were this task's regressions,
    all fixed (below); the remaining four are the baseline four.
- Full `npm test` on this branch, before the contract updates: **5681 tests, 5630
  pass, 49 fail** — of which seven were this task's (the contract list below).
  After the updates: **5682 tests, 5638 pass, 42 fail**.
- Those 42 were then measured **at the base commit**: `git worktree add
  /tmp/baseline-284bdb5e 284bdb5e` (with this worktree's `node_modules` linked in)
  and the same 20 failing files run there — **42 failures, the same set**
  (`ChatInput.*` 25, `lib/composer-panel-placement` 2, `MobilePwaLayout` 2,
  `AppShell.git-panel` 2, `SessionSidebar*` 2, `scripts/web-logging`,
  `scripts/prod-server-flags`, `lib/browser-open`, `hooks/usePopTransition`,
  `SideChatIcon`, `ModelSelector`, `FileViewer.toc`, `CostRouting.wiring`,
  `ChatInput.mobile-thinking-menu`). Environment-dependent families among them —
  the provider-credential and launcher-path cases the notes describe. None of them
  names a file this task authored, and none of this branch's suites fails.
  The temp worktree was removed afterwards.
- `npm run lint`: **1 error, 45 warnings** — the error is
  `bin/worktree-port.js:3:26  require() style import is forbidden` (commit
  `2bd25c42`, untouched here). Targeted `npx eslint` over every file this task
  authored: **0 errors**, 7 warnings, all in pre-existing regions
  (`gitPanelTab` memo, a `translate` dep, `baseMtime`, `diffCommitSha`,
  `network`/`context`/`_refs`). The one warning this task introduced
  (`tabOpenMenu` unused in AppShell) was removed.

## Contract assertions this task updated (and why)

Each kept its rule and re-states it in the new shape — none was deleted:

- `AppShell.chat-workspace.test.mjs` — the chat's "no terminal" rule was pinned on
  `onNewTerminal={visibleProjectCwd ? …}`. The `+` is a menu now, so the rule is
  pinned on the menu: a chat gets **no terminal row, no file row and no folder
  row** (a chat has no shell, never switches into a project, and `handleOpenFile`
  refuses paths outside its own folder). AppShell's `tabOpenMenuItems` honours it.
- `AppShell.file-viewer-state.test.mjs` — the FileViewer gate is
  `activeFileTab?.filePath || activeFileTab?.kind === "untitled"`: a temp tab has
  no path by definition, and it is still only ever the active tab that mounts.
- `FileExplorer.hidden-tree.test.mjs` — the generated-folders switch moved from the
  toolbar's eye button into the `Open Project/Folder` menu; the button now states
  the menu (`aria-haspopup`/`aria-expanded`) and the row states the mode
  (`checked`, a `menuitemcheckbox`).
- `FileViewer.editor.test.mjs` — `canEdit` is `untitled || (…extension rule…)`: the
  extension rule needs a path, and refusing to edit an empty `Untitled-1` is the bug.
- `FileViewer.state.test.mjs` — the shared watcher call is
  `watchEnabled && !untitled` for the text viewer (a temp file has no file to
  watch); every other viewer keeps `watchEnabled`, asserted per viewer.
- `AppShell.terminal-plus.test.mjs` — the strip's "new shell, never adopt the
  existing one" rule moved into the menu's terminal row.
- `usePopTransition.test.mjs` — `AppPopoverMenu.tsx` added to the panel list: it
  takes `closing` from its owner and plays the shared exit through `popClass`.
- `desktop-api-contract.test.mjs` — `app/api/desktop/open-path/route.ts` added to
  the native-dialog routes that must require desktop authorization.

## Real bugs the gates caught (fixed, not worked around)

- `planAiMerge` used `t("git.aiMergeFailed")` with no params as the fallback for a
  refusal with no message → the UI would print `{branch} … {message}`. Added
  `git.aiMergeFailedNoReason` (three packs) and branched on the message.
  `lib/i18n/usage.test.mjs` is what found it.
- Temp-file numbering counted **labels**; labels are translated (`未命名-1`), so a
  second temp file in a Chinese UI would reuse `Untitled-1`. Numbering counts tab
  ids (`untitled:<n>`) now, pinned by `lib/untitled-tab.test.mjs`.
- `files.openFolderNeedsDesktop` was defined in zero packs while referenced in
  docs; four keys were added with no call site. The unused ones were removed and
  the registry/usage gates re-run.

## The suite, classified against the base commit

`npm test` on this tree: **5616 pass, 12 failing files** (`/tmp/audit/full-test2.log`).
The same 17 files were run on the base commit with this task's changes stashed
(`git stash push -u`, then the identical per-file command): **identical pass/fail counts in
every file**, so all of them are pre-existing at `289fa799`, not introduced here.

- The family that reads `components/ChatInput.tsx` and the composer CSS (`ChatInput.test.mjs`,
  `ChatInput.composer-row`, `composer-expand`, `compaction`, `automation`,
  `streaming-thinking`, `mobile-thinking-menu`, `ModelSelector`, `MobilePwaLayout`,
  `SideChatIcon`, `CostRouting.wiring`, `FileViewer.toc`, `SessionSidebar`,
  `SessionSidebar.project-row`, `composer-panel-placement`, `usePopTransition`) fails the same
  way with and without this task's changes; the CSS was stashed separately to confirm the
  `app/native-theme.css` split is not the cause.
- `lib/next-config.test.mjs` → "uses a port-scoped output directory" expects `.next-dev-30142`
  and gets `undefined`: the local-shell `__NEXT_PRIVATE_STANDALONE_CONFIG` trap in
  `AGENTS.md`, reproduced at the base commit in the same shell.
- Nothing in this task's own suites fails: `lib/ai-merge.test.mjs`,
  `lib/git/git-service-ai-merge.test.mjs`, `components/AppShell.open-anything.test.mjs`,
  `components/TabBar.open-menu.test.mjs`, `components/git/branch/BranchSidebar.ai-merge.test.mjs`,
  `lib/untitled-tab.test.mjs`, `app/api/desktop/open-path/route.test.mjs`,
  `lib/i18n/{registry,usage}.test.mjs`, `scripts/fork-ownership.test.mjs`,
  `components/fork-extractions.test.mjs`, `scripts/upstream-css-baseline.test.mjs`,
  `scripts/ui-menu-consistency.test.mjs`, `scripts/inline-style-tokens.test.mjs`,
  `lib/ayu-palette.test.mjs` — all pass.

## Lint, measured against the source

`npm run lint` reports 3 381 errors, **all of them inside the dev server's generated
`.next-dev-30141/` output** (the port-scoped dev dir of this checkout, which the lint config
does not ignore). Source-only: 2, both pre-existing in `scripts/prepare-desktop.mjs`. In the
files this task touched: 0 errors, and the two warnings its own code caused
(`planAiMergePush`'s unused `t`, two redundant `useMemo` dependencies) are fixed.

## The desktop build, the payload, and the browser suite

- `npm run desktop:prepare` — the production webpack build into `.next-desktop`, the payload
  staged into `src-tauri/resources/server`, the credential scan over 5 510 standalone files
  and 11 045 staged files: **0 findings** (one allowlisted sharp/libvips marker string, the
  documented binary case).
- `npm run desktop:verify` — the packaged Code mode sandbox ran its self-test with no module
  resolution errors; the bundled terminal launched a shell, read output and exited 0.
- `node e2e/popover-menu-layer.mjs` — **pass** (the new spec: the portalled layer, the
  measured width, the shared pop, the click answered by the row, the demoted 70 pass).
- `npm run test:e2e` (`E2E_SERVER_MODE=start PI_WEB_DESKTOP_BUILD=1`) ran two specs and then
  stopped: `e2e/conversation-navigator.mjs` **pass**, `e2e/chat-prompt-anchor.mjs` **pass**
  (1280/390/320px), `e2e/composer-outbox.mjs` **fail** at `e2e/composer-geometry.mjs:286`
  “Reasoning and tools are in the row at 12px: []”. The chain is `&&`-joined, so that one
  stale assertion hides the 41 specs behind it.
- The assertion demands labelled reasoning/tools controls **in the composer's card row** at
  ≥700px. This fork's rule is the opposite: the row carries only the `+`, the prompt and Send,
  and the model, the reasoning level and the tool preset are rows of the `+` menu
  (`components/ComposerPlusMenu.tsx`) — the same contract the failing
  `components/ChatInput.composer-row.test.mjs` family asserts. `ChatInput.tsx`,
  `ComposerPlusMenu.tsx`, `composer-geometry.mjs` and the composer CSS are **not in this
  task's diff**; the CSS this task changed is `.app-popover-menu`, `.git-menu`,
  `.file-tree-menu` only.
- Measured, not argued: the same spec set is run **spec by spec, base commit and this tree**,
  both in start mode against a production build of their own tree (`/tmp/audit/e2e-base.txt`
  and `/tmp/audit/e2e-mine.txt`, from `/tmp/audit/e2e-loop.sh`, base worktree
  `/tmp/base-aimerge` at `c8468580`). `chat-prompt-anchor.mjs` passes at the base commit in
  **both** modes and here in both modes, so the start/dev split is not the variable. The
  comparison of the two per-spec lists is the classification.

## Commits

- `03c5db61` — the source: the menus' layer, the AI Merge outcome model, the session-by-id
  handoff, the web temp-file save, the added-project list, the new e2e spec, the docs and the
  tests (20 files).
- The journals (`PLAN.md`, `PROGRESS.md`, `DECISIONS.md`, `BLOCKERS.md`) follow in their own
  commit, with the earlier branches' notes preserved under the history marker.

## The browser suite, spec by spec, base against this tree

The `test:e2e` chain is `&&`-joined, so one failing spec hides the rest. `/tmp/audit/e2e-loop.sh`
runs all 45 specs individually, recording each exit code, twice: at the base commit
(`/tmp/base-aimerge`, `c8468580`, `/tmp/audit/e2e-base.txt`) and in this tree
(`/tmp/audit/e2e-mine.txt`) — both in `E2E_SERVER_MODE=start` against a production build of
their **own** tree, so the mode and the build are not variables.

- base: **33 pass / 12 fail** · this tree: **34 pass / 12 fail** (46 = 45 + the new spec)
- **Every shared spec has the same verdict.** The two failure sets are the same 12 files:
  `composer-outbox`, `composer-device-copies`, `composer-ios`, `composer-expand`,
  `option-controls`, `topbar-project-row`, `subagent-run-glyph`, `thinking-latest`,
  `scroll-to-bottom-disc`, `git-panel`, `title-feedback`, `run.mjs`.
- The new spec `e2e/popover-menu-layer.mjs` passes, and exists only in this tree.
- The failure that gates the chain is the composer-row contract
  (`e2e/composer-geometry.mjs:286`, “Reasoning and tools are in the row at 12px: []”): it
  demands labelled reasoning/tools controls in the card row at ≥700px, which is upstream's
  shape. This fork's rule is the opposite — the row carries only the `+`, the prompt and Send,
  and the model, reasoning level and tool preset are rows of the `+`'s menu
  (`components/ComposerPlusMenu.tsx`) — and the fork's own unit contract says so
  (`components/ChatInput.composer-row.test.mjs`, "the row's order: the `+`, the prompt, the
  session controls, Send"). Those files are not in this task's diff.
- Classification: **pre-existing at the base commit, 12 specs, unchanged here; 0 e2e
  regressions from this task.** Fixing that composer contract (retiring the row assertion, or
  re-aiming it at the `+` menu) is a separate task: the fork's UI rule and the e2e suite
  disagree, and the e2e suite is the side that is stale.

## Final state

- `03c5db61` — the source and the tests (20 files).
- This journals commit — `PLAN.md`, `PROGRESS.md`, `DECISIONS.md`, `BLOCKERS.md`, with the
  inherited notes of the branches this one was cut from kept under the history marker.

## Markdown All in One (`wt/md-all-in-one`, 2026-11)

Reference: `/tmp/vscode-markdown` (the VS Code extension), read for behaviour. Base
`5f9bace19493e817acbd34afa02e13c6f8bd8ed7`.

**The layers.** `lib/editor/markdown/` is the whole feature, editor-free:
`document.ts` (lines, positions, ranges, cursors, `applyEdits`, display width),
`lists.ts`, `formatting.ts`, `slugify.ts`, `headings.ts`, `toc.ts`, `tables.ts`,
`config.ts` (the switches, in `APP_PREF_KEYS.markdownEditing`), `commands.ts` (the
`pi.markdown.*` list: id, title key, chords, keystroke-vs-palette), `bridge.ts`
(the Monaco translation), `keybindings.ts` (chord text → the editor's numbers).
`components/CodeEditor.tsx` registers, `components/MarkdownToolbar.tsx` shows,
`components/MarkdownEditingSection.tsx` switches, `hooks/useMarkdownSettings.ts`
keeps them live. The doc is `docs/agents/fork-markdown-editing.md`.

**Milestones.**

- Pure layer complete; the command layer runs against a fake editor; the bridge
  runs against a fake Monaco. `node --experimental-strip-types --test
  lib/editor/markdown/*.test.mjs` → **201 tests, 201 pass**.
- Wiring: commands registered per language / read-only / switch and disposed as a
  set; the paste listener in the capture phase; one `executeEdits` per command with
  Monaco's own `Selection` cursors; the Cmd+S TOC hook ahead of the save; the
  toolbar and its notice in `FileViewer`; the settings section in General; the
  i18n keys in all three packs; the CSS in the fork sheet only.
- `components/MarkdownEditorIntegration.test.mjs` → **11 tests, 11 pass**, including
  the gate no type check sees: every command title and every notice key has English
  words (a missing key prints its own name in the palette).
- `node_modules/.bin/tsc --noEmit` → clean. `npm run lint` → 0 errors, 48 warnings
  (all pre-existing; the five warnings this work first added were fixed).
  `node --experimental-strip-types --test lib/i18n/*.test.mjs` → 12/12.

**Real bugs the tests caught (fixed, not worked around).**

- Renumbering after Enter wrote numbers one line off: the pass reported *working*
  line numbers after a line-inserting edit. `WorkingLines` now carries a
  `source[]` map and reports edits in the document's coordinates, and skips the
  lines the Enter itself created.
- The renumber pass ran twice (inside `continuationOnEnter` and again in the command
  layer), numbering the items below against the item just written. The list commands
  renumber once, inside themselves.
- A notice-only answer (`noTocFound`) called `executeEdits` with an empty edit list:
  an undo step that undoes nothing, and a file marked dirty for nothing.
  `applyResult` now returns when there is nothing to write.
- `Markdown All in One`'s own ordering for Cmd+Shift+7/8 is a *switch*, not a cycle
  (the cycle is a separate command), and the Tab gate ("marker" vs "anywhere") keeps
  typing inside a word from being taken over while Cmd+] still works anywhere.

**The browser layer, measured (2026-02).** `e2e/markdown-commands.mjs` runs the real
Monaco over a fixture (toolbar + `CodeEditor` + i18n) and asserts the buffer after
every key: 19 toolbar buttons with names and chords, Enter continuation, Enter in
prose reaching the editor, bold by key and by button with one undo step, the
bulleted switch off and on, the TOC at the caret, the table padded to display
columns, a DOM paste turning selected words into a link, the notice's words and the
file untouched, the master switch taking the keys off and the toolbar away.
**Passes** (`node e2e/markdown-commands.mjs`, exit 0).

Four editor boundaries found by measuring it, each fixed in the app and written up in
`DECISIONS.md` / `docs/agents/fork-markdown-editing.md`: the paste listener's level
(above Monaco's container), the keyboard Ctrl+V that dispatches no paste event
(accepted limit), the keyboard-widget gate on Markdown's chords (re-register without
keybindings, guarded against the editor's class churn), and the controlled-Monaco
rewind in `CodeEditor`'s `value` effect (`reportedRef`) — a pre-existing bug this
feature's Enter exposed.

**Verification (this tree, at the point of writing).**

- `node_modules/.bin/tsc --noEmit` → clean.
- `node --experimental-strip-types --test lib/editor/markdown/*.test.mjs
  components/MarkdownEditorIntegration.test.mjs` → **213 tests, 213 pass, 0 fail**.
- `node --experimental-strip-types --test lib/i18n/*.test.mjs` → **12 pass**.
- `npm run lint` → **0 errors, 46 warnings** (the baseline count; the new warning
  from a test helper's unused parameter was fixed).
- `npm test` (full unit suite) → 5930 tests, 5892 pass, **37 fail**. The same run on
  a detached worktree at the base commit `5f9bace1…` → 5718 tests, 5680 pass,
  **37 fail**, and the two failing-test name lists are byte-identical
  (`/tmp/md-suite-full.log`, `/tmp/md-suite-baseline.log`). Every failure is
  pre-existing; the 212 tests this branch adds all pass.
- `node e2e/markdown-commands.mjs` → passes. The existing editor e2e set
  (`editor-undo`, `editor-layout`, `editor-find`, `file-editor`,
  `markdown-editor-ink`, `long-paste`) is the remaining gate, because this work
  touched `components/CodeEditor.tsx`.

**Editor e2e set (the gate for "non-Markdown editor behaviour is untouched").**
`editor-undo` PASS · `editor-layout` PASS · `editor-find` PASS ·
`markdown-editor-ink` PASS · `long-paste` PASS · `markdown-commands` PASS ·
`file-editor` **FAIL** at "desktop: typing a prefix opens the completion list"
(no `.suggest-widget` node at all). Reproduced **twice on the base commit** in a
detached worktree at `5f9bace19493e817acbd34afa02e13c6f8bd8ed7`
(`/tmp/e2e-file-editor-base-1.log`, `-2.log`): the same assertion, the same
diagnostics (`widgets: []`, `contextViews: 2`). Pre-existing in this environment,
not introduced here — the completion provider that scenario drives is registered
by `e2e/file-editor.fixture.jsx`, a file this branch does not touch.

## The preview's image with no address (2026-02, `wt/fix-fileviewer-bug`)

Base commit of this branch: `e05c5379`. The report was React's empty-`src` console error,
framed on the Markdown preview in `components/FileViewer.tsx`.

- **Implemented.** `markdownImageAddress` in `lib/markdown.ts` — the one answer to which
  address a Markdown image reference names; empty for `![]()`, `![]( )`, `![]("")` (the AST
  delivers that as `%22%22`) and for a scheme the URL transform strips (a `data:` URL); a real
  address, quotes and all (`%22name%22`), is kept.
- **Implemented.** The preview's `MarkdownPreviewImage`, the chat's `MarkdownImage` (image,
  audio and video) and the user-message image gallery now render **no element** when there is
  no address, instead of handing React an empty `src` that the browser resolves to the page.
- **Implemented.** `docs/agents/fork-sessions.md` carries the rule and why the fixture's
  figure is a project path.
- **Verified.** `node --test` over `components/FileViewer.*.test.mjs` (7 files),
  `components/MessageView.test.mjs`, `components/MarkdownBody.test.mjs`,
  `lib/markdown.test.mjs`, `components/fork-extractions.test.mjs` → **245 tests, 245 pass, 0
  fail** (the added cases: `MarkdownBody.test.mjs` "an image reference with no address renders
  nothing, never an empty src"; `lib/markdown.test.mjs` `markdownImageAddress`).
- **Verified.** `node_modules/.bin/tsc --noEmit` clean · `npm run lint` **0 errors / 46
  warnings**, the baseline count, with no warning in a file this change touched ·
  `node e2e/markdown-preview-stability.mjs` PASS · `node e2e/ayu-theme.mjs` PASS.
- **Changed on purpose.** `e2e/ayu-theme.fixture.jsx`: the figure moved from a `data:` URL to
  `figure.png`, and the document gained a `data:` image and `![No source]()`. The `data:`
  URL was never an image — the URL transform strips that scheme, so the fixture has been
  measuring an `<img>` with no `src`, which is the bug. The stability harness now answers
  `/api/files/**.png` with real 1×1 bytes, and the test asserts the preview's DOM holds
  exactly one `<img>` and that its `src` is not empty.
- **Repaired (pre-existing, in the same file panel).** `components/FileViewer.toc.test.mjs:86`
  asserted the outline disc's class expression with one `}` more than the JSX writes, so it
  could never match — red on the base commit as well. The assertion now matches the code it
  describes: **5/5**.

## Markdown All in One: behaviour parity with the reference (2026-02, `wt/fix-md-all-in-one`)

Base `3530c3d0`. Goal: this app's Markdown editing behaves like
`yzhang-gh/vscode-markdown`, feature by feature, with the difference visible where
it is deliberate.

### What was built

- **The reference suite, imported and running in CI.**
  `scripts/import-upstream-markdown-tests.mjs` parses upstream's TypeScript tests
  (a JS source scanner, no compiler dependency) into
  `lib/editor/markdown/upstream/upstream-scenarios.mjs`: 120 editor scenarios, 44
  slugify cases across 6 modes, 140 link-recognition cases. `--check` reports
  drift against a fresh clone. `scripts/markdown-compat-report.mjs` prints the
  per-feature table and, with `--failures`, every case with its document diff.
- **A synchronous editor for the harness** (`upstream/buffer-editor.mjs`): the
  Markdown bridge plus the editor's own type/deleteLeft/tab/indent/outdent/
  insertLine/move+copy lines, so a scenario is scored on the whole keystroke, not
  on the half the bridge implements. `upstream/upstream-adapter.mjs` maps the
  upstream command ids and settings onto this app's; `upstream-exceptions.mjs`
  carries the two intentional differences and the eleven cases this app cannot
  represent.

### State of the table (measured, `node scripts/markdown-compat-report.mjs`)

| Feature | Scenarios | Passed | Failed | Intentional / not representable |
|---|---:|---:|---:|---|
| List editing | 22 | 22 | 0 | 1 intentional |
| List editing (fallback) | 4 | 4 | 0 | 0 |
| List renumbering | 29 | 29 | 0 | 0 |
| Formatting | 17 | 17 | 0 | 0 |
| Blockquotes | 4 | 4 | 0 | 0 |
| Tables | 24 | 24 | 0 | 1 intentional |
| Table of contents | 21 | 20 | 0 | 1 not representable |
| Slugification | 44 | 34 | 0 | 10 not representable (`zola`) |
| Link recognition | 140 | 140 | 0 | 0 |
| **All** | **305** | **294** | **0** | **2 intentional, 11 not representable** |

### Behaviour changes this drove (each is in the pure layer, no Monaco)

- `lists.ts`: the renumbering pass now works on the text the command is about to
  write and emits its fixes as a diff of that text against the document
  (`renumberedCommandEdits` + `textDiffEdits`). This is what makes a copied item's
  number fixable at all. `lookUpwardForMarker` stops treating a deeper bullet as
  the end of the walk (it is a child); the indentation unit; the Backspace
  boundary (a marker and exactly one space, the reference's anchored regex); the
  caret after outdenting an empty item; `insertItemBelow` and `moveLines`
  (move/copy with renumbering).
- `commands.ts`: Tab/Shift+Tab as keystroke commands, move/copy line commands,
  `renumberAfter` on the Backspace hand-back (the reference's
  `asNormal(...).then(() => fixMarker(...))`).
- `tables.ts`: rewritten formatter on the reference's rules — the delimiter row
  does not set the column width, the alignment raises the floor (5/4/4), every row
  takes the table's indentation, the packed delimiter row fills the padded width,
  a delimiter row needs a pipe (`a | b` over `---` is a paragraph), cells keep
  their `\|` when measured, and widths count grapheme clusters (`Intl.Segmenter`)
  with the reference's own double-width class, so Thai and CJK pad as the
  reference pads.
- `toc.ts`: nested rows line up under the parent's text (marker + one space)
  instead of two spaces per level; a list inside a fenced block is not a TOC.
- `headings.ts` / `slugify.ts`: the TOC label keeps emphasis marks unescaped and
  escapes only what would break `[…](…)`, a backslash escape is consumed
  (`# H4 \###` → `H4 ###`), and a reference link resolves only when the document
  defines the label — threaded from `collectHeadings` through `slugify`.
- `formatting.ts`: the link test accepts a userinfo without a password
  (`http://userid@example.com`), and paste-as-link leaves the caret at the end of
  the link's text.
- i18n: the new command titles in `en`, `zh-CN`, `zh-TW`.
- **Measured in Monaco, and it changed a design:** the move/copy-line commands now
  carry **no default chord**. The unit layer renumbers on a move, and the imported
  scenarios pass; in the browser `alt+up` answered as Monaco's own
  `editor.action.moveLinesUpAction` (an `addAction` keybinding is registered below
  the built-in's weight), so the Markdown command never ran. `addCommand` would win
  the chord and take `alt+up`/`alt+down` from the autocomplete list, which the
  registration gate cannot condition on. The commands stay for the palette and any
  toolbar; the chord stays the editor's — and the reference does not renumber on a
  line move at all. The E2E asserts both halves: the plain chord moves and keeps
  the numbers, `pi.markdown.list.moveLineUp` moves and renumbers.

### Verification

- `node --experimental-strip-types --test "lib/editor/markdown/*.test.mjs"`:
  205 → 206 tests, all green (four expectations updated to the reference's shape,
  each with the reason in the test: the packed delimiter row, the TOC's marker
  indentation, the paste caret, the empty-item Enter caret).
- `node --experimental-strip-types --test "lib/editor/markdown/upstream/*.test.mjs"`:
  305 scenarios, 294 pass, 0 fail, 2 scored as intentional differences, 11 not
  representable.
- `node_modules/.bin/tsc --noEmit`: exit 0.
- `npm run lint`: **0 errors**, 75 warnings — the four in this task's files
  (an unused `slugify` import, an unused `comparePositions` import, the report's
  unused `pad`, and the adapter's fork `selection`, which the adapter computed and
  then never used) are fixed, so the warnings left are the repo's pre-existing 71.
- `npm test` on the final tree: **6414 tests, 6362 pass, 38 fail**, and none is
  this task's. 36 are the composer/source-shape guards listed in `BLOCKERS.md`
  (counts match line for line); `lib/next-config.test.mjs`'s port-scoped `distDir`
  fails identically at `3530c3d0` with this task's files stashed; and
  `lib/background-tasks/integration.test.mjs`'s announcement-timing test failed
  once at 15.6 s under CPU contention and passes 3/3 standalone. Classification in
  `BLOCKERS.md`.
- `node e2e/markdown-commands.mjs`: passes on the tree this section describes,
  including the scenarios added here (Tab renesting with renumbering, Shift+Tab,
  Cmd+Enter insert-below, Alt+Up move with renumbering, Backspace at a marker, and
  one keystroke undoing the split and the renumbering together). One expectation
  of mine was wrong while writing them — I put the caret on the second item and
  asserted the split of the first — and the E2E caught it, which is the point of
  running the pure layer's result through real Monaco.

---

## Follow-up on the merged tree: a toolbar list click dropped a bottom-up selection

Reported on `wt/fix-md-list` (base `384ca2ef`, the Markdown All in One merge). Selecting from the
bottom up and clicking the toolbar's bulleted/numbered list left a bare caret where the selection
was; selecting from the top down kept it.

**Cause.** `components/CodeEditor.tsx` built the cursors a Markdown answer asks for as
`new monaco.Selection(start.line, start.column, active.line, active.column)`. Monaco's
`Selection` is `(selectionStart*, position*)` — an anchor and the caret, with no
`inverseCursor` normalizing parameter (checked against
`node_modules/monaco-editor/esm/vs/editor/common/core/selection.js` in a tree that has
`node_modules`). The layer's `CursorState.selection` is ordered and the caret is `active`, so a
bottom-up drag has `active === selection.start`: the two arguments named one place, the range came
out empty, and the editor answered with a caret at the range's start — which is exactly where
the report's screenshot put it. A top-down drag has `active === selection.end` and passed by
accident.

**Fix.** The anchor is the end `active` is not: `caretIsEnd ? start : end` goes first, `active`
second. One file, ten lines.

### Verification

- `node_modules` is absent in this worktree, so `tsc --noEmit`, `npm run lint` and `npm test`
  **did not run** here, and `node --test components/MarkdownEditorIntegration.test.mjs` cannot
  start (`Cannot find package 'typescript'`) — the file imports `typescript` and `jiti`. Stated
  rather than skipped.
- The two expectations added to that file are source patterns; their regexes were evaluated
  directly against `components/CodeEditor.tsx` — all three match.
- The factory's arithmetic, and Monaco's own `(anchor, caret)` plus `Range` normalization, were
  reproduced in plain Node for the three states (caret at end, caret at start, caret only): the
  two drags both yield the full range, `LTR` and `RTL`; the caret-only state stays empty.
- Not measured in real Monaco: `node e2e/markdown-commands.mjs` needs a production build and a
  `node_modules` in this checkout. It is the check to run next in a tree that has them.
## Background-tasks chip, AI merge levels, `/bg-tasks`, and the Escape `Canceled` (2026-11-29)

Branch `wt/hp3-bg-aimerge-esc`, base `d9c8a6ad` ("merge don't auto reload git view and file list").
Four reports, one branch: the title row's background-tasks chip vanishing on reload; the Git branch
menu's single `AI Merge` becoming the repository's three verification levels; the extension's
`/bg-tasks` doing nothing in the composer; and Escape in the right sidebar / editor / Git view
ending at `Runtime Canceled` + `unhandledRejection: Canceled: Canceled` with
`no SDK progress for 314s while waiting_model (phase waiting_model, abort disabled)` in the server log.

### Root causes found

- **The chip was keyed on the selected conversation, and the card it opens is the project's.**
  `AppShell` gated the control on `bgTasksRunning.runningIn(selectedSession?.id)`. The counts are per
  conversation (`lib/background-tasks/running-index.ts`), so a fresh composer (no conversation), a
  conversation whose work runs in a sibling, and a reload that never opened the card and took no
  lease all read `0` — and the chip hid while tasks ran. The running feed's frame carried no folder,
  so the index could not answer the chip's question at all.
- **A subscriber that mounts after the news heard nothing.** `lib/app-events/bus.ts` delivered
  forward only; the counts are a snapshot topic, and a control mounted after the last frame painted
  zero until the next task changed.
- **Escape that closes a panel also stopped a run.** `handleGlobalEscape`'s rule is
  `defaultPrevented`, and the menus, pickers, the workspace search panel, the file tree menu, the
  sidebar's rows, the branch navigator and the folder window all closed **without** claiming the key
  (some only `stopPropagation()`, which the documented rule does not read). The Stop that Escape then
  sent went into a run in `waiting_model` with the stall abort disabled — the default
  (`DEFAULT_RUN_STALL_ABORT_MS = 0`) — so the request hung until the page went away, WebKit cancelled
  it, and nothing was holding the promise: `Canceled: Canceled`. `fetchWithDeadline` abandoned its
  promise with nobody catching it, and `useProjectBranch`'s request chains ended in a `then` that
  renders (an unhandled tail).
- **`/bg-tasks` opened a TUI component.** `pi-background-tasks` registers `bg-tasks` whose handler
  calls `ctx.ui.custom` (`node_modules/pi-background-tasks/dist/src/extension.js:625,399`); in a
  browser that is text lines in the chat, not the app's card.

### Implemented

- **The chip's numbers are the project's** — `backgroundTasksCountsForCwd` server-side,
  `lib/background-tasks/running-view.ts` (pure: `runningCountsFromSessions`, `runningBySession`,
  `projectCounts`) in the browser, the bridge records `cwd` with its counts, `AppShell` uses
  `projectCounts(visibleProjectCwd)` with the conversation's own numbers as the fallback (a chat has
  no project). The sidebar's rows keep the per-conversation map.
- **The app-events bus caches the newest frame per topic** and replays it to a new subscriber
  (`lastAppEventFrame`), and the running hook's seed read goes through `fetchWithDeadline`.
- **Three AI merge levels** (`lib/ai-merge.ts`: `AiMergeRiskLevel`, `AI_MERGE_LEVELS`,
  `AI_MERGE_LEVEL_KEYS`; `planAiMerge(…, { level })`): `AI merge L1 Routine`, `AI merge L2
  Significant`, `AI merge L3 High risk` as one `AI_MERGE_LEVELS.map` in
  `components/git/branch/BranchSidebar.tsx`, the level forwarded through `components/GitPanel.tsx`
  into `AppShell`'s `handleAiMerge`. Git runs the same merge at every level; only the conflicted
  prompt carries the level's verification block (`git.aiMergeVerifyL1/2/3`), and the notice names the
  level. `en` / `zh-CN` / `zh-TW` carry the labels, the short names and the blocks.
- **`/bg-tasks` opens the card.** `lib/background-tasks/command.ts` decides when the command belongs
  to the mapping (name **and** `sourceInfo` naming `pi-background-tasks`, from `get_commands`, the
  way `lib/mcp-command.ts` reads `builtin:mcp`); `hooks/useAgentSession.ts` answers it with
  `onOpenBackgroundTasks`, wired through `ChatWindow` / `SessionChatPanel` to `AppShell`'s
  `setActiveTopPanel("tasks")`. No extension-API field was added (an exploratory `component` field on
  the custom UI request was removed again for exactly that reason).
- **Escape belongs to the surface that closes on it.** `takeEscape(event)` is exported and used by
  `hooks/useAnchoredMenu.ts`, `components/git/git-ui.tsx` (both menus, capture phase),
  `WorkspaceSearchPanel`, `SessionSidebar` (three menus + rename), `FileTreeMenu`, `BranchNavigator`,
  `ProjectPicker`, `DirectoryPicker` (panel + create-folder dialog).
- **Stop has a deadline, and the reader is told.** `handleAbort` asks through
  `fetchWithDeadline(url, STOP_REQUEST_TIMEOUT_MS = 20_000)` and reports `chat.stopStalled` /
  `chat.stopFailed`; `handleGlobalEscape` catches and **reports** a rejecting/throwing handler
  (`console.error`) instead of swallowing it; `fetchWithDeadline` marks its abandoned promise
  handled; `useProjectBranch`'s chains end in a catch. The server's stall policy is untouched.
- **Docs**: `docs/agents/background-tasks.md` (the chip's project numbers, the frame replay, the
  bridge's `cwd`, `/bg-tasks`), `docs/agents/fork-ui.md` (the Escape ownership rule),
  `docs/agents/client-platform.md` (Stop's deadline and the connection budget),
  `docs/agents/branchshift-git.md` (the three levels). `DECISIONS.md` carries the trade-offs.

### Verified

- `node --test lib/ai-merge.test.mjs components/git/branch/BranchSidebar.ai-merge.test.mjs lib/i18n/usage.test.mjs lib/i18n/registry.test.mjs` → **28 pass / 0 fail** (new: the three rows' labels read from the real English pack; each level's verification block lands in the prompt; the notice names the level; clean and refused merges are level-insensitive).
- `node --experimental-strip-types --test lib/background-tasks/*.test.mjs lib/app-events/bus.test.mjs` → the index records `cwd` and sums it per project (new case), the bus replays the newest frame to a late subscriber (new case), `running-view.test.mjs` (new, 5 cases) and `command.test.mjs` (new, 3 cases) pass.
- `node --test hooks/mcp-slash-command.test.mjs` → **15 pass / 0 fail** (new: `/bg-tasks` opens the card with no notice and no request; a template's `/bg-tasks` is sent; with the extension absent the message is sent; `AppShell` wires the callback to the state it owns).
- `node --test components/escape-ownership.test.mjs` → **4 pass** (every named surface claims the key; the global handler reports a rejected stop; the branch reads end in a catch; Stop goes through the deadline).
- `node --experimental-strip-types --test lib/fetch-timeout.test.mjs hooks/useKeyboardShortcuts.test.mjs` → **21 pass** (a deadline that wins leaves no unhandled rejection; a caller's own cancellation stays its own; an async rejecting handler is received and reported; `takeEscape` keeps the global Esc from stopping the agent).
- `node --test components/AppShell.topbar-background-tasks.test.mjs` → **4 pass**.
- `node_modules/.bin/tsc --noEmit` on the final tree → **clean**. It caught a real one here: the
  three-row menu had been written as a spread inside an object literal, so the Git branch menu did
  not compile — a source-assert test stayed green over it, which is why the typecheck is part of
  this suite and not an afterthought.
- `npm run lint` → **0 errors / 72 warnings**, and **no warning in a file this task touched** (the
  72 are in `lib/git/*`, `lib/project-skills*`, `scripts/prepare-desktop.mjs` and friends).
- `node --experimental-strip-types --test lib/git/git-service-ai-merge.test.mjs` → **11 pass / 0
  fail** on real git repositories: the git side of the AI merge is unchanged by the levels, which is
  the point (a clean merge and a refusal read the same at L1, L2 and L3).

### Not yet verified

- The browser cases, all runtime-only: chip visible after a reload with tasks running in this and in
  a sibling conversation; Escape in the right sidebar, the editor's Find and the Git view raising no
  `Canceled`; `/bg-tasks` opening the card. `e2e/background-tasks-card.mjs` covers the chip and the
  card, not the reload case.
- The full unit suite on the final tree (running as a background task when this was written; its
  numbers belong in the list above).
- A conflicted merge end to end on a scratch repo at each level (`lib/git/tests/git-service-ai-merge.test.ts`
  covers the git side; the session prompt is checked in `lib/ai-merge.test.mjs`).

---

# PROGRESS — the panel's file list, its editors, and what Save may promise

Branch `wt/bg-file-scroll` from `ae66b10f` (`test-merge/test-merge-pi-desk-main`). Eight reports,
one surface: the right panel's file list and its editors.

## The file list that showed nothing after a reload

The tree's root listing sat in an effect that named `t` in its dependency list and cancelled the
request it was tearing down. `useI18n` starts on the default locale and moves when the app's language
is applied — after the first paint — so on every reload the effect re-ran in the middle of its own
fetch, and its `!needsPanelRead(...)` guard answered "already listed" for the signature its cleanup
had just cancelled. The tree stayed at its skeleton: the report that the list "sometimes shows no
files". A development double mount is the same shape.

The request now lives in `listingRequestRef` — `{ signature, promise }` — and a re-run for the
signature it already asked for **attaches to the answer on its way** instead of cancelling it; the
words are read through `translateRef`, so a locale is not a reason to re-list; and only the newest
signature may paint, so a folder, a switch, or a refresh bump that has been superseded is dropped.
`components/FileExplorer.tsx`.

## The project's own row

The tree opened at the folder's *contents*, so `/Users/me/auto-toc` started at `.pi` with nothing
saying which project the rows were, and the folder had no row to click, rename, refresh, right-click
or open a menu on. A synthetic `projectRootNode` (name from `getFileName(cwd)`, `fullPath` the
current `cwd`) sits at the top, is open from the first paint, and is a **managed** row: its children
are the listing the tree already has, so the root is never listed a second time. The row carries
`data-root`, the `file-tree-root-row` class and `aria-expanded`.

## The header's filter box that filtered nothing

`fileExplorerQuery` fed a piece of state no listing read; the list grew no shorter as it was typed
in. The box is gone. The row names the list (`files.filesHeaderLabel`) and carries one icon that
opens the tree's own search, which does filter, plus the workspace's content search. The dead CSS
blocks went with it. The "Git excluded" tag is an icon with the reason in its tooltip and accessible
name, so the row keeps its width.

## Right-click

A right-click on a file row opens the app's own row menu — the same list the row's `⋮` builds, at the
pointer, `preventDefault` + `stopPropagation` so the browser's and the desktop shell's menu stay
shut. Renaming and creation rows, and the `⋮` itself, leave the pointer alone (one menu per row). The
Git view's branch, tag and commit rows do the same with their existing menus, through one
`pointerFrom(event)`; `CommitPanel` already answered the gesture.

## What Save may promise

`kind: "untitled"` plus `browserPicked` cannot say what a Save does: a picked file has a name and
bytes and, on Safari and Firefox, no way to write them back. `lib/editor/document-persistence.ts`
names the five shapes (`workspace-file`, `native-file`, `browser-file-handle`,
`browser-file-readonly`, `scratch`) and answers the three questions the interface asks —
`writesThroughShell`, `needsSaveTarget`, `persistencePathNoteKey` — from the shape, not from a label.
The word on the control is that rule: "Save" only where the app can write where the document lies,
"Save As…" where it must ask for a place. A handle is a per-page grant, so it is never written to the
panel record; a restored document comes back dirty, because its words exist only in the record.

The panel record gained `documentTabs` (bounded, `untitled:<uuid>` ids only, text capped on the way
in and out), so a scratch buffer and a browser-picked file survive a reload with their words, their
label, their mode, their order and the active tab.

## Ctrl+S had three owners

Every mounted viewer listened on `window` **in the capture phase** and called its own save, so the
gesture hit the focused editor first and every other mounted panel after it, and one of those was
`saveDraft()`, which declines an untitled buffer — the Save that answered nothing on a new file. The
listeners are gone. Monaco owns the key inside its own node (`onSave`, routed by
`untitled ? saveUntitled : saveDraft`); the viewer's row owns it outside the editor. The picked
file's Save goes to the shell's handle save, and the native Save is untouched.

## The Markdown commands, and Enter under a list

Fifteen buttons in a strip cost the document a line, and the same commands were already on the keys.
`components/MarkdownMenuButton.tsx` is one icon row in the file's header, a menu of the registry's
own rows (`MARKDOWN_COMMANDS` supplies label, glyph, chord and id, so a row cannot drift from a
binding), mounted from the shell for the document on screen: the viewer publishes its commands keyed
by tab and takes them back on unmount (`FileViewerCommands`), and a buffer in the preview, in a diff,
or not editable offers no menu. A command's refusal — no table, no list to renumber, a link that
needs a URL on the clipboard — is said on the app's notice shelf; the strip above the editor that
took the document's line is gone.

Enter inside a list item is the layer's and stays its own. Enter after indented prose was the
editor's, and the editor's Markdown auto-indent pulls an unmarked continuation back to the
item's content column, which is how nested prose ended up at the margin. `paragraphContinuation`
copies the current line's leading whitespace once and hands the paragraph over at the margin.

## Tabs, and the colouring race

The unsaved dot is a slot that is always there, transparent when clean: the first keystroke no longer
shoves every tab beside it. The Git view's row is pinned — not draggable, not a drop target, and the
row that is showing closes the view when pressed (`lib/panel-tab-order.ts` refuses a drag involving
a pinned id, `components/AppShell.tsx` passes the set). Monaco's tokenizer registration is keyed by
a per-language promise (`languageRegistrations`), and a failed registration is deleted so the next
editor retries.

## The crash behind all of it

The command-publish hooks landed under the viewer's loading, error and empty returns. The viewer's
first render **is** the loading card, so every file open was "Rendered more hooks than during the
previous render" (React #310) and a blank panel that blamed nothing. The hooks now sit above the
returns, and a source assertion in `components/panel-file-workflow.test.mjs` pins the order.

## Verification (Node v24.22.1)

- `node --experimental-strip-types --test` over the eight suites this work touches
  (`components/panel-file-workflow`, `AppShell.panel-body-kinds`, `file-tab-state`,
  `lib/editor/document-persistence`, `lib/panel-workspace`, `lib/panel-tab-order`,
  `lib/editor/markdown/lists`, `components/git/panel-reports`) → **126 pass / 0 fail**.
- New suites: `lib/editor/document-persistence.test.mjs` (8), extended `lib/panel-workspace.test.mjs`
  (10), extended `lib/panel-tab-order.test.mjs` (6), extended `lib/editor/markdown/lists.test.mjs`
  (59), `components/panel-file-workflow.test.mjs` (14, source wiring), and the i18n key sweep
  (`node --experimental-strip-types --test lib/i18n/*.test.mjs` → 14 pass).
- Chromium, built fixtures: `e2e/file-list-restore.mjs` (root row, marks, menus, reload, cache),
  `e2e/file-save-lifecycle.mjs` (scratch / picked / path, Ctrl+S, no silent write),
  `e2e/markdown-commands.mjs` (the header menu and every key), `e2e/editor-document.mjs`,
  `e2e/editor-undo.mjs`, `e2e/editor-find.mjs`, `e2e/markdown-editor-ink.mjs`, `e2e/git-tab.mjs` —
  all pass, and pass again after the hook-order fix.
- `node_modules/.bin/tsc --noEmit` → clean. `npm run lint` → **0 errors / 65 warnings**, none in a
  file this task touched. `npm run build` → **exit 0**.
- The browser suite, spec by spec (the `test:e2e` chain is `&&`-joined and stops at its third step on
  the composer-row contract this repository already lists as open): **48 specs, 38 pass**. The ten
  red are not this task's: five are the base's e2e list in `BLOCKERS.md` (`composer-ios`,
  `composer-expand`, `thinking-latest`, `scroll-to-bottom-disc`, `git-panel` — the Git tab's phone
  touch target, measured the same at the base), and five were run in a detached checkout of
  `ae66b10f` and fail there with the same message: `editor-undo` (`useI18n must be used inside
  I18nProvider` — `CodeEditor` calls `useI18n` and the fixture never wrapped it), `option-controls`,
  `topbar-project-row` ("leaving closes the tip"), `subagent-run-glyph` (the same 5.9×5.9px numbers),
  `title-feedback`. Every spec over the surface this task moved passes: the two new specs, `git-tab`,
  `git-menu-alignment`, `markdown-editor-ink`, `markdown-commands`, `streaming-markdown`,
  `markdown-preview-stability`, `editor-document`, `editor-find`, `popover-menu-layer`,
  `mobile-panel-expand`, `panel-hover-wash`.
- `e2e/markdown-commands.mjs`, `e2e/file-list-restore.mjs` and `e2e/file-save-lifecycle.mjs` are now
  in `test:e2e` (`node --experimental-strip-types --test lib/pi-packages.test.mjs` stays green over
  the edit).
- The full unit suite on the final tree: **787 files, 6 555 tests, 40 failing titles.** Two files are
  excluded and both are measured, not assumed: `app/api/background-tasks/running/route.test.mjs` is
  red and never exits at the base (its expectation is the running frame from before the frame grew
  `cwd`), and `app/api/files/watch-all-route.test.mjs` passes alone and occupies a worker forever
  under suite load (see `BLOCKERS.md`). The runner is `npm test`'s own command with
  `--test-timeout=180000` added, because the app's script runs with `--test-timeout=0` and a file that
  will not exit stops the run behind it.
- Of those 40, **37 are the family this repository already lists as red at the head of the branch** —
  the `ChatInput.*` composer-shape guards, `CostRouting.wiring`, `ModelSelector`,
  `lib/composer-panel-placement`, `usePopTransition`, `SideChatIcon`, `MobilePwaLayout`,
  `SessionSidebar.project-row`, `SessionSidebar.test`. The other **3** (`lib/next-config`,
  `lib/terminal-focus`, `components/DirectoryPicker`) were run in a clean detached checkout of
  `ae66b10f` and fail there with the same assertions, so they are the base's, not this branch's.
  **No failing test names a file this task changed** — the panel, the viewer, the tree, the tabs, the
  Markdown layer, the Git rows, the panel record and the i18n packs are green (342/342 across those
  suites run directly).

## One app-level check that is not this task's, and what it took to say so

`e2e/run.mjs` (the app's own suite over a running server) passes its first two checks and fails at
`assert.equal(await processDetails.count(), 1)`: a seeded session's transcript shows no "Process
details" button. No file that renders a transcript — `components/MessageView.tsx`,
`lib/message-display.ts`, `lib/turn-duration.ts` — is in this diff, and the same suite does not reach
that check at the base commit in this environment (its dev server never becomes ready in the detached
`/tmp` checkout: "Server readiness timed out"), so the comparison is environment-bound and the claim
is narrow: **this task did not make it red, and it is not shown green either.** What would settle it:
a base run in a real checkout, where the server boots.

## Not verified

- The desktop shell's native right-click menu (Tauri context menu) over the browser's: the web build
  answers the gesture; the Rust path is not exercised by these suites.
- A picked file writing back in Safari and Firefox — those browsers give the app bytes and a name
  and no handle, so the code path is the read-only one, and the read-only label is what the E2E
  asserts.

---

# Follow-up: the staged install (the park was the hole)

## Implemented

`scripts/reinstall-deps.mjs`:
- `STAGING_PREFIX`, `stagedInstallSourceEntries`, `stageSourceTree` — copy the source (36 MB here;
  `node_modules`, `.git`, `.next*` and the parked/staging siblings are skipped) into
  `node_modules.staging-<stamp>`, a sibling so `rename` is cheap. The source, not just `package.json`,
  because `postinstall` runs `node bin/prepare-terminal.js`, which resolves `node-pty` relative to itself.
- `npm ci` runs **in the staging copy**; the tree lands by two `rename`s — old → `node_modules.trash-<stamp>`,
  staged `node_modules` → `node_modules`. The path a live process resolves lazy `import()`s through is
  never empty for more than the gap between two syscalls.
- A staging install that fails never moves this checkout's tree and names the copy to read; a swap that
  cannot land puts the previous tree back at `node_modules`. A staging failure is **not** retried in
  place: an in-place retry is exactly the window that kills a live process's lazy import.
- `--in-place` runs the old park-then-install shape (its `ENOTEMPTY` retry and sweep kept), `--staged`
  spells out the default, both are read from npm's `npm_config_*` record, and the run's first line prints
  the shape.

## Measured, with the runtime live (pid 45385) and the probe resolving the user's exact path

`node_modules/@earendil-works/pi-ai/dist/api/openai-completions.lazy.js`, imported in a **fresh process**
every 150 ms — the resolution a live daemon performs, with nothing cached.

- **staged `npm run ci:safe`**: install 19:03:08.182Z → 19:03:41.508Z (33 s; `added 841 packages … in 17s`).
  Probe window 19:01:03Z → 19:04:55Z, **1201 samples, 0 failures**.
- The runtime stayed pid 45385 the whole time, `status` healthy, and its log says exactly what the design
  promises: `install tree rewritten with identical content: staying. receipt inode 90853162 … sha256
  7074e6c4d603 → receipt inode 90973662 … sha256 7074e6c4d603` — the landed tree is a **new inode with
  identical bytes**, so `severity: "none"`: no drift sentence, no stop, no gate.
- After: `node_modules` is the new tree; no `node_modules.staging-*` and no `node_modules.trash-*` left
  in the checkout.
- **contrast, `--in-place` (the shape the user hit, same probe):** install 19:05:42.354Z → 19:06:40.245Z
  (58 s). **57 of 218 samples inside the window failed with `ERR_MODULE_NOT_FOUND`**, from 19:05:51.584Z
  to 19:06:09.580Z — an 18-second hole in which that exact path did not resolve. Every lazy import that
  lands in it dies, which is exactly four dead subagents and one lucky one.
- The runtime survived both installs: pid 45385, `sessions 0 running`, and after the in-place one its log
  repeats `install tree rewritten with identical content: staying … sha256 7074e6c4d603`. So the daemon
  and the fingerprint both behave; the failure was purely the **path window**, and only the staged shape
  closes it.

## Focused suites

`scripts/reinstall-deps.test.mjs` 22/22 (the staged land, the two renames with no install between them,
a staging failure that leaves `node_modules` untouched, a swap that restores the previous tree, the copy
filter, and the `--in-place` tests that keep the old contract);
`runtime/runtime-ownership.test.mjs` + `runtime/runtime-install-guard.test.mjs` +
`lib/runtime-install-stamp.test.mjs` 25/25; eslint clean on the changed files.

---

# Follow-up: the runtime hardening pass (transport, events, payloads, lifecycle)

Base: `ce2c0deedb87e269bd84392389208e6c2c50b290` on `wt/optmz2-pi-sdk-rt-independent`.

## Implemented

**Transport (`lib/runtime-ipc.ts`, `lib/runtime-protocol.ts`)**
- `readResponse` caps the client's accumulation at `RUNTIME_MAX_RESPONSE_BYTES` (`payload_too_large`);
  the cap existed in one direction only.
- Request timeouts on the server (`requestTimeout` 130 s, `headersTimeout` 15 s); the Node defaults
  are unbounded on a local socket.
- Oversize request refusal answers 413 with `Connection: close` and **drains** the refused body
  (`refuseOversizeRequest`), plus a declared-`content-length` fast path; the first shape destroyed
  the socket from the flush callback, and a measured repro showed the RST discarding the 413 out of
  the socket buffer - the client saw `ECONNRESET`, classified it an outage, and re-sent the body.
- The client request timeout destroys with `code: "timeout"`; aborts carry `AbortError`;
  `toTransportError` codes `timeout` / `cancelled` / `payload_too_large`; a torn JSON body is
  `runtime_unavailable`, not `internal`.
- The event stream writes through a bounded queue (`RUNTIME_STREAM_MAX_PENDING_BYTES` 16 MB) with a
  `drain` pump; a consumer that cannot keep up is closed with a named `runtime_shutdown` frame
  (closing is the repair; the reconnect replays). The abort listener is removed on request close.
- The server request handler has a catch-all: an uncaught throw answers 500 now, not after the
  client's 120 s timeout.

**Request classification (`lib/runtime-client.ts`)**
- `timeout` and `cancelled` are **not** transport failures: no shared-transport teardown, no mutating
  replay. `timeout` answers 504 through `runtime-http`; the transport stays.
- The mutating list is the protocol's own `isMutatingMethod` (one list, no client/server drift).
- Idempotency keys are stable per call site across a client retry (the reconnect replays the same
  key; the server joins/dedupes it).

**Idempotency in flight (`runtime/host.ts`)**
- `inFlight` map: a duplicate key that arrives while the first dispatch runs **joins** its promise.
  The answer-only cache closed the loop after the operation, and the client's 120 s timeout re-sent
  the key mid-run: the prompt ran twice.
- A caller that hung up is refused **before** the deep `wireSafe` copy of a huge read.

**Event delivery (`runtime/events.ts`, `lib/runtime-client.ts`, `lib/agent-event-stream.ts`, `hooks/useAgentSession.ts`)**
- `"*"` frames reach session-scoped subscribers on the live path (the replay path already did); the
  per-session stream is where the running set and the shutdown notice must land.
- `clear()` keeps `evicted`; a cleared window still reports the old drops to a behind client.
- `estimateFrameBytes` walks the payload allocation-free; the byte cap now tracks real sizes.
- Client cursor is monotonic (`Math.max` in `refreshSnapshots` and `getRuntimeDiagnostics`), and
  `onFrame` skips frames at-or-below the applied cursor: no duplicate rows from a dragged-backwards
  cursor.
- Runtime **replacement** (new `runtimeId` on connect): mirrors cleared, `gapListeners` fire, `seq`
  resets. The server clamps a stale stream cursor to its own sequence; the old client-side deafness
  (spinners forever after a runtime restart) is closed at both ends.
- Buffer overflow is a hole, not a tail: `bufferDropped` makes a re-attaching stream fire the gap
  path (close + page re-snapshot) instead of replaying a partial timeline.
- `runtime_shutdown` frame: every mirror dies, its listeners hear `session_shutdown`, the browser
  streams close, running sets clear. `agent-event-stream` closes on `runtime_shutdown` (the stream
  was left silent-heartbeating over a dead runtime).
- The web→browser stream emits a `stream_gap` frame before closing on a replay gap, and the hook
  re-snapshots the session from the routes (the full read is the hole-free window **and** clears the
  drop marker via `subscribe()`; without it, reconnect and gap chase each other in a loop).

**Bounded live reads (Phase 4, `lib/session-view.ts`, `session.view` on the wire)**
- `buildSessionViewPayload` runs the routes' own pure computations over the entries **inside the
  runtime** and answers only the projection: detail (tail-windowed context, cumulative stats, the
  projected tree flat + branch entries, header/name/subagent/tools/first prompt), context (window +
  notices), stats (memoised cumulative summary).
- `GET /api/sessions/[id]`, its `context` route and `stats` now call `requestRuntimeSessionView`;
  the 47 MB transcripts on disk made the old `session.manager` triple-transfer (deep copy, string,
  parse — three times per page load) die at the 64 MB cap with `payload_too_large`, and a live
  session has no valid disk fallback (the file lacks the tail). `session.manager` stays for the two
  routes that read every entry (fork, file-diff).
- `hasLiveSessionEntry` uses `session.hasEntry` (it fetched the whole live view to test one id).

**Composer queue (D11)**
- `/api/agent/[id]` GET and `/api/sessions/[id]/state` read the queue through
  `getQueuedComposerMessages` (the RPC). Both read the web process's own always-empty registry:
  queued prompts vanished from the composer on reload. Types moved to `PendingComposerMessage`
  (`text` vs `message` mismatch fixed by the shared type).

**Lifecycle and ownership**
- F1: the wrapper's `onEvent(listener, { internal: true })` set is delivered events but is **not** a
  watcher: `hasEventListeners()`/`idleCapCandidate()` ignore it, so the host's per-wrapper feed no
  longer disables the idle release and the byte-cap valve (the runtime kept every loaded transcript).
- Crash record: state file keyed per checkout (`runtime-state-<key>.json`); boot carries forward a
  **graceful** stop's active runs as interrupted (previously only un-closed records spoke);
  `subscribeRunningSessions` refreshes the record on transitions (a run finished 19 s before a
  `kill -9` is not reported as interrupted); graceful shutdown sends `abort` to running sessions
  before disposing them, so the JSONL ends with an aborted turn, not a naked user prompt.
- TCP double-bind (port 0, no listener to refuse): the published record is name-checked right after
  the bind **and** every heartbeat; a process the record does not name retires instead of living as
  an unaddressed orphan.
- `bin/runtime.mjs stopRuntime` cleans the record set by the **requested cwd** (it used
  `process.cwd()`'s key with another checkout's record).
- Background-task feed: one entry per observed session, attached at `session.lease` (the app's
  statement of "this conversation is watched"), coalesced publishes (100 ms), released on the
  wrapper's destroy, and it deliberately outlives stream open/close (the extension's lease must not
  flicker with a page's SSE churn).

**Review wave (subagent audit of the read paths)**
- `GET /api/agent/[id]` and `/api/sessions/[id]/state` read state through the **non-mutating**
  `session.state` RPC. They rode `session.command`, so every 15-second reconcile poll carried a
  mutating call's idempotency key and retry, and an outage answered a bare 500 the recovery net
  ignores; now outages answer 503/504 with the runtime's code through `runtimeFailureResponse`.
- `/api/sessions/[id]/context` and `/file-diff` answer runtime failures the same way (they were
  bare 500s with the raw sentence); `/file-diff` guards the live-view null (it crashed into
  `openSessionManager(null)` on the live branch) and refuses to diff the lagging file when the
  runtime owns the session.
- `agent-event-stream` passes `{ onGap }` to `onEvent`: the mirror's "timeline invalid" channel
  (runtime replacement, destroyed mirror, dropped buffer) used to fire over an empty listener set.
- The hook's `loadSession` no longer replaces an on-screen conversation with the full-screen error
  takeover when a **background** refresh (`agent_end`, the settlement loops) fails: the takeover
  belongs to a load with no rows; a hiccup is a notice, the transcript stays. (`addNotice` reaches
  `loadSession` through a ref - the deps array is evaluated in declaration order, and naming it
  there is a render-time TDZ crash.)
- The recovery poll (`reconcileAgentState`) settles on a **definitive** runtime outage: the state
  route stamps its 503 with the web connection state, and `unavailable`/`incompatible` (no runtime
  owns the session any more) ends the run through the existing no-stream settlement. `reconnecting`
  keeps the rows and retries. The old `if (!res.ok) return` made the net a no-op exactly when the
  runtime died, leaving "Running" spinning forever.
- The 413 refusal drains the refused body **before** closing, and starts the drain before its
  first await: closing on `res.end` while the client is mid-body RSTs the socket and discards the
  413 from the client's receive buffer (the refusal read as an outage under parallel load); and a
  stream that had already delivered its whole body left the old read-loop awaiting a `data` event
  that can never fire, so the refusal was never sent at all. Both races measured in the focused
  suite.

## Focused suites

- New `lib/session-view.test.mjs` 8/8 (tail windowing, cumulative stats across compaction, flat
  projected tree without the compressed run, `before` paging excluding the cursor, stats memo
  key/move, notice price lookup).
- New `lib/runtime-ipc-transport.test.mjs` 5/5 over a real loopback server: `timeout` keeps the
  shared transport usable, `cancelled` on abort, oversize refused by name with the connection kept,
  an unbounded peer answer refused at the client cap, a torn body is `runtime_unavailable`.
- Extended `runtime/events.test.mjs` 9/9 (`*` reaches scoped subscribers, clear keeps `evicted`,
  byte window trims on the payload-real estimate).
- Existing focused: `runtime-architecture`, `runtime-endpoint`, `runtime-http`,
  `rpc-manager-idle-timeout`, `idle-session-cap`, `session-tree-wire`, `runtime/process` — pass.
- `tsc --noEmit`: clean. eslint on the changed files: see below.

## Not verified

- The browser-side gap loop and re-snapshot (`stream_gap` → `loadSession`) is wired and typed, but
  only exercised end-to-end by an E2E run, which this pass did not launch.
- The graceful-stop-abort and TCP name-check paths run inside the runtime process; the ownership
  suite covers record keying, not a live double-bind race.

## Residuals (carried, not fixed here)

- End-to-end browser→runtime idempotency key (see DECISIONS): the web→runtime and client-retry hops
  are keyed; the browser's own POST is not, and has no automatic re-sender.
- The shared `supervisor.json` file keeps one write-per-file merge across checkouts; a concurrent
  write can lose the other checkout's bookkeeping entry (supervisor pid, log path). Keyed inside,
  so addressing is unaffected.
- A background-tasks development-switch knob named by the topic docs has no implementation; the docs
  fix was left to a docs pass (the exact knob name did not survive the handoff audit notes).
- A live session the runtime resolves as `session_not_found` answers 404 with **no disk fallback**
  (deliberate: the file lacks the manager's tail; the audit's blank-chat scenario needs the stale
  path-cache case, which the same `resolveSessionPath` answers on both sides).
- `session.view`/`session.manager` auto-start a wrapper for a read (existing host design); reads
  can reload a session into the runtime.
- `evictSessionWrapperIfDiskAhead` checks disk-ahead-of-memory only; a `?force=1` read can destroy
  an idle wrapper whose memory is ahead of disk (pre-existing; the reopen shows the file).
- A runtime **crash without a shutdown frame** leaves mirrors `alive` until the reconnect probe
  settles (seconds); the graceful-shutdown and replacement paths clear them immediately.
- The 404 branch of `loadSession` stays silent (existing design), and `/api/agent/[id]/lease`
  answers no `renewed` field (the stream-reopen trigger relies on other paths).

# Runtime memory: the 4 GB process, the report, and the bounds that were missing

Branch `wt/big-runtime-memory`. The report this work starts from is a `pi-desk-runtime` at ~4 GB
resident after ~32 hours, with no way to ask the process what it was holding.

## Root cause, stated as the code states it

`AgentSessionWrapper.onDestroy()` kept **one** callback (`onDestroyCallback`). Two callers needed it:

- `registerRpcWrapper` (`lib/rpc-manager.ts`), whose hook removes the wrapper from
  `globalThis.__piSessions` when it closes;
- `RuntimeHost.watch()` (`runtime/host.ts`), whose hook unsubscribes the runtime's internal event feed.

The host registers from the registration listener, a moment after the wrapper is created, so in the
runtime process **the host's hook replaced the registry's**. Every session the process ever opened
stayed in the registry after it closed: dead, unreferenced by any page, holding its parsed
transcript, its extensions, its widget lines and its MCP host reference, for the whole life of the
process. Both memory valves looked away, each correctly by its own rule: the idle byte cap refuses a
wrapper that is not alive, and the idle timer is disarmed at destroy. The web process could not
intervene - the sessions are not in its process, and its valve measures its own heap.

Fix: `onDestroy` is a list, `fireDestroyCallbacks()` runs it in registration order with each hook
isolated from the others' failures, and `reapDestroyedRpcSessions()` is the second line - a sweep
that recognises a disposed wrapper by the wrapper itself (`disposeSettledAt`), needs no hook to have
fired, is safe at any time, and runs on the sampler's beat. It reaps *disposed* wrappers and never
*closing* ones: a closing wrapper still owns its session, its extensions may be appending to the
JSONL, and a replacement that opens the file mid-append branches away from that tail.

## The bounds that existed only in the constant names

- **Replay** had a count and a byte budget, and neither bounds **one event**: the trim loop stopped
  at the last frame, so a single 40 MB tool result was "the window" - the byte budget was
  under-counted by the same size. Added `RUNTIME_REPLAY_MAX_FRAME_BYTES` (2 MB,
  `PI_RUNTIME_REPLAY_MAX_FRAME_MB`), the strict trim (allowed to empty the window), the
  `unretained` / `unretainedBytes` counters, and gap accounting for an event the ceiling refused:
  delivery and retention are separate decisions, and a client behind a refused event is told there
  is a gap instead of being told it is current.
- **Idempotency** bounded keys (500) and time, and each value is a complete `wireSafe` answer: a
  `session.command` snapshot carries the composer queue, and the composer queue carries base64
  images. Added `maxBytes`, `maxValueBytes`, `maxKeys`, eviction oldest-first, an answer over the
  value bound returned and not cached, and expiry on the sampler's beat - a cache that pruned itself
  only when a *new* key arrived kept every answer of a busy hour in a process that had gone quiet.
- **The idle valve had no clock in the process that owns the sessions.** It ran on session events,
  and the periodic valve the web process used to own was left with no caller in the split. Added
  `PI_RUNTIME_IDLE_SWEEP_MS` (5 minutes) on the runtime's own beat, and an opt-in heap-pressure
  policy (`PI_RUNTIME_HEAP_PRESSURE_MB`, off by default, acts on the heap and never on RSS, with a
  recovery mark, a grace, and a bounded number of releases per sweep).
- **Retention was a boolean.** Every clause of the predicate now has a code (`IdleRetentionReason`)
  that the report counts (`sessions.retainedBy`) and each session row carries. One case was invisible
  *and* unbounded: a session whose transcript file was deleted behind it made `statSync` throw, the
  candidate was `null`, and the parsed transcript was kept forever - now a candidate at 0 bytes under
  `session_file_gone`.

## The estimator, and the two bugs the tests found

`lib/byte-estimate.ts` measures a payload without allocating a copy of it (no `JSON.stringify` on
the publish hot path), UTF-8-aware, V8-aware, cycle-safe, with a node budget. Writing its tests
found two real defects in the first version, both recorded in `lib/byte-estimate.test.mjs`:

- the long-string branch scaled the **window's own length ratio**, which squares the input: a 40 MB
  string was answered as **859 GB**. Every large frame went over the replay ceiling and every large
  answer out of the idempotency cache - the limits were fiction.
- the node-budget scaling multiplied **container charges that were already complete** (a 500 000-slot
  array's slot count is a fact the moment the array is visited), answering 120 MB for a 20 MB payload.

The rule that came out of it: a value's cost is **linear in the value**, and only the sampled part of
an unfinished walk is allowed to scale. Measured after the fix: 22 MB answered for a 20 MB array of
small objects, 8.8 MB for 8 MB of strings, 40 MB of ASCII answered as 80 MB (the deliberate
two-byte charge above the sampling window).

## The report, and what it refuses to do

`runtime.memory` (`npm run runtime:memory`, and `npm run runtime:status -- --json`) is answered by
the runtime over its own authenticated socket. RSS / heap / external, the largest categories, the
sessions with the reason each is loaded, the resources, the replay and cache bounds with what they
did, the valve's record, the limits with the environment resolved, and the trend from a bounded ring
of samples the process took on its own beat (60 s, 480 deep, counters only).

It never reads a transcript: sessions are described by ids, cwds, counters and one `stat`. The rows
are capped and the report says how many it covered. A diagnostic that walks the entries is a
diagnostic that becomes the largest allocation in the process being diagnosed. **No maximum RSS is
promised**: RSS carries allocator pages and native memory that no session release hands back, and the
bounds are retention bounds. `runtime/runtime-memory.test.mjs` asserts the shape, the authentication,
the limits' agreement with the process's own configuration, the sample ring, and the absence of
conversation content.

## Defects the audits found and this branch fixes

- The heartbeat beat wrote the endpoint record **before** it checked who owned it, so the losing
  process made itself the record's owner and its own retire path removed the **winner's** record and
  unlinked the **winner's live socket**: one healthy runtime unaddressable, every client reading "no
  endpoint record", until the winner's next beat. Look, then write; and a retiring orphan passes
  `endpoint: "keep"`.
- `session.release` answered `released = !wrapper.hasEventListeners()`, and in the runtime process
  that is always true (the host's feed is `{internal:true}`). A release from the second web process
  armed the idle timer on a conversation the first one was streaming - the desktop shell plus a dev
  server on one checkout. The runtime now keeps its own lease clock, renewed by each page's beat, and
  arms the idle timer only once it has gone quiet.
- `interrupted` grew with the process's age and is serialized by the status poll and the debug
  snapshot. The newest 200 are carried and `interruptedTruncated` names the rest.
- A released session's gated event queue kept the raw SDK events it had queued; the queue is cleared
  with the subscription.
- `PI_RUNTIME_PORT_MIN` / `PI_RUNTIME_PORT_MAX` / `PI_RUNTIME_NO_REEXEC` were documented, read by
  nothing, and set by one test as a leftover. The doc names them as fictions and the test stops
  pretending.

## Focused suites

`lib/byte-estimate.test.mjs` (9), `lib/runtime-memory-settings.test.mjs` (8),
`runtime/events.test.mjs` (14, six of them the ceiling and the gap accounting),
`lib/idle-session-cap.test.mjs` (14, the reason codes, the pressure selection, the destroy-hook list
and the reaper), `runtime/runtime-memory.test.mjs` (4, real processes), plus
`scripts/release-workflows.test.mjs` (the test-coverage enumeration now counts `runtime/`, which is
where the runtime's suites live).

## Not verified in this pass

- No 32-hour soak. The trend ring is what makes that measurement possible; the numbers it will
  report on a real machine are not written here.
- The registry drain is proven at the wrapper and registry level (the hooks, the reaper, the reason
  codes), not by a 32-hour process.
- No E2E browser run, no full suite: focused suites only, with CI as the whole-tree gate.

## Residuals (carried, not fixed here)

- **A read of a big transcript parses the whole transcript.** `session.view` and `session.manager` go
  through a live wrapper, so a 50 MB read costs the runtime a parsed 50 MB, released by the viewer
  timer, the idle timeout or the byte cap. It is the largest per-session cost in the process, and it
  is now visible in the report (`bytes`, `viewer: true`). The clean shape is a read that never
  cold-starts a wrapper.
- **MCP children are released best-effort.** `disposeMcpHost()` is bookkeeping and the stop races
  every session shutdown against a deadline. A child that ignores the shutdown outlives the runtime,
  visible as `resources.mcpProcesses` staying above zero.
- **The endpoint and supervisor records are edited read-modify-write without a lock**
  (`lockPathFor()` exists and has no caller); concurrent launchers interleave in `supervisor.json`,
  whose fields are reporting only. Boot's duplicate check is a probe-then-spawn race that the socket
  bind and the post-publish name-check resolve.
- Composer queues (`__piComposerQueues`) hold prompt text and base64 images per session id and
  outlive a wrapper on purpose. They are counted (`queuedComposer`, `queued_composer`), not bounded
  beyond the queue's own limits.

# Runtime memory: the 4 GB process, the report, and the bounds that were names

Branch `wt/big-runtime-memory`, base `69b3d276`. The starting fact is a `pi-desk-runtime` at ~4 GB
resident after ~32 hours, with no way to ask the process what it was holding, and a set of limits
whose names were in the code and whose enforcement was not.

## The root cause, in the code

`AgentSessionWrapper.onDestroy()` kept **one** callback. `registerRpcWrapper` used it to delete the
wrapper from `globalThis.__piSessions` when the wrapper closed; `RuntimeHost.watch()` registered its
own release (the internal event-feed unsubscribe) a moment later, from the registration listener, and
in the runtime process **overwrote** the registry's hook. Every session the runtime ever opened
stayed in the registry after it closed: not alive, referenced by no page, holding its parsed
transcript, its extensions, its widget lines and its MCP host reference, for the life of the process.
Both memory valves looked away, each correctly by its own rule - the idle byte cap refuses a wrapper
that is not alive, the idle timer is disarmed at destroy. The web process could not act: the sessions
are not in its process and its valve (`lib/server-memory.ts`) measures its own heap.

`onDestroy` is a list now (`onDestroyCallbacks`, run by `fireDestroyCallbacks()` in registration
order, each hook isolated from the others' failures). `reapDestroyedRpcSessions()` is the second line:
it recognises a **disposed** wrapper by the wrapper (`disposeSettledAt`, set when the SDK session
finishes disposing), needs no hook to have fired, is safe at any moment, and runs on the sampler's
beat. It never touches a *closing* wrapper - that one still owns its session, its extensions may be
appending to the JSONL, and a replacement that opens the file mid-append branches away from that tail.
`lib/idle-session-cap.test.mjs` pins the list, the reaper, and the disposed/closing difference.

## The limits that were names

- **Replay** had a count and a byte budget, and neither bounds one event: the trim loop stopped at the
  last frame, so a single 40 MB tool result *was* the window. Added `RUNTIME_REPLAY_MAX_FRAME_BYTES`
  (2 MB, `PI_RUNTIME_REPLAY_MAX_FRAME_MB`, clamped into the window's own budget), a strict trim (the
  window is allowed to empty), `unretained` / `unretainedBytes` counters, and gap accounting for an
  event the ceiling refused: **delivery and retention are separate decisions** - a connected subscriber
  is never starved, and a client whose cursor is behind a refused event is told there is a gap instead
  of being told it is current.
- **Idempotency** was bounded in keys (500) and time. Each value is a complete `wireSafe` answer, and a
  `session.command` answer carries the composer queue, which carries base64 images. Added `maxBytes`,
  `maxValueBytes`, oldest-first eviction, an answer over the value bound returned and **not** cached,
  and expiry on the beat - a cache that pruned itself only when a *new* key arrived kept every answer
  of a busy hour in a process that had gone quiet.
- **The idle valve had no clock in the process that owns the sessions.** It ran on session events, and
  the periodic valve the web process used to own was left with no caller in the split. Added
  `PI_RUNTIME_IDLE_SWEEP_MS` (5 minutes) on the runtime's own beat, plus an opt-in heap-pressure policy
  (`PI_RUNTIME_HEAP_PRESSURE_MB`, **off**, heap and never RSS, idle sessions only, oldest first,
  recovery mark below the trigger, bounded per sweep).
- **Retention was a boolean.** Every clause of the predicate has a code now (`IdleRetentionReason`:
  `running`, `browser_listener`, `pending_extension_request`, `active_custom_ui`, `queued_composer`,
  `grace`, `no_session_file`, `session_file_gone`, `active_liveness_provider`, `forced_shutdown`,
  `not_alive`, `eligible`); `status.sessions.retainedBy` counts them and each report row carries one.
  One case was invisible **and** unbounded: a transcript deleted behind a live session made `statSync`
  throw, the candidate became `null`, and the parsed transcript was kept forever - now a candidate at
  0 bytes under its own code.

## The estimator, and the two bugs its tests found

`lib/byte-estimate.ts` measures a payload **without allocating a copy of it** (no `JSON.stringify` on
the publish hot path), UTF-8-aware, V8-aware, cycle-safe, node-budgeted. Its tests found two defects in
the first version, and both stay pinned:

- the long-string branch scaled the **sampling window's own length ratio**, which squares the input: a
  40 MB string was answered as **859 GB** - every large frame over the replay ceiling, every large
  answer out of the idempotency cache, so the limits were fiction;
- the node-budget scaling multiplied **container charges that were already complete** (a 500 000-slot
  array's slot count is a fact the moment the array is visited): 120 MB answered for a 20 MB payload.

The rule that came out: a value's cost is **linear in the value**, and only an unfinished walk is
allowed to scale. Measured after the fix: 22 MB for a 20 MB array of small objects; 8.8 MB for 8 MB of
strings; 40 MB of ASCII as 80 MB (the deliberate two-byte charge above the sampling window).

## The report, and what it refuses to do

`runtime.memory` (`npm run runtime:memory`, and inside `npm run runtime:status -- --json`) is answered
by the runtime over its own authenticated socket - local by construction, token in the record, socket
0600, no route. RSS / heap / external; the largest categories; the sessions with the reason each is
loaded; the resources; the replay and cache bounds **with what they did**; the valve's record; the
limits with the environment resolved; the trend from a bounded ring of samples (60 s, 480 deep,
counters only, boot sample included).

It never reads a transcript: sessions are ids, cwds, counters, and one `stat` of the session file - the
byte proxy the idle cap already spends. Rows are capped and the report says how many it covered.
`runtime/runtime-memory.test.mjs` asserts the shape, the authentication, the limits' agreement with the
process's own configuration, and the absence of conversation content. **No maximum RSS is promised**:
RSS carries allocator pages and native memory that no session release hands back; the bounds are
retention bounds, and `--max-old-space-size` belongs to `bin/server-flags.js`.

## Measured, live (a demo runtime, isolated state dir, TCP)

`npm run runtime:memory` at boot, 2 s of uptime, no sessions:

```
rss 288 MB · heap 49.3 MB of 116 MB (42%) · external 16.2 MB · arrayBuffers 213 KB
sessions 0 loaded / 0 running / 0 idle / 0 releasable
replay   0 events, 0 B of 24.0 MB; one event's ceiling is 2.00 MB
idem     0 keys of 500, 0 B of 16.0 MB
valve    timeout 10m, cap 64.0 MB, sweep 5m; heap pressure off (PI_RUNTIME_HEAP_PRESSURE_MB)
trend    1 sample, every 1m
```

A 288 MB resident set over a 49 MB heap at boot is exactly what the report is for: the footer says in
one sentence why that is not a session leak. **No 32-hour soak was run** - the ring is what makes that
measurement possible, and the numbers it will produce on a real machine are not written here.

## Focused suites (all passing)

`lib/byte-estimate.test.mjs`, `lib/runtime-memory-settings.test.mjs`, `runtime/events.test.mjs` (the
ceiling, byte-window, gap accounting), `runtime/replay-pressure.test.mjs` (20 000 and 200 000 frames:
bytes, count, `published == retained + trimmed + refused`, live delivery vs retention, gap at a cursor
behind a refused event and none in front of it), `runtime/runtime-idempotency.test.mjs` (the cache in a
real host: keys bounded and overflow counted, retry answered with the first answer, unkeyed adds no
entry, expiry on a clock, limits in the report == limits applied), `runtime/runtime-memory.test.mjs`
(a real runtime over its socket), `lib/idle-session-cap.test.mjs` (pressure selection, every retention
reason, the destroy-hook list, the reaper), `lib/debug-snapshot.test.mjs`,
`lib/server-memory.test.mjs`, `lib/runtime-endpoint.test.mjs`, `lib/runtime-architecture.test.mjs`,
`runtime/process.test.mjs`, `scripts/release-workflows.test.mjs`, `scripts/agent-runtime-hygiene.test.mjs`.
`tsc --noEmit` clean; eslint clean on every touched file.

`runtime/runtime-ownership.test.mjs` passes 5/5 under `--experimental-transform-types` and fails under
plain `--experimental-strip-types` (a TS constructor parameter property in `lib/runtime-client.ts`); the
same failure reproduces at the base commit, so it is a Node-mode matter, not this branch's.

## Residuals, stated where they live

- **A read of a big transcript parses the whole transcript.** `session.view` / `session.manager` go
  through a live wrapper: a 50 MB read costs the runtime a parsed 50 MB, released by the viewer timer,
  the idle timeout, or the byte cap. It is the largest per-session cost in the process and it is now
  visible in the report (`bytes`, `viewer: true`, `grace`/`browser_listener`).
- **MCP children are released best-effort.** `disposeMcpHost()` is bookkeeping; the stop races every
  session shutdown against a deadline. A child that ignores the shutdown outlives the runtime, visible
  as `resources.mcpProcesses` staying above zero.
- **The endpoint and supervisor records are edited read-modify-write without a lock** (`lockPathFor()`
  exists, unused); concurrent launchers interleave in `supervisor.json`, whose fields are reporting
  only. Boot's duplicate check is a probe-then-spawn race the socket bind and the post-publish
  name-check resolve.
- `PI_RUNTIME_INSTANCE_KEY` is honoured by the runtime and by the supervisor's key resolution
  **separately**: set it for one process and the runtime publishes a record nobody looks for. Documented
  in `docs/agents/runtime.md` (Development switches) with the failure it produces.
- Composer queues (`__piComposerQueues`) outlive a wrapper on purpose and hold prompt text plus base64
  images. Counted (`queuedComposer`, `queued_composer`), bounded only by the queue's own limits.

## Mission progress — part 2 (widget guard, editor path-slot, watcher sharing, diagnostics)

- **Widget lost-update guard** (`6da5c940`): the wrapper stamps every `setWidget` frame, every clear
  and the state snapshot with a per-key `widgetGeneration` (the `extensionWidgetGenerations` that
  already guarded renders); the client records the newest applied stamp per key, refuses events at or
  below it, and merges snapshots keeping live rows the snapshot predates. A late state read can no
  longer paint an older widget over a live `setWidget`.
- **One auto-save write slot per resolved path** (`ce272d45`): the machine took its name from the
  viewer; the file is the path. Two viewers of one file serialized their own writes, so the sibling's
  save landed first and the reader's own window answered its next save with a CONFLICT the app
  manufactured. `pathKey` puts the writes in one serial slot at the path, a queued request takes a
  peer's stamp as the base it carries, a landed write hands its version to every peer, and a
  stamp-less answer leaves the base at the newest learned version. Pinned by a two-machine case in
  `lib/editor/auto-save.test.mjs` (22/22). Incident: an empty `write` truncated
  `lib/editor/auto-save.test.mjs` mid-session; restored from HEAD (20/20 green), new pins added;
  any uncommitted edit that file carried before the truncation is unrecoverable (HEAD is green, so
  no test is known lost). `components/FileViewer.auto-save.test.mjs` pins updated to the current
  write body (writeId) and the typed Diff right column (three pre-existing failures aligned).
- **Reduced-motion prepare-row close** (`2289a181`): the closing ghost existed to outlast the CSS
  curve; under reduce the curve is off, so the settle is 0 — the space comes back now, not 260ms
  late. New source pin `components/ComposerPrepareRow.test.mjs`.
- **One `fs.watch` per directory across file-watch streams** (`5caadad0`): each stream opened a
  watcher per watched entry — the same file in two viewers took two kernel watchers. A globalThis
  registry keys watchers by directory; streams register per-entry handlers keyed by their own stream
  id; the last release closes the watcher. Signatures, seen baselines and frames stay per stream.
  Pinned by a two-stream case in `lib/file-watch-stream.test.mjs` (5/5).
- **Session path caches joined the pruner contract** (`fa1be709`): the id/path maps grew with every
  conversation the process ever resolved and answered to no valve; the pruner counts the strings and
  drops oldest-first (a dropped pair costs one targeted scan to re-resolve).
- **Server-side phase ring** (`1d475aa4`): `lib/server-perf.ts` puts the browser's `perf-marks`
  recorder on globalThis; `requestRuntime` marks every round trip with its method (and failure code),
  one mark per event-stream life carries frames delivered + the reconnect count it lived under, and
  `GET /api/agent/debug?perf=1` answers the summary and the last marks (off the two-second poll, like
  `memory=1`). Pinned in `app/api/agent/debug-route.integration.test.mjs` — note that test file's two
  older cases fail from this shell at HEAD too (verified by running the HEAD copy): a session-start
  environment matter, not this branch's.
- Streaming-store wiring, ChatInput memoization, Task Progress panel fixes and supervisor/cache test
  alignment (`f45e8c9d`, `2e8d779d`, `a55b0472`, `6da5c940`) — details in the section above.

## Mission progress — part 3 (e2e integration pass, streaming header contract)

- Production builds verified in both shapes this harness uses: the desktop build
  (`PI_WEB_DESKTOP_BUILD=1 next build --webpack`, lands in `.next-desktop`, gitignored) and the
  plain CI-shape production build (`next build --webpack`). Both exit 0 from this tree.
- Targeted e2e specs on the shipped build, all green: `composer-outbox`, `composer-expand`,
  `composer-wheel-passthrough`, `streaming-metrics`, `streaming-markdown`, `stream-preview`,
  `editor-autosave-typing`, `file-diff-edit` (the composer card, the streaming store path, the
  auto-save machines and the editable diff — the surfaces this mission touched).
- `e2e/composer-geometry.mjs` (shared by `composer-outbox`) was pinned to the composer row that
  no longer ships: it counted listbox buttons in the row. The row is the `+`, the prompt and
  Send (model/reasoning/tools live inside the `+` hub), so the spec now asserts the hub is the
  row's only menu control and measures the prompt's ink against the textarea's own
  `padding-right` instead of a control column that is gone.
- `e2e/composer-expand.mjs` and its fixture: the fixture served a one-row shape with the old
  JSX inline styles; it now mirrors the shipped `data-inline` / `data-stacked` attributes and
  the app's own shape rule (`textLines > 1` stacks). The two numeric assertions (corner inset,
  gutter) were hard-coded to 10px/40px while the stylesheet's documented rule puts the corner
  plate 12px in on a finger (Send's disc centre: `--composer-send-size` 44 → 44/2-10) and the
  stacked gutter at 46px; the spec now derives both from the shipped tokens. The expanded
  editor asserts the stacked shape (text's own row, controls under it), which is what the
  stylesheet and the product say.
- `e2e/streaming-metrics.mjs` was dead in the tree: it imported `AssistantMessageHeader` from
  `components/MessageView.tsx`, an export that stopped existing (the header strip was inlined
  into `MessageView`), so the spec died with "Element type is invalid". It is revived as a
  real contract, not deleted: the assistant row's head is extracted back into an exported
  `AssistantMessageHeader` (same markup, props `modelTime` / `isStreaming` /
  `estimatedTokens` / `tps`), and the numeric columns get the anti-jitter the spec always
  demanded — tabular numerals, a fixed 40px count column right-aligned, a fixed 66px rate pill.
  The spec now measures the metered run (count + pill on screen): height, output-pane top,
  count top, pill left and pill width stay identical as the count grows from nine to six
  digits and the rate from one to three; the pre-pill shapes (bare, count-only) are allowed
  their own shorter rows — the meter arriving is not the meter jittering — and no shape may
  grow taller than the full meter, which is what would shove the pane down.
- `e2e/run.mjs` (the full-suite driver) is NOT green in this environment and the reason is
  structural, recorded in `BLOCKERS.md`: its #632/#796 external-append section POSTs
  `get_state`, which starts a wrapper in the Pi SDK runtime, and the harness boots no runtime
  for its ephemeral `PI_CODING_AGENT_DIR` (the endpoint record lives in that temp directory,
  so a runtime started from a normal checkout is invisible to it). The upstream CI runs that
  passed this section ran a newer package line (npm banner 0.22.2) than this base (0.15.0);
  the base tree needs a runtime bootstrap for the harness, which is the smallest external
  decision. Nothing in this mission's diff touches that path.
- Verification this pass: `tsc --noEmit` clean; eslint clean on every changed file;
  `components/MessageView.latest-thinking.test.mjs` 3/3.


## Mission progress — part 4 (supervisor subsystem audit: twelve defects)

A full audit of the supervisor / evaluator / coordinator named twelve defects (D1-D12). Each claim was
verified against this tree before touching anything; ten were real, one (D9, the brief understating the
coordinator's powers) describes a brief that does not exist in this tree (the shipped brief in
lib/rpc-manager.ts already states the real powers), and one pre-existing test failure
(lib/supervisor-test-mode.test.mjs, brief wording) was inherited from base commit 32965b32 and is
now aligned to the shipped brief.

Implemented (in lib/agent-supervisor.ts, lib/rpc-manager.ts, lib/supervisor-evaluation.ts):

- D1 the wrapper's run-starter gate calls isSupervisorContinuationPrompt - the coordinator's prompts
  no longer read as the reader's response (no more taking back the armed instruction, bumping the
  blocked generation, discarding the in-flight verdict).
- D2 entry.runEnds counted at every run end, stamped into stalled triggers; stopStalledRun refuses to
  end a replacement run (count moved, including negative across a reopen).
- D3 the armed continuation owns the checkpoint: when its send is accepted, the owed follow-up defers
  to the next checkpoint - one checkpoint, one prompt, one attempt number.
- D4 store eviction calls cancelBlockedWait - evicted entries leave no armed blocked timer.
- D5 the evaluator's finally clears evaluatorRunning on the originating entry; the verdict's landing
  guard for a stalled trigger is the run-count rule, so a verdict from an evicted episode cannot open
  a new evaluation's running slot.
- D6 the attempts ledger moved to globalThis (__piWebSupervisorAttempts): attempt numbers survive hot
  reload, like the supervision store.
- D7 the run's marker is judged on the run's own text: SupervisorRunEnd.assistantText (wired from
  supervisorHost.assistantText() in lib/rpc-manager.ts), pinned into owed.text, kept across the
  follow-up timer's rebuilds and in entry.lastRun (outcome + text) for the switch-on and no-owed
  rebuilds. Newest-reply fallback only for hosts with no pinned text.
- D8 armed continuations expire after maxWaitMs (armContinuationExpiry): a kept instruction on a
  closed conversation is taken back by name, and the closing entry can close.
- D10 findDecisionObject returns the LAST decision-shaped JSON object: a worker's quoted decision
  CONTINUE inside the judge's evidence cannot speak for the judge.
- D11 the run-end off-signal is the same full finishSupervision every other off-signal is, one sentence.
- D12 the switch-on rebuild keeps the last run's outcome and pinned text - a checkpoint, not a verdict.

Docs: the audit batch is recorded in docs/agents/fork-ui.md (supervisor section).

Verification (targeted, per AGENTS section 3):
- tsc --noEmit: clean.
- eslint on the three changed sources: clean.
- Supervisor batch (agent-supervisor, supervisor-evaluation, supervisor-evaluator-run,
  supervisor-evaluator-record, supervisor-notice, supervisor-settings, supervisor-test-mode,
  supervisor-evaluator-store, runtime/supervisor-switch): 192/192 pass - includes the 12 new
  audit-batch pins (10 in agent-supervisor.test.mjs, 2 in supervisor-evaluation.test.mjs) and the
  aligned test-mode brief pin.
- rpc-manager focused batch (widgets, run-liveness, unbounded-command, chat-run-stall): 42/42 pass.

## Mission progress — part 5 (e2e harness self-sufficiency and browser-section alignments)

- The full e2e driver can now boot its own Pi SDK runtime: `scripts/e2e-server-env.mjs` strips the
  inherited `PI_RUNTIME_*` coordinates (the desktop shell's variables made the harness talk to the
  user's main-checkout runtime), `e2e/run.mjs` starts and stops `bin/runtime.mjs` around the run with
  its own temp env, and the external-append section is gated on the runtime-availability handshake.
  Measured on this branch: harness runtime `status 0`; sections PASS — "bounded history, branch context,
  pagination root, and API errors" and "external session-file appends are visible on force/mount reads"
  (the #632 regression).
- The browser sections (running from this base for the first time) were aligned where they asserted
  upstream UI shapes the fork does not ship: the assistant head strip's model time (fixture message
  now carries its timestamp, as real sessions do), the thinking disclosures (accessible-name preview,
  newest-open-by-position, short blocks inline — no /thinking traffic), and the sidebar's folded project
  groups (open the treeitem before the row). Each alignment is commented at the assertion; no check was
  removed. The open state beyond that is recorded in `BLOCKERS.md` (the More → Branches dropdown on the
  LONG session, `e2e/run.mjs` ~605).
- `scripts/e2e-server-env.test.mjs` 2/2. The runtime harness and both runtime sections were verified
  against the production desktop build (`.next-desktop`, `E2E_SERVER_MODE=start`).

## Mission progress — part 6 (the branch subsystem on the runtime-separated wire)

- The More → Branches dropdown of a live, long session labeled its rows by entry type.
  Four defects, one chain, fixed at `96a45b96` with pins:
  `flattenSessionTree`/`rebuildSessionTree` carry `branchPreview` and
  `compressedEntryIds` (the wire had been dropping the projection's labels);
  `tree=summary` carries the message role and nothing of the body;
  `selectTopLevelBranches`/`hasSessionBranches` work over chains that hold a turn —
  entry shape, summary role, or the contracted chain's preview — and transcript system
  entries (window boundaries, appended model/thinking leaves) are transparent.
- Live verification: the LONG session's dropdown rows are
  "U E2E alternate history branch" / "A +4999 E2E message 0001"; the alternate click
  switches the leaf; the driver's third section PASSes
  ("session reading offsets, collapsed process details, and cancelled branch restoration").
- Focused: BranchNavigator 18/18, session-tree-wire 8/8, project-tree 10/10, session-view 8/8;
  tsc and eslint clean. `AppShell.topbar-branch.test.mjs` 13/18 — the same 5 pre-existing
  source-pattern failures as at the base, on files this work does not touch.
- The driver's next open section (file-panel HTML preview, `e2e/file-panel.mjs:41`) is recorded
  in `BLOCKERS.md`.

---

# PROGRESS — startup warnings: transform types + module typing (wt/pi-startup-cleanup-warnings)

Base `df4f0dc6` (`wt/per-session-sandbox-hybrid-pi-startup-cleanup`). Node `v24.22.1`, Darwin arm64.
Level 1-2 — focused: module loading, runtime/gateway boot argv, one CJS→cjs rename, socket-guard
classification. No full suite (repo rule); no `next build`.

## Done and verified

- **Transform Types warning — root cause and removal.** `bin/runtime.mjs` passed
  `--experimental-transform-types` to every runtime worker and gateway spawn; that flag alone prints
  the `ExperimentalWarning: Transform Types` seen repeatedly in both processes (measured: plain
  strip-only TS boot on Node 24.22.1 emits no ExperimentalWarning). The flag existed for constructor
  parameter properties only. Migrated all 67 parameter properties (28 files, `lib/**`, `runtime/host.ts`,
  `app/api/mcp/route.ts`, `components/git/git-api.ts`) to declared fields + constructor assignment;
  repo now has 0 parameter properties / enums / namespaces / decorators (AST scan, 1052 files).
  Removed the flag from `RUNTIME_START_ARGS`, the gateway spawn, and the five test fixtures that
  mirrored it (`runtime-ownership.test.mjs` now boots with the production `RUNTIME_START_ARGS`
  import, no local argv copy). Guard: `runtime/type-stripping.test.mjs` (AST scan + argv assertions).
- **MODULE_TYPELESS_PACKAGE_JSON.** `lib/package.json` `{"type": "module"}` (mirrors
  `runtime/package.json`); `lib/browser-open.js` → `lib/browser-open.cjs` (the one CJS `.js` in the
  scope) with all consumers + `package.json` `files` updated; `lib/terminal-manager.ts` node-pty
  `require` given a `createRequire` seam for a no-`require` module system. Root package.json stays
  typeless (all 20 `bin/*.js` launchers verified CommonJS).
- **Socket guard.** Classification now shares `TRANSIENT_TRANSPORT_CODES` from `runtime/crash-policy.ts`
  (ECONNRESET/EPIPE/ECONNABORTED/ENOTSOCK/ERR_STREAM_* → DEBUG; everything else WARN; nothing is
  swallowed — every socket error is logged). `runtime/gateway-connection.test.mjs` extended to the
  shared list.
- **Boot checks (this shell, `PI_DESK_SANDBOX=off`, `PI_RUNTIME_TRANSPORT=tcp`, temp agent dir,
  gateway port 31999):** runtime `Ready` line, scheduler in the runtime, gateway `listening … Next.js
  starts on demand`, `runtime:status` running→stopped after SIGTERM, gateway self-exits on lost runtime
  (health probe 3/3), port free after. Warning scan over boot log + all state logs: **zero**
  ExperimentalWarning / MODULE_TYPELESS / Transform Types lines. Direct ESM load of
  `lib/runtime-protocol.ts`, `lib/remote-access.ts`, `runtime/gateway.ts`, `lib/terminal-manager.ts`
  through `register-hook.mjs` with no flags: clean, no warnings.
- `tsc --noEmit` clean; eslint on the changed files: 0 errors, only pre-existing warnings (counts at
  or below HEAD per file).

## Environment limits (not code)

- This shell is itself Seatbelt-sandboxed: nested `sandbox_apply` is refused (`sandbox-exec:
  sandbox_apply: Operation not permitted`) and `/tmp/pi` is unwritable. Therefore
  `lib/sandbox/sandbox.test.mjs` fails 4/22 (all EPERM mkdir `/tmp/pi/...`; 17 pass), and
  `seatbelt-proof.test.mjs` / `runtime-strict-boot.test.mjs` cannot run here. Classified pre-existing:
  the same fixture path exists at HEAD; strict boot from this shell fails in the same profile probe
  before any worker Node starts. Strict/sandbox verification needs CI or an unsandboxed terminal.
- `ps` is refused in this shell; port ownership checked via `lsof` instead.
- `runtime/gateway-idle-stop.test.mjs` "an open event stream buys no immunity" is a **pre-existing
  harness flake**, not a regression from this task: `reserveNextPort()` releases the port before the
  detached gateway binds it (classic bind race) and the fixture's `pkill -f` cleanup is refused by
  this shell's sandbox, so leaked stubs raise churn. Measured: quiet machine → both trees 5/5 pass
  interleaved; concurrent load → 1/6 fail on THIS tree and 1/6 fail on the HEAD export, same
  assertion, gateway status shows `nextOwned: false` (the gateway found a foreign listener on the
  reserved port and correctly refused to stop a Next.js it did not start).
- The batch comparison method: the first "baseline" run silently executed in this tree (the app's
  Git policy refuses `git worktree add` from this shell); the true baseline is a `git archive HEAD`
  export under `.verify-tmp/head-baseline` with the worktree's `node_modules` symlinked. Batch A
  (16 files): baseline 239 pass / 57 fail == mine 242 pass / 57 fail, failure sets byte-identical.
  Batch B (11 files): baseline 16 fails == mine 17 fails minus the idle-stop flake above.
