# Background Tasks — the header's task monitor

A chip in the title row, right behind the subagent counts, opens one card under itself: this
conversation's background tasks, read from the `pi-background-tasks` extension. The extension is
the only task registry. Nothing in pi-desk keeps a task list, starts a task, kills a process or
decides what "finished" means; the panel reads, watches, and asks. A second registry is the
failure mode this whole design exists to avoid: a task in the panel that the conversation cannot
see, and a task in the conversation the panel cannot stop.

## The contract it reads

The extension publishes a host interface on the session's `EventBus`
(`node_modules/pi-background-tasks/docs/api/eventbus-host-v1.md`):

- `pi-background-tasks:host:request:v1` — `{schema_version, request_id, operation, payload}`.
- `pi-background-tasks:host:response:v1` — the same `request_id`, `ok`, and `result` **or** `error {code, message}`.
- `pi-background-tasks:host:changed:v1` — `{kind: "ready" | "changed" | "closed", activationId, sessionId, revision, observedAt, counts}`.

`lib/background-tasks/protocol.ts` is the typed copy of that contract, with the parsers that
accept a shape or answer `null`. It is the only place the channel names, the schema strings, the
operation names and the documented error codes are written.

Rules the interface imposes, all of them pinned in `lib/background-tasks/host-client.test.mjs`:

- **Leases.** Leased operations need a `leaseId` from `subscribe`, and `subscribe` answers
  `UNAVAILABLE` until the extension has a session context (its `ready` frame). The panel's
  availability probe is `capabilities`, which needs no lease.
- **Sequences.** Per lease, strictly increasing, never reused: a reused sequence is
  `CONFLICT`, a lower one `STALE_REQUEST`. One in-flight lease request at a time.
- **Retries.** `LEASE_INVALID` / `ACTIVATION_MISMATCH` / `STALE_REQUEST` / `CLOSED` are
  retryable: the client drops the lease, re-subscribes, and sends a **new** request id with a
  fresh sequence. It never replays the old one — a stop that already ran must not run twice.
- **`closed` is not "old news".** A change frame is de-duplicated by
  `(activationId, revision, kind)`. The `closed` frame rides the activation's last revision, so
  de-duplicating on `(activationId, revision)` alone swallows it and leaves the panel leasing an
  activation that no longer exists. After it, the client answers `CLOSED` until a fresh `ready`.
- **`stop_all` takes a frozen selection of 1…1000 ids.** An empty selection is
  `INVALID_REQUEST`, so the panel offers "Stop all" only when something runs and
  `lib/background-tasks/service.ts` refuses an empty one before the extension is asked.
- **`mark_seen` never acknowledges a running task** (`not_terminal`), and the seen set is the
  one the extension's TUI dock and `/bg-clear` share. Listing tasks acknowledges nothing.
- **`rerun` is a new task** with the source's exact command; the old id is never reused.
- **`detail` nests**: `{task: {task, kind, seen, canRerun, canReadResult, truncatedFields}}`.
- **`logs` is a byte window** of the task's output file, tail by default, capped at 65536 bytes
  (asking for more is answered `TOO_LARGE`, so the client clamps its own request).

## Which copy loads (`lib/background-tasks/extension.ts`)

A conversation gets exactly one `pi-background-tasks` activation, and it is picked per **working
directory**, in this order:

1. the plugin the user installed for pi — a non-filtered entry in the settings' `packages` whose
   source names the package (`npm:pi-background-tasks`, a git source), resolved through
   `DefaultPackageManager.listConfiguredPackages()`. Global (`user`) installs land under
   `~/.pi/agent/npm/node_modules/<pkg>`; that is the copy Settings › Plugins shows as Loaded, the
   one `/bg` runs, and the one the panel must talk to. A project-scoped install counts only in a
   trusted project — it is project code.
2. the copy this checkout ships as a dependency (`node_modules/pi-background-tasks`), so a plain
   `npm run dev` from the app's own directory works with nothing configured in pi.

The extension file is the manifest's `background-tasks` resource — by resource name, else by the
file's own name — never "the first extension the package lists": a package with several resources
and no such name is not loaded under a guess. A settings entry with resource filters, or switched
off in Settings, is skipped: that is the user's own decision about this package's resources. The
answer is cached per cwd for 30 seconds (`invalidateBackgroundTasksEntryCache()` drops it) so a
plugin installed while the app runs is picked up, and a removed one is noticed.

**Resolution order is the load-bearing part.** The app runs from any checkout: a linked worktree
ships no dependency of its own, and looking only at `node_modules` under `process.cwd()` made the
panel answer *"pi-background-tasks is not installed"* and left the session with no extension (so
`/bg` had no slash commands) while the Plugins page showed the package Loaded, globally. The
`not-installed` state now means what it says: no copy of the extension exists for this
conversation's directory, with the plugin install as the named remedy.

## Where the bridge lives (`lib/rpc-manager.ts`)

`lib/background-tasks/extension.ts` resolves the entrypoint as above and hands it to the session
as `additionalExtensionPaths`, together with an `extensionsOverride` that keeps **one**
activation. In normal sessions, Pi Desk uses a session-scoped adapter and captures the
extension's tool definitions into the session-owned API registry; the model invokes those APIs
through the single `run_unsandboxed` gateway rather than receiving separate `bg_*` tools. Each
child spawn is an owner-scoped `spawn_child` API call: Sentinel review, session-lease checks, and
the final host-or-Seatbelt decision live in that adapter, not in a package-specific preflight RPC.
The package keeps its original session registry and EventBus. Chat workspaces retain their
dedicated loader and tool-surface policy. Two activations mean two registries and a panel that leases one of them: a task
started in the conversation would not appear, and a task in the panel would not be stoppable.
The user's own copy wins the dedupe — anything under `~/.pi/agent` (the plugin layout) or under
pi's package dir counts as the user's — because that is the copy `/bg`, `/tasks` and the
extension's update notice talk about.

`lib/background-tasks/bridges.ts` keeps one `BackgroundTaskHostClient` per live conversation,
keyed by session id and grouped by `cwd`. `lib/rpc-manager.ts` attaches it when the wrapper is
created and releases it in `destroy()`/`shutdown()` — a bridge outliving its session is a client
with two listeners on a bus whose extension is gone. The bridge is created on the **same
`EventBus` instance** the session's extensions were handed, before the session binds, which is
why the activation's `ready` frame is heard and not missed.

