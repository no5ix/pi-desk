# DECISIONS — mission: whole-project optimization (wt/optimization-whole-project)

Decision log starts empty; entries will be appended as fixes are taken. Content below inherited from other tasks.

---

# (Inherited) DECISIONS — the pi-desk runtime is a daemon: `npm ci` never stops it

Branch `wt/runtime-reinstall-safe`, base `cf7450eef0fb41f81a7ecec01e6f139b4a9d79b4`.

## The runtime is the user's daemon; a drift is a report, never a gate and never an exit

**Decision.** Nothing that touches the install tree ends the runtime: not `npm run ci:safe`, not
`ensureRuntime`, not the runtime's own install guard. The guard classifies the tree and reports; the
host keeps answering reads **and** mutating calls through a drift; the supervisor adopts a live runtime
drifted included. `runtime_shutting_down` is reserved for a shutdown.

**Why.** The user runs `npm ci` many times a day and needs their agents served. The branch's own previous
commit (`cf7450ee`, "an install retires the runtime that outlived it") made the daemon kill itself, and
the user's transcript shows the cost: a shutdown with **six agent runs active**, over rewrites that
changed nothing, and a `--keep-runtime` flag that could not work because two separate killers were
involved. `AGENTS.md` carried the old rule as a hard rule; it is rewritten, with the measured hazard
still recorded (the lazy-`import()` failure, `/health` answered from memory) so the reason for the
fingerprint survives the reversal.

**The trade, stated.** A runtime on an old tree that lazily imports a package whose **version** moved
picks up the new version's code inside an old process. That is the hazard the retirement used to avoid,
and it is now accepted: the process is not killed, so the user's agents survive; the report (`degraded`,
`installDrift` naming `npm run dev:stop`) tells them the tree moved and what to do. The park
(`node_modules` moved aside by one `rename`, not deleted in place) keeps the old tree's bytes resolvable
for the window that matters.

## `severity: "none"` is the point: the receipt's bytes, not just its inode

**Decision.** The stamp compares npm's receipt **sha256 bytes** (plus inode, size, app version). An
identical rewrite re-baselines and says nothing; a content change is news; the receipt's absence is
`transient` until it outlasts `INSTALL_GUARD_TRANSIENT_MS`.

**Why.** Measured in the user's runtime log: the receipt is `434098 bytes` at every boot, a new inode
every time. `npm ci` from an unchanged lockfile is the common case, and an inode-only rule called it a
reason to stop a working daemon. The receipt's `packages` map carries version, resolved target and
`integrity` for every installed package, so equal bytes is a claim the runtime can honestly make about
the code it loads lazily, including the native payload `bin/prepare-terminal.js` stages in `postinstall`
(its inputs are that same set).

## `--stop-runtime` replaces `--keep-runtime`, and npm's swallowed flags are read back

**Decision.** `npm run ci:safe` leaves the runtime running by default; `--stop-runtime` is the opt-in;
`--keep-runtime` is accepted as a labelled no-op. Flags are also read from `npm_config_*`, and the run
prints its resolved options on the first line. `--force` stays argv-only because npm owns `force`.

**Why.** npm 11 parses `npm run ci:safe --stop-runtime` as its own config: the user's transcript shows
`npm warn Unknown cli config "--keep-runtime"` above a banner of `node scripts/reinstall-deps.mjs` with
nothing after it, and the flag that meant "keep" produced a stop. Reproduced in `/tmp/npm-arg-probe`
(`argv: []` without the separator, `argv: ["--keep-runtime"]` with it). A flag that silently disappears
into the destructive default is the bug; the fallback plus the printed options make it visible.

## Two defects found while verifying, fixed in this branch

- **The sweep never removed a previous run's parked tree.** `listParked` answers bare names, the sweep
  fed them to `rmSync … force: true`, which succeeds on a path that does not exist relative to the
  process cwd. Pinned by a test that leaves a `node_modules.trash-*` tree and asserts it is gone.
- **The park name was doubled** (`node_modules.node_modules.trash-…`), which is why only the exact path
  the run had just made was ever swept. The name is now `node_modules.trash-<stamp>`.

## Not folded in: the test command's strip-only mode

**Decision.** Leave `npm test` as `node --experimental-strip-types`. Verification of the runtime suites
here used `--experimental-transform-types`.

**Why.** Strip-only mode refuses a TS parameter property, and the repo uses them in ~20 places
(`lib/runtime-client.ts`, `lib/shell-words.ts`, `lib/mcp-host.ts`, `lib/git/**`, …), so
`runtime/runtime-ownership.test.mjs` — the suite that pins the socket-ownership and install-tree rules —
does not run under the repo's own command on Node 24. Verified identical at HEAD via
`git worktree add --detach /tmp/pi-baseline-reinstall HEAD`. Changing the test command moves every suite
and every CI job: a separate, deliberate change, not a passenger in a runtime-behaviour branch.

---

# Inherited, from another merge (kept for history, not this task)

# DECISIONS — merged: `wt/dt1-left-right-independent` into `test-merge/test-merge-pi-desk-main`

## The right panel answers to the panel, and a chat is not a veto over it

**Decision.** The conflict in `components/AppShell.tsx` was taken with the incoming's shape: the
strip's `+` rows (a shell, a file, a folder) follow `panelCwd`, and no `isChat` gate returns. The
target's chat gates stay where they are the conversation's own —
`onAtMention`/`onMentionLines`, `setArtifactOpener`, `handleOpenFile`'s path rule, project trust,
the branch chip, the worktree bar — and the chat's "no shell" rule stays the server's
(`lib/chat-workspace-policy.ts`).

**Reason.** The two sides were not two algorithms for one behaviour: the target gated the menu rows
because they were the *conversation's* workbench rows (`cwd = visibleProjectCwd`, and a chat
refuses a shell, a project switch, and any path outside its folder). The incoming moved those rows
onto a folder the conversation does not own, and rewrote `AppShell.chat-workspace.test.mjs` to say
so; keeping the gate would have re-coupled the panel to the conversation and left the menu offering
nothing in the panel's most common state (a chat, a panel with its own folder, a reader who just
wants a shell).

**Alternatives considered.** Keep the gate and let the panel's folder decide: it would mean a chat
whose panel owns a folder still cannot open a shell there, i.e. the panel is the chat's after all —
the feature, undone. Gate only the shell row: the shell is the one row the chat policy names, and
it is the row the panel has always needed; the panel's shell is a PTY in the panel's folder, never
an agent tool, so the chat policy is not the thing that governs it.

**Trade-off.** The app-level guard in front of a chat's panel shell is gone: a chat's panel can now
open a terminal in the folder the panel owns. What still refuses a *chat* from touching the
machine through tools is the server (`lib/chat-workspace-policy.ts`, `lib/chat-shell-block.ts`),
and `handleOpenFile` still refuses any path outside the chat's folder and outside the panel's
folder. Documented in `docs/agents/fork-chat-workspace.md` and in the incoming's `AGENTS.md`
hard-rule bullet, so the next merge of this region reads a rule, not a missing gate.

## Inside the panel-owned menu, the target's browser `Open File` row stays enabled

**Decision.** The incoming's `disabled: !desktopMode` + `openFileNeedsDesktop` row is replaced by
the target's `disabled: false` row with the two-shape title (`openFileTitle` / `openFileBrowserTitle`).

**Reason.** The target's `wt/hp2-open-file-header` work made the web's row real: the device's own
sheet answers with bytes and a name, the editor holds it, and a save writes back through the handle
where the browser hands one out. The incoming's row predates it and only existed to explain that
another app was needed. Its own test comment says the row must not be a pointer at another app.

**Trade-off.** `tabBar.openFileNeedsDesktop` is now an unused locale key in three languages. It is
kept: one asserted-absent string in `AppShell.open-anything.test.mjs` reads it, and a locale key
costs nothing while its sentence may be wanted by a native dialog later.

## Restating the assertion the branch left red, not deleting it

**Decision.** `hooks/useAgentSession.test.mjs` keeps its subject and swaps one side assertion for
the new contract in both directions: `doesNotMatch` that the project switch empties the panel's
tabs, `match` that it still calls `restoreWorkspaceContext(newProject, cwd)`.

**Reason.** The branch removed the behaviour and left that line red on its own branch (measured:
passes at `10d2a3a9`, fails at `ce496cff`). Deleting the assertion would lose the rule; keeping it
would make the merged tree lie. Naming both halves is what stops the old reset coming back through
a later merge, and the switch's own job (restore the conversation) stays asserted.

## Level 1, read from the merge's shape

Two conflicted files, one hunk each, and both are the *same* collision — one menu, described twice.
Everything else auto-merged, the manifest is untouched, and the incoming's feature is a state
record with its own suite (`lib/panel-workspace.test.mjs`). The target's newer work in the touched
files (`CodeEditor`, `FileViewer`, `ChatWindow`, `useDesktopWorkspaceTabs`) is asserted by suites
that ran. Trade-off accepted: no full unit suite, in exchange for 78 files / 515 focused tests,
typecheck, lint, and two Chromium specs on the built app that drive the resolved menu and the panel.

---

# DECISIONS — merged: `wt/hp2-open-file-header` into `test-merge/test-merge-pi-desk-main`

## Level 1, read from the merge's shape

The incoming is one feature (the file editor) and the conflicts say so: seven files, and
every code conflict is an `import` list plus one test-side slicing rule. The target's work
since the base — the app grammars, the `Source` Prism window, the Markdown `Selection`
orientation — lives in the bodies those imports attach to, and nothing in the incoming
re-implements them. Trade-off accepted: no full suite on the merged tree, in exchange for
the focused suites, the menu rule, and four browser specs that drive the two files the
merge touched.

## A union, not a choice, where two features share an import line

`CodeEditor.tsx` and `FileViewer.tsx` conflicted only in their imports. Taking one side
would drop a feature: the target's app-grammar registration, or the incoming's
version-stamp/auto-save/document-identity calls. Both were kept, and each side's use sites
were re-read in the merged file (the Prism window at its four use sites, the save base in
the auto-save wiring) so the resolution is checked by the file, not by the marker
removal.

## The language test keeps the target's rules and the incoming's slicing

The target added a test that every language the panel names has a grammar (Monaco, the
map, or an app grammar). The incoming rewrote the older test's slicing because it inserted
a second list between `LANGUAGES_WITHOUT_TOKENIZER` and `loadedLanguages`. Both are kept:
the target's assertion, the target's name, the incoming's slice-to-closing-bracket. Taking
the target's slice would have made the tokenizer-list assertion read the language menu's
internal ids — a check that fails for the wrong reason.

## The incoming's red line is fixed by adding the reader's click

The ink spec asserts the outline's six rows wear the six heading inks. The incoming closed
the outline by default — a product decision, recorded in its own plan, and the header's
whole point — and never ran the spec. The choice was between the spec and the default.
Removing the outline assertions would delete the target's colouring protection; opening the
outline is one click, the same one a reader makes, and the click is itself asserted (a
missing toggle, or a column that opens itself, now fails the check). The default stays
closed.

## The journals are not reshuffled

Both sides' sections are kept in file order under a `---`, newest first. `PLAN.md` is the
one exception: both parents carried the inherited
`wt/vsc-jb-compare-find-split` heading immediately above the conflict, and the incoming
had renamed it `(inherited)`. The heading is stated once, in the incoming's wording, as the
title of the shared body under it.

---
# DECISIONS — Settings › Editor, all of Monaco (`wt-monaco-conf-expose`)

## The generated table is the contract, not a convenience
`scripts/generate-monaco-keys.mjs` reads the installed `monaco-editor` (the `KeyCode`
enum, the scan-code table, the modifier-bit annotations, every command's label and
default chord, the option schema) and writes `lib/editor/settings/monaco-generated.ts`;
`monaco-generated.test.mjs` regenerates it and fails on any byte of drift. Trade-off:
the file is 4 000 lines of machine-written data nobody reads line by line, and a Monaco
bump moves it. Chosen over a hand-written list because a hand-written list describes an
editor that is not installed: the option count (283 documented), the key-code count (130)
and the default chords (228) cannot be kept by hand, and the fork's own history shows
"the list drifted" as the failure mode. A narrowing of what Monaco documents is allowed
only with a sentence in `EDITOR_OPTION_EXCLUSIONS`, which `monaco-source.test.mjs`
enforces in both directions.

## Row labels derived, translation optional
249 rows, and the label is spelled from the id (`editor.guides.bracketPairs` → "Guides
bracket pairs") with the id printed under every row. Trade-off: the label is not the
wording VS Code's UI uses. Rejected: a 249-entry translation table in three locales,
which drifts with the generator and whose absence shows up as a missing-translation
warning; the page looks `editor.setting.<key>` up directly and falls back, so a language
can name the rows it cares about and nothing warns.

## An unbind is a rule at a chord, not `key: null` at a command
`KeybindingResolver.handleRemovals` reads the `-command` form, and it is the only way to
silence one chord of a command that has two (`f8`, `shift+f8`). Rejected: `key: null`,
which is VS Code's *unbound* marker at the command and cannot be chord-specific.

## `keybindingRulesOf` emits the user's entries, and nothing else
Pi Desk's `pi.editor.save`/`pi.editor.find` and the Markdown commands carry their chords
on their `addAction` registrations. Trade-off: two registration paths for keys, which
the page has to explain in words ("the editor's own commands", "the Markdown feature").
Rejected: re-registering those chords as dynamic rules too — two rules of equal weight
on one key, where the winner is the order the registrations ran. This is the class of bug
`apply.test.mjs` and the e2e's resolver probe are built to see.

## Indentation: the model is the write target, the editor options are not
The first version put a `*.ts` `tabSize` layer into `editor.updateOptions`. Measured in
the browser with two editors open: the model service applies the page's shared
configuration to every model, so the Markdown editor's numbers won and the TypeScript
buffer came out `tabSize 5`, on tabs. The rule now: editor options carry the **Global**
layer's indentation only; a language/files layer that names the indentation keys is
written into that file's model; the registration listens to `model.onDidChangeOptions`
and writes its numbers back when they differ; a removed layer hands the model back with
`model.detectIndentation(defaults)`. Trade-off: the app writes into a model, the surface
Monaco's detection also writes, so the two must be kept honest by the equality guard
(an equal `updateOptions` is a no-op, so there is no ping-pong). Rejected: giving up the
per-file layer, which is the setting users of VS Code's per-language indentation expect.

## `default: null` means "the app writes nothing"
For the options whose source default is not a literal (font family, line height,
lightbulb mode), the row shows "Automatic — Monaco decides" and `editorDefaultsRecord()`
omits the key. Trade-off: a row whose value is not a number. Chosen over inventing a
platform default the app would then send to every platform.

## Union-typed options are declared, with Monaco's own words
`editor.quickSuggestions` (`boolean | "immediate"`), `editor.unicodeHighlight.*`
(`boolean | "inherit"`), `editor.lightbulb.enabled` and `editor.gotoLocation.multiple*`
are typed as unions in the schema, so the generator's enum is empty. The catalog declares
the value lists from Monaco's own words (`"true"`, `"false"`, `"immediate"`, `"inherit"`,
`"on"`, `"onCode"`, `"peek"`, `"gotoAndPeek"`, `"goto"`), stored as strings and converted
on the way to Monaco. Trade-off: four declared lists that a Monaco bump has to keep in
step; `monaco-source.test.mjs` checks the values against the schema's enum whenever the
schema has one.

## Pi Desk's defaults follow the shipped editor, with one exception
Minimap off, `tabSize` 2, `acceptSuggestionOnEnter` off, `tabCompletion` on,
`wordBasedSuggestions` off, ruler lanes 0 — the values `CodeEditor.tsx` used to hard-code,
so an upgrade changes nothing. `editor.detectIndentation` is the exception: it moves from
the old hard-coded `false` to Monaco's own default (`true`), because the indentation rule
this feature documents is only meaningful with detection on, and the browser measurement
showed the old value silently overwriting files that use tabs.

## Storage is the device's, like the Markdown switches
Two pref keys (`pi-web:editor-settings`, `pi-web:editor-keybindings`), read and written
only by `store.ts`/`keybindings.ts`, events for the same window plus the cross-tab
`storage` event. Rejected: the desktop's theme mirror (`set_ui_theme`), which pushes
state between the shell and the WebView — the editor's typing conventions belong to the
machine that types on them, and a sync would move a `tabSize` between machines the user
never asked to align.

## One Settings entry, and the keyboard inside it
The task's one-category rule, and the reason it is written into a structural test
(`EditorSettings.section.test.mjs`) rather than left to the review: a second sidebar row
for shortcuts is one line to add, and the two pages share a record.

## The page-scoped sync is not an editor's handle to release
`syncMonacoWithEditorSettings(monaco)` is one subscription per Monaco module and returns
the same stop to every editor that mounts. The create path initially put that stop in the
editor's cleanup list, so closing one file's viewer unsubscribed the page and the editors
still open stopped following the record. Trade-off: the subscription now lives as long as
the page, and its keybinding registrations are never torn down while the page is open —
which is where they belong, because the keyboard service is page-global too. Rejected:
reference-counting the sync per editor, for a subscription whose lifetime is the module's.

## The old option block became a parity table, not a memory
The 45-line literal in `CodeEditor.tsx` was deleted in favour of the record, and the
temptation was to describe the old values in prose. Chosen instead:
`lib/editor/settings/catalog.defaults.test.mjs` carries them as `SHIPPED` and asserts the
object Monaco is handed (`monacoOptionsFor(EMPTY_SETTINGS_FILE, {})`) equals it, key by key.
It found six drifts the moment it ran — `automaticLayout`, `renderLineHighlight`,
`renderControlCharacters`, `bracketPairColorization.enabled`, `multiCursorModifier`,
`editor.unicodeHighlight.{ambiguousCharacters,invisibleCharacters}` — two of them visible
(an editor that stops following its panel; look-alike squiggles on every CJK file). The
table is 46 keys, and the rule it encodes is that the app declares a default only where it
means to differ from the installed Monaco, so a bump moves the editor **in a failing test**.

