# Scheduled tasks

Design record: [ADR 0007](../adr/0007-scheduled-tasks.md), and [ADR 0008](../adr/0008-scheduled-tasks.md)
for the move of the clock into the Pi SDK runtime. Full spec and implementation notes:
[scheduled-tasks-spec.md](../scheduled-tasks-spec.md).

## Who fires the tasks

The scheduler runs in the **Pi SDK runtime process**, not in the Next server. That is the process that
outlives a `Ctrl-C`, a web restart, a dependency install and (with the login service installed) a
reboot, and it is the process that runs the conversations a task starts. So a cron task and a
**Send Later** prompt fire at their moment with the web server closed and no page open.

- The web process is a client of that clock and its **fallback**. `lib/scheduled-tasks/ownership.ts`
  is the one rule both processes read: the runtime ticks, and the web process ticks when the runtime
  is absent, is an older build with no scheduler methods (it answers `unknown_method`), has the clock
  switched off, or is named by `PI_SCHEDULER_OWNER=web`. `PI_WEB_DISABLE_SCHEDULER=1` switches both
  owners off. Every row of that table is a way to end up with no clock, or with two; `webSchedulerRule()`
  is a pure function and `ownership.test.mjs` pins it as a table.
- `instrumentation-node.ts` boots `startScheduledTaskBridge()`, never a clock of its own. That is what
  `components/fork-extractions.test.mjs` and `lib/tailscale-serve.test.mjs` pin: the old shape — the web
  process ticking unconditionally — is the second scheduler.
- The lease (`scheduler.lock`) is unchanged and is the backstop: exactly one process may fire a slot,
  and the slot claim in the task record is the second. The runtime's `runtime/main.ts` starts the
  scheduler **after** it owns the endpoint record, and `runtime/host.ts` stops it **first** on shutdown,
  so a retiring runtime never holds the schedule and a web fallback never waits out the takeover window.
- The page is told who owns it and why: `GET /api/scheduled-tasks` and the events route carry
  `ownerKind` / `owner` / `reason` / `runtimePid` (`runtime-absent`, `runtime-unsupported`,
  `runtime-refused`, `owner-mode-web`, `runtime-supported`, `disabled`), and the Scheduled page's line
  says the matching sentence (`scheduled.ownerRuntimeNotice`, `scheduled.ownerWebNoticeShort`,
  `scheduled.ownerReason.*`). Run now, takeover and a nudge tick are routed to the owner, so the page
  never starts a run the owner does not know about.
