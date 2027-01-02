# Layout, settings and client behavior — fork notes

## Terminal appearance

`LazyTerminalPanel` caches the imported component and renders it synchronously after
idle preloading. Do not wrap it in `next/dynamic`: a separate React.lazy instance
still suspends on first mount and can add a 300ms fallback throttle even with cached
chunks. Preloading must only load code, never start a PTY. Terminal height follows
its workspace container, not the viewport.

TerminalPanel reads workbench surface, text, selection and semantic ANSI colors through
`lib/terminal-theme.ts`; its surrounding styles live in `app/native-theme.css`.
Root theme/background changes update xterm options in place, preserving the PTY,
scrollback and input. Minimum contrast is 4.5; light mode does not retain dark-only ANSI colors.
Run `node e2e/terminal-theme.mjs` for light/dark and narrow-layout regression checks.

## Streaming Markdown

`MarkdownBody` coalesces preprocessing snapshots at 48–96ms, then passes the
existing Pi components and remark/rehype safety pipeline to `StreamingMarkdown`.
The headless `@lobehub/streamdown` engine owns stable block caching, processor
reuse and paced word fades (`realtime`); no Lobe UI theme is imported. Completion,
stop and replacement flush authoritative text. A replaced stream starts a new
queue, and finished/user/history messages use the ordinary static renderer.

Reference links/footnotes, YAML frontmatter, raw HTML and display math keep one
syntax tree (`needsWholeMarkdownDocument`); conservative matches inside fences
also take that path. Reduced-motion users receive the unanimated renderer, with
no reveal backlog. Pi's existing code highlighting and delayed Mermaid/HTML
previews remain in charge; this change does not add streaming code highlighting.

Run `node e2e/streaming-markdown.mjs` for real-browser incremental replay, old vs
new parse-volume measurement, desktop/mobile light/dark snapshots, replacement,
stop, reduced motion, file links, document-wide syntax and HTML sanitization.
The fixture uses local generated content and never contacts a model. Results
and screenshots go to the ignored `test-results/streaming-markdown/` directory.

Fork-owned notes moved out of `AGENTS.md` to keep it short. The upstream doc on the same topic (`docs/agents/*.md` without the `fork-` prefix) may describe the same area in other words; where they disagree, these notes describe this fork. Hard rules that must survive a merge are also listed in `AGENTS.md` under **Hard rules**.

## Image dimension hints in user messages

The SDK appends `[Image: original … displayed at …]` coordinate notes to persisted
image prompts after resizing. `lib/user-image-display.ts` projects a strict trailing
note block (including MIME conversion hints) out of `UserMessageView` display/copy
and new edit drafts, only with attached images (no more distinct hint groups than images).
Exact repeated suffix groups from older edits count once; distinct excess groups
and notes inside unfinished Markdown fences remain untouched.
Edit drafts preserve attachments and do not mutate stored messages or existing model
input. The scanner and live-runtime first-message previews use the same projection;
index format 3 invalidates stale derived previews, never user-assigned names.
Embedded/quoted notes and text-only messages stay visible. Exact manually appended
SDK-shaped suffixes are indistinguishable without upstream metadata.
Tests: `node --test lib/user-image-display.test.mjs components/MessageView.test.mjs lib/session-list-scanner.test.mjs`;
`PLAYWRIGHT_CHANNEL=chrome node e2e/user-image-display.mjs` exercises in-place
optimistic/delivered/history updates, real ChatInput text/attachment admission,
cancel, edit drafts and resend without a model call.
This is a MessageView integration replay, not a full authenticated SSE round trip.

## Composer input history (↑)

`lib/composer-history.ts` builds the ↑ menu from the transcript. Each entry keeps
the prompt text **and** its images, so selecting an earlier image question
restores the attachments instead of dropping them. It reuses the same image-note
projection as the message bubble, so an SDK resize note never returns as typed
text, and image-only prompts appear (labelled by image count). Selection follows
the same admission rule as history editing: a non-empty draft or pending
attachment is left untouched. Chat file chips come back through
`splitMessageForComposer`. Tests: `node --test lib/composer-history.test.mjs`.

## Composer clearing and history-edit admission

`ChatInput.replaceMessage()` returns whether it actually restored history. A
nonempty draft, attached files/images or pending image processing refuses the
replacement; `useAgentSession` sets edit state only on success. Refusal produces
one coalesced 3-second warning (including during exit animation); unrelated
notices keep their 5-second default and hover/focus pause behavior.

The explicit clear button calls the existing draft/text/attachment cleanup and
`onClearDraft` to leave history-edit mode. It does not send, stop the agent, remove
history or modify the outbox. A clear-generation guard rejects late attachment
read/conversion results and revokes discarded image preview URLs. Cancel remains
a separate, non-destructive action that only leaves history-edit mode.

## Edit from here: the prompt's own box opens a composer, and the dock keeps its own

The 2026-08 ask is exact: *click "Edit from here" below a previous prompt and that prompt's box
changes into a chat composer, with the full composer functionality, holding the prompt's text.*
The 2026-12 addition is equally exact: *the original composer at the bottom of the conversation
stays there, unaffected.* The row's bubble steps out and a composer card opens **in the row** —
model, reasoning, tool preset, attachments, `/` commands, `@`/`#` mentions, the tall-editor corner,
Send — while the dock's card goes on holding whatever the reader was typing.

**Two cards, two drafts.** `ChatWindow` builds one `composerProps` object and renders it twice:
the conversation's card in `.chat-composer-dock` (draft key = the session id, `placement="dock"`,
`onSend={handleSend}`), and the row's card portal-rendered into the editing row's
`.message-edit-composer` box (draft key = `historyEditDraftKey(session.id)` from
`lib/draft-store.ts`, `placement="inline"`, `autoFocus`,
`onSend={(text, images) => handleSend(text, images, "edit")}`). The row's card prefills itself
through its own handle — `editComposerRef.current?.replaceMessage(editingMessage)` — so the
prompt's attached images and files come with the text, and a reload mid-rewrite keeps the words
the reader typed instead (a `replaceMessage` into a box that already holds text refuses).

The two rejected shapes are both recorded here. **Moving the dock's card into the row** (one
instance, two homes, a host node that travels) removes the bottom composer while a row edits, so
the reader's draft becomes the rewrite's draft and `chatInputRef` — the sidebar's "Insert into
chat", a quote, a restored submission, a `#` mention — points at a box that is not on screen.
**Prefilling the dock's composer** (the old behaviour) never turns the clicked prompt's box into
anything. `components/ChatWindow.edit-composer.test.mjs` and `e2e/edit-composer-row.mjs` pin the
shape on a desktop and a phone.

**Which box means what.** `handleSend` takes a source: `"dock"` (default) or `"edit"`. Only a send
from the row branches — `const editTarget = source === "edit" ? editEntryId : null` — so sending
from the bottom box while a row is open adds a message and never moves the leaf. A rejected send
returns to the box it came from: `restoreSubmission` routes by draft key to `editChatInputRef`
when the key is the edit key, so a rewrite the server refused never lands in the reader's draft
below. Cancelling an edit clears the row's draft (`clearDraft(historyEditDraftKey(id))`), so the
next "Edit from here" starts from the prompt, not from a rewrite that was abandoned. The row's
card is never prefilled into, cleared by, or refused by the dock's box: `handleEditContent` only
marks the entry as editing.

**"Edit from here" is available on every prompt, at every moment, and the click stops nothing.** The
ask is exact: the prompt is sent, the status line reads "Waiting for model…", "Edit from here" is
greyed out — the one moment a rewrite costs nothing — and it must be usable. The chat enables the
button on **every** prompt and in **every** phase: waiting for the model, streaming, inside a shell
command, during a compaction, the newest prompt and the oldest one. `editDuringRun={sessionBusy}` in
`components/ChatWindow.tsx` only words the tip; there is no `editDisabled`, no `canEditWaitingPrompt`,
no row position and no run phase that gates the affordance, and `i18n.editFromHereBusyTitle` ("press
Esc to stop it first") is gone with the state that needed it.

`handleEditContent` is a pure editing gesture: it marks the entry as editing and opens the row's
composer prefilled with the prompt. No abort, no navigation, no request — Stop and Esc stay the
reader's own gesture, and the run answers while the rewrite is being typed. pi's `navigate_tree`
refuses mid-run ("Wait for the current response to finish…"), so the timing shows at the send:
`handleSend`'s running guard refuses and `restoreSubmission` puts the rewritten text back in the
row's box, and the same words branch from the prompt the moment the run is idle. The row's card is
the composer's running shape, so its round button is the session's Stop **with a draft in it too**:
a card with no steer/follow-up handler has no queue to write into, and `canQueueIntoRun` in
`components/ChatInput.tsx` keeps such a card off the queue arrow — a rewrite-in-progress whose disc
is a disabled send labelled "Send after completion" is a dead control with a lie on its tooltip.
While the run lives the tip says when the rewrite can land (`i18n.editFromHereRunningTitle`, in the
fork's locale patch, never in the upstream message files). The `MessageView` memo comparator compares
`editDuringRun`: leave it out and the row keeps the previous run's title.

**One box per news.** The dock's card owns what belongs to the conversation, not to one prompt:
the outbox tray and its recall, a running turn's steer and follow-up, the side chat, the project
and branch chips, the running-subagent and background-task discs, and the session's banners
(model errors, workspace unavailable, scope warnings, the compaction card, retry and branch-summary
notices, the chat-access card). The row's card passes those as `null`/`undefined`, so a notice is
never shown twice and a queued item never restores into the box the reader is not composing in.
Everything a prompt's rewrite needs stays in the row's card.

The row publishes its box through `MessageView`'s `onEditSlot` (a prop the hand-written memo
comparator compares, or it never lands). `ChatWindow` centres the row (`scrollIntoView:
"center"`) so the card's upward menus get their room; losing the box — Cancel, a send, a session
switch, a row evicted from the rendered window — removes the row's card, resets its tall-editor
state, and leaves the dock's card exactly where it was.

`ChatInput` needs one prop for this: `placement: "dock" | "inline"`. `inline` drops the band's
gutters and the column's centring (the row owns the width and the side) and adds
`.chat-input-shell.is-inline` / `.chat-input-column.is-inline`; every control stays. The sheet
makes the row's box wider than a prose bubble (`min(100%, 720px)`, right-aligned like the bubble),
lifts the editing row (`z-index: 30`) so its menus paint over the rows below, and drops the wrap's
centring and bottom gap.

**The row's actions are tappable on a phone, and its buttons answer the touch's lift.** The report
was "click *Edit from here*, then click *Cancel*, it didn't respond" on an iPhone, and there were
three separate causes. (1) The footer chips (`.message-copy-actions` / `.user-msg-actions`) are
hover-revealed with `pointer-events: none` at rest, and iPhone Safari reports `hover: hover` — the
`hover: none` reveal never applies there, so the tap passed straight through "Cancel". The media
pair is `(hover: none), (pointer: coarse)`, and the editing row keeps its chips live unconditionally
(`.message-user.is-editing`): the row's composer losing focus — a tap in the dock's box, a tap on
the header — must never put that row's own Cancel behind a dead pointer. (2) iOS can consume a tap
beside a focused composer in the keyboard's dismissal and deliver no click at all, so the Edit and
Cancel buttons act at the touch's **lift**: `useTouchPress` in `hooks/useTouchPress.ts` wires the
plain reducer in `lib/touch-press.ts`, and the press blurs the focused field at finger-down — the
same release the phone terminal's row takes. (3) The lift's activation commits the row (opening an
edit **mounts** "Cancel" where "Edit from here" stood), and the tap's synthesized click re-hit-tests
onto that new control — a per-button click suppression let the tap cancel its own opening,
measured in `e2e/edit-composer-row.mjs`. The suppression is therefore page-wide: every wired control
swallows clicks while a touch activation is fresh (`TOUCH_ACTIVATION_CLICK_MS`), and every later
click — mouse, keyboard, a deliberate next tap — acts.

**Why a full composer can live in a scrolling list at all:** the composer's menus are not portalled,
so they are clipped by the scrollport — and `getVisibleTopBoundary` / `getUpwardMenuMaxHeight` in
`lib/composer-panel-placement.ts` walk the ancestors that clip and cap an upward menu to the visible
box. Inside the message list that cap is the scrollport, which keeps every menu row reachable.
`e2e/edit-composer-row.mjs` measures the menu inside the scroller, the one-card rule, the prefilled
text, the admission refusal, Cancel and Send, and asserts the fixture mirrors the shell's shape.

## Composer: one card, one row — the `+`, the prompt, Send
The card is **one row on every tier while the prompt is one line** (`.chat-composer-editor`
carries `data-inline`; only the quote dialog's box keeps a column): the `+`, the prompt, Send.
The row's tail `.chat-composer-actions` is `display: contents`, so Send is a child of the row
and keeps `margin-left: auto` — the card's bottom-right arc. The 2026-12 ask was exact: *all the
buttons except the `+` and Send* leave the row and live behind the `+`, whose menu is the
composer's hub (the 2026-12 ask, and the phone's rule for years).

The card's **surface is its own role**, `--composer-bg`: `.chat-composer` wears it and so does
the queued `.composer-outbox` whose square edge runs into the card's top — `e2e/composer-outbox.mjs`
requires the two boxes to answer one computed colour, so the tray can never drift onto a different
surface. On paper it is `--surface`, unchanged. In the dark theme it is the palette's **neutral
grey plate**, `#2b2b2d` against the #19191a page — the same grey the fenced block's header wears, so
the boxes the reader calls "the app's surfaces" are one grey. The history is the record: the plain
`--surface` (#242424) with its shadow read as a strip floating over the conversation, so the 2026-12
ask was for the row to sit deeper, and the near-black mix that produced read as black — the same
ask, a second time, named grey. The card's editor is transparent, so this is the row's colour.

The prompt's **second line** turns the same box into its two-row shape (`data-stacked`,
`stacked = !compact && (expanded || textLines > 1)`): the text first (`order: -1`) at the
**card's whole width**, the `+` and Send in the row under it. The 2026-12 ask is the pair of
screenshots — a one-line card is `+ test` on a line, and past a line *"I should be able to type
in the red frame area"* and *"I shouldn't be able to type in the space between the `+` button and
Send button"*: the band between the two controls is the card, not the field, so a click there
reaches nothing. One wrapping flex row is both shapes (the text's basis is the whole width, so
the row breaks after it), the DOM order stays the row's, Send keeps `margin-left: auto` and so
keeps the arc in both shapes, and the tall editor is this shape taken further — not a third
geometry. The block is inset by **padding** (8px of air over the first line, the caret 13px off
the edge, the left inset standing the first character on the `+` glyph's edge): a *margin* on an
item whose basis is the whole width crosses the card's right edge, and padding stays typeable.
The line count is taken at the **one-row width** (`--composer-text-row-width`, written into the
released box by `measureComposerTextLines`): the stacked card gives the text more width, so a
count taken at the live width would drop to one line the moment the card stacked, un-stack it,
wrap again, and loop. And the shape change is animated — the card's height is its content's
height, so the effect pins the height the card stands at, puts the text at its final height,
measures the target with the box open, and writes the pair (`transition: height` on
`.chat-composer`, `overflow: hidden` for the duration, the box handed back on the card's own
`transitionend`): *"when the chat composer changes from one line to two lines, it should have a
smooth transition, now it's 生硬"*.

`components/ComposerPlusMenu.tsx` is that hub, mounted by `components/ChatInput.tsx` in
every tier. Its rows are **Compacting…** (only while a compaction runs; it stops the run),
**Add files**, **Side chat** (while a run streams, the row's old bubble), **Model**,
**Reasoning**, **Tools**, **Session automation**; the last four open pages whose lists are
the desktop menus' own rows (`ModelSelectorList`, `ComposerReasoningRows`,
`ComposerToolPresetRows`, `SessionAutomationRows`) — the hub hosts them, it never redraws
them. ChatInput owns the open state so its one outside-click handler closes the hub with
the other composer menus, and the panel is placed by `lib/composer-panel-placement.ts`
(`COMPOSER_PLUS_MENU_WIDTH`, `composerPanelAnchoring`, `getUpwardMenuMaxHeight` +
`getVisibleTopBoundary`), so it is never under the sidebar and never behind the header.
The row keeps one line at any window width; nothing in it is cut off at a narrow width.

**Send Later** is the hub's row for a prompt that waits (`components/ComposerSendLater.tsx`,
`lib/send-later.ts`). Its page is the quick moments as rows plus a `datetime-local` field for a moment of the
reader's own (a row arms it and closes; typing arms it as it goes, a moment in the past marks its own field and the
send is what refuses it); the page has no heading, no confirm row and no clear row (the pill's × is the one way out
of the wait) — it repeats nothing back. The moment is said
once, above the card as a pill (`.composer-send-later-pill`, on the queue tray's band,
pressing it opens the page again). The pill and the card keep their **plain** edges — the pill's words
say the send is scheduled, and a dashed card made the reader's own prompt read as a draft nobody finished
(`[data-send-later]` marks the armed card as state only and styles nothing). The pill and the row's round
actions are solid plates — the pill on `--bg-selected` (a text-ink mix under the pointer), the actions the
same, and the clear × in the danger tint (`.composer-send-later-action--danger`, the plate
`.scheduled-icon-button--danger` wears) — and only the waiting bubble wears the dashed `--send-later-edge`. An armed moment is read for as long as the draft lives, so it goes stale
while the reader writes: the composer asks `useSendLaterClock` (the pill's own ticking clock,
mounted only while armed) and a moment no longer in the future marks the pill (`[data-past]`),
says the reason on the `+` page, on its own line above the moment's row (`.composer-send-later-past` words led by a
warning glyph) and **disables Send with the reason**
(`chat.sendLaterPast`). The refusal is never silent and never clears the moment: before, the
press dropped the pill, kept the words in the box and scheduled nothing — the report "I set the
time, clicked Send, and nothing happened". Pressing Send hands the words to
`handleSendLater` (`hooks/useAgentSession.ts`), which creates the `Once` scheduled task pointed at this conversation
`([scheduled-tasks](scheduled-tasks.md)) and starts no run. The press keeps the ordinary send's **beats**: the
card folds with the
ordinary send's clear-and-fold, the armed pill folds right behind it on the prepare row's curve, and only when
that fold has played does the prompt pop out into the send-later dock as the waiting row — the send callback
folds the pill and waits `PREPARE_ROW_ANIM_MS` (`components/ComposerPrepareRow.tsx`) before asking `handleSendLater`
for the task (`components/ChatInput.tsx`). So the card folds, the pill folds, the prompt flies, and the Scheduled
mark arrives after the composer is already quiet. The old order — the pill folded only when the scheduler's answer
came back — put the task popping out in front of the closing pill, which is the report "the prompt pops out as a
send later prompt, then the pill collapses". A refusal hands the words back and reopens the pill with them
(`restoreSubmission` → `armSendLaterAt`), so a prompt returned without its pill never sends at once. The transcript gets no bubble of its own: the
conversation shows the prompt as the waiting card (`SendLaterPendingCard`, `pendingSendLaterTasks`), and the
words enter the chat when the run delivers them. The card's row carries three icon actions of the same round
18px shape — `↑` send now, the pencil (the words, pictures and files return to the dock's composer with the moment
armed, and the task is deleted after that), the × cancel — each with its words as `title`/`aria-label` and nothing
painted. **Each row's close is its own**: the pencil and the × fold *that* row, in the slot it
holds, on the tray's curve (`SendLaterDock` in `components/ComposerSendLater.tsx`, the
`.chat-send-later-dock-row-clip` grid track — the outbox tray's per-row rule); with several
prompts waiting, the rows above and below slide on the same curve, never the bottom row's
fold only and never a one-frame vanish that shoves the rows below up the screen
(`components/ChatWindow.send-later-dock-close.test.mjs`). The three are **independent**: a button is inert only while its own request runs, because one shared busy
flag dimmed all three the moment the reader pressed one and the row read as a single control that had frozen. The pencil targets the **dock's** card, never the "Edit from here" row's box: that box rewrites one prompt,
and a scheduled prompt is not that prompt. The card is replaced by that ordinary prompt **in the frame the
delivery arrives in** (`runDeliveries` → `sendLaterDeliveredTaskIds`, and a re-read of the list when the conversation
starts a run it did not type), never a task-list round trip later: a waiting
card that outlives its own prompt shows the reader their words twice, the dashed box under the bubble that already
carries them. Arrival is the task's **whole run history** (`deliveredSessionIds`), never its newest record, so a
`skipped` slot or a failed re-run that lands after the delivery never raises the dashed box again over a prompt
the conversation has. Every composer of the conversation offers it — the dock's
and the "Edit from here" row's — in any session state, because the moment is what is scheduled, never the
conversation's state. **The row's card is the exception, and the exception is that it is a rewrite:**
scheduling from it moves the conversation's branch to the edited prompt at the moment of the schedule, exactly
as an immediate send from that row does, so the edited prompt's reply leaves the conversation and the dashed
waiting bubble sits in its place. The branch is not left to the run — pi keeps the leaf in memory, so hours
later the conversation opens at its newest entry — the task carries the entry as `targetLeafId` and the run's
seam re-applies it (`branchTargetedSession`, `lib/scheduled-tasks/runner.ts`) before the prompt; a branch the
run cannot move ends the run with the prompt unsent. Because that step is a `navigate_tree`, the row's schedule
needs an idle conversation and names the reason (`chat.sendLaterEditBusy`) rather than scheduling a prompt that
would land on the old branch — the report "Send Later did not replace the prompt I edited, it printed under its
reply". **Add files** opens the composer's hidden picker, and the pair it feeds (the image strip and
the file chips, `components/ComposerAttachments.tsx`) is the same pair the Scheduled task editor's prompt box
uses: one pipeline, three boxes.

The old desktop cluster is gone with its markup and CSS: `.chat-composer-controls`,
`.composer-controls-strip`, `modelControl`, the icon-only `ModelSelector` toolbar variant
in the composer, the reasoning/tool/automation dropdowns and their `usePopTransition`
pairs. The composer's chat-access rows (the chat-only workspace's block) ride the hub's
Reasoning page, and keep the parent's confirm flow through `onToggleChatUnlocked`.

The row's shape is the **stylesheet's**, not the JSX's: an inline `display: flex` beats the
sheet, and a card that stacks in CSS then never stacks. So the editor carries no inline
`display` / `flex-direction` / `align-items`, and the text area carries no inline `flex` (a `1 1
auto` written inline beats the stacked rule's `0 0 100%` basis and the text stays on the
controls' line). The quote box's column is the base rule (`.chat-composer-editor`:
`flex-direction: column`, `align-items: stretch`, its textarea `flex: none` — in a column
`flex: 1` is a zero basis and clips the auto-grow height to `minHeight`, which is the regression
`components/MobilePwaLayout.test.mjs` pins), the row and the stacked shape are
`[data-inline]` / `[data-stacked]`. Only the height the autosize grew, and the card's cap, stay
inline on the text area.

The card's upper-right corner carries one affordance: expand (`components/ComposerExpandIcon.tsx`,
`.chat-composer-expand`). Two rules fix its position, and they are asserted in
`components/ChatInput.composer-expand.test.mjs`: the mark sits **on Send's vertical line** (Send is
a disc of `--composer-send-size` inside the card's 8px inset — the editor carries no right padding,
so the 26px plate centres its glyph from `calc(var(--composer-send-size) / 2 - 5px)`; with the
phone's 44px disc the 36px plate ends at `size/2 - 10px` = 12px), and it keeps the **same distance
to the card's top edge as to its right edge** — the one number written twice, so the mark reads as
a corner of the card rather than a control pinned to the row. **It is the card's only corner
mark**: the corner is the editor's glyph on Send's column, the card's bottom-right arc is Send's,
and a running session's side chat stays a row of the `+`'s hub
(`components/ChatInput.composer-expand.test.mjs` pins its absence). Its **expand** mark runs the
**bottom-left → top-right** diagonal (左下斜向右上): the mark lives in the card's upper-right corner,
and a corner glyph reads along the diagonal that starts at the corner it sits in, so the pair is
the mirror of the old top-left/bottom-right one. The **collapse** mark is the same inward fold
mirrored onto that diagonal, so the two states stay one shape turning around its centre. A tap
turns the card into a tall editor for a long prompt —
`is-expanded` on the card, and `app/native-theme.css` owns the height, out-inlining the
textarea's own `min-height: 24px / max-height: 200px` box, which the composer sets inline.
**On a pointer's device the opened editor is 60% of the window** (`@media (pointer: fine)`): the
field takes `max(160px, calc(60dvh - var(--composer-expanded-chrome)))` written three times —
`height` = `min-height` = `max-height` — so the prompt's length never resizes a box the reader
chose, and the CARD lands on exactly 60dvh, because `--composer-expanded-chrome` is the card's
own arithmetic (hairline ×2, inset ×2, the field's 6px above the control row, the editor's 8px
row gap, Send's `--control-h-lg` as that row's height). Writing the same number three times is
also what makes the fold land: the composer measures the card's target with the box released, so
the animation runs to 60% and stops, instead of jumping when the hand-written height is handed
back. It is a device tier, not a width tier — a desktop window dragged narrow keeps the same
editor.
With the phone's keyboard up the editor is measured against `--app-viewport-height`, so a tall
prompt is typed in the room above the keyboard and never under it — and it is **floored at 224px**
(`clamp(224px, 0.52 * viewport, 0.72 * viewport)`): the collapsed card's text box is 200px, and
the old `0.4 / 0.62` of a keyboard-shrunk viewport was *shorter* than that, so the card "changed
back" the moment the keyboard arrived (the phone's report). `clamp` (not a bare `min-height`)
keeps the floor under the ceiling on a short shell, where CSS would apply min after max and the
card would stand over the keyboard. The same mark turned 180°
is the way back, and Escape in the field is the keyboard's way back — only while nothing is
streaming, so a running agent keeps its Stop. The corner arrives with the **second line** (`COMPOSER_CORNER_MIN_LINES = 1`, exported from
`components/ChatInput.tsx`; the ask: once the prompt is more than one line the expansion button
shows up — a prompt that has already taken a second line is a prompt that wants the taller editor,
and only a single line is a resting card with no mark above it) — typed or wrapped — and leaves with
it, on the same threshold that opened it (`wasCornerRef` folds a card the corner had opened).
**On a mobile device the threshold is the line past two** (`COMPOSER_CORNER_MIN_LINES_MOBILE = 2`,
asked through the one exported `composerCornerMinLines(isMobile || coarsePointer)` — the composer's
own mobile test, a phone or any touch device, never a desktop window dragged to the same width):
a phone's card is a third of the width, so an ordinary sentence wraps past the desktop threshold
and the corner rose over a prompt that had not asked for the tall editor (the phone's report: the
expand button shows up over text that reads as a resting card).
The count comes from `measureComposerTextLines` with the box released, and it subtracts the
element's own computed vertical padding from the measured `scrollHeight` before dividing by the
line box — exactly, not by an allowance, so no padding rule can raise the corner. The division
rounds **up**, less a quarter of the line box (`MEASURED_LINE_TOLERANCE`): a prompt that no longer
fits on one line is a two-line prompt, and `Math.round` called 1.1 lines "one" — the second line
was already there, clipped by the box's own pinned height, and the corner stayed away (the report:
"not enough space for one line … it didn't show up"). A one-line box is 24px over a 21.7px line box
at the composer's own size, and that is what the tolerance absorbs.

**The width the count is taken at is measured, never calculated.** `app/native-theme.css` used to
own the arithmetic (`--composer-text-row-width`: the card less two discs and two gaps) and the count
trusted it; the row's real cluster is the `+`, the model / reasoning / preset chips, the side chat
and Send, so the box was ~200px wider than the one the prompt is typed in and a visibly wrapped
paragraph counted as one line. Nor is the textarea's own live width the answer in the wider shapes:
it is a flex item with an `auto` basis (~529px over a placeholder, ~730px over a long prompt). So
`components/ChatInput.tsx` records the text's box **while the card shows its one row** and hands
that number to the module, which pins it while it reads the height (with `flex`, `margin`, `order`
and `box-sizing` neutralised, so the pinned width is the used width) — because the stacked card
gives the text the whole width, and a count taken there drops to one line, un-stacks the card,
wraps again, and loops. In the one-row shape the module is asked with no width and the element's own
box answers. A `ResizeObserver` on the card marks the recorded width stale when the card's width
really moves, and the next count goes to the box the text has now: that is why a window drag from a
900px window (stacked, corner) to a 1440px one un-stacks the card and takes the corner away, and
back to 900 raises both again, with no memory of the old card. The flag is set by a width change and
consumed by one measure, so the layout cannot loop on it. A raw round
counted a one-line prompt as two (the corner's own reserved `padding-top` rode on the height),
so the corner rose over a resting card and stayed after the card was folded (the reports:
"there's only one line, the expansion icon should disappear"; "when I click the collapse icon,
the expansion icon should disappear if there's only one line"). Folding the card re-measures on
the resting box, and `cornerVisible` is `expanded || textLines > cornerMinLines` (the device's
threshold), so a
short prompt leaves the corner out.
The corner is not drawn where there is no room
to grow: the quote composer's card and a docked side chat get none. The choice is remembered
per device (`APP_PREF_KEYS.composerExpanded`) because it is a way of writing, not a per-session
fact, and the room the glyph takes out of the text is a rule: the corner lives in the card's
upper-right **on the text's first line**, and only that line stops short of it — the field's
`padding-right` (34px, and 40px in the stacked shape; 40px and 46px for a finger, whose plate is
36px). `text-indent` cannot express it: the glyph is on the field's right, and an indent only
ever steps text right. Two shapes were tried and reported against: a
`padding-left` of 34px (44px under a finger) moved the whole prompt far from the `+` and opened
a second, ragged left column, and a `padding-top` of 26px pushed the text under the glyph and
left a band of card that clicked into nothing — *"I should be able to type in the red frame
area"*. A band above the box is not typeable, so the box is the editor from its first pixel and
the corner shares the first line's row. Collapsing runs the composer's autosize again with the
box released: measured inside the tall editor `scrollHeight` reports the editor's height, and a
folded card would keep the 340px it had grown.

**The card's height is the animation.** Both moves — one line to two (`data-stacked`) and the
corner's tall editor (`is-expanded`) — are a band of card appearing under the text, and the card's
height is its content's height, so `components/ChatInput.tsx` animates it by hand in one
`useLayoutEffect` keyed to `[stacked, expanded]`: put the text at the height it is about to take,
measure the card with the box open, pin the height it **stood at**, flush, write the target, and
hand the box back on the card's own `height` transition (`overflow: hidden` for the duration, so
the taller content stays inside the card's surface; `overflow: visible` comes back for the `+`'s
menu). The starting height cannot be read from `offsetHeight` inside that effect: a layout effect
runs *after* the DOM carries the new shape, so it returns the target, `from === to`, and the
animation silently disappears — which is exactly why one line to two landed as a jump. The number
lives in `cardHeightRef`, refreshed by a `ResizeObserver` on the card (mid-animation frames
included) and set to the target when the animation is written. The card's own CSS transition for
`height` is `--dur-fold` / `--ease-fold` (240 ms, the sidebar fold's pair): at `--dur-base` the
band lands before the eye catches the move, which is the "clunky" report. The text's box
transitions `height`, `padding-right` and `margin` on the same sheet, and the corner plate grows
in (`composer-corner-in`) because it is mounted, not moved. Reduced motion gets the jumps back.
`e2e/composer-expand.mjs` measures the plate
(36px for a finger, 26px for a pointer), the gutter, the keyboard's room, a long prompt's
scroll and the fold; `components/ChatInput.composer-expand.test.mjs` pins the markup, the two
states and the preference.

**The prompt's scrollbar is the file list's scrollbar.** A long draft scrolls inside the card, and
the sheet's permanent bar painted a strip of ink down the composer's right edge beside the `+` and
Send. `.chat-input-textarea` is a member of the sheet's one `:is()` overlay group
(`.file-tree-scroll`'s group in `app/native-theme.css`): no bar at rest, the thumb in the panel's
border ink only while the box moves, gone 800ms after the last scroll. The composer takes the box's
own handler — `onScroll={handlePromptScroll}` from
`useOverlayScrollbarScroll<HTMLTextAreaElement>({ userScrollOnly: true })` — because the prompt
scrolls *itself* when the app repaints the caret or the autosize grows the field past its
`min(40vh, 320px)` cap, and that is not the reader moving it. The rule and its reasoning are the
conversation's: see the scrollbar bullet in [sessions](sessions.md).

The hub's rows print their names and the value each control is at (the model's name,
the reasoning level, the preset's label), so nothing is a bare glyph any more; the
`+`'s own `title`/`aria-label` say what it is, and while a compaction runs they name
the run (`"Stop compaction · Compacting (2/3)…"`) for the accessibility tree. The
project and branch chips keep their text in the row under the card: they name which
folder and which branch a session is in, which is identity, not a setting.

The run of glyphs that used to sit in the row — model, reasoning, tool preset, session
automation — is now the hub's list, in that order, on every tier. Its history is the road
here: the 2026-11-25 ask folded the phone's cluster behind a More button (the model joined
the group, More sat behind `+`), and the 2026-12 ask folded the *desktop's* cluster into
the `+` too, so there is one control surface and no tier with a row that runs out of
width. Where the row printed no model name, the value now rides the hub's row, and the
model line under the card (`routedModelHint`) is shown at every tier.

The card has no "clear the composer" button: a textarea is selected and deleted, so a
trash icon asked for a click to do what the keyboard already does, in a row that carries
the controls with no key equivalent. `chat.clearDraft` left the three locales with it and
`onClearDraft` left `ChatInput` / `ChatWindow`. The attachments carry their own remove
controls, each named — `chat.removeAttachment` with the file's name, and `chat.removeImage`
for an image's ×, which was an unlabelled glyph while the clear button stood beside it —
and history-edit mode is left through its own Cancel.

The `/ commands · @ files · # sessions` hint rides the **placeholder's row**: it is the
row's own flex item between the prompt and Send, boxed to the row's first line
(`height: var(--composer-first-line-height)`, `align-items: center`) so its text is centred
on the placeholder's at 12px and at a 24px chat font alike, and it never grows a second line
under the text. It carries the row's gap to the controls (`margin-right: 14px`) — 6px parked
its tail against Send's disc and it read as part of the control. It never takes a click
(`pointer-events: none`), and the gates are unchanged — `!compact && !isNarrow &&
!isStreaming && value.length === 0`, visible on `:focus-within`.

The composer carries **no queue placeholder**: what Enter does in a run is said by the Send
disc's label and by the outbox row above the card, and the long sentence ate the phone's one
row. A streaming composer keeps the prompt's own placeholder; only a run that cannot take a
message says `Agent is running…` (`chat.agentPlaceholder`).

Under a finger (`pointer: coarse`) the row is 44px tall and its two discs ride the bottom
edge, so the text takes `align-self: center`: an empty `Message…` sits on the discs' line,
not ~10px under it. A wrapped prompt is the row's tallest item, so centring is a no-op there
and the discs keep their bottom edge under the last line.