`lib/background-tasks/service.ts` reads **one conversation's registry**: the card shows the tasks
of the conversation the user is looking at, and its actions go to that conversation's activation
only. A task id belonging to a sibling conversation is answered with the extension's own
`NOT_FOUND` — that is the true news, and truer than a pi-desk index of task ids (a second
registry) or a probe of the project's other conversations, whose tasks the card does not show. An
activation that does not answer is reported in `sessions[].state` and contributes no tasks and no
counts — a partial answer is not "nothing is running".

`stop_all` acts on the frozen selection it is handed. The card hands it the running ids it is
showing; the composer's stop control has a count and no list, so it sends `allRunning: true` and
the service reads this conversation's registry once, freezes the running set at that instant, and
stops that. An empty selection never reaches the extension (`INVALID_REQUEST`).

`errorOf` reads the code off the error instead of using `instanceof`: Next can instantiate the
host client's module twice in the server, and a `NOT_FOUND` from the other copy would come back
as our `OPERATION_FAILED` — the panel would lie about who refused.

## The chip and the card

`components/TopbarBackgroundTasksButton.tsx` is the chip in the title row, under the session
title, behind the subagent counts. It wears that row's own pill class (`.app-topbar-subagents`,
the class the counts wear), so it is one control of the same shape and size as its neighbours,
and the card it opens hangs under it for the same reason the Agents card hangs under the counts.
Its head glyph breathes green **only while a task runs**: it lies dim when nothing runs and all is
seen, and keeps that same still head when nothing runs and a failure is unread — the pulse is the
app's promise that work is arriving, and a finished task has nothing arriving. The unread failure
is said by the head's **ink** (`.has-failed` → warning), never by a mark of its own: a ⚠ beside a
task glyph already painted warning is the same news twice in a 30px chip, and it was the second
half of the report "the icon is breathing at 0 with a warning".
**The plate is the card's, not the state's:**
the chip fills itself (`.is-open`) only while its card is up, like the row's other chips, and only
the pointer washes it (the shared pill's hover). A chip that filled itself because work was running
read as pressed — highlighted — before it was ever clicked, and the number is the row's own ink:
the state lives in the head and in the number.
It is a glyph, and a number **only above zero**, and never a word:
the row's other counts (the subagents) carry no word of their own, and a word is the first thing
that runs out of width at a narrow window — the card's name lives in the tooltip and the accessible
label, in every language. The numbers are the extension's own,
streamed (see the running feed below): a chip with no entry in the index is a bare glyph with no
number and no marks, because a badge the app cannot back up is a claim — and a pinned `0` is the
app claiming "nothing", which is the news it hides the chip for.

**No news, no chip — and the news is the *conversation's*.** `AppShell` renders the control only when
the conversation on screen has a running task or an unacknowledged failure to show
(`bgTasksHasNews`), or while the card it opens is open — a card always keeps the control it hangs
under. A chip that sits at `0` on every
conversation is a badge that says "nothing" in the row that only carries news. A finished run whose
failure is still unread keeps the chip, as a still warning glyph with no number: the news is the
failure, not the count.

**The chip's number is the selected conversation's**, because the card it opens answers for one
conversation: `app/api/background-tasks` takes a session id, and
`components/BackgroundTasksPanel.test.mjs` pins that the card lists one conversation's tasks and
says nothing about the project's other conversations. The chip used to wear the folder's sum
(`bgTasksRunning.projectCounts(visibleProjectCwd)`), and the pair read wrong in the plainest way:
the chip breathed `1` above a card that said "No background tasks", and the fresh composer — no
conversation, so no tasks of its own — wore a chip for a sibling's work. A number the control's own
card cannot back up is a claim, not a count. The chip wears `runningIn(selectedSession?.id)` and
`unseenFailedIn(selectedSession?.id)`, and with no session selected those are zero, so a page with
no background work wears no chip at all.
Where a sibling's running task *is* read: the sidebar's per-row running mark
(`BackgroundTasksRunningProvider` carries the per-conversation map). `projectCounts` and the
server's `backgroundTasksCountsForCwd` stay as the folder-wide answer for any control that asks the
folder-wide question. `components/AppShell.topbar-background-tasks.test.mjs` pins the chip's scope,
and `lib/background-tasks/running-view.test.mjs` pins that the sum is a separate answer and that a
sibling's task is not news for the conversation on screen.

**A control that mounts after the news gets the newest frame.** The counts arrive over the app's
one `pi-web:app-events` stream, and a stream is opened on demand, so a subscriber that mounts after
the last frame used to paint zero and hide the chip until the next task changed: the frame cache in
`lib/app-events/bus.ts` keeps the newest frame per topic and hands it to a new subscriber on
`subscribeAppEvent`, and `lastAppEventFrame(topic)` reads it. A snapshot topic's newest frame *is*
its state, so replaying one is what the topic's contract promises; the hook also seeds from
`/api/background-tasks/running` through `fetchWithDeadline`, because a first paint queued behind
the page's long-lived streams has no server to time it out.

`components/BackgroundTasksPanel.tsx` is the card, in **two pages in one track**: the list (counts,
the five status filters, one row per task, a stop on every running row), and the task's
own page, which slides in from the right with a back control in its upper-left corner —
the Settings dialog's navigation, on the card's surface. A row opens the page; Escape on the page
goes back to the list first (`lib/stacked-dialog.ts`), and the second Escape closes the card;
the hidden page is `inert`, so its controls are not in the tab order behind the visible one.
**Stop all is one of the head's three glyph buttons, in front of Refresh** (`StopAllIcon`, in the
danger colour); clicking it asks first, in a strip under the head that names the count of what is
about to be stopped (`role="alert"`) — it stops every running task of this conversation at once,
and a text button in the head was the widest control in a row of 13px glyphs. **Each page is the
box that clips** (`.bg-tasks-pages` is relative and `overflow: hidden`), and **the list page is the
box's content** (`position: relative`, in flow) while the detail page covers it (`inset: 0`): the
card's height is the task list's height, floored at 224px and capped by the shell's box, and the
list page keeps that height for the way back. Two absolutely positioned pages left the box with
nothing in flow, and a box with nothing in flow has no height: the card opened as a 500px strip of
menu surface about 18px tall, with its head, filters, rows and log all invisible — the empty
rectangle the user reported. The old
one-wide-track-of-two-pages slide is the other half of the history: the list's rows carry long
single-token text (a path, a pid), and that slide left the slid-out page's last pixels drawn inside
the card's padding — overflow clips at the *padding box*, not the content box — a strip of the list
beside the detail page. The
detail page carries the task's rows, its command, its exit and the bounded log tail that follows
while its bottom is in view, with the task's own actions (stop, rerun) in its bar. The card shows
one conversation's tasks, so it says nothing about the project's other conversations: no
conversation list, no "Started in" row.