## The four guards moved to the record's payload; nothing was deleted
`CodeEditor.completion`, `FileViewer.editor` (×2), `MarkdownEditorIntegration` (×2) and
`workspace-search` asserted literals inside `CodeEditor.tsx` — `tabCompletion: "on"`,
`wordBasedSuggestions: "off"`, `monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS`.
The wiring the task asked for moves all of that into the record, so the assertion is now
made on the payload the editor is created with and on the record's default chords
(`mod+s`, `mod+f`). Rejected: deleting the assertions (the intent is real — a typist's
Tab, Enter as a newline, ⌘S as the app's save), and keeping the literals in the component
(a setting the record cannot reach is a setting the user cannot change, which is the
feature).

## The name fields are `AppCombobox`, not `<datalist>`
The layer name needs free text (a language Monaco has no name for, a glob) with
suggestions. A `<datalist>` is one line and is the app's own forbidden control
(`scripts/ui-menu-consistency.test.mjs`), because the OS paints it. `AppCombobox` is the
app's control for exactly this case, and the test that failed is the reason it is here.

## A suite read through a pipe is not a result
The first "full suite exit 0" in this file came from `npm test | tail -40`: the exit code
was `tail`'s, and 37 failures sat behind it. Every run from here prints its own exit code
and writes to a file. Trade-off: the terminal shows less. The baseline in a clean worktree
is what makes "did my tree break it" answerable at all.

## The e2e tolerates one page error, with its measurement attached
`Uncaught [object Event]` from Monaco's `Emitter.unexpectedErrorHandler` appears in a
page that hosts Monaco. Measured against the pre-task `CodeEditor` in the same harness,
same Monaco line, none of this feature loaded. The file allows that signature and fails
on anything new; silencing the check entirely was rejected, because the same handler is
exactly where a real regression in this feature would surface.

---

# Inherited decisions (previous task, superseded)

# DECISIONS — merged: `wt/fix-md-list` into `test-merge/test-merge-pi-desk-main`

## Level 1, on the file the merge touches, not on its size
Ten lines in one component, one of them a comment about a constructor's argument names. The shape is
what sets the level: no shared runtime, no session lifecycle, no persistence, no dependency, no
lockfile (`sha256 88a2e68b…` at the base, on both parents and on the merged tree), no CSS, no security
boundary, no build file. The only risk in the merge is the one file both branches rewrote,
`components/CodeEditor.tsx`, and the combined diff (`git show --cc`) shows the incoming hunk
(`makeCursor`) and the target's (the tokenizer loader) sit 470 lines apart. Trade-off accepted: the
full unit suite does not run, and in its place is the 669-test set that covers the Markdown layer, its
callers, the colouring engine that shares this file, and the fork's guards, plus typecheck, lint and
the Markdown E2E in real Monaco.

## The merge measured in Monaco what the incoming branch could not measure
The incoming branch's own journal says its `node_modules` is absent, so `tsc --noEmit`, `npm run lint`,
`npm test`, its own structural test and `e2e/markdown-commands.mjs` **never ran there** — it verified
the fix by evaluating its regexes against the file and reproducing the arithmetic in plain Node. The
merged tree is the first tree that can run any of it, so the merge ran all of it, and added one
measurement the branch listed as "the check to run next": a scratch harness
(`test-results/md-list-bu.mjs`, gitignored) that drags the mouse bottom-up through the real editor,
clicks the toolbar's bulleted list, and reads the selection back — against the merged file **and**
against `HEAD^1:components/CodeEditor.tsx`. Merged: the list lands and the range survives (lines
0-4, 31 characters). Pre-fix: the list lands and the range is gone (lines 0-0, 0 characters). A green
test that has never been red proves nothing; this one is red on the tree before the merge.

**Trade-off, and its edge.** The harness is not committed. The committed pin stays the structural
expectation the branch added, because a browser scenario for the cursor factory belongs to
`e2e/markdown-commands.fixture.jsx` in a change of its own, with the list-key scenarios — not smuggled
into a merge commit. `BLOCKERS.md` prints that the browser-level scenario is not in the committed
suite, so the next Markdown task can add it knowingly.

## The journals stay where each branch put them
The incoming branch **appended** its follow-up section to the end of `PROGRESS.md` (from line 3527) and
`DECISIONS.md`; this branch prepends. Auto-merge kept both texts byte-identical, which is the same
rule recorded in the previous merge: a merge commit's diff is read for code, so it must not carry a
reshuffled 3 600-line journal.

# DECISIONS — merged: `wt/hp1-cmp-highlight` into `test-merge/test-merge-pi-desk-main`
## Level 1, read from the merge's shape and not from the line count
1 739 insertions across 23 files is one surface: the file panel and the two engines that colour a
file. `package.json` and `package-lock.json` did not move, so nothing is re-resolved and the recorded
lint baseline stays comparable (`sha256 88a2e68b…42aeb` on base, both parents and the merged tree).
No shared runtime, no session lifecycle, no persistence, no security boundary, no build file; the CSS
is one additive class. Trade-off accepted: the full unit suite does not run, and in its place is the
narrowest set that can actually fail this feature — the window's and the grammars' own suites, the
viewer and loader suites, the panel-body-kinds guard for the compare fix, the fork-extraction guards,
typecheck, lint, and three browser E2E.

## The E2E ran, because the incoming branch measured nothing
`wt/hp1-cmp-highlight` carries no journal entry for its own three commits — the top of its
`PROGRESS.md` is the `3530c3d0` fast-forward record. A clean auto-merge over a target that rewrote the
same two components is therefore not evidence, and a unit test cannot say what ink a token ends up in.
`e2e/ayu-theme.mjs`, `e2e/markdown-editor-ink.mjs` and `e2e/markdown-commands.mjs` are self-contained
(esbuild bundles the fixture, the script serves it on its own port), so they cost a bundle and not a
`next build`, do not contend with a dev server's `.next/dev/lock`, and they are the only checks here
that measure Monaco — the app's own JSON grammar on canvas and the comparison tab as pixels.

## Generated code is checked by regenerating it, not by reading it
`lib/editor/ayu-monokai.ts` is generated from the vendored theme plus the grammars, and a merge is
exactly the event that can leave it behind its inputs: the target added ink roles, the incoming added
grammars that emit scopes. Running `scripts/build-ayu-monokai.mjs` and comparing byte for byte is
cheaper than any test and finds the failure no test would (a stale generated theme paints the editor
from the old palette in ways the CSS tests cannot see). It came out identical, so the merge ships no
regeneration and the check is recorded as evidence.

## Loader paths are verified on disk, because the loader swallows the failure
`LANGUAGE_LOADERS` grew four specifiers and one alias (`c` → `cpp.contribution`). A typo there is
caught by the loader's `.catch()`, leaves the language out of `loadedLanguages`, and reaches the
reader as a flat file — the exact symptom this branch exists to remove. So all 36 Monaco
`basic-languages` specifiers were resolved against `node_modules`, and
`components/code-editor-language-loading.test.mjs` keeps the map's shape honest in CI.

## `AGENTS.md`'s file list was left alone
The merged theme/panel entry in `AGENTS.md` names `lib/editor/ayu-monokai.ts`,
`scripts/build-ayu-monokai.mjs`, `components/CodeEditor.tsx` and `components/FileViewer.tsx`, and the
merge adds three files that entry should name (`lib/editor/app-grammars.ts`,
`lib/editor/language.ts`, `lib/source-highlight-window.ts`). It was not edited here: the merge commit
stays exactly the reviewed source delta plus this branch's journals, and `AGENTS.md` is a file
`next dev` rewrites, so mixing a hand edit into a merge commit is how a generated block lands in a
merge diff. Carried as the one open doc item in `BLOCKERS.md`.

## The journals are not reshuffled
This section and its siblings are prepended. Nothing below was reworded, renumbered or moved, so every
older citation in these files (`PROGRESS.md` at `3530c3d0`, the tail families, the declined upstream
UI) keeps its meaning; the line numbers of the previous entry are recorded in `PLAN.md`.
# DECISIONS — merged: `wt/fix-md-all-in-one` into `test-merge/test-merge-pi-desk-main`

## Level 1, on the merge's shape, not on the diff's size
8 130 insertions look like a Level 2 merge, and the number is the wrong thing to read: 5 726 of them
are `lib/editor/markdown/upstream/upstream-scenarios.mjs`, generated data, and the human-written
change is one pure layer plus its harness. Nothing shared is touched — no `lib/rpc-manager`, no
session file, no persistence, no dependency, no lockfile (`sha256 88a2e68b…` on both sides), no CSS,
no security boundary. Trade-off accepted: the full unit suite does not run, and in its place is the
narrowest gate that can actually fail this feature — the imported reference suite, the layer's own
suites, the fork-ownership/extraction guards, typecheck, lint, and the editor E2E.

## The E2E ran, because it costs a bundle and not a build
`e2e/markdown-commands.mjs` is self-contained: esbuild bundles the fixture and the script serves it on
its own port, so it needs no `next build` and does not contend with a dev server's `.next/dev/lock`.
For a change whose whole point is what Monaco does with the layer's answer — the Tab gate, the chord
weights, the caret, one undo per command — a pure-layer run would have proved the arithmetic and
nothing else, so it ran.

## The journals are not reshuffled
The incoming branch appended its sections to the end of `PLAN.md`/`PROGRESS.md`; this branch prepends.
Moving the incoming sections up would have put a whole-file reshuffle into a merge commit whose diff
reviewers read for code. Chosen: prepend the merge's section, keep both branches' text byte-identical,
and name the incoming sections' line numbers at the top. Cost: the file reads newest-first except for
the incoming task, which is findable by the pointer.

## The reference's chords, kept where the editor cannot be beaten
`shift+enter` and the old `cmd+enter`-inserts-above chord are dropped, and `cmd+enter` becomes
insert-below — the reference's mapping. Move/copy-line commands ship with **no** chord: measured in
Monaco, an `addAction` keybinding sits under `editor.action.moveLinesUpAction`, so `alt+up` never
reaches the Markdown command, and winning the chord with `addCommand` would take `alt+up`/`alt+down`
from the suggestion widget, which the registration gate cannot condition on (no context keys for "the
widget is open"). A palette command that renumbers is honest; a chord that fails inside a popup is a
trap — and the reference does not renumber on a line move at all, so the editor's own `alt+up` here
already matches it.

---

# DECISIONS — the file editor task (`wt/hp2-open-file-header`)

1. **Compare an opaque version string, not a timestamp.** The read, the meta, the watcher's
   frame and the write's answer all carry `version` (`lib/file-version-stamp.ts`), built by
   the server from `trunc(mtimeMs)` and size, and compared by equality. Trade-off: a version
   is opaque, so the ordering questions ("is this answer older than my base?") are answered
   by `mtimeMs` where a one-millisecond rounding difference is harmless, and by the version
   where a refusal is decided. Considered and declined: keeping millisecond arithmetic with
   a tolerance — the app has three print forms of a float and the tolerance has to be
   guessed, and a tolerance in a conflict guard is a hole in the protection the guard
   exists for.
2. **The legacy `baseMtime` shape is kept, and it rounds on both sides.** The file list and
   any client that has not been updated send `stat.mtime.toISOString()`, and Node builds
   that Date by rounding. So `diskMovedPast` rounds both sides for that shape and the
   endpoints print the modification time through one function (`mtimeIso`). Trade-off: the
   old shape stays a second rule; the alternative was to break the workspace-replace
   caller's protection in the same commit.
3. **A self-write is a hint, not a decision.** `lib/file-self-writes.ts` records the path
   and version this server wrote, the watch frame carries `self`, and the viewer decides —
   a second window's save is a real outside change to this one, and the version comparison
   catches it. The registry is bounded and short-lived. Declined: dropping the change event
   in the server, which would have hidden a real change from a second viewer.
4. **A temp file's tab is converted, never replaced.** The tab keeps its id, so the Monaco
   model, the caret, the undo stack and the stored view state all stay attached. The tab
   stays dirty, because a save through a native panel is not the app's write and the
   buffer on screen is the authority. Trade-off: a converted tab shows an unsaved mark for
   bytes that are on disk; the reverse (clearing it) loses the reader's edits the moment the
   panel's file and the buffer differ.
5. **The document's key is the tab id, not the path.** Two tabs on one path, a temp buffer
   with no path, and a browser-picked file with no path all need a model and a position of
   their own. Trade-off: a converted temp tab keeps the id it was born with, so its stored
   position follows the document, not the filename.
6. **The editor records its place as the reader moves; the unmount is not the moment.**
   Measured: at unmount Monaco's layout has already shrunk with the panel and the caret is
   kept visible inside it, so a state captured there names a scroll the reader never had
   (three lines off, on a document with wrapped rows). So: write on scroll and caret change
   (100 ms trailing) and immediately on blur — clicking a tab bar row blurs the editor —
   and do not write at unmount. Trade-off: the last 100 ms of a fling scroll can be lost
   when the tab is switched inside it; the position kept is at worst a fraction of a page
   away, against the three-line shift the unmount write produced every time.
7. **The language list is Monaco's registry, filtered.** An id the menu offers is an id the
   editor can be told; a hand-written table drifts from the bundle. Trade-off: the list is
   long, so the menu carries a filter box that matches the display name and the id.
8. **A language or indentation choice is a document's, stored on the tab; a conversion is an
   edit.** Setting a language re-colours the file and marks nothing dirty. "Convert
   indentation" rewrites the buffer as one undoable edit and marks the tab dirty, because
   re-indenting a file is a decision about the file.
9. **The header's height is a pointer-tier rule: 29px, with 44px kept on `pointer: coarse`.**
   The mode buttons are 44px for a thumb, and a 29px row around a 44px control clips its own
   buttons. The metadata caption went out of the header and onto the name's tooltip, so the
   facts are one hover away and the row's width belongs to the name.
10. **The client module is `lib/browser-file-open.ts`, not `lib/browser-open.ts`.**
   `lib/browser-open.js` is a tracked module this app has had since the launcher work: it
   opens the loopback UI in the system browser, it `require("child_process")`, and
   `scripts/web-package-layout.test.mjs` ships it in the web package. Naming my client
   module `lib/browser-open.ts` put a TypeScript sibling beside it, webpack preferred the
   `.js`, and the production build died on `Module not found: Can't resolve
   'child_process'` imported by `components/AppShell.tsx`. A client module needs a name the
   server module does not already own; the collision is invisible to `tsc` (it prefers
   `.ts`) and to the unit tests (they import `./x.ts` explicitly), and visible only to the
   build.
11. **The watch frame carries the stamp fields only when it has them.** The channel's
   `onChange` info is `{mtime, size}` for a server that reports no version, and gains
   `version`/`self` when the frame has them. Inventing the keys with `undefined` values is
   a third state for "no version", and the viewer's question — "is this change mine?" —
   gets answered by the absence.
10. **The inline style came off the header row.** The row carried 5px of padding, its own
    border and ink inline, which fought the theme sheet's one-line height and clipped the
    28px controls. The sheet owns the row now, per the repo's styling rule.

---


# DECISIONS — merged: `wt/vsc-jb-compare-find-split` into `fix/agent-stream-readiness-liveness`

1. **Level 1 — Routine, with no full suite and no fresh baseline.** The incoming is one product
   area (the file panel's editors and the workspace's search) plus its engines, tests, e2e and
   docs: no dependency resolution, persistence/schema, session lifecycle, SDK API, security
   boundary, or shared runtime. What moved that the policy cares about is UI state and pure
   engines. So the run is: hand review of the diff and of every hunk, focused suites over the
   changed behaviour and its callers, typecheck, lint, branding. The lockfile did not move, so
   the cached baseline recorded for the merge base stays comparable for failures that are not
   this merge's. Considered and declined: a full `npm test` on the merged tree — the size of the
   diff makes it tempting, and Level 1 does not ask for it, and the incoming's branch already
   carries a measured failing set with the same shape as the target's.

2. **`CodeEditor.tsx` and `FileViewer.tsx` are unions, not weavings.** The two sides added two
   unrelated features to one component each (the Markdown layer; Find and the compare/split
   panel), so each hunk keeps both members, both `addCommand` bindings and both state rows.
   The one place a union would be a bug is the save key: the incoming's hunk registered
   **⌘S twice** (its own line plus the merge base's), so the merged tree binds it once, through
   the target's handler that also refreshes a Markdown table of contents. Two registrations run
   the save twice, and a save that writes twice is a race on the file.

3. **The target's second diff renderer is deleted, not kept beside the incoming's.** The
   incoming moved `DiffView` out of `FileViewer.tsx` into `components/DiffView.tsx` and rewrote
   it with a split layout, a shared mode store and `DiffLayoutSwitch`; `fork-extractions.test.mjs`
   names that module as the fork's, and `AppShell.git-panel.test.mjs` asserts the Git view
   imports it. Keeping the target's copy in the file viewer would have restored exactly the
   second renderer the extraction exists to prevent, and the two would disagree about layout.
   Checked first, because the choice is only safe if the target never evolved its copy: its
   region is byte-identical to the merge base's except the `key={si}` on a collapsed-context
   row, and the new module keys every mapped row.

4. **Both image guards are composed in one element, instead of choosing a side.** The target's
   `markdownImageAddress` (drops an empty address and a `data:` URL, renders nothing) and the
   incoming's `usableImageSrc` (drops an empty, blank, null or absent src) fix the same bug from
   two ends, and each is pinned by its own test — `lib/markdown.test.mjs` and
   `lib/image-src.test.mjs`, the latter grepping this file for the guard call. Picking one side
   would have failed the other's test for a reason no reader can see; the merged element runs
   `markdownImageAddress(usableImageSrc(imageSrc) ?? undefined)` and draws nothing when the
   address is empty. `MarkdownBody.tsx` ends up composing the same two by the same accident of
   the merge, which is the consistency the guard's own doc asks for.

5. **A test whose subject moved follows the move, and is widened — never deleted.** The target's
   "a diff's rows carry keys" grepped `FileViewer.tsx`; the renderer now lives in
   `DiffView.tsx`, so the assertion reads that file and covers **both** layouts (the unified
   segment rows and the split grid's rows, hunk headers and gap bands). This is the failure mode
   `fork-extractions.test.mjs` exists for, seen from the other side: a clean auto-merge that
   leaves a source-shape guard looking at the file the code left. The rule is unchanged; the
   coordinates are.

6. **The auto-save assertions were settled per rule, not per side.** Both sides assert "no
   auto-save of a pathless buffer" in a different shape — the target's reads the refs the
   auto-save machine's `enabled` gate uses, the incoming's reads the pre-refactor locals — and
   the merged tree has the target's refs and the incoming's `saveAsRef`. So the guard assertion
   is the target's and the Cmd/S assertion is the incoming's, each with the sentence naming the
   shape it reads. An all-or-nothing `--ours`/`--theirs` here would have left a green suite
   asserting code that is not in the tree.

7. **`package.json`'s `test:e2e` is a union, with the incoming's entry in its own position.**
   The two sides added different e2e scripts; the merge keeps all 47 and puts
   `sidebar-project-report` after `sidebar-fold`, where it sits on its branch, so the next merge
   of the same region sees the same order.

8. **The journals keep both sides whole, and the history marker is rewritten by hand.**
   `PLAN.md`, `PROGRESS.md` and `BLOCKERS.md` each carry this merge's section on top, the
   target's live sections, the incoming branch's own sections, and below the
   `## History — earlier branches` marker the inherited notes. The marker's sentence names the
   three sections above it, because a merge that inserts sections makes the old sentence — "the
   section above is `wt/aimerge-openfilefolder`" — false. Its maintenance is manual on purpose:
   the marker's job is to close the live sections, so anything pushed under it stops being live
   work, and a merge has to read it to notice.

---

# DECISIONS — merged: `wt/aimerge-openfilefolder` into `fix/agent-stream-readiness-liveness`

1. **`PROGRESS.md` keeps both journals, target's first, and the history marker names both.**
   Both sides appended to the end of the file, so the conflict is a placement, not a
   contradiction. The target's *load-and-feel-faster* section goes above the incoming's
   `## History — earlier branches` marker (the marker's job is to close the file's live
   sections and open the inherited notes, so anything inserted under it stops being live), and
   the marker's sentence — "the section above is `wt/aimerge-openfilefolder`" — is rewritten to
   name the two sections above it. Alternative considered: putting the incoming whole on top,
   which would have left its history marker in the middle of the live notes. Trade-off: the
   marker's wording is now maintained by hand, so a merge that inserts a section has to read it.

2. **The `lib/git/git-service.ts` overlap is kept as two disjoint features, not woven.**
   The target memoized `getRemoteBranches`; the incoming added pre-flight refusals to
   `mergeWithAgentHandoff`, which read merge/rebase/cherry-pick state, the current branch and
   the tracked-change count. None of those is memoized, and the success path already calls
   `invalidateCache()`, so a pre-flight answer is never a stale memo. Adding a memo over the
   pre-flight probes would have been the tempting unification and is the bug: a merge in
   progress is exactly the state that must be read fresh, every click.

3. **Verification stayed Level 1, and the `.ts` suites ran through their `.mjs` wrappers.**
   Focused tests, typecheck (uncached), lint, plus the incoming's own e2e. `lib/git/tests/*.ts`
   are not in `npm test`'s glob — `lib/git/*.test.mjs` `jiti`-imports them — so a direct
   `node --test lib/git/tests/*.test.ts` dies on the extensionless import. Recorded so that
   failure is read as a runner mistake, not as a merge result.
   `app/native-theme.css-e` (a tracked `sed -i` backup carrying old conflict markers, present
   at the merge base) was left untouched: a merge stages only what its task changed.

---

# DECISIONS — `wt/aimerge-openfilefolder`

1. **The portalled menus move to the popover layer; the in-panel menus stay.**
   `--z-popover` (650) is the layer every dialog and sheet uses. Alternative considered: raising
   the panel's own stacking context — rejected, the panel is right where it is and the menus are
   the thing that escaped it. Trade-off: two CSS rules where one existed; the width and
   placement stay shared so the look does not split.

2. **AI Merge refuses by name, before running git, instead of classifying git's exit.**
   The old inference could not tell "conflict" from "somebody's merge". Refusals carry an
   `AgentMergeFailureReason`. Trade-off: more git invocations per click (state probes first);
   they are cheap and the answer is unambiguous.

3. **Uncommitted tracked changes refuse the merge; untracked files do not.**
   The requirement is "never silently discard changes", and a merge cannot be cleanly undone
   over a dirty index. Untracked files never block a merge in git, so blocking them would be
   the menu refusing work it is for.

4. **A clean merge is pushed when the branch has an upstream; with no upstream it is reported,
   not pushed.** Pushing to a remote the user never set up, and setting the upstream in passing,
   is a bigger decision than the menu asked for.

5. **The conflicted session is created server-side and the prompt goes to the session id.**
   `ensure_session` + `PRESET_FULL` + a direct `prompt`. The composer's pending prompt was the
   step that failed in silence; a session created by id can be reported on by id. Trade-off:
   the session starts before the user sees a notice; the notice names the session.

6. **The app never runs `git merge --abort`.** A merge the app started, that the app cannot
   hand off, stays in progress with the reason and the two commands (`git merge --abort`,
   `git merge --continue`) in the notice. Auto-aborting discards git's conflict state and the
   user's chance to inspect it.

7. **Web `Open File` is disabled with the reason on the row, not clickable to a toast.**
   A browser gives no absolute path and no write-back. `Open Folder` stays enabled because the
   app's own folder window answers with a server-validated path.

8. **Temp-file saves use `showSaveFilePicker` where it exists, download where it does not.**
   Chromium: native panel, reusable `FileSystemFileHandle`, the tab takes the chosen name.
   Safari/Firefox: download, and the notice says a download happened. The browser never reports
   the chosen folder, so the tab's label is the file name, not a path.

9. **Added projects are keyed by canonical path in `localStorage`, merged with the sidebar's
   session-derived roots.** The sidebar's list comes from sessions on disk and `Open Folder`
   creates none, so the adopted folder must be remembered. Trade-off: `localStorage` is per
   browser, not per machine; the desktop's own project store is untouched.

10. **Project rows validate through `/api/cwd/validate` before switching, and prune themselves
    when the folder is gone.** A menu row is a memory, not an authority — the same rule the
    pickers already follow.

11. **The agent prompt is built from the real paths, refs and conflict list, and translated as
    one template key per locale.** The UI notices around it are translated; the prompt keeps the
    repository's own commands literal.

# DECISIONS

## 2026-11-29 (later) — the reveal request, and the image with no target

- **A reveal is a request, so it carries a token.** `revealLine` alone cannot express
  "jump again": the tab already holds the line, the prop is unchanged, the viewer's
  effect never re-runs. Trade-off: one more field on `Tab` and on `openFileTab`'s
  input, and one more condition in a guard that is deliberately generous about
  returning the same array (that identity is what keeps the shell from re-rendering).
  The alternative — bumping `viewerRevision` to force a remount — was rejected: a
  remount throws away an unsaved buffer's undo history for the sake of a scroll.
- **A preview-first file switches to source for a line jump.** The alternatives were
  mapping a source line to a rendered node inside the preview (a second, fragile
  line↔node model, where the match text is not addressable), or leaving the reader at
  the top with a comment that the preview has no lines — the behaviour this fix
  replaces, which the user read as a broken click. Trade-off: a click changes the
  reader's chosen mode; the switch is visible and the preview is one click away. The
  outline's own jump keeps working in the preview, where a heading *is* an element.
- **A reveal is not persisted.** `lib/workspace-state.ts` keeps `filePath`/`label` per
  tab and `revealLine`/`revealToken` stay out of it on purpose: a cold start that
  jumps to a line the reader clicked yesterday is a bug with extra steps.
- **The empty-src rule is one helper, not three inline checks.** `lib/image-src.ts`
  exists so the file panel's preview, the chat's markdown and the message galleries
  cannot drift apart, and it answers `null` — React omits the attribute — rather than
  dropping the element, so the alt text and the document's layout survive. A target is
  not a cosmetic detail: `src=""` resolves to the page, so a chat that renders `![]()`
  was making the browser download the app's own HTML into an image element.
- **The match's column stays in the panel.** `Match` carries `column`/`matchText`, and
  opening a result at its *line* plus a row flash is the news. Threading a column
  through the panel's callback, `handleOpenFile`, `openFileTab`, `Tab` and the viewer
  buys a tighter cursor position for five wider signatures, so the row is what flashes.

## 2026-11-29 (later) — the panel's terminal tab, and the shell's render loop

- **Three defences for one loop, not one.** The kind gate in `renderPanelGroupBody` is
  the fix; the tab-state reducers refusing an address they do not recognise, and the
  viewer reporting through a ref, are the same rule at the two other places that can
  rebuild it. Trade-off: three places to read instead of one line. Chosen because every
  one of them is a public seam — a new tab kind, a new panel surface, a new parent of
  `FileViewer` — and the bug costs the whole page, not one panel.
- **The tab list stays one list.** Files, terminals, artifacts, side chats and the Git
  view keep travelling in one `Tab[]` because the strip, the drag order and persistence
  are built on it; the *renderer* is what classifies. The alternative — separate lists
  per kind — would touch the tab bar, the layout engine and the desktop workspace
  restore for a display bug.
- **`setTabDraft` bails on an identical buffer, not only on an unknown tab.** A viewer
  that reports the words it already gave is saying nothing, and the only safe answer to
  "nothing" is the same array. Cost: a caller that wanted a forced re-render from the
  shell must go through a channel that changes something.
- **The browser check is an e2e, not a unit test.** The failure is a render loop: a
  source-shape test pins the shape, but only a load that restores a terminal tab
  measures the frames. `e2e/panel-terminal-tab-loop.mjs` runs at desktop width, last in
  the width's list, because it seeds `sessionStorage` and navigates on its own.

## 2026-11-29 — the diff layout, compare, split editors and Find & Replace (`wt/vsc-jb-compare-find-split`)

- **The diff layout is one app-wide store, not a per-tab choice.** Trade-off: a
  reader who wants one file split and another unified cannot have it. Chosen
  because the app shipped three diff surfaces that each remembered their own
  layout, so the setting was a hint and the reader's fix was a click per tab.
- **The compare baseline belongs to the shell, not the explorer.** The row menu and
  the tab menu are two surfaces of one workflow; two states would be two answers to
  "compare with what". The explorer applies the rename/delete rules through
  `lib/file-compare-ui.ts` and hands the shell the result.
- **A split moves a tab; it never copies it.** Two editors on one document would be
  two unsaved drafts of one file with one save. The cost: no side-by-side view of
  two halves of the same file, which a real diff view covers.
- **`editorLayout` is the single record and `activeFileTabId` is a reader of it.**
  Cheaper than touching every panel consumer, and it makes the derived value
  unforgeable. `setActiveFileTabId` is a stable callback that only writes through
  functional updates, so the existing dependency arrays cannot capture a stale one
  (documented at the definition).
- **Terminals and the Git view stay panel-level.** A terminal is one pty kept
  mounted; the Git view is repository state. Both would be duplicated and killed by
  a per-column model.
- **`lib/text-search.ts` is the only matcher.** The route, the panel and the editor
  widget ask it. A second matcher answers the same query twice, differently — the
  regression this pins.
- **The workspace replace refuses a dirty file by path, and the editor's widget
  replaces the buffer.** The panel cannot see a draft, only the disk; writing the
  file under an open buffer eats the draft. The refusal is listed by name, and the
  open file's own widget is the way to replace in a draft.
- **Case-insensitive replace keeps the source's shape** (`FOO`→`BAR`, `Foo`→`Bar`).
  Trade-off: a reader who wants everything lowercase must ask case-sensitively.
- **A glob pattern naming a folder excludes what is under it** (`node_modules`,
  `dist/`). The literal reading (exclude a file named `dist`) is never what the
  reader means.
- **Truncation is always said** (`truncated`, `listingTruncated`, the decoration cap
  in the widget). A partial answer presented as the whole answer is the failure mode
  of every bounded search.
- **The untracked `e2e/editor-find.mjs` draft was left alone** and its contract
  rewritten as `components/workspace-search.test.mjs`. Adopting it would have meant
  inventing two harness modules and a fixture for a widget shape this task did not
  build, in an environment that cannot install vite or download Chromium.


---

## 2026-11-28 — five UI fixes from the screenshots (wt/ui-enhancement)

- **The repo switcher's menu is a window-level popover, not a box inside the panel.**
  The panel is a side card, roughly a third of a wide window; the menu's rows are project
  and branch names, which are longer than that. The alternative — widening the panel, or
  ellipsising names with a tooltip — keeps the list unreadable, and a tooltip is a second
  gesture for information a list should carry. The cost is that the menu is now placed in
  JS from the button and clamped by hand (`max-width: calc(100vw - 16px)`), the same
  trade the composer's menus already make (`lib/composer-panel-placement.ts`).
- **A mouse menu opens at the pointer; a keyboard menu opens at the row.** The row is the
  right anchor when a key opened the menu, because the reader is reading the row. Under a
  mouse the pointer is the anchor, because the hand is at the row's right end and a menu
  400px away makes the eye hunt. Keyboard-synthesised clicks (`detail === 0`) are treated
  as keys, so Enter on a focused row does not jump the menu to the cursor's stale
  coordinates.
- **The composer band is transparent to the wheel; its children keep the pointer.** The
  band is the full width of the chat column with centred cards, so most of its area is
  empty margin. `pointer-events: none` on the band and `auto` on the children is the
  narrow fix; a JS wheel handler on the band was rejected (it would have to forward
  inertial scrolling and would fight the composer's own drag targets), and shrinking the
  band was rejected (its background paints the fade under the composer). The cost: a click
  in the band's padding no longer reaches the composer's field.
- **Per-level heading colour is a line decoration, not a token colour.** Monaco tokenizes
  every markdown heading as `keyword.md`, so the token layer cannot know the level; the
  level is read from the text (`lib/editor/markdown-headings.ts`) and painted with
  decorations. The cost is a second pass over the document on every content change (the
  model's own lines, fenced blocks tracked), and decorations that must out-rank Monaco's
  injected token CSS — measured, not assumed, in `e2e/markdown-editor-ink.mjs`.
- **The heading ladder's colours are named tokens (`--heading-level-1…6`), not six
  literals in three places.** The editor, the outline and any later view read one pair of
  theme blocks, in the palette's own rule that a component paints no colour.
- **A 404 on the entry route is retried once, then spoken in words.** The alternative —
  reproducing first — was tried (1582 route fetches, a live run, a browser run) and did
  not produce the report. Retrying once crosses the one window that explains a 404
  against an entry the stream named (a new session's flush); printing `HTTP 404` prints
  plumbing. A 500 keeps its number, because that number is news.
- **The baseline e2e failures are recorded, not repaired.** Six checks fail at the base
  SHA with the same messages; fixing them means deciding, for each, whether the app moved
  and the check is stale (the composer's `flexDirection` literal, the composer row's
  Reasoning/tools) or the app regressed (the phone's Git tab height, the disc's
  translucency, the thinking handover). That is a task of its own; this batch's rule is
  that none of them is caused by this batch, and BLOCKERS.md carries the evidence.

## The right sidebar's two long reads are kept in memory, and read only on a request

The Git view and the file list were mounted on their panel's open state, so opening them
read everything again — the repository for the Git view, the folder for the tree, and the
tree again on every finished run. They are kept mounted now, and the read is gated on a
request. In the open:

- **Keep mounted, gate the read — not "cache the data and unmount".** The state a reader
  comes back to is deeper than the data: the selected commit, the log's scroll, the branch
  filter chip, the staged checkboxes, which folders of the tree were opened. A module
  cache (the tree has one, `lib/file-listing-cache.ts`) answers a listing, not that. So the
  view stays mounted and says whether it is on screen — `GitPanelActiveContext` for the Git
  panel's transport, an `active` prop for the tree. The rule is one rule, at the door each
  read already goes through.
- **A look is not a request.** A gate that re-reads when the view becomes visible would
  restore the report, because flipping `active` re-runs every effect. `useGitQuery`
  therefore records the signature it answered (repository, command, parameters, refresh
  bumps, `reload()`) and refuses to read a signature it already answered; the tree does the
  same with `lib/panel-read-rule.ts`. `LogPanel`'s graph page is read through `gitCommand`,
  so it carries the same pair of lines by hand — the one place the rule is written twice,
  and it is pinned by `components/panel-keepalive.test.mjs`.
- **A hidden view closes its watcher stream.** The Git watcher is a long-lived SSE, and the
  browser's pool is about six connections per origin (AGENTS.md's hard rule). A hidden view
  keeps no stream, so it also **misses** what moved while it was closed: a commit made in a
  terminal, a branch switched elsewhere. The panel then shows a stale picture until its
  refresh button, and that is the cost of "do not reload automatically", taken on purpose.
- **The file list leaves the finished-run channel, and gains a refresh button.** The tree
  used to re-list on every `handleAgentEnd`. The reader asked for no automatic reload, so
  the channel now feeds only `FileViewer`'s `gitRefreshKey` — a diff a run moved stays live,
  the tree does not. Without a replacement the tree would have no manual read at all, so
  the toolbar gained the refresh button (`files.refreshList`, `FileExplorerHandle.refresh()`).
  Consequence: after a run, the tree's changed-files badge is as of the last read.
- **The one automatic reload is the project.** `key={visibleProjectCwd}` for the Git view,
  and the `cwd` in the tree's read signature. A session of a different project with the
  sidebar open reloads both, and the tree drops the folders that belonged to the old
  project. A project switch with the sidebar *closed* reads nothing at all; the view is
  fresh when it is next shown.
- **Two stale assertions were repaired, not deleted.** `components/AppShell.git-panel.test.mjs`
  failed at the base commit: its type pattern asked for `Tab || null` (an escaped-pipe typo
  in a regex literal), its strip marker named a removed `<FileTabs`, and it looked for an
  `aria-controls="git-panel"` the shell never had. Each now asserts the real thing, so the
  guard the new rule leans on is checked again.

# The app's page-wide news rides one stream, and one repository's Git watchers share one

A browser gives a page about six connections per origin over HTTP/1.1, and the app held
six to seven long-lived SSE streams, so the panels' ordinary requests queued inside the
browser for minutes with no client-side deadline. The fix is the pool, not the server:
`app/api/app-events/route.ts` publishes the running set, the scheduled changes and the
background-task counts on one response (`lib/app-events/topics.ts` keeps each topic's
publisher, snapshot and frame, and stamps `topic` on every frame), and
`components/git/git-api.ts` puts a repository's watchers on the shared
`pi-web:git-events:<cwd>\0<repoId>` channel.

The trade-offs, in the open:

- **The shared URL is fixed, not keyed by page.** A shared stream is led by one tab, and a
  follower only receives what its leader subscribed to, so the query cannot vary per page;
  the three app topics are always the three. A client that wants one topic uses the
  individual route, which stays (`e2e/relay.mjs`, the phone's shell).
- **One response carries three topics, so one disconnect drops three subscriptions.** The
  bus owns the reconnect for all of them (`visibilitychange`, `online`), which is what the
  per-topic clients each did before.
- **The Git channel is keyed by `cwd` and `repoId`.** Two checkouts of the same project are
  different repositories and must not share a channel; two panels of one repository must.
- **A finished task still announces nothing** (AGENTS.md): merging the streams changed
  which connection carries the counts, never what a completion means.

## The deadline goes into `lib/fetch-timeout.ts`, and the reader's words come from the caller

The app already had `lib/fetch-timeout.ts` for exactly this defect class ("a request that
hangs is worse than one that fails… the app holds several long-lived SSE streams"). It was
extended rather than a second helper added: the deadline now rejects the race itself with a
`RequestTimeoutError` (`isRequestTimeout`), forwards the caller's `signal` by hand
(`AbortSignal.any()` is Safari 17.4+, this app supports 16.2), aborts the queued request at
the deadline so the starved socket returns, and takes the caller's translated `message`.
The default message stays `Request timed out after Nms` — the existing test pins it and the
chat's load-failure panel prints it verbatim.

20 s for a panel read (`PANEL_READ_TIMEOUT_MS`) and 8 s for the Git panel's "taking a long
time" notice, because a warm listing is 12–26 ms and a git command tens of milliseconds: a
read that needs twenty seconds is a queue, not work. The slow timer lives in
`useGitQuery` (the transport), not in the panel's views, which `components/git/hook-order.test.mjs`
pins to run none.

## A requested port is used as asked; only an unrequested port walks up

`npm run dev -p 30166` on an occupied 30166 stops with
`Port 30166 is already in use. Start on another with --port/-p, PI_WEB_PORT, or with no port at
all to take the first free port from 30141.` It never quietly lands on 30167. A bookmark, a
phone's pairing URL and an e2e harness all name a port because they mean that port; finding the
server somewhere else is worse than a failed start. Walking up from 30141 is the *default's*
behaviour, which is what makes N concurrent checkouts work with no configuration at all.
`bin/worktree-port.js` is the one resolver; all five entry points call it.

## npm owns the port spelling; the launcher reads what npm forwards

`npm run dev --port 30143` is an npm option, not an argument for `next dev`: npm keeps the flag
and forwards the value as a bare positional, and `-port 30166` sets `npm_config_port=true` (a
boolean) on top. `readPortArgument` therefore reads numbers only — a literal `true` is never a
port — and `stripPortArguments` removes every spelling before Next sees the arguments, because a
bare number in `next dev`'s argv is a project directory. The glued `-p30166` is accepted as
unfixable: npm consumes the whole token and forwards nothing, so the launcher cannot know a port
was asked for; the docs name the spellings that work. `scripts/web-port-spellings.test.mjs`
measures this against a real npm instead of trusting the assumption, and prints the argv it got.

## A launcher that cannot find Next names the cause and the fix

The chain `require.resolve("next/dist/bin/next")` → package-root → a hand-built
`node_modules/next/dist/bin/next` produced a path that did not exist in a checkout with no
`node_modules`, and the launcher spawned it. `bin/next-launch.js` resolves the candidates,
checks that the file is there, and throws one paragraph: the checkout, what it looked for,
`this checkout has no node_modules`, and `npm ci` (with the warning that a dev server in that
checkout has to stop first, because `npm ci` removes `node_modules` under it). `npm install` is
not run automatically: it rewrites `node_modules` under a running server and its dependency
scripts need the per-version `allowScripts` approvals, so an unrequested install is a side effect
bigger than the missing one.

## The launcher prints the address Next serves, not the one it asked for

The allocator probes a free port, then Next binds it minutes later in the dev case, and Next
moves on its own when something took the port in between. `lib/browser-open.js` reads the port
out of Next's banner (`- Local: http://localhost:30142`,
`Port 30141 is in use, trying 30142 instead.`) and opens the browser there, printing the move.
The probed port stays the fallback for output that names no port.

## The write API refuses project-local secrets, not only the home-folder ones

`lib/credential-paths.ts` is anchored at the home folders, which is right for the
read side (`~/.ssh`, `~/.aws`, `.pi/agent/auth.json`). A project checkout can
carry the same names inside itself — a vendored `.ssh`, a deploy key, a
repository's own `.git/hooks`. Writes are policed structurally in
`lib/file-write.ts`: the secret directory names, the named credential files,
`*.pem`/`*.p12`/`*.key`, and any `.git` segment (a hook runs as the user, so
writing one is running code). `.env` stays writable: in a project it is
configuration the user edits, not a credential store.

## A save is refused when the file moved on disk, and the refusal is a name

The panel edits files the agent is also writing. `PUT /api/files/[...path]`
takes the `mtime` the editor read the file at and refuses with `CONFLICT` when
the disk time differs; the client shows Reload, and "Save over it" only when the
user asks for that (the route marks the response `overwritten`). The watcher
never replaces a dirty buffer, and a file that disappeared is `NOT_FOUND`, not
silently recreated. Codes, not prose, drive the save bar.

## The editor is Ayu Monokai; the read view keeps the theme-following palette

The generated `lib/editor/ayu-monokai.ts` is the editor's palette, from the
vendored theme file. The read view (`SyntaxHighlighter` with `calmCodeTheme`)
keeps painting from `--code-accent`/`--code-warm`/`--code-comment`, because that
palette follows the app's light/dark switch; pinning it to Monokai's dark canvas
would put a dark-only palette on a light theme. The editor is a deliberate dark
surface, so it can carry the generated one.

## The graph's lane colours are CSS variables, not literals in the component

`scripts/inline-style-tokens.test.mjs` keeps literal sizes, weights and hex
colours out of `components/**`. The Log graph needs eight distinguishable hues,
which the app's tokens do not provide, so they are `--git-lane-1…8` on
`.git-panel` in `app/native-theme.css` (with a `:root.dark` set) and the SVG
strokes reference them. One palette, in the fork's stylesheet, per both themes.

# DECISIONS

## The Branchshift Git panel and the editable file panel (this branch)

- **The Git panel is a port, not a rewrite.** `src/git/**` in Branchshift has no
  `vscode` imports, so `lib/git/**` is a copy (via `scripts/port-branchshift.mjs`)
  and its mocha suites came with it (`scripts/port-branchshift-tests.mjs`). A
  rewrite of 5.2k lines of git handling would have thrown away the parsing, the
  index transaction behind partial commits, the worktree path handling and the
  tests that cover them.
- **The command surface stays Branchshift's, behind one route.** The webview
  posted `{command, params, repoId}` to the extension host; the panel posts the
  same envelope to `POST /api/git/execute`. `lib/git/commands.ts` is a closed
  table — no command takes a shell string, an argv array, or a repository path —
  so the panel keeps its 70 commands without becoming a remote shell.
- **The repository is derived from an authorized cwd, never from the browser.**
  `lib/git/workspace.ts` discovers the checkout that owns the cwd, its sibling
  worktrees, and the checkouts nested inside it; a `repoId` is honoured only when
  discovery reached it. Worktrees matter here: pi-desk's projects *are* worktrees,
  and a worktree has its own index, HEAD and `gitDir` — an operation must run
  against the selected checkout, so each worktree is its own repository entry.
- **Two panels, one live signal.** The file tree keeps its cwd-scoped status
  projection (`lib/git-changes.ts`, which the explorer's dots and the
  changed-files group need) and the Git panel reads the full repository state
  from `lib/git`; both refresh from the same SSE stream, so a terminal commit
  moves both. Keeping one implementation for both would have made the explorer's
  tolerant, cwd-filtered view strict and repository-wide.
- **Branchshift's CSS variables are mapped, not copied.** The ported components
  read `--vscode-*` variables. `.git-panel` in `app/native-theme.css` defines
  those from pi-desk's own tokens, so the panel themes with the app, the fork
  keeps its "fork CSS lives only in native-theme.css" rule, and no second colour
  palette is invented.
- **The three-way merge editor is the one declined piece.** The sidebar has no
  width for three columns; Accept Yours / Theirs, the conflict list,
  base/ours/theirs contents, and merge/rebase continue-skip-abort are all there,
  and the file panel's editor is where a hunk gets resolved by hand.
- **CONTRIBUTING.md's out-of-scope list declines Git clients and file editing for
  upstream pi-web.** This fork wants both — the request is explicit — so they are
  built here, kept inside pi-desk's existing security posture (allowed roots, the
  desktop token, the web password), and recorded as a deliberate fork divergence.
- **The editor engine is chosen by measurement, not preference.** Both CodeMirror 6
  and Monaco standalone were installed and driven in the app (bundle size, theme
  fidelity, completion work). The one that wins is the one that gets the Ayu
  Monokai theme with the least duplicated palette and gives Tab-accept word
  completion without a completion framework.
- **A plain-text surface strips ANSI; it never renders it.** The running-tool status line
  ("Running bash… <progress>") and a tool card's result pane run a command's streamed
  output through `stripAnsi` (`lib/ansi.ts`) — the fork's existing rule for extension
  dialogs, notices, a folded panel's summary and the page title. Colourising the card with
  `AnsiText` was declined: that pane is deliberately muted plain text the user selects and
  copies, the palette belongs to the terminal theme, and the interactive bash pane
  (`components/ChatWindow.tsx`) is already the place that paints colours.
- **The worktree glyph is a fact about the folder, not about a name match.** The header's
  project chip, the composer's project chip and the branch list's current row show
  `WorktreeIcon` when the checkout the session works in is a **linked** worktree
  (`ProjectInfo.isWorktree` / `SessionInfo.isWorktree`), and the project folder on the main
  checkout and in a plain folder. The rule used to be
  `isWorktree && branchOwnsWorktreeFolder(path, branch)` — is this folder the
  `<repo>-worktrees/<branch>` the app made for the branch we are on — so that a linked folder
  switched to an ordinary branch read as a plain folder. The user's `main-bak` inside
  `auto-toc-worktrees/main-bak3-test-wt` then wore the folder glyph in all three places, and
  the user called it wrong: the folder is a worktree, the branch chip beside it already names
  the branch, and a folder is what a session touches. `lib/worktree-folder.ts` stays as the
  naming rule the new-worktree form shows while typing; no glyph asks it
  (`components/AppShell.worktree-project.test.mjs`, `components/ProjectContextMenu.test.mjs`,
  `e2e/branch-menu-filter.mjs`).

- **Tests never spawn OS processes.** `app/api/cwd/pick` and `app/api/notifications/local` are tested through their gates (non-local → 403, empty body → 400, GET capability probe); `osascript`/`tailscale` invocation is verified by source sentinels, not by running the CLI.
- **Tests follow the fork's own style**: pure-function tests plus source-regex sentinels (`components/*.test.mjs`), because the fork's guards are already source-based and upstream CSS/JSX files must stay mergeable.
- **`formatDurationHms` is unpadded** (`0h18m13s`, `0h0m9s`) — matches the user's example and the answer to the "9-second run" question. The clock stays zero-padded `hh:mm:ss`.
- **Local notification is server-side `osascript`** (not Safari Web Push): the user does not use Safari's Add-to-Dock web app, and a plain Safari tab has no system-notification API. Attributed to the process that owns the server; the settings row says so.
- **Tailscale Serve stays fire-and-forget** in `registerNodeInstrumentation()` (Next's `Ready` line gates the browser opener), macOS-only, `PI_WEB_DISABLE_TAILSCALE_SERVE=1` off switch, set in the e2e env.
- **ntfy config lives server-side** (a settings file, like the other `lib/*-settings.ts`), not localStorage, because the topic is a property of the Pi installation and the completion sender is the browser: any device that opens Pi must publish to the same topic.

---

# Phase C2 decisions (2026-11-22)

- **A native pick answers with a status, not a path.** `picked` / `cancelled` /
  `unavailable`. A dismissed Finder panel is a decision the user made and ends the flow;
  only a server that cannot show a panel (non-macOS, remote page, Finder failure) is a
  reason to open the in-app typed picker. Returning `null` for both made Cancel open a
  panel over the chat.
- **HTTP header values go through `ntfyHeaderValue()`.** A header is a ByteString: one byte
  per character. `fetch` throws for an em dash (index 17 of `Pi Agent Desktop — test`)
  before the request leaves. The rule is UTF-8 bytes carried as latin-1 characters, which
  is what ntfy decodes; trimming goes by characters so a long CJK title cannot split a
  byte. The message body needs none of this.
- **A sidebar fold animates the element's height, measured in JS.** `clip-path`/`opacity`
  paint without changing layout, and an `auto` height is not transitionable everywhere
  (`interpolate-size` is opt-in and newer than the target Safari). The JS measures
  `offsetHeight`/`scrollHeight`, writes a pixel start in the first commit and the end on
  the next frame, and unmounts closing rows on `transitionend` (with a safety timer). The
  siblings below then move continuously, which is the whole requirement.
- **The fold's animation state lives on the element (`data-fold-applied`).** React state
  would unmount the element mid-transition on a rapid click; a WeakMap of active listeners
  lets a new click replace the transition from the height reached.
- **`useProjectFold().opening` is computed during render.** An element's `ref` runs before
  any effect, so an effect-computed "just opened" is classified as a page load and the
  opening never plays (measured in the browser test, while collapsing worked).
- **`e2e/sidebar-fold.mjs` measures the fold in frames, not screenshots.** The complaint
  was geometric (where the rows below are, frame by frame), so the test samples
  `getBoundingClientRect().top` of the group below every frame and asserts the movement
  starts in the first frames, is spread across frames, and equals the content height.

---

# Phase C3 decisions (2026-11-22)

- **The reference is the composer's Add files panel.** A folder pick cannot be a web
  control (no `showDirectoryPicker()` in Safari, and a directory input yields no absolute
  path), so the native panel stays and is made to behave like the browser's own: it is
  there at once, it is the key window, and focus returns by itself.
- **Show the panel from System Events and activate it.** Finder's panel activates Finder
  (Dock bounce, desktop forward). A panel issued by osascript is owned by a background-only
  process and is not the key window, so the keyboard stays in the old app. System Events
  has no Dock icon, and activating it makes the panel key — measured, both ways.
- **Capture the frontmost app and restore it on both exits.** The capture and the write
  need the Accessibility permission, so both sit in `try` blocks: without the permission
  the panel works, without the hand-back.
- **The default location goes before the prompt.** `with prompt "x" of (loc)` compiles as
  possession of the string (-1723). Measured, and pinned by a test.
- **The panel opens in the folder that holds the current project.** The browser's hint is
  used only if it resolves to a real directory, and the answer is always the panel's own
  path — the hint is a location, not an input to the result.
- **The button carries the panel's progress.** The click's work is a native window, not a
  page transition, so the icon spins, the button is disabled and `aria-busy`, and the title
  says where the panel is. One panel per click.

## Phase C4 — the folder window is the app's own
- **A web page cannot retitle the browser's file panel, so it is not the folder chooser.**
  `<input type="file" webkitdirectory>` answers with the files inside the folder (no absolute
  path) and macOS titles its panel "Choose Files to Upload" with files selectable. Measured in
  Safari, with the user's screenshot.
- **Reuse the window the app already has.** `DirectoryPicker` (portal, backdrop, panel, folders
  only, path field) is the app's folder browser; "Add project" opens it with a `title` prop. The
  title is additive, so the project picker keeps its own heading, and the shared window keeps
  one implementation.
- **The animation belongs to CSS, the timer to the component, and the two must agree.**
  `DIRECTORY_PICKER_CLOSE_MS` equals `--dur-base`; a shorter timer cuts the fade, a longer one
  leaves a dead click. Pinned by a test that parses both files.
- **One dismissal path.** Backdrop, Escape, × and Cancel call `requestClose`; a bare `onCancel`
  in a handler is the bug where the window disappears between two paints.
- **A choice is not a dismissal.** Selecting a folder reports at once: the project appears in the
  tree immediately, and a fade would only delay it.
- **The window's path is a candidate, and a refusal stays in the window.** `/api/cwd/validate`
  decides (permissions, the allow-list); showing its message inside the window means the fix is
  one click up the tree, not a toast over the chat.
- **No native panel, so no per-panel ceremony.** The panel lock, the front-app capture, the focus
  hand-back and the Accessibility dependency are gone with the panel; the button only shows the
  validation (`sidebar.checkingFolder`).

## Phase D (five tasks on the running chat)
- **The "Edited files" diff comes from the session, not from git.** The card counts what the
  session's `write` / `edit` / `apply_patch` calls changed, and a change the agent committed has
  no git diff at all: the row opened a file with no diff. The session's own records are the only
  source that always describes *that* change, so `lib/session-file-diff.ts` rebuilds the hunks
  from them.
- **One file header, one hunk per recorded call.** The patch is a reading aid, not a patch to
  apply: hunks the tools reported verbatim keep their `@@` lines, and a synthesized hunk says
  `@@ session change +N @@` rather than pretending to a byte-exact index. Two edits of one file
  stack under a single header, so the diff reads as the file's change, not as two tool calls.
- **The session's record wins when both exist, with a switch to the working tree.** The card's
  number is the thing the user clicked on, so it is what opens; the toolbar offers
  **Working-tree changes** because the working tree is often further along (the user edited too).
- **A project skill is a link to the global folder, with a copy as fallback.** A link keeps
  `skills.sh` updates in one place and is what pi already does for global skills; a junction on
  Windows needs no developer mode, and a plain copy covers a filesystem that refuses links. The
  mode is answered, not promised.
- **The request names a skill, never a path.** `/api/skills/project` resolves the source from the
  skills this project already loads and fixes the target to `<cwd>/.pi/skills/<name>`; a browser
  that names a path cannot make the app copy `~/.ssh` into a project.
- **Removal deletes one top-level entry of the project's skills folder, and nothing above it.**
  Removing a linked entry removes the link, so the global skill survives — checked in a test that
  reads the global `SKILL.md` after the removal.
- **Eight tail blocks is a named constant, and a compaction card is one of them.** The running
  turn's newest work stays readable as it arrives; the number is a knob, not a magic value in the
  loop, and counting the compaction card keeps the rule "the last eight blocks are themselves".
- **Process details never open themselves.** Every call site passes `defaultExpanded={false}`.
  Opening used to be automatic for an unanswered turn, and a session opened on a finished turn
  showed its whole process. A search jump (`reveal`) counts as a click, so a search still lands.
- **One Edited files card per turn.** While the turn runs, the composer-adjacent live card is the
  list and the reply carries none; when the turn ends, the live card is gone and the turn's own
  card is there. Two lists of the same files, one of them stale, is the failure this avoids.
- **Expand lifts the bubble's cap through the parent, because the bubble owns the cap.**
  `USER_BUBBLE_MAX_HEIGHT` lives on the bubble; a scroll box inside a capped, `overflow: visible`
  bubble cannot grow. So `CollapsibleUserText` reports its state (`onExpandedChange`) and the
  bubble drops both its cap and its scroll.

## Project-level skills: a copy, not a link (Phase E)
- The user toggles the global skill and the project skill as two rows. A link makes them one file, so
  a project flip rewrote the global skill's frontmatter and re-enabled it in every other project, and
  pi's one-name loader showed only one of the two rows. A copy keeps the states independent.
- Turning a skill **off in one project** also needs a copy: pi keeps one skill per name, so the only
  per-project state is a project file. Writing the global file is a global change, not a project one.
- `addShadowedSkills()` puts the file pi's loader hid back on the panel's list and records
  `skillCollision.winner`, because the panel must not hide a switch it is offering.
- The supplement reads the folders with pi's own `loadSkillsFromDir` and dedupes by real path: a
  project link to a global folder stays one row, and the twin's parsing, name rules and frontmatter
  state come from pi, not from a second reader.
- An untrusted project's own skills are neither loaded nor put back on the list — trust decides what
  loads, so it decides what the panel may show and toggle.
- **Known limit, stated in the UI:** which file a session runs is pi's loader's choice (global folder
  first, then project, first name wins). For a skill from `~/.agents/skills` (skills.sh) the project
  copy wins in its own project, so per-project on/off is real; for a skill in `~/.pi/agent/skills` the
  global entry wins and the project copy is listed for its switch while sessions follow the global.
  The row's note names the winner either way.
- **A project skill left as a link is migrated, not kept.** The listing shows the global file beside
  it (`skillCollision.linkedToGlobal`) and the note says the switches share one file; the next
  on/off in this project replaces the link with a copy, so the state stops being shared. `isLinkedSkillEntry()`
  treats symlinks and Windows junctions alike.
- **A row put back is a global row.** The supplement's twin is read with pi's `user` source, because
  the sidebar groups are built from pi's scope and any other source label puts the row under a PATH
  heading. The skills.sh badge is the install lock's business, not the reader's.

## The folder window, not the OS panel (Phase F)
- **No web API can answer "which folder?" with a path**, so the app keeps its own folder window. A
  browser's file input answers with file contents and nothing else, `webkitdirectory` reports the
  files inside and no absolute path, macOS titles that panel "Choose Files to Upload" and a page
  cannot retitle it, Chrome's `showDirectoryPicker` gives a handle whose most identifying property
  is the folder's name and Safari does not ship it, and a pi session needs a real cwd on the server.
- **The rail is read from the server, and says what it cannot open.** Home, Documents, Desktop and
  Downloads are probed (`realpath`, `access(R_OK|X_OK)`), because macOS TCC denies those to the
  process; a row that opens on a refusal is worse than one visibly off. The UI names the places by id
  in the app's language, never by path.
- **Pinned and recent folders live in the browser, and are re-probed on every open.** One server can
  be reached from several machines; a favourite is a fact about the person's folder, not the
  session's. The route answers the caller's paths with `exists`/`readable` only, deduped and capped
  at 32, so a remembered folder that is gone is shown as gone and no request reads an unbounded list.
- **The window's commit point stays one.** Recording a taken folder happens in the same click as
  `onSelect`; the parent still validates the path through `/api/cwd/validate`. The window never
  adopts a folder on its own authority.
- **The native panel in Safari is possible only through the desktop app, and that is not the chosen
  path.** When the desktop app runs on the same machine as the browser it can show the macOS dialog
  and hand the path to the tab over the local API (the desktop-token pattern the native dialogs use);
  with no app running there is nothing to ask, so the in-app window has to be good anyway. The user
  chose the window; the desktop-assisted pick stays an option.

## The server announces, the page decorates (notification reliability)
- **The process that owns the run is the only sender that can be relied on.** ntfy and the
  macOS row were a page's job, so a task started from a phone, a queued prompt, a run that
  settles while the tab is closed, discarded, or suspended on iOS announced nothing on
  those channels. `lib/task-completion-server.ts` sends the push, the ntfy message and the
  Notification Center row from `onAgentRunComplete`, which already holds the run's span,
  name and outcome. The page keeps the one channel no server can raise: its own banner.
- **A notification is news for minutes.** The web-push TTL was 4 weeks (RFC 8030 asks a
  push service to store a message for at least its TTL while the subscriber is away, and to
  deliver the stored pile when it returns). A phone that was off, offline, or in a Focus
  mode for a day woke to a stack of stale completions whose own body said when they
  popped up. TTL is 5 minutes; a push that still lands late is shown silent and collapsed
  under one catch-up tag, because iOS revokes a subscription whose push is handled without
  a notification.
- **One tag, built in one place.** The page tagged `pi-task-complete:` and the payload
  tagged `pi-session-complete:`, so the worker's 10-second same-tag rule (#1515) never
  matched and a finished task showed twice. `lib/notification-tags.ts` is the single
  source; the worker repeats the literals and a test fails when they drift.
- **A switch belongs to the machine that acts.** The banner is a browser's (localStorage,
  plus that browser's permission); the Notification Center row needs no browser at all, so
  it is an installation setting in Pi Web's settings file, on by default, writable only
  from a local page. A phone's localStorage must not decide what the Mac shows.
- **Silence has a cost, and so does noise.** A run with no span is announced with the short
  "Task finished." rather than dropped — the server knows it ended, and "no notification at
  all" was the complaint. A run this process is catching up on, and a run the user stopped,
  stay silent; a dialog pushes once per dialog and at most once per session per ten
  minutes, because the MCP trust prompts at session start are the buzzes people hear with
  nothing running.
- **A run's end is `agent_settled`, and a run in the middle of a streak is still news.**
  The completion announce used to be gated on "the session is idle and its composer outbox
  is empty", which is not the end of a run: with several tasks queued in a row, the runs
  that finished first announced nothing on any channel (push, ntfy, the Mac's row) and only
  the streak's last run was announced, and a run that settled into an auto-compaction or a
  steering message waited for the whole post-run pipeline. `lib/rpc-manager.ts` now pairs
  `agent_start` with `agent_settled` (`agentRunNeedsCompletion` / `agentRunSettled`) and
  announces on the settle, clearing the span so the next run reports its own.
  `isRunning()` is the wrong question there: a `steer` settles its prompt promise in the
  middle of the run that is streaming, so announcing on that path announces an answer that
  has not arrived (the tests: "a steering prompt that settles mid-run announces nothing",
  "a finished task announces while the next queued task is still waiting"). The subagent
  rule is untouched — a run that leaves subagents at work is still silent (#1434), and a
  report's own run is still skipped by its mark.

## Selective pi-web backport (#1730, #1731, #1739, #1742, pi 1.6.0)
- **A PR is not one thing, and a fork without the half is not a failed port.**
  #1730's payload is client batching in `lib/agent-switcher.ts` /
  `components/AgentStatusBar.tsx`; this fork has neither, so the port is the lib
  half (`MAX_SESSION_STATS_IDS` out of the route and into `lib/session-stats.ts`,
  where a caller can batch by it) plus the cap tests, and the client half is
  recorded as N/A rather than invented. Inventing an agent switcher to host
  upstream's caller would be the fork adopting upstream's UI, which the merge
  rules already decline.
- **A steered report stays a custom message.** Upstream delivers the report
  through its `subagent-ui.ts` into `AgentStatusBar`; the fork's surface is the
  report card that renders a `pi-web:subagent-notification` message. The fork's
  `sendCustomMessage(message, { deliverAs, triggerTurn })` takes the same custom
  payload with `deliverAs: "steer"`, so the delivery channel changes and the
  rendering does not, and the fork's completion notice keeps owning the announcement.
- **A steered report marks no run.** `markSubagentReportRun()` exists so a run a
  report *starts* announces with the report's sentence. A report steered into the
  user's own run starts nothing: marking that run would replace the user's own
  completion sentence with the child's. The follow-up path keeps the mark.
- **The run boundary is an entry index, not a clock reading.** #1739's first
  shape (upstream 61695daf) filtered assistant entries by `timestamp >= dispatchedAt`;
  the fork's real-SDK integration test resumes a child in the same millisecond as
  the run it follows, and the resumed run reported `FIRST_RESULT\n\nRESUMED_RESULT`.
  Upstream's follow-up (3fbbe2f4) already made it `entries.slice(startedAt)`;
  entries are append-only, so an index is exact and has no clock to skew.
- **Read the transcript the way pi projects it.** pi omits a message with a
  `context_edit` carrying no replacement (its recovery before a provider retry, and
  a `length`-truncated draft before a compaction retry) and rewrites one with a
  replacement. Joining raw entries joined a draft pi had thrown away in front of
  the retried report, so `runResultText()` applies the edits (latest wins) first.
- **The SDK's data is not the fork's assertion.** pi 1.6.0 moved
  `qwen-token-plan-cn` from `token-plan.cn-beijing.maas.aliyuncs.com` to
  `token-plan.maas.qianwenaiapi.com` and dropped `supportsDeveloperRole` from the
  model entry. The fork's `builtin-match` test failed because it pinned 1.5.2's
  endpoint; the fix follows the SDK (new endpoint, and the compat field 1.6.0
  does report), not a weakened assertion.
- **Drift is a sync's job.** `npm run drift` names 6 files past
  `scripts/fork-ownership.json`. Measured on `pi-desk-main`, the same 6 disagree,
  so the registry update belongs to the next upstream sync; a backport that
  rewrites the registry hides its own divergence.

## Tailscale Serve: the tailnet URL belongs to the port the user opens
- **The machine's serve config is not this process's to own.** `tailscale serve`
  keeps one `/` handler per machine, so the startup registration is a global write.
  A process may only make that write when its port is one the user launched Pi on
  and will keep: `isAutoServePort()` refuses the IANA ephemeral range (≥ 49152),
  which is what macOS hands a bind on port 0 — the packaged app's last-resort
  `choose_port` and `verify-packaged-codemode.mjs`'s `freePort()`. A refusal
  touches nothing: no `serve status`, no `serve --bg`, no Tailscale app launch.
- **Fix the writer, and keep the feature.** The report blamed `npm start`, but
  `-p 30141` beats `PORT` in `resolveServePort()`, so that launch could not have
  written 55530; the offenders are the ephemeral-port launches. So the fix
  classifies ports, it does not disable the startup registration (the packaged app
  on 38471 and `pi-web --port` keep working), and the verify script also gets
  `PI_WEB_DISABLE_TAILSCALE_SERVE=1` — belt and braces, the same env the e2e
  harness uses.
- **A stable port self-heals, so no cleanup pass.** `tailscale serve --bg <port>`
  replaces the `/` handler, so the next `npm run dev/start` on 30141 repaired the
  hijacked mapping by itself; deleting "stale" mappings the code did not write
  (paths the user configured by hand) is not ours to do.
- **The default port is the only port the startup may claim** (`isDefaultServePort`,
  the `not_default` outcome). The range rule alone was not enough: `npm run dev` walks
  off 30141 to the first free port, so a second checkout's server on **30142** is a
  live, stable, registered-range port — and its boot moved the machine's one `/`
  handler off the Pi the user opens (`[tailscale] tailscale serve status (port 30142)`
  → `/ proxy http://127.0.0.1:30142`). It returns before the first CLI call, so it
  reads and writes nothing and prints no green status block; a deliberate `--port` and
  the packaged app's 38471 register with the command Settings › Remote access copies.
- **A deliberate `PORT=<ephemeral>` launch is the user's call.** Settings ›
  Remote access keeps copying `tailscale serve --bg <the page's port>`; that
  remains the way to register a port the app refuses to register for you.

---

# Branch picker decisions (2026-11-25)

- **The header's branch chip always wears `BranchIcon`.** A worktree session used to
  wear `WorktreeIcon`, giving one row `[folder] pi-desk  [worktree] wt/x`: the same glyph
  twice and a claim about the folder in front of a branch name. The project row is the
  chip that says which folder this is (its tip carries the path), so the checkout glyph
  lives there; the kind stays in the words (`chat.gitWorktreeBranchTitle`,
  `chat.branchTipWorktreeLabel`), which is where a phone and a screen reader read it.
- **A branch row's name is the switch; its one trailing button is the worktree that
  branch can start.** The second (branch) glyph did what the label already did, and a
  button on a row git would refuse (this folder's own branch, a branch a worktree holds)
  promises a click that answers with an error. The worktree button opens the
  new-worktree form, never a list of names.
- **The branch page is the tree and the panel's first page.** No `Project actions` step,
  no back rows; Escape, Cancel and a click outside close it. The `Worktrees…` item is
  gone from the DOM panel because every branch with a folder is a row of the tree with
  the glyph that says so, and a removal is confirmed in that branch's own row. The
  desktop shell keeps its native popup with its page, and answers with the same
  `buildBranchRows` order.
- **Nothing in the panel may be cut, so the panel is as wide as its longest name**:
  `width: max-content`, a 240px floor and a `min(420px, calc(100vw - 16px))` cap; a name
  breaks inside a word at the window's edge, a `remote` / `worktree` tag keeps its word
  whole. A branch name exists nowhere else on the screen; an ellipsis over one is data
  loss.
- **The new-worktree form names the base branch and the destination folder.**
  `worktreePathForBranch()` in `lib/branch-tree.ts` mirrors `sanitizeBranchForDir()` in
  `lib/worktree.ts`: one rule in two places, pinned by `lib/branch-tree.test.mjs`.
- **`~/Desktop/custom-bak.css` is adopted into `app/native-theme.css`, not into
  `custom.css`.** Fork rules belong in the fork's theme file (the upstream CSS is
  byte-identical and `custom.css` is the user's own runtime file); the adopted block is
  marked as such, including the squares-it `.agent-session-panel` corner, which
  `components/AgentSessionPanel.test.mjs` now pins as the panel's own call.
- **The browser checks keep their control passes.** `e2e/branch-menu-rows.mjs` re-serves
  the fixture with the four width rules surgically removed and expects the overlap back;
  a check that cannot see the bug it was written for is not a check.

- **The composer's cross-device mirror is deleted, not repaired.** Its whole
  failure class came from one shared record that every device wrote and read
  back: a copy arriving from the server repainted the composer the user was
  typing in (text replaced, screenshots dropped), the device whose clock ran
  ahead won every race, a blank copy wiped a prompt, an oversized attachment
  made the write land trimmed — and the fix for each was another stamp,
  signature or "this composer stopped being mirrored" set. Per-device copies
  remove the surface, so the guards go with it: `components/ChatInput.device-copies.test.mjs`
  pins `lib/composer-sync.ts`, `lib/composer-draft-store.ts` and
  `app/api/composer-draft/**` absent, because a merge that restores them restores
  the wipe with them.
- **"No device edits another's content" is enforced by the store, not by the
  client's good manners.** A record is addressed by `(composer identity, the
  caller's own deviceId)` — the device id is a segment of the record, never of
  the key, so there is no address that names another device's copy — and the
  store mints a write token on a device's first write and requires it on every
  later write and delete (403 without it). Two browsers on one Mac are two
  devices, each holding only its own token, which is exactly what the feature
  needs.
- **A copy never writes the composer.** The poll updates a list; the only path
  from a copy into the text is the row's click, which prepends the copy before
  what is typed here and joins its attachments — the existing prepend /
  `mergeRestoredSubmissionDraft` rule, not a second merge path. The row stays
  after the click: the copy belongs to the device that typed it, and picking it
  up twice is the user's business.
- **A row is read-only by construction.** `components/ComposerDeviceCopies.tsx`
  borrows the outbox's surface and drops its action column: no edit, no delete,
  no send. Its marks are the machine and its browser and they never hide below
  480px, where the outbox's queue mark does — on a phone, "whose draft is this"
  is the row's whole information.
- **The row's mark is a pair — the machine, then the browser that typed the
  copy — and the device slug is not printed.** A row wears the device glyph (a
  screen, a rounded phone, a tablet) in front of the browser glyph (Safari's
  compass, Chrome's wheel, Edge's swirl, Firefox's fox, Opera's O). The first
  cut at this drew only the browser, and two Safari rows — one from a MacBook,
  one from an iPhone — came out as twins: the machine answers "which device", the
  browser answers "which app", and a row needs both. `mac-content-copy` was
  printed beside the marks and read as scan noise, so the slug from
  `deviceCopyNames` is the row's `title` and `aria-label`
  (`mac-content-copy · Safari`). `browser` is part of the record
  (`detectBrowser` → the PUT body → the store's `browserFor`, capped on the
  route), so the mark comes from the device that typed the copy and no
  caller-supplied string reaches the renderer. Chromium forks are matched before
  Safari: every Blink UA ends with `Safari/537.36`, and a headless Chromium says
  `HeadlessChrome/`, so a `\b` before `Chrome/` would call both Safari.
- **A browser with no mark draws no brand, never a guess.** `other` has no entry
  in `BROWSER_GLYPHS` (Vivaldi, the DuckDuckGo app, an Android WebView) and a
  record written before browsers were recorded has no browser: `BrowserCopyGlyph`
  returns `null` and the row is marked by its machine alone. The device glyph is
  redrawn at the app's stroke weight (2, round caps) — the phone was a thin slab
  that read as a line at 15px.
- **The device slug, not a hostname, names a copy.** `mac-content-copy`,
  `iphone-content-copy`, `ipad-content-copy`: the label is a sanitised slug from
  what the browser reports (iPadOS 13+ asks for the desktop site, so
  `maxTouchPoints` decides before the platform name does), and a second device of
  the same label carries its own short id. A visible name must not carry a
  hostname, path or user name.
- **A partial copy says so.** The caps drop an oversized image and count it
  (`droppedImages`/`droppedFiles`) and the row names what is missing. A read-only
  copy that reports itself incomplete is honest; the mirror's silently trimmed
  copy was what repainted a composer without the screenshots the user had just
  added.

## A finished run's title is read from the session that ran (missing notifications)

- **A notification's title is a hard gate, so its reader must be dumb-safe.**
  `announceRunEnd` refuses a run it cannot title — "Session complete" cannot say
  which task ended, and the user rejected that format. That makes the title reader
  load-bearing: one reader that returns `null` silences every channel of one real
  finished task. It is now read from the live session's own entries first, with the
  file as the fallback for a run whose session is not live in this process.
- **A bounded read is a budget, not a window.** A session's first prompt is one
  JSONL line, and with a screenshot attached it carries a few hundred KB of base64.
  Cutting the file at a fixed byte offset cuts that line in half and the line stops
  being JSON, so "read the head of the file" silently means "no title for every
  session that opens with an image". The reader walks lines and caps the *bytes
  read*; it never truncates the line it is reading.
- **Oversized lines are filtered by shape, then parsed for real.** A line over
  256 KB is skipped only when its prefix says it is not a user message; a line that
  passes the check is parsed, so the shape test can cost a title but can never
  invent one. Tool results carry base64 too, and parsing a 10 MB line to learn it
  is not a prompt spends the end of a run.
- **No concurrency gate was added.** The report says "4 tasks running"; nothing in
  the announce path counts other sessions, and the replay reproduced the miss with
  one session. The parallel tasks made it *noticed* (the other three were still
  running, so nothing else had popped either). Announcing at the run's
  `agent_settled` stays the rule (464f9678).

## Item 11: the right panel's Git view

- **`runGit` is exported, not re-implemented.** The commits layer
  (`lib/git-log.ts`) runs git through the bounded runner that already lives in
  `lib/git-changes.ts` (renamed from a private `git()`), so the app has one timeout,
  one buffer cap and one place where a git argument list is audited.
- **The commit's patch is handed to the file viewer's `DiffView`.** `DiffView` is
  exported from `components/FileViewer.tsx` and imported by the panel. A second diff
  renderer was the obvious way to build this and is the thing the panel must not be;
  the export is the whole cost of sharing. The panel is `dynamic`-imported, so the
  viewer's markdown/syntax weight stays off the shell's load.
- **`patchForFile` lives in `lib/patch.ts`**, beside `parseUnifiedPatch`, not in the
  panel: cutting one file's section out of a multi-file patch is patch knowledge, and
  the panel and any later caller should read the same rules (`a/x => b/y` renames
  included).
- **A merge's diff is against its first parent, and the panel says so.** `git show`
  prints nothing for a merge; `git diff <sha>^1 <sha>` is the diff the commit *did*,
  and the row names it (`gitPanel.mergeCommit`, `gitPanel.mergeCommitHint`).
- **Ref and size limits are named, not implicit.** `isSafeGitRef` +
  `--end-of-options` on every rev argument; 40 commits per page, capped at 200; a
  patch over 2 MB answers `supported: false, reason: "too-large"` and the panel says
  the diff is too large rather than streaming 40 MB into a tab.
- **No git on a timer.** The view reads when it is shown; the reload buttons are the
  only other entry. A polling branch list is a git process per open panel.
- **The popup plumbing was out of scope and is out of the tree.** A Git button does
  not own exit animations of nine unrelated popups; the popup files are back to their
  pre-task content (ProjectPicker to `HEAD`, the three menus minus my calls), because
  the shared dev server compiles the whole app and a half-finished expression in one
  popup blanks every page of the tree that the other eleven items are measured on.

## The extension statuses moved to the Session stats card; the widgets did not

- **The statuses read in the card, not under the composer.** `ctx.ui.setStatus`
  lines (LSP, background tasks) were a bordered strip at the window's bottom
  edge: it folded every status into one 17px line, clipped what did not fit, and
  cost the conversation a row for a readout nobody consults while typing. The
  Session stats card is opened to read, so the same lines go there, one row per
  status in key order, colors kept, rows wrapping.
- **The extension widgets keep the composer's strip.** A widget is a control: it
  expands a panel above itself and answers clicks. A header card closes on the
  next click and on any session switch, so moving the widgets there would break
  the extension-compatibility rule (a pi CLI extension's UI has to stay usable).
  The strip is therefore conditional on `belowEditorWidgets.length > 0` and
  carries no status line any more.
- **The lift is a prop, cleared on unmount.** `onExtensionStatusesChange` follows
  the existing `onSessionStatsChange` / `onContextUsageChange` pattern; clearing
  on unmount is what keeps a session switch from showing the previous session's
  LSP line in the new session's card.
- **A card with only statuses is openable.** The More menu's row used to be
  disabled with no stats and no context; `sessionPanelHasContent` adds "has
  statuses", because an extension reports state before the session has usage.

## Memory release (branch `fix/memory-release`)

- **The heap ceiling is a policy module, not a script flag.** `bin/server-flags.js`
  decides the ceiling (dev 2048 MB, production and the desktop sidecar 1536 MB,
  `PI_WEB_MAX_OLD_SPACE_SIZE` to change it, `0`/`off` to leave V8 alone) and every
  entry point asks it: `npm run dev` (through the new `scripts/dev-server.mjs`),
  the LAN scripts, `bin/pi-web.js`, and `desktop/server-launcher.cjs` (in-process
  through `v8.setFlagsFromString`, which is the only way that reaches a forked
  server without re-exec). The cause is measured: `next dev` forks its server child
  with `--max-old-space-size` = half of physical RAM (`next/dist/cli/next-dev.js`),
  so on a 128 GB machine V8 was told to grow to 64 GB and did — 18.62 GB peak.
- **A production build sets the ceiling with `NODE_OPTIONS`, not in-process.**
  `bin/pi-web.js` re-execs with the flag; the flag has to be on the command line
  because V8's heap limit is read at startup. The desktop launcher's
  `v8.setFlagsFromString` is for the sidecar's own worker, not for the heap limit.
- **No count cap on warm sessions.** `lib/idle-session-cap.ts` documents why
  0.8.1's count of 4 was removed (switching among a few small sessions
  cold-started every one). The axis is bytes, so the byte budget went down
  (256 → 64 MiB) and the grace went down with it (30 → 15 s). The newest session
  is still always kept.
- **A session the page only read is released at 10 s; a session that answered a
  prompt is not.** `AgentSessionWrapper.everPrompted` is the difference. A viewer
  is rebuilt from the read-only view cache, so the release is nearly free; a
  session the person ran is the one they expect to come back to, and it keeps the
  byte cap and the idle timeout.
- **The page reports leaving; the server does not guess.** A selected page renews
  the lease every 30 s and every renewal restarts the idle countdown, so
  "switched away" is invisible to the server. `POST /api/agent/[id]/release`
  carries that news (with `keepalive` so a closing tab delivers it), and it is
  refused while an event stream is attached — a second tab is a reason to stay
  warm. A run in progress is never cut short: the idle timer re-arms while the
  session runs, and Stop's forced deadline is never shortened.
- **A cache that cannot name its bytes cannot be released.** Every long-lived
  `globalThis` store now registers a pruner (`lib/cache-registry.ts`): its bytes
  and a `prune(target)` that drops the coldest entries. `lib/cache-registry.test.mjs`
  fails when a store the debug meter names has no pruner, which is how the next
  cache added to the server gets noticed.
- **The valve halves, it does not empty.** Running the valve with a target of
  zero would drop the artifact index and every listing on a single sample, and
  the next page would rebuild all of it (a rescan of every session file). Each
  store goes to half of what it holds, once a minute at most, sessions first
  (cheapest to refetch), caches second, V8 last.
- **`global.gc()` is a dev knob.** The debug route's `?memory=1&gc=1` and the
  bench start the server with `--expose-gc`. Production does not: a full GC on a
  1.5 GB heap is a long pause, and the measured fact is that RSS does not fall
  while the ceiling is far above the live set — the ceiling is the collection
  trigger, which is why the ceiling and the budgets were lowered together.
- **Live sessions are not opened slim.** `lib/session-slim-load.ts` builds a
  `persist=false` manager on purpose. Opening a *live* wrapper from slimmed
  entries would let pi's `_rewriteFile()` (called on version migration and on
  session replacement) write the slimmed entries over the real transcript, losing
  every payload it dropped. Measured gain (~120 MB of a 129 MB file) is not worth
  a transcript-destroying path, so the read-only view cache keeps the slimming and
  the live wrapper keeps the whole file.
- **The read-only view cache is a heap budget now** (12/256/64 MB → 8/96/32 MB).
  The old numbers were chosen before anything measured a heap; a measured browsing
  run pinned 158.9 MB there alone. Re-reading a session from disk is the refetch.

## Search prompts, one session mention, attachments across a reload

- **The sidebar's search box answers prompts in two tiers, not one scan.** Typing filters the
  tree through the existing rule (`lib/session-title-search.ts`: title + first prompt). A query
  the tree cannot answer (≥2 chars, no rows) settles 500ms into `scope=prompts` — every session's
  own prompts, read through the calendar's fingerprint-cached `cachedSessionPrompts`
  (`lib/session-prompt-search.ts`, `GET /api/sessions/search?scope=prompts`). Auto-running the
  whole-transcript scan on every keystroke was tried and measured on this machine: 500 files
  against a 3s budget returned **zero** rows for a title fragment the tree had just matched, so
  the box would have answered "no matches" to a query with matches. Enter keeps the transcript
  scan as the explicit, wider question, and Escape returns to the tree.
- **`SessionSearch` is mounted UI, not declined UI.** AGENTS.md listed it as declined upstream UI
  while the fork's sidebar had been mounting it for the search box's results since the backport.
  The line is corrected: a merge that deletes the import leaves a search box that searches only
  titles, and `components/SessionSidebar.session-search.test.mjs` is the guard.
- **One label rule for a session mention** (`sessionMentionTitle`): name, else the first prompt in
  full (newlines → spaces, `"` → `'`), else the id. The 50-character cut is gone because the label
  is a lookup key: the send path resolves `#"<label>"` through the label → id target the composer
  registered, and a cut prompt matches no session, so the mention arrived as literal text. The
  palette and the row menu both call the rule, and the menu's insert goes through
  `ChatInput.insertSessionMention`, which registers the target. The id (not "Untitled session")
  names a session with no name and no prompt, because labels are map keys and a shared
  placeholder would collide across such sessions.
- **A draft's attachments go to IndexedDB, not to localStorage.** localStorage is text-only by
  design: ~5 MB per origin, shared with 50 drafts. The byte store (`lib/draft-attachment-store.ts`,
  `pi-web:draft-attachments`) keeps one record per durable draft key — a session, or a project's
  `parked-new:<cwd>` — capped at 10 images / 4 MB each / 8 MB per composer / 10 composers. A
  signature per key skips the write when the attachments have not changed, which is what makes
  per-keystroke draft writes cheap. Attachments are read back on request
  (`loadStoredDraftAttachments`) and applied only to a composer with nothing attached; where the
  browser has no IndexedDB (private mode, an embedded view that blocks it) everything behaves as
  before, so the text draft never depends on the byte store.

## The reload that keeps its screenshot: which key answers, and who may delete

The first cut of the byte store passed its unit tests and lost the picture in the running app: the
record was written under the project's parked key and deleted by the reloaded page before the
composer asked for it. Two rules fix that, both in `lib/draft-store.ts`.

- **Reads may derive the parked key; writes may not (unless they own it).**
  `durableAttachmentsKey` is the mirror (`parked-new:<cwd>`, registered by the app shell) or the
  key's own record; `durableAttachmentsKeyForRead` adds the parked key derived from a fresh
  composer key, because the shell's registration effect lands after the composer's mount effect.
  `durableAttachmentsKeyForWrite` uses that derivation only for a key the page has opened
  (`ownedDurableKeys`), so a stale composer key cannot delete or overwrite the record its
  successor owns. The derivation matches the cwd suffix against the parked keys the page knows
  (`knownParkedKeys`) rather than splitting `new:<draftId>:<cwd>` on a colon: a restored composer's
  id is `initial:<cwd>`, and a Windows cwd carries a drive letter's colon, so the split produced a
  doubled key and the reload restored nothing.
- **Only a page that has the bytes may throw them away.** `dropDurableRecord` deletes on a send,
  and on a cleared box or a removed picture only when this page wrote the record or read it into
  its composer. A reload writes text-only drafts — its own restore, `rekeyDraft`'s handover from the
  parked key, a composer that moved on — before its async read of the bytes lands, and a delete from
  any of those is the user's screenshot lost on refresh. `rekeyDraft` also merges one draft rather
  than concatenating two (`mergeRekeyedDraft`): the composer's key is seeded from the parked draft,
  so a union showed the same prompt twice, joined with a blank line, and the same picture twice.
- **The composer's edits outrank the store's answer.** `attachmentsTouchedRef`
  (`components/ChatInput.tsx`) marks a key whose attachments the user edited on this page; a restore
  snapshot arriving after that is dropped, so a box the user cleared is not refilled by an older read.
## A fixture's answer comes from the server, never from the component (2026-07)

`e2e/git-panel.fixture.jsx` answered `getRemoteBranches` from the shape the
component asked for, and the panel passed at five viewports while the real server
answer crashed it in the browser. A harness whose fixture and component were
written from the same assumption tests the assumption, not the seam.

Rule for this panel: every fixture answer is read off the service (`lib/git/**`)
or off a real repository, and where a shape is load-bearing a test pins the
server side too (`app/api/git/flow.test.mjs` asserts that a remote group has no
`name` key). A `useGitQuery<T>` whose `T` was typed by the caller, not copied
from the command's return, is the same bug in the other direction — the compiler
is told a lie and stops helping.

## The row owns its menu, and the menu opens under the row (2026-07)

The file tree's hover buttons (`@ mention`, download) took width from the name at
a narrow panel and offered two actions out of ten. Every row now has a menu
button, and the menu opens under the **row's** left edge — for the tree
(`components/FileTreeMenu.tsx`) and for the Git panel (`anchorTo` in
`components/git/git-ui.tsx`, walking `closest(".git-branch-row, .git-log-row,
.git-shelf-row, .git-change-row, [data-git-menu-row]")`). A menu anchored to a
16px button at the far right of a wide row reads as a menu about the button, and
in a narrow panel it lands off the row it describes.

**Delete goes to the system Trash** (`lib/trash.ts`, the rule that removed chats
follow). A taken name is refused, never silently overwritten; an explicit
overwrite is the only path that removes what is there. A project root is not the
tree's to delete.

**A compare tab is a separate view**, keyed `compare:<a>:<b>`, not a mode of the
file tab. The same file opened plainly is a different question, and one tab id
cannot carry both.

## The Git panel lives as long as the right sidebar, not as long as its toggle (2026-07)

`GitPanel` is mounted while `rightPanelOpen`, and hidden when its own toggle is
off. Reopening the Git view is a look at the same repository; the panel refetches
on its refresh buttons, on the `GET /api/git/events` stream, and when the sidebar
itself closes and opens again. A panel that re-reads git on every tab switch
flickers, and on a big repository it is a second of blank list for a glance.

The consequence is written down because it is a real cost: while the sidebar is
open the panel's queries and its SSE stream stay alive, so a hidden panel keeps
watching the repository. That is the same liveness the panel has when it is
visible, and it has no timer.

## A completion's kind decides whether Monaco keeps it (2026-07)

`SuggestModel` builds a disabled-kinds set from `editor.suggest.show*` and drops
every item whose kind is in it — no log, no notice, a popup that says "No
suggestions". The document's own words are `CompletionItemKind.Text`, so
`suggest.showWords: true` is not "turn Monaco's word list on" (`wordBasedSuggestions`
stays `"off"`, our provider owns the vocabulary); it is the switch that keeps our
own items. `Keyword` — the kind this editor used first — is filtered out by
`showKeywords: false`.

## A guard follows the code it guards (2026-07)

Three source-shape guards failed because the code they name moved, not because
the behaviour went: the composer's model picker is a row of the `+`'s menu
(`AgentsConfig.test.mjs` now reads `ComposerPlusMenu.tsx` and ChatInput's
`model={modelOptions…}` handoff), the tree's mention/download actions live in the
row menu (`SessionSidebar.file-search.test.mjs` asserts the menu items and the
shared `actions={actions}`), and the selector's filtered call takes `options`
where the guard expected `sortedOptions`. Each assertion was rewritten to the
file and shape that carries the behaviour, with the reason beside it. Deleting an
assertion is not the move: every one of these three still fails if the behaviour
goes.

## A stream that answers is not a timed-out session (2026-11)

The page's readiness wait was one 60 s timer armed at the socket, cleared only on
`connected`. The server's 30 s heartbeat — whose only job is to say "alive, still
starting" — did not touch it, so a session that needs more than a minute (a dev
route compile, extensions and MCP servers loading, a large transcript, a phone on
a slow link) was reported as "Timed out starting the agent session. Please try
again.", and `fail()` closed the healthy stream and restarted the start from zero.
The window is now silence (`readinessTimeoutMs`, re-armed by any data) under a
ceiling (`readinessCeilingMs`, counted from the socket). The trade-off is real: a
session that is genuinely wedged keeps its page waiting up to 300 s instead of 60,
and the page's send sits behind that wait. The accepted side of that is the
`snapshot()` the Debug panel reads — `state`, `readyState`, `lastHeartbeatAt`,
`lastError` — and the failure's own words: silence says retry, a ceiling says the
session is slow. Trusting the heartbeat is the whole point; a rule that ignores it
is a rule that fails the healthy case.

## The pressure valve is measured against what it can release (2026-11)

`overBudget` was `rss > PI_WEB_MEMORY_BUDGET_MB`. On macOS, RSS carries the
read-only library mappings (the dyld shared cache, resident) and Turbopack's mmap'd
module graph: this app's dev server measured 2.9 GB of RSS, 1.1 GB of physical
footprint, and 0.52 GB of heap plus external stores — so a healthy process was
"over budget" from its first minute and the valve printed a line a minute to release
1 MB. The trigger is now `managedBytes` = `heapTotal` + max(`external`,
`arrayBuffers`): exactly what the valve's two moves (drop the stores, `global.gc()`)
can reach. Dev's budget follows the meaning and sits at the heap ceiling (2048), not
above an RSS that no release can lower. What this stops detecting is growth in
neither bucket — a native leak in an addon, mmap'd files. That is not blind: `rss`
and `peakRss` stay in the report, `scripts/memory-bench.mjs` measures RSS and
"given back" as its headline, and `lib/server-memory.ts` names the buckets that
carry the external stores. A valve that fires on pages it cannot free is noise, and
noise is what trains an operator to ignore the one line that matters.

## This branch (`wt/md-aimerge-anyfile`) — the four features

- **A conflicted merge is left mid-merge, and one session finishes it.**
  `merge --abort` on the way past would destroy the exact state the session is
  prompted to read (`MERGE_HEAD`, `git diff --diff-filter=U`). Trade-off: the
  working tree is dirty until the session commits, and the panel shows the merge
  state honestly. The alternative (abort and hand the reader a *described*
  conflict) loses the base/stage information that makes a resolution correct.
- **Only a conflicted merge starts a session.** A clean merge is a notice, and a
  refused merge is git's own words. Opening an agent session for either would
  cost the user a run and a bill for news they can read in one line.
- **The web opens a folder as a new browser tab; the desktop swaps in place.**
  A browser has no way to change the project under a page that has a session,
  file tabs and streams open, and a project per tab is what its model supports.
  `?files=1` opens that tab's file list, then leaves the URL, so the tab's own
  reload restores the layout the user left (a permanent flag would fight them).
- **The panel's menus are the shell's actions on the panel's button.**
  `AppPopoverMenu` draws rows, `useAnchoredMenu` places and closes them,
  `AppShell` owns what they do; `TabBar` and the file-list toolbar gained no
  behaviour. Rejected: giving `TabBar` an `onNewTerminal`-shaped callback per
  row, which would scatter the same decisions (chat policy, desktop/web, project
  guards) across the components that only draw them.
- **A temp file's tab is `{ kind: "untitled" }`, and its Save As belongs to the
  shell.** The viewer owns a buffer; the shell owns tabs, paths and native
  dialogs, so `onSaveAs` crosses that boundary once and the tab becomes the file
  tab for the file that now exists. Rejected: a path allocated on disk at
  creation (a hidden temp file the user never asked for, and "Save As" that
  renames a file they never named) and a download-only flow on desktop (the OS
  panel is the point of the desktop app).
- **A path from the native open panel is authorized by a route, granting the
  containing folder only.** `allowFileRoot(dirname)` — enough for the tab to read
  the file and its relative links, not enough to read the disk above it. The web
  has no such door at all (no panel answers with a path), so it declines in the
  app's words.
- **The generated-folders switch moved into the project menu** rather than
  keeping a second eye button in the toolbar: the toolbar row is out of width on
  a phone, and the switch is a choice about the tree, which is what the menu
  names.

## A build does not type check a build directory it did not write (2026-11)

`npm run build` died in "Running TypeScript" with seven `TS2307` errors, every one of them
inside `.next-desktop` — a gitignored directory the build never touched. tsconfig listed
`.next-desktop/types/**/*.ts` and `.next-desktop/dev/types/**/*.ts` in `include` (added with
the macOS desktop app), so every web build type checks the *desktop* build's generated route
validators, and that generated list is only as fresh as the last desktop build. This
checkout's came from a tree that still had `app/api/cache-miss-notices` and
`app/api/composer-draft`; those routes are `notices` and `composer-copies` now, so the build
failed on a directory that was simply behind the source.

Deleting the directory fixes one machine. The fix is the config: the two globs leave
`include`, and `.next-desktop` goes into `exclude`. `include` alone would not hold —
`next/dist/lib/typescript/type-paths.js` adds `<distDir>/types/**/*.ts` and
`<distDir>/dev/types/**/*.ts` for the distDir of the run that is executing and rewrites
tsconfig.json while it is at it, so a desktop run re-adds its own globs. `exclude` is what
survives that, because `writeConfigurationDefaults.js` fills `exclude` only when the key is
missing entirely. The cost, written down: the desktop build's generated validators are now
out of the TS program in both modes. What those files check — a route handler's exported
`config` and params signature — is checked by the same generated validators in `.next/types`
of the web build, over the identical route set; the desktop build compiles the same routes in
its own run. No app route's types are checked in only one mode any more.
`scripts/next-build-config.test.mjs` pins the include list, the exclude entry, and the shape
of the two webpack rules below.

## A dynamic-dependency warning is silenced by the module that means it (2026-11)

The same build printed `module.createRequire failed parsing argument` four times. The call is
the behaviour: `createRequire(join(process.cwd(), "package.json"))` finds the
`pi-background-tasks` copy this checkout ships, and the resolution has to be relative to the
app's cwd, because a linked worktree's bundle location has no copy of its own. webpack's
parser takes `createRequire(...)` calls over and warns on an argument it cannot evaluate.
`parser: { createRequire: false }` scoped to `lib/background-tasks/extension.ts` leaves the
call to Node, exactly as written. Measured in this tree's webpack: the shorthand form works,
the nested `parser: { javascript: { … } }` form does not reach this module.
`app/api/sessions/[id]/export/route.ts` is the same story one level up — it imports pi's
exporter from a `pathToFileURL()` of the installed pi package, so "the request of a dependency
is an expression" is true of that module by design and gets `exprContextCritical: false`.

Both switches stay per module. Never `config.module.parser`: those two warnings are how a
bundle that cannot see a real dependency reaches a build log, and turning them off app-wide
would trade the signal for four quieter lines.


---
## History — earlier branches (inherited notes, not this task)

Kept for provenance. The section above is `wt/aimerge-openfilefolder`; everything below
was written by the branches this one was cut from and is labelled by them.

# DECISIONS

## 2026-11-28 — five UI fixes from the screenshots (wt/ui-enhancement)

- **The repo switcher's menu is a window-level popover, not a box inside the panel.**
  The panel is a side card, roughly a third of a wide window; the menu's rows are project
  and branch names, which are longer than that. The alternative — widening the panel, or
  ellipsising names with a tooltip — keeps the list unreadable, and a tooltip is a second
  gesture for information a list should carry. The cost is that the menu is now placed in
  JS from the button and clamped by hand (`max-width: calc(100vw - 16px)`), the same
  trade the composer's menus already make (`lib/composer-panel-placement.ts`).
- **A mouse menu opens at the pointer; a keyboard menu opens at the row.** The row is the
  right anchor when a key opened the menu, because the reader is reading the row. Under a
  mouse the pointer is the anchor, because the hand is at the row's right end and a menu
  400px away makes the eye hunt. Keyboard-synthesised clicks (`detail === 0`) are treated
  as keys, so Enter on a focused row does not jump the menu to the cursor's stale
  coordinates.
- **The composer band is transparent to the wheel; its children keep the pointer.** The
  band is the full width of the chat column with centred cards, so most of its area is
  empty margin. `pointer-events: none` on the band and `auto` on the children is the
  narrow fix; a JS wheel handler on the band was rejected (it would have to forward
  inertial scrolling and would fight the composer's own drag targets), and shrinking the
  band was rejected (its background paints the fade under the composer). The cost: a click
  in the band's padding no longer reaches the composer's field.
- **Per-level heading colour is a line decoration, not a token colour.** Monaco tokenizes
  every markdown heading as `keyword.md`, so the token layer cannot know the level; the
  level is read from the text (`lib/editor/markdown-headings.ts`) and painted with
  decorations. The cost is a second pass over the document on every content change (the
  model's own lines, fenced blocks tracked), and decorations that must out-rank Monaco's
  injected token CSS — measured, not assumed, in `e2e/markdown-editor-ink.mjs`.
- **The heading ladder's colours are named tokens (`--heading-level-1…6`), not six
  literals in three places.** The editor, the outline and any later view read one pair of
  theme blocks, in the palette's own rule that a component paints no colour.
- **A 404 on the entry route is retried once, then spoken in words.** The alternative —
  reproducing first — was tried (1582 route fetches, a live run, a browser run) and did
  not produce the report. Retrying once crosses the one window that explains a 404
  against an entry the stream named (a new session's flush); printing `HTTP 404` prints
  plumbing. A 500 keeps its number, because that number is news.
- **The baseline e2e failures are recorded, not repaired.** Six checks fail at the base
  SHA with the same messages; fixing them means deciding, for each, whether the app moved
  and the check is stale (the composer's `flexDirection` literal, the composer row's
  Reasoning/tools) or the app regressed (the phone's Git tab height, the disc's
  translucency, the thinking handover). That is a task of its own; this batch's rule is
  that none of them is caused by this batch, and BLOCKERS.md carries the evidence.

## The app's page-wide news rides one stream, and one repository's Git watchers share one

A browser gives a page about six connections per origin over HTTP/1.1, and the app held
six to seven long-lived SSE streams, so the panels' ordinary requests queued inside the
browser for minutes with no client-side deadline. The fix is the pool, not the server:
`app/api/app-events/route.ts` publishes the running set, the scheduled changes and the
background-task counts on one response (`lib/app-events/topics.ts` keeps each topic's
publisher, snapshot and frame, and stamps `topic` on every frame), and
`components/git/git-api.ts` puts a repository's watchers on the shared
`pi-web:git-events:<cwd>\0<repoId>` channel.

The trade-offs, in the open:

- **The shared URL is fixed, not keyed by page.** A shared stream is led by one tab, and a
  follower only receives what its leader subscribed to, so the query cannot vary per page;
  the three app topics are always the three. A client that wants one topic uses the
  individual route, which stays (`e2e/relay.mjs`, the phone's shell).
- **One response carries three topics, so one disconnect drops three subscriptions.** The
  bus owns the reconnect for all of them (`visibilitychange`, `online`), which is what the
  per-topic clients each did before.
- **The Git channel is keyed by `cwd` and `repoId`.** Two checkouts of the same project are
  different repositories and must not share a channel; two panels of one repository must.
- **A finished task still announces nothing** (AGENTS.md): merging the streams changed
  which connection carries the counts, never what a completion means.

## The deadline goes into `lib/fetch-timeout.ts`, and the reader's words come from the caller

The app already had `lib/fetch-timeout.ts` for exactly this defect class ("a request that
hangs is worse than one that fails… the app holds several long-lived SSE streams"). It was
extended rather than a second helper added: the deadline now rejects the race itself with a
`RequestTimeoutError` (`isRequestTimeout`), forwards the caller's `signal` by hand
(`AbortSignal.any()` is Safari 17.4+, this app supports 16.2), aborts the queued request at
the deadline so the starved socket returns, and takes the caller's translated `message`.
The default message stays `Request timed out after Nms` — the existing test pins it and the
chat's load-failure panel prints it verbatim.

20 s for a panel read (`PANEL_READ_TIMEOUT_MS`) and 8 s for the Git panel's "taking a long
time" notice, because a warm listing is 12–26 ms and a git command tens of milliseconds: a
read that needs twenty seconds is a queue, not work. The slow timer lives in
`useGitQuery` (the transport), not in the panel's views, which `components/git/hook-order.test.mjs`
pins to run none.

## A requested port is used as asked; only an unrequested port walks up

`npm run dev -p 30166` on an occupied 30166 stops with
`Port 30166 is already in use. Start on another with --port/-p, PI_WEB_PORT, or with no port at
all to take the first free port from 30141.` It never quietly lands on 30167. A bookmark, a
phone's pairing URL and an e2e harness all name a port because they mean that port; finding the
server somewhere else is worse than a failed start. Walking up from 30141 is the *default's*
behaviour, which is what makes N concurrent checkouts work with no configuration at all.
`bin/worktree-port.js` is the one resolver; all five entry points call it.

## npm owns the port spelling; the launcher reads what npm forwards

`npm run dev --port 30143` is an npm option, not an argument for `next dev`: npm keeps the flag
and forwards the value as a bare positional, and `-port 30166` sets `npm_config_port=true` (a
boolean) on top. `readPortArgument` therefore reads numbers only — a literal `true` is never a
port — and `stripPortArguments` removes every spelling before Next sees the arguments, because a
bare number in `next dev`'s argv is a project directory. The glued `-p30166` is accepted as
unfixable: npm consumes the whole token and forwards nothing, so the launcher cannot know a port
was asked for; the docs name the spellings that work. `scripts/web-port-spellings.test.mjs`
measures this against a real npm instead of trusting the assumption, and prints the argv it got.

## A launcher that cannot find Next names the cause and the fix

The chain `require.resolve("next/dist/bin/next")` → package-root → a hand-built
`node_modules/next/dist/bin/next` produced a path that did not exist in a checkout with no
`node_modules`, and the launcher spawned it. `bin/next-launch.js` resolves the candidates,
checks that the file is there, and throws one paragraph: the checkout, what it looked for,
`this checkout has no node_modules`, and `npm ci` (with the warning that a dev server in that
checkout has to stop first, because `npm ci` removes `node_modules` under it). `npm install` is
not run automatically: it rewrites `node_modules` under a running server and its dependency
scripts need the per-version `allowScripts` approvals, so an unrequested install is a side effect
bigger than the missing one.

## The launcher prints the address Next serves, not the one it asked for

The allocator probes a free port, then Next binds it minutes later in the dev case, and Next
moves on its own when something took the port in between. `lib/browser-open.js` reads the port
out of Next's banner (`- Local: http://localhost:30142`,
`Port 30141 is in use, trying 30142 instead.`) and opens the browser there, printing the move.
The probed port stays the fallback for output that names no port.

## The write API refuses project-local secrets, not only the home-folder ones

`lib/credential-paths.ts` is anchored at the home folders, which is right for the
read side (`~/.ssh`, `~/.aws`, `.pi/agent/auth.json`). A project checkout can
carry the same names inside itself — a vendored `.ssh`, a deploy key, a
repository's own `.git/hooks`. Writes are policed structurally in
`lib/file-write.ts`: the secret directory names, the named credential files,
`*.pem`/`*.p12`/`*.key`, and any `.git` segment (a hook runs as the user, so
writing one is running code). `.env` stays writable: in a project it is
configuration the user edits, not a credential store.

## A save is refused when the file moved on disk, and the refusal is a name

The panel edits files the agent is also writing. `PUT /api/files/[...path]`
takes the `mtime` the editor read the file at and refuses with `CONFLICT` when
the disk time differs; the client shows Reload, and "Save over it" only when the
user asks for that (the route marks the response `overwritten`). The watcher
never replaces a dirty buffer, and a file that disappeared is `NOT_FOUND`, not
silently recreated. Codes, not prose, drive the save bar.

## The editor is Ayu Monokai; the read view keeps the theme-following palette

The generated `lib/editor/ayu-monokai.ts` is the editor's palette, from the
vendored theme file. The read view (`SyntaxHighlighter` with `calmCodeTheme`)
keeps painting from `--code-accent`/`--code-warm`/`--code-comment`, because that
palette follows the app's light/dark switch; pinning it to Monokai's dark canvas
would put a dark-only palette on a light theme. The editor is a deliberate dark
surface, so it can carry the generated one.

## The graph's lane colours are CSS variables, not literals in the component

`scripts/inline-style-tokens.test.mjs` keeps literal sizes, weights and hex
colours out of `components/**`. The Log graph needs eight distinguishable hues,
which the app's tokens do not provide, so they are `--git-lane-1…8` on
`.git-panel` in `app/native-theme.css` (with a `:root.dark` set) and the SVG
strokes reference them. One palette, in the fork's stylesheet, per both themes.

# DECISIONS

## The Branchshift Git panel and the editable file panel (this branch)

- **The Git panel is a port, not a rewrite.** `src/git/**` in Branchshift has no
  `vscode` imports, so `lib/git/**` is a copy (via `scripts/port-branchshift.mjs`)
  and its mocha suites came with it (`scripts/port-branchshift-tests.mjs`). A
  rewrite of 5.2k lines of git handling would have thrown away the parsing, the
  index transaction behind partial commits, the worktree path handling and the
  tests that cover them.
- **The command surface stays Branchshift's, behind one route.** The webview
  posted `{command, params, repoId}` to the extension host; the panel posts the
  same envelope to `POST /api/git/execute`. `lib/git/commands.ts` is a closed
  table — no command takes a shell string, an argv array, or a repository path —
  so the panel keeps its 70 commands without becoming a remote shell.
- **The repository is derived from an authorized cwd, never from the browser.**
  `lib/git/workspace.ts` discovers the checkout that owns the cwd, its sibling
  worktrees, and the checkouts nested inside it; a `repoId` is honoured only when
  discovery reached it. Worktrees matter here: pi-desk's projects *are* worktrees,
  and a worktree has its own index, HEAD and `gitDir` — an operation must run
  against the selected checkout, so each worktree is its own repository entry.
- **Two panels, one live signal.** The file tree keeps its cwd-scoped status
  projection (`lib/git-changes.ts`, which the explorer's dots and the
  changed-files group need) and the Git panel reads the full repository state
  from `lib/git`; both refresh from the same SSE stream, so a terminal commit
  moves both. Keeping one implementation for both would have made the explorer's
  tolerant, cwd-filtered view strict and repository-wide.
- **Branchshift's CSS variables are mapped, not copied.** The ported components
  read `--vscode-*` variables. `.git-panel` in `app/native-theme.css` defines
  those from pi-desk's own tokens, so the panel themes with the app, the fork
  keeps its "fork CSS lives only in native-theme.css" rule, and no second colour
  palette is invented.
- **The three-way merge editor is the one declined piece.** The sidebar has no
  width for three columns; Accept Yours / Theirs, the conflict list,
  base/ours/theirs contents, and merge/rebase continue-skip-abort are all there,
  and the file panel's editor is where a hunk gets resolved by hand.
- **CONTRIBUTING.md's out-of-scope list declines Git clients and file editing for
  upstream pi-web.** This fork wants both — the request is explicit — so they are
  built here, kept inside pi-desk's existing security posture (allowed roots, the
  desktop token, the web password), and recorded as a deliberate fork divergence.
- **The editor engine is chosen by measurement, not preference.** Both CodeMirror 6
  and Monaco standalone were installed and driven in the app (bundle size, theme
  fidelity, completion work). The one that wins is the one that gets the Ayu
  Monokai theme with the least duplicated palette and gives Tab-accept word
  completion without a completion framework.
- **A plain-text surface strips ANSI; it never renders it.** The running-tool status line
  ("Running bash… <progress>") and a tool card's result pane run a command's streamed
  output through `stripAnsi` (`lib/ansi.ts`) — the fork's existing rule for extension
  dialogs, notices, a folded panel's summary and the page title. Colourising the card with
  `AnsiText` was declined: that pane is deliberately muted plain text the user selects and
  copies, the palette belongs to the terminal theme, and the interactive bash pane
  (`components/ChatWindow.tsx`) is already the place that paints colours.
- **The worktree glyph is a fact about the folder, not about a name match.** The header's
  project chip, the composer's project chip and the branch list's current row show
  `WorktreeIcon` when the checkout the session works in is a **linked** worktree
  (`ProjectInfo.isWorktree` / `SessionInfo.isWorktree`), and the project folder on the main
  checkout and in a plain folder. The rule used to be
  `isWorktree && branchOwnsWorktreeFolder(path, branch)` — is this folder the
  `<repo>-worktrees/<branch>` the app made for the branch we are on — so that a linked folder
  switched to an ordinary branch read as a plain folder. The user's `main-bak` inside
  `auto-toc-worktrees/main-bak3-test-wt` then wore the folder glyph in all three places, and
  the user called it wrong: the folder is a worktree, the branch chip beside it already names
  the branch, and a folder is what a session touches. `lib/worktree-folder.ts` stays as the
  naming rule the new-worktree form shows while typing; no glyph asks it
  (`components/AppShell.worktree-project.test.mjs`, `components/ProjectContextMenu.test.mjs`,
  `e2e/branch-menu-filter.mjs`).

- **Tests never spawn OS processes.** `app/api/cwd/pick` and `app/api/notifications/local` are tested through their gates (non-local → 403, empty body → 400, GET capability probe); `osascript`/`tailscale` invocation is verified by source sentinels, not by running the CLI.
- **Tests follow the fork's own style**: pure-function tests plus source-regex sentinels (`components/*.test.mjs`), because the fork's guards are already source-based and upstream CSS/JSX files must stay mergeable.
- **`formatDurationHms` is unpadded** (`0h18m13s`, `0h0m9s`) — matches the user's example and the answer to the "9-second run" question. The clock stays zero-padded `hh:mm:ss`.
- **Local notification is server-side `osascript`** (not Safari Web Push): the user does not use Safari's Add-to-Dock web app, and a plain Safari tab has no system-notification API. Attributed to the process that owns the server; the settings row says so.
- **Tailscale Serve stays fire-and-forget** in `registerNodeInstrumentation()` (Next's `Ready` line gates the browser opener), macOS-only, `PI_WEB_DISABLE_TAILSCALE_SERVE=1` off switch, set in the e2e env.
- **ntfy config lives server-side** (a settings file, like the other `lib/*-settings.ts`), not localStorage, because the topic is a property of the Pi installation and the completion sender is the browser: any device that opens Pi must publish to the same topic.

---

# Phase C2 decisions (2026-11-22)

- **A native pick answers with a status, not a path.** `picked` / `cancelled` /
  `unavailable`. A dismissed Finder panel is a decision the user made and ends the flow;
  only a server that cannot show a panel (non-macOS, remote page, Finder failure) is a
  reason to open the in-app typed picker. Returning `null` for both made Cancel open a
  panel over the chat.
- **HTTP header values go through `ntfyHeaderValue()`.** A header is a ByteString: one byte
  per character. `fetch` throws for an em dash (index 17 of `Pi Agent Desktop — test`)
  before the request leaves. The rule is UTF-8 bytes carried as latin-1 characters, which
  is what ntfy decodes; trimming goes by characters so a long CJK title cannot split a
  byte. The message body needs none of this.
- **A sidebar fold animates the element's height, measured in JS.** `clip-path`/`opacity`
  paint without changing layout, and an `auto` height is not transitionable everywhere
  (`interpolate-size` is opt-in and newer than the target Safari). The JS measures
  `offsetHeight`/`scrollHeight`, writes a pixel start in the first commit and the end on
  the next frame, and unmounts closing rows on `transitionend` (with a safety timer). The
  siblings below then move continuously, which is the whole requirement.
- **The fold's animation state lives on the element (`data-fold-applied`).** React state
  would unmount the element mid-transition on a rapid click; a WeakMap of active listeners
  lets a new click replace the transition from the height reached.
- **`useProjectFold().opening` is computed during render.** An element's `ref` runs before
  any effect, so an effect-computed "just opened" is classified as a page load and the
  opening never plays (measured in the browser test, while collapsing worked).
- **`e2e/sidebar-fold.mjs` measures the fold in frames, not screenshots.** The complaint
  was geometric (where the rows below are, frame by frame), so the test samples
  `getBoundingClientRect().top` of the group below every frame and asserts the movement
  starts in the first frames, is spread across frames, and equals the content height.

---

# Phase C3 decisions (2026-11-22)

- **The reference is the composer's Add files panel.** A folder pick cannot be a web
  control (no `showDirectoryPicker()` in Safari, and a directory input yields no absolute
  path), so the native panel stays and is made to behave like the browser's own: it is
  there at once, it is the key window, and focus returns by itself.
- **Show the panel from System Events and activate it.** Finder's panel activates Finder
  (Dock bounce, desktop forward). A panel issued by osascript is owned by a background-only
  process and is not the key window, so the keyboard stays in the old app. System Events
  has no Dock icon, and activating it makes the panel key — measured, both ways.
- **Capture the frontmost app and restore it on both exits.** The capture and the write
  need the Accessibility permission, so both sit in `try` blocks: without the permission
  the panel works, without the hand-back.
- **The default location goes before the prompt.** `with prompt "x" of (loc)` compiles as
  possession of the string (-1723). Measured, and pinned by a test.
- **The panel opens in the folder that holds the current project.** The browser's hint is
  used only if it resolves to a real directory, and the answer is always the panel's own
  path — the hint is a location, not an input to the result.
- **The button carries the panel's progress.** The click's work is a native window, not a
  page transition, so the icon spins, the button is disabled and `aria-busy`, and the title
  says where the panel is. One panel per click.

## Phase C4 — the folder window is the app's own
- **A web page cannot retitle the browser's file panel, so it is not the folder chooser.**
  `<input type="file" webkitdirectory>` answers with the files inside the folder (no absolute
  path) and macOS titles its panel "Choose Files to Upload" with files selectable. Measured in
  Safari, with the user's screenshot.
- **Reuse the window the app already has.** `DirectoryPicker` (portal, backdrop, panel, folders
  only, path field) is the app's folder browser; "Add project" opens it with a `title` prop. The
  title is additive, so the project picker keeps its own heading, and the shared window keeps
  one implementation.
- **The animation belongs to CSS, the timer to the component, and the two must agree.**
  `DIRECTORY_PICKER_CLOSE_MS` equals `--dur-base`; a shorter timer cuts the fade, a longer one
  leaves a dead click. Pinned by a test that parses both files.
- **One dismissal path.** Backdrop, Escape, × and Cancel call `requestClose`; a bare `onCancel`
  in a handler is the bug where the window disappears between two paints.
- **A choice is not a dismissal.** Selecting a folder reports at once: the project appears in the
  tree immediately, and a fade would only delay it.
- **The window's path is a candidate, and a refusal stays in the window.** `/api/cwd/validate`
  decides (permissions, the allow-list); showing its message inside the window means the fix is
  one click up the tree, not a toast over the chat.
- **No native panel, so no per-panel ceremony.** The panel lock, the front-app capture, the focus
  hand-back and the Accessibility dependency are gone with the panel; the button only shows the
  validation (`sidebar.checkingFolder`).

## Phase D (five tasks on the running chat)
- **The "Edited files" diff comes from the session, not from git.** The card counts what the
  session's `write` / `edit` / `apply_patch` calls changed, and a change the agent committed has
  no git diff at all: the row opened a file with no diff. The session's own records are the only
  source that always describes *that* change, so `lib/session-file-diff.ts` rebuilds the hunks
  from them.
- **One file header, one hunk per recorded call.** The patch is a reading aid, not a patch to
  apply: hunks the tools reported verbatim keep their `@@` lines, and a synthesized hunk says
  `@@ session change +N @@` rather than pretending to a byte-exact index. Two edits of one file
  stack under a single header, so the diff reads as the file's change, not as two tool calls.
- **The session's record wins when both exist, with a switch to the working tree.** The card's
  number is the thing the user clicked on, so it is what opens; the toolbar offers
  **Working-tree changes** because the working tree is often further along (the user edited too).
- **A project skill is a link to the global folder, with a copy as fallback.** A link keeps
  `skills.sh` updates in one place and is what pi already does for global skills; a junction on
  Windows needs no developer mode, and a plain copy covers a filesystem that refuses links. The
  mode is answered, not promised.
- **The request names a skill, never a path.** `/api/skills/project` resolves the source from the
  skills this project already loads and fixes the target to `<cwd>/.pi/skills/<name>`; a browser
  that names a path cannot make the app copy `~/.ssh` into a project.
- **Removal deletes one top-level entry of the project's skills folder, and nothing above it.**
  Removing a linked entry removes the link, so the global skill survives — checked in a test that
  reads the global `SKILL.md` after the removal.
- **Eight tail blocks is a named constant, and a compaction card is one of them.** The running
  turn's newest work stays readable as it arrives; the number is a knob, not a magic value in the
  loop, and counting the compaction card keeps the rule "the last eight blocks are themselves".
- **Process details never open themselves.** Every call site passes `defaultExpanded={false}`.
  Opening used to be automatic for an unanswered turn, and a session opened on a finished turn
  showed its whole process. A search jump (`reveal`) counts as a click, so a search still lands.
- **One Edited files card per turn.** While the turn runs, the composer-adjacent live card is the
  list and the reply carries none; when the turn ends, the live card is gone and the turn's own
  card is there. Two lists of the same files, one of them stale, is the failure this avoids.
- **Expand lifts the bubble's cap through the parent, because the bubble owns the cap.**
  `USER_BUBBLE_MAX_HEIGHT` lives on the bubble; a scroll box inside a capped, `overflow: visible`
  bubble cannot grow. So `CollapsibleUserText` reports its state (`onExpandedChange`) and the
  bubble drops both its cap and its scroll.

## Project-level skills: a copy, not a link (Phase E)
- The user toggles the global skill and the project skill as two rows. A link makes them one file, so
  a project flip rewrote the global skill's frontmatter and re-enabled it in every other project, and
  pi's one-name loader showed only one of the two rows. A copy keeps the states independent.
- Turning a skill **off in one project** also needs a copy: pi keeps one skill per name, so the only
  per-project state is a project file. Writing the global file is a global change, not a project one.
- `addShadowedSkills()` puts the file pi's loader hid back on the panel's list and records
  `skillCollision.winner`, because the panel must not hide a switch it is offering.
- The supplement reads the folders with pi's own `loadSkillsFromDir` and dedupes by real path: a
  project link to a global folder stays one row, and the twin's parsing, name rules and frontmatter
  state come from pi, not from a second reader.
- An untrusted project's own skills are neither loaded nor put back on the list — trust decides what
  loads, so it decides what the panel may show and toggle.
- **Known limit, stated in the UI:** which file a session runs is pi's loader's choice (global folder
  first, then project, first name wins). For a skill from `~/.agents/skills` (skills.sh) the project
  copy wins in its own project, so per-project on/off is real; for a skill in `~/.pi/agent/skills` the
  global entry wins and the project copy is listed for its switch while sessions follow the global.
  The row's note names the winner either way.
- **A project skill left as a link is migrated, not kept.** The listing shows the global file beside
  it (`skillCollision.linkedToGlobal`) and the note says the switches share one file; the next
  on/off in this project replaces the link with a copy, so the state stops being shared. `isLinkedSkillEntry()`
  treats symlinks and Windows junctions alike.
- **A row put back is a global row.** The supplement's twin is read with pi's `user` source, because
  the sidebar groups are built from pi's scope and any other source label puts the row under a PATH
  heading. The skills.sh badge is the install lock's business, not the reader's.

## The folder window, not the OS panel (Phase F)
- **No web API can answer "which folder?" with a path**, so the app keeps its own folder window. A
  browser's file input answers with file contents and nothing else, `webkitdirectory` reports the
  files inside and no absolute path, macOS titles that panel "Choose Files to Upload" and a page
  cannot retitle it, Chrome's `showDirectoryPicker` gives a handle whose most identifying property
  is the folder's name and Safari does not ship it, and a pi session needs a real cwd on the server.
- **The rail is read from the server, and says what it cannot open.** Home, Documents, Desktop and
  Downloads are probed (`realpath`, `access(R_OK|X_OK)`), because macOS TCC denies those to the
  process; a row that opens on a refusal is worse than one visibly off. The UI names the places by id
  in the app's language, never by path.
- **Pinned and recent folders live in the browser, and are re-probed on every open.** One server can
  be reached from several machines; a favourite is a fact about the person's folder, not the
  session's. The route answers the caller's paths with `exists`/`readable` only, deduped and capped
  at 32, so a remembered folder that is gone is shown as gone and no request reads an unbounded list.
- **The window's commit point stays one.** Recording a taken folder happens in the same click as
  `onSelect`; the parent still validates the path through `/api/cwd/validate`. The window never
  adopts a folder on its own authority.
- **The native panel in Safari is possible only through the desktop app, and that is not the chosen
  path.** When the desktop app runs on the same machine as the browser it can show the macOS dialog
  and hand the path to the tab over the local API (the desktop-token pattern the native dialogs use);
  with no app running there is nothing to ask, so the in-app window has to be good anyway. The user
  chose the window; the desktop-assisted pick stays an option.

## The server announces, the page decorates (notification reliability)
- **The process that owns the run is the only sender that can be relied on.** ntfy and the
  macOS row were a page's job, so a task started from a phone, a queued prompt, a run that
  settles while the tab is closed, discarded, or suspended on iOS announced nothing on
  those channels. `lib/task-completion-server.ts` sends the push, the ntfy message and the
  Notification Center row from `onAgentRunComplete`, which already holds the run's span,
  name and outcome. The page keeps the one channel no server can raise: its own banner.
- **A notification is news for minutes.** The web-push TTL was 4 weeks (RFC 8030 asks a
  push service to store a message for at least its TTL while the subscriber is away, and to
  deliver the stored pile when it returns). A phone that was off, offline, or in a Focus
  mode for a day woke to a stack of stale completions whose own body said when they
  popped up. TTL is 5 minutes; a push that still lands late is shown silent and collapsed
  under one catch-up tag, because iOS revokes a subscription whose push is handled without
  a notification.
- **One tag, built in one place.** The page tagged `pi-task-complete:` and the payload
  tagged `pi-session-complete:`, so the worker's 10-second same-tag rule (#1515) never
  matched and a finished task showed twice. `lib/notification-tags.ts` is the single
  source; the worker repeats the literals and a test fails when they drift.
- **A switch belongs to the machine that acts.** The banner is a browser's (localStorage,
  plus that browser's permission); the Notification Center row needs no browser at all, so
  it is an installation setting in Pi Web's settings file, on by default, writable only
  from a local page. A phone's localStorage must not decide what the Mac shows.
- **Silence has a cost, and so does noise.** A run with no span is announced with the short
  "Task finished." rather than dropped — the server knows it ended, and "no notification at
  all" was the complaint. A run this process is catching up on, and a run the user stopped,
  stay silent; a dialog pushes once per dialog and at most once per session per ten
  minutes, because the MCP trust prompts at session start are the buzzes people hear with
  nothing running.
- **A run's end is `agent_settled`, and a run in the middle of a streak is still news.**
  The completion announce used to be gated on "the session is idle and its composer outbox
  is empty", which is not the end of a run: with several tasks queued in a row, the runs
  that finished first announced nothing on any channel (push, ntfy, the Mac's row) and only
  the streak's last run was announced, and a run that settled into an auto-compaction or a
  steering message waited for the whole post-run pipeline. `lib/rpc-manager.ts` now pairs
  `agent_start` with `agent_settled` (`agentRunNeedsCompletion` / `agentRunSettled`) and
  announces on the settle, clearing the span so the next run reports its own.
  `isRunning()` is the wrong question there: a `steer` settles its prompt promise in the
  middle of the run that is streaming, so announcing on that path announces an answer that
  has not arrived (the tests: "a steering prompt that settles mid-run announces nothing",
  "a finished task announces while the next queued task is still waiting"). The subagent
  rule is untouched — a run that leaves subagents at work is still silent (#1434), and a
  report's own run is still skipped by its mark.

## Selective pi-web backport (#1730, #1731, #1739, #1742, pi 1.6.0)
- **A PR is not one thing, and a fork without the half is not a failed port.**
  #1730's payload is client batching in `lib/agent-switcher.ts` /
  `components/AgentStatusBar.tsx`; this fork has neither, so the port is the lib
  half (`MAX_SESSION_STATS_IDS` out of the route and into `lib/session-stats.ts`,
  where a caller can batch by it) plus the cap tests, and the client half is
  recorded as N/A rather than invented. Inventing an agent switcher to host
  upstream's caller would be the fork adopting upstream's UI, which the merge
  rules already decline.
- **A steered report stays a custom message.** Upstream delivers the report
  through its `subagent-ui.ts` into `AgentStatusBar`; the fork's surface is the
  report card that renders a `pi-web:subagent-notification` message. The fork's
  `sendCustomMessage(message, { deliverAs, triggerTurn })` takes the same custom
  payload with `deliverAs: "steer"`, so the delivery channel changes and the
  rendering does not, and the fork's completion notice keeps owning the announcement.
- **A steered report marks no run.** `markSubagentReportRun()` exists so a run a
  report *starts* announces with the report's sentence. A report steered into the
  user's own run starts nothing: marking that run would replace the user's own
  completion sentence with the child's. The follow-up path keeps the mark.
- **The run boundary is an entry index, not a clock reading.** #1739's first
  shape (upstream 61695daf) filtered assistant entries by `timestamp >= dispatchedAt`;
  the fork's real-SDK integration test resumes a child in the same millisecond as
  the run it follows, and the resumed run reported `FIRST_RESULT\n\nRESUMED_RESULT`.
  Upstream's follow-up (3fbbe2f4) already made it `entries.slice(startedAt)`;
  entries are append-only, so an index is exact and has no clock to skew.
- **Read the transcript the way pi projects it.** pi omits a message with a
  `context_edit` carrying no replacement (its recovery before a provider retry, and
  a `length`-truncated draft before a compaction retry) and rewrites one with a
  replacement. Joining raw entries joined a draft pi had thrown away in front of
  the retried report, so `runResultText()` applies the edits (latest wins) first.
- **The SDK's data is not the fork's assertion.** pi 1.6.0 moved
  `qwen-token-plan-cn` from `token-plan.cn-beijing.maas.aliyuncs.com` to
  `token-plan.maas.qianwenaiapi.com` and dropped `supportsDeveloperRole` from the
  model entry. The fork's `builtin-match` test failed because it pinned 1.5.2's
  endpoint; the fix follows the SDK (new endpoint, and the compat field 1.6.0
  does report), not a weakened assertion.
- **Drift is a sync's job.** `npm run drift` names 6 files past
  `scripts/fork-ownership.json`. Measured on `pi-desk-main`, the same 6 disagree,
  so the registry update belongs to the next upstream sync; a backport that
  rewrites the registry hides its own divergence.

## Tailscale Serve: the tailnet URL belongs to the port the user opens
- **The machine's serve config is not this process's to own.** `tailscale serve`
  keeps one `/` handler per machine, so the startup registration is a global write.
  A process may only make that write when its port is one the user launched Pi on
  and will keep: `isAutoServePort()` refuses the IANA ephemeral range (≥ 49152),
  which is what macOS hands a bind on port 0 — the packaged app's last-resort
  `choose_port` and `verify-packaged-codemode.mjs`'s `freePort()`. A refusal
  touches nothing: no `serve status`, no `serve --bg`, no Tailscale app launch.
- **Fix the writer, and keep the feature.** The report blamed `npm start`, but
  `-p 30141` beats `PORT` in `resolveServePort()`, so that launch could not have
  written 55530; the offenders are the ephemeral-port launches. So the fix
  classifies ports, it does not disable the startup registration (the packaged app
  on 38471 and `pi-web --port` keep working), and the verify script also gets
  `PI_WEB_DISABLE_TAILSCALE_SERVE=1` — belt and braces, the same env the e2e
  harness uses.
- **A stable port self-heals, so no cleanup pass.** `tailscale serve --bg <port>`
  replaces the `/` handler, so the next `npm run dev/start` on 30141 repaired the
  hijacked mapping by itself; deleting "stale" mappings the code did not write
  (paths the user configured by hand) is not ours to do.
- **The default port is the only port the startup may claim** (`isDefaultServePort`,
  the `not_default` outcome). The range rule alone was not enough: `npm run dev` walks
  off 30141 to the first free port, so a second checkout's server on **30142** is a
  live, stable, registered-range port — and its boot moved the machine's one `/`
  handler off the Pi the user opens (`[tailscale] tailscale serve status (port 30142)`
  → `/ proxy http://127.0.0.1:30142`). It returns before the first CLI call, so it
  reads and writes nothing and prints no green status block; a deliberate `--port` and
  the packaged app's 38471 register with the command Settings › Remote access copies.
- **A deliberate `PORT=<ephemeral>` launch is the user's call.** Settings ›
  Remote access keeps copying `tailscale serve --bg <the page's port>`; that
  remains the way to register a port the app refuses to register for you.

---

# Branch picker decisions (2026-11-25)

- **The header's branch chip always wears `BranchIcon`.** A worktree session used to
  wear `WorktreeIcon`, giving one row `[folder] pi-desk  [worktree] wt/x`: the same glyph
  twice and a claim about the folder in front of a branch name. The project row is the
  chip that says which folder this is (its tip carries the path), so the checkout glyph
  lives there; the kind stays in the words (`chat.gitWorktreeBranchTitle`,
  `chat.branchTipWorktreeLabel`), which is where a phone and a screen reader read it.
- **A branch row's name is the switch; its one trailing button is the worktree that
  branch can start.** The second (branch) glyph did what the label already did, and a
  button on a row git would refuse (this folder's own branch, a branch a worktree holds)
  promises a click that answers with an error. The worktree button opens the
  new-worktree form, never a list of names.
- **The branch page is the tree and the panel's first page.** No `Project actions` step,
  no back rows; Escape, Cancel and a click outside close it. The `Worktrees…` item is
  gone from the DOM panel because every branch with a folder is a row of the tree with
  the glyph that says so, and a removal is confirmed in that branch's own row. The
  desktop shell keeps its native popup with its page, and answers with the same
  `buildBranchRows` order.
- **Nothing in the panel may be cut, so the panel is as wide as its longest name**:
  `width: max-content`, a 240px floor and a `min(420px, calc(100vw - 16px))` cap; a name
  breaks inside a word at the window's edge, a `remote` / `worktree` tag keeps its word
  whole. A branch name exists nowhere else on the screen; an ellipsis over one is data
  loss.
- **The new-worktree form names the base branch and the destination folder.**
  `worktreePathForBranch()` in `lib/branch-tree.ts` mirrors `sanitizeBranchForDir()` in
  `lib/worktree.ts`: one rule in two places, pinned by `lib/branch-tree.test.mjs`.
- **`~/Desktop/custom-bak.css` is adopted into `app/native-theme.css`, not into
  `custom.css`.** Fork rules belong in the fork's theme file (the upstream CSS is
  byte-identical and `custom.css` is the user's own runtime file); the adopted block is
  marked as such, including the squares-it `.agent-session-panel` corner, which
  `components/AgentSessionPanel.test.mjs` now pins as the panel's own call.
- **The browser checks keep their control passes.** `e2e/branch-menu-rows.mjs` re-serves
  the fixture with the four width rules surgically removed and expects the overlap back;
  a check that cannot see the bug it was written for is not a check.

- **The composer's cross-device mirror is deleted, not repaired.** Its whole
  failure class came from one shared record that every device wrote and read
  back: a copy arriving from the server repainted the composer the user was
  typing in (text replaced, screenshots dropped), the device whose clock ran
  ahead won every race, a blank copy wiped a prompt, an oversized attachment
  made the write land trimmed — and the fix for each was another stamp,
  signature or "this composer stopped being mirrored" set. Per-device copies
  remove the surface, so the guards go with it: `components/ChatInput.device-copies.test.mjs`
  pins `lib/composer-sync.ts`, `lib/composer-draft-store.ts` and
  `app/api/composer-draft/**` absent, because a merge that restores them restores
  the wipe with them.
- **"No device edits another's content" is enforced by the store, not by the
  client's good manners.** A record is addressed by `(composer identity, the
  caller's own deviceId)` — the device id is a segment of the record, never of
  the key, so there is no address that names another device's copy — and the
  store mints a write token on a device's first write and requires it on every
  later write and delete (403 without it). Two browsers on one Mac are two
  devices, each holding only its own token, which is exactly what the feature
  needs.
- **A copy never writes the composer.** The poll updates a list; the only path
  from a copy into the text is the row's click, which prepends the copy before
  what is typed here and joins its attachments — the existing prepend /
  `mergeRestoredSubmissionDraft` rule, not a second merge path. The row stays
  after the click: the copy belongs to the device that typed it, and picking it
  up twice is the user's business.
- **A row is read-only by construction.** `components/ComposerDeviceCopies.tsx`
  borrows the outbox's surface and drops its action column: no edit, no delete,
  no send. Its marks are the machine and its browser and they never hide below
  480px, where the outbox's queue mark does — on a phone, "whose draft is this"
  is the row's whole information.
- **The row's mark is a pair — the machine, then the browser that typed the
  copy — and the device slug is not printed.** A row wears the device glyph (a
  screen, a rounded phone, a tablet) in front of the browser glyph (Safari's
  compass, Chrome's wheel, Edge's swirl, Firefox's fox, Opera's O). The first
  cut at this drew only the browser, and two Safari rows — one from a MacBook,
  one from an iPhone — came out as twins: the machine answers "which device", the
  browser answers "which app", and a row needs both. `mac-content-copy` was
  printed beside the marks and read as scan noise, so the slug from
  `deviceCopyNames` is the row's `title` and `aria-label`
  (`mac-content-copy · Safari`). `browser` is part of the record
  (`detectBrowser` → the PUT body → the store's `browserFor`, capped on the
  route), so the mark comes from the device that typed the copy and no
  caller-supplied string reaches the renderer. Chromium forks are matched before
  Safari: every Blink UA ends with `Safari/537.36`, and a headless Chromium says
  `HeadlessChrome/`, so a `\b` before `Chrome/` would call both Safari.
- **A browser with no mark draws no brand, never a guess.** `other` has no entry
  in `BROWSER_GLYPHS` (Vivaldi, the DuckDuckGo app, an Android WebView) and a
  record written before browsers were recorded has no browser: `BrowserCopyGlyph`
  returns `null` and the row is marked by its machine alone. The device glyph is
  redrawn at the app's stroke weight (2, round caps) — the phone was a thin slab
  that read as a line at 15px.
- **The device slug, not a hostname, names a copy.** `mac-content-copy`,
  `iphone-content-copy`, `ipad-content-copy`: the label is a sanitised slug from
  what the browser reports (iPadOS 13+ asks for the desktop site, so
  `maxTouchPoints` decides before the platform name does), and a second device of
  the same label carries its own short id. A visible name must not carry a
  hostname, path or user name.
- **A partial copy says so.** The caps drop an oversized image and count it
  (`droppedImages`/`droppedFiles`) and the row names what is missing. A read-only
  copy that reports itself incomplete is honest; the mirror's silently trimmed
  copy was what repainted a composer without the screenshots the user had just
  added.

## A finished run's title is read from the session that ran (missing notifications)

- **A notification's title is a hard gate, so its reader must be dumb-safe.**
  `announceRunEnd` refuses a run it cannot title — "Session complete" cannot say
  which task ended, and the user rejected that format. That makes the title reader
  load-bearing: one reader that returns `null` silences every channel of one real
  finished task. It is now read from the live session's own entries first, with the
  file as the fallback for a run whose session is not live in this process.
- **A bounded read is a budget, not a window.** A session's first prompt is one
  JSONL line, and with a screenshot attached it carries a few hundred KB of base64.
  Cutting the file at a fixed byte offset cuts that line in half and the line stops
  being JSON, so "read the head of the file" silently means "no title for every
  session that opens with an image". The reader walks lines and caps the *bytes
  read*; it never truncates the line it is reading.
- **Oversized lines are filtered by shape, then parsed for real.** A line over
  256 KB is skipped only when its prefix says it is not a user message; a line that
  passes the check is parsed, so the shape test can cost a title but can never
  invent one. Tool results carry base64 too, and parsing a 10 MB line to learn it
  is not a prompt spends the end of a run.
- **No concurrency gate was added.** The report says "4 tasks running"; nothing in
  the announce path counts other sessions, and the replay reproduced the miss with
  one session. The parallel tasks made it *noticed* (the other three were still
  running, so nothing else had popped either). Announcing at the run's
  `agent_settled` stays the rule (464f9678).

## Item 11: the right panel's Git view

- **`runGit` is exported, not re-implemented.** The commits layer
  (`lib/git-log.ts`) runs git through the bounded runner that already lives in
  `lib/git-changes.ts` (renamed from a private `git()`), so the app has one timeout,
  one buffer cap and one place where a git argument list is audited.
- **The commit's patch is handed to the file viewer's `DiffView`.** `DiffView` is
  exported from `components/FileViewer.tsx` and imported by the panel. A second diff
  renderer was the obvious way to build this and is the thing the panel must not be;
  the export is the whole cost of sharing. The panel is `dynamic`-imported, so the
  viewer's markdown/syntax weight stays off the shell's load.
- **`patchForFile` lives in `lib/patch.ts`**, beside `parseUnifiedPatch`, not in the
  panel: cutting one file's section out of a multi-file patch is patch knowledge, and
  the panel and any later caller should read the same rules (`a/x => b/y` renames
  included).
- **A merge's diff is against its first parent, and the panel says so.** `git show`
  prints nothing for a merge; `git diff <sha>^1 <sha>` is the diff the commit *did*,
  and the row names it (`gitPanel.mergeCommit`, `gitPanel.mergeCommitHint`).
- **Ref and size limits are named, not implicit.** `isSafeGitRef` +
  `--end-of-options` on every rev argument; 40 commits per page, capped at 200; a
  patch over 2 MB answers `supported: false, reason: "too-large"` and the panel says
  the diff is too large rather than streaming 40 MB into a tab.
- **No git on a timer.** The view reads when it is shown; the reload buttons are the
  only other entry. A polling branch list is a git process per open panel.
- **The popup plumbing was out of scope and is out of the tree.** A Git button does
  not own exit animations of nine unrelated popups; the popup files are back to their
  pre-task content (ProjectPicker to `HEAD`, the three menus minus my calls), because
  the shared dev server compiles the whole app and a half-finished expression in one
  popup blanks every page of the tree that the other eleven items are measured on.

## The extension statuses moved to the Session stats card; the widgets did not

- **The statuses read in the card, not under the composer.** `ctx.ui.setStatus`
  lines (LSP, background tasks) were a bordered strip at the window's bottom
  edge: it folded every status into one 17px line, clipped what did not fit, and
  cost the conversation a row for a readout nobody consults while typing. The
  Session stats card is opened to read, so the same lines go there, one row per
  status in key order, colors kept, rows wrapping.
- **The extension widgets keep the composer's strip.** A widget is a control: it
  expands a panel above itself and answers clicks. A header card closes on the
  next click and on any session switch, so moving the widgets there would break
  the extension-compatibility rule (a pi CLI extension's UI has to stay usable).
  The strip is therefore conditional on `belowEditorWidgets.length > 0` and
  carries no status line any more.
- **The lift is a prop, cleared on unmount.** `onExtensionStatusesChange` follows
  the existing `onSessionStatsChange` / `onContextUsageChange` pattern; clearing
  on unmount is what keeps a session switch from showing the previous session's
  LSP line in the new session's card.
- **A card with only statuses is openable.** The More menu's row used to be
  disabled with no stats and no context; `sessionPanelHasContent` adds "has
  statuses", because an extension reports state before the session has usage.

## Memory release (branch `fix/memory-release`)

- **The heap ceiling is a policy module, not a script flag.** `bin/server-flags.js`
  decides the ceiling (dev 2048 MB, production and the desktop sidecar 1536 MB,
  `PI_WEB_MAX_OLD_SPACE_SIZE` to change it, `0`/`off` to leave V8 alone) and every
  entry point asks it: `npm run dev` (through the new `scripts/dev-server.mjs`),
  the LAN scripts, `bin/pi-web.js`, and `desktop/server-launcher.cjs` (in-process
  through `v8.setFlagsFromString`, which is the only way that reaches a forked
  server without re-exec). The cause is measured: `next dev` forks its server child
  with `--max-old-space-size` = half of physical RAM (`next/dist/cli/next-dev.js`),
  so on a 128 GB machine V8 was told to grow to 64 GB and did — 18.62 GB peak.
- **A production build sets the ceiling with `NODE_OPTIONS`, not in-process.**
  `bin/pi-web.js` re-execs with the flag; the flag has to be on the command line
  because V8's heap limit is read at startup. The desktop launcher's
  `v8.setFlagsFromString` is for the sidecar's own worker, not for the heap limit.
- **No count cap on warm sessions.** `lib/idle-session-cap.ts` documents why
  0.8.1's count of 4 was removed (switching among a few small sessions
  cold-started every one). The axis is bytes, so the byte budget went down
  (256 → 64 MiB) and the grace went down with it (30 → 15 s). The newest session
  is still always kept.
- **A session the page only read is released at 10 s; a session that answered a
  prompt is not.** `AgentSessionWrapper.everPrompted` is the difference. A viewer
  is rebuilt from the read-only view cache, so the release is nearly free; a
  session the person ran is the one they expect to come back to, and it keeps the
  byte cap and the idle timeout.
- **The page reports leaving; the server does not guess.** A selected page renews
  the lease every 30 s and every renewal restarts the idle countdown, so
  "switched away" is invisible to the server. `POST /api/agent/[id]/release`
  carries that news (with `keepalive` so a closing tab delivers it), and it is
  refused while an event stream is attached — a second tab is a reason to stay
  warm. A run in progress is never cut short: the idle timer re-arms while the
  session runs, and Stop's forced deadline is never shortened.
- **A cache that cannot name its bytes cannot be released.** Every long-lived
  `globalThis` store now registers a pruner (`lib/cache-registry.ts`): its bytes
  and a `prune(target)` that drops the coldest entries. `lib/cache-registry.test.mjs`
  fails when a store the debug meter names has no pruner, which is how the next
  cache added to the server gets noticed.
- **The valve halves, it does not empty.** Running the valve with a target of
  zero would drop the artifact index and every listing on a single sample, and
  the next page would rebuild all of it (a rescan of every session file). Each
  store goes to half of what it holds, once a minute at most, sessions first
  (cheapest to refetch), caches second, V8 last.
- **`global.gc()` is a dev knob.** The debug route's `?memory=1&gc=1` and the
  bench start the server with `--expose-gc`. Production does not: a full GC on a
  1.5 GB heap is a long pause, and the measured fact is that RSS does not fall
  while the ceiling is far above the live set — the ceiling is the collection
  trigger, which is why the ceiling and the budgets were lowered together.
- **Live sessions are not opened slim.** `lib/session-slim-load.ts` builds a
  `persist=false` manager on purpose. Opening a *live* wrapper from slimmed
  entries would let pi's `_rewriteFile()` (called on version migration and on
  session replacement) write the slimmed entries over the real transcript, losing
  every payload it dropped. Measured gain (~120 MB of a 129 MB file) is not worth
  a transcript-destroying path, so the read-only view cache keeps the slimming and
  the live wrapper keeps the whole file.
- **The read-only view cache is a heap budget now** (12/256/64 MB → 8/96/32 MB).
  The old numbers were chosen before anything measured a heap; a measured browsing
  run pinned 158.9 MB there alone. Re-reading a session from disk is the refetch.

## Search prompts, one session mention, attachments across a reload

- **The sidebar's search box answers prompts in two tiers, not one scan.** Typing filters the
  tree through the existing rule (`lib/session-title-search.ts`: title + first prompt). A query
  the tree cannot answer (≥2 chars, no rows) settles 500ms into `scope=prompts` — every session's
  own prompts, read through the calendar's fingerprint-cached `cachedSessionPrompts`
  (`lib/session-prompt-search.ts`, `GET /api/sessions/search?scope=prompts`). Auto-running the
  whole-transcript scan on every keystroke was tried and measured on this machine: 500 files
  against a 3s budget returned **zero** rows for a title fragment the tree had just matched, so
  the box would have answered "no matches" to a query with matches. Enter keeps the transcript
  scan as the explicit, wider question, and Escape returns to the tree.
- **`SessionSearch` is mounted UI, not declined UI.** AGENTS.md listed it as declined upstream UI
  while the fork's sidebar had been mounting it for the search box's results since the backport.
  The line is corrected: a merge that deletes the import leaves a search box that searches only
  titles, and `components/SessionSidebar.session-search.test.mjs` is the guard.
- **One label rule for a session mention** (`sessionMentionTitle`): name, else the first prompt in
  full (newlines → spaces, `"` → `'`), else the id. The 50-character cut is gone because the label
  is a lookup key: the send path resolves `#"<label>"` through the label → id target the composer
  registered, and a cut prompt matches no session, so the mention arrived as literal text. The
  palette and the row menu both call the rule, and the menu's insert goes through
  `ChatInput.insertSessionMention`, which registers the target. The id (not "Untitled session")
  names a session with no name and no prompt, because labels are map keys and a shared
  placeholder would collide across such sessions.
- **A draft's attachments go to IndexedDB, not to localStorage.** localStorage is text-only by
  design: ~5 MB per origin, shared with 50 drafts. The byte store (`lib/draft-attachment-store.ts`,
  `pi-web:draft-attachments`) keeps one record per durable draft key — a session, or a project's
  `parked-new:<cwd>` — capped at 10 images / 4 MB each / 8 MB per composer / 10 composers. A
  signature per key skips the write when the attachments have not changed, which is what makes
  per-keystroke draft writes cheap. Attachments are read back on request
  (`loadStoredDraftAttachments`) and applied only to a composer with nothing attached; where the
  browser has no IndexedDB (private mode, an embedded view that blocks it) everything behaves as
  before, so the text draft never depends on the byte store.

## The reload that keeps its screenshot: which key answers, and who may delete

The first cut of the byte store passed its unit tests and lost the picture in the running app: the
record was written under the project's parked key and deleted by the reloaded page before the
composer asked for it. Two rules fix that, both in `lib/draft-store.ts`.

- **Reads may derive the parked key; writes may not (unless they own it).**
  `durableAttachmentsKey` is the mirror (`parked-new:<cwd>`, registered by the app shell) or the
  key's own record; `durableAttachmentsKeyForRead` adds the parked key derived from a fresh
  composer key, because the shell's registration effect lands after the composer's mount effect.
  `durableAttachmentsKeyForWrite` uses that derivation only for a key the page has opened
  (`ownedDurableKeys`), so a stale composer key cannot delete or overwrite the record its
  successor owns. The derivation matches the cwd suffix against the parked keys the page knows
  (`knownParkedKeys`) rather than splitting `new:<draftId>:<cwd>` on a colon: a restored composer's
  id is `initial:<cwd>`, and a Windows cwd carries a drive letter's colon, so the split produced a
  doubled key and the reload restored nothing.
- **Only a page that has the bytes may throw them away.** `dropDurableRecord` deletes on a send,
  and on a cleared box or a removed picture only when this page wrote the record or read it into
  its composer. A reload writes text-only drafts — its own restore, `rekeyDraft`'s handover from the
  parked key, a composer that moved on — before its async read of the bytes lands, and a delete from
  any of those is the user's screenshot lost on refresh. `rekeyDraft` also merges one draft rather
  than concatenating two (`mergeRekeyedDraft`): the composer's key is seeded from the parked draft,
  so a union showed the same prompt twice, joined with a blank line, and the same picture twice.
- **The composer's edits outrank the store's answer.** `attachmentsTouchedRef`
  (`components/ChatInput.tsx`) marks a key whose attachments the user edited on this page; a restore
  snapshot arriving after that is dropped, so a box the user cleared is not refilled by an older read.
## A fixture's answer comes from the server, never from the component (2026-07)

`e2e/git-panel.fixture.jsx` answered `getRemoteBranches` from the shape the
component asked for, and the panel passed at five viewports while the real server
answer crashed it in the browser. A harness whose fixture and component were
written from the same assumption tests the assumption, not the seam.

Rule for this panel: every fixture answer is read off the service (`lib/git/**`)
or off a real repository, and where a shape is load-bearing a test pins the
server side too (`app/api/git/flow.test.mjs` asserts that a remote group has no
`name` key). A `useGitQuery<T>` whose `T` was typed by the caller, not copied
from the command's return, is the same bug in the other direction — the compiler
is told a lie and stops helping.

## The row owns its menu, and the menu opens under the row (2026-07)

The file tree's hover buttons (`@ mention`, download) took width from the name at
a narrow panel and offered two actions out of ten. Every row now has a menu
button, and the menu opens under the **row's** left edge — for the tree
(`components/FileTreeMenu.tsx`) and for the Git panel (`anchorTo` in
`components/git/git-ui.tsx`, walking `closest(".git-branch-row, .git-log-row,
.git-shelf-row, .git-change-row, [data-git-menu-row]")`). A menu anchored to a
16px button at the far right of a wide row reads as a menu about the button, and
in a narrow panel it lands off the row it describes.

**Delete goes to the system Trash** (`lib/trash.ts`, the rule that removed chats
follow). A taken name is refused, never silently overwritten; an explicit
overwrite is the only path that removes what is there. A project root is not the
tree's to delete.

**A compare tab is a separate view**, keyed `compare:<a>:<b>`, not a mode of the
file tab. The same file opened plainly is a different question, and one tab id
cannot carry both.

## The Git panel lives as long as the right sidebar, not as long as its toggle (2026-07)

`GitPanel` is mounted while `rightPanelOpen`, and hidden when its own toggle is
off. Reopening the Git view is a look at the same repository; the panel refetches
on its refresh buttons, on the `GET /api/git/events` stream, and when the sidebar
itself closes and opens again. A panel that re-reads git on every tab switch
flickers, and on a big repository it is a second of blank list for a glance.

The consequence is written down because it is a real cost: while the sidebar is
open the panel's queries and its SSE stream stay alive, so a hidden panel keeps
watching the repository. That is the same liveness the panel has when it is
visible, and it has no timer.

## A completion's kind decides whether Monaco keeps it (2026-07)

`SuggestModel` builds a disabled-kinds set from `editor.suggest.show*` and drops
every item whose kind is in it — no log, no notice, a popup that says "No
suggestions". The document's own words are `CompletionItemKind.Text`, so
`suggest.showWords: true` is not "turn Monaco's word list on" (`wordBasedSuggestions`
stays `"off"`, our provider owns the vocabulary); it is the switch that keeps our
own items. `Keyword` — the kind this editor used first — is filtered out by
`showKeywords: false`.

## A guard follows the code it guards (2026-07)

Three source-shape guards failed because the code they name moved, not because
the behaviour went: the composer's model picker is a row of the `+`'s menu
(`AgentsConfig.test.mjs` now reads `ComposerPlusMenu.tsx` and ChatInput's
`model={modelOptions…}` handoff), the tree's mention/download actions live in the
row menu (`SessionSidebar.file-search.test.mjs` asserts the menu items and the
shared `actions={actions}`), and the selector's filtered call takes `options`
where the guard expected `sortedOptions`. Each assertion was rewritten to the
file and shape that carries the behaviour, with the reason beside it. Deleting an
assertion is not the move: every one of these three still fails if the behaviour
goes.

## A stream that answers is not a timed-out session (2026-11)

The page's readiness wait was one 60 s timer armed at the socket, cleared only on
`connected`. The server's 30 s heartbeat — whose only job is to say "alive, still
starting" — did not touch it, so a session that needs more than a minute (a dev
route compile, extensions and MCP servers loading, a large transcript, a phone on
a slow link) was reported as "Timed out starting the agent session. Please try
again.", and `fail()` closed the healthy stream and restarted the start from zero.
The window is now silence (`readinessTimeoutMs`, re-armed by any data) under a
ceiling (`readinessCeilingMs`, counted from the socket). The trade-off is real: a
session that is genuinely wedged keeps its page waiting up to 300 s instead of 60,
and the page's send sits behind that wait. The accepted side of that is the
`snapshot()` the Debug panel reads — `state`, `readyState`, `lastHeartbeatAt`,
`lastError` — and the failure's own words: silence says retry, a ceiling says the
session is slow. Trusting the heartbeat is the whole point; a rule that ignores it
is a rule that fails the healthy case.

## The pressure valve is measured against what it can release (2026-11)

`overBudget` was `rss > PI_WEB_MEMORY_BUDGET_MB`. On macOS, RSS carries the
read-only library mappings (the dyld shared cache, resident) and Turbopack's mmap'd
module graph: this app's dev server measured 2.9 GB of RSS, 1.1 GB of physical
footprint, and 0.52 GB of heap plus external stores — so a healthy process was
"over budget" from its first minute and the valve printed a line a minute to release
1 MB. The trigger is now `managedBytes` = `heapTotal` + max(`external`,
`arrayBuffers`): exactly what the valve's two moves (drop the stores, `global.gc()`)
can reach. Dev's budget follows the meaning and sits at the heap ceiling (2048), not
above an RSS that no release can lower. What this stops detecting is growth in
neither bucket — a native leak in an addon, mmap'd files. That is not blind: `rss`
and `peakRss` stay in the report, `scripts/memory-bench.mjs` measures RSS and
"given back" as its headline, and `lib/server-memory.ts` names the buckets that
carry the external stores. A valve that fires on pages it cannot free is noise, and
noise is what trains an operator to ignore the one line that matters.

## This branch (`wt/md-aimerge-anyfile`) — the four features

- **A conflicted merge is left mid-merge, and one session finishes it.**
  `merge --abort` on the way past would destroy the exact state the session is
  prompted to read (`MERGE_HEAD`, `git diff --diff-filter=U`). Trade-off: the
  working tree is dirty until the session commits, and the panel shows the merge
  state honestly. The alternative (abort and hand the reader a *described*
  conflict) loses the base/stage information that makes a resolution correct.
- **Only a conflicted merge starts a session.** A clean merge is a notice, and a
  refused merge is git's own words. Opening an agent session for either would
  cost the user a run and a bill for news they can read in one line.
- **The web opens a folder as a new browser tab; the desktop swaps in place.**
  A browser has no way to change the project under a page that has a session,
  file tabs and streams open, and a project per tab is what its model supports.
  `?files=1` opens that tab's file list, then leaves the URL, so the tab's own
  reload restores the layout the user left (a permanent flag would fight them).
- **The panel's menus are the shell's actions on the panel's button.**
  `AppPopoverMenu` draws rows, `useAnchoredMenu` places and closes them,
  `AppShell` owns what they do; `TabBar` and the file-list toolbar gained no
  behaviour. Rejected: giving `TabBar` an `onNewTerminal`-shaped callback per
  row, which would scatter the same decisions (chat policy, desktop/web, project
  guards) across the components that only draw them.
- **A temp file's tab is `{ kind: "untitled" }`, and its Save As belongs to the
  shell.** The viewer owns a buffer; the shell owns tabs, paths and native
  dialogs, so `onSaveAs` crosses that boundary once and the tab becomes the file
  tab for the file that now exists. Rejected: a path allocated on disk at
  creation (a hidden temp file the user never asked for, and "Save As" that
  renames a file they never named) and a download-only flow on desktop (the OS
  panel is the point of the desktop app).
- **A path from the native open panel is authorized by a route, granting the
  containing folder only.** `allowFileRoot(dirname)` — enough for the tab to read
  the file and its relative links, not enough to read the disk above it. The web
  has no such door at all (no panel answers with a path), so it declines in the
  app's words.
- **The generated-folders switch moved into the project menu** rather than
  keeping a second eye button in the toolbar: the toolbar row is out of width on
  a phone, and the switch is a choice about the tree, which is what the menu
  names.

## A build does not type check a build directory it did not write (2026-11)

`npm run build` died in "Running TypeScript" with seven `TS2307` errors, every one of them
inside `.next-desktop` — a gitignored directory the build never touched. tsconfig listed
`.next-desktop/types/**/*.ts` and `.next-desktop/dev/types/**/*.ts` in `include` (added with
the macOS desktop app), so every web build type checks the *desktop* build's generated route
validators, and that generated list is only as fresh as the last desktop build. This
checkout's came from a tree that still had `app/api/cache-miss-notices` and
`app/api/composer-draft`; those routes are `notices` and `composer-copies` now, so the build
failed on a directory that was simply behind the source.

Deleting the directory fixes one machine. The fix is the config: the two globs leave
`include`, and `.next-desktop` goes into `exclude`. `include` alone would not hold —
`next/dist/lib/typescript/type-paths.js` adds `<distDir>/types/**/*.ts` and
`<distDir>/dev/types/**/*.ts` for the distDir of the run that is executing and rewrites
tsconfig.json while it is at it, so a desktop run re-adds its own globs. `exclude` is what
survives that, because `writeConfigurationDefaults.js` fills `exclude` only when the key is
missing entirely. The cost, written down: the desktop build's generated validators are now
out of the TS program in both modes. What those files check — a route handler's exported
`config` and params signature — is checked by the same generated validators in `.next/types`
of the web build, over the identical route set; the desktop build compiles the same routes in
its own run. No app route's types are checked in only one mode any more.
`scripts/next-build-config.test.mjs` pins the include list, the exclude entry, and the shape
of the two webpack rules below.

## A dynamic-dependency warning is silenced by the module that means it (2026-11)

The same build printed `module.createRequire failed parsing argument` four times. The call is
the behaviour: `createRequire(join(process.cwd(), "package.json"))` finds the
`pi-background-tasks` copy this checkout ships, and the resolution has to be relative to the
app's cwd, because a linked worktree's bundle location has no copy of its own. webpack's
parser takes `createRequire(...)` calls over and warns on an argument it cannot evaluate.
`parser: { createRequire: false }` scoped to `lib/background-tasks/extension.ts` leaves the
call to Node, exactly as written. Measured in this tree's webpack: the shorthand form works,
the nested `parser: { javascript: { … } }` form does not reach this module.
`app/api/sessions/[id]/export/route.ts` is the same story one level up — it imports pi's
exporter from a `pathToFileURL()` of the installed pi package, so "the request of a dependency
is an expression" is true of that module by design and gets `exprContextCritical: false`.

Both switches stay per module. Never `config.module.parser`: those two warnings are how a
bundle that cannot see a real dependency reaches a build log, and turning them off app-wide
would trade the signal for four quieter lines.

## Markdown All in One: a pure layer, and the editor is one small file (2026-11)

The feature is ~5k lines of behaviour and it all runs on Monaco. Writing it against
Monaco directly would have made it untestable in this repo (there is no browser in
`node --test`) and unmergeable (the editor boundary would be everywhere). So the
modules answer `{ edits, selections, notice }` over plain strings, and
`lib/editor/markdown/bridge.ts` is the whole editor: positions to ranges, an answer
to `executeEdits`, `trigger` for the editor's own command. Two details of Monaco's
API forced the shape, and both are features:

- **`executeEdits` wants instances of its `Selection` class**, not plain objects, so
  the bridge takes a `makeCursor` factory from `CodeEditor.tsx` — the one component
  that has loaded Monaco. `bridge.ts` therefore imports no Monaco at all, and the
  interface it declares is structural, which is what lets the fake in
  `bridge.test.mjs` be 20 lines.
- **`addAction` wants numbers for keybindings**, not strings. The command list spells
  chords as text (`"cmd+shift+7"`) because the same string is the tooltip and the
  test; `keybindings.ts` translates, and an unresolvable chord lands in
  `unknownChords` (asserted empty by the wiring test). Guessing a key is how a
  tooltip ends up naming a keystroke that does something else.

The cost is a level of indirection a reader has to learn. The gain is that all 201
behaviour tests run in a millisecond on strings, and the four bugs this task found
were all found there.

## One undo step, a clipboard that is handed over, and keys that are simply absent (2026-11)

- **One `executeEdits` per command.** A TOC rewrite is many edits; undone by hand it
  must be one move. Applying edits and cursors in one call buys that, and the
  matching rule is `applyResult`: an answer with no edits and no cursor move does
  not touch the editor at all, because an empty call leaves an undo step that undoes
  nothing and marks the file dirty for nothing.
- **The paste listener hands the clipboard to the commands; nothing asks for it.**
  Cmd+K needs the clipboard for a link's destination. `navigator.clipboard.readText()`
  from a keystroke means a permission prompt in the middle of typing, so the paste
  listener stores the text it saw and the bridge exposes it. The listener is on the
  editor's DOM node in the **capture** phase: Monaco's own paste handler is on a
  child textarea, and a bubble listener would run after the text is already in.
- **A switch that is off means the key is not registered.** Not "registered and
  ignored": the registration effect disposes the whole set and rebuilds it from the
  settings, so an off switch leaves no keybinding, no palette row, and (for the
  master switch) no toolbar. A "half on" key would be a key the app swallows and
  does nothing with.
- **Every keystroke command can hand its key back.** Enter, Tab, Cmd+K: outside a
  list, outside a table, on a non-URL selection, `bridge.fallback(editorCommand)`
  runs Monaco's own command. This is the difference between a Markdown layer and a
  Markdown editor that has taken over; a palette command never falls back, because
  the reader named it.

## The reference's behaviour, kept where it is load-bearing (2026-11)

- **`wordRangeAt` is token-based.** A token is a maximal run of non-space
  characters. Word-character semantics split `**text**` at the asterisks, and the
  bold toggle then wraps and re-wraps a fragment instead of unwrapping the token
  under the caret. This is the reference's behaviour, and it cost a full re-read of
  the completion code's assumptions to get.
- **The TOC is replaced only when the list is a table of contents** — anchor-shaped
  rows *and* `commonPrefixRatio + bigramSimilarity > 0.5` against the generated
  text. The bar is not caution for its own sake: the save hook runs `updateToc`, and
  a looser rule means saving a file overwrites a hand-written bullet list. Updating
  also never *creates* a list (`noTocFound`); creation is the explicit `Cmd+Alt+T`.
- **Renumbering reports the document's coordinates.** `continuationOnEnter` replays
  its own edits on a scratch copy to number the items below, and keeps `source[]`
  (working line → document line, `-1` for the lines its Enter created). Line numbers
  from the scratch copy wrote the numbers one line below the items they belonged to,
  and the second pass (the command layer's) numbered items against the item just
  written. One pass, in document coordinates.
- **Display columns, not `String.length`,** for table padding: CJK cells and emoji
  pad to the width a reader sees.
- **No `zola` anchor mode** (the reference's slugifier for it needs a transliterating
  wasm module that is not in this tree), **and no ES2018 regex**: the tsconfig
  target is ES2017, so named capture groups and the `s` flag are out; numbered
  groups and `[\s\S]` are in.

## The editor's own boundaries, found by measuring (2026-02, Markdown All in One)

Four things this feature only learned by running the real Monaco. Each is in the code
and in `docs/agents/fork-markdown-editing.md`; the note here is the reason.

- **Paste goes on the wrapper, not on the editor.** Monaco handles `paste` in the
  capture phase on the container it is mounted in and stops it there. A listener on
  the editor's DOM node — the "obvious" place — never runs: it logged nothing while
  Monaco pasted. The Markdown listener is on `editorShellRef` (the div above the
  container), where the capture phase arrives first.
- **A keyboard Ctrl+V dispatches no paste event at all.** It is Monaco's paste
  command, reading the clipboard asynchronously. So paste-as-link covers the pastes
  that do dispatch the event; binding `Cmd+V` and reading the clipboard from a
  command was declined — a permission prompt on every paste is not a price for a
  formatting nicety, and the reference extension uses the paste event too.
- **A keyboard widget owns its keys, so Markdown's chords are taken off while one is
  open.** Enter in the completion list accepts a completion; that is not negotiable.
  The set is re-registered without keybindings (the commands stay callable from the
  toolbar and the palette) because `addAction` cannot express "when the widget is
  closed" and a precondition that fails at execution time leaves the key consumed.
  `sync()` re-registers only on a real change: the editor's class churn fires the
  observer constantly, and adding an id Monaco already has throws inside the
  callback, which leaves every Markdown key dead — that is how a green unit suite and
  a dead Enter were both true at once.
- **The controlled-Monaco loop rewinds the buffer, and it predates this feature.**
  `CodeEditor`'s `value` effect wrote the prop into the model whenever the two
  differed, which is exactly the state during fast typing: React hands back the text
  the editor reported one beat earlier, and the model is already ahead. An Enter that
  continued a list item, followed by a typed word, left `three` where `- three`
  belonged. `reportedRef` (the last text this editor reported) makes the effect skip
  its own words. The file's comment already promised "typing never flows back here";
  now it is true.

Instrument added for the same reason: `getCursor()`, `getSelectionRange()` and
`hasCommand(id)` on `CodeEditorHandle`. A scenario that cannot say what it selected,
where the caret is and whether the command is registered cannot say what a key did —
every one of the four findings above came from printing exactly those three things.

## Renumbering emits a diff, not mapped coordinates (2026-02, Markdown parity)

**Context.** Every Markdown command hands Monaco one edit list in the document's
coordinates, because one `executeEdits` is one undo step. The numbering pass works
on the text *after* the command's own edits, so its marker fixes are in that text's
coordinates.

**Decision.** Decide the numbers on the finished text, then diff that text against
the document and emit the difference (`renumberedCommandEdits` → `textDiffEdits` in
`lists.ts`). The diff is per line and narrowed to the columns that differ, so a
number is still a three-character replace.

**Alternatives considered.** (1) Map each working column back through the command's
edits: works for an insert, breaks when the fix lands inside text the command
inserted (a copied item's line has no document coordinates at all) and when it
overlaps the command's own range (`normalizeEdits` keeps the first of an overlap, so
the number silently stayed wrong). (2) Rewrite the pending edit's text in place for
the inserted-line case: fixes the copy, breaks the Enter case, where the created
line is the inserted text *plus* the original tail. (3) Two `executeEdits` calls,
like the reference (which edits the document twice): two undo steps for one keystroke,
against a rule the fork's tests pin.

**Trade-off.** The diff replaces the command's edit list wholesale, so a command
whose change spans several lines emits one block edit for that region instead of one
edit per marker. Undo granularity improves (the region is exactly the change); the
per-edit "only the marker moved" shape is coarser for a line-level diff view.

## Where parity won, and where the fork kept its own answer (2026-02, Markdown parity)

The reference suite decided each case on its evidence:

- **Adopted the reference** (this app was the outlier): the delimiter row's dashes
  do not set a table column's width; the alignment raises the column floor to 5/4/4;
  every row of a table shares the table's indentation; a packed delimiter row fills
  the padded width (`|------|` under a four-column cell); a delimiter row must
  contain a pipe; a cell's `\|` counts in the width; widths count grapheme clusters
  with the reference's double-width class; the TOC indents by marker width; a
  fenced list is not a TOC; the TOC label keeps `**bold**` unescaped and escapes
  only brackets and backslashes; a reference link resolves only when defined; a
  heading's `\#` escape is consumed; `Backspace` takes a marker plus exactly one
  space; `http://userid@example.com` is a link; paste-as-link leaves the caret
  inside the brackets; Enter on an empty nested item leaves the caret at the line's
  new end.
- **Kept the fork's answer, recorded as an intentional difference**: rows are padded
  to the widest row, so a table with a stray pipe in one row comes back rectangular
  (the reference leaves the ragged table, which is what its own test expects). The
  scenario is scored against this app's expectation in
  `lib/editor/markdown/upstream/upstream-exceptions.mjs`, with the reason and the
  test that pins the rule.
- **Left as a gap, recorded as not representable**: the `zola` slugify mode (10
  scenarios; upstream vendors a Rust crate compiled to WASM) and
  `toc.omittedFromToc` (a per-file-path settings store this app does not have; the
  in-document `<!-- omit in toc -->` covers the in-app case). Both print in the
  report as "not representable" with the reason, never as a pass.

## Move and copy a line: a command with no chord (2026-02, Markdown parity)

**Context.** The pure layer renumbers a list when an item moves (`moveLines` with
`copy=false/true`), and the imported scenarios pass. In the browser, `Alt+Up` on a
list item produced a plain move: Monaco registers an `addAction` keybinding below the
built-in's weight, so `editor.action.moveLinesUpAction` answered the chord and
`pi.markdown.list.moveLineUp` was never asked.

**Decision.** Keep the four commands (move up/down, copy up/down) with **no default
keybinding**. The palette and any toolbar entry run them; the raw chord stays the
editor's.

**Alternatives considered.** `editor.addCommand(alt+up, …)` overrides built-ins at
maximum weight, so the Markdown command always wins — and it also takes `Alt+Up` and
`Alt+Down` away from the autocomplete list, whose navigation is registered by the
suggest widget. The fork's registration gate is language + read-only + the feature
switch; it has no context keys for "a widget is open" (the reason `Tab` is registered
as an action and not an override, in `bridge.ts`), so the override would be absolute.

**Trade-off.** The app's own renumbering is not on a chord a reader can reach by
feel, so the feature is quieter than the code implies. The reference does not
renumber on a line move at all, so the chord's behaviour is the reference's. The
E2E measures both facts in the real editor: the chord moves and keeps the numbers;
the command moves and renumbers.

## A Markdown answer's cursors go to Monaco as (anchor, caret), never (ordered start, caret)

**Decision.** `makeCursor` in `components/CodeEditor.tsx` puts the anchor — the end of the
ordered range that the caret is not — in `Selection`'s first pair, and the caret in the second.

**Reason.** Monaco's `Selection` constructor takes `(selectionStartLineNumber,
selectionStartColumn, positionLineNumber, positionColumn)` and stores them; it does not take the
`inverseCursor` form that the VS Code API documents for `new Range`-like literals. The layer's
`CursorState` is `(ordered range, active)`, so `(start, active)` is a collapsed range for every
selection the reader dragged backwards.

**Alternatives considered.** Passing `(start, end, true)` reads better and is the shape the
public `monaco.IRange` docs suggest — it silently drops the direction here, because this
constructor ignores a fifth argument. Passing the ordered range alone, with no caret, is what
the editor's own rules do, and it flips a bottom-up selection to forward: the highlight survives
and the reader's Shift+arrow continues in the wrong direction.

**Trade-off.** The factory is ten lines with a comment about a constructor's argument names, at
the one place that can name Monaco's class. That is the cheapest place this rule can live: the
pure layer already carries the direction, and `bridge.ts` must not import Monaco.
## Background-tasks chip, AI merge levels, `/bg-tasks`, and Escape (2026-11-29, `wt/hp3-bg-aimerge-esc`)

- **The merge levels change the reader's instructions, not git.** `AI merge L1 Routine`,
  `AI merge L2 Significant` and `AI merge L3 High risk` run the identical `git merge`; only the
  conflicted case, where a session finishes the merge, carries the level's verification block
  (`git.aiMergeVerifyL1/2/3`, from `docs/merge-verification.md`). A level that changed the git
  operation would be a different feature — and the clean merge and every refusal read the same in
  all three, which is what `lib/ai-merge.test.mjs` asserts. The three menu rows are one
  `AI_MERGE_LEVELS.map`, and `AI_MERGE_LEVEL_KEYS` in `lib/ai-merge.ts` is the single source of
  label, sentence label and verification block, so a row cannot advertise a level its prompt does
  not ask for.
- **The title row's chip counts the project, with the conversation's numbers as the fallback.**
  The chip opens the card that lists a folder's conversations, and it is on screen in a fresh
  composer, in a sibling conversation, and on a reload that never opened the card; keyed on
  `selectedSession?.id` alone it read `0` in all three and hid while tasks ran. The server sums its
  own index by `cwd` (`backgroundTasksCountsForCwd`), the running feed's frame carries `cwd` per
  conversation, and the browser sums it the same way (`lib/background-tasks/running-view.ts`,
  pure). The fallback is what keeps a **chat** working, where there is no project
  (`visibleProjectCwd` is null). The accepted trade-off: the number includes conversations the
  reader is not looking at — the same set the card shows, which is the point.
- **The app-events bus replays its newest frame to a late subscriber.** A stream is opened on
  demand, so a control that mounts after the news (`/api/app-events`) heard nothing until the next
  change; the background-task counts are a snapshot topic, so the newest frame *is* its state. The
  alternative — a REST seed per consumer — is what the card does, and the hook keeps that for its
  first paint too. One entry per topic, last value wins; nothing is queued, and a topic that never
  spoke replays nothing.
- **Escape that closes a surface is the whole gesture, so the surface takes the key.**
  `handleGlobalEscape`'s one rule is `defaultPrevented`; a panel that closes and says nothing gives
  the reader two actions for one key: dismiss the panel *and* stop a run. `takeEscape(event)`
  (exported from `hooks/useKeyboardShortcuts.ts`, DOM or React event) is that claim, and it is now
  used by the Git menus, every anchored menu, the workspace search panel, the sidebar's menus and
  rename, the file tree's menu, the branch navigator, the project pickers and the folder window.
  The cost is stated plainly: with a menu open, Escape dismisses it and a run needs a second
  Escape. That is the intended reading of the key, and it is the path that ended in the dev
  overlay's `Runtime Canceled` / `unhandledRejection: Canceled: Canceled`.
- **Stop's request has a deadline, and the reader is told when it is not answered.**
  `handleAbort` asks through `fetchWithDeadline(url, STOP_REQUEST_TIMEOUT_MS)` (20s). A run in
  `waiting_model` with the stall abort disabled (`DEFAULT_RUN_STALL_ABORT_MS = 0`, the shipped
  default) unwinds when the provider answers — minutes, or never — so an unbounded Stop held one
  of the browser's six connections for the whole stall and was cancelled at the page's death: the
  `Canceled` in the report. Abandoning the request is not abandoning the stop — the server keeps
  unwinding — so the notice says which of the two happened (`chat.stopStalled` / `chat.stopFailed`),
  and `fetchWithDeadline` marks the abandoned promise handled so nothing leaks behind it. The
  policy of not aborting a stalled run on the server is untouched: that is a product decision, not
  a keyboard fix.
- **`/bg-tasks` opens the app's card; no field was added to the extension API.** The extension's
  command opens a TUI component (`ctx.ui.custom`), which in a browser is text lines. The card is the
  app's surface for the same thing, fed by the extension's own host frames, so the composer answers
  the command with the card — keyed on the command's name **and** its `sourceInfo` naming
  `pi-background-tasks` (`lib/background-tasks/command.ts`), the way `/mcp` is keyed on
  `builtin:mcp`. A prompt template named `bg-tasks` still expands, another extension's command of
  the same name still runs, and with the extension absent the message is sent: a card with no
  numbers is a worse answer than the message.
- **A display read that ends in a render ends in a catch.** `useProjectBranch`'s chains end in
  `setIdentity`/`setBranch`; a chain whose tail is a `then` has nobody left to receive a rejection,
  and this hook re-runs on every folder switch, so it is exactly the code that drops in-flight
  requests. The tail catch does not report — a render failure is the shell's error surface to
  speak through, not a branch chip's.

---

# Follow-up: the install is a deployment while a daemon is running

- **`npm ci` builds a staging tree and lands it; it no longer runs inside `node_modules`.** A live Node
  process holds no fd on a module it has already compiled and resolves its next `import()` against
  `node_modules/<pkg>` **by path**. The first pass parked the old tree aside, which removed that path for
  the length of the install: measured, `--in-place` left the user's exact lazy-import path unresolvable
  for 18 s (57 of 218 probes, `ERR_MODULE_NOT_FOUND`), which is four dead subagent runs; staged, the same
  probe answered 1201 times across a 33 s install with 0 failures. The install is therefore a deployment:
  `npm ci` in `node_modules.staging-<stamp>`, then two `rename`s — old tree out, new tree in. The outage
  window is the gap between two syscalls, not a minute of npm.
- **A staging failure never costs the checkout its tree.** The old shape parked first, so a failed install
  left the checkout with no dependencies at all; staged, nothing is moved until the new tree is complete
  (npm's own `node_modules/.package-lock.json` in the staging copy is the completeness marker), the copy
  is kept and named for reading, and a swap that cannot land renames the previous tree back. A staging
  failure is **not** retried in place: an in-place retry is the window that kills a live process.
- **`--in-place` keeps the old shape, and `--staged` spells out the default.** The staging copy costs a
  second `node_modules` (~1 GB here, 42 GB free, peak near three trees during the swap); a machine
  without that room opts into in-place knowingly, with the flag printed in the run's first line. The
  staging copy is the **source**, not just `package.json`, because `postinstall` runs
  `node bin/prepare-terminal.js`, which resolves `node-pty` relative to itself — 36 MB, copied in well
  under a second, `node_modules`/`.git`/`.next*`/parked/staging skipped.
- **The install fingerprint keeps its classification role, and the swap does not fake drift.** Landing a
  new tree replaces the receipt's inode with identical bytes, which is `severity: "none"`: the daemon
  logged `install tree rewritten with identical content: staying` after both installs, and drifted
  (reported, still serving) only when the bytes move. Drift stays a report and never a gate — the
  accepted trade from the first pass is unchanged: a daemon that lazily imports a package whose version
  moved loads the new version inside an old process.

---

## Runtime hardening pass: accepted trade-offs (branch `wt/optmz2-pi-sdk-rt-independent`, base `ce2c0de`)

- **A client `timeout` never re-sends and never tears the shared transport down.** Chosen over
  "retry a timed-out mutation once": the runtime is *still working on* the first call in the common
  case, so a replay is a duplicate prompt (and a collision with "session is running"), and one slow
  lease tick was killing the event stream and every sibling RPC. A timeout now answers 504 with its
  own words. Residual: a caller that wants a mutation re-issued must ask deliberately (new key).
- **End-to-end idempotency is closed at the client and the host, not the browser.** The client keys
  a mutating call per call site (stable across its retries), the host joins a mid-flight duplicate
  and caches the answer per key. The browser→web HTTP hop still mints its own request per POST; the
  composer's single-send rule means nothing re-issues that POST automatically. Wiring a caller-supplied
  key through `/api/agent/[id]` into `session.command` was left as defence-in-depth: it touches the
  send hot path and its protocol surface for a duplicate that has no automatic sender today.
- **The stream queue cap closes the stream; it does not drop frames.** A slow consumer crossing
  `RUNTIME_STREAM_MAX_PENDING_BYTES` (16 MB, under the 24 MB replay window) is closed with a named
  `runtime_shutdown` reason; the client's reconnect replays from the window. Dropping frames inside
  a live stream is the partial timeline the replay contract forbids.
- **A cleared `RuntimeEventLog` keeps `evicted`.** `evicted` is a fact about what the log lost;
  resetting it would let a behind client be handed the post-clear frames as if they continued its
  cursor. The sequence is monotonic across the clear, and the gap notice keeps its numbers honest.
- **`session.view` replaces the live path of the three page reads; `session.manager` stays.** Fork
  and file-diff read *every* entry, so they keep the whole-transcript call. The page reads get a
  projection computed where the entries live. No disk fallback for a live session by design: the
  file lacks the manager's tail; `session_not_found` answers 404, every other runtime failure throws.
- **The stats projection memoises per session, keyed by (entry count, last entry id, leaf),**
  pruned wholesale past 200 sessions. A stale-within-one-poll summary costs one recompute; the poll
  loop (the model switcher) is the load this removes.
- **Supervisor state stays one shared file with per-checkout keys inside.** `bin/runtime.mjs` merges
  entries on write; the race that loses one entry loses only bookkeeping (supervisor pid, log path),
  not addressing — the endpoint, socket, log and crash record are keyed per checkout. Re-keying the
  file was declined; `launch.json` (dev-server's record) is a separate consumer set, untouched.
- **The TCP double-bind guard is a name-check, not a rendezvous lock.** Port 0 gives two racing
  runtime processes two live listeners and one shared record path; the record is checked for its
  own `runtimeId` right after publish and on every heartbeat, and the loser retires. The window is
  one read-back; an exclusive-create rendezvous file would need a second record format every reader
  must learn, for a race the check already bounds to one heartbeat.
- **The internal listener set is not a watcher.** The host's per-wrapper feed delivers events and
  is counted for diagnostics and notice attachment, and is *not* a page: idle release, the unwatched
  callback and the byte-cap valve ignore it. The background-task feed follows the wrapper's destroy,
  not the stream's close — streams flicker many times a minute; the extension's lease must not.

# Completion sound follows the notification, never a row

- **The report:** "when a background task finishes, don't make a notification sound, which is
  annoying; the notification sound should always only follow the local/push/ntfy notification."
  `SessionSidebar` played the completion tone for every run that ended in a *background* session
  (`onBackgroundTaskDone`), on top of the announcement the app that runs Pi already makes for that
  run (`lib/task-completion-server.ts`: the macOS row, the phone push, the ntfy message). Same news
  twice, one copy of it a chime at every background finish. The prop, its call and its dep are
  deleted; the row's unread mark and its native desktop row stay.
- **What keeps its tone, and why.** The open session's finished reply (`ChatWindow`'s `onAgentEnd`,
  never an aborted run), a surfaced extension dialog (the `attention` push), and a scheduled run's
  own notification (`useScheduledRunNotifications`' `onSound`, the callback renamed
  `handleScheduledRunDone`): each is the tone belonging to a notification being delivered.
- **No new switch.** `pi-sound-enabled` (Settings › General) already owns the tone; a
  background-task-only pref would be a second control for one rule. Pinned by
  `components/SessionSidebar.test.mjs` (no sound prop, no `playDoneSound`, no `onSound`).
# The browser's `Open File` answers with a path: the app's own file window
- **The report:** "when I try to open a file, it shouldn't automatically pop out the
  Windows explorer or macOS finder; it should pop out a file chooser like the folder
  picker I implemented for Open Folder — so that you can get the file's path to auto
  save it."
- **The change.** The web's `Open File…` row no longer opens the device's own sheet
  (`showOpenFilePicker` / `<input type=file>` — both are the OS dialog, and neither
  reports a path, so the tab could only ever be a handle-bound document). It opens
  `DirectoryPicker` in `mode="file"`: the folder window's sibling, listing the
  server's files beside its folders (`/api/cwd/browse?files=1`, `listFiles`). The
  answer is a path on the server's computer; the file's folder goes through
  `/api/cwd/validate` (the same grant the folder window uses) before the tab names
  it, and the tab is a normal file tab — it reads and auto-saves at the path.
- **What stays.** The desktop's OS open panel is untouched (its answer was always a
  path, granted through `/api/desktop/open-path`). The temp-file save flow keeps its
  web shapes (handle, `showSaveFilePicker`, download), because a scratch buffer
  still has no path until a save gives it one. `lib/browser-file-open.ts` remains as
  a module; only its `Open File…` entry point is gone.
- **Superseded notes.** BLOCKERS.md's "Web browsers cannot give a path to
  `Open File`" described the *device* picker's limit; a server-browsing picker
  sidesteps it, and the row was already enabled (the note predates
  `wt/hp2-open-file-header`'s bytes-and-a-name flow, which this replaces).

---

# (Inherited) DECISIONS — one macOS Seatbelt sandbox over the worker and everything it spawns

Branch `wt/fn-sandbox-bg`, base `test-merge/test-merge-pi-desk-main` @ `6781416f`.

## Seatbelt inheritance is the single boundary; there is no per-tool permission layer

The Pi SDK runtime process is the worker: the model's tools, extensions, in-process subagents
and the background-task extension all run inside it, so the launch decision is made once — the
trusted launcher (`bin/runtime.mjs` → `lib/sandbox/launch.mjs:buildWorkerPlan`) spawns the
worker through `/usr/bin/sandbox-exec` with a generated profile, and every descendant (shell
tools, `bg_run` commands, delegated `pi` children, MCP stdio servers, git, AppleScript)
inherits it. A per-tool TS permission layer was rejected: it can only check what a syscall
lets you bypass, and two boundaries drift. The TS helpers in `lib/sandbox/core.mjs`
(`writePermissionReason`) are diagnostics that name a denial early; the OS is the enforcement,
and `lib/sandbox/seatbelt-proof.test.mjs` spawns real `sandbox-exec` processes to prove it —
that test is the gate, never a test to relax.

## Strict mode fails closed, at three points

Spawn refusal (`!started.ok`) ends every start path (`start`, `--foreground`, the login
service) before a child exists; the worker's own probes (`verifySandboxSelf`: write-outside
fails, write-inside succeeds, `auth.json` unreadable) run before any extension, session,
scheduler or socket boots and exit the worker with `4` on failure; the status
(`sandbox-status.json`, `runtime:status`, the launch banner) records what was verified, so a
worker that lied about its sandbox is visible. An unenforced strict worker is an outage; an
unenforced strict worker that keeps running is the security bug.

## Credentials cross the boundary through one unlinked fd, never a readable path

The sandbox denies reading the real `auth.json`/`mcp.json` (they are the crown jewels and an
injected prompt should not read them), but the worker must authenticate. The launcher writes a
0600 snapshot, opens it, **unlinks the path**, and hands the fd to the child in stdio slot 5;
the parent closes its copy after spawn, the worker reads/parses/closes and deletes
`PI_DESK_BROKER_FD`, so no descendant inherits the fd and no snapshot lingers on disk.
Consumers are aimed at brokered material: `ModelRuntime` credential overrides, MCP config
copies, and the **delegate agent dir** (symlinked entries + materialized brokered credentials)
for the `pi` children of `bg_delegate`/Fusion/attested runs. Real credential files stay
*writable* — login and MCP-editor flows write them — while their *reads* stay denied; the
write allowance exists so the web-side flows keep working, not as a read path.

## Writes are a named allow-list, reads are broad with a sensitive denial set

`deny file-write*` with allows for the canonical project roots, the `/tmp/pi` scratch (macOS
`/tmp` is `/private/tmp`; the profile uses the canonical path and `isPathInside` is
boundary-aware), named agent-dir subpaths, and one named allowance per in-process extension
store that keeps a sqlite journal under HOME (today `~/.context-mode` — the context-mode hooks
failed `journal failed: … readonly database` until named). The HOME root stays non-writable:
a new store surfaces as a visible denial and forces a deliberate, reviewable rule. Inside the
project, `.env`, `.env.*`, `*.pem`, `*.key`, `.git/hooks/**` are deny-inside-allow. Reads are
broad (the model reads the codebase) with explicit denials (`~/.ssh`, `~/.aws`, `~/.gnupg`,
`~/.netrc`, `~/.git-credentials`, `~/.pypirc`, `~/.gem/credentials`, `~/.vault-token`,
`~/.password-store`, `~/.config/gcloud`, the agent credential files). Network is unrestricted
— a documented exfiltration surface: the boundary is about what the worker can *reach and
change on disk*, not about data flow.

## The background-tasks extension is vendored, not patched at runtime

`pi-background-tasks@2.6.10` (ISC, ships full TS) is vendored as
`packages/pi-background-tasks` (a `file:` dependency) so its five spawn sites (`bg_run` shell,
`bg_delegate`, Fusion `runPiChild`, attested `spawnAndCapturePi`, the shared launch-env
builder) route their child env through `hostChildEnv` → `globalThis.__piDeskAgentChildEnv`
(the worker's `agentChildEnv`): children inherit the Seatbelt profile from the OS and lose
nothing of the worker's private coordinates (broker fd, runtime token, gateway ownership).
Runtime monkey-patching of an installed extension is the rejected alternative: it races
loading and disappears on update. **Patch `src` and `dist` together** — the runtime loads
`dist`. `agentChildEnv` also moves `HOME` into the scratch for children (the MCP stdio
servers' sqlite journals under `~/.cache` are EPERM-denied against the real HOME) and points
`PI_CODING_AGENT_DIR` at the delegate agent dir for Pi children.

## Two SBPL facts the profile encodes

SBPL regexes are plain quoted strings — `#"…"` raw strings do not parse, and a double-escaped
`\\.sqlite` silently stops matching the sqlite sidecars (journal/wal/shm) beside an allowed
database: sidecar regexes must be path-anchored to the canonical file (`^<agent>/operation-
coordinator\.sqlite`), never a bare pattern. And SBPL needs `(version 1)` first. Both are
pinned by the proof suite.

## In-process subagents need no separate work; the gateway-owned web child inherits

`create_subagent`/`Agent` run inside the worker — they inherit the profile and the brokered
`ModelRuntime` for free. Only separate `pi` CLI children need the delegate dir. A gateway-owned
Next.js web child inherits the sandbox (its PTYs ride the profile's `/dev/ptmx`, `/dev/ttys…`
allowances); in the dev flow the web process is the launcher's child and stays outside, and
that asymmetry is the launcher's design (the web process is the trusted supervisor: it spawns,
verifies, and reports the sandboxed runtime).
- **Store symlink, pinned.** The SDK resolves the `npm:pi-background-tasks` settings entry in
  the agent-dir npm store (`~/.pi/agent/npm/node_modules/pi-background-tasks`), **not** in the
  repository's `node_modules`: the first integration runs spawned task children from the
  November store copy, which has no seams (the `hostChildEnv` calls simply did not exist in
  the loaded file). The store entry is now a symlink to `packages/pi-background-tasks` (the
  old copy is kept as `pi-background-tasks.pre-vendor-2026-12-18`). A plugin update through
  the app replaces the symlink and silently stops the seams — the children stay inside the
  inherited OS profile, but lose the env hygiene and the brokered delegate agent dir; after
  any plugin-store change, re-point the symlink and re-run the background-task probes.

## The runtime boots on stable type stripping; `--experimental-transform-types` is gone (2026-12-20, this task)

**Decision.** Remove `--experimental-transform-types` from every launch argv (`RUNTIME_START_ARGS` and
the gateway spawn in `bin/runtime.mjs`) and make the app's TypeScript strip-only compatible instead:
all 67 constructor parameter properties across 28 first-party files became declared fields plus
constructor assignments. `runtime/type-stripping.test.mjs` scans every first-party `.ts/.tsx` with the
TypeScript AST and fails on parameter properties, enums, namespaces, and decorators, and asserts both
launch argvs carry no transform flag.

**Why.** The flag was the only source of `ExperimentalWarning: Transform Types is an experimental
feature` in this app, and it printed on every runtime and gateway boot. Measured on Node 24.22.1: type
*stripping* is stable and warning-free, and the flag's transform mode is needed only for syntax
stripping refuses. The tree has no enums, namespaces, or decorators; parameter properties were the
whole reason, and they are mechanical to declare. This also retires the note above ("Not folded in:
the test command's strip-only mode"): with the tree strip-only compatible, the runtime suites —
`runtime/runtime-ownership.test.mjs` included — run under the repo's own `node --experimental-strip-types`
command, no flag translation needed. The engines floor (Node >= 22.19) is at or above the stable-stripping
floor, so plain `node` + the resolver hook is the whole execution strategy; no loader rewrite.

**Module typing.** `lib/package.json` (`{"type": "module"}`, mirroring `runtime/package.json`) ends the
`[MODULE_TYPELESS_PACKAGE_JSON]` reparse warnings for `lib/runtime-protocol.ts`, `lib/remote-access.ts`
and every other `lib/*.ts` the runtime and gateway load. The root package.json stays typeless: all 20
`bin/*.js` launchers are CommonJS (`require`/`module.exports`), verified, so a root `"type": "module"`
would break the production CLI path. `lib/browser-open.js` — the one CJS `.js` under the new scope —
moved to the explicit `lib/browser-open.cjs` (its `require`/`module.exports` body unchanged, all six
consumers and the npm `files` list updated). `lib/terminal-manager.ts`'s deferred `require("node-pty")`
gained a `createRequire` fallback for a module system that injects no `require`, keeping the webpack/
turbopack external and the CommonJS test harness intact.

## The runtime is unsandboxed; Seatbelt belongs to the conversation (2026-12-22, this task)

**Supersedes** the runtime-worker half of this file's sandbox decisions: the strict-mode
worker plan, `verifySandboxSelf`, the `sandbox-status.json` line, the credential
**broker fd** (stdio slot 5), the brokered `auth.json`/`models.json`/`mcp.json` copies,
the **delegate agent dir**, and `runtimeWritableRoots`. The per-session decisions (base +
layer profiles, the trusted launcher, the Git broker, foreign-root revocation, session
temp dirs, capability auth) stand unchanged and win.

**Decision.** No process of the app runs under Seatbelt except the session executors and
their descendants. `bin/runtime.mjs spawnRuntimeWorker()` starts the Pi SDK runtime
worker as a plain macOS process; `runtime/start.mjs` has no sandbox bootstrap,
self-verification, broker read, or global env seams. The trusted child launcher
(`bin/child-launcher.mjs`) is the only `sandbox-exec` invoker, runs unsandboxed as a
sibling of the worker, and serves **only registered sessions**: a task-child request
without a host-registered session capability is refused, and the runtime spawns its own
generic children directly (`sandboxTaskChildSpawn` with no capability = plain spawn with
`stripRuntimeCoordinates()` on the environment). MCP stdio servers, plugins, browsers,
inspect helpers, delegated Pi children, and policy-off background tasks are plain host
children with a sanitized environment (host runtime coordinates and a stale
`PI_DESK_SANDBOX` are stripped; HOME/TMPDIR stay normal). The `PI_DESK_SANDBOX` variable
controls nothing: `sessionSandboxActive()` keys on macOS + `sandbox-exec` present + the
launcher socket/token, and the per-conversation gate is `pi-desk-permissions.json`
`mode` (`strict` default, fail closed; `off` is an explicit operator choice).
`normalizePermissionSettings` drops the legacy `runtimeWritableRoots` key.

**Why.** Seatbelt restrictions accumulate through process inheritance and cannot be
re-opened in a child. With the worker itself sandboxed, every OS-enforced child (a
session executor, a task child, the Git broker) had to be launched through the trusted
launcher, and every capability the worker needed (credentials, MCP config, scratch HOME
remaps) had to be brokered into the sandbox — the broker fd, the delegate agent dir, the
HOME/TMPDIR seams, the self-verification probes. That broker layer was the whole cost of
protecting a process that is the app's own trusted host: the security value lived
entirely in the per-session profiles. Un-sandboxing the runtime deletes the boundary
crossings (credential snapshots, materialized copies, fd 5) and leaves one boundary,
the session, which is what the launcher and the session profiles already enforce. The
session model is untouched: project writes happen only inside session executors, the
shared `/tmp/pi` scratch is not a session root, credential *contents* stay denied to
sessions (including legacy broker/delegate copy paths), and the launcher refuses a
session whose profile cannot be enforced.
