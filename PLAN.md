# PLAN — merged: `wt/dt1-left-right-independent` into `test-merge/test-merge-pi-desk-main`

Target `10d2a3a9` (`test-merge/test-merge-pi-desk-main`); source `wt/dt1-left-right-independent`
at `ce496cff`; the two share **two** merge bases, `eabe911f` and `e7ec0568`, so git merged against
their recursive ancestor. Scope: the incoming's two feature commits — `5cc70424` (the right panel
becomes its own workspace: `lib/panel-workspace.ts`, `hooks/usePanelWorkspace.ts`, `panelCwd`,
the header measured by `ResizeObserver`) and `ce496cff` (that folder survives a reload through
`/api/cwd/validate`, word wrap and scroll ride the record, a squeezed header keeps its controls,
"Load earlier messages" is re-asked after a page lands). Everything the target built since stays:
the file editor's save and version stamp, `Open File` on the web, the per-document editor menus,
the app grammars and the two colouring engines, the Markdown layer, the kept-mounted Git view and
file list, the panel-body kind gates. Net against the target: 24 files, `+1 271 / -474`.
Level 1 — Routine, per `docs/merge-verification.md`. Node `v24.22.1`.

## Acceptance criteria

1. **The panel's independence arrives whole.** Status: **verified** — `lib/panel-workspace.test.mjs`
   (the record's parser, caps, active-tab rule), `components/AppShell.chat-workspace.test.mjs`,
   `components/AppShell-session-reset.test.mjs`, `components/panel-keepalive.test.mjs`,
   `components/git/panel-reports-2.test.mjs`, `components/FileTreeResizer.test.mjs`,
   `components/ChatWindow.scroll-anchor.test.mjs` all pass on the merged tree.
2. **The target's newer work survives it.** Status: **verified** — the browser's `Open File` sheet
   (`lib/browser-file-open`, enabled on the panel's own menu), `components/AppShell.untitled-save`,
   `components/FileViewer.header`, `components/FileViewer.auto-save`, `components/FileViewer.state`
   and `components/AppShell.panel-body-kinds` / `AppShell.right-panel-row` pass; `tsc --noEmit` is
   clean over the reworked `useDesktopWorkspaceTabs`.
3. **Every conflict is resolved with both sides' behaviour, not one side's.** Status: **verified** —
   two conflicted files, one hunk each; the panel-owned menu keeps the web row the target built, and
   the browser specs that draw that menu (`e2e/popover-menu-layer.mjs`, `e2e/mobile-panel-expand.mjs`)
   pass in real Chromium on the built app.
4. **No new red test on the merged tree.** Status: **verified** — the focused suite (78 files,
   515 tests) is 514 pass / 1 fail, and that failure is measured red at the target baseline
   `10d2a3a9` in its own worktree; `e2e/git-panel.mjs` is measured red at the same baseline.

---

# PLAN — merged: `wt/hp2-open-file-header` into `test-merge/test-merge-pi-desk-main`

Target `a8b6ca6f`; source `wt/hp2-open-file-header` at `83f72d3e`; the two met at
`3530c3d0`. Scope: the incoming branch's two commits — `309782c9` (the file editor: the
auto-save false conflict, the temporary-file Save As that emptied the editor, `Open File`
on the web, per-document Monaco view state and model identity, the compact header, the
language and indentation menus, wrapped-line indentation) and `83f72d3e` (its progress
note). Everything the target built since the merge base stays: the app's own grammars and
the two colouring engines, the Markdown All in One layer with its bottom-up-selection fix,
the kept-mounted Git view and file list, the panel-body kind gates.

## Acceptance criteria

1. **The incoming's editor work arrives whole.** Status: **verified** — the focused suites
   on the merged tree: 40 files, 841 tests, 830 pass, 0 fail, 11 skipped (platform
   gates). They include the incoming's own `lib/file-version-stamp`, `lib/file-self-writes`,
   `lib/editor/view-state`, `lib/editor/document-settings`, `lib/browser-file-open`,
   `components/AppShell.untitled-save`, `components/FileViewer.header`.
2. **The target's colouring and Markdown layers keep working against the reworked
   `CodeEditor`/`FileViewer`.** Status: **verified in a browser** — `e2e/ayu-theme.mjs`,
   `e2e/markdown-commands.mjs`, `e2e/markdown-editor-ink.mjs` and the incoming's
   `e2e/editor-document.mjs` all pass on the merged tree.
3. **Every conflict is resolved with both sides' behaviour, not one side's.** Status:
   **verified** — seven conflicted files, all reviewed in the merged file; the two colour
   engines' imports, the app-grammar registration, the language menu, the model identity
   and the tightened language test all coexist. Evidence in `PROGRESS.md`.
4. **The incoming branch's own red line is not carried in.** Status: **verified and fixed** —
   `e2e/markdown-editor-ink.mjs` fails at `83f72d3e` and passes at `3530c3d0` and `a8b6ca6f`;
   the merge makes it green by making the check open the outline the way a reader does.
   Classification in `PROGRESS.md`, decision in `DECISIONS.md`.
5. **Typecheck, lint, the shared-menu rule, committed and pushed.** Status: **verified** —
   `tsc --noEmit` clean, `npm run lint` 0 errors (70 pre-existing warnings),
   `scripts/ui-menu-consistency.test.mjs` 3/3 for the incoming's new document menus.

## Deliberate scope, kept as the source recorded it

The twelve phases and their status are the source's own section below (`PLAN — the file
editor`); nothing was re-scoped. The desktop-only halves (the native Save panel, the Tauri
panels) stay unmeasurable in the web harness, as the source's `BLOCKERS.md` says.

## Journal layout

Both sides' newest-first sections are kept in file order, target's above the incoming's,
under a `---`. The incoming's one duplicated heading (the inherited
`wt/vsc-jb-compare-find-split` PLAN section, which the target also carries) is stated once,
as the inherited section the body under it belongs to.

---
# PLAN — Expose all Monaco editor settings (branch `wt/monaco-conf-expose`)

Base: `a8b6ca6ff101a07db31717bd7f1f9f75ccf69e06` ("merge: a toolbar list command keeps a bottom-up
selection, into test-merge/test-merge-pi-desk-main"), 2026-11-30 00:40:43 +0700. Worktree
`wt-monaco-conf-expose`; `npm ci` run here (node_modules was absent). Monaco installed: **0.52.2**.

## Scope

One new top-level Settings section, **Editor**, that carries every user-configurable Monaco option
plus a VS Code-style Keyboard Shortcuts editor as a subsection *inside* Editor. Nothing else gains a
top-level entry.

## What exists today (inspected)

- One Monaco instance factory: `components/CodeEditor.tsx` (`loadMonaco()` → `editor.api` +
  `editor.all` + one language tokenizer; `monaco.editor.create` at line 737 with ~35 hard-coded
  options; `updateOptions` only for `readOnly`/`wordWrap`). No other `editor.create` / diff editor
  in the app (`components/FileViewer.tsx` is the only caller of `CodeEditor`).
- Settings architecture: `lib/settings-navigation.ts` (`SETTINGS_SECTION_VALUES`, last-section and
  last-selection persistence in `pi-web:settings-navigation`), `components/SettingsPanel.tsx`
  (`SETTINGS_SECTION_ITEMS`, tabs + phone home + `sectionHost`), `components/SettingsUi.tsx`
  (`ConfigSplitView`/`ConfigSidebar`/`ConfigSidebarItem`/`ConfigDetailStack`/`ConfigSwitch`/
  `ConfigNotice`/…), `components/AppSelect.tsx` (the app's select; raw `<select>` is banned),
  persistence in `lib/app-prefs.ts` (localStorage), the JSON-record pattern of
  `lib/editor/markdown/config.ts` (validate-and-merge + a `window` change event + the cross-tab
  `storage` event).
- Keybindings today: `lib/editor/markdown/keybindings.ts` (`"cmd+shift+7"` → Monaco number, chord
  labels per platform), `lib/editor/markdown/bridge.ts:registerMarkdownCommands` (per-editor
  `addAction`), `components/CodeEditor.tsx` (`addCommand` for ⌘S / ⌘F), `hooks/useKeyboardShortcuts.ts`
  for app-level chords (⌘, ⌘N ⌘⇧F Esc).

## The real APIs in the installed Monaco (checked against 0.52.2, not from memory)

- `IEditorOptions` (editor.api.d.ts:3105) = 148 properties, nested groups: `scrollbar`, `minimap`,
  `find`, `stickyScroll`, `suggest` (40), `quickSuggestions`, `parameterHints`, `hover`, `comments`,
  `guides`, `unicodeHighlight`, `bracketPairColorization`, `inlineSuggest`, `inlayHints`, `lightbulb`,
  `dropIntoEditor`, `pasteAs`, `padding`, `smartSelect`, `gotoLocation`.
  `IStandaloneEditorConstructionOptions` adds `model/value/language/theme/ariaContainerElement/…`;
  `IGlobalEditorOptions` adds `tabSize`, `insertSpaces`, `detectIndentation`, `trimAutoWhitespace`,
  `largeFileOptimizations`, `wordBasedSuggestions*`, `stablePeek`, `maxTokenizationLineLength`.
- Keybinding surface: `monaco.editor.addKeybindingRule(s)` → `IKeybindingRule {keybinding, command,
  commandArgs, when}` returning `IDisposable`. The standalone service registers dynamic rules at
  **weight 1000** (`standaloneServices.js:317`), so they win over built-in bindings and can unbind
  one with `command: null`. `editor.addCommand` / `editor.addAction` are per editor;
  `editor.getSupportedActions()` → `IEditorAction {id,label,alias,metadata,isSupported(),run(args)}`.
- Consequence found in the source (`bridge.ts` documents it too): a per-editor `addAction` keybinding
  registers *below* a built-in, so user chords go through the global
  `addKeybindingRules` path, which is also the shape of VS Code's `keybindings.json`
  (`key`/`command`/`when`/`args`).

## Design

1. **Generated, version-exact key data** — `scripts/generate-monaco-keys.mjs` reads the installed
   package: the `KeyCode` enum from `monaco.d.ts`, the modifier bits and the
   `KeyCodeToStrMap`/`LABELS` from `esm/vs/base/common/keybindings.js`, the version from
   `package.json`, and the built-in default chords by scanning
   `esm/vs/editor/**` for `id: '…'` + `keybindings: [KeyMod.X | KeyCode.Y]`. Output:
   `lib/editor/settings/monaco-generated.ts` (keycodes, labels, modifier bits, default keybinding
   table). A test regenerates it and fails on drift, so the table cannot rot.
2. **Chord model** (`lib/editor/settings/keys.ts`) — `"alt+down"` ⇄ Monaco number, canonical order,
   per-platform display (`⌥↓` / `Alt+↓`), validation, `CtrlCmd` resolves per platform (⌘ on macOS,
   Ctrl elsewhere).
3. **Catalog** (`lib/editor/settings/catalog.ts`) — one row per exposed option: the VS Code setting
   id, the Monaco option path (`["minimap","enabled"]`), value type, control, range, Monaco default,
   Pi Desk default, section, i18n keys, and a `caveat` for options that need a language service.
   Sections: general, appearance, typography, indentation, formatting, cursor-scrolling,
   suggestions, navigation, folding, advanced.
4. **Store** (`lib/editor/settings/store.ts`) — one localStorage record per layer, validated on read
   (the `mergeMarkdownSettings` pattern): defaults → global → language (`"[typescript]"`) → file.
   Every write dispatches `pi-web:editor-settings-changed`; the cross-tab `storage` event covers a
   second window; the desktop and the web share the same code path (WebView localStorage), and the
   desktop mirror of the theme's `set_ui_theme` is not copied here (the editor's state belongs to the
   device that edits it, like the Markdown switches).
5. **Effective values + indentation** (`resolveEditorOptions(monaco, {languageId, filePath, props})`)
   — merges the layers, then converts to the nested Monaco object; `detectIndentation` is forced off
   for a scope whose `tabSize`/`insertSpaces` the user set explicitly (VS Code's own rule), and the
   UI says so on that row.
6. **Apply** (`lib/editor/settings/apply.ts`) — one `updateOptions` per change (no editor
   recreation; the catalog records the one option that needs one), applied to *every* live editor
   through `monaco.editor.getEditors()`, so a tab mounted later reads the same store at create time.
7. **Keybinding engine** (`lib/editor/settings/keybindings.ts` + `apply.ts`) — entries
   `{key, command, when?, args?, source}`; rules registered once per page with
   `monaco.editor.addKeybindingRules`, disposed and rebuilt on every change; unbind with
   `command: null`; conflicts computed against user entries, Monaco's built-in defaults, and the
   app-level chords; Pi Desk commands (the `pi.markdown.*` list, the app's save/find) are listed as a
   separate source; VS Code `keybindings.json` import/export in the JSON pane.
8. **UI** — `components/EditorSettings.tsx` (the section: subsection rail + rows + search + reset),
   `components/EditorKeybindings.tsx` (the shortcut table and its record editor),
   `components/EditorSettingsJson.tsx` (the JSON views). Section id `editor`, one tab in
   `SETTINGS_SECTION_ITEMS`, one phone-home row, one `sectionHost`.

## Acceptance criteria — all verified

1. **Settings nav shows `Editor` exactly once; Keyboard Shortcuts is a subsection inside it; every
   Monaco option lives there. — verified.** `lib/settings-navigation.ts` carries one `editor`
   section; `components/SettingsPanel.tsx` one item, one phone-home row, one `sectionHost`; the
   keyboard and the JSON are pages of `EditorSettings`. 8 structural checks in
   `components/EditorSettings.section.test.mjs`. Coverage over the option set: 249 rows plus
   `EDITOR_OPTION_EXCLUSIONS` = the 283 documented options, both directions checked by
   `monaco-source.test.mjs`.
2. **Changing a setting changes real Monaco behaviour — verified in a browser, not from a mock.**
   `e2e/editor-settings.mjs` (42 checks) measures the rendered font size, the painted minimap's
   width, the rendered line count under word wrap, the model's tabSize/insertSpaces under each
   layer, the resolver's chord words on a Linux and a Mac page, a bound chord and its unbind, and a
   reload. Added to `npm run test:e2e`.
3. **Settings persist across a reload, apply to every live editor at once, and to editors created
   later. — verified.** The reload check and the two paths (a record seeded before the editor is
   created, and a change to an open editor) are separate passes in the same file; the live-editor
   fan-out is measured with two editors open, and in `apply.test.mjs`/`store.test.mjs`.
4. **Precedence files → language → global → Pi Desk default, with the effective value shown and
   per-scope reset. — verified.** Measured in the browser (a language layer beats Global, a files
   layer beats the language layer, a Markdown buffer takes the Global value) and in `store.test.mjs`;
   the indentation rule (including the model write, the model-service answer, and the hand-back) is
   pinned in `apply.test.mjs`.
5. **Keybindings: assign, change, remove, `when`, `args`, conflicts, defaults, platform display.
   — verified.** 9 tests in `keybindings.test.mjs`, 6 in `keys.test.mjs`, and the browser's resolver
   probe on two platforms.
6. **Typecheck, lint, the fork's guards, i18n parity, the editor e2e files stay green; the Markdown
   layer, find, save, ⌘S/⌘F are untouched. — verified** (i18n usage/registry 5 pass; Markdown bridge
   14 pass; `tsc --noEmit` exit 0; the full `npm test` + `npm run lint` result is recorded in
   `PROGRESS.md`).
7. **Committed and pushed to `origin wt/monaco-conf-expose`. — see `PROGRESS.md` for the commit and
   the remote ref.**

## Order of work

generated key data → chord model → catalog + defaults → store + resolver → apply + keybinding engine
→ unit tests → UI + i18n + CSS → CodeEditor wiring → e2e → full verification → commit/push.

---

# Inherited plan (previous task, superseded)

# PLAN — merged: `wt/fix-md-list` into `test-merge/test-merge-pi-desk-main`
Target `test-merge/test-merge-pi-desk-main` at `eabe911f` ("merge: the file panel's two colouring
engines, fixed, into test-merge/test-merge-pi-desk-main"), source `wt/fix-md-list` at `e7ec0568`
("docs(markdown): a Selection is an orientation, so a list click keeps a bottom-up selection"). The two
met at `384ca2ef` ("merge: Markdown All in One, at parity with the reference, into
test-merge/test-merge-pi-desk-main"): **2 commits in, 4 out**, 5 files, 87 insertions, 6 deletions.

Scope: one reader-visible rule. Selecting a block **from the bottom up** and clicking the toolbar's
bulleted/numbered list left a bare caret where the selection was; top-down kept it. The fix is ten
lines in `components/CodeEditor.tsx`, the structural expectation that pins it in
`components/MarkdownEditorIntegration.test.mjs`, the rule in `docs/agents/fork-markdown-editing.md`,
and the branch's journal sections.

**Level 1 — Routine** (`docs/merge-verification.md`), as designated, and the shape says so: one code
file, one behaviour. `components/CodeEditor.tsx` is also the file the target's colouring merge
rewrote, and the two sides land in **disjoint regions** — the incoming hunk is the Markdown bridge's
`makeCursor` cursor factory (merged lines 691-708), the target's work is the language/tokenizer loader
(26-220) — so there was no hunk to arbitrate. No shared runtime, no session file, no persistence,
no dependency, no lockfile (`sha256 88a2e68b…42aeb` at the base, on both parents and on the merged
tree), no CSS, no security boundary, no `src-tauri`, no build file.

Acceptance: the toolbar's list command keeps a bottom-up selection in the real editor, the Markdown
layer and its callers stay green, typecheck and lint stay at the recorded counts, and the fork's
ownership/extraction guards stay green.

# PLAN — merged: `wt/hp1-cmp-highlight` into `test-merge/test-merge-pi-desk-main`
Target `test-merge/test-merge-pi-desk-main` at `384ca2ef` ("merge: Markdown All in One, at parity with
the reference, into test-merge/test-merge-pi-desk-main"), source `wt/hp1-cmp-highlight` at `80dd39b7`
("fix(viewer): a long file's Source view colours a window, not nothing"). The two met at `3530c3d0`
("docs(progress): the fast-forward merge of the stream readiness branch"): **3 commits in, 6 out**,
23 files, 1 739 insertions, 96 deletions.

Scope: bring the file panel's three colouring fixes into the target — the compare pair that the second
press never opened, the Edit panel's missing tokenizers, and the Source view's highlighting cliff —
on top of the target's Markdown All in One work (the layer, the parity gate, the toolbar, the ink), the
kept-mounted Git view and file list, the one diff layout, Find and Replace and workspace search.

**Level 1 — Routine** (`docs/merge-verification.md`), as designated, and the shape says so: 23 files
in one surface (the file panel and its two colouring engines), no shared runtime, no session
lifecycle, no persistence, no dependency, no lockfile move (`package.json` and `package-lock.json`
untouched), no security boundary, no build file, CSS additive. Two files are hot on both sides
(`components/CodeEditor.tsx`, `components/FileViewer.tsx`) and merged in disjoint regions, so their
behaviour was measured in the browser rather than inferred from a clean auto-merge.

## Acceptance criteria
1. **Clean merge, both sides intact.** `git merge-tree --write-tree` and `git merge --no-ff` report no
   conflict; `git diff --check` is clean. The overlap is six files — `app/native-theme.css`,
   `components/AppShell.tsx`, `docs/agents/files-and-access.md` and the three locale packs — each
   taking both sides in disjoint hunks. Status: verified.
2. **No target line dropped, no source line lost.** The staged merged delta equals the source's delta
   (23 / 1 739 / 96), and per file the merged diff's added and removed lines equal the source
   branch's diff line for line in all 23 files. Status: verified.
3. **The generated Monaco theme matches its merged inputs.** `node scripts/build-ayu-monokai.mjs`
   regenerates `lib/editor/ayu-monokai.ts` byte-identically on the merged tree (47 ui colours, 82
   token rules), so the incoming grammars and the target's ink roles paint from one palette and a
   scope with no role does not stop the build. Status: verified.
4. **The compare workflow opens the pair.** `components/AppShell.panel-body-kinds.test.mjs` asserts
   `compareWith` reaches the viewer's JSX, and `e2e/ayu-theme.mjs` measures the comparison tab in
   Chromium: the caption naming both files, the added/removed plates in Split, the `+`/`-` ink in
   Unified. Status: verified.
5. **The Edit panel colours what the Source view colours.** `lib/editor/app-grammars.test.mjs` (the
   grammars, the collector shapes, and every id in `lib/editor/language.ts` tokenized by Monaco or by
   the app), `app/api/files/language-route.test.mjs` (the read route's map),
   `components/code-editor-language-loading.test.mjs` plus the loader paths resolved on disk (all 36
   `basic-languages` specifiers, the five added ones included), and
   `e2e/ayu-theme.mjs` painting a JSON key, value and constant on Monaco's canvas. Status: verified.
6. **The Source view keeps its window honest.** `lib/source-highlight-window.test.mjs` (the measured
   number, the window, the plain rows numbered on, the empty/odd lengths) and
   `components/FileViewer.test.mjs` (the pane colours the window, says where colour stops, and leaves
   diff and preview their own view). Status: verified.
7. **The target's Markdown work still works on the merged editor.**
   `components/MarkdownEditorIntegration.test.mjs`, `lib/editor/markdown/*.test.mjs` and
   `lib/editor/markdown-headings.test.mjs` inside the 394, plus `e2e/markdown-commands.mjs` and
   `e2e/markdown-editor-ink.mjs` exit 0. Status: verified.
8. **Quality gates.** `npm run check:deps` exit 0; `tsc --noEmit` exit 0; `npm run lint` 0 errors,
   71 warnings (the recorded count, so none added), `check:branding` 2/2; the focused suites 394 tests
   / 0 fail. Status: verified.
9. **i18n is complete.** `files.sourceHighlightStops` exists in `en`, `zh-CN` and `zh-TW`;
   `lib/i18n/{registry,usage,format}.test.mjs` pass, so no key is missing and none is unused.
   Status: verified.

## Deliberate scope, kept as the source recorded it
- The window stays **4 000 lines with a strip that says where colour stops**; the cliff at 1 000 lines
  is not brought back and the limit is not raised past the measurement (109 ms at 1 000 lines, 195 at
  3 000, 418 at 6 000, before the DOM).
- `zig`, `nix`, `haskell`, `ocaml`, `latex` and `m` stay a **known gap** — the read view colours them,
  Monaco has nothing, so the Edit panel keeps them in the document's ink. Writing six more grammars is
  a feature of its own, not part of this merge.
- `plaintext` is the only id allowed no grammar; that is the rule the grammar test enforces.

## Journal layout
This section is prepended; every section below it is untouched. The previous merge's entry starts at
`PLAN.md:69`, `PROGRESS.md:117`, `DECISIONS.md:49`, `BLOCKERS.md:33`.
# PLAN — merged: `wt/fix-md-all-in-one` into `test-merge/test-merge-pi-desk-main`
Target `test-merge/test-merge-pi-desk-main` at `d9c8a6ad` ("merge don't auto reload git view and file
list"), source `wt/fix-md-all-in-one` at `ae3722c0` ("docs(markdown): the parity rules, the chords
measured in Monaco, and the E2E that checks them"). The two met at `3530c3d0` ("docs(progress): the
fast-forward merge of the stream readiness branch"): **3 commits in, 2 out**, 28 files, 8 130
insertions, 250 deletions — 5 726 of the insertions is the imported upstream scenario fixture, so the
behaviour itself is ~2 400 lines in nine files.
Scope: bring the Markdown All in One parity work into the target — the reference suite running in this
repo as a scored gate, and the list/table/TOC/slug/link behaviour it measured — on top of the target's
kept-mounted Git view and file list, the one diff layout, Find and Replace, workspace search, AI
Merge's refusals and the composer's `+` menu.
**Level 1 — Routine** (`docs/merge-verification.md`): one pure layer (`lib/editor/markdown`), its
harness, its tests, its docs, seven i18n strings and two npm scripts. No shared runtime, no session
lifecycle, no persistence, no dependency or lockfile move, no CSS, no security boundary.

## Acceptance criteria
1. **Clean merge, both sides intact.** `git merge-tree --write-tree` and `git merge --no-ff` reported
   no conflict; `git diff --check` is clean. The overlap is four journal files and the three locale
   files, and no code file is touched by both branches: the target's `files.refreshList` line and the
   incoming's nine `markdown.command.*` lines land in the same three files, in disjoint hunks.
   Status: verified.
2. **The parity gate scores on the merged tree.** `node scripts/markdown-compat-report.mjs`: 305
   upstream scenarios, **294 pass, 0 fail**, 2 scored as intentional differences, 11 not
   representable — the source's table reproduced line for line. Status: verified.
3. **The fork's editor architecture survives.** The pure layer stays Monaco-free (no `monaco`
   reference in `lib/editor/markdown/*.ts` outside `bridge.ts`/`keybindings.ts`), every command is
   one `applyResult`, the registration gates stand, and the upstream harness is read only by
   `scripts/markdown-compat-report.mjs` and `upstream/upstream-compat.test.mjs` — nothing in `app/`,
   `components/` or `hooks/` imports it, so the app bundle does not grow by a fixture.
   Status: verified.
4. **i18n is complete.** The 36 `markdown.command.*` keys the code asks for exist in `en`, `zh-CN`
   and `zh-TW`, with no key defined and unused, and `components/MarkdownEditorIntegration.test.mjs`
   (which asserts every title key has words) passes. Status: verified.
5. **Behaviour measured in the real editor, not only in the pure layer.**
   `node e2e/markdown-commands.mjs` passes on the merged tree — Tab renesting with renumbering,
   Shift+Tab, Cmd+Enter insert-below, the move-with-renumbering command, Backspace at a marker, and
   one keystroke undoing a split and its renumbering. Status: verified.
6. **Quality gates.** `tsc --noEmit` exit 0; `npm run lint` (0 errors); `npm run check:deps` exit 0;
   the markdown suites 510 tests / 0 fail / 11 skipped, and the callers-and-guards run 232 tests /
   0 fail. Status: verified.
7. **Nothing the target built since `3530c3d0` is reverted.** The kept-mounted panels, the read rule,
   the git snapshot wiring and their tests are untouched by the merge — the staged diff is exactly
   the source's 28-file delta, with no target line removed. Status: verified.

## Deliberate scope, kept as the source recorded it
- The rectangular table padding stays (scored as an intentional difference), as does the
  `zola` slugify mode and `toc.omittedFromToc` as **not representable** — printed by the report, so
  the parity number cannot hide them. They stay in `BLOCKERS.md` as limits, not open work.
- Move/copy-line commands ship **without a default chord**; the measured reason (Monaco registers an
  `addAction` keybinding under the built-in's weight, and `alt+up`/`alt+down` are the suggestion
  widget's own navigation) is in `DECISIONS.md` and asserted both ways by the E2E.

## Journal layout
The incoming branch appended its task sections at the **end** of `PLAN.md`, `PROGRESS.md`,
`DECISIONS.md` and `BLOCKERS.md`; this branch prepends. Nothing was dropped and nothing was
reshuffled. The incoming task's notes are: `PLAN.md:1094`, `PROGRESS.md:3328`,
`DECISIONS.md:2360` onward, `BLOCKERS.md:678` and `:696`.

# PLAN — merged: `wt/dont-auto-reload-filelist-gitview` into `test-merge/test-merge-pi-desk-main`

Target `test-merge/test-merge-pi-desk-main` at `3530c3d0`, source `wt/dont-auto-reload-filelist-gitview`
at `7359c22f` ("fix: the right sidebar's Git view and File list stay in memory between opens"). The
two met at `f1ce6d12` ("docs: define risk-based merge verification"): the target branch carries 47
commits the source never saw (AI Merge and the composer's `+` menu, split editor groups, the one diff
layout, workspace content search, the panel's one-request opening snapshot, the anchored repository
switcher), and the source carries one commit the target never saw.

Scope: keep the incoming rule — the right sidebar's Git view and file list stay in memory between
opens, and a read is a request, not a look — on top of the target's shape of the same files.

## Acceptance criteria

1. **Implemented.** Every conflict keeps both branches' behaviour. The kept-mounted views and the
   request-only read rule arrive together with the target's one-request snapshot, the AI Merge row,
   the anchored repository switcher, the split editors and the content search; no side was taken
   wholesale, and no conflict marker remains (`git diff --check` clean).
2. **Implemented.** The read rule is **one** rule after the merge: a hidden view starts no read and
   forgets nothing, and a view shown again re-reads nothing that its signature already answered.
   That includes the target's own panel-level reads — the opening snapshot and the watcher stream —
   which the incoming branch's context cannot reach, so they take `active` by name.
3. **Implemented.** The tree's two read rules compose: the incoming signature gate (a look is not a
   listing) and the target's bump rule (a refresh bump is a *forced* listing, a first show is a
   cached one that a forced read then converges).
4. **Implemented.** A finished run keeps its channel: `explorerRefreshKey` feeds `FileViewer`'s
   `gitRefreshKey` and nothing in the tree; the reader's own refresh button (`files.refreshList`) is
   the tree's way to ask for a read.
5. **In progress → verified.** `tsc --noEmit`, `npm run lint`, the focused tests for every file this
   merge touched, and the full unit suite classified against the tails both parents recorded.
   Evidence and the classification in `PROGRESS.md`.
6. **Pending.** The merge is committed with the message git prepared and pushed to
   `origin/test-merge/test-merge-pi-desk-main`.

## The seven conflicts, and what each became

| File | Both sides wanted | Resolution |
| --- | --- | --- |
| `AGENTS.md` | target: the `editors-and-search.md` topic line; source: the `files-and-access.md` line grown with the kept-mounted rule and its two files | both lines, in the target's order |
| `components/GitPanel.tsx` | target: `useGitInitialState`, the anchored switcher (`MENU_GAP`, `Anchored`), `onAiMerge`; source: `GitPanelActiveContext`, the `active` prop, the 0-width measure guard, the read-once repository list | union: both imports, both props (`… fullWidth = false, active = true, onAiMerge`), and the source's measure/repos guards kept next to the target's snapshot and menu code |
| `components/FileExplorer.tsx` | target: `prevRefreshKeysRef` / `prevStatusBumpRef` (a bump is forced, a mount is cached) and the removal-free listing; source: `panel-read-rule` signature gate, `active`, `FileExplorerHandle.refresh()` | the source's gate around the target's bump rule; `prevCwdRef` goes away because `panelReadFolderChanged` answers the same question |
| `components/AppShell.git-panel.test.mjs` | target: the tab-strip slice, the editor-groups step-aside block, `renderPanelGroupBody`; source: the keepalive's `hidden`/`active`/`key` and a `body` slice anchored on `{visibleProjectCwd ? (` | one test that reads the strip to the `<TabBar` **after** it, keeps the target's step-aside assertions, and adds the source's three keep-mounted assertions |
| `components/AppShell.chat-workspace.test.mjs` | target: the `+`-menu chat guard assertions (a chat gets no terminal, folder, or outside-file row); source: the mounted explorer column and `active` on the tree, and its `onNewTerminal` assertion | the source's column and `active` assertions; the `onNewTerminal` assertion becomes the target's `+`-menu guard, because the shell no longer offers a terminal row to a chat at all |
| `PLAN.md` / `PROGRESS.md` | both branches prepended their own task section to the same file | this section, then the source's section, then the target's whole history — nothing dropped |

## Decisions the merge had to make

- **The panel's own reads are above its own context.** `GitPanel` renders `GitPanelActiveContext`
  *around* its views, so the context answers for `BranchSidebar`, `LogPanel` and `CommitPanel` — and
  not for the panel itself. The source's commit closes the watcher stream while the view is hidden,
  and the target's panel reads its opening snapshot and that stream. So `useGitEvents` and
  `useGitInitialState` take `options.active`, defaulting to the context, and `GitPanel` hands them
  its prop. The hook is called unconditionally (`const contextActive = useGitActive()`), because
  `options.active ?? useGitActive()` is a conditional hook call and eslint says so.
- **The snapshot gets the signature rule too.** `useGitInitialState` records the signature it
  answered (repository · refresh bumps · `reload()`) so a panel that comes back on screen keeps the
  snapshot it read: the target's one-request opening read, obeying the source's rule.
- **The two FileExplorer rules stack, they do not compete.** The signature decides *whether* to
  list; the bump decides *how*: a bump is `force`, a first show paints from the 15-second directory
  cache and converges on a forced read in the same tick. The status read keeps the same split through
  its `fresh` parameter. Both effects list `refreshKey`/`treeRefreshKey` in their dependency arrays
  (the `refreshToken` string is those two joined) so `react-hooks/exhaustive-deps` sees the request
  the effect reads.
- **`useGitQuery` needed no decision** — it kept the target's `seed` (the snapshot answers once per
  target + command + parameters) and the source's signature and `active` gating, and both survive
  because they guard different things.

# PLAN — the right sidebar's Git view and file list stay in memory

Branch `wt/dont-auto-reload-filelist-gitview`, base `f1ce6d12` ("docs: define risk-based
merge verification"). Sections below are earlier tasks on this branch, kept as history.

The report, in the user's words: *"when i opened the right sidebar Git view or File list
once, don't automatically reload it, they should stay in memory. only when the right
sidebar is open and i switch to a session in a different project on the left sidebar, they
should automatically reload"*

What was happening:

- The Git view was mounted on `visibleProjectCwd && rightPanelOpen`. Closing the right
  sidebar unmounted it, so every open re-read the repository (branches, remotes, merge /
  rebase / cherry-pick state, conflicts, the repository list, the 200-commit graph page).
- The file list was mounted on `workbenchCwd && fileTreeShown`, so its toggle unmounted the
  tree: the listing, the folders the reader opened and the changed-files list were gone, and
  the remount forced a fresh root listing.
- On top of that, every finished agent run bumped `explorerRefreshKey`, which forced the
  root listing, the changed-files list and every open folder to re-read — a reload the
  reader never asked for.

## Acceptance criteria

1. **Implemented.** Opening the Git view, the file list, or the right sidebar shows what
   was already there. Neither view is unmounted by its own toggle, by a panel tab switch,
   nor by closing the right sidebar.
2. **Implemented.** A hidden view reads nothing: no git command, no directory listing, no
   changed-files read, and no long-lived Git watcher stream. Data it already has is kept.
3. **Implemented.** With the right sidebar open, choosing a session of a **different
   project** in the left sidebar reloads both views (the repository / folder changed).
   Nothing else reloads them by itself — not a finished run, not a tab switch, not an open.
4. **Implemented.** The reader keeps a way to ask for a read: the Git panel's own refresh
   buttons, and a new refresh button in the file list's toolbar (`files.refreshList`,
   `FileExplorerHandle.refresh()`).
5. **Implemented.** A finished run still refreshes the open file's diff
   (`FileViewer`'s `gitRefreshKey`); only the tree leaves that channel.
6. **In progress → verified.** Typecheck, lint, the focused unit tests, and the full unit
   suite compared against the base commit `f1ce6d12` in the same tree. Evidence in
   `PROGRESS.md`.

---

# PLAN — the file editor: save races, temp-file Save As, Open File, view state, header

Branch `wt/hp2-open-file-header`, base `3530c3d0` (recorded before the first edit).
Scope: the twelve phases of the file-editor task — the auto-save false conflict, the
temporary-file Save As that emptied the editor, `Open File` on the web, per-tab Monaco view
state, the file header (height, path, no metadata, no save text, TOC closed by default), the
language-mode and indentation menus, wrapped-text indentation, and the tests for all of it.
Everything below this heading is this task; the merge journals under the history marker are the
branches that came before it.

## Acceptance criteria

1. **No false external-modification conflict while typing fast.** The save path compares an
   exact server-computed content version, a late read can never move the save base backwards,
   and the app's own write is not reported as an outside change.
   Status: **implemented and verified** — `app/api/files/write-route.test.mjs` (save, save again, stale
   version refused, fractional modification times, the legacy `baseMtime` shape),
   `lib/editor/auto-save.test.mjs` (one save in flight, the newest buffer saved, a late answer cannot
   move the base backwards), `lib/file-version-stamp.test.mjs`, `lib/file-self-writes.test.mjs`.
2. **A genuine external modification is still refused.** Status: **verified** — the route test refuses a
   version from an earlier read with 409 and writes over it only with `allowOverwrite`.
3. **Saving a temporary file keeps the buffer, the caret, the undo stack and the tab.**
   Status: **implemented**; the tab-conversion rule is pinned by `components/AppShell.untitled-save.test.mjs`
   (in-place conversion, no close-and-reopen, the buffer carried). The browser half — the caret and the
   undo stack through a native Save panel — is desktop-only and is not measurable in the web harness.
4. **`Open File` opens a file on desktop, desktop web, and mobile web.** Status: **implemented and
   verified at the seam** — `lib/browser-file-open.test.mjs` (the two sheets, which browser has which, the field
   added and removed, the size/binary/unreadable refusals, the write cap). The desktop row uses the native
   panel (`selectFileNative` + the path grant), which the web harness cannot drive.
5. **A tab switch restores that tab's scroll, caret and selection.** Status: **partly verified** — the
   store and the document key are pinned (`lib/editor/view-state.test.mjs`, the store leg of
   `e2e/editor-document.mjs`), the editor records its place as the reader moves and restores it on mount.
   The browser's DOM-level "reopen lands where I left off" is not green in the fixture; see BLOCKERS.md.
6. **The header is ~65 % of its height, shows `name  path`, no metadata, no save words, and its
   outline starts closed.** Status: **verified** — `components/FileViewer.header.test.mjs` (the row is 29px
   against the 44px it replaced, 44px stays for the thumb; the caption and the Live/Static words are out;
   the name truncates and the path is its tooltip; the outline starts closed; the row carries no inline
   style).
7. **Language mode and indentation are icon menus beside Download, per tab.** Status: **verified in the
   browser** — `e2e/editor-document.mjs` (the list is Monaco's, the pick changes the model's language, the
   size is the model's setting and Tab obeys it, Detect reads the file, both conversions rewrite the
   buffer). `lib/editor/document-settings.test.mjs` covers the engines.
8. **Wrapped continuation lines are indented.** Status: **verified in the browser** — the same e2e
   measures a wrapped statement's continuation indented under the statement.
9. **Unit, integration and Playwright coverage for every one of the above; typecheck, lint, build;
   committed and pushed.** Status: **implemented; the last full-suite run is the open item** — typecheck
   and lint clean, the production build passes, the focused suites (86 tests across the ten editor
   files) and the new Playwright spec pass, the suite is classified against a fresh baseline at
   `3530c3d0`, and the work is one commit on this branch (`git log -1`).

---

# PLAN (inherited) — merged: `wt/vsc-jb-compare-find-split` into `fix/agent-stream-readiness-liveness`


Base: `40fce743` on `fix/agent-stream-readiness-liveness`; the source is
`wt/vsc-jb-compare-find-split` at `733a454e`, the two met at `c8468580`. Scope: bring in the
incoming branch's four commits — one diff layout with a unified/split switch, Select for
Compare, split editor groups, Find and Replace, workspace search — keeping every feature the
target built since the merge base (the Markdown All in One layer, the auto-save machine, the
perf work, the AI Merge refusals, the portalled-menu layer). The sections below are this
merge; the journals keep the branches' own notes, and the earlier branches' notes stay below
the history marker.

## Acceptance criteria

1. **The incoming's features arrive whole.** The diff view, the compare rules, the editor
   groups, the search engine, the search route, the panel and the clients exist at the
   merged tip with their tests. Status: implemented; `components/fork-extractions.test.mjs`
   pins the six new engines by marker.
2. **Nothing the target built since the base is reverted.** The Markdown layer's handle
   (`runCommand`, `hasCommand`, `getSelectionRange`, `isMarkdown`), the ⌘S table-of-contents
   hook, the auto-save machine's ref guards, the perf markers, the AI Merge refusals and the
   portalled-menu layer all survive. Status: implemented; the CodeEditor and FileViewer
   hunks are unions and the merged assertions read the target's shapes.
3. **One implementation per job.** One diff renderer (`components/DiffView.tsx`) — the
   target's copy inside `FileViewer.tsx` is removed, not kept beside it; one image-source rule
   composed from both guards, not two components with two rules; one ⌘S command.
   Status: implemented.
4. **Every test that reads a merged file matches the merged file.** No assertion was weakened
   to pass: the two auto-save assertions were chosen per rule against the code in the tree.
   Status: implemented, verified by the focused suites.
5. **Verification at the chosen level.** Level 1 — Routine: typecheck, lint, branding, and
   the focused suites over the changed behaviour and its callers. Status: typecheck, lint and
   branding verified; the focused suites are recorded in `PROGRESS.md`.

---

# PLAN — `wt/aimerge-openfilefolder`: AI Merge, the tab bar's `+`, Open Project/Folder

Base: `289fa799` (the branch's own feature commit) on `main`. Scope: four areas the user
asked for in one pass — (1) a trustworthy `AI Merge`, (2) the tab bar's `+` menu
(terminal / new file / open file / open folder), (3) the file list's `Open Project/Folder`
menu with a persisted project list, (4) the state, tests and verification that make the
three dependable. Every section below is this task; the journals keep earlier branches'
notes below the marker.

## Acceptance criteria

1. **AI Merge — entry.** Every local and remote branch row carries `AI Merge` in its context
   menu; the row is disabled for the branch that is checked out.
   Status: implemented. Pinned by `components/git/branch/BranchSidebar.ai-merge.test.mjs`.
2. **AI Merge — git runs first, and its outcome is trustworthy.** A clean merge is verified as
   a merge commit, is pushed when the branch has an upstream, and is reported with the commit.
   A fast-forward and an already-up-to-date branch say what they are. A conflicted merge leaves
   the checkout mid-merge and hands the work to a session.
   Status: implemented. Pinned by `lib/git/tests/git-service-ai-merge.test.ts` (real git) and
   `lib/ai-merge.test.mjs` (the plan).
3. **AI Merge — the states it must refuse, by name.** Merge / rebase / cherry-pick in progress,
   detached HEAD, the same branch, a source ref that is gone, uncommitted tracked changes: all
   refused **before** `git merge` runs, each with its own message; the working tree, index and
   refs are untouched; no session starts.
   Status: implemented (`AgentMergeFailureReason` + pre-flight in `mergeWithAgentHandoff`).
4. **AI Merge — the session is real, and its failure is said.** The conflicted path creates the
   session through `/api/agent/new` (`ensure_session`, full tool preset), opens it, then sends
   the prompt to that session id. A session that cannot start, or a prompt the server refuses,
   raises a notice that states the merge is still in progress, how to continue, and how to
   undo. `git merge --abort` is never run by the app.
   Status: implemented. Pinned by `BranchSidebar.ai-merge.test.mjs` + the prompt contract test.
5. **The `+` menu.** Animated menu with `Open Terminal`, `New Temp File`, `Open File`,
   `Open Folder`; each on the app's own menu surface, at the shared popover layer.
   Status: implemented; the layer is pinned (the menu used to paint under the right panel).
6. **New temp file.** Untitled tab, editable at once, `Ctrl/Cmd+S` opens a save dialog, the
   first save names the file and the tab takes its name, later saves go to that file,
   cancellation keeps the buffer. Web: `showSaveFilePicker` where the browser has it (handle
   reused), download where it does not (Safari, Firefox). Desktop: native panel, real write.
   Status: implemented. Pinned by `components/AppShell.open-anything.test.mjs`,
   `lib/untitled-tab.test.mjs`.
7. **Open File / Open Folder.** Desktop opens either in place, authorizing the picked path
   through the token-gated route; a file outside the project is opened and saved in place.
   A folder replaces the active project on desktop and opens a project tab on web. Web
   `Open File` is disabled with the reason on the row, because a browser cannot answer with a
   path.
   Status: implemented. Desktop half verified by reading the bridge; not exercised in a desktop
   runtime in this session (see BLOCKERS).
8. **Open Project/Folder in the file list.** The generated-folders eye button became a menu:
   `Open Folder`, the projects the app knows, the generated-folders switch. Selecting a project
   replaces the active project everywhere (file list, Git, terminal, editor, project-scoped
   services) and the added-project list survives a restart, keyed by canonical path.
   Status: implemented; web flow verified in a browser, persistence in localStorage.
9. **Verification.** Typecheck, lint delta, the unit suite, i18n and ownership guards, the web
   production build, the desktop payload prepare/verify, and the relevant e2e specs.
   Status: in progress (see PROGRESS).
10. **Delivery.** Focused commits on `wt/aimerge-openfilefolder`, pushed to
    `origin/wt/aimerge-openfilefolder`.

## Out of scope

No new menu surface, no new CSS sheet (fork rules: `app/native-theme.css` only), no second
composer control, no upstream merge as a side effect.
# PLAN — VS Code / JetBrains features on `wt/vsc-jb-compare-find-split`

Branch `wt/vsc-jb-compare-find-split`, base `c8468580b7445ca8970919ec97f263ef20aa2acb`
(merge-base with `main`: `ea16f269`). No new branch, no rebase, no push to a
protected branch. **The sections far below this one belong to earlier merged tasks
on this branch's history and are kept as-is.**

## Acceptance criteria

1. **Global diff display mode** — one app-wide `Unified`/`Split` choice, persisted,
   read by every diff surface, open views change with it.
   *Criterion:* every diff renderer reads the same store; a focused test covers
   read / write / subscribe / resolve. — **verified**
2. **Select for Compare / Compare With** — mark a file, compare it with another, a
   real compare tab with a real label; identical, missing, binary, oversized, denied
   and stale handled; rename and delete keep the mark honest. — **verified**
3. **Split editors** — independent groups, each with its own active tab; tab
   movement, split ratio, tab menus, persistence; a dirty buffer is never dropped
   silently. — **verified**
4. **Find and replace (JetBrains-inspired; MIT `jbsearch` as the model)** — floating
   editor widget; workspace results; current-file and cross-workspace replace; case /
   word / regex; include/exclude; navigation; large-workspace caps; a replacement
   never writes under an unsaved buffer. — **verified**
5. Integration, focused + broader tests, typecheck, lint, docs, commit, push, report
   with limitations. — **done, except that no browser run happened**

## Deliberate scope cuts

- The untracked draft `e2e/editor-find.mjs` is left as it is: it targets Monaco's
  `.find-widget`, needs a fixture and two harness modules that do not exist, and
  needs a vite bundle + Chromium download that are not available here. Its static
  assertions were rewritten as `components/workspace-search.test.mjs` in the repo's
  own style instead of being adopted.
- No second diff renderer, no second matcher, no per-tab diff layout, no tab copying
  in a split — each is a rule in `docs/agents/editors-and-search.md`.

# PLAN — a restored terminal tab stopped feeding the shell's renders (2026-11-29, later)

Branch `wt/vsc-jb-compare-find-split`, base `9681fdc0` (the tip when the fix started).
The report was the dev server's console: repeated `Maximum update depth exceeded`,
attributed to `GitPanel.tsx:210` (`setRepos`) and to `AppShell.tsx:1173`
(`handleFileDirtyChange`) called from `FileViewer.tsx:1231`.

## Acceptance criteria for this fix

1. **No render loop on a load that restores a terminal tab** — a browser that opens the
   panel on a restored shell says nothing of the kind. — **verified** (Playwright: 6 loop
   warnings at `9681fdc0`, 0 in the fixed tree), pinned by `e2e/panel-terminal-tab-loop.mjs`.
   In the full dev E2E suite the new check is unreachable: that suite aborts earlier at
   `e2e/run.mjs:419`, and it aborts at the same assertion (`run.mjs:418`) with this fix
   stashed — pre-existing on the branch. See `BLOCKERS.md`.
2. **A terminal tab is a shell, not a document** — the column shows no text viewer for its
   folder, and the terminal stays mounted below the columns. — **verified** (the e2e's DOM
   assertion, `components/AppShell.panel-body-kinds.test.mjs`).
3. **The loop cannot be rebuilt from one call site** — an editor answer addressed to a tab
   the shell has no file tab for, or carrying a value the tab already has, changes nothing;
   the viewer's report does not re-fire on the parent's render. — **verified**
   (`components/file-tab-state.test.mjs`, `AppShell.panel-body-kinds.test.mjs`).
4. **The panel's editors, buffers, viewer state, Git view, search wiring and restore still
   behave** — the focused suites (`file-tab-state`, `file-viewer-state`, `open-anything`,
   `FileViewer.editor`, `FileViewer.diff-denied`, `git-panel`, `workspace-memory`,
   `tab-session`, `terminal`, `terminal-plus`, `workspace-search`, `editor-groups`,
   `text-search`) pass; `tsc --noEmit` clean; `npm run lint` clean. — **verified**

## Out of scope for this fix

- The Git panel's own reads. Its frames in the report are the same runaway flush: the panel
  mounts once (`key={visibleProjectCwd}`), `useGitQuery` keys on values, `useGitEvents` on a
  stream name, and nothing in it reads on a timer.
- The ~34 unrelated failures this branch's unit suite already has (the composer fixture tests
  and the MCP sign-in route). They fail identically at `9681fdc0`; nothing in the fix touches
  those files.
- A wider tab model. The panel's tab list stays one list — the strip, the drag order and the
  desktop restore are built on it — and the column's renderer is what classifies a tab.


---

## History — earlier branches (inherited notes, not this task)

Kept for provenance. The sections above are this merge
(`wt/vsc-jb-compare-find-split` into `fix/agent-stream-readiness-liveness`), the incoming
branch's own plan (`wt/vsc-jb-compare-find-split`: the diff layout, Select for Compare,
split editors, Find and Replace, workspace search) and `wt/aimerge-openfilefolder`;
everything below was written by the branches these were cut from and is labelled by them.

# PLAN — merged: `wt/ui-enhancement` into the stream readiness branch

Branch `fix/agent-stream-readiness-liveness`, merged from `wt/ui-enhancement`
(`371140dd`, base `bd7202b1`) onto `f1ce6d12`. The sections below are the merged
branches' plans, kept as history: the merged branch's five UI fixes from the
screenshots, then this branch's phone panel control, the panel's connection budget
and the port-picking launchers, then the stream's readiness plan.

## Acceptance criteria for this merge

1. **Implemented.** Every conflict is resolved by keeping both branches' content. The
   code merged without conflict (the five fixes touch the Git panel, `git-ui`,
   `MessageView`, `CodeEditor`, `native-theme.css`, the editor theme build); only the
   four journals (`PLAN.md`, `PROGRESS.md`, `DECISIONS.md`, `BLOCKERS.md`) conflicted,
   and each keeps both branches' entries.
2. **Verified.** No conflict marker remains (`git diff --check` clean) and
   `tsc --noEmit` is clean (rc 0). `npx eslint` over the nine merged JS/TS sources: 0
   errors (16 pre-existing `useVirtualizer` warnings). The focused checks for the merged
   areas pass: `e2e/git-menu-alignment`, `e2e/markdown-editor-ink`,
   `e2e/composer-wheel-passthrough`, `e2e/thinking-deferred-404`, `e2e/ayu-theme`,
   `e2e/git-tab` all exit 0; `lib/editor/*.test.mjs` 15/15; the wider unit sweep over the
   merged and neighbouring areas is **201 tests, 198 pass, 3 fail** — the identical 3
   names at the pre-merge tip `f1ce6d12`, measured in a detached worktree over the same
   `node_modules`, so the merge introduces no failure. Evidence in `PROGRESS.md`.
3. **Verified.** The merge is committed and pushed to
   `origin/fix/agent-stream-readiness-liveness`.

Selected verification level: **Level 1 — Routine** (docs plus five self-contained UI
fixes; no dependency, SDK/API, security-boundary, stream-protocol, or fork-ownership
change; the fork-ownership guard `scripts/fork-extractions.test.mjs` and the upstream CSS
baseline both pass on the merged tree). Focused tests and the merged areas' e2e checks,
not the full suite.

# PLAN — five UI fixes from the screenshots (turns 6–15)

Branch `wt/ui-enhancement`, base `bd7202b1` (verified with `git log -1` before the
first edit). Worktree `/Users/lynx/Documents/github/pi-desk-worktrees/wt-ui-enhancement`.
`node_modules` was hardlinked from `wt-editor-bug-fix` (the checkout had none).

The ask, in the user's words, five items:

1. The Git view's branch/repo picker: the panel's max width is the screen's; branch
   and project names were cut off.
2. The branch and commit context menus open near the mouse pointer.
3. Clicking a chat "thinking" block sometimes shows `HTTP 404` instead of the thinking.
4. In the chat, the wheel in the empty margins beside the "Edited files" panel does
   nothing; it must scroll the conversation.
5. In the file viewer's `Edit` panel: inline code (`/Users/…/desktop`, `npm ci`)
   highlighted like `Source`/`Preview`; heading levels coloured per level, in the
   editor and in the outline.

Acceptance criteria (each marked as implemented / verified):

| # | criterion | status |
|---|---|---|
| 1 | the repo menu is as wide as its rows need, never wider than the window; names unreadable nowhere; Escape and an outside click close it | implemented, verified by `components/AppShell.git-panel.test.mjs` (12) |
| 2 | a mouse-opened row menu lands under the pointer and inside the window; a keyboard-opened one stays at the row's left edge | implemented, verified by `e2e/git-menu-alignment.mjs` |
| 3 | a thinking card shows its reasoning; where the entry genuinely is not there, the card says so in words, never `HTTP 404` | implemented; the retry and the words are verified by `e2e/thinking-deferred-404.mjs`. The reported 404's root cause is **not reproduced** — see BLOCKERS.md |
| 4 | the wheel in the composer band's margins scrolls the conversation; the composer, the live card and the `+`'s menus still take the pointer | implemented, verified by `e2e/composer-wheel-passthrough.mjs` and against the dev server |
| 5 | the `Edit` panel paints inline code in the palette's code colour and the six heading levels in six colours, the outline repeats them, a fence's `#` is not a heading | implemented, verified by `e2e/markdown-editor-ink.mjs` and `lib/editor/markdown-headings.test.mjs` |

Verification planned: the new checks, the surrounding e2e sweep, `tsc --noEmit`,
`npm run lint`, and the baseline comparison of every failure at `bd7202b1`.

# PLAN — merged: the phone's panel control into the stream readiness branch

Branch `fix/agent-stream-readiness-liveness`, merged from `wt/rightsidebaricon-emptyfile`
(`318f35d3`) onto `c0c2f513`. The sections below are the merged branches' plans, kept as
history: this branch's connection budget and the port-picking launchers, then the merged
branch's phone panel control and empty-file editor.

## Acceptance criteria for this merge

1. **Implemented.** Every conflict is resolved by keeping both branches' behaviour: the
   phone's panel toggle lives in the topbar, the panels' reads keep their one shared stream
   and their deadlines, and the launchers keep the port rules.
2. **Verified.** No conflict marker remains (`git diff --check` clean), `tsc --noEmit` is
   clean, eslint on the 13 merged JS/TS files adds 0 errors (4 pre-existing warnings), and the
   focused assertions for the merged areas pass: **263 tests, 255 pass, 6 fail** over the
   panel's row, the closed panels inert, the phone layout, the editor's loading, the Git panel,
   the outline, the app-events bus, the fetch deadline, the port launchers, the menu
   consistency, the upstream CSS baseline and the fork-extractions merge guard. Those 6 are the
   union of both parents' failures, each parent measured in a detached worktree over the same
   `node_modules`; the merge repairs the merged branch's 3 launcher failures and introduces no
   failure of its own. Details in `PROGRESS.md`.
3. **Verified.** The merge is committed and pushed to `origin/fix/agent-stream-readiness-liveness`.

The full `node --test` suite was not run for this merge, at the user's request. Each branch
had recorded its own full-suite result — 39 failures, the identical 39 names at `6d17757c` —
before the merge; see the two `Verification` sections in `PROGRESS.md`.

# PLAN — the right sidebar's connection budget

Branch `fix/panel-connection-budget-streams`, from `6d17757c`
(`fix/agent-stream-readiveness-liveness`'s tip: "docs: the readiness and valve fixes").
(The sections below are the earlier tasks' plans, kept as history.)

The report, in the user's words: opening the file list and the git view in the right
sidebar shows them empty, and they take one to three minutes to load. The screenshot:
the tree said **No files found**, the Git panel said **Reading the branches…** and
stayed there.

The measured cause is not the server. A warm directory listing answers in 12–26 ms and a
git command in tens of milliseconds, with the sidebar's streams open. A browser keeps about
six connections per origin over HTTP/1.1, and a page with a session, the app's news, the
scheduled stream, the background-task stream, a terminal and a file watcher held six to
seven of them. The tree's `GET /api/files/<dir>?type=list` and the Git view's
`POST /api/git/execute` queued **inside the browser**, with no client-side deadline, for as
long as the streams stayed open — and the empty/reading wording made a queue look like an
empty project.

## Acceptance criteria

1. **Implemented.** The app-wide news — the running set, the scheduled changes, the
   background-task counts — arrives over **one** SSE connection per browser
   (`/api/app-events?topics=…`, `lib/app-events/bus.ts`), keeping each topic's snapshot,
   frame shape and consumers.
2. **Implemented.** One repository's Git watchers share one connection
   (`pi-web:git-events:<cwd>\0<repoId>`), so the branch, commit and changes panels of the
   same repository open one stream, and named server events reach the panels that listen
   for them.
3. **Implemented.** Every read that drives a visible loading state has a deadline
   (`lib/fetch-timeout.ts`, `PANEL_READ_TIMEOUT_MS`) and reports itself in the reader's
   language with a retry: the tree never shows "No files found" for a request that never
   ran, and the Git panel says the read is slow, then timed out, and offers the retry.
4. **Verified.** A real browser measures it, WebKit and Chromium: the app's page-wide news is
   exactly **one** stream for the whole browser, each panel costs one connection, the tree
   (56 rows), the branch list (141 rows) and the commit list (23 rows) paint, and a listing
   fetched with every stream open answers in **38 ms / 54 ms**
   (`e2e/panel-connection-budget.mjs`, numbers in `PROGRESS.md`).
5. **Verified.** `tsc --noEmit` clean; `eslint` on every changed and new file: 0 errors; the
   broad `node --test` suite's failure set is **identical** to the base commit's
   (39 = 39, same titles), and the fork's stream-touching assertions (session sidebar,
   background-task card, Git panel, file-tree cache, i18n packs) pass.
6. **Implemented.** `GET /api/agent/debug` counts the shared streams per page
   (`sseTotal`, the page's row), so the pool is readable without a browser.
7. **Implemented.** The docs name the streams and the deadline; AGENTS.md carries the rule.

# PLAN — every way of starting the server picks a port, and a fresh worktree says why it cannot

Branch `wt/anyport`, base commit `6d17757c` (recorded before the first edit).

## The ask, in the user's words

1. `npm run dev -p 30166` / `npm run dev -port 30166` / `npm start -p 30166` /
   `npm start -port 30166` choose the port. Reported failure for
   `npm run dev --port 30143`: the port line printed, then
   `Error: Cannot find module '<worktree>/node_modules/next/dist/bin/next'`.
2. `npm run dev` / `npm start` with no port start on 30141 and, when it is occupied, walk up
   to 30142, 30143 … until the server starts.

## What was actually wrong

- The port parsing already worked for all four spellings under npm 11 — measured, not assumed
  (`scripts/web-port-spellings.test.mjs`). The crash was the second half of the report: a
  launcher resolves Next's CLI, and every launcher's last fallback returned
  `path.join(pkgDir, "node_modules", "next", "dist", "bin", "next")` **whether or not it
  existed**, then spawned it. A linked worktree with no `npm ci` (the reported checkout) died
  in Node's loader, naming neither the cause nor the fix.
- `npm run dev -port 30166` also leaves `npm_config_port=true` behind; the old reader accepted
  any non-empty string there, so `npm run dev --port` (no value) died on
  `Port must be a non-negative integer.`
- `npm run web -p 30166` reached the strict option parser as the bare positional `30166` and
  was rejected as `Unexpected argument(s)`.
- `npm run dev:lan` / `npm run start:lan` hardcoded `-p 30141` and ignored every port spelling.
- The published `pi-web` command pinned 30141: no scan, and an occupied port was `next start`'s
  problem.
- Three source assertions the port work left behind were red at the base commit
  (`lib/browser-file-open.test.mjs`, `scripts/prod-server-flags.test.mjs`,
  `scripts/web-logging.test.mjs`): a pinned `-p 30141` literal, the keep-alive flag asserted on
  the package script text, and a launcher fixture that copied none of the launcher's new modules.
- The launcher printed the port it *probed*. Next moves on its own when a server takes the port
  between probe and bind, and `npm run web` then opened the browser at somebody else's address.

## Acceptance criteria

1. `npm run dev -p N`, `-port N`, `--port N`, `--port=N`, `-p=N`, `-- -p N`, bare `N`, and
   `PI_WEB_PORT` all start on N, measured through real npm, and Next receives exactly one `-p`.
   (scripts/web-port-spellings.test.mjs, scripts/server-port-launch.test.mjs) — implemented.
2. `npm start -p N` / `npm start -port N` do the same for the production server, keep-alive flag
   included. (scripts/server-port-launch.test.mjs) — implemented.
3. No port requested: 30141, else 30142, 30143 … for **every** entry point — dev, web, start,
   the LAN scripts, the published `pi-web`. (bin/worktree-port.js + all five launchers) — implemented.
4. A requested port is used as asked; occupied → one line naming the port and the way out, no
   stack. (scripts/server-port-launch.test.mjs) — implemented.
5. A checkout with no dependencies says `npm ci`, never `Cannot find module`.
   (scripts/next-launch.test.mjs, scripts/server-port-launch.test.mjs) — implemented.
6. The address the launcher prints and the browser opens is the address Next serves.
   (lib/browser-open.js `portFromNextOutput`) — implemented.
7. `tsc --noEmit`, `npm run lint`, the unit suite: green, with baseline failures recorded and
   repaired where they belonged to this area. — see PROGRESS for the run.

## Out of scope

No e2e run (needs a production build; the dev server owns `.next/`). No change to how
`src-tauri` starts the packaged server.

# PLAN — the phone's panel control, and the editor that showed an empty file

Branch `wt/rightsidebaricon-emptyfile`, from `6d17757c`. The sections below are the
previous task on this checkout (the stream's readiness timeout), kept as history.

The asks, in the user's words: the right sidebar's collapse control in the
screenshot's upper-right corner is missing on a phone, and the fix has to be reliable
rather than another fragile tweak; and starting with `npm run dev`, a file opened in
the panel's editor is very likely empty, while `npm start` is usually fine.

## Acceptance criteria

1. **Verified.** The workspace panel has one open/closed control, in the topbar's
   upper-right corner at every width, and a browser at phone width can press it:
   `document.elementFromPoint` at its centre returns the button. The `position: fixed`
   phone overlay the topbar painted over is deleted, together with the two reserved
   52px lanes that used to keep its square empty.
2. **Verified.** The panel's columns are measured before they are trusted: an
   unmeasured panel is not a wide panel, and the Markdown outline never takes more
   than 45% of the document's row. In dev, a file in the panel's editor reads as
   words — not as one character per line.
3. **Verified.** A read that has not answered never writes the viewer's empty
   placeholder into the editor's buffer, which would be a blank that is also dirty.
4. **Verified.** `tsc --noEmit` clean; `npm run lint` adds nothing; `npm test` fails
   39 tests, the identical 39 names at `6d17757c`, none new;
   `E2E_SERVER_MODE=dev node e2e/run.mjs` exits 0 with the two new checks in it.

Evidence, including the measured boxes, is in `PROGRESS.md`.

# PLAN — the stream's readiness timeout, and the valve's trigger

Branch `fix/agent-stream-readiness-liveness`, from
`test-merge/test-merge-pi-desk-main` (`40f85b09`).

The ask, in the user's words: `npm run dev` starts fine, and the browser prints

    [browser] Failed to send message: AgentEventConnectionError: Timed out starting the agent session. Please try again.
        at lib/agent-event-connection.ts:173 (the readiness timeout)

with two `[pi-web] memory pressure (over-budget): released 1 MB …` lines above it.
(The older section below is the merged branch's plan, kept for history.)

## Acceptance criteria

1. **Implemented.** A stream that stays open and keeps delivering data (the app's
   30 s heartbeat) is never failed by a fixed 60 s readiness countdown, and the
   page never closes that stream and restarts the session start from zero.
2. **Implemented.** The two readiness failures say what the stream did: a silence
   window (or a stream that never opened) says retry; a ceiling says the session
   itself is slow. `AgentEventConnectionError.detail` carries the same words for a
   log line.
3. **Implemented.** The pressure valve triggers on memory it can act on (the V8
   heap plus the external stores), not on RSS, so a healthy dev server stops
   printing a pressure line every minute for a 1 MB release.
4. **Recorded.** The exact Safari-over-Tailscale timeout in the report was not
   reproduced here; what was measured instead, and what stays unverified, is in
   `PROGRESS.md` and `BLOCKERS.md`.
5. **Verified.** `tsc --noEmit` clean; `npm run lint` adds nothing; `npm test` 5631 tests,
   5590 pass / 39 fail — all 39 proven baseline at `40f85b09`; a real-browser send
   (Chromium on loopback, WebKit over the Tailscale origin) reaches `connected` and
   renders the reply on the rebuilt bundle. Evidence in `PROGRESS.md`.

## Baseline failures found on the base commit

- `hooks/useAgentSession.test.mjs` "keeps the compaction control reachable while
  a turn is auto-compacting" fails on `40f85b09`: it greps `ChatInput.tsx` for a
  control the merged composer work (`65f311a5`) moved to `ComposerPlusMenu.tsx`.
  The assertion now reads the file the control lives in, intent unchanged.
- `npm run lint` carries one error on `40f85b09`: `bin/worktree-port.js:3` uses a
  `require()` import (`@typescript-eslint/no-require-imports`). Not this task’s
  file; recorded, not silenced.
- `npm test` on `40f85b09` fails **39 of 5631** in 18 files. The same 18 files run at
  the base commit in a throwaway worktree fail 39 of 187 with identical per-file
  counts, so none of them is this task’s: the merged composer work’s stale
  source-shape guards (`ChatInput.composer-row` 10, `ChatInput.test` 6,
  `ChatInput.composer-expand` 3, the rest 1-2 each), `scripts/prod-server-flags.test.mjs`
  (the production start scripts moved under the port allocator) and
  `scripts/web-logging.test.mjs`. Closing them is its own task, in the same shape as
  the item above. The compaction guard named first above is the base’s 40th failure, and it
  is the one repaired here.

---

# PLAN — startup lease noise, breathing task glyphs, composer fold, context chips, live branch

Branch `fix/bg-task-lease-log-breathing-composer-chips`, from
`test-merge/test-merge-pi-desk-main` (`8a9fcd8d`).

The ask, in the user's words (with screenshots):

1. `npm start` opens with `[pi-web] background-task lease not taken (UNAVAILABLE): …no
   initialized session context yet…`. That is the startup order, not a failure.
2. Pic 1 (a sidebar session row): the background-task glyph on the session title **and** on
   the conversation header should breathe while tasks run.
3. Pic 2 → 4: pressing Enter in the composer must fold to the stacked card smoothly. Today
   it lands in pic 3 (the control row sits with a small bottom band), and 0.3 s later in
   pic 4 (the real resting card) — it reads as lag/jitter.
4. Pic 5: the project picker moves right a little; the branch picker is too close to it.
5. A session on a worktree where the **agent** switches branches: the header's branch chip
   kept the old branch. It must check the current branch every 3 seconds.

## Phases

1. **The lease log** (`lib/background-tasks/host-client.ts`) — a lease miss before the
   interface ever announced a `ready` frame is startup order and logs nothing; after a
   `ready`, a miss warns once per code until a lease succeeds. Pinned by
   `host-client.test.mjs`. **Done.**
2. **Breathing task glyphs** (`app/native-theme.css`) — the header chip's head breathes
   through the *missing* `@keyframes subagents-breathe` (the animation never ran); point it
   at the app's one running-head motion `agent-run-pulse` and give the sidebar row's
   `.session-item-bg-tasks` mark the same, with reduced motion. **Done.**
3. **The composer fold** (`components/ChatInput.tsx` + `app/native-theme.css`) — measured in
   a browser: the card animated 45 → 96px and landed at 101.8px (the target was read while the
   text's bottom margin was mid-transition), and the control row sat 48px below the card's
   bottom edge, clipped, for the whole 240ms. Target measured with transitions off for one
   frame (`.is-measuring`), margins out of the text's transition, and the content pinned to the
   card's bottom edge while folding (`[data-folding]`). **Done.**
4. **The context row** (`app/native-theme.css`) — `gap` 4 → 8px, and the pair steps 6px out of
   the ink column. **Done.**
5. **The live branch** (`components/AppShell.tsx` + `hooks/useProjectBranch.ts`) — the header
   polls the branch of the conversation's own folder every 3s; the session row's cached name is
   only a seed, read through a ref so a session-list refresh cannot push the old name back.
   **Done.**
6. Verify: `node_modules/.bin/tsc --noEmit`, `npm run lint`, the touched node suites
   (diffed name-for-name against the base commit, which already fails 27 of them), the full
   suite on the branch and on the base commit, and the geometry / breathing / live-branch
   measurements in a real browser. Commit, push. See `PROGRESS.md`.

---

# PLAN — search prompts, one session mention, attachments across a reload

Branch `fix/new-session-attachments-prompt-search-session-mention`, from
`test-merge/test-merge-pi-desk-main` (`742ae86e`).

The ask, in the user's words (with screenshots):

1. On a new session page, refreshing the page makes the attachment disappear; it
   should survive the reload.
2. The sidebar's `Search titles…` box becomes `Search titles/prompts…`, and typing
   finds a session by its title **or by a prompt inside any session**.
3. A session row's "Insert into chat" inserts a title that is not the one the
   composer's own `#` autocomplete inserts; the menu must insert the same text.

## Phases

1. **One mention label** — `sessionMentionTitle` (`lib/session-reference.ts`) is the rule
   the composer's `#` palette already used: name, else the first prompt in full
   (newlines → spaces, `"` → `'`), else the id. The palette calls it; the row menu
   inserts through `ChatInput.insertSessionMention`, which registers the label → id
   target so the send path expands it. Done.
2. **The search box** — label in three locales; a query the tree cannot answer settles
   into `scope=prompts` (`lib/session-prompt-search.ts` on `cachedSessionPrompts`,
   `GET /api/sessions/search?scope=prompts`, `SessionSearch scope`); Enter keeps the
   transcript scan; Escape returns to the tree. Done.
3. **Attachments across a reload** — `lib/draft-attachment-store.ts` (IndexedDB,
   caps, eviction, write-skip by signature) wired into `lib/draft-store.ts`
   (`setDraft`/`clearDraft`/`clearSentDraft`/`clearStoredDrafts`,
   `loadStoredDraftAttachments`) and into the composer's mount effect. Done.
4. **Guards and docs** — unit tests for the byte store, the reload, the label rule and
   the sidebar pins; `e2e/search-draft-insert.mjs` for the three behaviours;
   `docs/agents/fork-ui.md`, `AGENTS.md` (file map, `SessionSearch` is mounted UI).
   Done.

## Guard rails (do not cross)

- localStorage stays **text only**; nothing about the byte store may make the prompt's
  survival depend on IndexedDB.
- An attachment list is never applied over a composer that already has attachments
  (the same rule that killed the composer-copy mirror: a late write must not repaint
  what the user is doing).
- A send, a cleared box and a sign-out remove the durable record; a composer that
  merely unmounted leaves the project's parked draft alone.
- The mention insert sends nothing: the prompt stays the user's.
- No per-keystroke transcript scan; no per-keystroke screenshot write.

---

# PLAN (carried) — memory release for the pi-desk server and page

Branch `fix/memory-release`, from `pi-desk-main` (`38d99e1a`).

The ask, in the user's words: release session memory as soon as sessions end;
release session A when switching to B; release the memory of collapsed thinking /
tool call / report blocks while streaming; find the rest. Server RSS had reached
10.6 GB (peak 18.62 GB).

## Phases

1. **Heap ceiling at every entry point** — `bin/server-flags.js`, `scripts/dev-server.mjs`,
   `scripts/web-dev.mjs`, `scripts/lan-server.mjs`, `bin/pi-web.js`,
   `desktop/server-launcher.cjs`, `next.config.ts` (`turbopackGc`). Done.
2. **Metering** — `lib/server-memory.ts` (process + buckets + budget),
   `lib/client-memory.ts` (page), `GET /api/agent/debug?memory=1`,
   `scripts/memory-bench.mjs`. Done.
3. **Idle caps and release on switch** — warm-session budget 256 → 64 MB with
   `PI_WEB_IDLE_CAP_BYTES`; grace 30 → 15 s; a session the page only *read*
   releases at `PI_WEB_VIEWER_RELEASE_MS` (10 s); `POST /api/agent/[id]/release`
   (the page says it left) shortens the countdown to `PI_WEB_RELEASE_GRACE_MS`
   (5 s); read-only view cache 12/256/64 MB → 8/96/32 MB. Done.
4. **The pressure valve** — `lib/cache-registry.ts` (a pruner per cache),
   `applyMemoryPressure()` / `maybeApplyPressure()` in `lib/server-memory.ts`,
   the sampler firing it over `PI_WEB_MEMORY_BUDGET_MB`, `?memory=1&pressure=1`
   and `?memory=1&gc=1` on the debug route. Done.
5. **Slim live append path** — the completed message the streaming run appends to
   client state keeps full thinking and base64 images (history loads use
   `deferThinking=1&deferMedia=1`). Not started.
6. **Collapse = release on the page** — `content-visibility`, a real cap on
   `visibleCount`, the prefetch cache. Not started.
7. **Wire deltas** — `tool_execution_update` payloads delta-only, a per-event
   payload cap. Not started.
8. **Measure** — `scripts/memory-bench.mjs` on a capped production build, before
   and after each phase. In progress.

## Guard rails (do not cross)

- Never evict a running wrapper (`lib/rpc-manager.ts` `isRunning()`).
- Never slim entries of a *persisting* `SessionManager`: pi's `_rewriteFile()`
  would write the slimmed entries over the real transcript (see DECISIONS.md).
- Keep assistant `content` arrays dense (`fillContentGaps`).
- No count cap on warm sessions — 0.8.1 had one, it broke switching, it is gone
  for good (`lib/idle-session-cap.ts` doc).
- `proxyClientMaxBodySize` stays > 100 MB.
- No `next build` while `npm run dev` holds `.next/dev/lock`; the desktop build
  (`PI_WEB_DESKTOP_BUILD=1`) is the isolated one.
# Ayu Monokai theme — plan

## Architecture found (pi-desk / pi-web fork)

| Surface | Mechanism | Ink source |
|---|---|---|
| File panel source view (read) | `react-syntax-highlighter` PrismLight (`lib/syntax-highlighting.ts`) + `calmCodeTheme` (`lib/code-theme.ts`) | inline styles from `--code-accent`, `--code-warm`, `--code-comment`, `--text`, `--text-muted` |
| Markdown fence in chat + preview | same, through `CodeBlock` (`components/MermaidBlock.tsx`) | same |
| Markdown preview (file panel) | `ReactMarkdown` → `.markdown-body.markdown-file-preview` | `app/native-theme.css` 7078-7660, `--heading-1..6`, `--accent`, `--text*` |
| Chat Markdown | `components/MarkdownBody.tsx` → `.markdown-body` | same |
| Source editing | Monaco (`components/CodeEditor.tsx`) | generated `lib/editor/ayu-monokai.ts` from `vendor/ayu-monokai/Ayu Monokai-color-theme.json` |
| App chrome | `:root` (light, 1292) and `html.dark` (dark, 1405) in `app/native-theme.css` | literals, per theme |
| Diff view | inline styles (`rgba(0,200,80,.12)`, `rgba(240,60,60,.14)`) + `--success`/`--danger` | literals |
| File tree icons | `var(--md, #d2a6ff)` etc. per language | literals |
| Terminal panel | `--workspace-terminal-*` (Ayu: `#BFBDB6`/`#0b0e14`) | Ayu already |

Single palette source of truth in this fork = the vendored VS Code theme
(`vendor/ayu-monokai/Ayu Monokai-color-theme.json`) → `scripts/build-ayu-monokai.mjs`
→ `lib/editor/ayu-monokai.ts`. The task's table is exactly that theme's
`workbench.colorCustomizations` + `tokenColors`.

Markdown has **no** syntax-token highlighting in preview (it renders to HTML);
its look is `.markdown-body` CSS. In source it is Prism `markdown` tokens, which
`calmCodeTheme` collapses to 3 hues.

## Decisions

1. `app/native-theme.css` gains one **Ayu token block** (light + dark) that is the
   only place palette hex values are written: `--ayu-*` primitives, then the app
   roles (`--bg`, `--text`, `--accent`, …) and the syntax roles (`--code-*`,
   `--md-*`, `--diff-*`, `--editor-*`) derived from them. Dark = the requested
   palette; light = the same hues darkened for paper (documented derivations).
2. `lib/code-theme.ts` becomes a real Ayu Monokai Prism map (keyword `#FF8F40`,
   string `#AAD94C`, number `#D2A6FF`, function `#FFB454`, type `#59C2FF`,
   comment `#ACB6BF8C`, default `#BFBDB6`) expressed **only** as `var(--code-*)`,
   so light/dark is still a CSS change and the highlighter never re-renders.
3. Markdown preview styling is rewritten in the same palette: headings all
   `--md-heading` (`#FFB454`) with a size/weight/letter-spacing hierarchy, bold
   `--md-strong` (`#FF8F40`), italic default ink, links `--md-link` (`#59C2FF`),
   inline code `--md-inline-code` (`#AAD94C`), quote `--md-quote`
   (`#ACB6BF8C`), list markers `--md-list` (`#FFB454`), tables on
   `--md-table-border`, task checkboxes, hr, strikethrough.
4. Prism's `markdown` token classes get the same treatment in CSS (source view of
   `.md` files): heading / bold / italic / url / string / list / quote / punctuation.
5. The diff rows move onto palette tokens (`--diff-added`, `--diff-deleted` and
   their washes) and out of inline styles; the dead role tokens the palette
   carried (`--tree-icon-*`, `--code-accent`, `--code-warm`, `--code-tag`,
   `--code-invalid`, `--diff-modified`) are deleted, because a role nothing
   paints is a second source of truth.

## Verification (shipped state)

- `node --test lib/ayu-palette.test.mjs` — 6/6. Role tokens declared in both
  themes and painted; the Prism sheets colour only with `var(--…)`; the requested
  palette present verbatim on a dark page; `lib/editor/ayu-monokai.ts` generated
  and drawn from the vendored theme; Monaco's editor surface equal to the CSS
  tokens for the same roles; no component paints a literal.
- `node e2e/ayu-theme.mjs` — passes, and is in `npm run test:e2e`. A browser
  measures: Markdown preview (heading amber, keyword bold, string inline code,
  type links, the quote's tone and rule, list markers, table header, checked task
  box, the fenced block's page), Markdown source (the same constructs by the word
  they paint), the read view for TypeScript / JSON / CSS / HTML (comment, keyword,
  string, number, type, function, property, selector, attribute), the chat's
  fenced blocks through the real `CodeBlock` (surface, roles, line numbers),
  Monaco (page `rgb(11, 14, 20)`, ink, gutter `rgba(108, 115, 128, 0.6)` with the
  caret line at 0.9), and the light palette (paper, heading, keyword, string,
  link). Screenshots and `report.json` land in `test-results/e2e-theme/`.
- `node --test` over `app/ lib/ scripts/ components/ hooks/` — 2 failures,
  `lib/composer-panel-placement.test.mjs` ("every composer menu goes through the
  helper", "a server render falls back to the plain anchoring"). Verified
  pre-existing: both fail on a clean `HEAD` (working tree stashed), and they
  concern the composer, which this task does not touch.
- `node e2e/file-editor.mjs` — the Monaco completion section fails here too, at
  the adjacent assertion on a clean `HEAD` ("the document's own word is offered",
  with the suggest widget reporting `Loading…`). Pre-existing, untouched by this
  change.
- `node_modules/.bin/tsc --noEmit` clean; `npx eslint .` reports 0 errors (41
  pre-existing warnings, none in the files this task touched);
  `scripts/upstream-css-baseline.test.mjs` confirms `app/globals.css` and
  `app/settings.css` stay byte-identical to upstream;
  `components/fork-extractions.test.mjs`, `scripts/ui-menu-consistency.test.mjs`,
  `scripts/release-workflows.test.mjs`, `lib/branding.test.mjs` pass (104 tests).
- Production build for the e2e server mode:
  `PI_WEB_DESKTOP_BUILD=1 node_modules/next/dist/bin/next build --webpack` → exit 0.

## Bug batch (2026-11-28, on top of `a2667c23`)

Reported from screenshots: the right sidebar (bugs3), the editor's chrome, and
branchshift (bs2). Each fix below carries a check that fails without it.

### Shipped and verified

- **Cmd+Z died after a save.** A save clears the draft; while the read that
  follows was in flight the editor's `value` was the older read-view text, so the
  value sync called `model.setValue`, which goes through
  `_setValueFromTextBuffer` and drops every undo item (`monaco-editor` 0.52.2,
  `textModel.js`). Two flushes per save, so the stack was empty.
  `saveDraft` now states the disk's content in the same pass the draft is
  cleared, and the value sync replaces the buffer with
  `model.applyEdits([...full range...])`, which keeps the history.
  Check: `e2e/editor-undo.mjs` (the parent replays the old ordering; the report
  disappears from the buffer with the fix, and Cmd+Z answers with nothing when
  `CodeEditor.tsx` is reverted) plus the save-flow assertions in
  `components/FileViewer.editor.test.mjs`.
- **Completion is Tab's, never Enter's.** `acceptSuggestionOnEnter: "off"`
  (Monaco's default commits a selected suggestion on Enter, so a finished line
  became a word from the list). `tabCompletion: "on"` stays.
  Check: `components/CodeEditor.completion.test.mjs`, and the Enter-breaks-the-line
  measurement in `e2e/editor-undo.mjs`.
- **Markdown preview images flashed and the panel scrolled.** ReactMarkdown
  renders through the *types* in its `components` map; the map was built in the
  render, so every panel tick (auto-save, watcher, save chip, outline) unmounted
  and remounted the document — a mounted `<img>` fetches again, and a replaced
  document moves. The renderers are module-level (`MARKDOWN_PREVIEW_COMPONENTS`)
  over a memoised scope context.
  Check: `e2e/markdown-preview-stability.mjs` measures node identity, the `src`,
  the reader's scroll offset and the outline's geometry; it fails on `HEAD`
  ("the same `<img>` node is on the page…").
- **The outline is a column, not a sheet, and starts open.** The file panel's
  body is a flex row (`.file-viewer-body`); the document is the flexible half
  (`min-width: 0`), `.file-toc` is a 268px column with no `position`, no
  `z-index`, and `tocOpen` defaults to true.
  Check: `components/FileViewer.toc.test.mjs` (rewritten to the sidebar
  contract) and the geometry assertion in `e2e/markdown-preview-stability.mjs`
  (the two boxes do not overlap).
- **A reveal answers in every shell.** The row menu's reveal now reveals in the
  app's tree — ancestors expanded, the row scrolled to the centre and flashed —
  and calls the native Finder reveal in the desktop shell. Before, the web shell
  only expanded (nothing visible when the tree was already open), which is what
  made the item look dead. Rows carry `data-file-path` for it.

### Open, not started

- Nothing from the recorded list is open. The two that remained — branchshift bs2
  and the file-list load speed — are in the third batch below.

### Shipped and verified (2026-11-28, third batch)

- **branchshift bs2.** Three items, and the first and third turned out to be
  presses that did nothing.
  - *The phone's expand button expands.* The shell computed the panel's full-width
    class with `&& !isMobile`, so the button the fork keeps on a phone (the Git
    view cannot live in a short card) set a state the CSS never saw. The phone's
    expanded state is its own (`rightPanelViewportFull` — the viewport, not a
    wider column), carried by the same class the CSS answers, cleared when the
    panel closes and when the shell kind crosses, and the button says the screen
    and the card (`files.expandViewport` / `files.shrinkPanel`, three packs). The
    phone's CSS must carry `!important` to be seen: the panel's phone block pins
    the card with `top: 0 !important`, so the unexpanded `top: 52px` needs the same
    weight to leave the chat's topbar above the card.
    Checks: `e2e/mobile-panel-expand.mjs` (390px: the button in the header row's
    right end, press → viewport, press → card, and an un-fixed pass where the press
    must change nothing) and `components/AppShell.mobile-expand.test.mjs` (the
    shell's rule, the words in three packs, the CSS that has to beat the pin).
  - *The project list says which branch each project is on.* The picker listed
    folders by name; in a worktree setup the names are what the user typed. New
    `GET /api/projects/branches` answers many paths in one request from a 5 s cache,
    and answers a path it may not read exactly like a folder that is not a
    repository. Checks: `lib/project-branches.test.mjs` (8),
    `app/api/projects/branches/route.test.mjs` (5),
    `components/ProjectPicker.branches.test.mjs` (4).
  - *The branch and commit menus open at their row.* `anchorTo` already placed a
    menu at `max(MENU_MARGIN, row.left)`; `e2e/git-menu-alignment.mjs` now measures
    it — three panel widths, every row, the settled box after the pop-in transform,
    and a kebab-anchored pass that reproduces the old placement. Writing it found
    two harness facts: a phone viewport needs `<meta name="viewport">`, and the
    app's stylesheets must be served as three `<link>`s (concatenated, one parse
    error takes the rest down and the phone rules silently stop applying).
- **The file tree asks for a directory once.** `lib/file-listing-cache.ts`
  (fork-owned) puts the tree's listings behind three rules — in flight is enough
  (a second caller joins the running request), a window that ends (15 s, and the
  app invalidates the moment it writes, renames or deletes in a folder; a refusal is
  never cached), a prefetch that is a courtesy (child directories, concurrency 3).
  `FileExplorer.fetchEntries` goes through it, the root listing runs `force` so the
  refresh is never answered from the window, `runFileOp` invalidates the target and
  its tree, an upload invalidates the folder it wrote into, and `__piFileListingCache.stats()`
  tells a probe what was saved.
  Measured on the dev server (Turbopack, this project as the workspace, one open and
  three expansions): **5–6 duplicate requests joined** per open — the development
  double effect and the prefetch's pair, 8 real fetches where the flow asked for 13;
  a prefetched folder's expansion costs **no request of its own** (`hits` 1 → 4
  across three expansions, 56–84 ms); a folder past the prefetch's cap still costs
  its request. The window's first value, 2 s, was the bug: it covered the burst and
  expired before a hand reached the mouse, so a prefetched folder was fetched again.
  The prefetch's caps are the tree's (`PREFETCH_CHILD_DIRS` 6, `PREFETCH_ALL_UNDER`
  12): measured at 25 prefetched requests the open got slower, which is why a home
  directory is not prefetched hundred-wide. Re-expanding stays free the way it was
  (the tree keeps a loaded node's children).
  Checks: `lib/file-listing-cache.test.mjs` (6), `components/FileExplorer.listing-cache.test.mjs` (5).
  `lib/file-tree-visibility.ts` and the list route stay upstream's — the queue is
  the fork's.

### Shipped and verified (2026-11-28, second batch)

- **The Git view is a tab of the right panel's bar.** `GIT_PANEL_TAB_ID` is a
  pinned tab (`kind: "git"`, `badge: changesCount`) beside the file, terminal,
  artifact and side-chat tabs; a chat's bar never gets it. Picking it opens the
  view, picking any other tab hands the content area back, and its `x` hides the
  view without removing the tab. The view stays mounted behind the tab switch
  (the keepalive), so switching tabs is a look away, not a re-read.
  Checks: `components/TabBar.git-tab.test.mjs` (the tab, the count, both
  directions of the exclusion, the keepalive, the badge's ink, the three packs)
  and `e2e/git-tab.mjs` (the real strip with the real CSS: four tabs on one row,
  the count inside the tab and never over the label, every part of every tab —
  glyph, label, dirty dot, count, close `x` — within 1px of the tab's centre
  line, `99+` cap, the click answers). Both are in `npm run test:e2e`.
- **The uncommitted diff's `Access denied` was the path git prints.** The lead
  on record ("the stricter pair resolves real paths while the plain lexical
  check passes") is **not** what splits: `isExistingPathWithinRoots` resolves
  both sides (`resolveRealRoots`), and a live probe of the route over six path
  shapes (modified, non-ASCII, deleted, untracked, link-escape, missing) showed
  read and diff agreeing everywhere. The split is the opposite direction: git
  prints the checkout **resolved** (`git rev-parse --show-toplevel`), the
  allowed roots record the folder the user picked — through a link when the
  project is a linked worktree reached by one. The lexical check the route ran
  first rejected the file the panel had just listed and read.
  `lib/git-diff-access.ts` is now the gate: containment after the links are
  followed, on both sides, walking up to the nearest existing entry for a
  deleted file, and the refusal is one of four named cases
  (`parent-segment`, `outside-root`, `link-escapes-root`, `unresolvable`) so the
  pane can say which. A link inside the project that leaves it is still refused.
  Checks: `lib/git-diff-access.test.mjs` (8 tests, a real `git worktree` under a
  real link), `app/api/git/diff/route.test.mjs` (the linked-worktree request
  answers with its patch; the junction refusal carries its reason),
  `components/FileViewer.diff-denied.test.mjs` (the refusal keeps the diff mode,
  shows the sentence and the path, and the reason sets at both ends stay in
  step). Four sentences, three packs each.
- **Monaco's find widget: one centre line.** The widget is a 33px box Monaco
  lays out by hand — the row carries a 3px top margin, the close `x` is
  absolutely placed 5px down — so a 520px panel measured **three** centre lines
  in one strip (widget 64.5, field 63.5, `x` 61). The row gets the widget's 4px
  gutter, the `x` the symmetric 8.5px of its 16px box. Check:
  `e2e/editor-find.mjs` at 380/520/900px — every part within 1px of the widget's
  centre, the widget inside the editor's box, and a second pass with the rules
  removed that measures the old split, so the probe can see the bug it is for.
  The harness is part of the finding: **Monaco's own stylesheet is what positions
  those parts.** esbuild emits it beside the bundle (`fixture.css`) and a page
  that links only the app's sheets measures the buttons as unstyled 337px blocks,
  one per row — which is what the earlier probe reported as "419px wide, actions
  centred on the second row". Any harness that mounts Monaco must link both
  sheets, in the app's order.
- **The tab's `x` is centred, measured.** The plan asked for the fix; the probe
  says the tab row already centres. The real panel's strip (48px) puts its tab
  bar, every tab, and each tab's glyph, label, dot, count and `x` at centre
  line 24 — in the live app and in `e2e/git-tab.mjs`. That check is now
  registered, so the centring is pinned instead of assumed.

### File listing: the measurement (was "needs a live measurement")

Dev server on 30141, a production build served on 30142 (`PI_WEB_DESKTOP_BUILD`),
and the route handler timed in-process. "Cold" is a fresh server process and a
root never listed before; a true cold *disk* needs `purge` (sudo) and is not in
these numbers.

| what | number |
| --- | --- |
| readdir of a directory (no git) | 0.1–0.3 ms |
| the route's visibility rule, one directory (current) | p50 8.9–16.9 ms |
| the same at the pre-fork baseline `6fcd7d4` (v0.10.0) | p50 8.1–16.3 ms — **the fork costs nothing here** |
| first list request of a fresh production process | 561 ms (one-time route init) |
| the same request, warm | 18–21 ms |
| HTTP, warm, production | 12–26 ms per directory, flat with size |
| panel open, **production** | first tree row 275 ms; 1 list (26 ms) + 1 git/status (36 ms) |
| panel open, **dev** | first tree row 1117–2831 ms; the list and the status each fire **twice** |

Readings, in order of what they cost:

1. The floor is the **git child process**, not the directory: the visibility
   rule runs `git check-ignore` (and `git ls-files` when a name comes back
   ignored) per listing, `lib/file-tree-visibility.ts`. It is ~7 ms per spawn,
   so a listing is 8–17 ms whatever it holds, and 6.8 ms of that is spent
   spawning git **outside a work tree** just to fail. Upstream owns this module
   and the fork's list handler is at parity with the baseline.
2. Dev-mode's **double effect** (React StrictMode) doubles the panel's opening
   pair, and the first request pays the route's first-compile. Production pays
   neither: 275 ms and one request.
3. The remaining user-visible cost is **one request per folder opened**, each
   with its own git spawn, plus the `/api/git/status` that rides every cwd
   change and every `treeRefreshKey` bump.

The fix that follows from the table is a short-TTL, event-invalidated memo of the
git answer per directory in a fork-owned module (the file `lib/file-access.ts`
already caches its roots for 5 s the same way), plus skipping git where there is
no work tree to ask. That keeps `lib/file-tree-visibility.ts` upstream's.

---

# PLAN — Markdown All in One (`wt/md-all-in-one`, 2026-11)

Branch `wt/md-all-in-one`, base `fix/agent-stream-readiness-liveness` at
`5f9bace19493e817acbd34afa02e13c6f8bd8ed7` (verified as the branch tip before the
first edit). Worktree `/Users/lynx/Documents/github/pi-desk-worktrees/wt-md-all-in-one`.

Give the app the user-facing behaviour of the VS Code extension
`yzhang-gh/vscode-markdown` (Markdown All in One), implemented natively on Monaco.
The extension at `/tmp/vscode-markdown` is the reference for behaviour; none of its
code is ported, and nothing VS Code-specific (its `workspace`/`commands`/
`configuration` APIs, its `showWindow` notices, its `substitutionTypes` wasm) is
adopted.

## Acceptance criteria

1. **Implemented.** List editing: Enter continuation for bullet / ordered / CJK
   (`1、`) / task items inside block quotes and outside fenced code; an empty item
   outdents then leaves the list; Shift+Enter inserts a line inside an item;
   Cmd+Enter inserts an item above; Backspace outdents or leaves; Tab and
   Cmd+]/Cmd+[ indent and outdent with the adaptive unit; ordered lists renumber;
   bullet/ordered/task toggles and the marker cycle.
2. **Implemented.** Formatting: bold, italic, strikethrough, code span (wrap and
   unwrap, with the caret/token rules), code block, headings (up / down / cycle,
   ATX and setext, closing hashes), blockquote, horizontal rule, link, image,
   paste-a-URL-over-a-selection-as-a-link, math block.
3. **Implemented.** Table of contents: create, update in place (list-shape +
   similarity gate, `<!-- omit in toc -->`, six slugify modes), section numbering
   add/remove, optional update on save. Tables: the column formatter, all-tables,
   display-width padding for CJK and emoji, the packed delimiter row.
4. **Implemented.** Discoverability: the `pi.markdown.*` command list (palette), the
   toolbar row above a Markdown buffer with its chords, the switches in
   Settings › General, and translated words for every command and every notice.
5. **Verified.** `tsc --noEmit` clean; `npm run lint` introduces no new error or
   warning; the Markdown layer's own tests and the wiring test pass; the full unit
   suite shows no failure introduced by this work (classified against the baseline
   recorded in `PROGRESS.md`).
6. **Verified.** Non-Markdown editor behaviour is untouched: the save command, word
   completion, the heading-level paint, undo history, model lifecycle. A keystroke
   the Markdown layer does not claim reaches the editor's own command.
7. **Implemented.** Documentation: `docs/agents/fork-markdown-editing.md` and its
   entry in `AGENTS.md`.

**Measured (2026-02, this tree).** `tsc --noEmit` clean · `npm run lint` 0 errors /
46 warnings (the baseline count) · `node --experimental-strip-types --test
lib/editor/markdown/*.test.mjs components/MarkdownEditorIntegration.test.mjs`
**214/214** · `lib/i18n/*.test.mjs` **12/12** · `node e2e/markdown-commands.mjs`
passes against the real Monaco · full unit suite **5930 tests / 37 fail**, and the
same 37 names fail on a detached worktree at the base commit `5f9bace1…`
(**5718 / 37**) — the two lists are byte-identical, so nothing here introduced a
failure. Logs: `/tmp/md-suite-full.log`, `/tmp/md-suite-baseline.log`.
Criterion 6 (non-Markdown editor behaviour) rests on the editor e2e set —
`editor-undo`, `editor-layout`, `editor-find`, `file-editor`,
`markdown-editor-ink`, `long-paste` — because this work changed
`components/CodeEditor.tsx`.

# PLAN — the preview's image with no address (`wt/fix-fileviewer-bug`, 2026-02)

**Reported.** A console error opened by the file panel: *An empty string ("") was passed to
the src attribute. This may cause the browser to download the whole page again over the
network*, framed on `ReactMarkdown` inside `TextFileViewer` (`components/FileViewer.tsx`).

**Cause.** A Markdown image reference that names no address reaches the renderer with an empty
`src`, and an `<img src="">` is resolved against the page: the browser refetches the whole page
as an image. Three ways in, all of them documents users really open: written empty (`![]()`,
`![]( )`), written quoted (`![]("")`, which the AST delivers as `%22%22`), and — the common one
in a model-written file — a scheme the URL transform drops, a `data:` URL of inlined bytes.
Three renderers carried the hole: the preview's `MarkdownPreviewImage`, the chat's
`MarkdownImage` (whose `<audio>`/`<video>` branch has the same shape), and the user-message
image gallery, the only one of the three galleries without the `if (!src) return null` its
siblings carry.

**Fix.** One question answered in one place: `markdownImageAddress` (`lib/markdown.ts`) says
which address a reference names — empty for the forms above, the address as written for a real
one, so a file whose name carries quotes (`%22name%22`) keeps it. Every renderer that gets the
empty string renders **no element**, which is React's own advice.

## Acceptance criteria

1. **Verified.** A Markdown document with no-address images previews without the console
   warning and without an element that fetches the page; an image with an address still
   renders through the file API.
2. **Verified.** The chat's renderer applies the same rule to image, audio and video.
3. **Verified.** `tsc --noEmit` clean, `npm run lint` at the baseline count, the file panel's
   and the Markdown renderers' own suites green, and the preview's browser test asserts the
   DOM, not just the code.

**Measured (2026-02, this tree).** `node_modules/.bin/tsc --noEmit` clean · `npm run lint`
**0 errors / 46 warnings** (the baseline count, nothing in a file this change touched) ·
`node --test components/FileViewer.*.test.mjs components/MessageView.test.mjs
components/MarkdownBody.test.mjs lib/markdown.test.mjs
components/fork-extractions.test.mjs` → **245/245** · `node e2e/markdown-preview-stability.mjs`
PASS · `node e2e/ayu-theme.mjs` PASS (the fixture is shared).

## Markdown All in One: parity with `yzhang-gh/vscode-markdown` (2026-02, `wt/fix-md-all-in-one`)

Base `3530c3d0`. The plan's arbiter is the upstream suite itself, imported into
this repository, so "equivalent" is a measured number and not an argument.

Acceptance criteria and their state:

1. **Both implementations understood** — done: the upstream `listEditing.ts`,
   `formatting.ts`, `tableFormatter.ts`, `toc.ts`, `util/slugify.ts` and their test
   suites, against this app's `lib/editor/markdown/*`.
2. **Upstream's behavioural tests available here** — done:
   `scripts/import-upstream-markdown-tests.mjs` (with `--check` for drift) and
   `lib/editor/markdown/upstream/upstream-scenarios.mjs` (120 editor scenarios,
   44 slugify cases, 140 link cases).
3. **A differential compatibility suite** — done: `upstream-compat.test.mjs` runs
   every scenario through the real command layer and the buffer editor;
   `scripts/markdown-compat-report.mjs` prints the table and the failures.
4. **List editing prioritised** — done: 22 + 4 fallback + 29 renumbering scenarios
   pass, including Enter, Tab, Backspace, outdent-to-top, move/copy lines and the
   renumbering that follows each.
5. **Every feature audited** — done: formatting 17/17, blockquotes 4/4, tables
   24/24 (1 intentional difference), TOC 20/21 (1 not representable), slugify
   34/44 (10 = the `zola` mode this app does not ship), link recognition 140/140.
6. **Monaco behaviour verified in the browser** — `e2e/markdown-commands.mjs` plus
   the ink/theme suites, run against the merged tree; results in PROGRESS.md.
7. **Architecture preserved** — done: the pure layer stays Monaco-free, one command
   is one `executeEdits`, the registration gates and the i18n key set are intact
   (the integration test asserts every title key has words).
8. **Quality gates** — `npm test`, `tsc --noEmit`, `npm run lint`, the e2e suite;
   results in PROGRESS.md.
9. **Review, commit, push to `fix/agent-stream-readiness-liveness`** — the last
   step of the task.

Deliberate scope decisions: the rectangular table padding is kept (scored as an
intentional difference); the `zola` slugify mode and `toc.omittedFromToc` are
recorded as gaps, not silently skipped.
# PLAN — background tasks, AI merge levels, `/bg-tasks`, and the Esc "Canceled" (2026-11-29)

**Branch.** `wt/hp3-bg-aimerge-esc` from `d9c8a6ad` ("merge don't auto reload git view and file list").
This branch is a fresh checkout: `npm ci` was run here before anything else.

**Reported.**

1. After a page reload the top bar's background-tasks chip is sometimes **gone while tasks are still
   running**.
2. The Git view's branch menu: rename `AI Merge` → **`AI merge L1 Routine`**, and on conflicts run
   the L1 Routine verification.
3. Add **`AI merge L2 Significant`** — the L2 verification on conflicts.
4. Add **`AI merge L3 High risk`** — the L3 verification on conflicts.
5. Sending the extension command `/bg-tasks` from the composer does **nothing**; it should open the
   app's background-tasks panel.
6. Pressing `Esc` in the right sidebar / editor / Git view raises
   `Runtime Canceled … [browser] unhandledRejection: Canceled: Canceled`, beside
   `no SDK progress for 314s while waiting_model (phase waiting_model, abort disabled)`.

**Levels 2–4 are one decision, not three.** The three labels are the levels of
`docs/merge-verification.md`; git runs the same merge for all of them, so the level belongs to the
**reader's prompt** — `lib/ai-merge.ts` writes the level's own verification block into step 3, and
one `AI_MERGE_LEVELS.map` in the row menu keeps a label from promising a level the prompt does not
ask for.

## Acceptance criteria

1. **Implemented.** The branch row's menu carries `AI merge L1 Routine`, `AI merge L2 Significant`,
   `AI merge L3 High risk`; each runs the same pre-flight-guarded git merge, and a conflicted merge
   starts a session prompted with that level's checks (L1 focused tests + no full suite; L2 focused
   per area + lint/typecheck + the full unit suite once on the merged tree + integration; L3
   baseline + full suite + integration/E2E/build + failure classification). A clean merge and a
   refusal are worded the same at every level.
2. **Verified.** The chip shows whenever the conversation has background tasks, across a reload,
   including when the running tasks belong to a conversation the page has not opened yet.
3. **Verified.** Sending `/bg-tasks` opens the background-tasks panel; no pi-web-only field is added
   to the extension API.
4. **Verified.** `Esc` in the right sidebar, the editor and the Git view raises no
   `unhandledRejection: Canceled`; the abort that Esc causes is caught where it is started.
5. **Verified.** `node_modules/.bin/tsc --noEmit` clean, `npm run lint` at the baseline count, the
   touched areas' suites green (`lib/ai-merge.test.mjs`,
   `components/git/branch/BranchSidebar.ai-merge.test.mjs`, the i18n gates, plus the background-tasks
   and keyboard suites the investigations name), and the checks that did not run are named.

---

# PLAN — the panel's file list, its editors, and what Save may promise (2026-11, `wt/bg-file-scroll`)

Base `ae66b10f` on `test-merge/test-merge-pi-desk-main`. Scope is the panel's file work: the file
list after a reload, the project's own row, the Markdown toolbar's replacement, the new file and the
browser-picked file's Save, the dirty tab's layout, the Git tab's pin, the row menus, the Markdown
list keys, and the syntax colouring race. Level 2 per `docs/merge-verification.md` (shared state in
the panel record, a new save rule, several components). Node `v24.22.1`.

## Acceptance criteria

1. **A list that is opened fills.** The tree asks for the folder once, survives its own re-run, a
   StrictMode double mount, and the locale arriving after the first paint; a superseded answer never
   paints. Status: **verified** in Chromium by `e2e/file-list-restore.mjs` (restore asks and fills;
   a warm reopen asks for nothing; a remount asks once).
2. **The project has a row.** The tree's top names the folder it is showing, opens by default, and
   the root is never listed a second time. Status: **verified** (`e2e/file-list-restore.mjs`,
   `components/panel-file-workflow.test.mjs`).
3. **The list header promises nothing.** The filter box that filtered nothing is gone; the row names
   the list and opens the search that works. Status: **verified** (source assertions).
4. **A right-click is answered.** File rows, branch, tag and commit rows open the app's own menu at
   the pointer. Status: **verified** (`e2e/file-list-restore.mjs` for the tree; source assertions
   plus `components/git/panel-reports.test.mjs` for the Git rows).
5. **Save says what it can do.** A scratch buffer asks for a place; a browser-picked file with a
   handle writes back, without one asks again; a file with a path auto-saves. The word on the
   control follows the rule. Status: **verified** in Chromium by `e2e/file-save-lifecycle.mjs`
   (including "the scratch buffer never reaches the files API").
6. **An open editor's Ctrl+S is answered once**, by the editor, in the document under the caret.
   Status: **verified** (`e2e/file-save-lifecycle.mjs` plus the source assertions on the listener's
   scope and `onSave`'s routing).
7. **The Markdown commands are reachable without a strip.** One header row, a menu of the registry's
   own rows, refusals on the notice shelf. Status: **verified** (`e2e/markdown-commands.mjs`,
   `components/MarkdownEditorIntegration.test.mjs`).
8. **Enter under a list item keeps the prose where it is.** Status: **verified**
   (`lib/editor/markdown/lists.test.mjs`, nested, tab-indented and wrapped).
9. **A tab's dot does not shove its neighbours; the Git tab is not a drag target; clicking the Git
   tab that is showing closes the view.** Status: **verified** (`e2e/git-tab.mjs`,
   `lib/panel-tab-order.test.mjs`).
10. **No React hook order change, no crash, no leaked registration.** Status: **verified** — the
    viewer's hooks all sit above its early returns (source assertion), `tsc --noEmit` clean,
    `npm run lint` 0 errors, `npm run build` clean, the unit suite and the browser suites as
    recorded in `PROGRESS.md`.