Geometry is shared with the Agents card, exactly: `AppShell`'s `activeTopPanel` mechanism
(`"tasks"`) places it with `placeAgentsPanel(...)` at `BACKGROUND_TASKS_PANEL_WIDTH`
(`lib/top-panel-placement.ts`), and the shell hands the wrapper's limit down as
`--top-panel-max-height` so the card is **as tall as the Agents card's box**: the card fills that
box up to its cap, and is floored at its own 224px so a conversation with no tasks is a box that
says so, never a strip; its list, its detail
page and its log scroll in their own layers. The detail page's body (`.bg-tasks-detail`) is the
page's scroller (`overflow-y: auto`), because the page clips: a task's rows are taller than the
card at a short window, and without that layer the rows pushed the log's four buttons and the log's
own first line past the card's edge, and an output path that wraps over three lines ended mid-token.
The log is a window there, not a demand — it grows into the room the card has and shrinks to a 96px
floor — and the log's label row keeps its height (`flex: 0 0 auto`) and wraps its four buttons at a
narrow width. A task's page floors the card at `min(300px, 58vh)`, so a conversation with one task
is a monitor and not a note. It is a header card, not a side panel, and closes
with the shared Escape / outside-click rules. Its surface is `.app-menu`; every rule is in
`app/native-theme.css` under `.bg-tasks-*`. The name the extension gives a task (built from the
prompt that started it, and sometimes a paragraph long) is one clipped line in the row and in the
detail head; the bar's title is the section's word, never the wall of text.

Both reports about this card are geometry, and `e2e/background-tasks-card.mjs` measures them in a
browser with the app's real CSS, the real chip, the real card, the shell's own placement and the
panel's own client (the harness serves `/api/background-tasks*`): a closed chip has no wash at all
with two tasks running and a failure unread, and its head pulses; the second chip the fixture
renders in the finished state (`running=0`, a failure unread) has `animation-name: none` on its
head, no number and no warning glyph, and its head is warning ink; an open one wears the plate; the
card is a box with
its head, its filters and real rows inside it, capped to the viewport and floored at the monitor's
height; a task's page keeps that box with its rows and log tail inside; the same box is centred
under the header on a phone and stays on the screen; and with the two rules that caused the empty
rectangle put back (the floor at zero, both pages absolute), the measurement sees the collapse to
an 18px strip — so the assertions are not blind.

`hooks/useBackgroundTasks.ts` is the client: a snapshot on open, the change stream
(`/api/background-tasks/events`) while open, a slow poll as the safety net, a running task's log
followed on a short tick, monotonic request ids so a reply for a conversation the user left is
dropped, and a closed `EventSource` and cleared timers on unmount.

Availability is a resolution, not a guess: `disabled` (`PI_WEB_DISABLE_BACKGROUND_TASKS`),
`not-installed`, `not-ready`, `no-session`, `closed`. `not-installed` means no copy resolves for
this conversation's directory, and the card names `pi install npm:pi-background-tasks` as the way
to fix it. A session started before the package was installed keeps working and shows `not-ready`,
and the panel says so; the extension is never injected into a running session.

## The running feed (what is not the card)

Two controls need the running state without opening the card: the composer's send disc and the
sidebar's running mark. They read an index of the extension's counts, not a task list:

- `lib/background-tasks/running-index.ts` keeps `{ sessionId: { running, unseenFailed, observedAt } }`
  for the conversations the app is holding. It is written by the bridge as the extension pushes
  its change frames, and by the `subscribe` answer that takes the bridge's lease; a conversation
  whose work finished and was seen leaves it, and a released bridge drops it. It stores no
  commands, no ids, no rows.
- `app/api/background-tasks/running/route.ts` and `.../running/events/route.ts` publish it (a
  snapshot and an SSE of the whole map per change).
- `hooks/useBackgroundTasksRunning.ts` is the client: the topic rides the browser's one
  shared app-events stream (`lib/app-events/bus.ts`, `pi-web:app-events` — the running set
  and the scheduled changes share that connection, because the browser's six HTTP/1.1
  connections per host are what the file tree's and the Git view's reads compete with),
  a fetch for the first paint, and a reconnect on return to the tab or to the network
  (registered by the bus, once, for all its topics).
