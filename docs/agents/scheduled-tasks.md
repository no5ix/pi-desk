# Scheduled tasks

Design record: [ADR 0007](../adr/0007-scheduled-tasks.md). Full spec and implementation notes:
[scheduled-tasks-spec.md](../scheduled-tasks-spec.md).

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
- Deleting a task removes its run file as well. That file is what marks the task's sessions as scheduled
  runs, so afterwards they are ordinary sessions in the project list (see the ADR).
- Every store function is synchronous (read-modify-write with no `await`), which makes it atomic
  within one process. Task ids become file names, so they are validated as UUIDs.

## Server (`lib/scheduled-tasks/`)
- `scheduler.ts`: a 30 s tick (so a task can start up to 30 s late), `decideSlot()` from
  `catch-up.ts`, `claimSlot()`, overlap and concurrency rules, auto-pause after 5 failures in a
  row, `runNow()`. `runner.ts` runs one task: starts a session, tags it, names it, sends the
  prompt and waits for `prompt_done`; a model error in the last reply fails the run, a manual Stop
  does not count against the task, and a run past its time limit is aborted.
- A task with `targetSessionId` is the chat composer's **Send Later** (`lib/send-later.ts`): the run opens that
  conversation the way the web app opens one — id plus its file, through `liveRunnerDeps.startTargetSession`
  (`runtime.ts`) — and sends the prompt into it. It writes no run marker and renames nothing: the conversation is
  the reader's, named already, and a targeted run that tore the wrapper down would tell their open page to drop its
  stream, so the app's idle lifecycle keeps owning it. `startTargetSession` is optional on `RunnerDeps`, and a runner
  without it **fails** a targeted task with the prompt unsent (`TARGET_SESSION_UNSEAMABLE_ERROR` in `runner.ts`): it
  never runs that prompt in a session of its own. The same guard reads the id the seam came back with
  (`TARGET_SESSION_MISMATCH_ERROR`): a run that opened a *different* session closes it and fails. A conversation
  that has been deleted is an ordinary failed run, said in the run's own record. Every one of these leaves the
  chat's waiting card standing (see below), because the prompt is the reader's and this conversation has not seen it.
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
- `run-index.ts` maps `sessionId` to its run for `/api/sessions` (rebuilt after any run event, or
  after 5 s because another process can append runs).
- Routes: `app/api/scheduled-tasks/**` (list, create, edit, delete, run now, runs, seen, cron
  preview, SSE). Writes use `isApiRequestAllowed` and `hasJsonContentType` like the other settings routes.

## Client
- `hooks/useScheduledTasks.ts`: one store shared by the sidebar badge and the page, fed by
  `lib/scheduled-tasks/shared-stream.ts` (one stream per browser, led by one tab; see the ADR). Events
  only say that something changed; the list is refetched, debounced. The sidebar's running dot also
  reads each task's latest run, because events only cover runs this window saw start.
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
  moments and a `datetime-local` field; the chosen moment rides above the composer card as a pill and the card wears
  a dashed edge (`data-send-later`) while it is armed. Pressing Send creates the `Once` task pointed at this
  conversation and writes **no** message into the transcript (`handleSendLater` in `hooks/useAgentSession.ts`) — the
  prompt has not been sent, and a bubble would claim it has. The conversation shows the wait as
  `SendLaterPendingCard`: the same pill and the same ×, above the prompt's words in a bubble wearing the card's
  dashed edge. That card is **derived** from the task (`pendingSendLaterTasks()` filters this session's `Once`
  Send Later tasks whose run has not landed **in this conversation** — `sendLaterPromptArrived()` compares the run's
  `sessionId` with the conversation's own id) and never a copy of the prompt, so one route ends it for every way the
  wait ends: the chat's × deletes the task, the Scheduled page's **Delete** deletes it too and the card goes with it,
  and when the moment arrives the targeted run delivers the prompt into this conversation, the task gains its run, and
  the prompt reads there as a normal one. A run that came back from a session that is **not** this conversation, and a
  run that was `skipped` (the app asleep past the catch-up window), leave the card standing: in both cases the words
  never arrived here, and the × is how the reader takes them back. (The run's own record is where the reason is read
  on the Scheduled page.) The card is read
  off `hooks/useScheduledTasks.ts`, which rides the browser's one shared app-events stream, so the open chat pays no
  connection for it and a reload of the conversation still shows the wait.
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
  user stopped by hand (`STOPPED_BY_USER`), skipped slots and ordinary starts are not. `SessionSidebar`'s
  generic "Finished" notification skips scheduled sessions (by relation, or by `isScheduledRunSession()`
  when the list has not caught up yet), or every run would notify twice. A scheduled session the user
  has open still gets the generic notification when its run ends, in addition to this one.
  **A Send Later run's session is not a scheduled-run output**: `run-index.ts` skips a run whose task targets that
  very session, and `hooks/useScheduledTasks.ts` keeps a targeted task's run session out of `scheduledSessionIds`
  (the list pass deletes as well as adds, because a `run_started` event can name the id before the task list loads).
  Marking the reader's own conversation as a run's output files it under the `scheduled` relation and mutes its
  finished-run notification for as long as the tab is open.

## Pitfalls
- **Whichever build owns the shared scheduler lease runs every task.** `scheduled-tasks.json`, the run files and
  `scheduler.lock` live in `~/.pi/agent`, which every checkout's dev server and the desktop app share, so a server
  booted from an older branch fires a task a newer checkout created. That is how a Send Later prompt reached a
  brand-new session: the old runner had no `startTargetSession` and fell back to starting one, marking and naming it
  (`Send later · 12-7-26- 10:24 AM · <conversation> · 12-07 10:24`). Measured in `~/.pi/agent`: the lease owner was
  a `next-server` whose cwd was the main checkout while the task was created by a worktree's server on port 30143.
  The runner now refuses that shape (it fails with the prompt unsent, and the chat's card stays), so an old owner
  costs a visible failure, never a prompt in the wrong chat. To make a Send Later land, the app that owns the lease
  must be a build with the target seam — restart it, or stop the older server.
- Never compare errors from the scheduler with `instanceof` in a route; see the ADR.
- Tests that start runs must finish every session they hold open (`session.finish()`): a run
  keeps a time-limit timer, and a leftover one keeps the test process alive.
- `next dev` appends an agent-rules block to the repository's `AGENTS.md`; do not commit it.
- To try the whole thing without touching real data or a real model, point `PI_CODING_AGENT_DIR`
  at a scratch directory whose `models.json` names a local OpenAI-compatible endpoint.