The `+` is a bare glyph: no plate at rest, and no plate while files are attached
(`.chat-composer .composer-plus-button[data-active]` changes the glyph's colour only).
While a compaction runs it is the row's only signal, and the ask was exact: the glyph
keeps its own ink (it is the same control, not a red alarm), the disc is lit the way the
pointer lights it — the hover plate, nothing else — and its **background** fills with red
and drains away on a breath, with a halo (`composer-plus-breathe`, 1.6s,
`app/native-theme.css`). No size, transform or border moves, so the row does not twitch
under a typing finger; reduced motion gets a steady tinted plate.
**Inside the `+`'s menu the Compacting row's own glyph breathes hard**
(`composer-plus-row-icon-breathe`, `data-breathing` on `.composer-plus-row-icon`,
`iconBreathing` in `components/ComposerPlusMenu.tsx`): the menu is where the reader looks
when the compaction is the thing they care about, and a 5px drop-shadow read as a static dot.
The glyph scales to 1.35 on the beat and a wide red disc swells around it (a 7px spread ring,
a 16px bloom, the ink's own glow at the peak) on the same 1.6s rhythm. The ink stays the row's
danger red — never a filled red plate behind a red glyph, which erases it — and the breath is a
`transform` and a `box-shadow` only, so the row's 38px height, the label's baseline and every
neighbouring row never move, and the halo stays inside the panel's clip (7px around a 14px glyph
inside a row with 8px padding and 12px of slack above and below). Reduced motion gets the steady
disc. The text area is stretched (`width: auto`),
never `width: 100%` — a full width and a horizontal margin together push the text 8px past
the card's right edge — and stretched, its margins are the card's insets: `margin: 8px 0
18px calc(var(--composer-send-size) / 2 - 10px)` (the 18px is the room above the control
row, the left margin is the ink alignment below) plus 13px of right padding for the caret.
`e2e/composer-geometry.mjs` measures the hint's centre against the text's first line and
asserts there is no clear button and the text ends inside the card, at every font size and
theme.
The card's two left ends are compared as **ink**, not as boxes. The `+` and Send are discs
with no disc painted (`background: none`), so the only ink in them is the glyph, and the
hint's 23px `padding-right` once left its sentence 13px short of Send's arrow — the
composer read as two left columns and a ragged right edge, typed lines included (the
placeholder and the text share the element, so both move together). The ink is what the eye
compares, so the ink is what is pinned: the `+` stays centered in its touch-sized disc
(`justify-content: center`; a finger aims at the disc, and Send's arrow is centered in its
own) and the **text moves to it** — the textarea's left margin is half the disc less 10px
(8px on the 36px tier, 12px on the touch tier's 44px), which stands the prompt's first
character on the glyph's left edge; `e2e/composer-geometry.mjs` measures it at both tiers.
The hint's `padding-right` is 10px — the disc's own inset — with its box still at
`right: 0`, so the ink moves and the layout does not.
The in-session "Waiting for model…" / "Compacting…" line is the **transcript's** last row
(`components/ChatWindow.tsx`), not part of the composer, and the composer floats over the
scrollport with a 32px fade above its card on top of the card's shadow — so the one sentence
the user is watching arrived painted over. `.chat-scroll-container`'s `padding-bottom` (34px)
is what lifts it clear; being scroll content, it only exists at the tail. The same test that
owns `overflow-anchor: none` pins it (`components/ChatWindow.scroll-anchor.test.mjs`).

The band the composer floats in — `.chat-composer-overlay`, with the live "Edited files" card
(`.chat-live-files`) above it and the composer's own shell (`.chat-input-shell`) — is the
chat column's full width, and both cards are centred, so a wide window has empty margins at
each side of them. Those margins belong to the conversation: a wheel is not a click, and a
pointer out there is the reader asking the chat to move. With the band taking the pointer,
nothing in the app moved at all in a strip as tall as the composer — the wheel found the band,
the band does not scroll, and no ancestor takes the scroll because the band is not scrollable.
So the band itself is `pointer-events: none` and its children take the pointer back; the
full-width rows inside them (`.chat-live-files`, `.chat-input-shell`) do the same, leaving the
centred card, the composer, the rows and the `+`'s menus live. `e2e/composer-wheel-passthrough.mjs`
measures a wheel at each of the four margins at two widths, checks the composer still takes a
click and typing and the live card's header still takes a press (the band is not simply
disabled), and ends with a pass that hands the pointer back to the bands and expects the wheel
to do nothing.

Every card docked above the composer takes its side inset from one token, `--composer-band-inline-padding`
(16px): the Task Progress band, the live "Edited files" band, the chat's "needs the computer" row and
the composer's shell are one column on every viewport. The phone pass used to shrink only the live
card's inset (`16px → 10px` at `max-width: 640px`) and nothing else, which is the report "on the
mobile device, the edited files panel width should be the same as task progress" — the "Edited N files"
card sat wider than the Task Progress card directly above it. A band that wants a different inset moves
the token, never one card's `padding`.

The transcript reads the same token: `CHAT_COLUMN_PADDING` in `components/ChatWindow.tsx` is
`var(--composer-band-inline-padding, 16px)`, never a literal, because the two copies of the "Edited N files"
card live on different containers — the running turn's card is inside `.chat-live-files`, a band inset by the
token, and a finished turn's card is a row of the transcript, inset by the column's padding. A literal in the
column is a second copy of one measurement, and the pair drifting is the report "when the session is completed
the edited files panel is a little to the right; while it is running it is normal": the finished card sat a
band's width wider than the Task Progress card under it while the running card, already inside the inset band,
stood aligned. The cap is the same single source: the Task Progress panel and the message column are both
capped by `--chat-content-max-width`, and `.turn-files-card` insets nothing of its own — it stands on its
container's axis, which is the only axis at which both states of the card are one column. Measured on the
running app with the right panel open and closed, at the 820px cap and under it: the finished card, the Task
Progress card and the composer's card share x and width at every width. `components/ChatWindow.composer-alignment.test.mjs`
pins the token, the cap and the card's own emptiness.

Sharing a width is only half of sharing a centre. The transcript column is padded on the left by the
width the scrollport's bar takes, read at runtime from a zero-content twin (`scrollbarGutter` in
`components/ChatWindow.tsx`), because the track lives on the right and the centred column would
otherwise sit half a bar left of the composer; the cards docked above the composer are padded by that
same number on both edges. The two centres coincide exactly when the measured number IS the bar the
conversation takes — so the probe carries `chat-gutter-probe`, the class that puts it inside the
overlay-scrollbar family in `app/native-theme.css` beside `.chat-scroll-container` (`scrollbar-width: thin`,
7px on a WebKit with no overlay). A bare twin answers the engine's default bar — 15px in the WebKit that
takes the family's 7px, 17px in the Chromium that takes none with `thin` — and pads the column by the
difference: "the chat content is centred a little to the right", on the desktop shell and on a phone,
running and completed alike. The composer's shell names the same token for its gutter (no literal 16px
in `components/ChatInput.tsx`), so all four — the chat content, the "Edited files" card in both its states,
Task Progress and the composer — are one width on one centre from one number. The test pins the probe's
class and every rule of the family that shapes the bar.

A row that appears above the composer card **opens**, and the row that leaves **closes** —
`components/ComposerPrepareRow.tsx` and its keyframes in `app/native-theme.css` (the image
previews, the armed Send Later pill). The composer floats over the transcript and the list ends with
a spacer of the composer's live height pinned to the tail (the ResizeObserver in
`components/ChatWindow.tsx`), so a row mounted in one frame moves the chat body up by the row in one
frame, and a row removed in one frame snaps it back: picking a picture snapped the conversation
upward, dropping the last preview snapped it down. The row is a grid track that travels
`0fr ↔ 1fr` over `--dur-prepare-row` (220ms, `--ease-fold`), the observer sees every frame of the
composer's growth and the spacer follows it, and the transcript moves on the same curve.
`grid-template-rows` is the animated property — the track interpolates natively with no
`interpolate-size` opt-in and no measured pixel height in JS, and an engine that cannot interpolate
it keeps the old instant reveal. The closing half is why the component exists: React removes a node
the frame its condition goes false and `1fr` of an empty box is zero, so the row keeps the content
it held (the last React elements, whose props are an immutable snapshot) mounted for the length of
the close, unmounted by a timer — not `animationend`, which never arrives under
`prefers-reduced-motion: reduce`. The closing row is a ghost: `pointer-events: none` (its × is
wired to an index that no longer exists) and its thumbnails' ink is hidden, because removing an
attachment revokes its blob URL and a revoked preview fades as a broken frame, not a picture. The
item is `min-height: 0` + `overflow: hidden` (that is what lets a 0fr track clip it) and it carries
**no padding of its own** — measured: a padded box cannot shrink below its padding, so a padded item
floors the closing track at 12px, the row stops shrinking ~50ms into its 220ms, and the last 12px
collapses in one step the frame the kept content is unmounted, which is the tail "going down twice".
The previews' × room (it overhangs its thumb by 4px) and the gap to the card are the strip's own
padding and the previews' and the pill's own margins, all **inside** the clip, where they travel with
the track: the closed row is exactly 0 tall and the unmount moves nothing. Measured per frame in
Chromium over the 220ms: +13, +18, +18, +8, +4, +4, +2, +2, +1, +1 …, the row at 0 by ~200ms, and no
step at the unmount — the same front-loaded curve the opening uses, in both directions.

**The spacer is the reason a composer action moves the conversation, and it rides a curve.**
The band's height is written to the spacer at the end of the transcript, so every band change is a
change to the page: Task Progress opening, the "Edited files" card, an armed Send Later moment, a
steer row, a queued prompt, an image preview, a file chip, a pasted paragraph, the card opening into
its tall editor. The reader sits at the tail, so the text they are reading is the thing that
reacts — and the report was that it reacts in **steps**, worst in the longest conversations. Three
things produced the steps, and all three are the shape of the spacer effect in
`components/ChatWindow.tsx`:

- the spacer and `scrollTop = scrollHeight` were written in the same ResizeObserver callback, so the
  `scrollHeight` read followed the style write and **forced a synchronous layout of the whole
  transcript, once per animation frame** of every band change. Frames drop, the band lands before the
  transcript catches up, the view arrives in two moves — and the long session is the slow layout;
- a band row with no fold of its own (the text-file chips were the last one) changes the band in ONE
  frame, so the conversation jumps by the row and jumps back when it goes;
- the ride was decided by a **2px** test recomputed each frame, so one lagging frame put the view a
  few pixels off the tail, the compensation dropped out, and the hook's tail-follow snapped the
  remainder. Follow, drop, snap, repeat: jitter.

The rule is **one number, moved one place**: the spacer's height on a damped curve
(`createComposerSpacerFollow` in `lib/chat-composer-follow.ts`), and the scrollport **not at all**. The
band is anchored to the scrollport's bottom edge, so it grows *upward, over* the transcript; the space
it needs is space the reader was never looking at, so a Task Progress card opening, an image landing,
a queue row arriving, the card turning into its tall editor, or any of them closing leaves every pixel
of the text the reader is reading exactly where it was — at the tail and in history alike.
`container.scrollTop += step.delta` is what this effect shipped with, and at the tail it is
arithmetically the same write as `scrollTop = scrollHeight`: the sentences slid up the screen by the
band's height on the gesture and back down on its reversal ("don't make the conversation content move
up/down"), and they landed a few pixels short whenever a frame was skipped, which put the end of the
conversation under the band ("the bottom of the conversation content would be blocked by the chat
composer and task progress"). The mount is the **only** scrollport write left, where a conversation
opens at its tail and nothing is animating.

The spacer is the band's live height **plus** `CHAT_COMPOSER_SPACER_CLEARANCE_PX` (40px), so the
bottom-most position of the scrollport shows the end of the conversation *above* the band: the band's
box is not all it paints — `.chat-composer-overlay::before` fades 32px of transcript into its top
edge and the card carries a shadow above that — and `.chat-scroll-container`'s `padding-bottom` (34px)
clears one line of prose, not a card. A reader at the tail can scroll down a little bit and read the
last line, which is the room the report asked for; the spacer follows the live band, so the room is
there for a Task Progress card that opened and not a fixed guess. **A shrink of the curve is a
shortening of the document**, and a `scrollTop` past the shorter document's maximum is clamped by the
browser — that clamp is the content sliding down, the reversal half of the same jump. So a band height
below the one painted is held in `deferredShrink` while `shrinkIsSafe` says the viewport cannot take
it, and only the reader's own scroll releases it: the room goes away by their hand, never under them.

Exponential damping and not a keyframed tween because the band retargets continuously (the composer
card animates its own height over `--dur-fold` and the observer reports it every frame): a curve that
resumes from its current value tracks that stream with no jump, absorbs a one-frame presence toggle as
a glide, never overshoots, and the deltas sum to the height it set out to reach. A 40px/frame cap keeps
a stalled clock (a backgrounded tab, a 300ms layout) from buying a 200px jump, and a 2px floor ends the
exponential tail linearly, so a 700px band settles in ~30 frames and not for a second. The measured
height comes off the observer **entry** (`borderBoxSize`, falling back to `contentRect`), never off
`getBoundingClientRect()` in the frame, and the frame loop writes two styles and reads **nothing** —
the one geometry read per band change is `shrinkIsSafe` (and the mount's `isScrollAtTail` on
`CHAT_COMPOSER_FOLLOW_TOLERANCE`, 24px, wider than the reader-facing `CHAT_SCROLL_TAIL_TOLERANCE` of
8px that decides the scroll-to-latest disc). Growing the band leaves the reader that many pixels off
the tail, so the disc appears and its click lands the tail clear of the band: the app never scrolls
them there by itself. The reader's own gesture takes the view back — the `onWheel` / `onTouchStart` /
`onKeyDown` that cancel the prepend anchor clear `composerRidingTailRef` in the same breath. The band's
own height is the transcript's news, so a grown band stops the stream's live following while the reader
sits above the tail, and that is the deal: text that follows the reply is text that moves.
`prefers-reduced-motion: reduce` collapses the curve, and the first measurement of a conversation is
adopted, not animated. Pinned by `lib/chat-composer-follow.test.mjs` (the arithmetic: monotonic, no
overshoot, deltas sum, bounded time, tracked stream, capped stall, reduced motion) and
`components/ChatWindow.composer-follow.test.mjs` (the wiring: entry sizes, **no** `scrollTop +=` anywhere
in `components/ChatWindow.tsx`, the clearance in the spacer's target, the deferred shrink and its
scroll release, no geometry read in the frame, the mount write, the cancel, the cancelled
`requestAnimationFrame`, and the file chips folded in a prepare row like every other band row).

The **queued tray** rides the same curve, and so does the steering queue: `ComposerOutbox` is
wrapped in `ComposerPrepareRow` as `.composer-outbox-prepare` and the steering panel as
`.composer-queue-prepare`, because queueing a prompt, pressing **Send now**, and deleting a row are
exactly the gestures that made the previews snap. Two rules came out of the wrap. The `-12px` that
merges the tray's square edge into the card's top lives on the **row**, not the tray, and only while
the row is open — the tray is inside the clipped item, where a negative margin would floor the
closing track, and an empty row that kept the margin would pull the card up 12px for nothing. (The
**synced-device band docks the same way**: `.composer-outbox-prepare` and `.composer-device-copies-prepare`
share one rule for the inset, the fold-curve transition and the state-gated `-12px` margin-bottom, so an
open copies pill is exactly as tall above the card as an open queued pill at every viewport; earlier
per-band patches (a phone-only `margin-inline: 0`, box-sizing, padding-block, row min-height) left it 12px
taller — its full 16px padding-bottom showed above the card — and on a phone 18px wider, its side borders
on the card's own arcs. The copies band carries the overlap, so the seam carries **no** `margin-top` of
its own: the join is `.composer-device-copies-prepare.is-open + .composer-outbox-prepare .composer-outbox`
removing the tray's top border, radius and top padding, gated by the same `is-open` / `is-closing` states
as the card-side dock — both prepare rows stay mounted at `0fr`
while closed, and an unguarded top `-12px` pulled a closed tray, and the composer card with it, 12px
up the band: the Task Progress card, the Send Later dock and the live "Edited files" card sat under
the composer's top edge (measured: the card's top 12px above the input shell at rest, -24px mid-fold);
a second `-12px` on top of the copies dock doubles the seam to 24px and draws the tray's side borders up
inside the copies box's padding band.) And a tray
that **stays** open animates its own rows: each row is wrapped in `.composer-outbox-row-clip` (200ms,
`--ease-fold`), so deleting one of three queued prompts folds that row and leaves the tray, while a
row joining an open tray fades in (`composer-outbox-row-in`, as does a steering row) — **only** a row
that joins a settled band, via `is-joining` taken at the row's mount (`useComposerBandSettled` in
`components/ChatInput.tsx`, consumed by `QueuedMessageRow` and the `OutboxRow` of `ComposerOutbox.tsx`).
A row that mounts **with** the opening band rides the band's curve and takes no animation of its own:
the band's 220ms fade times the row's 200ms fade, plus the row's `translateY`, is the "2 phase" jitter
the steer panel showed when `Send now` opened it. The gate cannot be a CSS rule toggled with the band:
applying the `animation` property to an existing node starts it that frame, so the class must land
with the row's mount and stay for its life. Pinned by `e2e/composer-queue-open.mjs`.

The second half of the report was that the panel's appearance is jittery **in the page** while the
tray's is smooth, and that it is a loading issue, not a pure animation one. It is: the hand-off
lands in **two commits** (pi's `queue_update` grows the steering panel first, the wrapper's snapshot
folds the tray ~40ms later), and the panel box is stacked in flow **above** the tray, so its edges
rode three clocks at once — measured by `e2e/composer-queue-motion.mjs`: rise at 18px/frame, then a
**sink** at 13px/frame as the tray folded under it, then a **12px one-frame step** the frame the
closing ghost unmounts (the state-gated `-12px` dock margin flips off). The fix is the Task Progress
decoupling applied here: **one band moves per moment**. The steering panel opens only after the tray
fold settles (`COMPOSER_TRAY_FOLD_MS` = 320ms: clip 200 + band 220 + ghost 260 + commit lag, and
gated when the tray is open at the steering commit — the hand-off order — as well as when it is
already folding); the `-12px` margin flips on a `margin-bottom` transition over the band's own
curve, never as a step. Reduced motion opens at once. Pinned by `e2e/composer-queue-motion.mjs`
(frame-sampled box trajectories: no >24px one-frame step, no rise-then-sink reversal — a
single-source rise peaks near 21px/frame) and the hand-off cases of
`components/ChatInput.queue-band-animation.test.mjs`. The closing row
is a ghost like the closing previews: `aria-hidden`, `pointer-events: none`, and **no controls** — a
second "Send now" / "edit" / "delete" with the same accessible name would answer a click whose row
the server already claimed, and would double every role query in `e2e/composer-outbox.mjs`, which is
the browser check for this tray.

The row under the card (`.composer-context-row`) is the composer's second line on every
tier: the project a new session picks, the branch of it, and the model a routed request
went to. Its left padding is `--composer-ink-inset` (`app/native-theme.css`, declared on
`.chat-input-shell`, the row's and the card's shared parent): the chips stand on the `+`
glyph's left edge — the ink the prompt's first character is pinned to — not on the card's
border, and the finger's 44px tier moves the column out with the disc. It never carries a session control — those are the `+`'s menu — and it hides
while a run or a compaction is on (`pickersIdle`), because there is nothing to pick. Its
menus open upward from the row and are capped to the space between it and the header (#63).
The row's old grid (`.chat-composer-controls` as `auto minmax(0, 1fr)`, `order`, the phone's
absolutely positioned More popover) left with the cluster; the squeeze it existed for is
gone, since the card's row now holds two discs and the prompt, which is the filler.

The model trigger's cap must be a shrink, not only a ceiling: the toolbar variant
uses `max-width: min(220px, 100%)`. A bare `220px` left a 220px box past the
shrunken 207px root and onto the ring. The label span (`flex: 1`, `minWidth: 0`,
ellipsis) is the part that gives way; in the composer it is not rendered at all
(`iconOnly` swaps the cap for a 32px square with `maxWidth: "none"`), so the cap
rule belongs to a labelled toolbar chip. The ring and the More button keep
`flexShrink: 0`. Pinned by `components/ChatInput.composer-row.test.mjs`. Verify
on a real session with a long model id and a live context ring, at 320–640px and
at desktop widths with the workspace panel open, in Chromium and WebKit.

The strip is one run of 32px glyphs with 1px between them: the icon-only model control
sizes to its glyph (`ModelSelector`'s root takes `width: undefined` and `flex: 0 0 auto`
when `iconOnly` — the labelled chip's `width: 100%` is the strip's own width in there, and
it put a 22px gap after the model glyph), and the control that closes the strip keeps its
36px box (`.composer-controls-close { flex-shrink: 0 }`; it was squeezed to 15px once the
strip grew). Measured in Chromium and WebKit at 390px.