- `components/BackgroundTasksRunningContext.tsx` hands the map to the sidebar's rows — the row is
  five layers under the sidebar, and a row asks for its own conversation. A row with running tasks
  and no live run wears the task glyph in the running green; a live run keeps its spinner.
  The sidebar's **numbers** breathe with the same rule: `.sidebar-scheduled-badge.is-running`
  (the Tasks row's count of conversations running now — the same live set the row tiers use,
  `runningConversationIds`: agent runs ∪ tasks in flight, so a conversation waiting on its
  background tasks is counted exactly as the Tasks page's Running section counts it) and
  `.sidebar-project-tree-chip.is-running`
  (a project's, the Chats section's, the Archive's) pulse on a 1.6s breath, the app's one promise
  that work is arriving. An unread count never pulses — the movement is the state, and a number
  that breathes with nothing running reads as work that is not there.
- `components/ChatInput.tsx` / `components/ChatWindow.tsx`: a session idle with running tasks shows
  the **stop** disc (the square), not the send arrow, and its Stop and Escape stop the
  conversation's running set (`allRunning: true`), the same work the disc names. A running turn
  keeps its own Stop, and a running subagent keeps the breathing head: the glyph names what is
  working, and the disc is one button.
- `getRpcTaskSnapshots()` in `lib/rpc-manager.ts` reads the index for the Tasks page: a conversation
  whose prompt settled while its tasks are still in flight is reported `running: true` with
  `activity: { kind: "background" }`, so the page keeps it under Running ("Waiting for background
  tasks") and never files it in Recent as completed. The wrapper is idle at that moment — the run
  ended, and the agent's running stream moved on — so the extension's count is the only signal
  that the job is not finished. Pinned by the case in `lib/rpc-manager-shutdown.test.mjs`.

Because the frames come from the extensions themselves, a task started with `/bg` in pi's own CLI
moves the disc and the sidebar mark within a frame, with no polling.

**The bridge takes its lease at once, and that is not an optimisation.** The service's `invalidate`
returns before publishing a frame while it holds no lease (`leases.size === 0`), so a client that
leases lazily — as the panel does, leasing on its first read — is a listener that never hears
anything. That was the bug: the header's chip sat at `0` until the card was opened, because
opening the card was the first read, and the first read was the first lease. `onChanges` therefore
leases (client `ensureLease`, never throwing), a `ready` frame retries a lease the activation
refused, and the `subscribe` answer — which carries the registry's counts — is handed to
`onCounts` listeners so the chip's first paint is what is running now, not zero until the next
change. A lease dies (a `closed` frame, a `LEASE_INVALID`) and the client drops its cached facts,
so the next lease reports the state as it is, and `dispose()` releases the lease.

**A bridge records the folder with its counts** (`recordBackgroundTasksRunning(sessionId, {…,
cwd})`), because the running index is per conversation and a folder-wide question needs the folder:
without it the index cannot sum a folder, and a conversation that never learned one joins no
project's sum — an invented project is a wrong number on every chip in the app. The title row's chip
is not a folder-wide control (see above); its numbers are the conversation's own.

**A late lease answer never erases a newer running mark.** The bridge's `applyCounts` gets the
full activation facts of every `subscribe` answer, and a bridge applies counts only for the
current `activationId` at a revision it has not already seen — a `(activationId, revision)`
watermark. The report this ends: a task starts, the change frame puts `running: 1` in the chip
and the sidebar, and a `subscribe` that was in flight from before that change resolves late
with `running: 0` — the stale answer erased the mark and the header showed the conversation as
finished while the task ran. Pinned by the late-lease case in `lib/background-tasks/bridges.test.mjs`
— which **awaits the lease answer** before it asserts: the response resolves its promise in a
microtask, and an assertion on the same tick reads the state before the late answer is applied, so
the check passed while the guard had never run. The guard existed from the start; the watermark
**write** did not, and the completed-notice announcer read the erased index (session 01a282a4,
2026-12-17: "the task ended" on every channel at 13:35:20 while the build ran to 13:37:16). So the
watermark is written beside the record, in `applyCounts`, for every frame the bridge accepts.

**The announcer asks the registry directly before it speaks a run finished.** The running index is
what the frames said; a bridge that leased late, a frame that never arrived, a lease answer that
landed late — each leaves it saying "nothing running" while a task runs, and a cache-only verdict
is the premature notification. `readBackgroundTaskCountsFresh(sessionId)` (bridges.ts) sends
`list` through the bridge, re-records the index as it answers (the chip and the sidebar marks
recover with it), and answers the live count — `null` when the read is impossible (no bridge, a
closed activation, a timeout), and the caller falls back to the cache. `task-completion-server`'s
`backgroundTasksFreshCount` env port races that read against `BACKGROUND_TASK_READ_DEADLINE_MS`
(2 s): the announcement never blocks on the extension, and every announce/quiet decision takes
`max(fresh, cached)`. **The lease retries on a bounded backoff** (`LEASE_RETRY_DELAYS_MS`): a
subscribe refused with no `ready` frame behind it is never asked again, and a bridge that never
leases is a conversation whose notices and marks are decided from "nothing running".

**The extension ends a shell task at the shell's exit, and a detached build outlives it.** The
running chip, the sidebar mark and the card are faithful mirrors of the extension's `counts`;
when they say *completed* while a full-suite `npm test` (CI's command, which agents never run)
keeps building, the extension finalized the task
because its shell exited 0 — `pi-background-tasks` captures `ownedPosixProcessGroupId` at spawn
but does not consult it at finalization. Reading that group at close (keep the task running
while members remain) is the extension's fix, not pi-desk's: the app has no signal that the
work survives its shell, and inventing one in the bridge would mark live tasks running that the
extension has ended for real.

**A conversation with running tasks is not idle.** The wrapper's idle timeout and the memory
valve refuse eviction while `backgroundTasksRunningCount(sessionId) > 0` — the
`background_tasks` clause of `IdleRetentionReason` (`lib/idle-session-cap.ts`, gate in
`lib/rpc-manager.ts`). The report this ends: a full-suite task started with `bg_run` was killed
mid-suite, and the task's own JSON named it — `"Killed during Pi session shutdown (quit)"`. The
SDK's `dispose()` ends in `session_shutdown(quit)`, and the extension SIGTERMs its running tasks
on that event; page switches, the 5 s release grace, the idle timeout and the byte valve all
dispose wrappers, so a task's survival could not depend on a page staying open. Renewing the
idle timer while tasks run is the same rule on the timer's side.

## `/bg-tasks` opens this card

`pi-background-tasks` registers `/bg-tasks` (and `/tasks`, and its dock shortcuts) whose handler
opens its task manager — `ctx.ui.custom`, a TUI component. Sent to a browser session it draws its
rows as text lines in the chat, which is not a card and not this app's surface.
`hooks/useAgentSession.ts` answers the command by opening the card (`onOpenBackgroundTasks`, wired
in `components/AppShell.tsx` to `setActiveTopPanel("tasks")`, and passed to the side chat's panel
chat too), and `lib/background-tasks/command.ts` says when the command belongs to that mapping: the
command's name **and** its `sourceInfo` naming `pi-background-tasks`, read the way every composer
command is read from `get_commands` — the same discipline as `lib/mcp-command.ts`'s `builtin:mcp`.
So a prompt template named `bg-tasks` still expands, a skill stays `skill:bg-tasks`, another
extension's command of the same name runs its own handler, and with the extension absent the message
is sent: a card with no numbers to show is a worse answer than the message. **No field was added to
the extension API** — the app maps a command the extension already registers onto the surface it
already has, and `/bg-tasks <taskId>` opens the card on the project's list, where the task is a row.
`lib/background-tasks/command.test.mjs` and `hooks/mcp-slash-command.test.mjs` pin it.

## The finished task is announced by the card, not by the chat or a burst

`pi-background-tasks` appends a custom message when a task finishes (`customType:
"background-task-notification"`), aimed at a terminal's status line. In this app that news is
already in the card — the row moves, the exit and the log are there, the chip keeps an unread
failure — so the chat leaves that one message out: `lib/background-tasks/notification.ts` names
it, and `components/MessageView.tsx` returns nothing for it. Every other custom message (a
subagent's report, an extension's own card) renders as it always did. The extension's task record
is untouched; nothing in the registry, the logs, `mark_seen` or the dock changes.

Leaving the notice out of the chat does not mean letting it stay inside the **turn**. It is a turn
anchor (`isMessageGroupAnchor()` in `lib/message-display.ts`), exactly as a subagent completion is:
the report a conversation ends with is the last answer of *its* turn, so it stays on screen and the
run the notice wakes is a turn of its own. Without the anchor the report folded away — the reader
stops reading at the report, the tasks land a minute later, each notice wakes a run, and the short
reply of that woken run becomes the turn's last answer, pushing the report behind a collapsed
Process details card. The notice draws nothing at its turn's start, and
`startsTurn()` in `lib/session-reader.ts` walks an older page back to it, never below it, so a page
never opens in the middle of a woken turn.

A finished task also ends runs, and a run is what the app announces: on the desktop, over web push
and over ntfy (`lib/task-completion-server.ts`), in the sentence "The task lasted …, started …, and
ended …". A prompt that starts three shell tasks answers in fifteen seconds while the tasks run for
two minutes, and the task manager then starts a turn of its own for every task that finished.
Announced naively that is a row in Notification Center **when a task finishes** and another **when
the conversation ends** — two notices for one job; and because both carry the session's tag
(`lib/notification-tags.ts`), the second lands in Safari as a quiet replacement of the first. The
Mac buzzes for a task, the phone buzzes for a task, and the browser says nothing about the
conversation the user was waiting on. The rule, all of it in the announcer:

1. **A finished background task pops no notification.** The card is where a finished task is read:
   the row moves, a failure wears its mark, the log is there. `noteBackgroundTasksSettled` (the
   bridge, on a frame whose counts say nothing is running) opens the quiet window and **sends
   nothing**. Nothing in this app announces the settlement of a task; the pattern test in
   `components/BackgroundTasksPanel.test.mjs` fails if an announce-on-settlement call comes back.
   The browser's **tone** follows the same rule: a run finishing in a background session plays
   nothing in the page, because that run is announced by the announcer (item 2) and the tone
   belongs to a delivered notification, not to a row. `SessionSidebar` has no completion-sound
   prop, and `components/SessionSidebar.test.mjs` fails if one comes back.
2. **The conversation finishing is the announcement.** A run that ends while the conversation has
   background work is *kept* (`holdRunEnd`) and said when the conversation goes quiet, with the kept
   run's **start** and the ending run's **end** merged into one sentence — the whole job, once, on
   every channel at once. Four signals say "this conversation has background work", and the gate
   reads all of them — the cached ones and the live read:
   - `backgroundTasksRunning(sessionId)` — the running index, the extension's own counts. News only:
     an entry exists while a task runs, or while a failure is unseen.
   - `backgroundTasksObserved(sessionId)` → `backgroundTasksObservedIn` in
     `lib/background-tasks/completion-gate.ts` — the bridge's frames reported tasks of this
     conversation, running or settled. It outlives the news, so a conversation whose tasks have all
     been read is still a conversation with background work.
   - `request.backgroundWorkStarted` — **the run started background work**, which the session sees
     in the tool events (`BACKGROUND_TASK_TOOLS` in `lib/rpc-manager.ts`). A top-level `bg_run` call
     marks the run; so does a `codemode` script whose code names `bg_run` and a `ctx_execute` with
     `background: true` — a task started from inside a script produces no tool event naming it (the
     events say only "codemode", and nested calls are never replayed), and a build launched that way
     was the run the announcer spoke finished (01a282a4). It over-approximates on purpose: a script
     that names `bg_run` without starting a task defers the notice to the quiet window, the safe
     direction. This is the race-free one: a prompt that starts a task and answers two seconds later
     settles while the bridge's first frame is a `subscribe` answer with an empty registry and the
     running index holds no entry, so both of them say "no background work here" and the
     fifteen-second answer gets announced. A tool call is never late.
   - `request.composerWorkPending` — **the composer tray still holds prompts** (the wrapper's live
     queue and pending-prompt count at the run's end). A run that ends with prompts queued has not
     finished the job: the tray's claim starts the next run within moments, and "the task ended"
     said at that instant is read mid-job. When the queue drains by deletion (the prompt removed,
     not claimed — a claim starts a run, and a run cancels the window on its own),
     `noteComposerWorkPending` moves the mark and re-arms the quiet window from that moment.

   Then `CONVERSATION_QUIET_MS` (10 s) with no run of this conversation and no task of it, and the
   kept notice is said (`quietTick`). A wake-up turn that starts inside the window disarms it
   (`noteConversationRunStart`), and that turn's end says the notice (`noteConversationRunSettled`) —
   so in practice the notification lands at the end of the last turn the tasks woke. The notice
   follows **the same running signal the Tasks page uses**: the page marks a session Running while
   an agent run is live **or** its background tasks are in flight, and the notification is due at
   the moment that signal flips to finished — never while the page reads Running. The cap
   (`DEFERRED_NOTICE_MAX_WAIT_MS`) speaks only the two things that signal does not count: a prompt
   queued in the composer tray that never drains, and a coordinator loop that never settles. **The
   cap never overrules the conversation's running signal** — measured twice on 01a29988: the cap
   tick landed 4 s into a live run that had just started a new build task, the phone buzzed "the
   task ended at 00:45" mid-stream, and every later run end re-armed a fresh cap (the report "the
   notification pops out earlier even if the session is still running, and it pops out many times
   for one running session"); and at the cap with the tasks still running it spoke a finished
   prompt while the page read "Running · Waiting for background tasks" (the sibling report "when a
   session is still running or just waiting for a background task, the notification would pop
   out", measured on the never-ending-task session). A task that never settles keeps its notice for
   the settlement, exactly as the card keeps the session in Running. `quietTick` treats a live run
   as conversation work the cap cannot overrule, and asks two judges: the announcer's own
   `agent_start` record (`noteConversationRunStart`) and, for a wrapper restored mid-run that never
   saw that event, the open wrapper's own `isRunning()` answer read off `globalThis.__piSessions`
   (the `conversationRunning` env probe).
   A bridge released with its conversation
   drops the notice it was keeping (`releaseConversationCompletion`).
3. **A turn the extension woke to hand in a result says nothing about itself.** By its default the
   task manager asks the agent for a follow-up turn about a finished task; that turn is the news
   arriving, not the user's task ending, and the card already shows the task, its status, its exit
   code and its output. `lib/background-tasks/completion-gate.ts` keeps, per conversation, the
   moment the extension's own frames said a task left `running` and settled, and the session asks
   it at `agent_start` whether the run is that news arriving:
   - A run this conversation asked for is announced, always. `RUN_STARTING_COMMANDS` in
     `lib/rpc-manager.ts` stamps `localRunRequestedAt` (prompt, queue, steering, compact, fork,
     navigation); a request at or after the settlement is the user's task. The status reads are
     **not** in that set — the chat polls `get_state` every few seconds, and a poll is nobody's
     task, so marking it would silence the announcement the user is owed.
   - The note expires (30 s). A completion never silences a later task, and a completion that woke
     nothing leaves nothing behind.
   - A second `agent_start` while a run is already owed is that run continuing (an auto-retry) and
     keeps the first verdict, so a task settling mid-run cannot mute the user's own run end.
   - The verdict lives in the session, and the announcer asks the same gate for the paths that reach
     it first (`requestedAt` on the request, `runWokeByBackgroundTask` in its env): one judge, one
     answer, and a run the extension woke is skipped as `machine-woken`.
   - A silenced turn's **end** is still handed to the announcer (`noteConversationRunSettled`): it
     says nothing about the task, and it is where the notice kept for the prompt that started the
     task is said, with this turn's end closing the sentence.
   - The bridge releases with the conversation and the note goes with it, as the running index does.
4. **One notice per conversation per window, where a task manager is producing the runs.**
   `COMPLETION_NOTICE_COOLDOWN_MS` applies to a conversation the extensions have background work for
   (`backgroundTasksObserved`): three tasks settling is one finished task to the user. A conversation
   with no background work keeps the older rule — every finished task is news, however quickly they
   follow — and the per-run key still answers a run that is settled twice through two paths (the key
   is claimed first, so a replay never spends the window).
5. **Every channel answers for itself, in the server's log.** `reportAnnouncement` writes one line
   per notice (`push 3/9 devices, ntfy sent, mac raised`), and `lib/web-push.ts` names every endpoint
   the push service refused, with its status code (`PushDelivery`). Every channel has always swallowed
   its own failure — a notification must never reach the chat — and that is exactly why "no Safari
   notification" was unauditable: nobody subscribed, a revoked phone, and an Apple endpoint refusing
   this server's VAPID key were all the same `sent.push: true`. It is now `delivery.sent > 0`, and
   Settings › General › "Notify this device" has a per-device test (`POST /api/push/test`) that
   reports the answer to the person looking at the silent browser.

   **Fan-out accounting (2026-12-15).** The subscription store is an install history: Safari mints a
   new endpoint per PWA install (a dev server walking ports from 30141 is a new origin, a reinstall is
   a new origin, a token rotation is a new endpoint), and a subscription whose send dies at the socket
   layer is invisible to the 404 / 410 prune. Measured on one Mac: **37 subscriptions**, the
   append-ordered head (the oldest) burning the batch budget, the live device at the tail never
   reached, and every socket failure logged with an empty message tail. Pinned in `lib/web-push.ts`:
   the batch asks the **freshest subscriptions first** (`lastSuccessAt` / `addedAt`); every send
   stamps the ledger (legacy records get `addedAt` backfilled at load); a subscription whose sends
   fail at the socket layer for `PUSH_MAX_FAIL_STREAK` consecutive batches is dropped — **only on a
   batch that had at least one success**, because a batch that reaches no device is this machine's
   network, not 37 dead phones; the store caps at `PUSH_MAX_SUBSCRIPTIONS` and evicts the quietest
   unprotected rows (a login-bound or relay-paired subscription is never evicted). The subscribe API
   carries the browser's `deviceId` — one browser owns one subscription, a new endpoint retires the
   same browser's unbound older one — Safari's `pushsubscriptionchange` is answered in
   `public/sw.js` (re-subscribe and register), and revoking a relay pairing
   (`DELETE /api/relay/devices/[id]`) deletes that device's subscriptions. The per-endpoint line
   never ends in a bare colon: `pushFailureCause` names the socket code (`socket ECONNRESET`), and
   the summary gains the drop counts; the Mac clause carries osascript's own complaint
   (`mac not raised (User was denied interaction)`), because the dropped banner is macOS's decision
   and only the sender's complaint says which.

6. **The conversation's supervisor switch gates a dialog push, never a finished run.** The dot in front
   of the session title (`components/TopbarSupervisorSwitch.tsx`, section "The supervisor dot in
   front of the title" in `docs/agents/fork-ui.md`) is the conversation's own switch, and its state
   lives in the server's session-state file (`set-supervisor` in `lib/session-ui-state.ts`) because
   the switch has to reach the process that announces: a phone that mutes a conversation mutes the
   desktop's Notification Center row too. Off is stored, **on is the absence of a record**
   (`conversationSupervisorEnabled`), and `supervisorEnabled` is an env part the announcer asks
   before a *dialog* push only: an attention push returns `skipped: "supervisor-off"` and asks
   nothing of push, ntfy or the Mac, while a finished run announces on every channel whatever
   the switch says. Nothing is claimed in the ledger while a dialog push is muted, so switching
   it back on is not punished by a cooldown for a notice that was never sent. The chat is
   untouched: prompts, runs, tools, the card and the card's own marks all keep working, because
   the switch is about supervision, not about being told a session finished. A state this
   process cannot read is read as **on** — a session-state file that will not open is no reason
   for silence.
   Pinned by the supervisor cases in `lib/task-completion-server.test.mjs`.

   The same switch is the gate on **same-session supervision** (`lib/agent-supervisor.ts`), and it is
   read at the instant of every decision, never captured: the dot is written by the web process into the
   state file, and the runtime process that supervises re-reads it (`readSessionUiState` is stat-keyed,
   so a write lands at once). Flipping it off **while the conversation is running** stops that
   conversation's next supervision round, including a check scheduled for the run already in flight;
   flipping it on supervises it again. And the supervisor **never comes out in the middle of work**: a
   run that ends with this conversation's subagents unsettled (`hasUnsettledSubagentRun`), with the
   extension reporting its background tasks running (`background-tasks/running-index.ts`), or that
   called the task tool of its own, has reached the end of a turn and not the end of the job — it
   **owes** the check. The extension's frame that says the conversation has nothing running
   (`bridges.ts`, `noteSupervisedBackgroundTasks`) and the turn a finished task woke settling
   (`onConversationQuiet`) are the checkpoints that take it, in the same shape as the quiet window
   above; a conversation found at work again keeps what it owes, and `SUPERVISION_MAX_WAIT_MS` bounds a
   check owed to work that never settles. Pinned by the coordinator cases in `lib/agent-supervisor.test.mjs`.

   **A flip on is an event, not only a change of value.** Every checkpoint above is made by something
   else — a run's end, a task's frame, a quiet moment — and a conversation that has *already finished*
   has made none of them, so reading the switch live changes its next decision and leaves the decision
   the reader is waiting for unmade. That is the report "I turned the supervisor on, but the supervisor
   didn't come out": the dot is green, the record is right, and nothing is owed, scheduled or even
   registered. So `noteSupervisorSwitchChanged(sessionId, on)` arms the check now, through every gate
   every other check passes, and the web process — which owns the state file — tells the runtime over
   `session.supervisorChanged` (`app/api/sessions/ui-state/route.ts` → `lib/runtime-client.ts` →
   `runtime/host.ts`), best effort: the file stays the source of truth, so a runtime that is down costs
   the arm-now and not the record. A conversation this process holds no wrapper for, and one with no
   reply to audit yet, are named in the log instead of staying silent. Pinned by
   `runtime/supervisor-switch.test.mjs`, which drives the real host's dispatch.

The flip that carries the switch into that file is a **bounded** request (`SESSION_UI_STATE_REQUEST_TIMEOUT_MS`,
`lib/fetch-timeout.ts`), because a page's long-lived SSE streams are the browser's whole connection pool and a
small JSON write can sit queued *inside the browser* with no server to time it out. The dot breathes in the
neutral ink while the write is open (`data-saving`, `aria-busy`) and wears the `--warning` ink (`data-failed`,
painted over `aria-pressed="true"`) when the write died — the switch decides what the **runtime** does at a run's
end, so a green dot over a record the runtime never received is a switch that lies, and an unbounded write also
freezes it, because `noteRevision` will not re-read while a write is in flight. And the runtime's log answers
"why did nothing come out?": a finished run of a muted conversation logs `the switch is off, a finished run asks
for nothing`, and a check deferred by work in flight logs what it is waiting for with the counts it read; the
extension's frames, which arrive continuously, stay quiet, so the log stays the size of a conversation's runs.
Pinned by `hooks/useConversationSupervisor.test.mjs`, `hooks/useSessionUiState.test.mjs` and the log cases in
`lib/agent-supervisor.test.mjs`.

The seam is pinned end to end by `lib/background-tasks/integration.test.mjs`: a real pi session, the
real `pi-background-tasks` extension, the app's bridge and the app's announcer, three tasks and the
turns they wake — exactly one notice per channel, its span the whole job, and silence at the
settlement.

The card is the announcer in every one of these cases: the row moves, a failure wears its mark
until the card is opened, and the log is there to read. Nothing here touches the extension's own
terminal notification: the plugin has no global switch for it (only `PI_BG_FEATURES` and
`PI_BG_DOCK_SHORTCUT`), and the per-task `notifyOnCompletion` / `triggerOnCompletion` are the
model's arguments, not the host's.

- `PI_WEB_DISABLE_BACKGROUND_TASKS=1` keeps the extension out of every session (the panel says so).
- `PI_WEB_BACKGROUND_TASKS_PATH=/abs/path/to/dist/extensions/background-tasks.js` loads a checkout
  instead of the installed package. A path that does not exist is reported as `not-installed`.

The installed package is pinned in `package.json` (as every pi package in this tree is). Its
published peer range (`^0.81 … ^0.84`) predates the pi this app runs, so `package.json` carries an
`overrides` entry that rebinds those three peer references to the app's own pi packages
(`"$@earendil-works/pi-coding-agent"`, and the same for `pi-ai` and `pi-tui`) — the same
`$reference` form the `katex` override uses. This is load-bearing, not cosmetic: every workflow in
`.github/workflows` runs a plain `npm ci`, and without the override that install fails on the
conflicting peer. A pi SDK bump needs no change here, because the references follow the tree.

The version compatibility of the seam — the extension's real answers, on a real session and a
real bus — is pinned by `lib/background-tasks/integration.test.mjs`, which fails loudly if the
published shapes move under this SDK. It resolves the copy for the current directory (the app's
dependency or the plugin pi installs) and skips with the install command in its name when neither
is present, so a checkout without the package reports a skip rather than a failure.

## A running task that stops making progress opens the supervisor's evaluator

A reader can set *No progress during a Background Task* (`backgroundTaskNoProgressMs`, Settings › Supervisor,
`lib/supervisor-settings.ts`, `0` off). The supervisor's coordinator watches the conversations it supervises and
opens its one evaluator per worker when a **running** task has not moved for longer than that threshold. Progress
is the task's own evidence of movement — the running task ids plus `bytesWritten`, the fields the task manager
already reports for the card's duration (`readBackgroundTaskWatchFacts` in `lib/background-tasks/bridges.ts`) —
so a build streaming log lines is never escalated and a task parked at a prompt is. A tick that finds movement
re-arms for the rest of the window; one evaluator opens per unchanged silence. The watch is cleared with the
bridge (`releaseBridge`, the registry's `closed` frame): a bridge that cannot read task state must not keep a
timer alive, and a released conversation's watch is exactly the kind of unbounded store this app has been burned
by. Nothing in this path ends the worker's run — the printed `[PI_SUPERVISOR_BLOCKED]` marker is the only stop
trigger, and it names one run — and the task is never stopped: a silent task is the worker's problem to solve,
which is what the evaluator is asked. Pinned by the watch cases in `lib/agent-supervisor.test.mjs`; the row the
worker's conversation gets is the coordinator's notice (`lib/supervisor-notice.ts`, trigger `background_task`).

## Tests

| File | Pins |
| --- | --- |
| `lib/background-tasks/protocol.test.mjs` | channels, schemas, frames, task views, the documented result shapes, the error-code set |
| `lib/background-tasks/host-client.test.mjs` | lease and sequence rules, **the lease a change listener takes at once and the `subscribe` counts it hands to `onCounts`**, the single retry, timeouts, change de-duplication, the closed activation, dispose, bounds |
| `lib/background-tasks/integration.test.mjs` | the real extension on a real session: capabilities, an empty registry, a task the conversation started, the live feed, logs, stop, seen, `NOT_FOUND`, shutdown, no-extension; and the notification end to end — three tasks and their wake-up turns, one notice per channel, its span the whole job, silence at the settlement. Skips when no copy is installed |
| `lib/background-tasks/extension.test.mjs` | which copy loads (the user's plugin under the agent dir, the copy the checkout ships), the manifest resource rule, source matching, the per-cwd cache, the switches, the dedupe, the loader options |
| `lib/background-tasks/bridges.test.mjs` | the per-session registry: keying, project grouping, replacement, release, listeners, a late lease answer that cannot roll back the running mark (the test **awaits the lease answer** — the microtask that made the old check vacuous), a fresh registry read answering the live count and repairing the index, a first lease refused and retried until the extension answers |
| `lib/background-tasks/service.test.mjs` | the per-conversation registry, partial failures, the owner answer, the frozen `stop_all` (including `allRunning`), the ranked `mark_seen`, the log window, the unavailable states |
| `lib/background-tasks/running-index.test.mjs` | what the index keeps and drops, the edges it pushes, a released conversation's mark, an unacknowledged failure that stays |
| `lib/background-tasks/notification.test.mjs` | the completion notice is named exactly, and only it; the chat leaves it out and keeps every other custom message |
| `lib/message-display.test.mjs` + `lib/session-reader.pagination.test.mjs` + `components/ChatWindow.process-details.test.mjs` | the notice **ends the turn it wakes**: the report before it is the turn's answer and never folds, a hidden notice anchors nothing, and an older page reaches back to the notice instead of opening below it |
| `lib/background-tasks/completion-gate.test.mjs` | the baseline frame, the settlement that wakes a run, a prompt of the conversation winning, the window expiring, a frame that settles nothing, a released conversation, no news lent between conversations, `backgroundTasksObservedIn` outliving the news |
| `lib/task-completion-server.test.mjs` | the announcer: every channel of one finished run, nothing for an aborted, failed, stale or unnameable run, **a finished background task popping nothing** (kept, quiet window, the wake-up turn's end as the announced end, the merged span), the run that started a task never announced on its own end, the quiet window as a real timer, the cap (the cap follows the Tasks page's running signal: **never over a streaming run and never while a background task is in flight** — the announcer's record and the restored wrapper's own `isRunning`), the kept notice dropped with a released conversation, one notice per window where background work produces the runs, and `sent.push` answering for the push service (`PushDelivery`) |
| `lib/task-completion-server.background-notice.test.mjs` | the gate for a conversation with work outstanding: the direct registry read outranks an empty running index, a run that ends with prompts queued in the composer tray is kept, the quiet window announces once the tray drains and the read answers zero, `noteComposerWorkPending` re-arms it, and the run-end checkpoint re-reads the registry before releasing a held notice |
| `lib/rpc-manager-completion-signals.test.mjs` | the completion signals the wrapper carries to the announcer: a top-level `bg_run`, a `codemode` script that names `bg_run`, and a `ctx_execute` with `background: true` mark the run as background work (a script that names nothing does not), and a run ending with queued prompts carries `composerWorkPending` |
| `app/api/background-tasks/route.test.mjs` | the HTTP gate: required ids, the four actions, the byte window, 409 with the extension's code |
| `app/api/background-tasks/running/route.test.mjs` | the running snapshot is the index and nothing more; the stream's frames are the whole map, and an aborted request stops receiving |
| `components/BackgroundTasksPanel.test.mjs` | the rendered chip and card: the row's pill and its states (a glyph, a number only above zero, no word and no warning glyph of its own; a plate only while the card is open, and no accent wash for running work; `.has-failed` names ink and never an animation), the dialog and its names, the head's Stop-all icon in front of Refresh and its confirm strip, the two pages and the back control, the pages clipping to their boxes (the list page in flow, the detail page covering), the floor the card keeps, the failed row's warning triangle, the CSS classes and the Agents-card height, the header wiring, the composer and sidebar running wiring, the notification gate, the hook's cleanup |
| `e2e/background-tasks-card.mjs` | the chip and the card measured in a browser, in dark: no plate on a closed chip, the plate on the open one; the card a box (floor, viewport cap, the shell's width) with its head, filters, rows, detail rows and log tail inside; a task's page at the same height with the back control in the corner; the box centred on a phone; the empty conversation a box that says so; and the old rules put back, collapsing to a strip |