- **Reboot survival is a user-installed service**: `npm run runtime:service install` (print / status /
  uninstall) writes one LaunchAgent, systemd user unit, or Task Scheduler entry **per checkout**
  (labelled with the runtime's instance key) running `scripts/runtime-service-entry.mjs`: adopt a live
  runtime and exit 0, else start one as its child and exit with it, so launchd/systemd restart the
  pair on a crash. It never kills, unlinks a socket, deletes an endpoint record, binds over a live
  listener, or starts a web server; uninstall removes only the file carrying its own marker.

## Data
- Tasks: `~/.pi/agent/scheduled-tasks.json` (`{ version: 1, tasks }`). Written atomically
  (`writePrivateFileAtomicSync`), unknown fields and entries it cannot parse are written back
  untouched, and an unreadable file throws instead of reading as empty, so a damaged file is
  never replaced by "no tasks".
- Runs: `~/.pi/agent/scheduled-tasks/runs/<taskId>.jsonl`, newest 200 kept. A run pushed out of
  that history leaves one `{ runId, sessionId }` line in `<taskId>.archive.jsonl`, which the run index
  still reads: the session list hides a session by that link, so dropping it would put one old
  session back into the project tree for every new run. `status: "running"`
  records carry the owner `pid`; a record whose process is gone is closed as `aborted` when a
  scheduler takes over.
- Lease: `~/.pi/agent/scheduled-tasks/scheduler.lock`.
- Notice claims: `~/.pi/agent/scheduled-tasks/notices/<runId>.notice`. One exclusive marker per
  announced run: the finished run is announced **once** across processes (the runtime and the web's
  fallback can each read "not notified"), and the marker survives a restart of the announcer. The
  run record's `notifiedAt` is the record's copy of the same fact. The set is bounded
  (`MAX_NOTICE_MARKERS`), oldest first out.
- Deleting a task removes its run file as well. That file is what marks the task's sessions as scheduled
  runs, so afterwards they are ordinary sessions in the project list (see the ADR).
- Every store function is synchronous (read-modify-write with no `await`), which makes it atomic
  within one process. Task ids become file names, so they are validated as UUIDs.

## Server (`lib/scheduled-tasks/`)
- `scheduler.ts`: a 30 s tick (so a task can start up to 30 s late), `decideSlot()` from
  `catch-up.ts`, `claimSlot()`, overlap and concurrency rules, auto-pause after 5 failures in a
  row, `runNow()` (runs the task in the process that was asked — see Pitfalls; a scheduled tick stays
  lease-only). `runner.ts` runs one task: starts a session, tags it, names it, sends the
  prompt and waits for `prompt_done`; a model error in the last reply fails the run, a manual Stop
  does not count against the task, and a run past its time limit is aborted.
- A task with `targetSessionId` is the chat composer's **Send Later** (`lib/send-later.ts`): the run opens that
  conversation the way the web app opens one — id plus its file, through `liveRunnerDeps.startTargetSession`
  (`runtime.ts`) — and sends the prompt into it. A task that also carries `targetLeafId` is a **scheduled rewrite**
  (the "Edit from here" row's Send Later): the seam moves the conversation's branch to that entry
  (`branchTargetedSession` in `runner.ts`, called by both seams) **before** it prompts, because pi's leaf is memory
  only — a conversation opened fresh for the run stands at its newest entry, and the rewrite would print under the
  reply the reader's edit removed. A branch the run cannot move (`navigate_tree` refused, `cancelled: true`, the entry
  gone) fails the run with the prompt **unsent** (`TARGET_SESSION_BRANCH_ERROR`), so the chat keeps its waiting card.
  It writes no run marker and renames nothing: the conversation is
  the reader's, named already, and a targeted run that tore the wrapper down would tell their open page to drop its
  stream, so the app's idle lifecycle keeps owning it. `startTargetSession` is optional on `RunnerDeps`, and a runner
  without it **fails** a targeted task with the prompt unsent (`TARGET_SESSION_UNSEAMABLE_ERROR` in `runner.ts`): it
  never runs that prompt in a session of its own. The same guard reads the id the seam came back with
  (`TARGET_SESSION_MISMATCH_ERROR`): a run that opened a *different* session closes it and fails. A conversation
  that has been deleted is an ordinary failed run, said in the run's own record — and **deleted is not "not written
   yet"**: pi delays a session's first JSONL flush until a user or assistant message exists, so a chat the reader
   opened and armed with Send Later (a fresh conversation, zero messages) has **no file** while its wrapper is alive
   in the runtime. The runtime seam (`in-process.ts`) resolves the path and, on a miss, asks this process's registry
   to write that conversation's own header and entries (`AgentSessionWrapper.persistUnflushedSessionFile`, exported
   as `persistRpcSessionFile` — the mechanism `persistBashOnlySession` already used); the web seam (`runtime.ts`) retries
   past its stale listing cache, reads the runtime's live `session.exists`, and when that wrapper is **alive and reports no
   file** asks the runtime to write it over `session.persistFile` (the same `persistRpcSessionFile`, answered across the
   socket). The live read alone was the second occurrence of the same bug: an unflushed wrapper's `sessionFile` is `null`,
   so a seam that accepts only a path calls the conversation the reader is looking at deleted. Only
   neither-a-file-nor-a-live-wrapper is gone. Measured before that: the run answered "the conversation this prompt was scheduled for no longer exists" about
   a chat the reader was looking at, and the row's **Send now** sat unchanged — the POST is a 202, so
   `SendLaterPendingCard.sendNow()` reads the run record it answers with and says the run's own sentence when it came
   back settled with no `sessionId` (`chat.sendLaterPendingSendNowFailed`, `chat.sendLaterPendingSendNowNoSession`).
   Every one of these leaves the
  chat's waiting card standing (see below), because the prompt is the reader's and this conversation has not seen it.
  **The invariant is creation, not fire time.** The live-wrapper seam only saves a run whose wrapper is still alive
  when the moment arrives, and the wrapper of the chat Send Later just created is released long before a moment hours
  out (a page's release on switch, the idle timeout, the memory valve) while pi has never flushed a message-less
  session. Measured as the user's report: open a new session, send its first message with Send Later, and at the
  moment the run records `Failed — The conversation this prompt was scheduled for no longer exists (<id>)` under a
  chat the reader is looking at. So POST `/api/scheduled-tasks` resolves and **flushes** a targeted task's
  conversation **at creation** (`flushSendLaterTarget`, via `resolveTargetSessionFile` in
  `lib/scheduled-tasks/target-file.ts` — the same four passes the web seam uses, `session.persistFile` included,
  now the shared module both call): the moment the task exists, the conversation exists on disk, and a run that fires
  after the wrapper is released opens it by file. A target that can neither be found nor written is a 400 at the
  gesture — the composer's error path puts the words back in the box — never a doomed task in a store nobody is
  watching. Pinned by `lib/scheduled-tasks/target-file.test.mjs` (the passes) and
  `app/api/scheduled-tasks/route.send-later-target.test.mjs` (flush-at-creation, refusal stores nothing).
- A task's `prompt` carries the composer's `<attached_file>` blocks and its `images` array carries base64
  screenshots (`ScheduledTask.images`), so a scheduled prompt is the same message the reader would send now
  (`lib/chat-attachments.ts`, `lib/image-attachments.ts`; the size cap is checked in `task-input.ts`).
  `splitMessageForComposer()` splits them back out when the editor opens and `composeMessageWithAttachedFiles()`
  composes the same text on save, so an edit never accumulates blocks. `targetSessionId` is validated as a UUID, and
  a task's `images` are replaced wholesale on edit (absent in the body means "not changed", like every other field).
- `cron.ts` wraps croner. croner works in whole seconds and leaves out a slot equal to the
  reference time, so `previousCronRun()` looks one second ahead. Only five-field expressions
  are accepted, and runs must be at least 5 minutes apart.
- Errors in the reader's language: a validation error carries `key` and `params` (`scheduled.error.*`)
  and the API returns them; a run's own errors carry `errorCode` / `errorParams` (`RunErrorCode`:
  `time-limit`, `interrupted`, `stopped`, `cwd-missing`), turned into text by `describeRunError()`
  (`lib/scheduled-tasks/run-error.ts`) for both the history list and notifications. The English
  `error` string stays as the fallback and for provider messages, which have no code.
  `autoPausedReason` is the error of the run that paused the task; the page composes the sentence.
- `task-input.ts` is the only place input is validated. `acknowledgeUnattendedWrites` is required
  when a task is created with, or moved to, a preset that can write.