The strip appears and disappears; it does not blink into the row. A closed phone row keeps
it mounted and flips its `display`, and CSS animates that flip
(`.composer-controls-strip[data-strip-open]` in `app/native-theme.css`; the attribute ships
only in the narrow tier, so the desktop's inline row never moves). `display` is a discrete
property, so the exit needs `transition-behavior: allow-discrete` — as its **own**
declaration, because inside the `transition` shorthand an older engine drops the whole
transition — and the entry needs `@starting-style`, because a browser skips the transition
on the first style update after `display: none` (Firefox parses allow-discrete without
transitioning `display`, bug 1882408: there the strip fades in and closes at once). The
strip fades and scales from `left bottom`, the More button's edge it is anchored to, over
`--dur-base`; the closed state sets `pointer-events: none` because the fading strip keeps
its box, and reduced motion drops the travel and shortens the fade. Pinned by
`components/ChatInput.composer-row.test.mjs`.

### Composer menus land in the conversation column, never under the sidebar

The Reasoning, Config (tool preset) and session-automation menus hang above their 32px
button. Two independent mechanisms made all three unreadable, photographed side by side
with a wide sidebar:

- **Collapse.** An `position: absolute` box with `right: 0` and only a `minWidth` is
  shrink-to-fit against its containing block, and the containing block is the button's own
  `position: relative` wrapper — 32px. So the used width collapsed to the minimum and every
  row wider than that was cut by the menu's own `overflow: hidden`: the Config menu opened
  as "n defaultTools" and the Reasoning menu centred its rows with the star sitting behind
  the text instead of at the panel's right edge.
- **The sidebar's column.** The menus sat at `zIndex: 100` inside `.app-main-column`, which
  is `overflow: hidden`, while the sidebar is a sibling at `zIndex: 200`. Anything of a menu
  that reached the sidebar's column was clipped at the column's left edge and painted over by
  the sidebar. The Config menu made it worse by clamping itself to the *window* (`Math.max(16, …)`),
  and 16px from the window's left edge is inside the sidebar.

The rule: **a composer menu takes an explicit width and is placed inside the box the page can
show** — the visual viewport intersected with every ancestor that clips horizontally (the
conversation column is the clipper that decides the left edge), each edge kept 16px clear for
the shadow. A desktop menu still hangs left from the button, a phone from its left edge, and a
menu is never wider than the box. Vertically the same rule runs the other way, in the same
module (`getVisibleTopBoundary`, `getTopbarBoundary`, `getUpwardMenuMaxHeight`, #63): an upward
menu is capped to the space between its anchor and the boundary above it — the top of every
ancestor that clips vertically, and the app topbar's bottom edge, which is a sibling of the chat
column and is drawn above it. The side is measured, not assumed: the composer of a prompt's own
row ("Edit from here") sits wherever that prompt is in the list, so for a prompt at the top the
room above is a sliver and the hub opens as an unreachable strip. The composer's `+` panel
measures both sides (`getVisibleBottomBoundary`, `getDownwardMenuMaxHeight`) and
`chooseMenuVerticalPlacement()` hangs the panel **below** the `+` when the panel cannot fit above
and the side below has more room (`composerMenuPanelCapPx` is the panel's own cap as a number);
the dock and the phone have nothing under the card, so they never flip. The choice is live: the
panel re-measures on scroll, so the same row's panel flips back up as the reader scrolls the row
toward the middle of the list.
All of it lives in `lib/composer-panel-placement.ts` (`composerPanelBounds`,
`placeComposerPanel`, `composerPanelAnchoring` — null when nothing can be measured, so a
server render keeps the plain `right: 0` / `left: 0`), and the menus pass their width
constant (`COMPOSER_RUN_MENU_WIDTH` / `COMPOSER_TOOL_MENU_WIDTH` / `COMPOSER_AUTOMATION_MENU_WIDTH`
/ the project chip's `PROJECT_MENU_WIDTH`).
The z-indexes stayed as they are: a menu clamped to the column cannot reach the sidebar, so
there is no layer war to win.

The composer's project chip (`components/ComposerProjectChip.tsx`) is where the vertical half
bites: its list is the composer's longest (every recent project, and on a phone one 44px row per
project) and it was capped by nothing but its own `min(60vh, 420px)`. On a phone in Safari the
two viewports disagree — `60vh` reads the layout viewport (the whole page, 956px), while the app
sizes its shell to the visual viewport the browser's bars shrink — so the cap was taller than
the space above the chip and the list grew up into the header, which painted over the filter box
and the current project. The panel is now capped by the measured space, floors at the composer's
120px, and scrolls internally. `e2e/project-chip-menu.mjs` mounts the real chip in the app's
chrome with that split reproduced (a tall page, a short shell) and asks every row whether it is
painted below the header and inside the window; `?broken=1` serves the pre-fix panel and measures
the covered row, so the check keeps its teeth.

`lib/composer-panel-placement.test.mjs` pins the collapse, the sidebar as the limit, the
narrow-column cap, the phone's gutter and the wiring; the geometry was measured in a browser
with the sidebar dragged to 480px at 1000px, 900px and 430px (viewport, panel, and every row's
box inside it).

## The Task Progress card belongs to a started conversation

The Task Progress card (`components/TaskProgressPanel.tsx`) shows the plan behind the `update_plan`
tool that `lib/task-tracker/extension.ts` registers, in the composer's band
(`.chat-task-tracker-band`). Two rules, and the code used to do the opposite of both. It is a
fixture of a **started** conversation: the first prompt puts it on screen and it never leaves —
not when a turn settles, not when the plan is gone — while a composer that has never sent a prompt
shows no card, because there is no work to track. The plan lifecycle is **model-owned**: the host supplies policy only. `before_agent_start`
puts the `TASK_TRACKER_GUIDANCE` section in the system prompt and resets display bookkeeping
and nothing else — it never creates a starter from the prompt, never replaces a plan, never
advances a task. The model calls `update_plan` to create or replace a plan and `advance_task`
to complete one; a simple request leaves the panel empty on purpose, and a restored model-authored
plan stays visible untouched until the model updates or clears it. The shape this replaced is the
documented history, not the contract: the host used to derive a one-task starter from every
submitted prompt, and because `before_agent_start` also fires for a `triggerTurn` custom message
(a subagent's report, a background task's completion wake) with **no prompt at all**, the empty
placeholder ("New task / Complete the requested task") stamped `updatedAt` with *now* and outlived
the real plan in every merge (`freshestTaskPlan` prefers the newest entry) — the report that the
card "suddenly changes the task progress panel from 6 Steps to only one step" mid-run. A run the
machinery starts, a coordinator prompt (`isSupervisorContinuationPrompt` in `lib/agent-supervisor.ts`
is the one predicate over the "Pi Supervisor" prefix, now consumed by the wrapper's run-starter gate
in `lib/rpc-manager.ts`), and a blank send therefore change nothing: the host touches no plan at any
prompt. Pinned by the model-ownership cases in `lib/task-tracker/extension.test.mjs` ("a new request
never creates or replaces a task plan on the host", "a multi-step request stays unplanned until the
model explicitly calls update_plan", "no agent stop reason creates or completes task steps").

The plan's **content** is model-driven, and that is right; its **position** is not something the host
may invent, because the measured reality of this app's own sessions is that a run calls no plan tool
at all. A 12-minute run through steps 2, 3 and 4 published exactly one plan — the starter plan, row 1
in progress — and then the auto-complete at a successful stop jumped every row to a check at once: the
report "the task progress panel will not update". The first answer to that was to **guess** the row
from elapsed turns, and that produced the second report, measured on the 10-step session `01a25f22`
(225 assistant turns, one `update_plan`, one `advance_task`): a breathing dot parked on the final row
with rows 2 to 9 hollow, in the reader's words "it just skips 2-9 and jumps from the 1st step to the
10th". A dot sitting downstream of unchecked rows is read as "those rows are finished", and that is
exactly what the host cannot know — the same reason its hollow variant drew "what does a blue hollow
dot stand for?". Two rules, in `lib/task-tracker/plan.ts`:

- **The dot is the row the plan states** (`taskPlanActiveIndex`): the task the agent marked
  `in_progress`, failing that the row after the last completed one. Nothing moves it on the host's
  clock, and no positional field rides the plan at all — `focus` is gone from the model, the wire, and
  the card, and the card's dot is one solid breathing disc on exactly one row.
- **A plan the run left behind is the current step's two numbers.** From `PLAN_STALE_TURNS` turns
  without a plan call the extension republishes the plan to the widget with a display-only
  `stale: { turns, asks }` (`TaskPlanStaleness`), and the active row paints `.task-progress-item-stale`
  at the end of its own words: `39` on a disc that breathes on the card's 1.6s running beat, then
  `🗣️ 3` — the times the run was told to move it. The sentence the card used to paint above the rows
  ("The plan has not moved for 45 turns — the run has been asked 3 times to move it. The checks and
  the count are the run's own…") is **not painted**: it is the badge's `title` and accessible name,
  one hover away. The reader's report was that the strip's thirty words hid the two numbers inside
  them, and a paragraph above the rows described a step it was not attached to. The badge is the
  card's neutral ink (never the stall's danger stripe — late bookkeeping is not a broken run), the
  disc grows into a pill for a three-digit count, and only the row the dot marks carries it: a count
  pinned to a step the run is not on is the positional guess the dot's rule buried. `stale` is never
  appended as a session entry (the durable log is what the agent stated — that session carried 16
  plan entries for two plan calls), `createTaskPlan` drops it under the threshold and on junk input,
  it marks no task and touches the header's fraction nowhere, it counts up beat by beat, and it
  leaves the moment the run moves its plan.
- `taskPlanNudgeText` asks the run to move its own plan on a **widening ladder** (`planNudgeDue`:
  turns 6, 18, 36, 60, 90 — `PLAN_NUDGE_TURNS * n(n+1)/2`), at most `PLAN_NUDGE_BUDGET` times a run.
  The old beat (every 6th turn, three asks) spent the whole budget inside the first 18 turns of that
  225-turn run, so nothing asked about the panel for the remaining hour. It is a `context` transform,
  never a transcript write: a run that answers with `advance_task` never sees it again, and a
  reader's transcript
  gains no note about the card. The nudge is the truth; the badge is what the reader sees while the
  run ignores it.
- The card shows the fresher of the live widget and the persisted tool result by `updatedAt`
  (`freshestTaskPlan`). Presence is not freshness: the widget published at `before_agent_start` is
  the oldest view of the plan there is, so preferring it merely because it exists is the card frozen
  on step 1 while the session is three steps in.

- `update_plan`'s `tasks` argument is a **union**: the array of task objects, **or** a string
  holding that array as JSON (`parseTaskPlanTasks` in `lib/task-tracker/plan.ts` is the one reader —
  it also accepts the whole `{ tasks: [...] }` object serialized, a fenced JSON block, a string
  encoded twice, and a single task object). The string branch is not a convenience. A client that
  serializes a list argument into text reaches pi as one string, and pi-schema's coercion
  (`validateToolArguments` → `parse()` with `{ coerce: true }`, the TypeBox `Value.Convert` rule
  "a single value becomes a one-item array") turns it into `["[{\"id\":\"1\",…}]"]`. An array-only
  schema then reads row 0 as a string and rejects **every** call as
  `tasks.0: expected object, got string`: the reported session lost four plan calls in a row and
  the card kept the starter plan for the rest of the run, because a run cannot revise a plan whose
  tool refuses to be called. The array stays the first branch of the union, so a real array never
  travels the string path, and `createTaskPlan` keeps its own rules for what a row is — a
  non-object row is refused in the plan's words ("Every task needs a non-empty id and title."), not
  as a `TypeError` from `.trim`. Pinned by the two `lib/task-tracker/extension.test.mjs` cases that
  compile the tool's real schema through `@earendil-works/pi-schema` (the same call pi makes) and
  by the shape sweep in `lib/task-tracker/plan.test.mjs`.

The old rule mounted the card only while a plan, a delegated agent, a live activity phase or a
stall existed. A model that skipped `update_plan` therefore left the card without content. The
gate is now `ChatWindow`'s
`showTaskProgress = hasTaskTrackerContent || (planToolAvailable && !isEmptyNew)`; the card never
unmounts itself on an empty plan and keeps the folded empty state as a defensive fallback for
sessions that do not load the task-tracker extension.

Three rules keep that empty card cheap and its editor honest:

- **The card is open whenever it is opened, and its first paint carries that open.**
  The rule is a pure module, `lib/task-tracker/fold.ts`: a card starts **open**, a run the card
  sees **start** opens it (and re-opens one the reader had folded), a plan the agent **empties**
  folds it, and every other beat leaves the reader's own fold standing (so a reader who folded a
  card full of rows is never re-opened under — the plan has content the whole time). The card is
  keyed on the session **and mounts while that session's messages load**, so a **session switch**
  is a fresh mount and the conversation's replayed plan arriving on the beat after. Both halves of
  the open matter: the rule's birth state is open **and** `useState` starts from that birth state.
  Opened a beat late — the earlier `useState(false)` with the effect writing the open once the plan
  landed — the card **expands** a block of rows above the composer after the conversation has
  already rendered, which is the report "when I switch to a session, the task progress panel should
  already be open, right now it starts expanding after the session opens". A track mounted at `1fr`
  has no starting value to move from, so the plan that arrives on the next beat paints its rows and
  moves nothing. (The mirror report, "don't expand the task progress by default", is the standing
  half of the rule: nothing re-opens a card the reader folded, and `ChatWindow` hands the card
  `runActive={sessionBusy}` — the conversation's own run — as the one signal that may.) The reader's
  own gestures are that rule's fourth case, and they are written into the rule's **state** —
  `setFold`/`toggleFold` record into `foldRef` and then set `expanded`. A fold set on the state
  alone leaves `foldRef.expanded` on the fold the reader left, and the next beat of the effect (the
  `editing` beat that opening the plan editor is) writes that stale value back over the gesture: the
  edit glyph on a folded band opened nothing, and Cancel folded the card to a bare band instead of
  leaving the expanded rows the draft had replaced. So Edit from a folded band opens the draft, and
  Cancel (and Save) leave the card **expanded over its rows**.
- **Every verb is in the header band, never in the body.** The edit glyph — a sheet with a pen over
  its corner, `aria-label="Edit plan"` — is the card's one way into a plan in every state, the
  empty one included: with a plan it edits
  that plan, with none it opens the same one-row draft the body used to carry an "Add tasks"
  button for. That button is gone — the body is words only. Opening the editor also opens the
  fold, because a draft behind a closed band is a draft nobody sees. The card shipped with a bare
  diagonal there: at 13px one lone stroke reads as a mark, not as a verb, and the sheet is what
  says the verb targets the plan (and keeps the control distinct from the card's own checked
  square). The pen is a **ghost** of the band, sharing `.task-progress-collapse`'s rule: no plate
  at rest, one only under the
  pointer, because the card's one committed plate belongs to the draft's `Save plan`.
- **The rows and the draft are one animated pair, never two boxes that trade places.** The editor
  is a second `.task-progress-body` (`0fr → 1fr`, clipped, `inert` when closed) and the two tracks
  share **one grid cell** (`.task-progress-swap`), so the card is as tall as the taller track and a
  swap is a cross-fade of two heights: the rows are mounted in **every** state (closed and `inert`
  under a draft), and the draft leaves the tree only after the fold's 220ms (`FOLD_MS`; `0` under
  `prefers-reduced-motion`, where a delay is a stall, not motion). Folding the card **mid-edit**
  closes the fields without removing them, so an unfold reopens the draft the reader was typing;
  only the end of the edit arms the unmount. `{expanded && editing && …}`
  unmounted the fields on a fold, and Cancel closed the panel and reopened it — both are one move
  now. A track mounted at `1fr` has no starting value to animate from, so the fields mount closed
  and open on the next frame, and the draft's model is restored when its fields are gone, never
  mid-collapse.
- **The band's fraction is on the left, in every state.** `{progress ? … : "0/0"}` sits in
  `.task-progress-heading-main` right after the words (the meter flexes into the room the title
  leaves); the empty state's words belong to the body. A `No plan` label at the far right made the
  card's one number vanish exactly when the card had nothing else to show.

- **A row's state is its mark, never a word beside it.** The painted `Completed`, `In progress`,
  `Upcoming`, `Running` and `Blocked` are gone: the check, the dot, the ring and the bang say it, and
  a row that reads `Create task plan  Completed` under a green check says it twice. The words stay as
  the mark's `aria-label` and `title`, where "Completed" carries meaning a glyph cannot. The active
  task's mark is a **breathing dot** (`.task-progress-mark.is-dot`), and a live delegated agent's dot
  breathes with it on the app's one running beat (1.6s, the rhythm of the task chip, the sidebar's
  running badge and the composer's `+` disc), damped to a static dot under `prefers-reduced-motion`.
  The card has **no `CURRENT` line and no live-activity list**: the breathing row *is* the current
  task, and the running tool with its live output is the conversation's own status line under the
  composer (`phaseLabel(agentPhase, …)` in `components/ChatWindow.tsx`), which is where that phase
  stream belongs. So the card takes no `activity` prop and `hasTaskTrackerContent` no longer reads
  `agentPhase` — a card whose only content was a restated status line is a card that shows nothing.

In the editor, every box is a `.task-progress-field`: a glyph in front of the words (the plan's
list, a task's checks, the detail's lines) inside the 30px well, with the input transparent and
the focus ring on the box (`:focus-within`) so it rings glyph and words as one field. The row's
remove plate is a 30px square — the height of the box it deletes, and square because width equals
height — and red at **30% of `var(--danger)`** (70% shallower than the filled destructive plate,
the same red for the cross, deepened to 45% on the pointer), so a row is marked destructive
without a saturated block punching through the card.

The card opens and folds (the `.task-progress-collapse` chevron toggles the rows body's `is-open`,
and the 220ms `grid-template-rows: 0fr → 1fr` transition is the whole motion). The card is capped at
`--task-progress-card-max-height` (50dvh) — a 30-task plan must not grow past the conversation — and
the grid track interpolates toward the **inner's** content height, not the card's visible height:
for a plan taller than the card that is ~1400px of travel while the visible band saturates at the cap
~15ms into the fast-opening easing — the expand pops to full height in two frames, the collapse runs
~90ms of dead zone and leaves the rest in five coarse steps. That is the "jittery" fold. So the cap
rides the track's contributor, `.task-progress-body-inner` (`calc(50dvh − 111px)`: the header band
and the open card's bottom margin), **not** the grid container `.task-progress-body` — whose box sits
at the cap for the whole animation, the card popping and lagging behind its own track. Capped on the
inner, the 220ms animates exactly the height the reader can see, and the composer spacer (above)
rides that same curve; the content past the cap scrolls inside the open body (`overflow-y: auto`
only in the open state — a folding track clips with `overflow: hidden`). A plan shorter than the cap
is untouched: its content is its track, as before. Pinned by
`components/TaskProgressPanel.test.mjs` ("the fold animates the card's visible height, not the
content stacked behind the cap").

**The files panel's cap rounds DOWN to a whole row.** Half the viewport less the header is an
arbitrary pixel, and the "Edited files" panel is a list of fixed rows: 384px over 44px rows is 8.7
on a 390x844 phone, 412px over 33px rows is 12.5 in a 1440x900 window, so the scrollport's floor
landed inside a row and sliced it — 32px of a 44px row, 17px of a 33px row — which is the report
"in the edited file panel above the chat composer, the last row's height should be the same as other
rows, now it's obvious smaller". The row's box is therefore **one declared number**,
`--turn-files-row-height` (33px; 44px under `pointer: coarse`, the thumb height the same variable now,
not a second `min-height` rule), worn by `.turn-files-row` as its **border-box** height so the hairline
lives inside it and the row that opens the table (no top rule) is not a pixel shorter than the rows
under it. `.task-progress-body-files .task-progress-body-inner` then caps at
`calc(round(down, <cap>, var(--turn-files-row-height)))`, with the plain cap declared first for an
engine without `round()` — the row the cap would cut is not shown at all, and the last row on screen
is as tall as the rows above it (the `task-progress-body-files` class rides the files body in
`components/TaskProgressPanel.tsx`; the plan's body keeps the plain cap, its rows are their own
height). Measured on a static fixture of the card, Chromium **and** WebKit: 8 rows of 44px on the
phone, 12 of 33px on the desktop, every visible row its full height, the transcript/live card's rows
unchanged. Pinned by `components/TaskProgressPanel.test.mjs` ("the files panel's cap lands on a whole
row, so the last visible row is a whole row").

The fold's **second** jitter was not in the card at all. The fold grows the composer band, the band's
ResizeObserver retargets the spacer curve (`lib/chat-composer-follow.ts`), and the spacer effect
painted `--chat-composer-inset` on the **chat content region — the transcript's ancestor**. A custom
property is inherited, so every animation frame of every band change invalidated the style of every
message on screen: measured frame gaps of 150ms and 67ms over the 220ms fold (long tasks 80–210ms),
and suppressing that single write made every frame of the same fold 17ms — that is the report "even
with no plan the expand/collapse is jittery, it looks like it is fetching something". The number now
rides `.chat-composer-inset-layer` (the `chatComposerInsetLayerRef` div in `components/ChatWindow.tsx`),
the parent of its only two consumers, the extension dialog and custom panel, so the per-frame recalc
is two nodes; the layer carries the higher of their z-index (95) and `pointer-events: none`. Pair of
identity fixes from the same measurement: `lines={taskTrackerLines ?? EMPTY_TASK_TRACKER_LINES}` (a
fresh `[]` per render broke the card's memo for every streamed token — the empty-plan card re-rendered
with the whole page) and `handleOpenGitCommits` / `handleGitPanelOpen` as `useCallback` in
`components/AppShell.tsx` (a fresh arrow per shell render broke the same memo; the callback must be
declared after `handleGitPanelSwitchRepository`, the TDZ crash of listing a later const as a dep).
Pinned by `components/ChatWindow.composer-follow.test.mjs` and `ChatWindow.extension-request.test.mjs`.

The **third** round measured the report that the fold was "still jittery" where the reader lives: a
phone on the dev server (measured: 390x844@3x, CPU throttle 3x, an idle six-row session — no plan,
no run). The fold's own machinery was clean; the page around it committed **330–750 ms at ~2/sec**,
so a 220 ms fold always collided with a commit and painted two frames. The beats, measured through
`<Profiler>` and Long Animation Frames:
`SessionSidebar` committed 330–400 ms per beat; `ChatWindow` re-rendered 1:1 with every AppShell
render; the shell's beats came from the sidebar's own reports (the same conversations arriving as
a fresh array twice a second) and from the scheduled store (every runtime-scheduler frame refetched
the list and published a fresh state object, and a frame at 1 Hz is a page commit at 1 Hz). The
fixes are identity fixes, all measured: `memo(ChatWindowBase)` and `memo(SessionSidebarBase)`
exported from their modules (AppShell's 154 `useCallback` handlers made the shallow compare honest;
the three inline arrows in the `<ChatWindow>` JSX, the `[]` literal at `projectOptions`, the
JSX element at `headerControls` and the sidebar's Send Later arrow became module constants and
`useCallback`s — the sidebar wrapper is declared **after** `handleOpenSendLaterRow`, the same TDZ
trap as `handleOpenGitCommits` above); `handleSessionsChange` keeps the previous array when the
report's content is equal (the pattern `handleRunningSessionIdsChange` already used);
`hooks/useScheduledTasks.ts` compares the refetched list (`sameJson`/`setIdsEqual`/`deliveriesEqual`)
and returns the same state object when nothing changed. And the animating card's cap left `50dvh` —
a viewport unit on an element whose height animates re-resolves on every frame of the fold and every
URL-bar move in WebKit; it is `calc(var(--app-viewport-height, 100svh) * 0.5)` (the keyboard
variable wins while the keyboard is open, the composer's own rule, and `svh` never moves under
browser chrome). Measured after: sidebar commits 0 ms (memo bails), fold frames 17 ms through the
whole 220 ms at 3x throttle, clean 17 ms at 1x. Pinned by
`components/AppShell.render-isolation.test.mjs`, the cap assertions in
`components/TaskProgressPanel.test.mjs` and the two ChatWindow test files.
The residue is honest: the chat page's own liveness (composer disc, stall, queue, streaming store)
self-renders `ChatWindow` ~1/sec, ~85 ms in the dev build at 3x throttle — one frame hitch per
second, mostly outside the fold, not a per-frame cost; the production build is where that commit
cost shrinks. A page whose props genuinely change (a session's `modified`, a running flag) renders
the chat page on purpose: memo compares values, it does not freeze them.

The exceptions are the conversations whose session registers no `update_plan`: a locked chat and
a side chat, because `lib/rpc-manager.ts` builds no Pi Desk builtins for them (`builtins` is
`undefined` when `chatOnly || sideChatTools`). Those keep the content-gated card and receive
`canEditPlan={false}`, so the card never offers a plan that conversation cannot persist — the
same class as a silent refusal that leaves the model explaining tool schemas to the reader
([fork-chat-workspace.md](fork-chat-workspace.md)). A chat the user let use their computer is an
ordinary session and gets the fixture.

The card's rules are the `.task-progress-*` rules in `app/native-theme.css`, beside the band
that centres them; the component imports no stylesheet of its own. A component-side sheet is the
shape this sheet exists to prevent, and it is unresolvable outside the bundler — the render tests
import the module in Node. `components/TaskProgressPanel.test.mjs` pins the folded empty state,
the header's left-side fraction, the header's edit glyph, the editor's animated track and the Cancel
cross-fade, the field glyphs and the remove plate, the row's mark-without-a-status-word and its
breathing dot, the delegated agent's dot, the two
exceptions, and the sheet;
`lib/task-tracker/extension.test.mjs` pins automatic durable plan creation before model work, including tiny tasks and replacement on subsequent runs; `lib/task-tracker/plan.test.mjs` pins the one-task starter shape, that the dot's row is the row the plan states (no positional field on the plan at all), the staleness field's bounds on the wire, the nudge's ladder, and `freshestTaskPlan`;
`lib/task-tracker/fold.test.mjs` drives the fold beat by beat — the session switch that replays a plan stays folded, a run the card sees start opens it, the reader's fold stands; `lib/task-tracker/extension.test.mjs` also pins that a plan left behind republishes with `stale` and appends no session entry, that no row is ever guessed, that the agent's own plan tool clears the strip and restarts the clock, and that the nudge fires on the ladder, writes no session entry, and stops at its budget.

## Conversation find

`ConversationFind` is mounted by `ChatWindow`. Ctrl+F / Cmd+F searches the current
conversation's loaded, expanded text (not the sidebar, composer or file panel).
Opening reveals the loaded render window; older server pages are requested explicitly
with “Load earlier messages”, idle-only through the existing guarded `loadContext`.
Collapsed process content is not silently expanded or advertised as searched.
Literal case-insensitive DOM ranges use CSS Custom Highlights, never DOM text replacement,
so React, syntax highlighting and streaming remain intact. Enter / Shift+Enter cycle
matches; Escape closes without aborting the agent and restores focus. DOM refreshes
preserve the active range where possible (otherwise clamp its index), update counts
without scrolling, and only explicit navigation or query edits move the viewport.
Text traversal preserves document order and treats block elements, line breaks and
excluded controls as boundaries while allowing matches across inline formatting.
Session/leaf changes clear search; inert/hidden conversations never intercept find;
modal dialogs and focused file workspaces retain their own keys.
Run `node e2e/conversation-find.mjs` (or `PLAYWRIGHT_CHANNEL=chrome` for installed Chrome)
for real-component light/dark, narrow-width, keyboard, history and streaming checks.

## Conversation navigation
ConversationNavigator 仅在右侧工作面板关闭、对话滚动区宽度至少 1024px，且正文左边距至少 64px 时显示。
沿用 ResizeObserver 同时观察滚动区和实际正文列，因此侧栏缩放、窗口变化和正文宽度设置都会重新判断；
不可仅用窗口媒体查询推测可用空间。隐藏时移除导航及其键盘入口，并清理悬停预览，恢复显示时不主动滚动正文。
`node e2e/conversation-navigator.mjs` 覆盖真实导航组件的几何、面板开关、正文宽度及键盘交互。

## Touch affordances

Sidebar and topbar menus are placed from their measured size, never from a
guessed height: `lib/menu-placement.ts` flips a menu above its anchor when the
space below cannot hold it and keeps it inside the viewport, and
`hooks/useMenuPlacement.ts` applies that before the browser paints. A row near
the bottom of the window must not push its last entry (delete, remove project)
under the window edge. `node e2e/sidebar-menu-placement.mjs` covers the session
and project menus in both themes and languages.

The session-row more action reserves a 28px hit area. Its 20px painted highlight
is inset by the shared 4px choice gap on all sides, with the same 4px clearance
to the row's trailing edge. Keep the row/slot/button dimensions in CSS; do not
restore the old 24px inline slot and separate 7px row padding. The glyph and
highlight share a center in hover, keyboard-focus and open-menu states.

The topbar's More trigger is icon-only. Its box is **28px on every pointer**: the
base tier sizes it as a content-width chip (7px pads around the 14px glyph) and the
coarse tier pins it to `var(--control-height-sm)` — the square the sidebar's way back
and the workspace toggle already wear — because the bar's generic
`.app-topbar .native-toolbar-button { min-width: 44px; min-height: 44px; }` made this
trigger and the toggle two plates bigger than the sidebar reopen, which is the report
"on the phone the `…` and the panel expand are a different size from the sidebar
expand" (the 1120px padding trim is the other rule that widens a labelled chip).
`.app-topbar-more-trigger` in `app/native-theme.css` sets
`justify-content: center`, and the trigger's inline style must not set
`justify-content` — the default flex-start left the three dots ~8px left of the
box's centre on a phone and on a coarse-pointer desktop. Its two side pads are
**equal (7px/7px) on every tier and every pointer**, written after the 1120px and
compact tiers (whose `padding: 0 7px !important` shorthand wins on equal
specificity) and named with the bar's own `data-compact` attribute. Centring is
`justify-content: center` inside the *content box*, so any asymmetry moves the
glyph off the plate's centre: the **7px/3px** pad this replaces — a trim of the
trailing pad that handed ~4px of the bar's trailing air to the session name and
the project row, on a fine pointer where the box is content-sized — put the dots
2px right of centre, the exact defect the centring rule exists to prevent. That
room is asked of the **actions group's trailing margin** instead (`8px → 4px` under
`pointer: fine`, and `3px → 0` on the two narrow tiers, where a box pinned to the
44px thumb hit area gains nothing from a padding trim), which moves the whole group
and never the glyph inside its plate. Never buy the room by shrinking the
thumb box, and never by an unequal pad. The fingertip is the
`.app-topbar .app-topbar-more-trigger::before` band (`--topbar-chrome-hit-inset:
-8px 0` — 8px above and below the 28px plate, inside the thumb tier's 48px bar, and
**vertical only**, because these controls sit side by side and a hit box that reached
sideways steals the taps of the plate beside it); that band is what carries the 44px
of reach the old 44px plate bought, so plate parity never costs a thumb. Keep the glyph an SVG
of three circles: text dots ride the text baseline and read high in a tall box
on iOS. Pinned by `components/AppShell.more-menu.test.mjs`.

Session deletion uses the shared `ChatConfirmDialog`; do not swap the 28px session
row for inline Delete/Cancel buttons. Keep the row and title visible, show the full
name separately from the consequence, and use the shared neutral/soft-danger actions
with an 8px gap. Menu and Delete-key entry points share this confirmation, including
the optional chat-folder checkbox; Shift+click retains its existing bypass. Keep the
dialog open while deleting, with local errors and retry, and restore row focus on cancel.

Session rows render the "…" action menu when `(hovered || touchMode)` — `touchMode` is a post-mount `matchMedia("(hover: none)")` check, so hover styling is untouched on desktop and rename/delete stay reachable on touch. The composer's single circular action shows Stop while a run is active and the draft is empty; typing gives the draft its arrow, including on narrow screens — queued Send in a card that can queue (`canQueueIntoRun`: the prompt row's rewrite card has no steer/follow-up handler, so its disc stays the Stop while a *turn* runs), and a plain **Send** whenever the conversation itself is idle (`conversationTakesPrompts`, joined by `draftHasArrow`), because a background subagent or shell task is not the main session — `hooks/useAgentSession.ts` `handleSend` refuses only a live turn, and a disc that stayed the Stop left a typed prompt with no way to land ("when the main agent stops and a subagent is running, the stop button should change to a send button"). A live subagent run counts as a run: a background run leaves the main session idle, and an empty card that offered a send arrow while the header read `↻1` sent the user into the Agents panel for the only Stop in the app — so `subagentsRunning` (the family's running set, `components/AppShell.tsx`) puts the square back, and `stopRuns` calls the session's abort for a live turn (its signal already ends the children it waits on) or the per-run `POST /api/subagents/[id] {action:"abort"}` when the session is idle. Escape follows the same order. Side chats are conversations the user drives, never runs to stop, so they stay out of the set. Escape remains available to stop while drafting. Rename/delete failures use the global shell notice shelf (`appNotify.error` with `sidebar.renameFailed` / `sidebar.deleteFailed`) instead of being swallowed.
Message-row copy/edit actions and a reply's footer chips (Copy, "Branch in new chat") use CSS hover/focus-within reveal instead of JS hover state, and are always visible under `(hover: none)`. They must remain pointer-enabled when focused so keyboard tabbing does not land on invisible controls. The footer's chips share the `.message-assistant-action` class (the Copy chip carries both it and `.message-copy-action`), so one reveal and one fill rule covers the row; the row wraps (`flex-wrap`) because Copy plus "Branch in new chat" plus the duration and the time is wider than a phone, and its labels are `.message-action-label` spans, dropped under 380px where the glyph and the title carry the action.
A running session never disables in-session "Edit from here": every prompt opens its own rewrite while the run keeps going (see "\"Edit from here\" is available on every prompt, at every moment, and the click stops nothing"); the newest reply's "Branch in new chat" stays available, because `fork_branch` copies the finished entries to an independent file and never touches the running session.

**One chip per turn, below the blocks that turn produced.** The rule the user set is the shape of the chat: `[thinking] / [tool call] / [message] / [report] / [any block, interrupted or aborted]` → **`Branch in new chat`** → `[next prompt]`. `components/ChatWindow.tsx` hands `onBranchInNewChat` to one row per turn — `options.branchRow`, set only on the row the turn ends on, the report. A turn that ends **without a report** — an aborted tool call, an interrupted reply, an `Error:` line — has all of its rows folded inside the Process details card, so nothing below carries a footer: the same component (`components/message-branch-action.tsx`) is drawn in a row of its own, `.chat-branch-tail`, pushed under the card and forking at `entryIds[finalAssistantIdx]` — the copy runs through the entry the turn stopped at, so a turn cut short is continuable exactly where it stopped. What is **not** allowed is a chip per step: the old gate let every step of a turn (folded in the card, and the running turn's unfolded tail) answer the same callback, and a long task became a column of identical buttons that all fork the same conversation. The gate keeps its other terms — during a shell command, and for a not-yet-saved chat with no file to copy, no row is handed the callback.

**A turn's "Process details" carries no branch chip of its own** (`ProcessDetailsContext`, `components/process-details-context.ts` — the same context a thinking card reads): the group is the record of how a turn worked, and a step's intermediate reply is not what a new chat continues from — the row the turn ends on is. Opening the group used to reveal a chip under every step: a column of identical buttons that all fork the same conversation, on rows with no text of their own, so the chip was the row's whole content. The gate is one expression, `canBranchInNewChat` in `components/MessageView.tsx`, which also covers the streaming tail (no entry on disk to copy) and a render with no session (a side-chat preview); the caller decides the row, and a step is never handed the callback at all.

Its glyph is a **fork**: two heads above one node — the sidebar's `.session-item-fork-glyph` shape, at the chip's 1.75 stroke so it matches Copy's glyph on the filled plate — because the chip creates exactly the row that mark labels in the tree. The rail it replaces (one long line, one arc, two dots) read as "branch" only to someone who reads git diagrams, and it leaned to one side of the chip. The chip is one component in both places, with no styling of its own: its shape is `.message-branch-action` in the sheet, its plate the footer rule (`.chat-branch-tail` takes the plate `.message-assistant` normally supplies). **A phone shows it on the same rule as the desktop** — a `@media (max-width: 640px)` tier used to hide the chip and the tail row with it, which removed the action rather than the clutter: the sidebar's Fork copies the session's leaf, not the reply on screen, and the composer's branch chip switches that session's own branch, so a phone had no way to branch from an answer. The column pays nothing for the chip: the footer wraps, the labels go under 380px where the glyph and the title carry the action, and the `(hover: none)` tier reveals it with no hover. A `@media (pointer: coarse)` tier lifts the footer's chips (`.message-assistant-action` — Copy carries the class too, so the row stays one size) to the panel strip's 36px, `!important` because Copy's height is inline in `components/MessageView.tsx`. `components/MessageView.branch-in-new-chat.test.mjs` pins the component, the footer, the one-row gate, the tail row, the glyph's circles and that no width hides either; the live probe and the process-details tests count zero `.message-branch-action` inside `.process-details`.

## Global operation notices
Persistent operations use `persistent: true` and replace their progress notice with
`updateAppNotice` when they settle. An update cannot revive a dismissed notice;
success resets the normal expiry deadline, while actionable errors remain visible.
Generate title uses this shelf after its menu closes, including a Models shortcut
for failures. Retry reuses the operation's notice and clears the old error action.
The shelf starts below the 48px toolbar with a 12px gap and sits below menus and
dialogs, so notices cannot block retry or window controls. Its surface uses the
shared radius, spacing and semantic colors in both themes. **Every notification banner
wears the one shadow `--shadow-notice`** — the app shelf's `.notice-shelf-item`, the
chat shelf's docked and floating toasts, `.native-update-reminder` and the offline
`.app-connection-banner`. The token is declared per theme (`:root` and `html.dark`) as
three layers — contact, mid lift, wide ambient falloff — plus a 1px `inset` top highlight,
because a black shadow alone leaves a dark plate edge-less on a `#19191a` page.

**The rim is its own token, `--plate-rim`, and `--shadow-dialog` ends with it too** (2026-12,
by request: the effect existed on the banners and the settings panel had none). The settings
plate is the largest dark plate in the app and the only dialog with `border: 0`, so the rim
is what reads its top edge; the shortcuts, scheduler, project- and directory-picker dialogs
are the same family of window and take it with the token. A plate never writes the rim's
numbers — it ends its own shadow with `var(--plate-rim)`. The token is declared in **both**
themes, the light value a transparent inset layer, because a `var()` that resolves to nothing
makes the whole `box-shadow` declaration invalid at computed-value time: a shadow token
ending in a dark-only `var(--plate-rim)` would drop a plate's *elevation* in the light theme,
not just its rim. Pinned by `app/native-theme-plate-rim.test.mjs`.
Never set `boxShadow` inline on a banner and never hand-write its numbers:
the inline pair used to pick `--shadow-composer` for a docked chat toast, a light-only
`rgba(15,23,42,…)` for a floating one and `--shadow-dialog` for the update reminder, so
four banners floated at four heights and the floating one painted a blue-slate shadow on
a dark page. A banner's plate is also the page's own tone in the light theme
(`--notice-bg` is `--surface-elevated` + 6% black), so its shadow — not a border — is
what separates it from the page.

`lib/notification-store.ts` and `components/AppNoticeShelf.tsx` own cross-surface shell notices (`appNotify.info/success/warning/error`). They queue and expire automatically, but a notice with an action stays until dismissed so the action cannot vanish. Keep errors beside the affected control when position carries meaning; use the shelf when the action comes from a global surface such as the sidebar or workspace shell. Do not claim Undo in one of these notices unless the data path really restores the original state — session DELETE currently unlinks files and cascades subagents, so it has no safe client-side undo.

## Keyboard shortcuts

**Escape belongs to the surface that closes on it.** The global Escape stops the running agent, and
its one test is `event.defaultPrevented` (`handleGlobalEscape`). A menu, a picker, a panel, a Find
widget, a rename field or a folder window that closes on Escape must therefore **mark the key
taken** — `takeEscape(event)` (exported from this file, and it accepts a DOM or a React synthetic
event) or a plain `preventDefault()` — before it closes. A surface that closes and says nothing
performs two actions for one key: it dismisses what the reader was dismissing *and* stops a run
behind it, which is the path that ended at the dev overlay's `Runtime Canceled` /
`unhandledRejection: Canceled: Canceled` from the right sidebar and the Git view (the Stop request
went into a run that cannot unwind, `phase waiting_model, abort disabled`; the browser held the
request until the page went away and WebKit cancelled it). The consequence is stated and accepted:
with a menu open, Escape dismisses it and a run needs a second Escape. `components/escape-ownership.test.mjs`
walks every surface that closes on Escape and fails when one stops claiming the key;
`hooks/useKeyboardShortcuts.test.mjs` pins the global handler's side — a stop that rejects is caught
**and reported** (`console.error`) where the key was taken, never left as an unhandled rejection.
`hooks/useAnchoredMenu.ts` covers every anchored menu of the app in one place; the Git menus
(`components/git/git-ui.tsx`) listen in the capture phase, so they claim the key before the shell
ever sees it.

`hooks/useKeyboardShortcuts.ts` owns app-level shortcuts. Cmd/Ctrl+\ closes the right workspace (never bare `\`), Cmd/Ctrl+/ opens the shortcut reference dialog, Cmd/Ctrl+B toggles the sidebar, and Cmd/Ctrl+L focuses the composer. Browser-reserved variants may not fire in the web build; the desktop shell receives them. Help must not layer over Settings or let another global shortcut fire through it: pass the other callbacks as `undefined` while it is open, then focus the dialog, capture Escape (so closing it does not also stop a run), and keep Tab inside the dialog.
The sidebar project tree nests subagent runs, side chats and the supervisor's evaluator under the session they belong to (`buildSessionTree()` in `lib/sidebar-session-nodes.ts`); a fork (`relation.kind: "fork"`) is a row of its own beside its source, with the fork glyph and "Forked from …" in its tooltip, so it keeps its own pin / archive / Fork menu and is never hidden by folding its source. A fork's own subagents nest under the fork. Children start folded: the row's toggle leads with the family's stack glyph and their **sum** — every kind nested, nested runs included — the folded row still carries their running and selected state, and the ids of rows the user unfolded live in localStorage (`pi-web:expanded-subagent-rows`, newest 300; `lib/sidebar-subagent-expansion.ts`, read through `useSyncExternalStore` so the first render matches the server's all-folded HTML). A selected child unfolds the rows above it (#237).

The nested rows' leading glyphs — `SubagentIcon`, `SideChatPlusIcon`, `EvaluatorIcon` — are **one size for all three kinds**: `.session-item-child-glyph` (app/native-theme.css) fixes the box at 12px, and each drawing fills the same x 3–21 of its 24-unit viewBox (the side chat's bubble's box). They sat at 12px each while the robot and the shield were drawn inside x 5–19, which made a delegated run's row and the evaluator's row read narrower than a side chat's row at the same indent; `components/SessionSidebar.test.mjs` pins the box and the three paths.

**A row's fold head breathes while any session collapsed under it is live.** The head is the stack of `components/FamilyStackIcon.tsx`, not the subagent robot: the family is every kind that nests (delegated runs, side chats, the worker's evaluator), and a robot on a row whose only child is a side chat labelled the whole family with the glyph of a run that delegated nothing. The nested rows keep their own marks — the robot, the side-chat bubble, the evaluator's shield — and the toggle's head says only "a stack of conversations", with the sum of them beside it. `countRunningFamilySessions()` (`lib/sidebar-session-nodes.ts`) walks the row's subtree and counts every member the live running set names, plus a `relation.kind === "subagent"` member saying `running` / `queued` on its relation (a run the runtime no longer reports). A non-zero count puts `is-running` on `.session-item-children-toggle` and the shared `.agent-status-icon--pulse` (the 1.6s opacity cycle the header's bucket and the composer's Stop use) on `.session-item-children-glyph`, and appends "N running" (`sidebar.familyRunning`) to the toggle's tooltip and `aria-label`; the fold/collapse label names the sum (`sidebar.expandFamilyCount` / `sidebar.collapseFamilyCount`). **The head is 14px**, the row's own icon scale (a plain row's leading bubble is 14px): at 11px the mark was a smudge at the end of the title and its count read bigger than the mark it belongs to; the 18px pill and the 32px phone target are unchanged. A live **side chat** breathes it now — the mark is the family's own, and "work is going under this row" is what it says — while the composer's Stop and the header's *subagent* bucket keep their own two sources and still leave a side chat out (`components/ChatInput.subagent-stop.test.mjs`, `components/TopbarSubagents.tsx`). `components/SessionSidebar.project-row.test.mjs` pins the wiring, the glyph, the size and the reduced-motion exit; `lib/sidebar-session-nodes.test.mjs` pins the counting; `e2e/subagent-run-glyph.mjs` measures the head in the pill on both viewports.

The sidebar project tree is a keyboard `tree`: rows move focus with Up/Down/Home/End, project and subagent groups expand/collapse with Right/Left, Enter/Space activates, F2 starts rename, and Delete opens the same shared confirmation dialog as the row menu. Roving-tabindex extraction is intentionally not used yet because timeline rows and future non-session tree rows still need one shared focus model.

## Projects pane views
The Projects header's hover-only `…` menu switches between `grouped` (project rows with nested session families) and `timeline` (all top-level session families sorted by the root session's `modified` time, with each row's project name after the title). The choice persists in `APP_PREF_KEYS.projectViewMode`. **A project is folded by default**: the tree keeps only the roots the reader unfolded (`APP_PREF_KEYS.expandedProjectFolds`), so an untouched project shows its row and its counts, never its sessions; the record of the roots an older all-open build folded (`APP_PREF_KEYS.collapsedProjects`) is purged on load, since there an absent root meant *open*. Collapse/expand-all remain grouped-view actions and rewrite the unfolded set; switching modes never touches it. The old Recent section is intentionally gone — the timeline replaces it. Desktop uses `showNativeMenu` check items, while the web build renders `ProjectViewMenu` as a DOM popover. In grouped view, "Show more" reveals five additional session rows per click; collapsing and reopening a project clears that page state so it starts from the latest five (`APP_PREF_KEYS.expandedProjects` stores root → extra pages).

## Projects section fold and count

The Projects heading shows the number of active project groups, not the session
count and not archived projects. Its button folds both the active list (including
the timeline view) and the Archive group. This section preference is independent
of per-project folds, per-session archives and the Archive group's own state.
`APP_PREF_KEYS.collapsedProjectsSection` is read with the same server-safe
`useSyncExternalStore` pattern as Chats; restoring a stored fold must not change
the initial hydration markup. The store keeps an in-memory snapshot after the
first read and updates it before writing, so quota/private-mode failures still
let the button fold for the session. Searching temporarily reveals the section
and its archived matches without changing the stored preference. The add/menu controls
remain available while folded and reuse the existing header styling.

## Project archive
A project row's menu (its `…` or a right-click on the row) offers "Move to archive"; the project leaves the list for the Archive group at the bottom of the Projects pane (`components/ArchivedProjectsSection.tsx`), folded by default (`APP_PREF_KEYS.archiveExpanded`). The archive is the old "Remove project" set (`APP_PREF_KEYS.archivedProjects`, keyed by project root, so all worktrees go together), now held by the `lib/archived-projects.ts` store that both `SessionSidebar` and `AppShell` read. Archived projects unfold to show their sessions, which stay readable and can be continued, but there is no new session in one: the row has no `+`, and every new-session entry point (sidebar "New session", the row `+`, Ctrl+Alt+N, the native app menu) refuses with a notice instead of silently restoring. Restoring is explicit: the archived row's menu ("Restore to projects") or picking the folder again through "Add project" / the composer's folder picker. Archiving the selected project moves the selection to the most recent listed project. Unfolding an archived project never selects it, since selecting a project opens a new-session composer there. A search looks inside the archive and unfolds it.

Single project sessions archive the same way chats do (#200): the session row's menu offers "Archive" / "Unarchive" on top-level sessions, ids are kept in `APP_PREF_KEYS.archivedSessions` (localStorage, so per browser like the project archive), and an archived session leaves its project's list and the chronological view for a "Show archived (n)" fold at the end of that project. The open session stays listed where it was until the user moves away, a search lists archived sessions in place, and sending to an archived session does not restore it.

## Plugins and skills
- `/api/plugins` uses pi's `SettingsManager` + `DefaultPackageManager` for global/project package install, remove, update, enable, and disable. Disabling writes empty `extensions/skills/prompts/themes` arrays for that package entry.
- `/api/skills` uses `DefaultResourceLoader` so settings paths, package skills, and project `.agents/skills` are listed the same way the runtime sees them.
- Skill toggling edits only the `disable-model-invocation` frontmatter key on the target `SKILL.md`; keep that surgical so user formatting survives.
- `/api/skills/install` shells through `npx skills add ... --agent pi`; project installs run with the selected cwd.

## Completion sound
- `hooks/useAudio.ts` stores the toggle in `localStorage` as `pi-sound-enabled` and reuses one `AudioContext`. The switch is in Settings › General (`settings.completionSound`), not the composer row.
- Browser autoplay policy means sound must be unlocked from a user gesture; `ChatInput` calls the unlock hook from interactive controls, and `ChatWindow` plays the tone from `onAgentEnd`.
- **The tone follows a notification, never a row.** It fires where a notification is delivered:
  the open session's finished reply (`ChatWindow`'s `onAgentEnd`, never an aborted run), a
  surfaced extension dialog (the `attention` push), a scheduled run's own notice
  (`useScheduledRunNotifications`' `onSound`). A session that finishes in a **background** tab
  plays nothing: the app that runs Pi announces that run (`lib/task-completion-server.ts` — the
  macOS row, the phone push, the ntfy message), so the page's tone on top of it was the same
  news twice. `SessionSidebar` keeps the unread mark and its native desktop row and carries no
  sound prop at all; `components/SessionSidebar.test.mjs` fails if a completion-sound prop, a
  `playDoneSound` call or an `onSound` prop returns to it.

## Settings dialog: one tab per concern
- The sidebar gear opens Settings directly through `openSettingsAtLastSection`, the same entry used by the keyboard shortcut. First use opens General; subsequent visits restore the last available section. Category navigation lives inside Settings; do not restore an intermediate section menu.
- The settings sections are `general`, `appearance`, `models`, `skills`, `agents`, `plugins`, `mcp` (`SETTINGS_SECTION_VALUES`). Appearance is available without a project and owns mode, background and the custom stylesheet through `AppearanceSettings.tsx`. General keeps language, chat controls, product/version information and the self-hiding desktop window/tray switches (`components/desktop/DesktopAppSection.tsx`). Do not duplicate appearance controls in General or reintroduce the former Desktop tab. `components/AppUpdatesSection.tsx` owns the update check and its chips.
- Navigation (#227): on every desktop platform the sections are a pane on the left under the dialog's title, the content beside it (the header is `display: contents` on the surface's grid). Between 641px and 899px the pane is an icon rail (labels stay as `.settings-section-tab-label`, visually hidden, plus the `title` tooltip); at 640px and below the phone drill-down is unchanged. Windows keeps its Fluent accent bar and caption close, GNOME its round close. The list is one tab stop (`tabIndex` only on the selected row) and arrow keys / Home / End move within it. General's two columns are a container query on `.settings-section-host` (760px of section width), not a viewport breakpoint, since the pane takes 208px. Rules live in `app/native-theme.css`; `app/settings.css` stays upstream's.
- A signed desktop update installs and relaunches the app, so `AppUpdatesSection` reports `busy` up to `SettingsPanel`, which keeps backdrop clicks and Escape from dismissing the dialog mid-upgrade. That is the reason for the `onBusyChange` prop; don't drop it when refactoring the panel.
- `UpdateReminder` opens the panel at `general`, where the update status now lives. `components/fork-extractions.test.mjs` pins that the update/desktop code stays in those fork-owned files instead of being regrouped into `SettingsPanel.tsx`.
- The dialog appears and disappears. Its entrance was already the app's shared one (`native-backdrop-in` on the scrim, `native-modal-in` on the sheet); what was missing is the exit — the panel was removed from the DOM on the click, so the sheet blinked out and the disappearance was never seen. `closeSettings` in `AppShell` sets `settingsClosing` (the panel's `is-closing` class on backdrop and surface, `pointer-events: none`), the shared reverse (`native-backdrop-out` / `native-modal-out`) plays, and the unmount happens after `SETTINGS_EXIT_MS` — `--dur-base`, the same length `DIRECTORY_PICKER_CLOSE_MS` uses. **The exit is cancelled only by an open, and the cancel lives in `openSettings`, next to the state it changes.** It must not be an effect watching `[settingsClosing, settingsSection]`: for the whole exit the section *is* the one being closed, so such an effect cancelled every close the instant it started — the sheet snapped back into its entrance, which read as a dialog that would not close and had no animation at all. Every open routes through `openSettings` (the gear, the shortcuts, the sidebar, the composer's bare `/mcp`, the update reminder), the timer is cleared on unmount, and `prefers-reduced-motion` turns both halves off. `components/SettingsPanel.animation.test.mjs` pins the mount, the classes, the keyframes and the writers of the section state; `e2e/settings-animation.mjs` measures the CSS, and `e2e/settings-exit.mjs` (in `e2e/run.mjs`) drives the shell in a real page: open, close, mid-fade, gone, Escape, and an open during the exit that cancels it and closes normally afterwards.

## Topbar, chat column, and right panel — who contains whom
Upstream segment D (0e36743) restructured `AppShell.tsx`'s main region in ways this fork's layout cannot survive; all three are pinned by `components/AppShell.right-panel-row.test.mjs`:

1. The "Center: chat" column must contain BOTH the topbar's chat content AND the chat wrapper. A merge variant closed the column right after the topbar, making the chat wrapper a second `flex: 1` row child — the viewport split 50/50 between an empty topbar-only column and the chat ("huge blank middle column, chat clipped at the right edge").
2. The right-panel toggle/backdrop/resizer/panel block must be inside the row, not after its close: as flex-**column** children of `.app-shell` the closed panel's content height still stole vertical space (`height: 432px` at `width: 0`), floating the composer.
3. Since 2026-09-24 the topbar sits inside a main column that follows the sidebar as a child of the outer row: `.app-shell` (column) → offline banner → outer row → [backdrop, sidebar (full height), sidebar handle, main column → [topbar, inner row → [center chat]], panel block]. The sidebar runs the full window height (its header hosts the macOS traffic lights via `session-sidebar-header--mac-inset`), and the topbar spans only the center column. Since 2026-10-14 the file panel block is a full-height sibling of the main column, drawn as an inset card (`--right-panel-gutter`, rules at the end of `app/native-theme.css`) that reaches the window top, like Claude Desktop's side panel; the card is one plain surface (no horizontal rules, the file tree white on its left, a × close in its header) on a canvas the topbar no longer tints or underlines, and its header row is a window drag region. `WindowControls` render in the topbar while the panel is closed and in the panel's header row while it is open, so they stay at the window's top-right corner. There is deliberately no `paddingLeft: sidebarResizer.width` on the topbar anymore — that was the old full-width-topbar hack that left a blank strip above the sidebar; re-adding it on a merge regresses the layout. `app-topbar--mac-inset` (72px) is only for the sidebar-closed/mobile case where the traffic lights land on the topbar itself.

The topbar renders exactly ONE toolbar group (`app-topbar-actions`: history/branches/more), pushed to the right edge by `margin-left: auto` — right-aligned since 2026-09-24 (a user request; an earlier experiment had it left of the title via `order: -1`, removed). The inline session-stats button (`renderSessionStatsButton`, ↑in ↓out ↻cache $cost) was removed the same day — session info opens from the More menu entry instead; `sessionStats`/`contextUsage` state stays (auto-name guards + More-menu labels). Segment D also left a second desktop group (`renderChatToolbarActions(false)` — history/generate-title/system/tools) next to it; the duplicate is removed, its unique entries (Sub-agents, Tools) live in the More menu via `handleSystemInfoToggle` (keeping the lazy dormant-session start), and its generate-title guards (persisted-stats counting + `selectedSession.transient` check) were merged into the group-A button — pinned by `AppShell.auto-name.test.mjs`. JSX indentation in AppShell.tsx is unreliable; verify structure with the TS AST or the DOM, not by counting whitespace. `fileContentBlock()` in `AppShell.file-viewer-state.test.mjs` slices source by the panel's closing-div sequence — keep in sync.

**A hover state is a solid layer, not a window.** The palette's `--bg-hover` is a 4–5%
overlay (light `rgba(0,0,0,.04)`, dark `rgba(255,255,255,.05)`) because it has to sit over
the desktop's translucent vibrancy window. The panel header has nothing opaque under it,
so the right panel's × (`.file-workbench-icon-button`) took that overlay straight over the
header, and pointing at the control the user is about to press read as the glyph going
faint. Compositing it with `color-mix` does **not** fix this: mixing a 5%-alpha colour
with an opaque one yields a layer that is about *half* transparent — measured in a browser
as `color(srgb … / 0.52)` — so the wallpaper kept showing through the hovered button. The
wash is therefore a solid build-up: `background-color: var(--surface)` (the base the
control sits on) with `background-image: linear-gradient(var(--bg-hover), var(--bg-hover))`
as the tint, one opaque layer, the same look in every palette, plus the glyph brightening
to `--text`, which is the feedback that was asked for. The same rule covers
`.right-panel-close:hover` and `.terminal-panel-header button:hover`. Measured in
`e2e/panel-hover-wash.mjs` (opaque base, tint over it, a composite at least 3 levels from
the strip, and a control pass proving the old `color-mix` recipe is translucent);
`app/native-theme-hover.test.mjs` pins the declarations and forbids both the bare overlay
and any `opacity` on a hover state.

The same token is what **upstream** paints the image preview's close with:
`app/globals.css` has `.image-preview-close:hover { background: var(--bg-hover) }`, and that
button floats over the dialog's `rgba(0, 0, 0, .72)` backdrop — clicking an attached image
in the composer, then touching the × at the top right, showed a plate that was "a little bit
transparent" (the photo through the control). `app/globals.css` is upstream-owned and stays
byte-identical, so the fork's override in `app/native-theme.css` lays the same
opaque base + tint under it. Measured over the photo's backdrop: base alpha `1`, composite
185 levels away from the backdrop, and a control pass installs upstream's rule to show its
alpha is `0.04` — the check cannot pass by being blind.

The plate is translucent **at rest** now (the user opened the overlay to look at the photo,
so an opaque token over it is a sticker — see
[client-platform](client-platform.md)), and a hover closes it: the rest state is
`color-mix(in srgb, var(--surface) 52%, transparent)` with a 10px blur, and the hover state
is the opaque base plus the tint described above. The two states must keep that order: a
translucent *hover* is the regression the paragraph above pins. `e2e/panel-hover-wash.mjs`
measures both alphas in both themes; it also waits for the control's own
`background-color` transition to finish, because a `color-mix()` fading to an opaque token
is sampled in `oklab` mid-flight, whose channels cannot be composited with the photo's.

**A divider the pointer crosses, and one being dragged, is not highlighted.** Upstream
(byte-identical `app/globals.css`) tints `.panel-resize-handle::after` on `:hover`,
`:focus-visible` **and** `.is-resizing`. That handle is a 12px invisible hit target
straddling the pane boundary (`margin: 0 -6px`, `flex: 0 0 12px`); the visible line is
the panels' own hairline — so sliding the pointer over the sidebar / conversation edge,
the conversation / right-panel edge, or the file tree's edge painted a brighter line on
top of the separator that was already there (the user's screenshot: the divider went
white under the cursor), and dragging it lit the line the same way. The fork answers
`:hover` **and** `.is-resizing` with `background: transparent`; the tint is left for
`:focus-visible` alone — the separator is tabbable and the arrows resize it (the tooltip
is "Drag to resize. Double-click or press Enter to reset."), and that is the one state
with no other cue, while a drag is signalled by the pane tracking the pointer 1:1.

**The drag must not leave focus behind, or the CSS above is not enough.**
`useResizablePanel`'s `onPointerDown` used to call `target.focus({ preventScroll: true })`.
Its `preventDefault()` already cancels the compatibility `mousedown`, so that call was
the *only* thing focusing the separator during a mouse drag — and Chromium grants
`:focus-visible` to a programmatically focused `div[role=separator][tabindex=0]`, so the
line stayed lit after the pointer was released, and stayed lit until the user clicked
elsewhere. Pointer capture works without focus, so the call is gone: the pointer leaves
no focus, and `:focus-visible` means what it says — the keyboard. Removing it also stops
a dragged divider from swallowing the arrow keys and Enter afterwards.

The right panel's own pair above 960px carries `!important` over upstream: the tinted
selector is `:focus-visible` alone and the transparent one is `:not(:focus-visible)` —
the `:not()` is what keeps the transparent rule off the one state that is tinted.
`e2e/divider-hover.mjs` measures four dividers in a browser, both themes: rest, hover,
a class-flagged drag, and a **real pointer drag through the hook** are all the same
`rgba(0, 0, 0, 0)`, the line stays the fork's 1px, the drag moves the pane and leaves
`document.activeElement` off the separator, Tab still tints, and a control pass injects
upstream's declaration verbatim (measured at alpha `0.74`) — plus re-adding the hook's
`focus()` fails the drag assertion, so nothing here is blind. Measure after the 120ms
fade: Chromium hands back the in-flight transition value, and an early read of a
fading-in tint looks transparent.

**On a phone both side panels are overlays, and an open one covers the conversation's header.**
The drawer is `z-index: 210 !important` at ≤640px and its backdrop `205`. The chat's topbar
is an opaque band at `z-index: 200` (`.app-topbar`, so its More cards hang over the
composer's menus) and the main column is the sidebar's **next sibling** — at equal weight
DOM order paints the header over the open drawer, which is what the 2026-12-01 screenshot
showed: a phone's drawer began *under* the session title, and the bar's left end stayed lit
and clickable through it. The right panel does the same from its own side: `right-panel-open`
starts at `top: 0` with `height: var(--app-viewport-height, 100dvh)`, and both carry
`!important` because the panel's phone block pins the card with `!important` (a rule without
it loses). It used to read `top: 52px`, which left the conversation's header painted above a
panel the reader had just opened. With the header behind the card there is no card/screen
pair left to switch between, so the strip's expand control is hidden at phone width
(upstream's rule, for the same reason) and the card's own `×` is the way out.
`e2e/mobile-panel-expand.mjs` hit-tests the header's centre against the open panel (and
pushes the card back down 52px, where the header must come back on top — a check that cannot
see the bug cannot report the fix); `e2e/panel-collapse.mjs` measures the topbar's panel
toggle and the `×`; `components/AppShell.mobile-expand.test.mjs` and
`components/git/panel-reports-2.test.mjs` pin the phone rules. The lift is one layer, not a
rewrite of the stack: the drawer stays under the composer's quote bar (260) and the phone's
panel (250), exactly as it was at 200.

## Conversation header: project, branch, and the running clock

The title block (`app-topbar-title`) is the session title and, under it, one
context row (`app-topbar-subtitle-row`): `[folder] project`, `[branch] branch`,
`[clock] 1h50m32s`. The row replaced the old one-line `<small>` subtitle, which stays
`display: none`.

The row's type is **one step under the session name**: `--topbar-subtitle-size`, declared once in the
sheet's token block as the scale's 11px `--fs-micro` (the type scale's floor — below it CJK strokes
merge), by request (2026-08: "on the conversation header, the info on the second line should have a
slightly smaller font size"). It is carried by the row's own rule, whose selector is written twice
(`.app-topbar-subtitle-row, .app-topbar-title > .app-topbar-subtitle-row`) because
`.app-topbar-title > span` — the name's 12px — outranks a bare class selector and would otherwise
keep the row at the name's size. The project and branch labels and the elapsed clock repeat the token;
the runs' counts and the side-chat group inherit it from the row. **Every glyph in the row is the
row's type size too**: `.app-topbar-subtitle-row svg { width: 1em; height: 1em }` sizes the folder,
the branch, the subagent head, the side-chat bubble, the state buckets, the task head, the clock and
the context ring as `1em`, and `--topbar-chip-glyph` (the chips' floor) follows it at 11px. The
glyphs had drifted to 11/12/13/13.5/19 inside one 11px line, and the follow-up request was explicit
(2026-08: "all the icon on the second line should be the same font size as the extra info text, now
those icons are a little bit bigger"). One rule on the row is the point: a `size` prop per icon is
what produced the spread, and an svg's `width`/`height` attributes lose to the rule, so a glyph keeps
a sane box and stroke for its other callers (the sidebar, the panel, the composer). Pinned by
`components/AppShell.topbar-branch.test.mjs`. The clock (`components/TopbarElapsed.tsx`, ticking in
`hooks/useElapsedSince.ts`) counts from the conversation's last prompt, which
`ChatWindow` reports up (`onLastPromptChange`, from `getUserInputText` scanning
back): a background subagent's report, a compaction summary, and the side-chat
boundary are custom messages, so they run the clock and never restart it. It is
rendered **only while the session runs** (`runningSessionIds.has(selectedSession.id)`):
a count that keeps ticking after its task ended is not a clock, so the chip is gone
the moment the run is over — on a main session and on a subagent's own session page
alike. The label is `formatTurnDurationCompact(elapsed, { withSeconds: true })` —
`1h50m32s`, `12d0h54m32s` — with `tabular-nums`; the seconds stay because a running
clock that changes once a minute reads as frozen, while a finished turn's length in
an assistant footer keeps the short `1h50m` (no options). The chip is a component of
its own on purpose — a per-second render inside AppShell would re-render the shell,
the sidebar and the chat column every second. The row is **visible on a phone**
(`@media (max-width: 900px)` hides only the old `<small>`; `@media (max-width: 640px)`
widens `.app-topbar-title` to `min(64vw, 340px)`): the header is the only place a
phone sees the project, the branch and the elapsed time. The clock never wraps
(`flex: 0 0 auto`); on the narrowest phones it is the *branch* that ellipsizes.
Pinned by `components/AppShell.topbar-elapsed.test.mjs`, and the row's shape and the
branch's contract by `components/AppShell.topbar-branch.test.mjs`. No `@media (max-width: 640px)`
rule hides `.app-topbar-branch`: a phone is the only place a session's branch appears at all, so
width ellipsizes the label and the tip on tap finishes it — pinned by
`components/git/panel-reports-2.test.mjs` and measured on a 390px page by `e2e/topbar-project-row.mjs`.

The **title's tip is the title's own**: `title={topBarTitle}` sits on the title `<span>`, never on the
`.app-topbar-title` block. A nameless conversation's title is its entire first prompt, so a tip on the
block painted that multi-paragraph prompt over the project, branch, runs, tasks, clock and context
chips — every one of which has its own tip (the project and branch chips, the context ring and the
clock carry the app's `components/TopbarTip.tsx`; the counts and the task chip carry their own native
title). Hovering a chip says about that chip; only the title text says the title. Pinned by
`components/AppShell.topbar-branch.test.mjs`.

### A workspace page's header centres its title

Tasks, Scheduled, Artifacts and Resource management name themselves with **one glyph and one word**:
`components/AppShell.tsx` gives a page no project row (`topBarSubtitle` is `""` while `pageOpen`) and
no supervisor dot, and the glyph is `.app-topbar-page-icon`. Left-aligned beside the sidebar's chrome
that label read as a conversation title that lost its chips, so by request (2026-12) the page's title
sits at the **centre of the header, horizontally and vertically, on every device**.

The centre is the **bar's**, not the space left beside the actions: the actions group, the panel
toggle and the caption buttons all live right of the title in the flex row, so centring the label
*inside* `.app-topbar-title` would land it left of the bar's middle by half their width. The page
rule (`.app-topbar:has(.app-topbar-page-icon) .app-topbar-title-line`) takes the name's row out of
the column's flow and spans the bar (`inset: 0`; `.app-topbar` is `position: relative`), then
reserves the chrome with a **symmetric** `padding-inline: min(var(--topbar-page-title-inset), 22vw)`
— symmetric, so the centre stays the centre, and a long word ellipsizes before it reaches a control.
The `--topbar-page-title-inset` value is 96px, **76px** on a compact bar (`.app-topbar[data-compact="true"]`,
whose right end is two small plates) and **210px** when the bar carries `.window-controls` (Windows and
Linux draw 46px caption buttons inside it). The vw clamp is what keeps a narrow window from getting a
negative content box that ellipsizes the word to nothing.

Nothing else moves: the column keeps its place in the row (`min-width: 72px`, no content height) and
the actions keep their `margin-left: auto`. The word is `flex: 0 1 auto` in this state so glyph and
word are **one** centred label — the conversation rule's `flex: 1 1 auto` grows the text to fill the
row, which would pin the pair to the reserve's left edge and make the centring invisible. Vertical
centring is the band **under the notch**: an absolute box's insets resolve against the padding box,
so the row's `padding-top` is `calc(max(var(--app-safe-area-top, 0px), env(safe-area-inset-top, 0px)) + 2px)`
— the inset the bar's own height grew by, plus the 2px optical-centring pad `.app-topbar-title` already
pays. **One** inset, not the sum: with `viewport-fit: cover` a home-screen iPhone reports the real
`env(safe-area-inset-top)` (59px) as well as carrying the 59px floor, so the old sum (59 + 59 + 2)
exceeded the whole 107px bar and the centred "Tasks" label landed at the bar's bottom edge, cut in
half under the header, while the tab (both halves 0) centred it correctly. Pinned by
`components/MobilePwaLayout.test.mjs`. The row is `pointer-events: none`: it is a label, and the bar is the desktop window's drag region.
The conversation header keeps its left-aligned title (the dot, the name and the project row are one
left-aligned stack), so `:has(.app-topbar-page-icon)` is the one switch between the two layouts.

### The supervisor dot in front of the title

The header's first control is the conversation's **supervisor switch**: a dot button in front of the
session title, **on the title's own row** (`components/AppShell.tsx` renders it inside
`.app-topbar-title-line`, ahead of the title's text), for a conversation and nothing else (a page —
Settings, Artifacts, Scheduled — has no conversation to supervise).
`components/TopbarSupervisorSwitch.tsx` draws it, `hooks/useConversationSupervisor.ts` is its state.

It rides the **name's line**, centred on the title's text, and never the band's vertical centre: the
bar is `align-items: center` and its centre belongs to the row of chips under the name (project,
branch, runs, clock, context), so a dot centred there read as a control of the band, not as the
session name's state. The 24px hit box is kept centred on the title's line by **negative vertical
margins** (`margin: -5px 0`, `-13px 0` under a thumb): the box's own padding leaves the row's cross
size, so the target never grows the name's line and the 38px band never loses its project row.

Horizontally the dot is **right-aligned inside its own box** (`justify-content: flex-end`), never
centred: the 24px target is wider than the dot, and centred, half of that invisible surplus sat
between the dot and the session name — over the row's 4px gap, a 10px gap of nothing the reader called
"the gap between the supervisor dot and the session title is too big". Right-aligned, the surplus
moves to the empty space in front of the dot: the hit box keeps its 24px, no part of the target sits
under the title's text, and the row's `gap` is the only ink-to-text spacing. **The ink's left edge is
the box's right edge less the dot**, so the dot's size and the row's shift are one calculation, and
that is how the pair is set.

On a **pointer** the dot is a pixel under the title's height (`font-size: calc(var(--fs-small) - 1px)`
— 11px, still in the title's own token) and the name's row carries the shift that puts the ink on the
**project glyph's** column in the row under it, by request (2026-08: "the supervisor dot should be
slightly smaller, and should slightly move right to align with the project icon below vertically",
then "now the dot is too small, make it a little bit bigger" — the step is one pixel, not two).
The header's left edge is read as one vertical line down its two rows, and a dot 5px left of the
folder icon floats beside that line. `.app-topbar-title-line` carries `margin-left: -5px` — the 13px
surplus the 11px dot leaves in the 24px box, less the 8px the glyph is stepped in from the column (the
project row's `padding-left: 4px` plus the chip's own 4px of horizontal padding) — and
`.app-topbar-title` carries `-4px`, spending part of the bar's 9px left padding. The ink lands on the
glyph's left edge, and the session name rides with the dot, so the 4px gap between them is untouched.
Putting the shift on the **dot** would move the project row with it (it lives in the same column) and
put the dot's 24px box under the sidebar's reopen button, whose plate is 4px from the column:
`:has(> .native-icon-button)` narrows the row's shift to `-1px` in that one state, so the two hit
boxes stay 5px apart and a tap on the reopen plate is never read as a supervisor flip — and the
pointer tier pays the same alignment **inside** the box (`padding-right: 4px` on the button), so the
closed-sidebar header is aligned too with its hit box where the safety rule wants it. Under a
**thumb** the phone's tier is untouched: the 12px ink sized by the title, the `-9px` row, the chips
padded 7px (its glyph sits at column + 11) — a finger's tier tuned on its own, and the request is a
desktop's. Tuned by request, five times — "the gap between the supervisor dot and the session title is
too big, move the session title slightly left", then "move the supervisor dot and the session title
slightly left", then "move the supervisor dot and the session title slightly right 3px", then the step
down onto the glyph's column, then that step halved.

It is a **dot**, not a labelled chip: the band is `--app-topbar-h` (38px) and the session title is
that band's only label, so a second word here is what pushed the header's actions off the end of the
row before. Its lit ink is the app's **asked-for supervision yellow** — `--supervisor-on-ink`,
declared as `#cdc12d` in the palette block at the top of `app/native-theme.css` (the tone the Git
panel's current-branch chip carries) — painted in the **file header's live-sync halo** (`0 0 4px` in the
dot's own ink), so the app has one shape for "this is live, and watched" and one colour for the
watching; the file header's live dot keeps its `--success`. **Off is that live dot's neutral ink
(`--text-dim`) 40% shallower** — the app's one `--supervisor-off-ink` token, `color-mix(in srgb,
var(--text-dim) 60%, transparent)` — so a muted conversation fades out of the title's row instead of
holding a full-strength state beside the green, and the composer's Send disc fades with it because the
dot and the disc take that one token (`--composer-send-ink: var(--supervisor-off-ink)`), declared once,
with no literal colour in any rule. Its box is the **session title's height**:
the button takes the title's own `font-size` (`--fs-small`) and the dot is `1em` of it, so the dot is
sized by the label it leads and moves with it, and it is deliberately larger than the live dot's 6px
— the switch belongs to the title, not to the file header. The **hit box** is the button's own 24px,
and 40px under a thumb: a 12px dot is not a target in a row whose chips are already 19–24px, and the
row's tier grows the target, never the ink.

**On is the default, and on is the absence of a record.** The state is the **server's**
(`set-supervisor` in `pi-web-session-state.json`, the file the sidebar's pins live in) because what
the switch controls is supervision, not the finish news: off means no "waiting for you" push for a
dialog it is parked on (`lib/task-completion-server.ts`, `skipped: "supervisor-off"`), and a
finished run still announces on every channel — push, ntfy and Notification Center — whatever
the switch says. The chat itself is untouched — prompts, runs, tools, the
task card, the running marks. Until the server has answered, the dot wears `--border`
(`data-pending`), so a conversation the reader silenced never flashes green on a reload; the dot is
`aria-pressed`, and the accessible name says only `Supervisor` because the pressed state says the
rest. News of a switch flipped in another window arrives on the browser's one shared app-events
stream (the `running` topic's revision), never a stream of this dot's own.

**The dot is the same switch as same-session supervision, and it is read live.**
`lib/agent-supervisor.ts` is the supervisor: it asks the conversation to audit its own task and finish
it, in the same session, with no second model and no copied transcript. Every part of its decision is a
live read — the dot is written by the web process into the server's state file, and the runtime process
that supervises reads that file at each decision (`readSessionUiState` is stat-keyed, so a write is seen
at once). So flipping the dot **while the conversation is running** changes that conversation: off stops
its next supervision round, including a check already scheduled for the run in flight, and on starts
supervising it again. A value captured at session start, or at run start, is the bug — the switch would
answer for a moment that had already passed.

**Reading the switch live is not the same as acting on the flip, and the second is the one a reader
clicks for.** The coordinator only ever acts at a checkpoint another event made — a run's end, a
background task's frame, a quiet moment — and a conversation that has **already finished** has made none
of them. So for the case the switch exists for ("the session finished, the supervisor's on, nothing
happened"), a dot that only changes the value changes nothing: it goes green over a conversation with no
owed check, no scheduled check and, until the wrapper registers its host, no entry at all. Two things
close that. `lib/rpc-manager.ts` registers a live conversation's host with the coordinator when the
wrapper is born, not at its first run's end; and the route that stores the flip tells the runtime about
it over `session.supervisorChanged` (`runtime/host.ts` → `noteSupervisorSwitchChanged`), which **arms
the check the conversation owes right now** — through the same gates as every other check: the
installation's switch, the conversation's switch read live again, whether it is at work, whether it can
take a prompt, and whether its latest reply already carries a marker. A conversation with no reply to
audit yet, and one this process holds no wrapper for, are named in the runtime's log rather than left
silent, which is the same rule the run's end follows. The tell is best effort and never refuses the
write: the state file is the source of truth and the runtime re-reads it at every decision, so a runtime
that is down costs the arm-now and not the record. Pinned by `runtime/supervisor-switch.test.mjs`, which
drives the real host's dispatch, and by the coordinator cases in `lib/agent-supervisor.test.mjs`.

**The dot paints the state at once, and the open write is a breath, never a colour between two
states.** The switch decides what the **runtime** process does at a run's end, and the browser only
asks for that. The flip is applied to the record at once and the dot takes the target's ink **in the
frame the click lands**: on → off goes yellow → the faded off ink, off → on goes the faded ink →
yellow, with nothing in between. The report this answers is "I click a supervisor dot, it would change
to black and then yellow and then gray, which is weird": the old shape painted the neutral `--border`
ink while the write was open and transitioned the ink and the halo over `--dur-fast`, so one click
swept the reader through near-black and the halo's own yellow on the way to the state they asked for.
What is still open is the **write**, and it is marked the way a write is marked: the ink stays the
target's and the dot breathes (`data-saving`, `aria-busy`, the `supervisor-dot-save-pulse` keyframes,
off under `prefers-reduced-motion`); the `::before` carries **no transition**, so the change has no
in-between to read as a third state. Two states paint no ink at all: a record the app has not read yet
(`data-pending`, `:not([data-saving])`) paints **nothing**, so a conversation the reader silenced
never flashes supervision yellow on a reload, and a flip the server never answered rolls back to the
record and wears the app's `--warning` ink (`data-failed`, painted **over** `aria-pressed="true"` — the
case that would lie), and the tip says so. The dot's **box** never wears the row's wash: the header's
chips light the plate they stand on, and this one is a state mark inside the session name's text, so
the plate around a 12px dot read as "a grayish background colour around the supervisor dot itself";
the 24px/40px hit box and the cursor stay, and `:focus-visible`'s ring is the only box affordance.
Both requests are bounded by
`SESSION_UI_STATE_REQUEST_TIMEOUT_MS` (`lib/fetch-timeout.ts`): the page spends its browser connection
pool on long-lived SSE streams, so over HTTP/1.1 this small JSON read/write can sit **queued inside the
browser** with no server to time it out, and an unbounded write leaves the dot green over a record the
runtime never received — while `noteRevision` refuses to re-read, because a write is in flight. That
combination is the report "the supervisor is on, why didn't the supervisor come out?", and a hung read
is the same trap for the news from another window. `hooks/useConversationSupervisor.test.mjs` and
`hooks/useSessionUiState.test.mjs` measure the flip, the rollback and both deadlines.

**The runtime's log answers the same question at a run's end.** A finished run of a conversation whose
switch is off prints `[supervisor] <id>: the switch is off, a finished run asks for nothing.`; a run
that ends with the conversation at work prints what it is waiting for, with the counts the decision
read. Silence was the bug: the dot, the record and the runtime's log had to agree, and the log named
nothing. The extension's frames, which arrive continuously, keep a check owed **quietly** — the log is
the size of a conversation's runs, not of its frames.

**The supervisor never comes out in the middle of work.** A run that ends while the conversation's
subagents are unsettled (`hasUnsettledSubagentRun`), while the extension says its background tasks are
running (`background-tasks/running-index.ts`), or that called the task tool of its own, has reached the
end of a turn and not the end of the job. Such a run records that a supervision check is **owed**, and
the check is taken at the checkpoint that says the work is over: the extension's own frame
(`background-tasks/bridges.ts` → `noteSupervisedBackgroundTasks`) or the turn a finished task woke
settling (the wrapper's `onConversationQuiet`). The switch, the counts, the latest reply and whether the
conversation is idle are all re-read when the check fires, and a conversation found at work again keeps
what it owes; `SUPERVISION_MAX_WAIT_MS` bounds a check owed to work that never settles. This is the
announcer's quiet window in the same shape (`docs/agents/background-tasks.md` item 6) — the same question,
"is this the end of what the user asked for?". Pinned by the coordinator cases in
`lib/agent-supervisor.test.mjs`.

**The announcer is quiet while supervision is at work, and a continuation never announces itself.**
Measured on session 01a29402: the worker's run ended, the check went owed, the notification fired,
and sixty seconds later the coordinator's recovery prompt ran and its end fired **a second** row for
the same job — every attempt added one ("the notification usually pop out earlier even if the session
is still running, and it pop out many times for one running session"). The supervisor's loop *is*
conversation work: while the coordinator owes a check, has a follow-up on its timer, is mid-delivery,
sits in the blocked window, has an evaluator running, has an instruction armed, or is reviving a
closed conversation, **the finished-run notice is kept, not said** — `supervisionWorkPending` in
`lib/agent-supervisor.ts` (a function on `globalThis`, the evaluator-store shape, so the web process
reads "no supervision") is consulted by `announceRunEnd`, `quietTick`, `noteConversationRunSettled`
and `flushHeldCompletion` in `lib/task-completion-server.ts`, skips as `"supervision-pending"`, and
`DEFERRED_NOTICE_MAX_WAIT_MS` is the cap that never swallows the notice. **A run the coordinator's
prompt starts announces nothing on its own**: the follow-up ("Pi Supervisor: …") and the evaluator's
verbatim instruction arrive through the same `send`, and every `send` looked like a fresh task — a new
`requestedAt`, a new announce key, an announcement per attempt. The wrapper latches
`runIsSupervisorContinuation` at the send and routes that run to the wake branch at `agent_start`, the
task-woken turn's rule: the notification is one, spoken at the verified end, spanning the user's
prompt to the last supervised run. A run that ends **on** the completion marker keeps its immediate
delivery (`noteSupervisedRunEnd` consumes the marker synchronously, so the gate answers false), a new
reader prompt during supervision opens its own sentence (`holdRunEnd`'s new-job rule), a wrapper
teardown mid-supervision leaves the notice for the coordinator's end, and a conversation switched off
never touches the gate at all (no entry → the probe answers false). Pinned by the supervision cases in
`lib/task-completion-server.test.mjs`, the probe cases in `lib/agent-supervisor.test.mjs`, and the
continuation case in `lib/rpc-manager-completion-signals.test.mjs`.

**A hard provider refusal ends the supervision episode: the coordinator prompts a dead model nothing.**
A run that ends on a `stopReason === "error"` reply carries the provider's refusal text
(`AgentRunOutcome.error`, wired through `SupervisorRunEnd.providerError` in `lib/rpc-manager.ts`) to
`decideSupervision`, and pi-ai's own `isRetryableAssistantError` is the judge: a transient failure
(429/5xx/overloaded/network) keeps the recovery budget - the recovery prompt can genuinely land the
work - while a terminal refusal (404 `model_not_found`, `invalid_request_error`, auth) skips at once:
`{ kind: "skip", providerRefusal: true }`, the attempt ledger cleared, one log sentence saying why.
Measured on 01a294df: a prompt to a deleted model 404s in 1 ms, the coordinator's recovery prompt
met the same 404, and the eight-attempt budget printed a coordinator row and a red error box about
every minute for eight minutes - the report "the model is unavailable, the session should stop
automatically immediately, and the Stop button keeps showing, it looks like it's still running".
**"Not API-retryable" is not the same question as "the provider refused"**: `isRetryableAssistantError`
speaks only API errors, so it calls a local failure not-retryable, and the gate once read
`EPERM: operation not permitted, open '…/pi-desk-conf.json.lock'` - a sandbox write denial that ended
the run - as a terminal refusal and dropped the check with no row, no evaluator and no recovery
prompt (the report "the supervisor didn't come out"). `isLocalRunFailure` (the Node/OS fs-code shape
`^EPERM:`, `^ENOSPC:`, `^EROFS:` plus the disk/permissions phrases) is checked **before** the API
classifier: a local failure is an environment fact the model can be told about, so it keeps the
recovery budget. gRPC-style provider codes are mixed case (`ResourceExhausted`) and stay provider-side.
The composer-side net is the `message_end` case in `hooks/useAgentSession.ts`: an assistant row ending
`stopReason === "error"` schedules one bounded state verification after `MODEL_ERROR_RECONCILE_MS`
(500 ms), so a lost `agent_end`/`agent_settled`/`prompt_done` frame cannot leave Stop painted for the
full 15-second reconcile. Pinned by the refusal cases in `lib/agent-supervisor.test.mjs` (including
the EPERM cases) and `hooks/useAgentSession.model-error-settle.test.mjs`.

**A marker is decided at the run that printed it, never deferred.** A `[PI_SUPERVISOR_COMPLETE]` or
`[PI_SUPERVISOR_BLOCKED]` final line is a fact about the run that just ended, stated by that run's own
last reply, so `evaluateSupervision` reads the marker **before** the at-work, max-wait and `canSend`
gates: a worker that stopped and asked for a human is not "at work", and the evaluator that judges its
claim needs no prompt admitted to the conversation. The deferral above is for a **continuation** only —
the prompt the supervisor sends back must land where it can be taken. Deferred markers are the report "I
set *Blocked marker: wait for user* to 300 seconds, forced a worker to end on `[PI_SUPERVISOR_BLOCKED]`,
and no evaluator session ever opened": the check stayed owed for a checkpoint that can never arrive, and
a conversation's task count is published by the extension **only while a lease is live**
(`docs/agents/background-tasks.md`), so a count left non-zero by a dead lease is never taken back and a
blocked worker's escalation waits on it until `SUPERVISION_MAX_WAIT_MS` throws the check away. The window
itself is the reader's threshold (`blockedWaitMs`, Settings › Supervisor, `lib/supervisor-settings.ts` —
read live from the global settings file on every decision, never cached at boot), and **every way it ends
is a sentence in the log**: opening the evaluator, the switch off, the marker no longer in the latest
reply (the reader resolved it), an evaluator already running for this worker. "The threshold did nothing"
must be answerable from the log, as the announcer's `supervisor-off` skip is. Pinned by the blocked-marker
cases in `lib/agent-supervisor.test.mjs`, which carries `blockedWaitMs` on the fake clock so a test never
reads the machine's own Settings.

**The two work thresholds watch the task and the child, and a long task is not a stalled one.**
*No progress during a Background Task* (`backgroundTaskNoProgressMs`) and *No report from a Subagent*
(`subagentNoReportMs`) are reader thresholds in the same Settings › Supervisor list and the same file, and
they open the same one evaluator per worker. What makes them different from the blocked window is what they
watch: a worker that printed a marker is finished and asked, while a background task and a child are work
the conversation is **waiting on**, and a 40-minute build is not a hang. So each watch is a signature of
movement, not the wall-clock age of a run — for the task, the running task ids plus `bytesWritten` (the
field the task manager already reports, which is why a task streaming log lines is never escalated and a
task that went silent at a prompt is); for the child, the outstanding run ids plus the report state, where
`phase: "report_pending"` is the child that answered and whose result the worker never collected — the
stuck worker with a finished child, which is the case a plain "is the subagent still running" test misses.
The watch is armed when supervision registers the conversation (a threshold set at midnight applies to a
worker that finishes at noon, with no run end to start a clock), re-armed on the run-end and quiet
checkpoints, and a tick that finds the signature **changed** re-arms for the rest of the window and says so
in the log — one evaluator per unchanged silence, the same rule as `blockedWaitMs`. The tick is floored at
`WORK_WATCH_MIN_TICK_MS` (15s, `RUN_LIVENESS_TICK_MS`, the cadence the task card already polls at) so the
page's one-second field cannot put the runtime into a spin of registry reads. Neither trigger is the
worker's run, so neither is ever a stop: `maybeStopUnboundedRun` is reached from the printed blocked marker
alone, and the work escalation ends at the verdict, the coordinator's row, and the evaluator's own
instruction. The watches belong to the features that feed them: `releaseBridge` and the task registry's
`closed` frame clear the task watch (a bridge that cannot read task state must not keep a timer alive), and
the child watch is cleared when a report lands, a run ends, the subagent switch flips off, or the child set
empties. Escalation is the blocked path whole — the worker's one evaluator, `Evaluator · background task`
/ `Evaluator · subagent report` as its title, the row in the worker's conversation, the evaluator's prompt
verbatim, `CONTINUE` silent. Pinned by the watch cases in `lib/agent-supervisor.test.mjs` (threshold armed,
progress resets the clock, one shot per silence, the bridge and the report clearing it) and by
`lib/supervisor-settings.test.mjs` (the keys, their defaults, the fallbacks).

**A closed conversation does not take a pending blocked window down with it.** The window is a timer held
by the supervision entry, and the entry is destroyed with the wrapper — a page's release on switch (the
five-second grace), the ten-minute idle timeout, the memory valve. Honouring the reader's threshold
therefore lasted exactly as long as they kept the worker's page open: walk away mid-window and
`releaseSupervisedSession` cancelled the window in silence, leaving no evaluator row, no verdict and no log
line. Measured: a worker whose reply ended on `[PI_SUPERVISOR_BLOCKED]` at 20:45:49, the reader opening
another conversation at 20:46:05, and that worker never owning an evaluator session while the test
conversation opened next did. So `releaseSupervisedSession` **retains the entry** (marked
`closing`) for exactly the life of the open episode — a blocked window, an evaluation in flight, an
armed instruction, a live watch, an owed check each holds the entry open — and the blocked window
keeps **its full grace period**: leaving the worker page neither accelerates the escalation nor
cancels it (the test row: *leaving the worker page preserves the blocked grace period*). The
evaluator opens at the window's normal expiry, at the last moment it can, because the evaluator is
reached through that conversation's host. `closeClosingEntry` closes the entry once the last of
that state settles, and a re-registration takes the entry back alive. A
reader who left is not the user input the window waits for (that is `noteSupervisedUserInput`, taken when
they send a prompt), and the switch, the marker and the attempt budget are re-read on the way, each refusal
a sentence in the log. This is why the evaluator's read of a **released** worker must not need a live
wrapper: `runSupervisorEvaluator` in `lib/rpc-manager.ts` resolves the worker's session file through the
path cache/scanner and its project from the session header (`readSessionHeader`), keeping the live wrapper
only as the fast path for a conversation pi has not written a file for yet. A verdict that arrives after
the host is gone is **not dropped**: the coordinator's row is appended to the conversation's own file
(`appendSupervisorNoticeToFile` in `lib/rpc-manager.ts`), because the conversation outlives the wrapper and
the reader who walked away mid-evaluation is the reader who comes back looking for that row. See the entry
rule below.

**The evaluator session's store is a function, and its failure path is answered, not rethrown.** The
worker's one reusable evaluator lives on `globalThis` behind `supervisorEvaluatorSessions()`. Read as a
Map, the store throws `supervisorEvaluatorSessions.has is not a function` in the two places that must
not throw: the `catch` that reaps a start which timed out (the evaluator is never shut down, its caches
are never dropped, and the escalation dies as `evaluator failed: …` — the same report, "no evaluator
came", with the cleanup itself broken), and the wrapper's release, which hands the evaluator back with
the conversation. `node_modules/.bin/tsc --noEmit` named all three sites; the shape is pinned by
`lib/supervisor-evaluator-store.test.mjs`.

**One evaluator session per worker session, for the worker's whole life, and the pair lives on disk.**
The rule is A1 → A2: the worker blocks, the evaluator opens; the worker blocks again, the **same**
evaluator is asked; a second worker gets its own. The in-process map alone was the report "every time
the worker session blocks, there is a new evaluator session", two `Evaluator · blocked` rows
stacked around one worker: the map holds the **live wrapper**, and the wrapper is released with the
worker (the ten-minute idle timeout, the memory valve, a page's release on switch) and the runtime
process restarts, so a worker that blocked later met an empty map and minted a fresh evaluator with a
fresh random id.

So the pair is written to `<agentDir>/pi-web/supervisor-evaluators.json` (`lib/supervisor-evaluator-store.ts`,
the same shape as `lib/allowed-roots.ts`: the cache answers the fast path, the file answers the process
that lost it). An escalation reads the record, resolves the evaluator's transcript **by its id** first
(pi names the file, and a moved sessions folder is the scanner's business), falls back to the recorded
path, and calls `startRpcSession(id, file, …)` — the same sidebar row, the same name, the next verdict
appended to the transcript the reader already opens. Only a worker with **no** record, or one whose
evaluator's file the reader deleted, mints a session; the record is written when the evaluator is taken
(not after the brief answers), so an evaluation that dies mid-run cannot leave an unowned evaluator that
the next escalation replaces with a third row. `releaseSupervisorEvaluator` releases the wrapper and
keeps the record: it is the pair, not the process. Deleting the worker takes its evaluator's row with it
(`lib/session-delete.ts` forgets the record and unlinks the transcript), and the file is bounded to
`MAX_SUPERVISOR_EVALUATOR_RECORDS` by the oldest `updatedAt`, because workers live forever. Pinned by
`lib/supervisor-evaluator-record.test.mjs`.

**The evaluator's session is kept, and its decision is the coordinator's to carry — into the worker's
conversation.**
The evaluator is
started with **no `sessionDir`**, so its transcript lands where every session's lands and the sidebar's
row outlives the wrapper — the row is the reader's evidence that an escalation ran at all. It used to be
created in `/tmp/pi-supervisor-evaluator-*` and `rmSync`ed on release, which is the report "the evaluator
session disappeared by itself": nothing outside `sessions/<cwd>` is ever listed, so the row existed only
while the wrapper was alive. `releaseSupervisorEvaluator` shuts the session down and leaves the file, and
the row is named `Evaluator · blocked|stalled` (`inner.setSessionName`) **once, at the row's
birth** — the row is the worker's one evaluator, so its title does not change with the trigger that
created it — because its first
message is the whole inspection brief and a sidebar of those is unreadable.

The row is a **child of the worker, never a row beside it**. pi writes no parent header in the
evaluator's file, so the pair in `supervisor-evaluators.json` is the only place that names the worker:
`attachSupervisorEvaluatorRelations` (`lib/supervisor-evaluator-store.ts`) reads it in
`GET /api/sessions` and stamps the evaluator row with `relation: { kind: "evaluator", parentSessionId }`
(`lib/types.ts`). `isHiddenRelation` (`lib/session-family.ts`) counts that kind, so the row joins the
worker's family, folds under it with the subagent runs, and inherits the family's pin, selection and
running state; the row is skipped by a project's "delete sessions" list, hidden from the Tasks calendar,
deleted with its worker, and never announces a run of its own. Its leading glyph is the shield-and-check
of `components/EvaluatorIcon.tsx` (the subagent robot means "delegated run"; the supervisor's judge is
not one), in the same `--child-ink` as the other nested rows, with the "Evaluator" tip on its title.

**A run in flight is never closed with the worker.** Closing a wrapper *is* an abort: `shutdown()` ends
in `destroy()`, which ends in the SDK's `dispose()` → `agent.abort()`. `releaseSupervisorEvaluator` used
to close the pair on every path, so the evaluator's transcript stopped at its last tool result and the
verdict was never written — every evaluator row the reader opened was "interrupted", and the gesture that
killed it was reading the escalation: opening the evaluator's row leaves the **worker's** page, the page
reports the release, `RELEASE_GRACE_MS` (5 s) runs out, the worker's `destroy()` runs, and its evaluator
dies mid-inspection. So `releaseSupervisorEvaluator` drops the pair's record on every path but closes a
**running** evaluator only when its own run settles: `armDeferredEvaluatorClose` keeps the owed close, and
`noteSupervisorEvaluatorRunSettled` pays it from `notifyAgentRunComplete` — asked **before** the
`suppressCompletionNotifications` return, because an evaluator sets that flag and so never reaches
`onAgentRunComplete`, the listener a supervised conversation uses. The nets are a two-minute bound and the
wrapper's own idle release; the transcript is kept on disk in every path, because a row that reports a
finished inspection is the point of the whole feature.

The decision contract is one JSON object. `{"decision":"CONTINUE"}` (with an optional one-sentence
`note`) means the worker needs nothing, and **nothing is sent to it**: no prompt is built and nothing is
steered, because a supervisor that talks over a healthy conversation is the bug this pins — the
evaluator's note goes to the runtime's log, **no coordinator row is appended** (a row saying "the
evaluator says this is fine" is intervention in prose: the worker reads its own transcript, and the
report "a CONTINUE decision shouldn't affect the AI agent, and the agent has no need to know the
note" is answered by writing nothing), and the attempt count stays standing so a worker that keeps
landing on the blocked marker cannot re-open the evaluator forever. `{"decision":"BLOCKED","reason":…,
"prompt":…}` is acted on: the coordinator writes its **own** row in the worker's conversation (the verdict,
the evaluator's reason, its advice, and the sentence naming what it did) and gives the worker the
evaluator's `prompt` **verbatim** as its next prompt — framed ("an independent read-only evaluator inspected
this conversation and confirmed the blocker your last reply reported") and never rewritten. A verdict that
named **no** `prompt` is the row alone: the coordinator has no sentence of its own to put in the evaluator's
mouth, and the worker's blocked reply already named the input it is waiting on. What stays forbidden is the
coordinator's own boilerplate: the injected "you are blocked: do the rest and ask me one question" prompt was
the report "this coordinator prompt is unnecessary, remove it, don't send it", because it restated the
worker's own reply to it in the coordinator's words — the payload is the evaluator's text or nothing.

`parseSupervisorEvaluation` keeps what the evaluator wrote and invents nothing. `prompt` (or
`instruction` / `advice`, the words a model reaches for when it forgets the brief) is the instruction;
a BLOCKED verdict that named none carries `instruction: null`; prose with no JSON object at all is kept
whole as its instruction; and an answer that is not there is `{ kind: "none" }` — **no verdict**, not a
blocker. There is no default instruction in the contract any more: as a `blocked` result it ended locked
runs and pushed boilerplate at workers whose evaluator had never answered. Pinned by
`lib/supervisor-evaluation.test.mjs` and the evaluator cases in `lib/agent-supervisor.test.mjs`.

**The verdict belongs to the conversation, and the conversation is not the wrapper that asked for it.** The
coordinator used to act on a verdict only when the entry it escalated from was still in the supervision store,
and `releaseSupervisedSession` deletes that entry when the wrapper goes — a page's release on switch (the
five-second `RELEASE_GRACE_MS`), the ten-minute idle timeout, the memory valve. An evaluation takes tens of
seconds, so the reader who opened the evaluator's row (the natural gesture: a new `Evaluator ·
blocked` row appeared in the sidebar) released the **worker's** wrapper and silently cancelled its own
verdict. Measured on the pair the reader named: the worker's reply ended on `[PI_SUPERVISOR_BLOCKED]` at
`21:06:17Z`, the evaluator's row opened at `21:06:27Z`, its `BLOCKED` verdict was written at `21:07:14Z`, and
the worker's transcript carries no coordinator row at all — across the seven evaluator sessions on disk, not
one notice had ever landed. So two rules:

- **The entry is re-resolved by session id at the verdict** (`runSupervisorEvaluator`). A conversation that
  was reopened is answered by the host that lives now — `supervise()` hands the same entry the new host, so
  the row and the instruction land in the open conversation with its message events. A conversation that is
  closed is answered in its **file**: `postNotice` on a released host appends the same `custom_message` with
  `SessionManager.open(file).appendCustomMessageEntry(...)` and drops the caches that name the file, so the
  card is there when the reader opens the conversation (a closed conversation has no way to emit the message
  events, and no page is showing it). Every case is a sentence in the log.
- **An evaluation in flight keeps its entry alive.** `releaseSupervisedSession` releases the wrapper's timers
  and its owed check, marks the entry `closing`, and leaves it in the store for the length of the evaluation
  (the protocol in `lib/supervisor-evaluator-run.ts` is bounded); the verdict's `finally` clears
  `evaluatorRunning` and takes the entry out. A wrapper that re-registers takes the entry back alive and
  clears the flag, so no entry outlives the evaluation it was kept for and no verdict is dropped.

The row itself is `lib/supervisor-notice.ts` (custom type `pi-web:supervisor-notice`, `display: true`,
`triggerTurn: false` — pi's one branch that commits the entry and emits its events without starting a run),
rendered by `SupervisorNoticeView` in `components/MessageView.tsx`, treated as a turn anchor by
`lib/message-display.ts`, and kept out of the timing arithmetic by `lib/session-timing.ts`. Its last sentence
is the **delivery** — `sent` (the conversation could take a prompt, and the evaluator's instruction went out
as its next prompt), `queued` (the worker was inside a run, so the instruction is armed for its next quiet
moment), `none` (the evaluator wrote no instruction). The row is appended **before** the prompt goes out, so
the state is read at that moment and stored in `details`: pi defers a custom message appended mid-run to the
end of that turn, a row that arrived after the worker's next reply would report the verdict too late to read,
and a row that claims a send the coordinator will not make is worse than no row. A row written before the
field existed reads its delivery from the instruction it carries. Pinned by the notice cases in
`lib/agent-supervisor.test.mjs` (row lands, conversation closed mid-evaluation, conversation reopened
mid-evaluation), by `lib/supervisor-notice.test.mjs`, and by the wiring assertions at the end of the first
file.

**The supervisor audit batch: what a verdict, a marker and a stop are *about*.** A twelve-defect audit of
the coordinator, verified against this tree and fixed at the roots, all in one sentence: a decision is a
fact about one episode — the run, the stall, the conversation that asked — and every later hand-off has
to carry that identity. Pinned by the audit-batch tests in `lib/agent-supervisor.test.mjs` and
`lib/supervisor-evaluation.test.mjs`:

- **The coordinator's own prompts are not the reader's response** (the wrapper's run-starter gate calls
  `isSupervisorContinuationPrompt` before `noteSupervisedUserInput`). A coordinator follow-up used to read
  as a user answer: it took the armed evaluator instruction back, advanced the blocked generation, and
  discarded the in-flight verdict — the machinery cancelling its own intervention mid-episode.
- **A stop is the stalled run's, never the conversation's in general.** Every run end bumps
  `entry.runEnds`; a stalled trigger stamps the count it was opened at, and `stopStalledRun` refuses when
  the count moved (or went negative across a reopen): the run in flight is a **replacement** — the reader's
  next prompt, a report run, a woken task — and an evaluator verdict that lands minutes after the silence
  must not end work it never observed.
- **One checkpoint, one prompt.** A continuation armed by a stop **owns** the checkpoint: when its send is
  accepted, the owed follow-up path defers to the next checkpoint. `host.send` marks the wrapper running
  only once admission resolves, so the old fire-and-forget let the owed path's synchronous `canSend`
  re-read see an idle conversation and admit a second prompt in the same frame, burning an attempt number
  for a prompt nobody read.
- **One delivery, proved by the user entry it produces.** `host.send` resolves at prompt admission and the
  accepted send's user entry lands in the transcript milliseconds later, so the armed continuation is
  measured by `promptAccepted` → `supervisorPromptInTranscript` on **both** sides of the send: a send that
  appended nothing re-arms (the 01a279d4 loss case), and a checkpoint that finds the framed text already in
  the transcript **consumes** the record instead of sending it — the framing is the coordinator's alone to
  write, so a user entry carrying it can only be an earlier accepted send of the same record. Measured on
  worker 01a27b67: the append landed late, the record stayed armed, and the next quiet checkpoint — 21 ms
  after the end of the run the first copy had just woken — delivered the identical evaluator instruction a
  second time (11:08:10.493 / 11:08:20.699), burning a second recovery attempt. A transcript that never
  carries the prompt is re-sent as before: nothing is lost, nothing arrives twice. Pinned by the
  swallowed-send and late-append cases in `lib/agent-supervisor.test.mjs`.
- **An entry's teardown takes its clocks with it.** Store eviction now calls `cancelBlockedWait` (an
  evicted entry left a blocked timer whose verdict re-landed on a fresh entry it did not own), an armed
  continuation carries its own expiry (`armContinuationExpiry`, the reader's `maxWaitMs`) so a kept
  instruction on a closed conversation expires by name instead of pinning the entry forever, and the
  evaluator's `finally` clears `evaluatorRunning` on the **originating** entry — a verdict landing on a
  re-resolved entry must not open the running slot a *new* evaluation is standing in. For a stalled
  trigger the verdict's landing guard is the same run-count rule the stop uses.
- **A marker belongs to the run that printed it.** `noteSupervisedRunEnd` carries `assistantText`, pinned
  into `entry.owed.text`, into the follow-up timer's rebuilds, and into `entry.lastRun` (outcome + text,
  kept past the owed record's life). Reading `readAssistantText(host)` at the checkpoint judged whatever
  reply happened to be newest: a provider-error run inherited the *previous* run's
  `[PI_SUPERVISOR_COMPLETE]` and the supervisor answered "reported verified completion" for a request that
  failed; the switch flipped onto an old finished conversation manufactured `done` and judged the session's
  newest reply. The fallback read is only for a host with no pinned text (a reopen, a switch onto history).
- **The attempt ledger lives on `globalThis`** (`__piWebSupervisorAttempts`), like the supervision store:
  a hot reload replaced the module and silently zeroed "attempt N of M", letting one conversation pass
  `maxAttempts` again after every dev-server restart.
- **The switch moved off at a run's end is a full `finishSupervision`**, window, watches and armed
  instruction included, with the one sentence; switching on keeps the finished run's outcome (`failed`
  stays `failed`) and its pinned text — a new checkpoint, not a fresh verdict.
- **The parser reads the judge, not the judged.** `findDecisionObject` returns the **last** decision-shaped
  JSON object in the answer. The supervisor teaches workers to print `{"decision":…}` as their last line, so a
  judge quoting its evidence carries a complete, valid decision object *inside* its transcript; the
  first-object scan parsed the worker's own `CONTINUE` as the verdict — a worker suppressing its own
  supervision and a log sentence recording a judgement nobody made. The brief asks the judge to answer
  last, so the last object is the verdict and quoted evidence can only precede it.

The audit's D9 ("the brief understates the coordinator's powers") does not apply to this tree: the brief
that ships is built in `lib/rpc-manager.ts` (`evaluatorCorePolicy` + `evaluatorTriggerPolicies`) and
already tells the judge that a confirmed stalled blocker ends the run, that a silent child is stoppable
("BLOCKED lets the coordinator stop a genuinely stuck child"), and that `unboundedCommand` is evidence,
not a gate. `lib/supervisor-test-mode.test.mjs` pinned the *removed* brief's strings (a pre-existing
failure from base, one of the 23); it now pins the shipped sentences.

**The answer belongs to the evaluator's run, so the coordinator reads it at that run's end.** The report
this pins: "the prompt provided by evaluator is different from the prompt sent by coordinator, and even
if the evaluator session hasn't ended, the coordinator had sent a prompt". Measured on the pair the reader
named: the worker received its coordinator prompt at `19:21:54.988Z`, **0.107 s** after the evaluator's
session was created, and its text ended "The evaluator's read of why the run needed ending: The evaluator
printed no answer."; the evaluator's real `BLOCKED` verdict, with its own `prompt`, was written at
`19:24:26.971Z` — two minutes thirty-two seconds later, and never read. The cause is one await: `send()`
resolves when a prompt is **admitted**, not when the run that answers it is over (the wrapper's own words:
"a prompt admitted as a steer settles its promise in the middle of the run that is streaming"), and the
evaluator's session answers with a **run**. So `lib/supervisor-evaluator-run.ts` owns the sequence, and
three rules are it:

- **An inspection already in flight is finished first.** The evaluator is the worker's one session, and a
  run in flight is deliberately never aborted (`armDeferredEvaluatorClose` above). Sending the new brief
  into it as a `steer` and reading the last assistant message afterwards hands the coordinator the
  **previous** escalation's verdict — an instruction written for a trigger that is not the one in front of
  it. The brief is a `prompt`, and only a prompt.
- **The arm exists before the brief goes in.** The protocol arms on the wrapper's `agent_settled`
  bookkeeping — `noteSupervisorEvaluatorSettleArms`, asked in `notifyAgentRunComplete` beside the owed
  evaluator close, and in `closeEvaluatorWrapper` so a closed evaluator never leaves a protocol waiting.
  A run that finishes while the prompt is being admitted is then not missed.
- **The answer is read from the entries this turn wrote.** The boundary is the transcript's length before
  the brief: an evaluator session carries its earlier inspections, so a verdict for an old trigger is not
  this escalation's answer. A bound that runs out, a brief the session refused, a run that ends with no
  text: all of them are `{ kind: "none" }` — the coordinator sends the worker nothing, ends nothing, and
  prints the absence in the log.

- **The settle wait is a sequence of rounds under one total cap, and an expired armed instruction on a
  live hung run is handed back to the evaluator.** A local model inspecting a 3.9 MB worker transcript
  measured 15m26s (`01a2ae2e`) and 26m (`01a2acde`); a single 600 s settle bound abandoned both
  mid-inspection and answered `{ kind: "none" }`, so the `BLOCKED` verdict each evaluator wrote minutes
  later — with its own next step for the worker — was never read, while the worker sat in one model request
  for 3h12m. `awaitSettle` re-arms the settle report while the run is in flight, up to `maxWaitMs` (six
  rounds), and a round that ends with the run over **reads** the verdict that landed just past the round's
  bound. The liveness notice is one-shot per run, so a stalled escalation whose evaluation produced no
  verdict re-asks the evaluator on `STALL_EVALUATION_RETRY_MS` (`scheduleStallRetry`), bounded by the same
  `evaluatorAttempts` limit as every other escalation, and the expiry of an armed instruction whose
  conversation is **still running** hands the condition to that retry. A **released** wrapper is the
  reader's conversation: its expiry takes the armed record back and lets `closeClosingEntry` close the
  entry, so the retry never pins a conversation the reader left.
  The budget the retry is bounded by is the reader's own: `DEFAULT_SUPERVISOR_MAX_ATTEMPTS` is
  38, Settings › Pi Supervisor carries the number (`supervisor.limits.maxAttempts`, one row,
  written only by `/api/supervisor/limits`), `PI_WEB_SUPERVISOR_MAX_ATTEMPTS` overrides
  it from the environment, and a conversation whose model endpoint is a model server the operator runs is
  **exempt** — `isLocalProviderModel` reads the endpoint (loopback, private/Tailscale, a known
  local server with no endpoint), the grant arrives through `SupervisorHost.isLocalModel` wired in
  `lib/rpc-manager.ts`, and it is read at each escalation so a model switch changes the rule. One
  inspection of a large transcript costs a local server minutes, so a budget counted in hosted
  round-trips is spent by the clock there; a host with no grant is remote and keeps the budget, and the
  runtime log names the exemption when an escalation goes past the number.

Pinned by `lib/supervisor-evaluator-run.test.mjs` (its slow-inspection cases measure a run that settles
after one bound and a run that never settles at all), whose fake session ends its run only when the test
says so, by the stall-retry and armed-instruction-expiry cases in `lib/agent-supervisor.test.mjs`, and by
the source markers at the end of `lib/agent-supervisor.test.mjs` (`sendPrompt: (message) =>
judge.send({ type: "prompt", message })`, the arm, and no `steer` in the evaluator's path).

**A stalled run is ended by the coordinator on the evaluator's confirmed blocker, and the instruction
follows the run.** A stalled trigger has a third outcome: a confirmed `BLOCKED` that carries **its own
next step** ends the worker's run (`intervention: "stop_run"` is the evaluator's request and asks for it
explicitly; a `BLOCKED` with a `prompt` and no `intervention` field is enough, and `CONTINUE` is what
protects the command). The
rule used to be narrower and it is worth its own paragraph below; the short form is that the app cannot
tell a hung build from a hung script by reading the command's arguments, and a gate that demanded that
proof left the confirmed-blocked worker unreachable forever. The
report it answers is a worker told to run `sleep 900 && echo woke-up` in the foreground: the evaluator
confirmed it stuck, and the supervisor's instruction sat in the composer's queue for the whole length of
the command — **pi consumes steering only between tool calls**, so a steer into a run a tool call holds is
a row that says `QUEUED · 1` and a conversation that answers nothing. The wire protocol offers no
per-tool-call cancel for a model's tool call (`abort_bash` is the composer's `!` command, `abort_retry` is
a retry backoff), so the only primitive is a run-level abort, and that is the reason the shape is
*abort, then prompt* and never *steer, then abort*: `abort` calls `recallParkedPrompts()`, so a message
queued before the kill is handed back to the reader's composer.

The evaluator keeps no hand. It stays the read-only judge (`PRESET_READ_ONLY`), and
`readSupervisorIntervention` narrows its `intervention` field to `"stop_run"` / `"none"` — a model that
improvises a value reaches nothing. **That field is a request and never the unlock**: `stopStalledRun`
ends the run on a confirmed `BLOCKED` that carries its own `prompt`, because the evaluator is a model
copying a JSON example and a missing field must not strand a blocked worker. The verdict is the authority;
the app's opinion about the command is not.

- Measured, and the reason this is written down: a real `sleep 900 && echo woke-up` run answered
`{"decision":"BLOCKED","reason":…, "prompt":…}` — a correct verdict, written for a locked command, with no
`intervention` key at all — and the coordinator ended nothing. What the evaluator decides, and alone, is
`CONTINUE`: the command is doing useful work (a build, a test suite, the watch mode the task asked for), so
nothing is ended and nothing is sent. **The veto is the protection of healthy work**, and it replaced the
older rule that a **bounded** command is never a stop candidate however the evaluator answers — that rule
was the same one `lib/agent-run-liveness.ts` states for the watchdog's own abort, and the watchdog keeps it
(docs/agents/runtime.md, "The watchdog that says 'no progress for Ns'"). The supervisor gave it up because
`shellToolCallHasBound` answers from the call's `timeout` argument alone: a script that hangs, a request
that never returns, a tool waiting on input that will never arrive are all "bounded" to that reader, so the
narrow gate ended provably-infinite commands and nothing else, and the report "the evaluator said blocked
and the coordinator did nothing" was the honest outcome of a correct verdict. The remaining gates are
`stopStalledRun`'s: the per-conversation
budget (`DEFAULT_SUPERVISOR_MAX_ABORTS` is one, `PI_WEB_SUPERVISOR_MAX_ABORTS=0` removes the ability — a
kill that keeps re-ending a re-issued command is worse than the hang it began with), the host's **granted**
stop, and a run that ended while the evaluator was reading it, which is not ended again.

The two **work thresholds** need hands, because their subject is not the worker's run. A conversation
waiting on a silent background task, or on a child that will not report, has no run in flight — it handed the
work away and is idle — so ending the worker's run is never the surgery. The coordinator stops the thing the
reader's threshold called silent, by the exact id the trigger named: the task through the conversation's own
background-task bridge (the task registry lives in the extension's activation, so the coordinator asks the
same bridge the panel's Stop asks, and the extension's answer is the fact), and the child through
`abortSubagent` — the subagent controller, never a raw abort, because the stop has to leave a terminal result
on the child, free the run table so the parent stops counting it unsettled, and let the report arrive. A
stopped child whose report never lands is a worker held forever by the very thing the supervisor intervened
for. The authority and the veto are the run stop's (`CONTINUE` stops nothing; no instruction, no stop) and
the grant is the host's, per kind. `report_pending` is a child that **finished**, so there is nothing to stop
there — the instruction that helps is the one that tells the worker to read the result that exists. The budget
is its own (`DEFAULT_SUPERVISOR_MAX_WORK_STOPS` = 2 per conversation; `PI_WEB_SUPERVISOR_MAX_WORK_STOPS=0`
takes the ability away), counted into `supervisionSnapshot().workStops`, and the row carries the `stopped`
kind so the conversation says out loud what it ended — a stopped task leaves nothing behind for the reader to
read, and a row that claims a stop the coordinator never made is worse than no row.

**Test Mode is the reader's five-second rehearsal, and it overlays — it never rewrites.** The switch
(Settings › Supervisor, above the Save row; `lib/supervisor-settings.ts`, key `supervisorTestMode`, route
`/api/supervisor/test-mode`) has three positions: `off`, `standin` (the app answers the evaluator's brief
with a forced `BLOCKED` and its own next step, **inside a real evaluator session** the reader can open —
only the model's round-trip is replaced), and `judge` (the real evaluator answers, and its brief says this
is a test). While it is on, every threshold is watched at five seconds and the work-watch floor drops to a
second, because the shipped floor is the task card's own 15-second poll and a 5-second window watched on a
15-second clock is a test that never runs. Three rules make it safe to run. The saved
`supervisorTimeouts` are **untouched** — the overlay is applied where the app reads them
(`getSupervisorTimeoutsForTestSync` in `lib/agent-supervisor.ts`, `lib/rpc-manager.ts` and
`lib/background-tasks/bridges.ts`), so Off puts the reader's own patience back. The mode is read **once per
intervention** and carried in the `SupervisorEnv`, because a mode that flipped mid-intervention stamps a
real stop as a test. And every Test Mode action is stamped: the log carries `[test mode: …]`, the plate
carries the `Test` flag, because a run the supervisor ended, a task it stopped and a child it stopped must
never be mistaken for the supervisor's own decisions by whoever reads the transcript next. The budgets stay
(`intervention: "steer"` ends nothing; `"stop"` ends the stalled run, the silent task and the silent child);
the reader may lift the **budgets** by name (`overrideRefusals`), and the machine-wide kill switches
(`PI_WEB_SUPERVISOR_MAX_ABORTS=0`, `PI_WEB_SUPERVISOR_MAX_WORK_STOPS=0`) are the operator's and are never lifted.
Pinned by the Test Mode cases in `lib/agent-supervisor.test.mjs`, `lib/supervisor-settings.test.mjs`,
`app/api/supervisor/test-mode/route.test.mjs` and `components/SupervisorSettingsSection.test.mjs`.

**The rehearsal is legible where it is read.** `standin` writes two rows into the evaluator's own session
(`lib/supervisor-test-mode.ts`, custom type `pi-web:supervisor-test-verdict`, display-only): what was asked, and
what the app answered — the first row carrying "The evaluator model was not asked", the second carrying the
worker's instruction verbatim. The verdict's `reason` begins with "Test Mode, stand-in judge: the app answered
this inspection in place of the evaluator model", because that sentence is what the coordinator writes into the
conversation and what the worker reads at its next turn: a `BLOCKED` that reads as a model's considered
judgement is a fact the reader carries away wrong. The coordinator's row carries `testMode` in its `details` and
wears the `Test` plate in its head (`components/MessageView.tsx`), and the first line of its text names the mode.
In `judge` mode the real judge gets three extra brief lines — the exercise, the ban on inventing a blocker, and
the reminder that its `BLOCKED` with a prompt is what lets a run, a task or a child be ended — and the evaluator's
row keeps its `· Test` title suffix for the life of the pair, because a row born under the switch is a row the
switch created.

**The judge's brief describes the coordinator's powers as they are.** The brief is the evaluator's manual for
what its verdict does, and three of its lines were written before the coordinator had hands: they told the judge
that a background-task or subagent trigger ends nothing, and that a `BLOCKED` releases a run only when
`trigger.unboundedCommand` is true. Both are false now, and a judge told its verdict is inert answers
`CONTINUE` out of caution. `unboundedCommand` stays in the trigger as a fact to weigh — a shell command with no
timeout that nothing will ever stop is genuinely locked — never as the gate.

Pinned by `lib/supervisor-test-mode.test.mjs` (the verdict per trigger, the rows in the evaluator's session,
the brief's stated powers), the stamp case in `lib/agent-supervisor.test.mjs`, and the Test Mode case in
`lib/supervisor-notice.test.mjs`.

**The ability is a run in flight; the watchdog's own bound fact stays its own.** `isSupervisorAbortable()`
is now `alive && !closing && isRunning()` — the wrapper's safety on the kill, not a second opinion on the
verdict. It used to read `stallUnboundedCommand`, the fact the watchdog stores from the same `toolWatch()`
read that justified the escalation (recorded at the notice, never re-derived, because `toolWatch()` answers
for an instant and the evaluator replies a minute later). That fact is **kept** for the watchdog's own
unbounded-command rule, and it is no longer the supervisor's gate: a rule the coordinator cannot evaluate
truthfully is a rule that refuses the real cases. The host's half is **both** capabilities: `canAbort` and `abort` are required
together, the call is never optional-chained (a host that grants `canAbort` and ships no `abort` used to
optional-chain into nothing while the coordinator logged a stop it had not made and armed an instruction
for a run that was never released), and `abortRunForSupervisor` **rejects** for a run that is not in flight
for the same reason — a no-op that answers success is a false log line. Every refusal prints the gate state
(`running=… abordable=… budget=n/1`), because "the coordinator didn't come out" has to be answerable from
the runtime's log alone.

Two shapes make the kill safe, and both are easy to lose in a later refactor. **`abortRunForSupervisor` is
not the reader's Stop**: it takes none of `abort`'s user-facing side effects — no `forceShutdownOnIdle`
(Stop arms the wrapper's forced teardown because a run that ignores an abort may never unwind, see
[sessions.md](sessions.md); a supervised conversation is being handed a prompt, not abandoned), no
`composerQueue.pause()`, no `recallParkedPrompts()` (the reader's queued prompts stay in the server's
queue — a coordinator that emptied them took back work nobody cancelled). It keeps what the unwinding needs:
the extension UI's abort, the MCP preflight withdrawal, and `inner.abort()` inside `withFinalIdleReset`, so
the run closes with its own `agent_end` / `agent_settled`. And **the killed run is not the reader's Stop**:
the first aborted run end after the arming is *claimed* as the coordinator's, which is what delivers the
instruction; a later aborted run end is the reader pressing Stop and `finishSupervision` takes the arming
back, named in the log. Without that split every supervisor kill read as "the run was stopped", finished
supervision, and left the worker holding the same task with no word about why its command disappeared.

The kill is the half that frees the run; **the prompt is the half that stops the loop**, because a worker
whose command was ended from under it re-issues the same command — the task has not changed. **The
instruction is the evaluator's own text, verbatim, and the coordinator adds no advice of its own.** It used
to be the other way round: a long fixed template with the evaluator's advice as its tail, so the worker read
boilerplate first and only boilerplate when the advice was lost. What the coordinator contributes is the
fact the evaluator cannot see — the tool, the command text and the newest `toolCallId` of the call it ended
— plus the bounded-re-issue rule **only** where the evaluator's own instruction did not already state it,
because repeating a rule the worker was just given reads as two authorities. A verdict that named no
instruction **ends nothing** — the stop exists to carry the evaluator's words, and the coordinator kills no
run to deliver advice nobody wrote; the row and the log name the refusal, and the verdict still reaches the
reader. (`buildStallStopContinuation` keeps the shape it would write for a stop whose verdict carried no
`prompt`, and says plainly "It wrote no instruction of its own, so follow the coordinator's …"; nothing
puts a sentence of the coordinator's in the evaluator's mouth. A **refused** stop — no grant, no budget, a
run that ended, a wrapper that rejected — falls through to the row and the armed instruction, so a stop the
host will not take never swallows the evaluation.) That is why the liveness report now carries `command` (truncated to
`MAX_LIVENESS_COMMAND_CHARS`) and `toolCallIds`: "the `bash` call was ended" is not a fact a worker with
four bash calls can act on. Delivery is at a checkpoint the coordinator already has — the killed run's own
end report, `noteConversationQuiet`, the extension's frames — with the switch re-read live, and a reader
who switches the conversation off takes the armed instruction back. Pinned by the stop cases in
`lib/agent-supervisor.test.mjs`, including "a bounded command is ended on the evaluator's confirmed
blocker with its own next step", "the evaluator's CONTINUE is the veto: a quiet bounded build keeps running",
"a confirmed blocker that wrote no next step ends nothing, and the refusal is named", "a refused stop still
delivers the verdict", "the budget refuses the
second", "a stop the wrapper refuses takes its own arming back, and the verdict still reaches the reader", "an evaluation that produced no
verdict ends nothing, sends nothing", "the worker is sent the evaluator's words, verbatim" and the source
markers that keep the narrow abort from growing back into the Stop path.

The evaluator's answer is parsed in `lib/supervisor-evaluation.ts`, out of `lib/rpc-manager.ts`, because it
is the whole interface between a read-only judge and a coordinator that ends runs, and because a model's
output is not a format. The rules: take the JSON when it is there (a string-aware brace scan that accepts
the first object carrying a `decision`, with `instruction` / `advice` accepted as aliases of `prompt`), and
**take the prose when it is not** - a paragraph is a readable verdict, so it becomes the instruction. A
BLOCKED verdict that named no next step carries `instruction: null`, and an answer that is not there is
`{ kind: "none" }` - **no verdict**, so nothing is sent and nothing is ended. The contract ships no default
instruction: coordinator-written advice handed to a worker as the evaluator's is the report "the prompt
provided by evaluator is different from the prompt sent by coordinator", and the empty answer that used to
produce it was an evaluator that had not been allowed to finish
(`lib/supervisor-evaluator-run.ts`, the timing half of the same interface). Both halves are measured
failures. `indexOf("{")` to `lastIndexOf("}")` died on an evaluator that quotes `{ "timeout": null }` in its
prose, fences its object, or closes with a sentence, and the worker's prompt then read *"The evaluator's
read of why this needed intervention: The evaluator returned no valid JSON decision."* while a precise
instruction about the aborted command sat unread in the evaluator's own session. The prompt's shape follows
from that: `buildStallStopContinuation` puts **the evaluator's instruction as the payload**, and keeps the
coordinator's own words to the fact the evaluator cannot see - which call it ended, named by tool, command
text and `toolCallId` - adding the bounded-re-issue rule only when the evaluator's instruction did not
already state it, so the worker is never handed the same rule twice from two authorities. Pinned by
`lib/supervisor-evaluation.test.mjs` (fenced, quoted-braces, prose-only, empty, unknown decision word),
`lib/supervisor-evaluator-run.test.mjs` (who may read the answer, and when) and the payload cases in
`lib/agent-supervisor.test.mjs`.

**A bound may cut; it may never cut silently.** Every field the parser keeps is bounded
(`MAX_REASON_CHARS`, `MAX_INSTRUCTION_CHARS`, `MAX_PROSE_CHARS`), and a bare `slice(0, 600)` shipped a worker
the sentence `…the worker has no instruc` — a real BLOCKED verdict ran 637 characters, so the reason in the
worker's prompt stopped mid-word with no sign that the evaluator had said more. `boundText` is the rule now:
cut at a **sentence end** inside the window, failing that at a **word end**, never mid-word, and always leave
`TRUNCATION_MARKER`, so a partial verdict never reads as a complete one and the evaluator's own session stays
the place the full read is opened. The bound sits above what a real verdict writes, and the brief names the
budget to the evaluator so the cut is rare. The brief closes the other contradiction that same run exposed: a
`"prompt"` writing that the coordinator ended the command "as the user requested" is sent verbatim under a
first sentence saying "ended by the supervisor, not by the user", so the evaluator is told never to claim the
user's authority.

**A clock a caller named is never overruled by Settings.** The liveness tick reads the Settings › Supervisor
clocks live — that is what makes a change take effect on the next beat — but it reads
`livenessNoticeOverride` / `livenessToolNoticeOverride` first: `null` means the session named none and the
installation answers for it, a number is that session's rule, and `0` is a named clock meaning "never". The
supervisor's **evaluator** names `0` for all four clocks, because a read-only judge whose inspection is a
long, silent, deliberate run is not a conversation to surveil; with every clock named `0`, `livenessWatchOff`
is true, so no timer is armed and no notice, escalation or stop comes from that layer for it. The override
fields were assigned in the constructor and read by nothing, which made the evaluator's own 2m32s inspection
a "stalled run" with a card on its row — the coordinator watching the coordinator.

**A check that is owed needs a checkpoint that can reach it, and the SDK's `agent_settled` is not one.**
The coordinator never re-asks on a timer of its own — that is the point of the owed check — so the
conversation's wrapper owns the moments that ask, and it asks at every moment the conversation becomes
able to take a prompt: the RPC prompt's **release** (`finishPrompt`, when `pendingPromptCount` reaches
0), the **end of a compaction** with nothing parked behind it, and the end of the turn a finished task
woke. All of them go through one method, `noteConversationQuiet()` → `onConversationQuiet` →
`noteSupervisedConversationQuiet`. `agent_settled` fires **before** the prompt that started the run
settles, and that prompt's admission keeps `isRunning()` — and so the supervisor's `canSend` — true
through the whole settle broadcast, so the check that run's end records is refused there as "cannot
take a prompt". A conversation with subagents or background tasks is asked again by their frames; a
plain conversation has no frame that will ever arrive for it, so with only the settle as its checkpoint
its check stayed owed for the rest of the session and **the supervisor never came out** for the common
case the switch exists for ("the session finished, the supervisor's on, nothing happened"). The same
rule applies to a conversation whose work was done by subagents: the supervisor's `noteSupervisedRunEnd`
is asked **before** the report-run exclusion that mutes the announcer (`takeSubagentReportRun`), because
a report run is a real turn of this conversation — the completion of what its subagents were doing — and
`subagentsRunning` keeps the check owed for every report before the last one.

**The run a finished task woke arms its own check.** The wake branch of `notifyAgentRunComplete`
skips the completion listeners on purpose — the card is the announcer of a machine-woken turn —
and skipping them used to skip supervision with them: the wake run is very often the last run
there ever is (the worker answers the finished build, starts the rebuild, ends with "I'll
continue when the notification arrives"), and its end was only a *checkpoint* for checks older
runs owed. When those runs' ends were swallowed by the report-run gate, nothing was owed and the
supervisor stayed silent exactly where the switch exists to speak (session 01a27b67, 2026-12-15:
the runtime log holds no supervision sentence for the session — armed, deferred, skipped, expired
— because nothing was ever owed). The wake branch now arms the run's own facts — outcome, final
text, `backgroundWorkStarted` — through `onWokenRunSettled` → `noteSupervisedRunEnd`, and only
then asks the quiet checkpoint; the announcements stay skipped, the coordinator's work gate
defers the check to the task's settle frame, and with no settle frame the work watch escalates.
Pinned by `lib/rpc-manager-woken-run-supervision.test.mjs` (the arm, the plain run's non-arm,
the note's expiry) and the deferral sentence in the `coord-bg-started` case of
`lib/agent-supervisor.test.mjs`.

**A due run-end check revives the conversation; the reader's click is not the checkpoint.** The paragraph
above owns when a check asks; this owns who answers it. The release of a page (the five-second grace, the
ten-minute idle timeout, the memory valve) takes the wrapper and leaves the owed check and its timer on
the entry, and the only checkpoint that ever reached a closed conversation was the reader re-opening the
page — measured: a run ended at 20:29 on the 60-second "Worker finishes a turn" delay, and the follow-up
was delivered at 20:44, at the instant of the click. A due check that finds the entry `closing` now asks
the conversation to be re-opened in the runtime process — `revive` on `SupervisorHost`, the same
`startRpcSession` the evaluator's record uses, in the process that owns `globalThis.__piSessions` — and
that start's own `registerSupervisedHost` delivers the follow-up on schedule with no page open. One
attempt per owed episode: a refused revive keeps the old rule standing — the check stays owed, the retry
spins harmlessly, and the reopen reclaims it. A chat, a side chat, a subagent run and the supervisor's
own evaluator have no `revive` at all: the coordinator never wakes them. Pinned by the revive cases in
`lib/agent-supervisor.test.mjs`.

**The dot is on the new-session page, and the composer's Send disc wears its ink.** A conversation with
no id has no supervision record — the record is keyed by the session id — yet the reader asked to
control that state **before the first prompt**, so the header renders the dot for `showChat && !pageOpen`
and passes `selectedSession?.id ?? null`. There the dot is **not inert**: it reads and writes the
browser's **in-memory** choice for the conversation about to be born
(`lib/new-session-supervisor.ts`, one module slot, never a pref, never
`pi-desk-conf.json`; the page's first paint is the default, so a server render and the first
paint agree, and — like the server's record — only "off" is sent). Supervision is **always
on** for a new session: the dot opens on, and a switch-off is a choice about the composer on
screen, nothing more. The dot is handed the page's fresh composer key (`newSessionDraftKey`)
so a new page always opens on — the reset runs in a **layout** effect, before the first paint,
so the dot's ink (the Send disc's ink) never paints a frame of the previous page's choice —
and the choice is forgotten when the dot unmounts, so switching to another session or a page
such as Scheduled and back always finds the switch on. Only a session actually started from
the page carries the switch-off into its record, read at the instant the session is created
(`readNewSessionSupervisor`) and agreeing with the dot and the Send disc. `hooks/useConversationSupervisor.ts` answers a
`null` id from `useNewSessionSupervisor()` and POSTs nothing, and because a local answer needs no server
the hook reports it `synced: true` with `saving: false`: the dot paints real ink, never the neutral
"reading" ink, and it never wears `failed`. The choice reaches the server with the id that mints the
conversation: `hooks/useAgentSession.ts` puts `supervisor: false` (only off) in the `ensure_session`
body, and `app/api/agent/new/route.ts` strips the field from the command forwarded to the session and
writes `set-supervisor` for `realSessionId` before any run of that conversation can end — so the
conversation is unsupervised from its first run, and the dot's ink never promises what the record denies.
A record that will not write never breaks the session: the conversation keeps the app's default
(supervised) and the dot reads the record. A page (Settings, Artifacts, Scheduled) names no conversation,
so it renders nothing. The dot's own ink is published as
`data-supervisor` on the **document root** (`on`/`off`/`pending`/`failed`, computed in the cascade's
order: failed over the record-not-read over the record; a flip in flight publishes the record's own
answer, because it is painted at once) and `--composer-send-ink` maps it to
the dot's own token — `--supervisor-on-ink` (the asked-for `#cdc12d`), `--supervisor-off-ink` (the
neutral `--text-dim` at 60%, i.e.
**40% shallower**), `--border`, `--warning` — which `.composer-send-button`
and the compact tier's `.chat-composer-actions > .native-primary-button` both take, in the idle, queue,
running-Stop and disabled states and on hover, with no media query in the rule. The **root** is the
scope that reaches every composer (the dock's card, the row's "Edit from here" card, the quote dialog's
compact box, a side chat — some are portalled), and the token is declared once per state, so the pair
cannot drift and no component carries a colour. The disc's **glyph** has its own per-state token
(`--composer-send-glyph-ink`): the on fill is a light yellow, so its glyph is the palette's dark
olive (`--supervisor-on-glyph-ink`) in **both** modes, while the faded, neutral and warning fills keep
`--accent-contrast`. The glyph on the disc names what is running (a subagent,
the task list, the plain square); the **background** says whether the conversation is watched, and a
running subagent or running background tasks never repaints it. Pinned by
`components/AppShell.supervisor.test.mjs`.

Pinned by `components/AppShell.supervisor.test.mjs` (position on the title's own row and before its
text, never a child of the bar's row, the dot button's
attributes, the ink and size tokens, the state's path to the announcer, the bounded request that
carries the flip, and the whole new-session hand-off: the dot is never `disabled`, the `null` id answers
from the pref, the pref is read in the create call, the route writes the record with the minted id) and measured in Chromium and
WebKit by `e2e/topbar-supervisor.mjs`: the dot's box equals the title's font-size, its computed
colour equals the file header's live dot, **the off dot computes to the neutral ink at 60% — 40%
shallower, and not the full-strength neutral ink**, it sits before the title and rides the **title's** line and
not the band's centre, and
the target is 24px/40px at the two tiers; the ink's computed transition is **0s** and the box computes
to no background **under a pointer**, and the in-between states are the blank of a record not read, the
target's ink painted at once with the breath over it, and the warning ink over the pressed state — with
a demoted pass (a 6px dot in a literal green, and a
literal green painted over the unconfirmed flip) that
must break, so the measurement cannot pass by being blind.

The header is **one band with the right panel's tab strip**. `--app-topbar-h` (declared
next to `--panel-header-h`) carries the strip's **38px**, and the bar takes the token: the
two rows meet at the window's top and are read against each other, and the bar's 48px
beside the strip's 38px read as a taller shelf over a shorter one. The token lifts to
**48px** for a thumb (`pointer: coarse`) and at `max-width: 640px`, where the strip's own
rules already go to 48px, so the pair stays equal on a phone and in a narrow window; the
installed app's bar is `calc(var(--app-topbar-h) + var(--app-safe-area-top))`, so a
home-screen phone keeps the 48px tier with the notch added on top. The session title is the
label that gives to the shorter band (`--fs-small`, one step under `--fs-body`); the
actions' 34px row, its 28px chips, the project row and every glyph keep their sizes —
measured in a live page: 38/38 with a 12px title, 34px actions row, 28px chips, no
`scrollHeight` overflow. Pinned by `components/AppShell.topbar-branch.test.mjs`. The
sidebar's own `.sidebar-controls-row` stays 48px (it hosts the traffic lights), so the
sidebar's chrome buttons ride a taller row than the two bands beside it — untouched on
purpose, and the first thing to raise if the three top rows are ever asked to line up.

The row's room is `.app-topbar-title`, and the bar's actions push with
`margin-left: auto` — an auto margin takes the free space before `flex-grow` does, so
the column is sized by its **own content** and every cap on it truncated the row: 420px
at desktop, then 240px at 1120px and 160px at 900px, which is how a 960px window ended up
showing `pi-desk  fe…`. The caps are gone (`max-width: none`; `min(72vw, 560px)` at
900px, `min(78vw, 420px)` at 640px) and the session title is the label that gives way:
`width: 0; min-width: 100%` keeps the title's text out of the column's intrinsic size, so
the project row is what sizes the column and the title is what ellipsizes.

Nothing in the row grows. The branch is `flex: 0 1 auto`, not `flex: 1 1 0`: a growing
branch filled the column and shoved the clock and the subagent counts to the far edge —
measured 320px from the branch's words, in a row whose project is six characters. Labels
that take their own width sit together (the clock 12px behind the words) and the branch
is still the first to shrink. A phone keeps the row on one line (`flex-wrap: nowrap`
at 640px): three stacked header lines are worse than an ellipsized branch, and the tip
below carries the whole name. The project keeps `min-width: 5.5em` (5em on a phone).

The branch is a control, `components/TopbarBranchChip.tsx`, not a label with a native
`title`: hover and focus on desktop, a tap on a phone, and the app's tip appears under it
with the **whole branch name** — the branch tip shows the branch and nothing else. The
project label in front of it is a control too, `components/TopbarProjectChip.tsx`, and its
tip is:

```
Path
/Users/lynx/Documents/github/pi-desk
Click to copy
```

so the folder the session works in is one tap from the label that names it. **This pair is
one control on every device.** The project chip used to change shape on a phone: given the
app's projects, its tip became the sidebar's whole project list — on the user's machine 22
folders, a column taller than the phone, hung under a label the row had cut to one letter
(`p`, wearing the checkout glyph). A tap in that crowded row answered with a screen-covering
menu, and the report was "I click the branch and a menu pops out". The phone now gets what
the desktop gets: the same tap, the same `Path` tip, the same size. Projects are switched in
the **sidebar** (the header's own first button opens it on a phone) and in the **Git panel's**
repository switcher; the header's row is labels and tips. **A chip's floor is its glyph, never a
letter.** Each chip clips its own content at its right edge, so a chip narrower than the icon it
leads with paints *half* an icon — measured on a phone as a branch name reduced to a sliced branch
glyph beside `sa…`. So both chips carry `--topbar-chip-glyph` (11px — the row's type size, the
number the row's `1em` glyph rule sizes them at) and
`--topbar-chip-pad-x` (4px, 7px under a thumb, declared where the padding is declared), and both
the chip and its button take `min-width: calc(var(--topbar-chip-glyph) + var(--topbar-chip-pad-x) * 2)`.
The phone's and `data-compact`'s `min-width: 0` releases the **label**, which may ellipsize to
nothing because the tip carries the whole name and path; the glyph and its tap target never do, and
the label-only project (no icon) keeps a `1.5em` floor because it has no glyph to protect. The row's
labels give way in order —
`.app-topbar-branch--chip { flex-shrink: 4 }` makes the branch the first to ellipsize so the
project keeps a readable name beside it (a shrink weight, never an intrinsic size: the row's
overflow floor is unchanged, which is what the `min-width: 0` floors exist to protect). Pinned
by `components/git/panel-reports-2.test.mjs` (2) and `components/AppShell.worktree-project.test.mjs`.
Both share the
plumbing in `components/TopbarTip.tsx`: `role="tooltip"`, `--z-popover`, repositioned on
reflow, closed by Escape or a tap elsewhere, and a touch pointer is ignored by the hover
handlers so a tap does not fight it. A tip is placed at a fixed spot under the label it
explains, so its entrance **rises and fades and never scales**: it has its own
`app-topbar-tip-in` / `app-topbar-tip-out` keyframes (a `translateY` with `--tip-shift`, from
`--tip-origin-x`) and must not adopt the shared `app-pop-in`, whose `scale(0.985) → 1` from
`top center` swept the tip's own edges outward as it grew — the context tip, the row's last
control on a phone, "popped out and then moved left slightly". `place()` is asked of the tip's
**layout box** (`offsetWidth`/`offsetHeight`), never of `getBoundingClientRect()`: a rect taken
mid-animation is a narrower box than the tip is, and the viewport clamp computed from it lands
the tip in the wrong place the moment the animation ends. The placement follows the tip on a
`ResizeObserver` (the context tip's `Window` row appears with the reading), and `origin:
"left" | "right"` names the edge that belongs to the control — the edge a width change keeps
where it is. **The tip's value never ellipsizes** — the surface is
`min(70vw, 420px)` and its text wraps (`white-space: normal; overflow-wrap: anywhere`), so
a long branch name and a long path read complete on a 390px phone; the tip exists to carry
what the row could not fit, so cutting it in the tip defeats it. The native tooltip this
replaced showed a raw key in Safari (`chat.gitBranchTitle`, missing from every catalogue —
the tip's labels are keys in all three locales now, and `lib/i18n/registry.test.mjs` keeps
the locales in step) and on a phone a native tooltip never opens, so the full name was
unreachable exactly where the row cuts it.

**A click copies the value the tip is showing, and on a phone a tap is that click.** The project
label's click puts the working folder's path on the clipboard and the branch label's click puts
the branch name there — each chip copies exactly what its own tip names, never the neighbour's
value. These are the words typed outside the app (`cd`, `git switch`, a PR's base, a path in a bug
report), and the header cut the branch label first, so it was the worst thing in the row to
transcribe by hand. `useTopbarTip({ activate })` owns the rule and it has no device branch: the
action runs for a mouse and for a finger alike, and a keyboard's Enter (no pointer type) is a click
too. The phone used to be exempt — `event.pointerType === "touch"` only toggled the tip's pin, on
the theory that a copy there would trade a name the reader cannot see for a clipboard they cannot
see — and that is exactly what reached the user as *"when I click the branch name and the project
name on my phone, nothing happens"*: a tap spent itself opening a tooltip and answered no gesture.
A tap on a chip with an action now **pins the tip open** (`setPinned(true)`, never a toggle: the
`Copied` line is a row of that tip, and a tap that closed it would hide its own answer) and runs
the copy — and the pin is asked of the **device**, not only of the pointer: **WebKit dispatches a
tap's `click` as a plain `MouseEvent`, never a `PointerEvent`** ([WebKit bug 239810](https://bugs.webkit.org/show_bug.cgi?id=239810)),
so on iOS Safari `event.pointerType` is `undefined`. A rule that asked only `pointerType === "touch"`
sent the iPhone's tap down the desktop's branch: the copy ran, the tip never mounted, and the report
was *"the tip still didn't show up when I click on my mobile Safari"*. `deviceCanHover()` asks
`matchMedia("(hover: hover)")`; a device that cannot hover has no way into a tip except the tap, so
the tap pins it, and a touch pointer pins it on a device that can. Chromium's phone tap reports
`pointerType: "touch"` and cannot see the WebKit case, so `e2e/topbar-project-row.mjs` launches
**WebKit** as well as Chromium on a 390px touch viewport. A chip with **no** action (the context
ring) keeps the tap's toggle — for it a click is only the way in. `activate` returns `false` (or throws)
when the copy did not happen, and then the tip shows **nothing**: `Copied` is a claim about the
clipboard and is never printed for a copy that failed. The answer is a row of the tip that is
already open (`.app-topbar-tip-copied`, `--success`, `COPIED_NOTICE_MS`), never a toast over
the conversation, and the row is not a `.app-topbar-tip-value` — the e2e measures one value row
per tip, and a sentence dressed as a value would be a second path in a branch tip. The promise
(`.app-topbar-tip-hint`, `chat.tipClickToCopy`) is rendered by `showHint`, and a chip that has an
`activate` passes it unconditionally: after the phone fix the gesture is real on every pointer, so
the hint is true everywhere (`!useCoarsePointer()` gating it was the old exemption's visible half,
and a phone rendered no hint for a tap that copied nothing). The composer's branch chip is a *switch* (the name opens
the branch menu) and keeps that meaning: only the header's labels copy. Pinned by
`components/AppShell.topbar-branch.test.mjs` (the copy wiring, the refused copy, the tap that
copies on a phone, the `(hover: hover)` pin, the keys in all three locales) and measured by
`e2e/topbar-project-row.mjs` (Chromium **and WebKit** on a 390px phone: the tip opens, the value
reads complete, the `Copied` row lights, the clipboard holds the name).

**A worktree is a checkout of its project, not a project of its own.** Working in
`tab-to-find-worktrees/fix-wt-test-first-click-delayed-scroll`, the header and the composer
said `fix-wt-test-first-click-delayed-scroll`, which is a folder name the user never chose
and which names no project. Both now read the repository the folder belongs to
(`hooks/useProjectBranch.ts` → `useProjectIdentity(cwd)`, whose `readProjectIdentity` is
exported and unit-tested): the label is the project's display name
(`getProjectDisplayName(projectRoot, availableProjectRoots)` — the same resolution every
project name uses, so duplicate basenames stay disambiguated), and the glyph in front of it
is `WorktreeIcon`, the checkout glyph, in the header
(`TopbarProjectChip`'s `isWorktree`) and in the composer (`ComposerProjectChip`'s
`isWorktree`, fed by `ChatWindow`'s `composerProjectRoot` / `composerProjectIsWorktree`). A
session carries both from its file (`SessionInfo.projectRoot` / `isWorktree`); a fresh
composer resolves them from the folder it points at, so the pair agrees with the branch chip
beside it. Only a linked worktree takes the glyph and the project name — a normal checkout
keeps its folder name, because there the folder *is* the project. The worktree's own path is
not lost: the project tip's `Path` row is `visibleProjectCwd`, the folder being worked in,
and the branch chip names the branch that lives there. **The project row is the chip that
says which folder this is**, so it is the one that wears the checkout glyph; the branch chip
beside it always wears `BranchIcon` (see the next section). `components/AppShell.worktree-project.test.mjs`
pins the resolution and the four places it is worn; live on the user's repository it reads
`tab-to-find` + the checkout glyph in the header and the composer, with the menu listing
every branch of the repository.

The row ends with the context ring, `components/TopbarContextChip.tsx` (last turn's move out
of the composer's control strip). Its tip is the numbers and **nothing else**: `Context
usage` over `37.6% ctx · 161.8M tok · $0.123` and `Window` over `400k / 1.0M`, both from
`lib/context-usage-summary.ts` so the accessible name, the tip and the stats panel say the
same sentence. A "Session stats" row inside the tip was removed: a control inside a readout
turns a label into a target the pointer has to aim at, and the panel already has its way in
through the chat's usage command (`onSessionStatsPanelOpen`, `hooks/useAgentSession.ts`).
With nothing to report the chip renders nothing, so an empty ring never reads as a spinner.

**The chip is never gated on the live reading.** `contextUsage` comes from the runtime's
`get_state`, so it is `null` for every conversation the runtime does not hold — a completed
session opened from the sidebar, a subagent run, a side chat, anything after the runtime
restarted — and for a model whose limits the registry does not know. Gating the ring on it
made the header's context info appear on one conversation and vanish on the next, which is
read as a lost feature, not as an unknown. `components/AppShell.tsx` therefore hands the chip
`headerContextUsage`: the live reading, else `sessionStats.contextUsage`, whose token and cost
totals are read from the session file on every read, live or not (the same order the Session
stats card's `Context` row has always used). `contextUsageSummary` builds the sentence from
what is known — `37.6% ctx · 161.8M tok` with the fullness, `161.8M tok · $0.123` with only
the totals — and while no percent is known the ring is the neutral outline it is (unfilled,
35% opacity), never a spinner and never a zero. `null`, and so no chip, is left for the one
state with truly nothing to say: a conversation that has never run. The `Window` row stays a
second row that appears only with a known window; a row that announces an unknown is a row
that answers no question.

**A completed conversation has a context reading too.** For a conversation the runtime does not
hold, `GET /api/sessions/[id]` answers `contextUsage` beside `stats`, rebuilt from the session
file by `lib/session-context-usage.ts` on pi's own rules — the last trustworthy assistant usage
(`usage.totalTokens`, else the four parts; an aborted or errored turn measures nothing) plus an
estimate of everything appended after it, and after a compaction only an assistant that answered
**after** the latest compaction is trusted, with the size `null` until the next response. The
window is the one number the file does not carry, so it is resolved from the user's
`models.json` (its `modelOverrides`, then its custom model entry) and then from pi's built-in
catalog — the source the live session's registry uses. `hooks/useAgentSession.ts` seeds the ring
from it, and the live `get_state` read that follows is authoritative, so the file's number never
overwrites a live one. Where nobody states a window the reading is `null` and the ring shows the
totals: the percentage is the one number that is never invented. The port is needed because the
SDK's `estimateProjectedContextTokens` is not exported; keep it in step with
`core/compaction/compaction.js` and `AgentSession.getContextUsage()` on SDK bumps, which
`lib/session-context-usage.test.mjs` pins.

**A narrow row cannot push the ring out of the clip.** The chip is the row's last control and
wears `flex: 0 0 auto`, and the row is clipped by the title column, so a label with a shrink
floor (the project's `5em` on a phone) drove the ring, the clock and the counts past the clip
— the context info "disappeared" exactly on the narrow headers. The phone tier
(`max-width: 640px`) and `data-compact` give the project and the branch floors of `0`: the
labels ellipsize down to their icons, the tip on tap carries the whole name and path, and the
controls that cannot shrink always stay in view. `components/AppShell.topbar-context.test.mjs`
pins the fallback, the summary-only gate and both floors; `lib/context-usage-summary.test.mjs`
pins the sentence built from totals alone.

**The row's order is `[folder] project  [branch] branch  [robot] ✓2 ⚠1 ↻3  [side] 2 ↻1
[clock] 11m5s  [context]`.** The counts of the family's runs come right behind the branch —
they are the state of the work — and the clock is the tail of that state, with the context
ring last. The clock used to sit in front of the counts, so the row read as a header that
ended with a label.

`components/TopbarSubagents.tsx` is the family's chip: **one button, two groups**. A family
holds two kinds of member (ADR 0007, `lib/session-family.ts`), and `countSubagents` /
`countSideChats` read them apart — a delegated run and a conversation the user opened are
different facts, and "6 runs" that mixes them says nothing a user can act on. Each group
leads with the glyph its kind already wears elsewhere (the Agents panel's head, and the
side-chat bubble `components/SideChatIcon.tsx` draws for the composer, the sidebar, a tab
and the panel), so the row reads
`[robot] ✓2 ⚠1 ↻3  [side] 2 ↻1`. Both groups open the same panel, so they live in **one**
control: two `<small role="button">` neighbours would be two targets for one action and two
tab stops on a phone, and the accessible name is both sentences joined.

**The kind's head is one drawing, the state's head is another.** The chip's leading robot
is the app's subagent head — the same `<rect x="5" y="7" …>` + `M9 11h.01M15 11h.01M9 15h6
M12 7V4M10 4h4` the sidebar's subagent row, the Agents panel's rows and the
Settings › Agents icon draw. It used to be a second robot (an antenna ball with vertical-bar
eyes) ten pixels from the first, so the same delegate read as two different things. The
running bucket keeps its own lit-eyes head (`AgentRunningIcon`, the pulsing one the Agents
panel imports at row size): merging the two would make the chip's leading glyph and its live
count one shape, and the row would stop separating "this family delegates runs" from "one of
them is going right now". `AppShell.topbar-branch.test.mjs` asserts the head's paths match
the sidebar, the panel and the Settings icon, and that the running eyes stay `M8 13h2` /
`M14 13h2`.

**The leading head is the row's type size (an 11px box), like every other glyph in the line — and its
viewBox is cropped to the artwork, because the box is not the ink.** It used to be drawn well above
the buckets (19px): at the buckets' size the head read smaller than the count beside it, so the row's
label looked like one more bucket, and the user asked for that head a little bigger. The next request
reversed the size and named the rule: "all the icon on the second line should be the same font size as
the extra info text" (2026-08), so the row took the `1em` glyph rule. Equal boxes then exposed the
last oddity: **this glyph's artwork fills only 14 of the 24 units it is drawn in** (the rect is x
5–19, y 7–18, the knob at y 4), so an 11px box painted 6.4px of ink while the folder (20 units), the
branch, the clock and the running head (18–19) paint 8.25–9.2px — "the subagent head icon now is
pretty smaller than other icons". The crop is the fix: `viewBox="3 2 18 18"`, the 14-unit head
centred in an 18-unit window, 8.56px of ink, in the row's band, with the paths unchanged (the sidebar
row, the Agents panel and Settings › Agents draw them in the full 24 box). **The stroke belongs to the
viewBox:** 1.4 on an 18-unit window paints the row's 0.87px line — exactly what 1.9 painted in the
24-unit one — while 1.9 on the crop paints 1.16px and turns the head bold beside the side-chat bubble.
The head no longer towers over the labels, and the pill is the row's height again (the 19px head made
it 21px tall in a 17px row). The state glyphs — the check, the stop, the running head — and the
side-chat bubble are the same size: a bucket's glyph belongs to the number it counts, and
`AgentRunningIcon` is the Agents panel's row glyph at its default size. `placeAgentsPanel` reads the
chip's live box, so the card follows it whatever the chip measures. The test pins the head at
`width="11" height="11"` / `viewBox="3 2 18 18"` / `strokeWidth="1.4"` and forbids the 24-unit box and
the 1.9 stroke that came from it, the row's `1em` glyph rule, and the running head's
`{ size = 11 }` default, so the next tweak cannot grow the buckets by accident.

**No rule is drawn between the two groups.** A vertical divider inside a single control
reads as two controls, which is exactly what the row looked like; the 10px gap plus each
group's own leading glyph (robot / the shared side-chat bubble) is what separates them.
`components/AppShell.topbar-branch.test.mjs` asserts the sibling rule carries
`margin-left: 10px` and **no** `border-left`, and that no
`.app-topbar-family-group--side::before` exists.

**The chip and the ring are gray at rest and lit under the pointer.** An accent glyph and
an accent ring sitting at the end of a row of muted labels read as two live controls that
answer to nothing, and the chip that opens the Agents panel had no pressed state at all —
no answer to "is this clickable". So:
`.app-topbar-subagents` wears the row's pill (`padding: 1px 4px` and
`background: var(--bg-hover)` on `:hover` **and** `:focus-visible`, the same wash the branch
label takes — measured equal, not asserted equal by eyeball), its text goes `--text-muted`
→ `--text`, and the **side-chat group** goes `--text-dim` → `--accent` while the chip is
hovered or focused, glyph and count together.
`e2e/topbar-project-row.mjs` reaches the chip by Tab (`document.activeElement` is the chip:
one control, one tab stop) because programmatic focus is not `:focus-visible`.

The context ring's colour is a token the stylesheet owns — `--ctx-ring`, rest
`var(--text-dim)`, hover / focus / open tip `var(--accent)` — and the component paints the
arc with `stroke="var(--ctx-ring)"`. **One state is painted in the component and is never
gated on the pointer:** the high-risk red at `CTX_DANGER_PCT` (90%). A warning that needs a
hover is a warning nobody sees, so `?danger=1` in the fixture asserts the arc is
`var(--danger)` with no pointer on it.

**A side chat has no outcome.** Only a subagent relation carries a `status`; a conversation
the user is typing into is not "completed" or "aborted". The side-chat group therefore
states its count and its live runs (`{total} side chats · {running} running`), and there is
no `chat.sideChatsCompleted` / `chat.sideChatsAborted` key to invent a check mark for —
`components/AppShell.topbar-branch.test.mjs` asserts those keys stay **absent** from all
three locales, because a ✓ over a conversation is fabricated data.

`e2e/topbar-project-row.mjs` measures all of this in Chromium: the four labels at
1920/1200/960/700px, the distance from the branch's words (measured on a Range, because a
growing label carries its empty space with it) to the clock, the branch tip under hover and
under a tap on a 390px touch context, the project tip's `Path` row on both, and `?long=1`
— a branch name and a path wider than the phone, which the tips must show complete and
wrapped. Two control passes put the old rules back: the 760px cap with a growing branch
strands the clock, a 200px column cuts the name to a stub — so the checks cannot pass by
being blind.

### The evaluator's mark: the header's shield after the branch, and the composer's disc

A conversation that the supervisor escalated has a judge reading it — the evaluator conversation the
pair is recorded in `<agentDir>/pi-web/supervisor-evaluators.json`, the row that folds under the worker
in the sidebar. Until 2026-12 the header said only that the conversation is *watched* (the dot in front
of the title) and the composer said nothing, so the one moment the reader is most likely watching the
screen for — the judge reading the conversation and about to end it — drew nothing.

**One reading, two marks.** `countEvaluatorRuns(family, runningSessionIds)` (`lib/session-family.ts`)
reads the family's `relation.kind === "evaluator"` members against the live running set: the live set is
the whole question, because an evaluator relation carries no `status` of its own (unlike a subagent run).
Running → the shield **breathes** (the shared `.agent-status-icon--pulse`, the subagent head's and the
task list's 1.6s beat); a judge the live set does not name has answered, and the shield shows **static**,
because a finished thing never moves ("A stalled run must not breathe: the pulse is the app's promise
that work is arriving"). Nothing renders for a conversation the supervisor never escalated.

The header's mark is `components/TopbarEvaluatorChip.tsx`, rendered in `.app-topbar-subtitle-row`
**immediately after `TopbarBranchChip`**, before the subagent counts, and it is one of the row's chips:
the shared `.app-topbar-*-hit` plate, the app's tip on hover, focus **or a tap** (`components/TopbarTip.tsx`,
never a native `title`), the thumb's 28px target, and its click opens the evaluator's own conversation
(`handleSelectSession` — a live one first, else the newest), the only place the verdict is written. Its
ink is a `--evaluator-ink` custom property the stylesheet owns (`--text-dim` completed, `--success`
running) and it **survives the pointer**: the row's shared hover rule lights a chip to `--text`, which is
right for a name about to be acted on and wrong for a state, because a running judge that greys under the
cursor stops saying it is running exactly when the reader is asking. The glyph is
`components/EvaluatorIcon.tsx`, the sidebar's row's shield — one drawing, every place.

The composer's disc takes the same reading through `ChatWindow`'s `evaluatorRunning` prop into
`ChatInput`: while a judge runs, the disc's **plain square becomes the breathing shield** — the same chain
that puts the subagent head and the task list in the disc, placed after both, before the square. It is a
**glyph only, and deliberately does not widen Stop's action**: an evaluator is a conversation of its own,
the disc is this conversation's Stop, and a disc that lights on a run the button cannot end is a control
that lies. The row's edit composer gets `false`, as it gets the conversation's other running counts as
`false`.

Files: `components/TopbarEvaluatorChip.tsx`, `components/AppShell.tsx`, `components/ChatInput.tsx`,
`components/ChatWindow.tsx`, `lib/session-family.ts`, the `.app-topbar-evaluator*` rules and the
`.app-topbar-*-hit` groups in `app/native-theme.css`, and the `topbar.evaluator*` keys in
`lib/i18n/locale-plugins.ts` (all three locales).

## Composer branch chip, and a worktree from a branch

A new-session composer ends its control row with `[branch icon] main [⌃]`, right behind
the project chip (which wears the same arrow) (`components/ComposerBranchMenu.tsx`, mounted by
`ChatInput` with
`branchChipCwd` — an open session and a chat render nothing). The arrow is
`components/PickerChevronIcon.tsx` (`.chat-project-context-chevron`, 2026-07, by request): the two
chips in the row under the composer card wear **no plate** by the app's own rule, and a bare label
there reads as a page label, so the glyph beside the name is the only thing on the chip that says
the name opens a list. **It points up** (2026-07, by request), because up is the direction the list
opens: the project panel grows up out of the chip (`bottom: calc(100% + gap)`, capped to the space
under the header by `getUpwardMenuMaxHeight`), and the branch panel opens above the chip — on a
phone always `side: "above"`. A down arrow promised a list below the composer, where the page has
nothing. It is decorative (`aria-hidden`) and rides the chip's ink a step behind the
label: `--text-dim` at rest, `--text-muted` under the pointer, `--accent` while its own list is open
(the chip's `[aria-expanded="true"]` already carries the accent). **The chip always wears
`BranchIcon`.** A worktree session used to wear `WorktreeIcon` there, and the header read
`[folder] pi-desk  [worktree] wt/x`: one row, the same glyph twice, and a claim about the
folder standing in front of a branch name. The chip is the project row's twin
(`.app-topbar-branch-hit` is in the same CSS block), the project chip already says which
folder this is with its own tip, and the sidebar, the composer's chip and the branch list
all use `BranchIcon` for "this is a branch". The kind stays in the words: the accessible
name is `chat.gitWorktreeBranchTitle` ("Worktree branch: x") and the tip's `Branch` row is
labelled `chat.branchTipWorktreeLabel` ("Worktree branch"), so a phone and a screen reader
lose nothing. `lib/worktree-folder.ts` is no longer asked of the chip, and the header's
`WorktreeIcon` lives on the project row, where the folder is the fact
(`components/AppShell.topbar-branch.test.mjs`, `e2e/topbar-project-row.mjs`).

**The branch page is the repository, not a page of it** (2026-08, by report: a new session's
picker showed a dozen of ninety branches and lost the worktrees built from the rest).
`listLocalBranches` and `listRemoteBranches` (`lib/worktree.ts`, mirrored in
`demo/lib/worktree.ts`) carry **no default cap** — the silent cut at forty names was the
whole shortage, and because the row set is built from that list it also deleted every
worktree whose branch fell outside the cut. `buildBranchRows` (`lib/branch-tree.ts`) gives a
row to **every checkout that holds a branch**, in git's worktree order, named by the branch
list or not: a folder the session can be moved to is a row the picker owes the reader. What
makes ninety names readable is the folded tree and the filter box, never a trimmed set. A
checkout with a detached HEAD names no branch, so it has no branch row — the Worktrees page,
which maps `data.worktrees` whole, is where it is listed. The answer's `currentWorktreePath`
is the third belonging signal (`branchMenuAnswerBelongs`): the server resolved the cwd
through realpath, so an aliased folder (`/tmp/x` for `/private/tmp/x`) is recognised as the
checkout git named instead of throwing the answer away and painting an empty picker over a
full repository.

It opens the project
menu's own pages (`components/ProjectContextMenu.tsx`, driven by
`hooks/useProjectWorktreeActions.ts`), so the branch list, the fetch, the
worktree list and the new-worktree form are the same code the sidebar's "…" menu
always used. The chip adds two buttons after a branch name: the worktree icon opens the
new-worktree form **from that branch** — the branch is created at the row's tip
(local ref, else the one remote that carries it) and checked out in
`<repo>-worktrees/<branch>`, and the new session moves into that folder while the
folder the composer was opened from keeps its own branch; the trash, **immediately
before** it, takes that row's worktree checkout away. The row's **name is the
switch** (it was always the only thing that could be): a second branch glyph that
also checked the branch out was a target that did the same thing as the label.
**The worktree button sits on every row, the current branch included** — the row you
are standing on is the branch you most want a worktree off, and hiding the button
there read as a dead end. It never promises a click that answers with an error: the
form types a **new** branch name and takes the row's branch as its base, so the call
is `git worktree add -b <new> <folder> <row's branch>`, which collides with no
checkout that exists. **The removal sits on every row too**, so the trailing column is
one column of fixed width and every name starts at the same x — the panel's measured
width charges the second icon (`BRANCH_ROW_RIGHT_PX + BRANCH_ACTION_PX`; a panel that
did not pay for it paints a long name under the trash). It is *greyed*, not hidden,
where there is nothing to remove: `removableWorktreeForBranch` answers null for a
branch with no worktree of its own, for a branch the **main** checkout holds (git
answers "Cannot remove the main worktree"), and for a remote-only name — a row with
no icon at all would read as a different kind of row in a list of branches, and the
greyed one says so in its tip. The row that asked becomes the confirm strip in its own
place, and a checkout with uncommitted changes answers `409 { dirty: true }`, which
asks again **for a force**: the first press never discards. The call is
`git worktree remove` (`lib/worktree.ts`), never a directory delete, and a refusal
(a folder in use, a folder not empty) is printed in the panel with the strip left
standing. **The row's trash takes the branch with the checkout** (2026-08, by request):
the reader pressed one row, and a row that keeps its branch after its folder is gone
reads as a removal that never happened, so the checkout goes first — git refuses
`git branch -d` for a branch a standing checkout holds — and `git branch -d` (with
`-D` on the force press, never before) follows it, the same pair the Git panel's bulk
delete treats as one thing. git's own merge guard is kept: an unmerged branch is refused
in git's words, printed with the row's other news, and the branch stays. The removal is
asked of the repository's **main** checkout (`menu.projectRoot`), because the composer's
own checkout is the folder the Trash can take, and a branch delete asked of a deleted
folder answers "not a git repository" and leaves the branch behind. The Worktrees page
names no branch and keeps it, saying so in its tip ("the branch is kept"). The form names the base
branch and the folder the branch lands in, and picking an existing worktree moves the
session there. A worktree the
composer was sitting in, once removed, sends the composer to the project's main
checkout, and the list is re-read from a folder that still exists — a folder git has
just deleted answers "not a git repository" with no worktrees at all, the one answer
that cannot name the checkout to move to. The sidebar's "…" menu keeps folder actions only: `Switch branch` and
`Worktrees…` are gone from it, DOM and native, so the app has one branching surface.

**The branch page is a tree, not a list, and it is the panel's first page.** The
`Project actions` step is gone: the chip opens branches, the panel opens at the top of
the tree, and Escape, Cancel, a click outside close it, as every other menu of the app.
`lib/branch-tree.ts` orders it: the branch this folder is on, then the branches that own a
folder of their own, then the rest — names with no `/` first, then each prefix as a group
row with an arrow that folds it (`aria-expanded`, and a count of what a fold hides),
nested as deep as the names go (`wt/a/b` sits under `wt` then `a`), remotes included
(`origin/main` groups under `origin`). A leaf under a group is labelled by the part the
group's row did not already say, and carries the full name in `data-branch`: a branch name
is what a git call takes and what a screen reader reads, and it must never be cut. The
glyphs are the three facts, in two voices: `ProjectFolderIcon` for a branch the project's own
folder holds (the main checkout's own row included), `WorktreeIcon` for a branch a **linked**
worktree holds — and for the current row when this checkout *is* a linked worktree —, plain-ink
`BranchIcon` for every other name and every group; the accent voice is only ever a fact, never
decoration. `BranchRow.holderIsMain` (the checkout that holds the branch, which for the current
row is this folder) is what says which of the two glyphs the head of the list wears. Titles say
what a row will do (`sidebar.currentBranchTitle` on the main checkout,
`sidebar.currentWorktreeBranchTitle` in a linked folder, `sidebar.mainCheckoutBranchTitle`,
`sidebar.branchInWorktreeTitle`, `sidebar.branchRemoteTitle`, `sidebar.switchBranchTitle`).
A removal never pops a strip, a dialog, or a page out of the list: it is one slot in four
states, on the row's own icon, and every state is the same 26px box, so no branch name in
the list moves while a removal is asked, armed, refused and run. The trash asks; the check
mark answers the ask; Git's refusal — a checkout with changes, untracked files, or
submodules — turns the check mark into a question mark, and only that press carries
`--force`, so uncommitted files are never discarded by a bare press; the turning,
switched-off disc is the removal running. The Worktrees page's rows carry the same four
states in their own measure, and a checkout that cannot be removed (the repository's own
folder, a branch with no linked checkout) keeps the slot greyed rather than losing it.
A completed removal removes the checkout with `git worktree remove`, moves the folder to
the system Trash (`lib/trash.ts`, never an erase — a folder the system will not take is
named in the panel, never retried against Git), runs `git worktree prune` so Git's
records agree with disk, and re-reads the branch picker and the worktree list from a
folder that still exists.

**Nothing in this panel may be cut, so the panel is as wide as its longest name.**
`.sidebar-project-context-menu--wide` is `width: max-content` with a 240px floor and a
`min(420px, calc(100vw - 16px))` cap; a branch name has `min-width: 4em` and
`overflow-wrap: anywhere`, so it is squeezed against the window's own edge by breaking
inside a word, never by an ellipsis; a `remote` / `worktree` tag is `flex: 0 0 auto` with
`white-space: nowrap`, because the word "w…" says nothing; and the row's button keeps
`overflow: hidden` as the last line of defence, with the action icons outside it.
The new-worktree form's folder hint is a path, so it wraps with `overflow-wrap: anywhere`
too. `e2e/branch-menu-rows.mjs` measures all of it in Chromium and re-runs the fixture
with those four rules surgically removed, expecting the overlap back; the unit test
asserts the CSS carries them, so the browser check cannot pass on an empty file.

**The new-worktree form opens as a form, not as a form with a popup over it** (2026-08, by
report). Its branch field is `autoFocus` so the name can be typed at once, and
`AppCombobox` answered that focus by opening its suggestions: the panel arrived with a
portal column of every branch in the repository drawn across its own sentence, its folder
row and its Create button — "I click the worktree button and the branch list pops out on
top of the form", on top of the same list the page is already showing. `openOnAutoFocus:
false` is the field's answer: a focus the panel caused shows nothing, while a click, a Tab,
a re-focus, typing and ArrowDown/ArrowUp all still open the list
(`e2e/option-controls.mjs` clicks the field and expects the rows, so the opt-out may only
cancel the focus the reader never made).

The chip opens the **app's** menu on click, on every platform: a branch row carries a
button — the worktree that branch can start — which a native popup cannot host, and a long
list wants a box to narrow it. The
desktop shell keeps the OS popup for the **right-click**, where a plain list of names is
what a pointer wants (`onContextMenu` → `showNativeProjectBranchMenu`); the popup answers
with the same `buildBranchRows` order — the checkout's branch, the worktree branches, the
rest — because two orders of one list read as two different lists. The chip reads
`newSessionCwd ?? activeCwd` (`AppShell`'s `onBranchChipCwd`): the folder the composer's
project chip names. Reading `activeCwd` alone listed the *previously selected* session's
branches under a chip labelled with the new session's project.

**Branches belong to the repository, so a worktree's menu lists them all.**
`fetchProjectBranchMenu(cwd)` is keyed by the checkout that was asked about, and the payload
is accepted when it *belongs* to it: `data.projectRoot === cwd`, **or** `cwd` is one of the
worktrees the payload lists. The equality check alone rejected every linked worktree — the
endpoint answers a worktree with the repository's root — and a repository with a dozen
branches read as "No other branches" while its sidebar row showed them. The guard is not
dropped: a response for an unrelated project must still never paint this menu, and the
stale-response protection is what `root: cwd` (the checkout the actions run in, the value
`useProjectWorktreeActions` posts) is for. `projectRoot` rides along in the state so the
menu can name the project a worktree belongs to.

A branch checked out in **another** worktree cannot be checked out here, and git's refusal
is a useless answer, so `useProjectWorktreeActions.switchBranch` never asks git: it finds
the holder and calls `onBranchInWorktree`, and the chip selects that worktree — the header's
project label does not change, the session works in that folder, and the header's branch
glyph becomes the worktree's (`SessionInfo.isWorktree`). The row says it twice: the name's
tip ("… is already checked out in another worktree — open that worktree") and the icon's
title ("… is checked out in a worktree — work in that folder", `sidebar.openWorktreeForBranchTitle`).
`switchBranch` resolves to `{ branch, worktreePath }`: the native path reopens the DOM menu
at the same point only when **both** are null, because a worktree move is a success with
nothing to report. A switch refused because a dirty file differs between the branches
(`pi-desk-conf.json` is the usual one) is not a silent no-op: `switchBranch` in
`lib/worktree.ts` rewrites git's refusal into one line naming the files
(`checkoutOverwriteRefusal`), and the branches page paints the error under its title row
and scrolls to it — at the foot of a long list it sat below the fold, and the click read
as nothing happening. The app never discards the dirty files to force the switch.

Above a list longer than `BRANCH_FILTER_THRESHOLD` (6 branches) the branch page carries a
filter box in the page's title row (`.sidebar-project-context-menu-heading--row`): the page's
name at the row's **leading** edge, then the box and the fetch glyph together at its
**trailing** edge, the box hard against the glyph. The name is painted **once** — the row
used to repeat it at both ends, which pushed the field into the row's middle and made the
panel say "Switch branch" twice. The box's `margin-inline-start: auto` takes the row's spare
width (an auto margin takes positive free space before flex-shrink, so the name keeps its
words while there is room), and the glyph's own `margin-left: auto` is switched off in a row
that has the box (`:has(.sidebar-project-context-menu-filter)`, a logical
`margin-inline-start: 0` outranking it) — two auto margins split the space and the field
floats away from the glyph. Without the box (a short list, the loading shape) the glyph keeps
its corner push on its own.
Its leading element is a **search glyph inside the box, at its leftmost**, set in from the box's
edge by the padding it carries on its **left, top and bottom alike** (`5px 4px 5px 5px` — the right
4px is the gap to the text), so the glyph and the typing stand at one depth and the words
`sidebar.filterBranches` are not needed in the box: they are its `aria-label` and `title`, in every
locale (`filterBranchRows`, a case-insensitive substring of the branch name across local and remote
rows alike, is unit-tested). The box carries **no border and no ring**: its surface is the chat
composer's card colour (`--composer-bg`) and the accent caret ring is the only ink it adds, and it
is **80% of the row** (`flex: 0 1 80%`, the first thing to give way when the panel is narrow) so the
page's name and the fetch always fit. One component renders the page for the
composer's chip and the sidebar's "…", so a phone gets the desktop's layout. A hint names the query
when nothing matches, and a filter is dropped when the page changes — a word typed a page ago must
not hide branches silently. The box is not a `menuitem`, so the page's arrow
keys keep walking the branches, it never takes the caret on open, and Escape stays the menu's
(it closes the page, as it closes every menu: `useMenuNavigation` stops the key before the
box can see it, so a keydown handler on the input would never run). `e2e/branch-menu-filter.mjs`
types into a twelve-branch fixture and reads the rows back (its selectors are
`.sidebar-project-context-menu-filter-input`; it also measures the box's right edge against
the glyph's left, so the pair cannot drift apart); its `?short=1` pass requires the box to be **absent**
for three branches, so the check cannot pass by always having a box.

The box paints its own field: `--menu-selection-color` over `--surface-elevated`, never
`--bg-selected`. The list's head row (the branch this folder is on) wears that ink gray
directly underneath, and in the same gray the field and the row read as one block — the box
disappears into the list it filters. The blue is the panel's colour for the live thing and no
row wears it, and the panel's own `native-popover` rule (which washes every input with
`--surface-muted` `!important` — a white wash on the panel's white, which paints the field
away) skips this one input in its selector. `ComposerBranchMenu.test.mjs` pins the field
colour, the `--bg-selected` ban and the exclusion, because a clean upstream merge can put
either half back.

A branch row is `[name] [remote|worktree tag]` inside one button, with the **one** action
icon after it: the worktree this branch can start. It used to carry a second icon that
checked the branch out, which is exactly what the name under the pointer already does, and a
row with two ways to do one thing reads as two different things — the user asked for the name
to *be* the switch (`components/ProjectContextMenu.tsx`; `e2e/branch-menu-rows.mjs` counts
one action button per row). The name is the flexible element (`min-width: 4em`,
`overflow-wrap: anywhere`) and the tag is the element that gives way (it shrinks and
ellipsizes); the button clips. A long name like
`claude/conversation-list-optimization-9ec111` used to push the `remote` tag past the
button's edge, where it painted over the icons — `e2e/branch-menu-rows.mjs` measures
the tag against the icons in a real browser, and its last pass removes the rules to
prove the measurement can see that overlap.

The chip's menu is placed for the height the panel **settles at**, and it is invisible for
the first beat of the fetch. `lib/menu-placement.ts` owns one cap — `MENU_MAX_HEIGHT_PX`
(420) and `MENU_MAX_HEIGHT_CSS` — and the chip's estimate, `useMenuPlacement`'s **first**
placement, and the panel's own `max-height` all read it: placed from 560 (the number this
shipped with) against a 420 cap, the panel's top sits 140px above where its content can
reach, and the measured placement moves the visible panel when the list arrives.
`placeMenuWithinViewport` also **keeps the side it chose** (`side` in the result, remembered
in the hook): a menu whose list arrives later grows its far edge, the way a native menu
does, and never flips from below the chip to above it mid-flight — the flash the user
described ("it pops out below the chat composer, and then it would immediately show up
above, so it looks like it just flashed"). The cap floor is in force while the menu is born
**and** while its list is in flight — the panel passes `{ growing: loadingShape }` — because
the hook's first placement is not the last one: the `ResizeObserver` re-places from the
measured height on every later frame, and in the live app that put the loading shape 343px
from where the list landed. Once the content is final the measured height rules, so a
five-branch repository still sits against its chip.
The branch page paints no shape at first: the panel is invisible for
`MENU_SKELETON_REVEAL_MS` (120 ms, timed in code, so a reduced-motion rule cannot strand it
invisible) and paints the eight skeleton rows — at the list's height — only on a fetch that
takes a beat; focus goes to the first row as it shows, because focusing an invisible element
is a no-op. `e2e/branch-menu-rows.mjs` samples the panel **every frame** from the click (a
round trip per sample steps over phases that last tens of milliseconds) and reports the
movement of the visible rectangle: **0px** (38 frames, top and bottom both locked), while
`?flash=1` puts the fixture back on the pre-fix flow and shows **342px** — the check cannot
pass by being blind. Measured live in the app: `visible tops 38..38 → drift 0px`.

**On a phone the panel always opens upward, and it is as wide as its names** (2026-08, by report:
the new session's picker popped out *below* the composer and ran under Safari's toolbar, and its
240px box wrapped `test-merge/test-merge-pi-desk-main` over three lines). `useIsMobile` (the app's
640px breakpoint, `hooks/useIsMobile.ts`) drives both answers. The side: the chip passes
`side: "above"` through `ProjectContextMenu` into `useMenuPlacement`, which forces it into
`placeMenuWithinViewport` on the first placement **and** on every `ResizeObserver` re-place — the
room-based rule picks "below" for a composer at the bottom of a phone, and below is the browser's
chrome. The width: on a phone the chip writes **no** inline `maxWidth`. That inline cap is the
desktop's conversation column (a fixed 240px box when this was written), and it pinned the panel narrower than
the width the branch list measures for itself, so the names wrapped inside their rows; handed back
to `.sidebar-project-context-menu--wide`, the panel is `var(--branch-menu-width)` capped at
`min(420px, calc(100vw - 16px))` — the names' width, never the screen's. Placement is asked for
that widest frame, so the measured width never pushes an edge off the screen.
**The widest the panel may be is the conversation column's width, on a desktop exactly as on a
phone** (2026-07, by request, with screenshots of the new session's pickers: the branch panel was a
~240px column that wrapped `test-merge/test-merge-pi-desk-main` over four lines and hung left of the
conversation column, out over the sidebar, while the chat beside it had room for the whole name).
Two numbers, both asked of the **chip**, because the panel is portalled to `document.body` and its
own ancestry knows nothing about the column:
- `maxWidth` is the width of `portalledMenuBounds` — the visual viewport intersected with every
  ancestor that clips horizontally (the conversation column is that clipper), each edge kept 16px
  clear. The panel's width stays its own measurement (`--branch-menu-width`), so a branch name reads
  on one line up to the column and never past it. `PANEL_MAX_CONTENT_WIDTH_PX` (420px) is no longer
  the cap: it is the widest frame placement is asked for, because the list measures itself only once
  it has arrived. `composerPanelAvailableWidth` is the same measurement for a panel that is *not*
  portalled (the project chip's).
  The measurement prices every part of the row the text shares its box with: where the text starts,
  the tree chevron slot and one indent per level, the icon column (wider for the composer's chip,
  whose rows carry the trash and the worktree button), a shut group's count tag, the panel's padding
  and border — and, since 2026-07, the 6px dot a **remote** branch wears in front of its name plus
  the row's 6px gap. Unpriced, a remote name exactly as long as the panel wrapped inside its row
  while the same length of local name read on one line. The face is read off a probe and the string
  is priced by text metrics (`lib/text-measure.ts`, shared with the composer's project list), never
  in the page: the panel is transformed as it pops in, and the same 37-character name measured 209px
  in one frame and 212px in the next.
- `horizontalBounds` is the same box handed into `useMenuPlacement` (`components/ProjectContextMenu.tsx`
  forwards it), and it clamps the placed `left` on **every** pass, the measured one included.
  Clamping only the owner's first-paint `pos` was the leak: `useMenuPlacement` places from the visible
  viewport, its measured pass overwrites that `pos`, and a panel wider than the column lands over the
  sidebar that clips it and paints above it.
The project chip's panel has always had this shape (`composerPanelAnchoring` returns a `left` and a
`width` inside the box the page can show); the branch panel needed the box handed to it.

**On a phone the panel is a sheet under the conversation header, not a box over the composer**
(2026-08, by report, with an iPhone screenshot: the new-worktree form opened above the composer
with its field, its `Create` row and the software keyboard sharing the screen — "this panel should
show up below the conversation header, don't overlap with the keyboard below"). The phone's
geometry is the cause: iOS keeps the **layout** viewport at the screen's full height while the
keyboard covers it, so the composer's chip — the control the panel hangs from — sits *under* the
keyboard, at y≈667 of a visible box that ends at 400. `placeMenuWithinViewport` was free to place
the panel at the anchor, and did. Two rules in `lib/menu-placement.ts` answer it, one general and
one the phone asks for:

- **the clamp (every upward menu, everywhere)** — a menu's top edge is clamped into the visible box
  on its own side, and `menuRoomOnSide` measures the room between the **visible box's** bottom edge
  and the header, never the distance from a control the keyboard covers. A `max-height` measured
  from a control under the keys is a panel taller than the screen, whose rows cannot be scrolled to.
- **`pinToTop` (the phone's, `components/ComposerBranchMenu.tsx` passes `isMobile`)** — the panel's
  top edge goes to the boundary above it (`getTopbarBoundary`, the conversation header) and its cap
  is that room. The chip is not a place to hang a panel from on a phone: the pages this panel runs
  through have different heights (a branch list, then the form whose field *raises* the keyboard),
  so a panel anchored to the chip travels between them and the keys take its field and its buttons.
  Pinned, all its pages are one rectangle in the one band the keyboard can never reach.

`e2e/branch-panel-keyboard.mjs` measures it in a real browser: the real panel, the app's real chrome
and stylesheet, the chip's opening mirrored from its source, the keyboard scripted on
`window.visualViewport` (the only news iOS sends a page). Pinned: top edge = the header's bottom at
rest **and** with the keyboard up (0px of travel), tail above the keys, sentence, field and both
buttons above them. The control passes show what the check can see: the placement that shipped puts
the panel at 610 with its tail at 810 in a box that ends at 400, and `?pin=0` leaves its top 40px+
below the header. A desktop panel is untouched: `pinToTop` is off, the clamp never bites, and the
edge at the chip stays locked. The form's own suggestions list follows the same rule —
`components/AppCombobox.tsx` places its popup in `visibleViewportBox()`, never `window.innerHeight`,
and the branch field is the field the keyboard is open for.

**The panel opens once, at its final box** (2026-08, by report: "a smaller width panel, then a
bigger width panel, then it would move slightly down"). Two provisional numbers painted that. The
width: the list measures itself from its labels, which it can only do once the list has arrived, so
the panel was born at its `min-width` and widened when the names landed; the phone's chip now hands
the panel a `minWidth` equal to the width placement was asked for, so the measured
`--branch-menu-width` grows from the wide frame and never opens a narrow one first. The height: the
panel is placed for the height its list settles at (`useMenuPlacement`'s cap floor), and the
measured pass sits the settled box against the chip — a move. The hook now reports which pass it
was (`settled`), and the phone's panel keeps `data-loading` (hidden) until a settled pass lands;
`deferLoadingShape` also defers the skeleton's reveal to `MENU_SKELETON_REVEAL_MS_DEFERRED` (500 ms),
so the fetch that lands in tens of milliseconds shows exactly one rectangle and a fetch that really
stalls still shows its shape. Focus is owed the first frame the panel is visible, because focusing a
hidden panel is a no-op.

The composer's **project chip** is a new-session control only: `ChatInput` gates it on
`showProjectChip`, which `ChatWindow` passes as `!chatOnly && isNew`. A session that has run
is pinned to its project and the header above names it, so an inert copy under its composer
is noise. Its panel is **as wide as its widest project name and no wider than the conversation
column** (2026-07, by request, twice over: first the panel was the fixed 260px the chip carried, and
the list ended a name as `wt-fix-editor-space-cursor-corru…`; then filling the whole column made the
panel pay for width its names never used). The width is measured, not guessed: every project name is
priced by canvas text metrics in the rows' own face (`lib/text-measure.ts`, the face carried by the
panel's out-of-flow probe `.composer-project-menu-measure`), plus the row's glyph, gap and padding
and the panel's own padding and border, floored at `PROJECT_MENU_MIN_WIDTH` and capped by
`composerPanelAvailableWidth` — the column is both the ceiling and the box the placement is clamped
to, so a name longer than the column keeps the row's own ellipsis rather than pushing the panel into
the sidebar. In a panel that is transformed as it pops in, a box measured in the page is a number
that moves (the branch list learned this the hard way), so the number is text metrics, and a layout
effect lands it before the first paint: one rectangle, not a wide one that shrinks.
`PROJECT_MENU_WIDTH` / `PROJECT_MENU_MAX_WIDTH` remain the widths the panel keeps when nothing
could be measured (a detached anchor).

The rows are **questions to the shell, not client-side moves**: every row click is
forwarded, the current-marked one included. A linked worktree is not a new project and the
fresh composer is parked on the project's last checkout
(`lib/new-session-worktree-memory.ts`), so a chip that forwarded only the not-current rows
made the row naming the reader's own project — while the composer sat on that project's
worktree — close the menu on the spot: "I tried to click the project picker to switch
project, but nothing happened". `resolveProjectRowTarget` answers each row: a row outside
the composer's project lands on that project's remembered checkout, the row of the project
the composer is parked in escapes the worktree to the **primary checkout**, and a click that
names the folder the composer already stands on is no news. Pinned by the row-target cases
in `lib/new-session-worktree-memory.test.mjs` and the picker case in
`components/AppShell.new-session-worktree.test.mjs`.

The header's row reads `[folder] project  [branch|worktree icon] branch  [clock]  [subagents] N [✓] N [⚠] N [↻] N`. The worktree
glyph is asked of the **folder**, and of nothing else: the header's project chip, the composer's
project chip and the branch list's current row wear `WorktreeIcon` when the folder the session
works in is a linked worktree checkout (`SessionInfo.isWorktree` / `ProjectInfo.isWorktree`), and
`ProjectFolderIcon` on the main checkout and in a plain folder. It used to ask a second question —
is this folder the worktree the app made for the branch we are on (`lib/worktree-folder.ts` reads
the `<repo>-worktrees/<branch>` pairing backwards)? — so that a linked folder switched to an
ordinary branch read as a plain folder: `auto-toc` on `main-bak` inside
`auto-toc-worktrees/main-bak3-test-wt` wore the **folder** glyph in all three places, on the
argument that a row is a statement about the branch in front of it. The user read that as a lie
and said so: the folder *is* a worktree, and the glyph is how they check which folder a prompt is
about to run in — the same branch name can live in the repo and in a worktree, and the folder is
the fact that changes what a session touches. `lib/worktree-folder.ts` stays as the naming rule
the new-worktree form shows while a branch name is being typed; nothing asks it of a glyph.
The chips' own tip (`Path`) and the row's title carry the folder, so the words say it too.
Hover, focus, or an open tip lights a chip's label **and its glyph** onto `--text`: the row's
only state used to be the `--bg-hover` wash, and over the chrome's translucent bar a 4% tint
says nothing (the glyph sits below the button, where `.app-topbar-project svg`
out-specifies an inherited `color`, so it is named with the label).
The counts are the
active family's subagent runs (`components/TopbarSubagents.tsx`,
`countSubagents`): the subagent glyph, then completed / aborted (aborted counts failed
and stopped runs too) / running, each with the Agents panel's own icon for that state
(the check, its stopped mark, the pulsing runner) in the success / warning / accent
colours. No total is printed — the three buckets are the total, and a number after the
glyph only took width from the project and the branch. Clicking
opens the Agents panel, and a session with no subagent runs renders nothing. The panel is
one `.app-menu` surface — the rounded card, the separator and `--shadow-popover` every
popup already uses — and not a box welded to the topbar: no hairline down its sides, no rule
under the header, none under the search box, none under a row. Its rows are flat and rounded
and **no row is painted at all**: `.agent-row.is-selected` is `background: transparent`,
`box-shadow: none`. The panel used to draw the menu's selection (a `--bg-selected` wash and an
inset `--menu-selection-color` bar) on the row the chat stands on, and on a subagent's page
that highlighted one run out of eleven and put a blue line nobody read beside it. The hierarchy
is ink instead: the current row keeps `--text` and every other row steps back (title to
`--text-muted`, subtitle and head glyph to a wash of `--text-dim` / the accent, a finished
state's label at 0.68 opacity), the row under the pointer comes back to full ink, and a
*running* row keeps its accent because that one is worth looking at. Each row is a grid of four
tracks — icon, text, a fixed `--agent-status-column` (84px, the widest label) and a fixed
`--agent-actions-column` (48px, the widest button pair) — with the status `justify-self: start`
and the buttons `justify-self: end`, so "Running" and "Completed" start on one column in every
row: with the state and the buttons in one `auto` track, and every row a grid of its own, the
main row's state (a side-chat button beside it) began ~80px left of a finished run's (no
button) and the states read as two columns. A row with nothing to do draws no actions track
(`hasActions`) and its state stays in the same column. Every state leads with a glyph, the
main agent's **Current** included: it takes the running row's head (`AgentRunningIcon` at 14px)
with `pulse={false}`, because the 1.6s opacity cycle belongs to a live run and the row the app
stands on is not one. The bare word was the only state in the list with nothing in front of it.
The main agent's head glyph keeps the
chrome's ink (`.agent-row.is-main .agent-row-icon`). Delete confirmation and the steer field
are inset strips (`.agent-panel-strip`), not ruled-off bands.
The filter box lives in the header row with the title and the counts (the `> 8` gate is
unchanged) and is a **quiet filled field**: `border: 0` and a tint of the theme's own ink
(`color-mix(in srgb, var(--text) 8%, transparent)`) — `--surface-muted` is a white wash that
vanishes on the `--surface-elevated` card — and its `:focus` / `:focus-visible` rule paints
nothing, so typing in it raises no accent border and no ring: the box is already a shape and
the caret is the position (`components/AgentSessionPanel.test.mjs` asserts both).

The card's surface, its place and its rows are all measured (`e2e/agents-panel-card.mjs`, real
CSS and real components at 1440 / 834 / 390): a rounded rectangle (`--menu-radius`), the
menu's shadow, `--surface-elevated` ink, and a
layer that never scrolls (`overflowY: "visible"`) because a scroll container clips the
shadow on the left, the right and the bottom. The same run measures the rows: the current row's
background is transparent and its shadow `none`, every other row's title and subtitle are
shallower ink than its own (the colours are read as they land on the card, so a 62% wash counts
as the shallower colour it paints), and the states' left edges agree to 1px and keep a column's
gap (≥16px) from the row's buttons. The old one-track layout is proven by what it does to the
tracks, not to the labels: its states sit flush against the row's right edge and a row's buttons
land **in front of** its own state. (It used to be scored as a 20px+ spread of the states' left
edges, which only existed because the labels had unequal widths; once every state led with a
glyph, three near-identical labels scored 3px and the probe went blind. The fixture therefore
passes the side-chat handlers the app passes, so the main row carries its `+`.) The tail of `app/native-theme.css` used to
undo all of that with `.agent-session-panel { background: var(--bg-panel) !important;
border-radius: 0 !important }` — the sheet in the user's screenshot — so the panel now
states the three things itself as `.agent-session-panel.app-menu` (0,2,0), which no
single-class rule can beat. Placement is `placeAgentsPanel` in
`lib/top-panel-placement.ts` (pure, `lib/top-panel-placement.test.mjs`), and it anchors
on `topbarSubagentsRef` — the chip publishes its box through `anchorRef`, which is the
only reason the card knows where the count is. A desktop and a pad open the card **under
the count**, its left edge in line with it, clamped so its right edge stays inside the
conversation column (pinned to the topbar's right edge, the 420px card sat on the file
panel, a screen from the control that opened it). A phone's row wraps and the count can
land anywhere, so there the card **centres on the page** below the header, the way the
phone's other popups read. Both keep `AGENT_PANEL_DROP_GAP` under the header and
`AGENT_PANEL_EDGE_GUTTER` from the edges: a card flush with a window edge loses the
shadow on that side, which is the flat look the card is meant to escape. One local caveat
is worth knowing when a panel refuses to look round: the install's
`<agentDir>/desktop/custom.css` loads after every app stylesheet, and an id-scoped block
like `#panel-layer .agent-session-panel { border-radius: 0 !important }` in it still wins
the cascade (a bare single-class rule no longer does).

**The three read-only cards the More button opens** (system prompt, tools, session stats)
wear the same `.app-menu` surface and open under the button, at the conversation column's
right end (`placeHeaderCard`, `lib/top-panel-placement.ts`). The prompt is prose and the
tool list is two panes, so each keeps a reading width (`SYSTEM_PROMPT_PANEL_WIDTH` 680,
`TOOLS_PANEL_WIDTH` 780). The **session stats card fills the column** (`"fill"`): three
columns of numbers want the horizontal space the conversation has, and capping it at 900
left a 900px card in a 2081px column with its Tokens numbers cut off the right edge — the
card's `overflow: hidden` makes an over-wide column invisible, not scrollable. So the
numbers columns are `minmax(…, max-content)` tracks that hug the card's right edge (a wide
column never pushes a value away from its label), the first column takes the slack because
it carries the long paths, and below `SESSION_STATS_STACK_WIDTH` the card stacks into one
column. The compact rows keep `max-content max-content` tracks for the same reason.
`components/AppShell.topbar-branch.test.mjs` pins the placement and the tracks;
live at 2342/1440/900/390 the card's `scrollWidth` equals its width and the page never
scrolls sideways.
The card also carries what the session's extensions report (`ctx.ui.setStatus` — LSP,
background tasks): an **Extensions** section under the head, one row per status in key
order, colors kept and rows wrapping (see sessions.md). It came out of the strip under
the composer, which folded every status into one 17px line and took a row of the
conversation; the strip is the extension widgets' only now.
A running row leads with the header's subagent head (`AgentRunningIcon`, exported, at row
size, pulsing), not a spinner: one shape for one state.
The row
wraps, and the counts are its last item, so on a phone, or behind a long project name,
they take the second line; the topbar is a floor (`minHeight` in `AppShell`, `height:
auto` in the standalone rule) so a wrapped line grows the bar instead of spilling into
the chat. The branch name is polled (`hooks/useProjectBranch.ts`: 3s on the cheap
`GET /api/worktrees/branch`, refresh on tab focus, 60s client cache, `setBranch` only
on a change) — a checkout made in a terminal shows up without a reload.

### A rebase in progress keeps the branch its worktree holds

`git worktree list --porcelain` names a checkout's branch with a `branch refs/heads/…` line
and prints `detached` with **no branch line** while its HEAD is detached — and a rebase
detaches HEAD for its whole duration, so a worktree stopped on a conflict reported no
branch at all. Every reader of that output lost the same fact at once: the composer's
picker painted the branch as a plain name with no worktree glyph and let its current row
fall back to the same-named `origin/…` row; the Git panel's branch rows lost their
checkout (`checkedOutWorktreePath`, and with it the glyph, the "work in that folder"
affordance and the delete guard); the branch-shift guard stopped refusing a branch git is
busy with; and `readCurrentBranch` answered null, which hides the composer's branch chip
altogether — the user watching `Rebasing wt/x — step 1 of 6` had no branch picker to open.

The rule is one module, `lib/git/worktree-head-branch.ts`: parse the porcelain blocks
(git's **first block** is the main checkout, never "the first block that survived a
filter"), and for a detached block read the branch git records in that checkout's own
gitdir — `rebase-merge/head-name` (the merge backend, the default) or
`rebase-apply/head-name` (`--apply`), the same two files `GitService.getRebaseState()`
reads for the "Rebasing …" label, so the label and the pickers name one branch. git omits
the `gitdir` line for the standard layout, so a detached block is asked for its gitdir with
one short `rev-parse` on that checkout — no call at all when nothing is detached. Detached
is not rebasing: a bare detached HEAD, a cherry-pick and a bisect record no branch, and the
recovery says nothing for them rather than guessing at the user's HEAD.
`lib/git/worktree-head-branch.test.mjs` pins the parse and the recovery against git 2.54's
own output; `lib/worktree.ts` (the picker's list, `resolveProject`, `readCurrentBranch`),
`lib/git/refs/ref-service.ts` (the panel's rows), `lib/git/git-service.ts` (the branch-shift
guard) and `lib/project-branches.ts` (the project rows) all read through it, so a fourth
parser cannot drift back.

## Composer drafts: one copy per device

A composer's content is saved **per device**, never on one shared surface: the
prompt typed on the laptop appears on the phone as a row above the phone's
composer, and nothing ever writes into a composer from another device. The local
draft (`lib/draft-store.ts`, `pi-chat-drafts-v1`) is this browser's own copy;
`lib/composer-copy-store.ts` with `PUT/GET/DELETE /api/composer-copies` keeps one
record per `(composer identity, device id)`, and `lib/composer-copies.ts` pushes
on a 700ms debounce and polls every 4s while the tab is visible.

- **The key is a shared composer identity** (`composerCopyKey`: a session id,
  `parked-new:<cwd>`, or the folder of a `new:<id>:<cwd>` draft — the device's own
  draft id is dropped), so two devices that open the same session, or a fresh
  composer in the same folder, are at the same composer. The device id is a segment
  of the record, never of the key: there is no address that names another device's copy.
- **A write needs this device's token.** The store mints one on a device's first
  write and hands it back; every later write and delete presents it, and a foreign
  token is **403** (`lib/device-identity.ts` keeps the id and the tokens in
  `pi-web:device-copy-identity`). Two browsers on one Mac are two devices, each with
  its own token, so "no device edits or deletes another's content" is a server rule,
  not a convention.
- **Nothing is applied automatically.** A polled copy updates only the list
  (`watchDeviceCopies(draftKey, setDeviceCopies)`); composer state is touched by a
  click and by nothing else.
- **An empty composer is a DELETE**, so a row never offers a prompt that has already
  been sent. Sending clears this device's copy (`clearDeviceCopy` in `clearInput`),
  and a snapshot past the caps (413) stops this device's pushes for the tab's life
  while the rows keep reading.
- **A copy may be partial, and says so.** Attachments past the caps are dropped and
  counted (`droppedImages` / `droppedFiles`) and the row names what is missing. A
  read-only copy that reports itself incomplete is honest; the mirror's trimmed copy
  repainted a composer without the screenshots the user had just added.
- **The row's mark is a pair: the machine, then the browser that typed the copy.**
  `browser` is part of the record: `detectBrowser` (`lib/device-identity.ts`) reads
  the UA — Chromium forks first, so the `Safari/537.36` that ends every Blink UA is
  not Safari — the client sends it with every write, and the store keeps it inside a
  fixed set (`browserFor`, `other` for anything else, capped at `MAX_BROWSER_CHARS`
  on the route), so no caller-supplied string reaches the renderer.
`components/ComposerDeviceCopies.tsx` renders one row per other device, wearing the
outbox's surface (`.composer-outbox composer-device-copies`): two marks — the
machine (`DeviceCopyGlyph`: a screen, a rounded phone with a speaker and a home dot,
a tablet) and the browser (`BrowserCopyGlyph`: Safari's compass, Chrome's wheel,
Edge's swirl, Firefox's fox, Opera's O), both strokes on a 24 grid at the app's
weight (2, round caps) — then the content, plus notes for attachments carried or
refused. The pair is the point: a MacBook's Safari and an iPhone's Safari are two
rows, and a lone compass made them twins. **No `mac-content-copy` text is printed**:
a column of marks is read at a glance where a slug is scan noise, so the name from
`deviceCopyNames` lives in the row's `title` and its `aria-label`
(`mac-content-copy · Safari`). A browser with no mark, and a copy written before
browsers were recorded, draw no brand at all — the machine's glyph is already in
front of them, and a guessed brand is a lie about the user's machine. On a phone the
marks stay, where the outbox's own queue mark hides. **No edit button, no delete
button**: a row is another device's
draft. The row is one action — `applyDeviceCopy` in `components/ChatInput.tsx`
prepends the copy's text *before* what is typed here and joins its attachments to
this composer's, through the existing prepend / `mergeRestoredSubmissionDraft` rule,
focuses the textarea, and leaves the row in place so the same copy can be picked up
again. The rows dock above the composer, over the outbox
(the copies row's own state-gated `-12px` margin-bottom overlaps the tray, and
`.composer-device-copies-prepare.is-open + .composer-outbox-prepare .composer-outbox` removes the
tray's top border there, joining the two docks into one panel; a copy row sits in a
`.composer-outbox-row-clip` like a queued row, so the row's height floor — 36px, 44px under a finger,
the clip's `min-height: 0` on the closing ghost — is the same for both bands),
ordered desktop → phone → tablet and newest first within a kind, so an iPad lists the
mac's copy above the phone's. The two bands are **one pill**: `e2e/composer-band-parity.mjs` measures
the queued-only, copies-only, stacked and closed states at 1280px and 390px in both themes — equal
outer heights, the `-12px` dock onto the card's top edge, the shared 18px side inset (never a
phone-only flush), the seam consuming the tray's top border and padding.

`lib/composer-copy-store.test.mjs`, `app/api/composer-copies/route.test.mjs`,
`lib/composer-copies.test.mjs`, `components/ComposerDeviceCopies.test.mjs` and
`components/ChatInput.device-copies.test.mjs` pin each half; the last pins the old
mirror (`lib/composer-sync.ts`, `lib/composer-draft-store.ts`,
`app/api/composer-draft/**`) **absent** — restoring it restores the bug class it
carried, a copy from the server repainting the composer the user was typing in. See
[fork-files-security](fork-files-security.md) for what a copy may hold.

## Sidebar search, session mentions, and a composer's attachments across a reload

Three behaviours the user reads as one box and one composer; each has one owner.

**The sidebar's search box is a titles-and-prompts box** (`sidebar.searchSessions` —
"Search titles/prompts…"). Typing filters the project tree through one rule
(`lib/session-title-search.ts`: the row's title and the session's first prompt, case-folded,
whitespace folded). The tree can only see those two, so once the query settles (500ms, at least
two characters — `AUTO_CONTENT_SEARCH_*`) the box escalates itself to the server's search inside
every session (`SessionSearch`, `lib/session-search.ts`, `GET /api/sessions/search`): the label
promises prompts, and a prompt from the third turn of a session was otherwise unreachable while
typing. Enter escalates at once, Escape (or the clear button) comes back to the tree, and the
tooltip (`sidebar.searchAllHint`) carries the gesture so the label stays a label on a 390px phone.

**A session mention has one label rule** (`sessionMentionTitle`, `lib/session-reference.ts`): the
name the user gave the session, else its first prompt in full, newlines to spaces, a double quote
to an apostrophe, and the id for a session with neither. The composer's `#` palette and the
sidebar row menu's "Insert into chat" both call it, and both register the label → id target
(`ChatInput.insertSessionMention` → `sessionMentionTargetsRef`), so what the send path expands
(`resolveSessionReferences`) is what the box shows. The menu used to cut the label to 50
characters, so the mention sat in the composer as literal text: a cut label names no session. The
insert goes through the composer's own caret insert (`insertTextAtCaret`) — native undo, the
surrounding text kept, the field focused, nothing sent.

**A composer's attachments survive a reload** (`lib/draft-attachment-store.ts`). localStorage is
text only — it shares a ~5 MB origin budget with the drafts, and a screenshot is not a few
kilobytes — so a New Session page refreshed in the middle of a prompt kept the words and threw
away the picture the words were about. The bytes go to IndexedDB (`pi-web:draft-attachments`, one
record per durable draft key: a session, or a project's `parked-new:<cwd>`) under caps (10 images,
4 MB each, 8 MB per composer, 10 composers, oldest evicted), and `loadStoredDraftAttachments`
reads them back: the composer asks per key and applies them only while it has nothing attached, so
a screenshot pasted while the store opens stays the user's. A write is skipped when the
attachments have not changed (the signature), so typing never carries a screenshot to disk. A send,
a cleared box and a sign-out remove the record; where the browser has no IndexedDB the draft simply
stays in memory, as it did before.

Two rules keep the record alive across the reload they exist for, and both are about *which* key a
write answers for (`durableAttachmentsKey`, `durableAttachmentsKeyForRead`,
`durableAttachmentsKeyForWrite` in `lib/draft-store.ts`):

- **A composer's own key is not durable.** `new:<draftId>:<cwd>` is a new id on every page, so the
  bytes live under the project's parked draft, which the shell mirrors. A read may fall back to
  deriving that parked key (the shell registers the mirror a beat after the composer mounts); a
  write may derive it only once this page has the record in hand. The composer key is also not
  parseable by splitting on `:` — a restored composer's id carries a cwd and a Windows cwd carries
  a drive letter — so the derivation matches the cwd suffix against the parked keys the page knows.
- **Only the page that has the bytes may delete them** (`ownedDurableKeys`, `dropDurableRecord`).
  A reload writes text-only drafts before its async read of the bytes has landed — its own restore,
  the handover from the parked key (`rekeyDraft`, which passes `keepDurableAttachmentsWhenEmpty` and
  merges one draft rather than concatenating two), a composer that moved on — and a delete from any
  of those is the screenshot lost on refresh. A send always takes the record with it; taking a
  picture out deletes it, because that page wrote it or restored it.

The composer adds one guard of its own: `attachmentsTouchedRef` in `components/ChatInput.tsx` marks
a key whose attachments the user edited on this page, and a restore snapshot that lands after that
is dropped — the box the user just cleared must not be refilled by the store's older answer.

**The armed Send Later moment travels with the draft** (`ChatDraft.sendLaterAt`,
`components/ChatInput.tsx`). The words of a prompt written for 09:00 tomorrow are only half of what
the reader composed; the pill above the card is the other half. The moment is composer state, so a
tab switch (or a reload) brought the words back over a box that sent **now** — the draft was
recovered and the schedule was not, and the Send that followed did the opposite of what was written.
So the moment is a field of the draft: written by the composer's own persist effect (memory and the
localStorage copy — `draftChangedSinceStored` counts a moment over unchanged words as a change, the
way a text-only comparison silently leaves it off the disk), read by the composer's state
initializer on mount and by the draft-key switch effect, which hands the previous conversation's
moment into its own draft and takes the incoming one from the draft it opens. A moment already past
restores armed, exactly as the waiting row's pencil arms one: the pill calls it past, the press is
refused in words, and nothing fires at once. A submission that comes back carries the moment with it
(`ChatInputHandle.restoreSubmission`'s fourth argument, and `restoreDraftSubmission` for a box that
is not mounted), which is how a refused schedule returns a prompt *with its schedule*, and
`restoreScheduledPrompt` passes the moment it is re-arming through that one path. The moment stays
out of the per-device composer copy (`pushDeviceCopy` is handed a snapshot without it): a copy read
on another machine is a prompt to pick up, there is no pill on a row, and the wait belongs to the
machine that armed it.

`lib/draft-attachment-store.test.mjs`, `lib/draft-store.test.mjs`,
`components/sidebar-insert-into-chat.test.mjs`, `components/SessionSidebar.session-search.test.mjs`
and `e2e/search-draft-insert.mjs` pin these.

## The right panel opens on a terminal

`handleRightPanelToggle` opens a project panel onto its shell: with a live terminal
tab it activates that tab when nothing is shown, and with none it calls
`handleOpenTerminal(visibleProjectCwd)` — it no longer opens the file list, which is
behind its own header button (`handleFileTreeToggle`, `fileTreeOpen`). A chat has no
shell (`isChatWorkspaceActive`), so a chat panel with no tabs still falls back to the
tree, and a chat's hidden cwd is never a terminal cwd. On a phone the toggle opens the
panel and nothing else: `!isMobile` gates the empty-panel tree fallback, because there
the panel covers the conversation and expanding it is not a request to see the tree —
the panel's empty state carries its own `contextPanel.showFileList` button
(`.right-panel-empty-action`) as the way in. Because the panel's open path
calls `handleOpenTerminal`, the toggle is declared *after* it in `AppShell.tsx` (a
`useCallback` dependency array is evaluated during render: declaring it first reads an
uninitialized `const`). The toggle also raises a phone's keyboard through
`lib/terminal-focus.ts` — see [../terminal.md](../terminal.md).

# 本地定制与桌面上游同步

单选菜单（Config、推理级别、模型、表单选择与项目/分支/worktree）与设置导航共用左侧蓝色短条和选中底色，不使用对号。默认值星标保持独立：空心星直接可点，保存成功后显示点亮的实心星，无底色、边框或阴影；保存时菜单保持打开。保留键盘焦点提示与 4px 行间距。

选项几何统一由 `app/native-theme.css` 的 `--choice-*` 定义：设置导航基准的 8px 内边距和 5px 行圆角，Config 基准的 4px 行间距。弹层内层滚动容器 `.app-menu-list` 不额外增加 padding；不得为 Config、推理或模型各自叠加一层边距。`e2e/option-controls.mjs` 测量真实设置页与各类弹层的选项边界，而非仅检查 CSS 声明。

同步桌面上游时遵循 [同步流程](../fork-sync.zh-CN.md)。统一选项菜单、4px 行间距、
独立 Config 入口、发送按钮与输入框底部圆角同心、顶部操作靠右，以及运行时 home
解析必须保留；拆出的上游组件要接入这些规则，不能用旧组件替换上游功能。

## Anchored menus: the tab bar's `+`, and the file list's `Open Project/Folder`

- **The layer is the whole story.** `AppPopoverMenu` is portalled to
  `document.body`, so it is a sibling of the panel columns and shares the page's
  stacking order: the right panel is `z-index: 100` from 960px up
  (`.right-panel-container`) and the sidebar is 200. `.app-popover-menu` therefore
  wears `var(--z-popover)` (650), the layer the notice shelf and the other
  window-level menus use. It used to share the Git context menus' rule and their
  `z-index: 70` — a number that only orders a menu *inside* a panel's own
  stacking context, which is where `.git-menu` and `.file-tree-menu` are drawn.
  Out on the body, both menus painted **under** the panel that opened them: the
  menu was on screen, every row unreachable, and the buttons that call the real
  work (a terminal, a temp file, a project) did nothing. `e2e/popover-menu-layer.mjs`
  measures it with a hit-test at a row's centre and a demoted pass that puts 70
  back, so the check is known to see the bug.
- **One surface, one width, one motion.** `.app-menu` palette, `.app-popover-menu`
  placement (`position: fixed`, `width: 244px` as the floor), the
  `native-popover`/`is-closing` pair from `hooks/usePopTransition.ts`, and
  `useMenuNavigation` for arrows, Home/End, Escape and initial focus. The box
  takes the width the placement was computed with (`width={menu.width}`) — a menu
  placed for 292px and painted at 244px leaves its rows' hints floating.
- **The `+`'s rows** (`tabOpenMenuItems` in `components/AppShell.tsx`): Open
  Terminal (only with a project, and never in a chat, which has no shell), Open
  File, Open Folder, New Temp File. A chat carries neither the file row nor the
  folder row — its own guards refuse them.
- **The web's Open File row opens the app's own file window**
  (`tabBar.openFileBrowserTitle`; `DirectoryPicker` with `mode="file"`, the folder
  window's sibling): the window reads the server's own disk
  (`/api/cwd/browse?files=1`), so its answer is a path and no OS sheet pops out from
  under the page. The file's folder is granted through `/api/cwd/validate` before the
  tab names it, and the tab is a normal file tab — read and auto-saved at that path.
  The row is enabled on both surfaces and its title says which window is coming. The
  earlier shapes are superseded: a disabled row with `tabBar.openFileNeedsDesktop`,
  then a device sheet (`showOpenFilePicker` / `<input type=file>`) that answers with
  bytes and a name and never a path.
- **A temp file is a tab with no path** (`lib/untitled-tab.ts`, the `untitled`
  tab kind): numbered past every temp tab *by id* (the label is translated, so
  counting labels would reuse a name), editable at once, no fetch, no watcher, no
  auto-save. It opens in **Markdown** (`UNTITLED_DEFAULT_LANGUAGE`, carried as the
  tab's `languageOverride`, because a pathless buffer has no extension for
  `languageForPath` to read and plaintext left it uncoloured, with a Markdown menu
  whose rows had nothing to work on) and **wrapped** (the prose rule, answered by the
  viewer's `untitled` flag — see [files-and-access.md](files-and-access.md), “Which
  lines wrap”). Both are opening defaults, not locks: the header's language menu and
  wrap button write the tab's own choice, and the panel's record carries that language
  and that wrap beside the buffer's text, so a reload reopens the document the reader
  left. `Cmd/S` goes to the shell, which owns the tabs. Desktop: the OS
  **save** panel, then the native write, then the temp tab becomes the file tab.
  Web (`lib/browser-save.ts`): a handle this page already holds for the tab
  writes with no dialog and the tab takes the chosen name; where it holds none,
  the app's own folder window answers the save (the shell's `setSaveTargetPick`
  path — the shell's comment is explicit: "No Finder, no Explorer, no
  `showSaveFilePicker` sheet", and an answer that is a path on the server's
  computer is the only kind the editor can open back). A cancel keeps the
  buffer dirty, on every platform. A handle-written tab's label is the file
  name, never a path (a `FileSystemFileHandle` names its file, never its
  folder). `pickNativeSaveTarget`/`rememberWebSaveHandle` in `lib/browser-save.ts`
  keep the picker contract the handle path speaks; the shell no longer calls them.
- **The file list's toolbar button is `Open Project/Folder`**, not the
  generated-folders eye: `Open Folder`, the projects the app knows under a
  caption, the separator, and the tree's own generated-folders switch. The
  current project carries the check; the row's tooltip is the full path, because
  the path is the identity and a workspace of linked worktrees is a list of rows
  whose visible names are identical.
- **The menu's box is capped to the height the placement estimated, and its rows
  scroll.** `maxHeight={menu.maxHeight}` — the shared `MENU_MAX_HEIGHT_CSS`, or
  `menuMaxHeightCss(n)` for a caller that narrowed the number — is the same number
  `menuExpectedHeight` buys the placement with, and the panel wears it
  (`overflow-y: auto`, `overscroll-behavior: contain`). The app can know dozens of
  projects: a box with no cap of its own grew past the estimate, ran below the window's
  bottom edge, and its last rows sat painted on screen and unreachable, with no scroll
  anywhere to get to them. `useMenuNavigation` keeps the keyboard honest in a capped
  menu: the row an arrow key moves to is revealed (`scrollIntoView({ block: "nearest" })`)
  after the `preventScroll` focus that leaves the page behind the menu where it was.
  Pinned by `components/TabBar.open-menu.test.mjs`, `components/AppShell.open-anything.test.mjs`
  and `lib/menu-placement.test.mjs`.
- **The project list is state, not a derived view** (`lib/added-projects.ts`).
  The sidebar's projects come from the sessions on disk, and `Open Folder`
  creates no session — so a folder adopted through this menu was gone on the next
  restart. The added folders are kept in `localStorage` (`pi-web:added-projects`),
  keyed by `projectKey()` (the canonical path, never the display name), capped at
  24, newest first, merged with the active folder and the sidebar's roots
  (`projectMenuRoots`). A row is a memory, not an authority:
  `handleSelectKnownProject` validates the folder through `/api/cwd/validate`
  before anything switches, prunes it from the list when it is gone, and says so
  (`files.projectUnavailable`).
- **Files.** `components/AppPopoverMenu.tsx`, `hooks/useAnchoredMenu.ts`,
  `hooks/usePopTransition.ts`, `lib/menu-placement.ts`,
  `lib/composer-panel-placement.ts`, `lib/untitled-tab.ts`, `lib/browser-save.ts`,
  `lib/added-projects.ts`, `lib/project-directory-pick.ts`,
  `app/api/desktop/open-path/route.ts`, the `tabOpenMenuItems` /
  `filesProjectMenuItems` / `adoptProjectFolder` / `handleSelectKnownProject`
  blocks of `components/AppShell.tsx`, `.app-popover-menu*` in
  `app/native-theme.css`.
- **Checks.** `e2e/popover-menu-layer.mjs` (the layer, the width, the pop, the
  hit-test, the demoted pass), `components/TabBar.open-menu.test.mjs` (the
  surface, the shared width, the popover layer in the sheet),
  `components/AppShell.open-anything.test.mjs` (the rows, the temp file's save on
  both platforms, the project menu, the prune), `lib/untitled-tab.test.mjs`,
  `app/api/desktop/open-path/route.test.mjs`,
  `node --test scripts/ui-menu-consistency.test.mjs`.

## 输入框单按钮与待发送队列

- 输入框只保留一个圆形主操作：空闲时发送；运行中且草稿为空时停止（方块）；运行中有文字或附件时，点击或发送快捷键都加入“完成后发送”队列。不要重新引入 Steer / Follow-up 双按钮或底栏重复的 Stop。
- `ComposerOutbox` 把待发送消息贴在输入框上沿；每条消息支持立即发送、取回编辑、删除。窄窗口操作使用图标和完整无障碍标签，触屏点击范围至少 44px；不使用彩色描边区分队列模式。
- 待发送行的文字与排队图标之间留左侧间距：行 `gap` 加 `.composer-outbox-preview` 的 6px `padding-left`，桌面实测 14px，使多条消息沿自己的左边距成列，而不是文字顶到图标边缘。`e2e/composer-outbox.mjs` 量取文字起点相对图标（窄窗口图标隐藏时相对输入卡片左缘）的距离。
- 输入卡片是一列：文本域在上、独占整行宽度，下一行依次是 `+` 附件按钮、会话控件（`.chat-composer-controls`）、发送按钮。控件不再摆在卡片下方，长文本横贯卡片输入，操作就在文字手边。文本域用 `flex: "none"`，因为列布局里 `flex: 1` 等于零基准，会把自适应高度压回 `minHeight`（`components/MobilePwaLayout.test.mjs` 钉住）。
- 这一行的控件只有图标：推理级别、工具预设、模型选择都不显示文字，统一 32px 方按钮（`--control-h-lg`）；文字搬进 `title` 与 `aria-label`（`"Change reasoning level: medium"`、`"Change tool preset: Chat only"`、`"<模型名> — Change model"`、压缩停止按钮是 `"Stop compaction · Compacting (2/3)…"`）。`ModelSelector` 用 `iconOnly` 属性进入这种形态，Settings 与模型对话框的 `field` 形态保留文字标签。项目与分支标签保留文字：它们说明的是“哪个目录、哪个分支”，属于身份，不是设置。
- 手机的控件条收在“更多控件”按钮里，而这个按钮紧跟在 `+` 背件按钮后面（2026-11-25 要求：模型 chip 也收进弹层，More 不再摆在卡片右缘）。`.chat-composer-controls` 在手机是 `auto minmax(0, 1fr)` 两列栅格，靠 `order`（控件 1、标签格 2）换视觉顺序（Tab 顺序不变）；弹层绝对定位在 More 的**左**缘（`left: 0`，靠右锚会开去卡片外）。收起时行内不写模型名，所 More 的 `title` 带上它（`"更多控件 · 更换模型：<名>"`），`aria-label` 仍是短句。`iconOnly` 的 `ModelSelector` 根节点宽度随字形（`width: undefined`、`flex: 0 0 auto`），关闭按钮 `flex-shrink: 0` 保住 36px —— 弹层里五个 32px 字形必须 1px 相连（Chromium 与 WebKit 在 390px 实测：模型后曾有 22px 空隔，关闭按钮被压到 15px）。`components/ChatInput.composer-row.test.mjs` 钉住。
- 发送按钮仍是行内最后一个控件，保持与卡片右下圆角同心；`e2e/composer-geometry.mjs` 在 12/14/20/24px 字号、深浅色、1280/390/320 宽度下量取：文本域宽度等于卡片内宽、行内按钮同一水平线（手机 More 弹层是绝对定位，不计入）、控件按钮无文字且 `title` 非空、发送圆与卡片圆弧圆心重合。
- 手机键盘弹起时 `.chat-composer-controls` 被 `html[data-keyboard-open]` 隐藏，而它正是这一行的弹性填充块：填充消失后整行靠左堆叠，发送按钮离开卡片右下角（WebKit 390px 实测 Send 在 x=130，卡片右边界 366，右边留出一条空带 —— 就是用户发来的手机 Safari 截图）。`.chat-composer-actions > .composer-send-button { margin-left: auto }` 让 Send 在有控件条和没有控件条时都钉在角上。`e2e/composer-ios.mjs` 用 **WebKit** 量这条（Chromium 的手机模拟看不出这类问题），带对照 pass（移除该规则 Send 漂移约 200px）并断言 fixture 的 class 链与 `ChatInput` 一致，防止 fixture 与被测对象漂移。
- 文本域的宽度来自这一列的 `align-items: stretch`，不是 `width: 100%`：卡片内缩是它的 padding（再加编辑器左侧 4px），整宽 *加上* 水平 margin 会把文字推出卡片右边界 8px（手机上光标落在边框里）。被拉伸时 margin 只能内缩，所以 `ChatInput` 不设行内宽度，规则是 `width: auto; margin: 8px 0 0`。这个配对是承重的：该 bug 曾因样式表里一次手改 margin 而复现，`components/ChatInput.composer-row.test.mjs` 钉住 `width: auto` 且禁止 `margin: 8px;`。
- 输入卡片没有“清空”按钮：文本域选中即可删除，键盘已能完成的事不该占去一行里属于无快捷键控件的位置；`chat.clearDraft` 随按钮从三个语言文件删除，`onClearDraft` 同时从 `ChatInput` 与 `ChatWindow` 移除。附件的移除控件各自带无障碍名称（文件的 `chat.removeAttachment` 含文件名，图片的 × 是 `chat.removeImage`，此前只是无标签图形）；历史编辑模式由自己的 Cancel 退出。
- `/ commands · @ files · # sessions` 提示与占位文字同占一行：它在卡片内绝对定位（`top: calc(8px + (var(--composer-line-height) - 1.4em) / 2); right: 0`），不再在文本下多撑一行、把提示挤到视线之外；`pointer-events: none` 不抢点击，显示条件不变。`+` 附件按钮默认和附带附件时都不加底色，附件状态只改图标颜色。文本域 CSS 只留上边距：`width: 100%` 再加横向 margin 会让文字越出卡片右缘 8px（e2e 量取文字右缘不越过卡片）。
- 立即发送通过 SDK prompt admission 的 `steer` 在下一个可接收指令的时机引导当前任务，不承诺强制中断正在进行的工具调用。编辑通过 `restoreSubmission` 合并到原会话草稿，保留已有输入与图片。
- 验证：`node e2e/composer-outbox.mjs`，覆盖深浅色、1280/390/320 宽度、换行同心圆角、排队/编辑/删除/引导、页面刷新及停止后的队列状态。


## 外观与背景

外观页的 `FontSettings` 分别选择界面与代码字体；常用字体通过共享 `AppSelect` 选择，
自定义名称显式应用，恢复默认时移除界面设置的覆盖，让原有 `custom.css` 重新接管。
`useFonts` 在 AppShell 生命周期中恢复配置、即时应用并串行保存到
`pi-web/settings.json` 的 `fonts`，旧读取不能覆盖新选择；失败保留本地预览并提供重试。
`FONT_INIT_SCRIPT` 只从本地缓存恢复首屏，服务器选择负责跨端口恢复。
界面字体同时覆盖标题，代码字体更新已有 xterm 的字体与尺寸，不重建终端会话。
默认字体栈保留上游的原生等宽字体优先级和中文回退；通过 `--font-*-default`
接入字体选择器，恢复默认时同时恢复上游的字体顺序。
字体名称为单个本机 family，不下载字体，不改写用户样式表。
桌面外观页通过 `listInstalledFontsNative()` 和受桌面进程 token 保护的 `/api/desktop/fonts`
读取本机字体；Windows 使用系统字体集合及其本地化名称，macOS 使用 system_profiler，Linux 使用 fontconfig。
两种字体选择器沿用 AppSelect 的菜单、键盘导航和间距，读取失败保留手动输入并提供重试。
字体为默认值时隐藏恢复按钮，改动后显示可用的恢复操作；标题行保留高度。
字体保存状态仅供读屏播报，不插入可见行挤动布局；错误仍显示并可重试。
嵌入设置的配置面板与侧栏共用 `--surface-elevated`，与常规/外观内容底色一致，控件和选中态仍使用各自 token。
设置行的 `.settings-option-action` 使用 `align-self: center`，与多行说明整体居中。
终端说明与 Shell 工具一致，使用标题与选项之间的 `.settings-general-description`，不放进选项卡片。
回归：`node e2e/fonts.mjs` 覆盖真实设置页、即时预览、保存/恢复、错误、菜单及按钮几何。

外观页只提供明暗模式，没有背景选择；侧栏、窗口和设置外框是同一个中性纯色（`--canvas-background`），
强调色用 CSS `AccentColor` 跟随系统。`THEME_INIT_SCRIPT` 先使用浏览器缓存避免刷新闪烁。相关回归：`node e2e/appearance.mjs`。

**悬停态是一层实心色，不是一扇窗。** 调色板的 `--bg-hover` 是 4–5% 的叠加层（浅色
`rgba(0,0,0,.04)`，深色 `rgba(255,255,255,.05)`），因为它要盖在桌面端半透明的 vibrancy 窗口上；
右侧面板头部下面没有实心底色，面板右上角的 × 就把这层叠加直接铺在头部上，指针移到准备按的控件上时
读起来像控件变淡。用 `color-mix` 合成并**不能**修好：把 5% alpha 的颜色和不透明颜色混合，
得到的层大约只有*一半*不透明（浏览器实测 `color(srgb … / 0.52)`），壁纸仍会从悬停的按钮后透出。
所以现在实心铺底：`background-color: var(--surface)` 作为控件所在的底，`background-image:
linear-gradient(var(--bg-hover), var(--bg-hover))` 作为叠加色，在每套配色里都是一层实心，
图标同时提到 `--text`。同样的写法覆盖 `.right-panel-close:hover` 与 `.terminal-panel-header button:hover`。
`e2e/panel-hover-wash.mjs` 在真实浏览器里量明暗两套：实心底、叠加色、合成后与所在条至少差 3 级，
并带一次对照（旧的 `color-mix` 写法确实是半透明，证明断言不是瞎的）；
`app/native-theme-hover.test.mjs` 钉住声明，并禁止裸叠加层与悬停态的 `opacity`。

**worktree 是项目的检出，不是一个新项目。** 在 `tab-to-find-worktrees/fix-wt-test-first-click-delayed-scroll`
里，头部和输入框都显示那串工作目录名，而用户从没选过这个名字。两处现在读目录所属的仓库
（`hooks/useProjectBranch.ts` 的 `useProjectIdentity(cwd)`，其 `readProjectIdentity` 导出并有单元测试）：
标签用项目的显示名（`getProjectDisplayName(projectRoot, availableProjectRoots)`，与其它项目名同源，
重名的 basename 仍会消歧），前面的图标换成 branch chip 一直在用的检出图标 —— 头部由
`TopbarProjectChip` 的 `isWorktree`，输入框由 `ComposerProjectChip` 的 `isWorktree`（`ChatWindow` 传
`composerProjectRoot` / `composerProjectIsWorktree`）。已存在的会话从会话文件里带这两项
（`SessionInfo.projectRoot` / `isWorktree`），新会话按当前目录解析，所以和旁边的 branch chip 一致。
只有 linked worktree 才换图标、换项目名；普通检出仍显示目录名，因为那里目录就是项目。
worktree 自己的路径没丢：项目 tip 的 `Path` 行就是正在工作的目录，branch chip 说那里的分支。
`components/AppShell.worktree-project.test.mjs` 钉住解析与四处佩戴。

**头部行的顺序是 `[文件夹] 项目  [分支] 分支  [机器人] ✓2 ⚠1 ↻3  [侧聊] 2 ↻1  [时钟] 11m5s  [上下文]`。** 家族运行的计数紧跟在分支后面（它们是工作的状态），时钟是这段状态的尾巴，上下文环收尾；时钟曾排在计数之前，整行读起来像以标签结束。`components/TopbarSubagents.tsx` 是**一个按钮、两个分组**：一个家族含两种成员（ADR 0007），`countSubagents` 与 `countSideChats` 分开计数 —— 委派运行与用户自己开的会话是两件事，混在一起的 “6 runs” 无法据以行动。每组以该类型在别处已使用的图标开头（Agents 面板的机器人头、输入框与侧栏的圆圈加号）。两组打开同一个面板，所以放在**一个**控件里：两个 `role="button"` 兄弟节点等于同一动作两个目标，手机上还多一次 Tab。可访问名是两句拼在一起。

**引导的机器人头与行里其它图标同字号（11px，即第二行的字号）**：在 11px 时它比旁边的数字还小，行首的标签看起来像一个计数桶，所以曾被放大到 19px；随后用户的请求把尺寸收回并给出规则 —— “第二行所有的图标要和那行文字的字号一样，现在这些图标偏大”（2026-08）。现在行用一条 CSS（`.app-topbar-subtitle-row svg { width: 1em; height: 1em }`）把每个图标（目录、分支、机器人头、侧聊气泡、计数图标、任务头、时钟、上下文环）定成 `1em`，`--topbar-chip-glyph`（chip 的下限）随之为 11px；图标原先在同一行 11px 的文字里散成 11/12/13/13.5/19，逐个传 `size` 正是散开的原因。机器人头现在是 11px 的盒子，但**盒子不等于墨迹**：这颗头的图形只占它 24 单位画框里的 14 单位（rect 在 x 5–19、y 7–18，旋钮在 y 4），所以 11px 的盒子只画出 6.4px 的墨，而目录（20 单位）、分支、时钟与运行头（18–19 单位）都画出 8.25–9.2px —— 这就是“引导的机器人头现在比其他图标小很多”。“裁 viewBox”是答案：`viewBox="3 2 18 18"`，把 14 单位的头居中放进 18 单位的窗口，墨迹 8.56px，回到行里的尺度；路径不动（侧边栏行、Agents 面板与 Settings › Agents 仍在完整的 24 画框里画同一颗头）。**描边跟着画框走**：18 单位窗口上的 1.4 画出本行 0.87px 的线（正是 24 单位上 1.9 的效果），而裁切后的 1.9 会画出 1.16px，紧挨侧聊气泡时显粗。计数图标（对勾、停止、运行头）与侧聊气泡同尺寸 —— 计数图标的尺寸属于它所计数的那个数字，而 `AgentRunningIcon` 是 Agents 面板行图标的默认尺寸。`placeAgentsPanel` 读的是药丸的实时盒子，面板会跟着走。测试钉住 `width="11" height="11"` / `viewBox="3 2 18 18"` / `strokeWidth="1.4"`（并禁止来自完整画框的 24 画框与 1.9 描边）、行里的 `1em` 图标规则，以及运行头的 `{ size = 11 }` 默认值（该图标另有 `pulse`，默认 `true`：Agents 面板的 “Current” 借同一颗头，但以 `pulse={false}` 静止地画 —— 闪烁属于正在运行的执行）。

**两组之间不画分隔线**：一个按钮内部出现竖线，会被读成两个控件（就是用户指出的样子）。
间隔只靠 10px `margin-left` 和每组自己的引导图标（机器人 / 圆圈加号）；测试断言兄弟规则只有 `margin-left: 10px`、**没有** `border-left`，且不存在 `.app-topbar-family-group--side::before`。

**家族计数与上下文环默认是灰色，指针到达时才点亮。** 在一行灰字末尾放一个 accent 图标和
一个 accent 圆环，看起来像两个随时可点的控件，而打开 Agents 面板的计数按钮此前完全没有按下态
（无法回答“这能不能点”）。现在 `.app-topbar-subagents` 在 `:hover` **与** `:focus-visible` 都戴上
头部行同一枚药丸（`padding: 1px 4px` + `background: var(--bg-hover)`，实测与分支标签的高亮背景相等），
文字 `--text-muted` → `--text`，并且**侧聊分组**（图标 + 数量）随悬停 / 聚焦由 `--text-dim` → `--accent`。
`e2e/topbar-project-row.mjs` 用 Tab 走到该控件并检查 `document.activeElement`（脚本聚焦不会触发
`:focus-visible`），顺带证明它只有一个 tab 停靠点。上下文环的颜色交给样式表拥有：`--ctx-ring`
静置 `var(--text-dim)`，悬停 / 聚焦 / 提示打开时 `var(--accent)`，组件只用 `stroke="var(--ctx-ring)"` 画弧。
**唯一写在组件里、永不依赖指针的状态是阈值红**（`CTX_DANGER_PCT` = 90%）：需要悬停才出现的警告等于没人看见的警告，
因此 fixture 的 `?danger=1` 断言无指针时弧线就是 `var(--danger)`。

**图片预览的 × 也使用实心层。** `app/globals.css`（上游文件，逐字节一致）写的是
`.image-preview-close:hover { background: var(--bg-hover) }`，而这个按钮浮在对话框
`rgba(0, 0, 0, .72)` 的遮罩上：在输入框里点开附件图片、再把指针移到右上角的 ×，底板就“有点透明”
（照片透过了控件）。fork 在 `app/native-theme.css` 里用同一套不透明底 + 渐变着色覆盖它。
`e2e/panel-hover-wash.mjs` 在照片遮罩上实测：底板 alpha 为 `1`、合成结果与遮罩相差 185 级，
并额外装回上游规则做对照（其 alpha 是 `0.04`），保证断言不是瞎的。

**侧聊没有“结果”。** 只有 subagent 的 relation 带 `status`；用户正在输入的会话谈不上“已完成 / 已中止”。所以侧聊分组只报数量与正在运行的条数（`{total} 个侧聊 · {running} 运行中`），语言文件里不存在 `chat.sideChatsCompleted` / `chat.sideChatsAborted` —— 给会话画 ✓ 是编造数据，`components/AppShell.topbar-branch.test.mjs` 断言这两个 key 在三种语言中始终**不存在**。

worktree 的分支菜单列的是**仓库的**分支：`fetchProjectBranchMenu(cwd)` 按被询问的检出取数据，
返回属于它即可接受 —— `data.projectRoot === cwd`，**或** `cwd` 在返回的 worktree 列表里。
只用相等判断会把每个 linked worktree 都拒掉（接口对 worktree 回答的是仓库根目录），
于是十几条分支的仓库显示成 “No other branches”。守卫没有删掉：不相关项目的响应仍不能画进这个菜单，
`root: cwd` 就是动作真正执行的检出。

## 设置选项细节

`ConfigSidebarList` 与 `.config-sidebar-group` 都按共享 `--choice-*` 留距；模型供应商的
子项容器同样使用 `.config-sidebar-group`，不能重新引入零间距或行内 margin。
分段控件共用 `--segment-*`，内衬和按钮间隔都引用设置行间距的 4px（5px 内圆角、9px 外圆角），涵盖明暗、语言、
发送快捷键、Diff 和作用域。选中状态在鼠标悬停自身或相邻项时必须保持；键盘焦点与禁用语义保留。
文件与 Artifact 的预览／源码切换也使用这套分段控件参数，工具定义列表同样保持 4px 行间距。
`node e2e/settings-controls.mjs` 测量真实设置组件，不只断言 CSS 字符串。

输入框加号沿第一行文字居中；SVG、占位文字和实际文字用同一行高计算。加号不是字符，
不能用字形基线偏移来补偿；多行仍保留右下发送按钮的同心几何。几何回归覆盖全部字号范围。

## 右侧面板的 Git 视图

面板头部那个 git 图标（`.right-panel-tab-strip` 里的 `.git-panel-toggle`）打开三层视图：**分支树 →
该分支的提交 → 该提交的 diff**（`components/GitPanel.tsx`）。按钮是文件列表开关的兄弟，两条 `order:-1`
规则让“这个面板的两种视图”并排站在行首；chat 工作区没有仓库（`visibleProjectCwd` 为 null），所以
`visibleProjectCwd && !isChatWorkspaceActive` 之外不给按钮 —— 没有仓库的面板不该问 git。
打开视图时面板内容区交给它：侧聊标签和“没有文件打开”那行让路，项目的 shell **保持挂载**只被
`hidden` 并告知自己不再 active（`components/AppShell.closed-panels-inert.test.mjs` 的语义），
读历史记录不会重启终端。从视图里点一个文件走的是 shell 唯一的 `handleOpenFile`，面板随之交回文件标签。

它没有第二份任何东西：分支行就是 composer 分支菜单那套（`fetchProjectBranchMenu`、`buildBranchRows`、
`buildBranchTree`、`flattenBranchTree`、`filterBranchRows`、`currentCheckout`，连三个字形和
`remote` 标签也是同一批 class）；补丁由 FileViewer 导出的 `DiffView` 绘制（**只有一个 diff 渲染器**），
单文件的段落由 `lib/patch.ts` 的 `patchForFile` 从同一份 patch 里裁；文件路径用 `joinFilePath` 拼。
提交与补丁来自两个新路由 `/api/git/commits` 与 `/api/git/commit-diff`，git 只经
`lib/git-changes.ts` 导出的 `runGit` 运行（`lib/git-log.ts` 是唯一的提交层）：merge 提交按**第一父提交**
出 diff（`git show` 对 merge 什么都不打印），patch 上限 2MB 并点名 `reason: "too-large"`，
分页上限 200，ref 过 `isSafeGitRef` 且所有 rev 参数带 `--end-of-options`。

**不定时轮询。** 视图在显示时读一次，两个按钮（重新读取 / 从远端获取）是仅有的其它 git 入口：
开着的面板每几秒起一个 git 进程是这台机器不该做的事。加载中／空／失败三种状态都用文字命名
（`gitPanel.*`，三种语言齐全），因为“一个转圈”不说明它在等什么，失败则把 git 说的那行带出来。

手机上的两条实测：`(pointer: coarse)` 下按钮 36×36（390px 下 x=51，文件列表开关 x=11 同为 36），
三层都不产生横向页面滚动（`scrollWidth 390 <= 390`）——长列表在 `.git-panel-list` 内滚，
长行在 `.git-panel-diff` 内滚，页面从不横滚。断言在 `components/AppShell.git-panel.test.mjs`（源码）、
`lib/git-log.test.mjs`、两个路由测试、`lib/patch.test.mjs`，量在 `e2e/git-panel.mjs`（fixture，390 与
1280）与 `e2e/git-panel-live.mjs`（对着共享 dev server 量真实仓库，需要 dev server 在跑）。
fork 的 CSS 只追加在 `app/native-theme.css` 末尾一节，全部使用 token。

**The workspace panel's open/closed control is the topbar's, at every width.** The
phone used to get its own `position: fixed` `.right-panel-toggle-button` parked in the
topbar's corner square. The topbar is `position: relative` at `--z-chrome` (measured
`200`) and the toggle sat at `--z-dropdown` (`120`) — inside the topbar's own box, the
opaque bar paints *above* it, so on a phone the collapse button in the screenshot's
corner existed in the DOM, was measured on screen, and was painted over: nothing to
press. A control the user is told to press has to live in the layer that owns that
corner, so the topbar renders `renderMainFileToggle()` unconditionally
(`{showFilePanelToggle && renderMainFileToggle()}`, no `!isMobile &&`), the overlay is
deleted from the sheet, and the two reserved lanes that used to keep its square clear —
`.app-topbar--panel-closed { padding-right: 52px }` and the tab strip's
`padding-right: 52px` — are gone with it. Under a finger its plate is **the header's
one chrome square**: `.app-topbar .main-file-toggle` and `.app-topbar .app-topbar-more-trigger`
both go to `var(--control-height-sm)` — the box `.native-icon-button` (the sidebar's way
back) declares with `!important` — and the 44px fingertip is the vertical `::before` band
described above, not a wider plate. The sheet's old 44px box for this control made the
phone's header show a 28px chip at its left end and two bigger plates at its right; the
installed-PWA safe-area inset moves the *bar*, and
the control rides with it. `e2e/panel-collapse.mjs` measures it at 390 and 1280: the
button is in the bar, in flow, inside the bar's vertical band, in its right corner, its
plate matches the More trigger's and the sidebar reopen's, its `::before` band reaches
44px, and `document.elementFromPoint` at its centre comes back as the button (that is the
paint-order regression, caught where it happened). The panel's own `Hide workspace` in
`.right-panel-tab-strip` is the close control while the panel covers the bar.

**The panel's columns are measured before they are trusted.** The narrow-panel rule
(`fileTreeNarrow`, auto-collapsing the file tree while a file is being viewed) read
`panelBodyWidth > 0 && …` — and a dev-mode mount answers that test with `0`:
`panelBodyRef` is a callback ref, StrictMode runs its cleanup (which disconnects the
`ResizeObserver` and never re-fires it at the same size), and the width stays at the
initial `0`. An unmeasured panel read as a wide one, the tree kept its 300px column of
a 538px panel, the Markdown outline's fixed 268px `flex: none` column took the
remaining 240px, the document's column fell to **0**, and Monaco mounted 0 wide — every
character on a line of its own, in an editor that never re-lays out because its box
never changes size again. That is the user's "`npm run dev` shows an empty file,
`npm start` is fine": the dev server's first route compile keeps the file's read (and
the panel's layout) in that unmeasured window, a production build answers it in
milliseconds. Two rules, both pinned: `panelMeasuredWidth = panelBodyWidth ||
rightPanelWidth` (the resizer's width is known at the first render, so the test never
answers from a measurement that has not happened), and `.file-toc { max-width: 45% }`
(the outline is a guest in the document's row and can never own it).
`e2e/editor-layout.mjs` measures the row, the outline's share, the document's column,
the Monaco box, and the editor's own text — a file whose words read as words is the
proof the layout is not collapsed.

**The panel's side columns are plates, not framed cards.** The file list and a Markdown
file's outline paint one token, `--file-list-bg`, a notch deeper than the sidebar's plate in
both themes, and neither carries a hairline on its inner edge: the step in the plate is the
separation, and a rule drew a second line beside it. The outline's width is the reader's
(dragged from the column's left edge, kept per device, 45% of the row as its cap) and its floor
is measured — the width of the header's view control (the `.file-viewer-mode-switch` wrapper,
carrying the one `File Mode` button that replaced the `Source / Preview / Diff / Edit` tabs), the
narrowest row the file's header can be. A file's own header rows paint `--file-header-bg`, which is
`var(--editor-bg)` in both themes, so the header is the top of the file's page and not a band
of the panel's. The rules and the pins are written out in
[editors-and-search.md](editors-and-search.md).