- `run-index.ts` maps `sessionId` to its run for `/api/sessions`. The rebuild is asked by the events
  that can change the map (`INVALIDATING`: `run_started`, `run_finished`, `task_changed`) — the skip,
  attention and preparation frames ride along with the `task_changed` that accompanies them — and
  after 5 s, because another process can append runs.
- **The runner seam is per process.** `runtime.ts` (`liveRunnerDeps`) is the web process's; the runtime
  uses `in-process.ts`, which starts the session with `startRpcSession()` in the process that owns the
  sessions, resolves `targetSessionId` through `resolveSessionPath`, and reports the target session's
  start the way the web app does. A runtime-side runner without that seam **fails** a targeted task
  with the prompt unsent — a Send Later prompt never lands in a session of its own.
- `service-runtime.ts` is the scheduler as the runtime runs it: it owns the `Scheduler`, announces a
  finished run **before** publishing its frame, marks the published event `announced: true`, and answers
  `scheduledTasks.status` / `.runNow` / `.takeover` / `.tick` for the web process (`runtime/host.ts`).
  `status` distinguishes "this runtime has no scheduler" from "a scheduler that does not own the lease".
- `runtime-bridge.ts` is the web side: the runtime's `scheduled_task_event` frames become
  `emitScheduledTaskEvent()` on the bus every route and page already uses (no route, hook, component,
  calendar or run row knows the clock moved), `sessions_changed` invalidates the session list cache (a
  run that created a conversation is in the sidebar the moment the page asks), and the owner probe
  starts/stops the fallback clock — releasing the lease when it stops, which is what lets the runtime
  take the schedule back on its next tick instead of after the 90 s takeover window.
- `announce.ts` is the notice the browser can no longer deliver: web push (`lib/web-push.ts`
  `notifyScheduledRun`), ntfy (`lib/ntfy-publish.ts`) and the Mac's Notification Center
  (`lib/local-notification.ts`), in the **machine's** language (`serverTranslate` over the app's locale
  plugins, because there is no page to ask). The claim and the delivery are separate calls
  (`claimScheduledNotice` is synchronous) so the event is marked before the SSE listeners run — a
  claim decided after the page rendered is a claim that arrives too late to be seen.
- Routes: `app/api/scheduled-tasks/**` (list, create, edit, delete, run now, runs, seen, cron
  preview, SSE). Writes use `isApiRequestAllowed` and `hasJsonContentType` like the other settings routes.

## Client
- `hooks/useScheduledTasks.ts`: one store shared by the sidebar badge and the page, fed by
  `lib/scheduled-tasks/shared-stream.ts` (one stream per browser, led by one tab; see the ADR). Events
  only say that something changed; the list is refetched, debounced. The sidebar's running dot also
  reads each task's latest run, because events only cover runs this window saw start.
- **`runningTaskIds` is reconciled with the list on every answer** (`lib/scheduled-tasks/running-state.ts`:
  `runningTaskIdsFromList` + `reconcileRunningTaskIds`). The frames are the fast signal and the lossy
  one — a reconnect, a slept tab, a frame the stream's backlog dropped, a web process restarted mid-run:
  any of them swallows the `run_finished` that closes a run, and a set built from frames alone keeps the id
  for the life of the tab, so a finished task sits badged `Running` under a `Last run:` clock that keeps
  ticking (the report this pins). A task's newest run record is the server's own state, so the list is the
  authority: a task it says is running is running (that half also badges a run the page never heard about —
  one opened mid-run), a task it says has finished stops. The one exception is a task added **after** the
  request began: a list read before the run started cannot speak about that run, and retiring its badge for
  a debounce plus a round trip is a flicker over the honest answer. Pinned by `lib/scheduled-tasks/running-state.test.mjs`.
- **While a run is in flight, the store re-reads the list on its own** (`nextRunningPollDelayMs` /
  `runningPollNeeded` in the same file, armed by `syncRunningPoll()` in `hooks/useScheduledTasks.ts` on
  every state change). The list is the authority, and the frames are what normally ask it — so a run
  that ends with its `run_finished` frame lost leaves **nothing** to ask, and both halves of the badge
  stay as stale as the answer they came from: the live set keeps the id *and* the list's own `lastRun`
  still says `running`, so the reconcile has nothing correct. Measured: a Send Later whose conversation
  had finished sat on the Scheduled page as `Running` for 20-30 seconds — the time until an unrelated
  frame (the next tick's news, a stream reconnect) happened to trigger a re-read, while its detail view's
  freshly-read run row already said `Finished`. The poll is 1.5 s, doubling to a 15 s cap, and bounded at
  `MAX_RUNNING_POLLS` so a run of hours costs a read every 15 s and a `running` record no process owns
  (until `recoverOrphanedRuns` repairs it) is polled for minutes, not forever. The timer is cleared on the
  store's last unsubscribe, and the count resets when no run is believed in flight.
- `components/scheduled/`: `ScheduledSidebarRow`, `ScheduledView` (list, detail, delete dialog),
  `ScheduledTaskEditor`, `ScheduledRunHistory`, `scheduled-helpers.ts`.
  `lib/scheduled-tasks/schedule-presets.ts` converts between the editor's presets and cron.
- The editor's prompt box takes attachments the way the chat composer does: a `+` in the box's lower-left corner
  opens the composer's own picker, a pasted image joins the strip above the text, and text files join the chips
  (`components/ComposerAttachments.tsx` — `useComposerImageAttachments`, `useComposerTextAttachments`,
  `AttachedImageStrip`, `AttachedFileChips`, `AttachmentFileInput`; the pipeline is the composer's, in
  `components/ChatInput.tsx`, with compression in `lib/image-compress.ts`). The composer card, the "Edit from here"
  row's card and this box are the three boxes that share it.
- **Send Later** (`lib/send-later.ts`, `components/ComposerSendLater.tsx`): the `+` hub's row opens a page of quick
  moments whose **last row is the reader's own moment** — one `datetime-local` field wearing the row's shape (no caption
  line, no border, its text at the row's **left edge** where every preset's name starts, the row lighting up under the pointer
  as the presets do; the field sizes to its own text, so the row keeps an empty area on its other side). The row's areas split the work: a press **on the field** edits the moment and keeps the page open,
  a press on the rest of the row **confirms** the moment shown and closes the page (`confirmPick`; `Enter` is the
  keyboard's confirm), and a moment the page will refuse arms nothing and puts the caret in the field under its note.
  The chosen moment rides above the composer card as a pill. The pill and the
  card stay **plain** (`data-send-later` is state only and styles nothing) — the pill's label is the whole notice, and
  a dashed card made the prompt look like an unfinished draft. An armed moment goes stale while the prompt is being written,
  so the pill ticks on `useSendLaterClock` and a moment no longer in the future wears `[data-past]`,
  while the `+` page puts the `chat.sendLaterPast` words on their own line above that row (with a warning glyph)
  and **Send is disabled with that reason** — the refusal is never silent and
  never drops the moment or the draft. The client refuses the past moment (`sendLaterTimeIsValid`) before any request,
  and `handleSendLater` refuses it again with a notice: the scheduler runs a past `once` immediately, the opposite of
  what the pill promised. Pressing Send creates the `Once` task pointed at this
  conversation and writes **no** message into the transcript (`handleSendLater` in `hooks/useAgentSession.ts`) — the
  prompt has not been sent, and a bubble would claim it has. From the **"Edit from here" row's card** the schedule is
  a rewrite: `handleSendLater` moves the conversation's branch to the edited prompt (the same `navigate_tree` an
  immediate send from that row makes) and records the entry as the task's `targetLeafId`, so the prompt's reply
  leaves the conversation at once and the waiting card's dashed bubble reads as its replacement — and the run lands on
  that branch hours later, not at the conversation's end. That step needs an idle conversation (pi refuses
  `navigate_tree` mid-run), so the row's schedule is refused with `chat.sendLaterEditBusy` while a run is live: the
  words stay in the row's box and nothing is created, which beats scheduling a prompt onto the branch the reader
  meant to replace. The conversation shows the wait as
  `SendLaterPendingCard`: the same pill the composer's card wears, the row's three **icon actions** of one round
  shape and size (`.composer-send-later-action` — a glyph and no words, a solid `--bg-selected` plate and never
  a dashed ring: `↑` send now, the pencil edit, `×` cancel in the danger tint),
  above the prompt's words in a bubble wearing the dashed edge of a send that has not landed; the pill it carries is
  plain like the composer's and is the moment's own **button**: pressing it opens the card's
  `datetime-local` field (`chat.sendLaterChange`), which writes `schedule: { kind: "once", at }` through
  `scheduledApi.update` — serialised, so the newest moment is always the last write, with `min` at the
  earliest moment the scheduler honours and `chat.sendLaterPast` naming a past one, and Escape closing
  the field without reaching the page's Esc-shortcut. **Edit** moves the prompt back to the dock's
  composer through `ChatInputHandle.restoreScheduledPrompt` (the composer's own restore path, so the pictures and the
  attached-file markup come back as attachments) and re-arms the moment above the card, and only then deletes the task:
  a prompt deleted before the box took it has no home, and a delete that failed is said out loud, because a prompt in
  the box **and** scheduled goes twice. The armed moment is a field of the draft (`ChatDraft.sendLaterAt`,
  `lib/draft-store.ts`; see *Composer drafts* in [fork-ui.md](fork-ui.md)), so a Send Later prompt being rewritten in the
  composer is auto-saved **as a scheduled prompt**: a tab switch and a return brings the words back with the pill, not as
  a box whose Send fires at once, and every refusal that hands the words back (`chat.sendLaterUnavailable`,
  `chat.sendLaterPast`, `chat.sendLaterEditBusy`, a branch that would not move, a task the server would not take) hands
  back the moment that press was scheduling for. That card is **derived** from the task (`pendingSendLaterTasks()` filters this session's `Once`
  Send Later tasks whose run has not landed **in this conversation** — `sendLaterPromptArrived()` compares the run's
  `sessionId` with the conversation's own id) and never a copy of the prompt, so one route ends it for every way the
  wait ends: the chat's × deletes the task, the pencil deletes it once the composer has taken the words, the Scheduled
  page's **Delete** deletes it too and the card goes with it, `↑` runs the task at once (`scheduledApi.run`, the
  scheduler's own delivery path, so the prompt arrives in this conversation exactly once — a task whose prompt already
  landed is refused there by `deliveredTargetRun`), and when the moment arrives the targeted run delivers the prompt
  into this conversation, the task gains its run, and
  the prompt reads there as a normal one. **Arrival is read across the task's run history, never off
  `lastRun`**: `toTaskView` carries `deliveredSessionIds` (the sessions the task's runs reached, newest first,
  capped at 12) and `sendLaterPromptArrived()` asks that list. A `skipped` slot — the app asleep past the catch-up
  window — and a later failed run name **no** session and land on top of the run that delivered, so whoever reads
  only the newest record answers "nothing arrived" about a prompt the conversation already has, and the dashed box
  stands over the reader's own words with a × on it (measured on a live store: `succeeded(2e399d) > failed(-)`).
  A record that names no session says nothing about arrival and must not undo one. The replacement is also
  **immediate, not a round trip later**: the list is refetched on a debounce plus a `GET`, while the prompt itself
  lands on the *conversation's* event stream, so `hooks/useScheduledTasks.ts` keeps `runDeliveries` (task id → the
  sessions its runs reached; newest 200 tasks × 8 sessions) from the `run_started` / `run_attention` /
  `run_finished` frames it already receives, and `sendLaterDeliveredTaskIds()` retires the card in that same frame.
  Because that per-browser stream is leader-elected and a throttled leader tab goes quiet, `ChatWindow` also
  re-reads the list when the conversation starts a run it did not type — a delivered prompt is exactly one of those.
  A run that came back from a session that is **not** this conversation, and a task whose runs never reached it
  (every slot `skipped`, or failed before opening the session), leave the card standing: there the words never
  arrived here, and the × is how the reader takes them back. (The run's own record is where the reason is read on
  the Scheduled page.) The card is read off `hooks/useScheduledTasks.ts`, which rides the browser's one shared
  app-events stream, so the open chat pays no connection for it and a reload of the conversation still shows the wait.
  It starts no run, so a running, completed, brand-new or not-yet-created session and
  the editing row's card all schedule: the moment is what is scheduled, never the conversation's state. A brand-new
  session is created first (a task can only point at a conversation that exists), the composer's `cwd` becomes the
  task's folder, and the task's `toolPreset` stays `read-only` — in a targeted run the conversation's own tools are
  what run, so the write acknowledgement belongs to the conversation, not to the prompt.
  The task is named by the **conversation** it sends into (`sendLaterTaskName(prompt, at, locale, sessionTitle)` —
  `session.name`/`firstMessage`, the prompt's first line only for a conversation with no title), because the
  Scheduled row is how the reader finds their way back to that chat and a scheduled `continue` names nothing. A
  Send Later task has **no Edit** on the Scheduled page (`isSendLaterTask` gates the button): its prompt, folder,
  model, moment and target conversation are the composer's, and the page's form cannot name a conversation.
- **The platform's date/time field is browser-drawn, and it is edited — not clicked.** Both `datetime-local`
  fields — the editor's `scheduled.schedule.at` row and Send Later's moment field (the `+` page's row and the waiting
  card's boxed field) — answer `onClick` with
  `suppressCalendarOnTimeSegment` (`lib/datetime-input.ts`). Chromium opens the month calendar from a click
  **anywhere** in the field, so a press on the Hour/Minute box typed a number **and** popped a date picker. The
  segments are **not** DOM nodes — the field's shadow root is closed (`input.shadowRoot === null`, measured in
  Chromium 153), so a press is attributed by measurement: the field's own locale template (its value through `Intl`,
  the page's language) measured in the field's own font is where `date + separator` ends, and `classifyPress` (pure,
  unit-tested) splits the field into **date / time / glyph**, mirrored in RTL. Every attributed press has its default
  action refused — that is what removes the browser's open-on-any-click — and the calendar is opened by the app's own
  `showPicker()` on the date half, on the field's calendar glyph, on the empty plate past the field's text and on a
  keyboard/programmatic click; the time press keeps its caret and its typing. Where `showPicker` does not exist the
  click is left to the platform untouched. Swallowing a press instead of aiming it is the report this pins: the first
  fix assumed the segments were DOM nodes, fell back to "the right half is the time", ate the calendar glyph's own
  click zone, and left the reader with "even if I click it, nothing happens".
  With the widget **open** there is nothing the page can do, and that is a measured browser limit, not an unimplemented
  one (Chromium, Playwright 1.63, headed): a picker press fires no `beforetoggle`, `toggle` or `cancel` on the field, there
  is no `hidePicker()`, no state to read, and a press inside the field that keeps its **default** action does not dismiss
  the popup. `blur()` is the documented closing and it works, and it is **not** the answer: pressed on the hour and typed
  `7` the value became `…T07:15`, while pressed on the hour, blurred, refocused and typed `7` rewrote the **month**
  (`2026-07-09`) — the caret lands on the first segment. So closing the calendar from a time press would trade an
  eye-sore for a silent keystroke in the wrong segment, and the app keeps the popup out of the time edit instead: it
  opens a calendar from the **date half and the field's glyph only**, never from a press the reader means as typing. Two
  shapes do make "click the time, the calendar goes away" real, and both are a feature rather than a rule: the app's **own
  calendar popover** (the `.app-menu` surface, so dismissal is the app's), or **date and time as separate controls**, where
  pressing the time moves focus for real and the date field's popup closes by the platform's own blur — the press's own
  target then owns the caret, so nothing is lost. Safari is the reader's browser, and it has its own line here:
  `showPicker()` for `datetime-local` is Safari **17.4+** (iOS Safari has none), the Safari calendar is a native macOS
  panel rather than Chromium's popup, and where `showPicker` is absent the app leaves the click to the platform untouched.
  `lib/datetime-input.test.mjs` pins the suppression and states the limitation, so the next pass starts from the facts.
  The field also follows the **browser locale's clock**, and on a 12-hour locale that means an AM/PM segment, and the
  segment keeps its value when the reader types the hour and minute: the report "the send later feature is totally
  broken" is exactly this — at 11:56 typing `11` `57` into a field whose segment is PM arms 11:57 **PM**, twelve hours
  out, silent, enabled, honoured exactly by the scheduler. Two rules make that silence impossible. Every moment the app
  prints reads **24-hour** (`formatSendLaterTime` passes `hourCycle: "h23"` — the pill, the preset rows, the tooltips,
  the sidebar rows and the task's own name; `lib/send-later.time.test.mjs` pins it), and the slip's shape — the armed
  moment lies 11.5–12.5 hours ahead and its wall-clock time sits within 45 minutes of the current one — is named by
  `sendLaterIsProbableAmPmSlip` as a sentence while the moment is chosen: the `chat.sendLaterSlip` line on the `+` page,
  in the waiting card's field and in the Scheduled editor's `once` row, in neutral ink (`.composer-send-later-slip-note`,
  never the past refusal's `--warning`), and the composer pill carries the distance (`in 12 h`) on its **face**
  (`.composer-send-later-pill-relative`), not only in its tooltip. The hint is never a refusal: 11:57 PM tonight is a
  legitimate thing to mean. `components/ComposerSendLater.ampm.test.mjs` pins the faces.
  The field's **arrow keys belong to the field.** `hooks/useMenuNavigation.ts` roves the menu's focus on ArrowUp/Down
  from a `keydown` listener on the panel, and a key pressed inside a field inside that panel bubbles there: stealing it
  is the report "in Send Later's time picker the up/down keys sometimes move the focus to the row above", where the
  minute segment never changed. A text/number/date/time field, a textarea, a `select` and a contenteditable keep their
  arrows (and Home/End): the menu says nothing at all for them — no `preventDefault`, no focus move — while a checkbox
  or radio row is still arrowed between as a menu row.
  The focused segment is the **browser's** painting — a plate on the segment under the caret, and under the keyboard a
  focus ring around that segment — and the reader wants it in the app's blue. The colour is taken from `accent-color`
  (`--field-accent: #007BFE`, declared in both theme blocks), because that is the only lever a browser part reads: a
  `background-color` on `::-webkit-datetime-edit-*-field` cannot aim at the focused segment, since those parts answer only
  to their **base** state (`:focus` on them **never matches** in Chromium, measured) and the base state is every segment at
  once — writing a background there paints the whole field, not the hour under the caret. Clearing the plate that way is
  the regression this note pins: it left only the segment's ring, which reads as blue `[10]` arcs in dark mode and as
  nothing at all in light. The field also wears the app's focus ring, and that rule is `!important` because the global
  `input:focus-visible` reset answers `outline: none !important` — a normal ring is swallowed there, and a field with only
  a bare caret has no focus indicator.
  `node e2e/datetime-field-picker.mjs` measures it in a real Chromium (which presses call `showPicker`, that the hour
  press types into the value, a pixel differential of the plate (accent on, accent
  muted) and of the ring (ring on, ring muted), and that a rule written on the segment selector reaches the segment's pixels);
  `lib/datetime-input.test.mjs` pins the split, the CSS forms, and the moment row's field/confirm areas. The calendar
  popup's **pixels** and Chromium's own
  focus ring are the two things headless Chromium does not paint, so those are confirmed by eye.
- The sidebar carries the same wait in **two halves of one rule** (`lib/sidebar-send-later.ts`), so a
  scheduled prompt is visible in the tree and not only in the chat's dashed bubble. A conversation with **no
  row of its own** (a Send Later from the new-session page: pi writes nothing for a session it has never
  prompted, so the scanner lists nothing) gets a **synthetic row** in the folder the prompt will run in —
  `sendLaterSidebarRows()`, namespaced id `send-later:<taskId>`, `transient: true` so rename/delete/pin/the
  file reveal and the row's whole menu refuse it, the clock leading it in the send's accent and the trailing
  column counting **forward** to the moment instead of back to the last activity; its click opens the **conversation**
  the prompt waits in (`sendLater.sessionId` → `handleOpenSendLaterRow`, which probes `/api/sessions/[id]`
  because a conversation pi never prompted has no file to read), and only falls back to the task on the
  Scheduled page when that conversation cannot be opened at all; the row reads as **selected** while its
  conversation is open (its own id is namespaced, so the shell compares `sendLater.sessionId`), and it
  leaves when the conversation gains a real row.
  A conversation that **has** a row wears the mark on that row: `sendLaterSessionMarks()` answers
  `{ sessionId: { taskId, atMs, paused, count } }` from the chat's own waiting rule (`sendLaterPromptArrived()`
  over the task's run history, plus the store's live `runDeliveries`; the mark lifts when the delivered
  prompt settles, and a run in progress — `lastRun.status === "running"`, or no run frame yet with the
  delivery live in `runDeliveries` — keeps the row's Send Later title across the `run_started` / list-refresh gap),
  `components/SendLaterWaitingContext.tsx` hands that map down the tree (the row sits five layers below the
  sidebar — the same shape as the background-task running mark), and `SessionItem` draws the Scheduled clock
  **between the row's leading glyph and its title**, never in the leading slot: that slot is the row's
  running / unread / chat-bubble state, and a prompt waiting for a moment says nothing about them, so a
  conversation running while it holds one shows both. The accent is the send's ink and a paused task steps to
  the dim ink. Pinned by `lib/sidebar-send-later.test.mjs` and `components/SessionSidebar.send-later.test.mjs`.
- AppShell shows `ScheduledView` over the chat area without unmounting the chat, and makes the
  chat `inert` meanwhile. `?view=scheduled` keeps it open across reloads. Picking a session or
  starting a new one closes it; the cold-start restore does not (`scheduledOpenRef`), and does not
  rewrite the URL. The page marks Esc as handled, or the global shortcut would stop the agent
  that is running behind it.
- The page scrolls in its **own** box, not in `.scheduled-view`: the root is `scheduled-view--page`
  (a flex column, `overflow: hidden`) and `.scheduled-scroll` is the scroller. That is what makes
  `.scheduled-dialog-backdrop` **`position: absolute`** work — the delete card sits over the page, centred
  in the conversation column. As a `position: fixed` overlay it centred on the window, so with the right
  panel open the card landed inside the panel and was cut off at its edge ("the delete window should be at
  the centre of the schedule page"). A confirm overlay in a page that lives in the chat column is placed
  by the page's box, never by the viewport.
- Notifications: `lib/scheduled-tasks/notification-text.ts` turns a run event into text (pure, tested),
  `hooks/useScheduledRunNotifications.ts` listens to the shared event stream and delivers it, and
  AppShell supplies the browser delivery (the same `deliverSessionNotification` that session completion
  uses; the desktop app uses `notifyDesktop`, which stays quiet while its window is focused). A run
  that succeeded names the task and plays the completion sound; a failed or timed-out one carries the
  first line of its error and says when it paused the task; a catch-up start is announced; a run waiting on an extension dialog (`run_attention`) asks the user
  to open its session; a run the
  user stopped by hand (the abort event with `errorCode: "stopped"`), skipped slots and ordinary starts are not. `SessionSidebar`'s
  generic "Finished" notification skips scheduled sessions (by relation, or by `isScheduledRunSession()`
  when the list has not caught up yet), or every run would notify twice. A scheduled session the user
  has open still gets the generic notification when its run ends, in addition to this one.
  **The scheduler's own process announces first.** A run that fires at 03:00 with the web server closed
  has no page, so `announce.ts` sends it on the channels that need no browser (web push, ntfy, the Mac's
  Notification Center) in the machine's language, claims the run with the exclusive marker, and publishes
  the event with `announced: true`. A page that receives a marked event shows nothing and plays no tone —
  the tone belongs to a notice this page delivered, and two banners for one finished task is a number the
  reader stops trusting. The claim is taken and marked **before** the event is published, because a claim
  decided after the SSE listeners have run is a claim that arrives too late to be seen.
  **A Send Later run's session is not a scheduled-run output**: `run-index.ts` skips every run of a task that
  targets a session **and** every run of a target-less Send Later task — the prompt lands in a conversation the
  reader opened, never in a task-owned output tree — and `hooks/useScheduledTasks.ts` keeps a targeted task's run session out of `scheduledSessionIds`
  (the list pass deletes as well as adds, because a `run_started` event can name the id before the task list loads).
  Marking the reader's own conversation as a run's output files it under the `scheduled` relation and mutes its
  finished-run notification for as long as the tab is open.

## Pitfalls
- **Whichever process owns the shared scheduler lease runs every task**, and since ADR 0008 that is
  normally the **Pi SDK runtime**, not the server serving the page. `scheduled-tasks.json`, the run files
  and `scheduler.lock` live in `~/.pi/agent`, which every checkout's dev server, the desktop app and the
  runtime share. Three consequences worth knowing before debugging: a runtime booted from an older branch
  fires tasks a newer checkout created; a runtime with no scheduler methods (an older build answers
  `unknown_method`) hands the clock to the web process, so a page can be governed by a server it never
  opened; and the runtime a *worktree* talks to is the one its env coordinates name — `PI_RUNTIME_CWD` /
  `PI_RUNTIME_PROJECT_ROOT` / `PI_RUNTIME_ENDPOINT_FILE` from the desktop shell point at the main checkout,
  which is the same trap `AGENTS.md` documents for dev servers. Read the owner the page is told
  (`ownerKind`, `reason`, `runtimePid` in `GET /api/scheduled-tasks`) before suspecting the scheduler.
  This is also how a Send Later prompt once reached a brand-new session: the old owner had no
  `startTargetSession` and fell back to starting one, marking and naming it
  (`Send later · 12-7-26- 10:24 AM · <conversation> · 12-07 10:24`). The runner now refuses that shape (it
  fails with the prompt unsent, and the chat's card stays), so an old owner costs a visible failure, never a
  prompt in the wrong chat.
- **A manual "Run now" is never refused for the lease.** `runNow()` takes the lease when it is free
  and otherwise runs the task in the process that was asked, because the lease is one process's claim
  on the *schedule* while the exclusivity one manual run needs is **per task and lives in the shared
  store**: `claimTaskRun()` is an exclusive create with one winner across processes, `hasLiveRun()`
  refuses a run that overlaps one a live process is mid-run on, and `deliveredTargetRun()` refuses a
  Send Later whose prompt already reached its conversation. The run record carries the executing `pid`,
  so the owner counts it as a live run on its next tick. Measured failure: a Send Later row's
  **Send now** answered "Could not send it now: Another live process owns the scheduler lease" whenever
  the lease sat with a process the page cannot reach (the desktop app's own web server, a runtime from
  another checkout) — the reader had no way at all to send the prompt in front of them. The lease still
  gates a **scheduled** tick, and `takeover()` keeps its refusal with the owner's pid in it.
- **A Send Later sent early retires its task.** The task-run claim switches a `once` task off at
  the press (store `claimTaskRun`), so "**Send it now**" *is* the prompt's arrival and
  `schedule.at` sends nothing later — the report "even if I send now, the timer didn't stop, the
  message would still be sent when the timer is up". The claim switch must not eat a prompt that
  was never sent: when the run reaches no accepted prompt (the target could not be opened, the
  send was rejected, the session never started), `rearmUndeliveredOnceTask()` puts the moment back
  on the clock, so the waiting card and the Scheduled row keep describing a prompt that will still
  be sent and the page's **Run now** stays a real retry knob. A run whose prompt was accepted
  (`promptAccepted`) is an arrival — the same test the waiting card reads
  (`sendLaterPromptArrived`) — and keeps the task retired. Moving a finished one-time task's
  schedule re-arms it on purpose (`task-input.ts`, the `finishedOnce` rule).
- **Send now on a card the page can send into is the ordinary send, not a bare run.** The ↑ on a card whose
  task targets a folder **and** on a card targeting **this** conversation belongs to the page
  (`handleSendNowTask`): the in-flight filter retires the card at the click, so the dock folds closed on the
  same curve the card's × closes on (`ComposerPrepareRow`, never a one-frame vanish), and the prompt enters
  the transcript as the page's own user row through `armPromptEntrance` — the same 420 ms composer-to-row
  movement an ordinary send plays, armed on the row's committed node by its `submissionId` — with
  "Waiting for model…" begun at the dispatch boundary the entrance gate opens. The run's delivered entry
  merges into that row by its words, so the prompt prints once. The sidebar's refreshing icon is asked for
  at the same moment: the scheduler's own `agent_start` reaches `/api/agent/running/events` seconds after
  the click, and the measured report was the icon lagging "Waiting for model…" by ~3 s — so
  `onSendNowRunningChange` names the conversation, AppShell keeps the mark (`sendNowRunningId`), and
  `SessionSidebar` overlays it on the set its rows read (`displayRunningSessionIds`); the server's running
  feed retires the overlay the frame it covers the id and owns the mark from then on. A conversation already
  at work keeps the card's plain run: pi's queue rules own that delivery and no optimistic row is put up
  beside a streaming answer. Files: `hooks/useAgentSession.ts` (`handleSendNowTask`), `components/ChatWindow.tsx`
  (the card's `onSendNow` gate), `components/AppShell.tsx`, `components/SessionSidebar.tsx`; pinned by
  `components/ChatWindow.send-later-pending.test.mjs` and the send-now case in `hooks/useAgentSession.test.mjs`.
- **A timer-started Send Later run plays the same entrance, driven from the scheduler.** The card's ↑ is a
  page gesture; the timer dispatch has its own presentation event. When the timer admits a Send Later run
  into an **idle** target conversation, the runner emits `run_preparing` for the target session and waits
  `SEND_LATER_PRESENTATION_GRACE_MS` (900 ms — the 420 ms entrance plus a frame's round trip and paint;
  the value is exported, not a literal) before the prompt is admitted. This is presentation only: the
  scheduler stays the sole sender. `service-runtime.ts` excludes the frame from the announce path (a
  preparation is not a notice) and publishes it immediately, `runtime-bridge.ts` relays it onto the
  app-events topic, `hooks/useScheduledTasks.ts` hands it to the hook's listeners, and
  `hooks/useAgentSession.ts` verifies the page claim, dedupes a replay, re-checks the target association
  (`targetSessionId`, or the folder gate `readSendLaterDockIds(newSessionCwd).includes(taskId)` —
  browser-local and capped at `DOCK_PAGE_MAX`, so a folder presentation belongs to the New Session page
  that created the send), and runs the task through `handleSendNowTask(..., dispatchRun = false)`: the same
  optimistic row and entrance, never a second dispatch. After the grace the runner re-reads the target:
  a conversation that started a run in the meantime takes the prompt as a queued follow-up (pi's queue
  rules), and a run whose deadline passed during the grace ends as a timeout with no dispatch. The frame
  is never announced; the later `run_started` cleans up the preparation claim and `run_finished` rolls
  back the optimistic row when the prompt did not arrive. `run_skipped` has no browser consumer of its
  own — the `task_changed` that accompanies it carries the news. Files: `lib/scheduled-tasks/runner.ts`
  (grace, busy re-check, deadline), `lib/scheduled-tasks/service-runtime.ts`,
  `lib/scheduled-tasks/runtime-bridge.ts`, `hooks/useAgentSession.ts` (the `run_preparing` case),
  `hooks/useScheduledTasks.ts`; pinned by `lib/scheduled-tasks/runner.test.mjs`,
  `runtime/scheduled-service.test.mjs` and `hooks/useAgentSession.send-later-auto-presentation.test.mjs`.
- **The fallback clock releases the lease when it stops.** A web scheduler that stops ticking while still
  holding the lease strands the schedule for the whole takeover window (90 s) after the runtime comes
  back, which a user reads as "the task did not fire". `applyRule` stops it with `stopScheduler()`.
- Never compare errors from the scheduler with `instanceof` in a route; see the ADR. Across the runtime
  boundary the same rule applies with a wire shape: a refusal travels as `data.code`
  (`isRunRejectedError`, and `owner_live` from `takeover` alone), because the exception class lives in
  the other process.
- Tests that start runs must finish every session they hold open (`session.finish()`): a run
  keeps a time-limit timer, and a leftover one keeps the test process alive.
- `next dev` appends an agent-rules block to the repository's `AGENTS.md`; do not commit it.
- To try the whole thing without touching real data or a real model, point `PI_CODING_AGENT_DIR`
  at a scratch directory whose `models.json` names a local OpenAI-compatible endpoint. The runtime's
  own state is keyed by that directory and the project root together, so a scratch directory is a
  whole separate runtime; `PI_SCHEDULER_OWNER=web` keeps the clock in the server for a web-side test,
  and `PI_RUNTIME_SCHEDULER_ANNOUNCE=0` stops a test runtime from raising a notification on the machine.
- Tests that start the web fallback scheduler set `PI_CODING_AGENT_DIR` **before importing anything**
  (`lib/scheduled-tasks/runtime-bridge.test.mjs`): the fallback takes the real lease and writes real run
  records, and a test must not do that to the user's schedule.
