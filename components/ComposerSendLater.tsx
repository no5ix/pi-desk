"use client";

/**
 * Send Later: the moment a composer prompt waits for.
 *
 * The `+` hub opens the page (components/ComposerPlusMenu, page "send-later") where
 * the moment is chosen — the same quick rows the page's other lists are, plus a
 * `datetime-local` field for a moment of the reader's own. Once a moment is set, the
 * pill below the hub's row rides above the composer card, on the queue tray's band,
 * and the card wears a dashed edge: the prompt is written, the send is what waits.
 *
 * The moment becomes a `Scheduled task` of the `Once` kind at send time
 * (lib/send-later.ts). Nothing here schedules anything: the pill shows what the
 * composer is about to ask for, and it is a control — pressing it comes back here.
 */

import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";
import { refreshScheduledTasks, removeScheduledTask, upsertScheduledTask } from "@/hooks/useScheduledTasks";
import { takeEscape } from "@/hooks/useKeyboardShortcuts";
import { scheduledApi } from "@/lib/scheduled-tasks/client";
import type { ScheduledTaskView } from "@/lib/scheduled-tasks/types";
import { errorMessage } from "@/lib/errors";
import { splitAttachedFiles } from "@/lib/chat-attachments";
import {
  SEND_LATER_MIN_FUTURE_MS,
  SEND_LATER_PRESETS,
  defaultSendLaterTime,
  formatSendLaterRelative,
  formatSendLaterTime,
  fromSendLaterInputValue,
  sendLaterIsProbableAmPmSlip,
  sendLaterMomentMs,
  sendLaterPresetTime,
  sendLaterTimeIsValid,
  toSendLaterInputValue,
  type SendLaterPresetId,
} from "@/lib/send-later";
import { suppressCalendarOnTimeSegment } from "@/lib/datetime-input";
import { AttachedFileList } from "./AttachedFileList";
import { ClockIcon } from "./ClockIcon";

const PRESET_KEYS: Record<SendLaterPresetId, string> = {
  in15m: "chat.sendLaterIn15m",
  in30m: "chat.sendLaterIn30m",
  in1h: "chat.sendLaterIn1h",
  in3h: "chat.sendLaterIn3h",
  tonight: "chat.sendLaterTonight",
  tomorrow: "chat.sendLaterTomorrow",
  custom: "chat.sendLaterCustom",
};

export interface SendLaterControls {
  /** The armed moment, or null while the composer sends as it always did. */
  at: number | null;
  onChange: (at: number | null) => void;
  locale?: string;
}

/** The moment's own label, in the reader's locale: `12/06/2026, 12:30 PM`. */
export function sendLaterLabel(at: number, locale?: string): string {
  return formatSendLaterTime(at, locale);
}

/** The row of the `+` hub: the moment it stands for, or the words when there is none. */
export function sendLaterValueLabel(at: number | null, locale?: string): string | undefined {
  return at === null ? undefined : formatSendLaterTime(at, locale);
}

/**
 * `Date.now()`, re-read while a moment is armed — the composer's clock for its own pill.
 *
 * A moment is armed once and read many times: the reader picks 13:35, writes for ten minutes,
 * and the pill's label never changed while the moment it names went past. Every question about
 * an armed moment (`is it still in the future?`) has to be asked against a clock that moves, so
 * the composer and the pill answer it from one number. The interval belongs to the composer that
 * wears the pill and runs only while the moment is armed, never to the page owner.
 *
 * The number is compared, never printed, so the first (server) render has no label to mismatch.
 */
export function useSendLaterClock(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const tick = () => setNow(Date.now());
    tick();
    const timer = window.setInterval(tick, 5_000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

/**
 * The `+` › Send Later page: the quick moments as rows, and the reader's own moment as the
 * last row of the same shape. The custom row wears no caption and its field wears no box: the
 * `datetime-local` control IS the row's content, starting at the row's left edge where every
 * other row's name starts, and the row lights up under the pointer exactly as the presets do.
 * The row's two areas split the work: a press on the field edits the moment (its segments, the
 * the platform's calendar) and keeps the page open, and a press on the rest of the row confirms
 * the moment shown and closes the page. Nothing repeats the chosen time back in words — the pill
 * above the composer card is where the armed moment is read — and a moment in the past marks its
 * field and says why, on its own line above the row behind a warning glyph. The note answers an
 * edit: it is never the page's opening line, because the page opens on a moment it chose to be
 * good. The page never clears a moment: the pill's × above the composer card is the one way out
 * of the wait, so no row repeats it here.
 */
export function SendLaterRows({ at, onChange, onClose, locale }: SendLaterControls & { onClose: () => void }) {
  const { t } = useI18n();
  // A page opened with no moment offers the next quarter hour, so pressing a row is
  // never needed to make the send possible, and "past" is impossible by construction.
  // `Date.now()` is not that moment: the field has minute precision, so a page seeded with
  // the current minute is a moment already behind the clock it is checked against, and the
  // refusal was printed under a field the reader had not touched.
  const [draft, setDraft] = useState(() => at ?? defaultSendLaterTime());
  const [field, setField] = useState(() => toSendLaterInputValue(at ?? defaultSendLaterTime()));
  // The note is an answer to a change, not a state of the page: it appears once the reader
  // has moved the field's own moment, and goes away when that moment lies ahead again.
  const [adjusted, setAdjusted] = useState(false);
  useEffect(() => {
    if (at !== null) setField(toSendLaterInputValue(at));
  }, [at]);

  // The page is open while the reader looks at it, so it keeps its own clock: a moment armed
  // at 13:35 read at 14:00 is past, and the field and its note must answer that, not the
  // minute the page was built in.
  const now = useSendLaterClock(true);
  const valid = sendLaterTimeIsValid(draft, now);
  // A refusal is reported for a moment the reader is responsible for: one they just edited,
  // or one already armed when the page opened (it may have gone past on the page's own clock).
  // A page that opens with the moment it chose for the reader says nothing.
  const showPast = !valid && (adjusted || at !== null);
  // The AM/PM trap: the native field follows the browser locale's clock, so at 11:56 typing
  // `11` `57` with the field's AM/PM segment left on PM arms 11:57 PM — twelve hours out, in the
  // reader's own wall-clock numbers, and perfectly valid to the scheduler. The page says the
  // distance out loud before the send, in the reader's own locale, and never refuses it: 11:57 PM
  // tonight is a legitimate moment; the hint only makes the silent twelve-hour jump visible.
  const slip = Number.isFinite(draft) && sendLaterIsProbableAmPmSlip(draft, now);

  const pickPreset = (preset: SendLaterPresetId) => {
    const time = sendLaterPresetTime(preset);
    if (time === null) return;
    setDraft(time);
    setField(toSendLaterInputValue(time));
    onChange(time);
    onClose();
  };

  const applyField = (value: string) => {
    setField(value);
    setAdjusted(true);
    const time = fromSendLaterInputValue(value);
    // A value that names no moment (a cleared field) is no moment in the future either, so
    // the draft goes unreadable and the field answers it instead of keeping the old time.
    setDraft(time ?? Number.NaN);
    if (time === null) return;
    onChange(time);
  };

  // The row's field, so a press that meant to confirm a moment the page cannot send puts the caret
  // where the moment gets fixed instead of leaving the reader with a note and no focus.
  const pickRef = useRef<HTMLInputElement | null>(null);

  /**
   * Confirm the moment the field is showing: arm it and leave the page.
   *
   * This is the press on the row's own area, the part that is not the field. A moment the platform
   * will refuse (the page's clock moved it into the past, or the field is half-typed) arms nothing:
   * the field takes the warning line and the focus, because closing the page on a moment that
   * cannot send would leave a pill whose Send does nothing.
   */
  const confirmPick = () => {
    const time = Number.isFinite(draft) ? draft : fromSendLaterInputValue(field);
    if (time === null || !sendLaterTimeIsValid(time, Date.now())) {
      setAdjusted(true);
      pickRef.current?.focus({ preventScroll: true });
      return;
    }
    setDraft(time);
    setField(toSendLaterInputValue(time));
    onChange(time);
    onClose();
  };

  return (
    <>
      {SEND_LATER_PRESETS.map((preset) => (
        <button
          key={preset}
          type="button"
          role="menuitem"
          className="composer-plus-row"
          data-active={at !== null && at === sendLaterPresetTime(preset) ? "true" : undefined}
          title={sendLaterPresetTime(preset) ? formatSendLaterTime(sendLaterPresetTime(preset)!, locale) : undefined}
          onClick={() => pickPreset(preset)}
        >
          <span className="composer-plus-row-label">{t(PRESET_KEYS[preset])}</span>
          {sendLaterPresetTime(preset) !== null && (
            <span className="composer-plus-row-value">{formatSendLaterTime(sendLaterPresetTime(preset)!, locale)}</span>
          )}
        </button>
      ))}
      {/* The refusal rides its own line above the row, at its right edge, with the glyph that says
       * "look at this": a field painted in warning ink alone left the reader with a coloured value
       * and no sentence saying what is wrong with it. */}
      {showPast && (
        <div className="composer-send-later-field-head composer-send-later-pick-note">
          <span
            id="composer-send-later-past"
            className="composer-send-later-past composer-send-later-field-past"
            role="status"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M10.3 4.1 1.9 18.1a2 2 0 0 0 1.7 3h16.8a2 2 0 0 0 1.7-3L13.7 4.1a2 2 0 0 0-3.4 0Z" />
              <path d="M12 9.5v4" /><path d="M12 17h.01" />
            </svg>
            <span>{t("chat.sendLaterPast")}</span>
          </span>
        </div>
      )}
      {/* The twelve-hour suspect rides the same note line as the past refusal, in neutral ink: the
       * moment is sendable, the page only makes the distance legible before it is. */}
      {slip && (
        <div className="composer-send-later-field-head composer-send-later-pick-note">
          <span className="composer-send-later-slip-note" role="status">
            {t("chat.sendLaterSlip", {
              time: formatSendLaterTime(draft, locale),
              distance: formatSendLaterRelative(draft, now),
            })}
          </span>
        </div>
      )}
      {/* The reader's own moment, a row of the same shape as the presets above it: no caption line,
       * no box around the field. The row is presentation only — the field is the control a screen
       * reader reaches, named by `chat.sendLaterCustom` — and its areas split the work: the field
       * edits, everywhere else confirms. `Enter` is the keyboard's confirm. */}
      <div
        className="composer-plus-row composer-send-later-pick-row"
        role="presentation"
        onClick={(event) => {
          // The field is the row's editor: a press that lands on it — its segments, its calendar
          // glyph — moves the moment and keeps the page open, and the row's own area is the
          // confirm. The split is by press target, not a `stopPropagation` inside the field, so the
          // field's click stays the one shipped handler.
          if (event.target instanceof Node && pickRef.current?.contains(event.target)) return;
          confirmPick();
        }}
      >
        <input
          id="composer-send-later-time"
          ref={pickRef}
          className="composer-send-later-input"
          type="datetime-local"
          value={field}
          aria-label={t("chat.sendLaterCustom")}
          onChange={(event) => applyField(event.target.value)}
          // Pressing the Hour/Minute box is a keystroke, not a request for the month calendar, and
          // with the platform's calendar already open the same press is the way out of it:
          // lib/datetime-input.ts aims that press at the segment it lands on.
          onClick={suppressCalendarOnTimeSegment}
          onKeyDown={(event) => {
            // `Enter` confirms from the keyboard, the way a press on the row's area does. The
            // arrows belong to the field and stay with it (`hooks/useMenuNavigation.ts`).
            if (event.key !== "Enter") return;
            event.preventDefault();
            event.stopPropagation();
            confirmPick();
          }}
          data-invalid={showPast ? "true" : undefined}
          aria-invalid={showPast ? true : undefined}
          aria-describedby={showPast ? "composer-send-later-past" : undefined}
        />
      </div>
    </>
  );
}

/**
 * One icon button on the moment's row: a round target with a glyph and no words (the words are
 * its `title` and `aria-label`). The composer's × and the waiting prompt's send-now, edit and ×
 * are all this one control, so the row's actions are one size and one shape wherever it is drawn.
 */
function SendLaterIconButton({
  onClick,
  label,
  disabled,
  danger = false,
  children,
}: {
  onClick: () => void;
  label: string;
  disabled?: boolean;
  /** The destructive one: the plate carries the danger tint, so the way out of the wait is read by colour. */
  danger?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className={danger
        ? "composer-send-later-action composer-send-later-action--danger"
        : "composer-send-later-action"}
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
    >
      {children}
    </button>
  );
}

/** The × that ends the wait: in the composer it drops the schedule, in the chat it deletes the task. */
function SendLaterClearButton({ onClick, label, disabled }: { onClick: () => void; label: string; disabled?: boolean }) {
  return (
    <SendLaterIconButton onClick={onClick} label={label} disabled={disabled} danger>
      <svg width="8" height="8" viewBox="0 0 8 8" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
        <line x1="1" y1="1" x2="7" y2="7" /><line x1="7" y1="1" x2="1" y2="7" />
      </svg>
    </SendLaterIconButton>
  );
}

/** "Send it now": the up arrow on the waiting prompt's row. */
function SendNowIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M6 10.2V2.2" />
      <path d="M2.6 5.6 6 2.2l3.4 3.4" />
    </svg>
  );
}

/** "Edit this prompt": the pencil that takes the words back to the composer. */
function EditPromptIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8.3 2.4a1.5 1.5 0 0 1 2.1 2.1L4.9 10 2.2 10.8 3 8.1z" />
    </svg>
  );
}

/**
 * The pill above the composer card: the moment, and the way out of it. Pressing the
 * label opens the `+` page again (the moment is a control, not a caption); pressing
 * the × drops the schedule and the card sends as it always did.
 */
export function SendLaterPill({
  at,
  locale,
  onChange,
  onOpen,
  past = false,
}: {
  at: number;
  locale?: string;
  onChange: (at: number | null) => void;
  onOpen: () => void;
  /** The armed moment went past while the prompt was being written. */
  past?: boolean;
}) {
  const { t } = useI18n();
  const label = formatSendLaterTime(at, locale);
  const refusal = t("chat.sendLaterPast");
  return (
    <div className="composer-send-later-row" data-past={past ? "true" : undefined}>
      <button
        type="button"
        className="composer-send-later-pill"
        onClick={onOpen}
        data-past={past ? "true" : undefined}
        title={past
          ? `${label} · ${refusal}`
          : `${label} · ${formatSendLaterRelative(at)} · ${t("chat.sendLaterChange")}`}
        aria-label={`${t("chat.sendLaterAt")} ${label}`}
      >
        <ClockIcon size={12} strokeWidth={1.9} />
        <span className="composer-send-later-pill-time">{label}</span>
        {/* The distance on the pill's face, not only in its tooltip: "in 12 h" is the news the
         * reader needs at a glance, and the one that makes an AM/PM slip impossible to read as a
         * one-minute wait. */}
        {!past && <span className="composer-send-later-pill-relative">{formatSendLaterRelative(at)}</span>}
      </button>
      <SendLaterClearButton onClick={() => onChange(null)} label={t("chat.sendLaterClear")} />
      {/* The pill only marks the moment it wears (warning ink, and the refusal in its tooltip):
       * the words that explain live where the moment is chosen — on the `+` page, above the
       * moment's own row. The disabled Send repeats the reason, so the refusal is never silent. */}
    </div>
  );
}

/**
 * The waiting prompt inside the conversation it belongs to: the same pill the composer's card
 * wears, the row's three icon actions, and the prompt's own words in a bubble wearing the
 * composer card's dashed edge.
 *
 * This is not a second prompt box with its own copy of the text: the card is read off the
 * `Once` task the composer created (`pendingSendLaterTasks`), so every way of ending the
 * wait ends this row. `↑` runs the task now (the prompt arrives in this conversation as a
 * normal one), the pencil moves the words back to the composer with the moment armed, and the ×
 * deletes the task — as does the Scheduled page's Delete; when the moment arrives the run
 * delivers the prompt into this conversation, the task gains its run, and the card is gone.
 */
export function SendLaterPendingCard({
  task,
  locale,
  onEdit,
  onSendNow,
  suppressEntrance = false,
}: {
  task: ScheduledTaskView;
  locale?: string;
  /**
   * The row the create's answer replaces the optimistic Creating card with: that row already
   * showed the pill and the three plates, so this one must NOT fly in again — the plates are
   * already on screen and a second flight is "the buttons show up 1 second later with a
   * different animation". The swap rides in place; only rows that arrive on their own keep
   * the entrance. ChatWindow names the rows (quiet ids); the CSS carries the suppression.
   */
  suppressEntrance?: boolean;
  /**
   * Takes the prompt back into this conversation's composer to be rewritten. Answers whether the
   * box took it, and the task is deleted only after it did, so the words are never left with no
   * composer and no schedule.
   */
  onEdit?: (task: ScheduledTaskView) => boolean;
  /**
   * Owns "↑" for a task this page can send into: a Send Later scheduled by folder on a New
   * Session page (the page opens a conversation, retargets the task at it, runs it) and a row
   * naming this very conversation (the page retires the card at the click and sends the prompt
   * as its own user row, the ordinary send's beats). The prompt then arrives as an ordinary
   * message in a conversation the reader can see, not in an unseen run record. A throw is shown
   * as the row's own error; the prompt stays scheduled.
   */
  onSendNow?: (task: ScheduledTaskView) => Promise<void>;
}) {
  const { t } = useI18n();
  // Which of the row's three actions is running, each on its own: the row is three independent
  // ways to end the wait, so pressing one must not paint the other two. One shared busy flag
  // dimmed all three on every press, and a reader who pressed one arrow saw the whole row react
  // as one control.
  const [busy, setBusy] = useState<{ send: boolean; edit: boolean; cancel: boolean; time: boolean }>({
    send: false,
    edit: false,
    cancel: false,
    time: false,
  });
  const setBusyAction = (action: "send" | "edit" | "cancel" | "time", running: boolean) =>
    setBusy((prev) => (prev[action] === running ? prev : { ...prev, [action]: running }));
  const [error, setError] = useState<string | null>(null);
  const sendInFlightRef = useRef(false);
  const [runAccepted, setRunAccepted] = useState(task.lastRun?.status === "running");
  const actionsLocked = busy.send || runAccepted || task.lastRun?.status === "running";
  const mutationLocked = actionsLocked || busy.edit || busy.cancel || busy.time;
  useEffect(() => {
    setRunAccepted(task.lastRun?.status === "running");
  }, [task.lastRun?.runId, task.lastRun?.status]);
  // The pill is a control on this row as it is in the composer: pressing it opens the moment's own
  // `datetime-local` field, so the reader moves the wait without taking the prompt back out of the
  // conversation. The open field keeps its own clock — a moment read against the minute the row was
  // built in calls a just-picked future "past" (the same rule the `+` page's field follows).
  const fieldId = useId();
  const [picking, setPicking] = useState(false);
  const [field, setField] = useState("");
  const [draft, setDraft] = useState<number>(Number.NaN);
  // The refusal is an answer to a change, never the field's opening line: it appears once the reader
  // has moved the moment, and goes away when that moment lies ahead again.
  const [adjusted, setAdjusted] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const now = useSendLaterClock(picking);
  const at = sendLaterMomentMs(task);
  const canReschedule = at !== null;
  const label = at !== null ? formatSendLaterTime(at, locale) : "";
  // Files a chat attached travel inside the prompt's own text; show them as the chips the
  // delivered prompt will show, not as the markup that carries them.
  const { text, files } = splitAttachedFiles(task.prompt);

  async function cancel() {
    if (sendInFlightRef.current || mutationLocked) return;
    setBusyAction("cancel", true);
    setError(null);
    try {
      await scheduledApi.remove(task.id);
      // The DELETE response is authoritative. Remove the card synchronously instead of
      // waiting for a list read that can be delayed or superseded by an older request.
      removeScheduledTask(task.id);
      void refreshScheduledTasks();
    } catch (caught) {
      // The task is still there, so the card stays: a prompt that will still be sent must
      // never be hidden from the conversation it is coming to.
      setError(t("chat.sendLaterPendingCancelFailed", { error: errorMessage(caught) }));
    } finally {
      setBusyAction("cancel", false);
    }
  }

  /**
   * "Send it now": the task runs at once, so its prompt lands in this conversation as a normal
   * prompt and this row ends with the run (the row is read off the task and its runs). Nothing is
   * copied into the transcript here — the scheduler's run is the prompt arriving, once.
   *
   * The answer is the run record as soon as its session is known, so a run that came back with **no
   * conversation** sent nothing: a target the runner could not open fails in its own record, and the
   * POST is a 202 the client cannot tell from a delivery. Reading only "the request worked" left the
   * reader pressing the arrow on a row that never moved — the report "when I click Send now, nothing
   * happens". The run's own sentence is shown here, and the row stays: the prompt is still waiting.
   */
  async function sendNow() {
    if (sendInFlightRef.current || mutationLocked) return;
    sendInFlightRef.current = true;
    setBusyAction("send", true);
    setError(null);
    try {
      if (onSendNow) {
        // The page opens the conversation first (a folder-targeted row has none yet); the run
        // then prompts that conversation exactly as a targeted row's run does.
        await onSendNow(task);
        return;
      }
      const { run } = await scheduledApi.run(task.id);
      setRunAccepted(run.status === "running");
      await refreshScheduledTasks();
      const settled = run.status !== "running";
      if (!run.sessionId && settled) {
        setError(t("chat.sendLaterPendingSendNowFailed", {
          error: run.error ?? t("chat.sendLaterPendingSendNowNoSession"),
        }));
      }
    } catch (caught) {
      setError(t("chat.sendLaterPendingSendNowFailed", { error: errorMessage(caught) }));
    } finally {
      sendInFlightRef.current = false;
      setBusyAction("send", false);
    }
  }

  /**
   * "Edit": the words, pictures and attached files go back to the composer with the moment armed
   * above the card, and the task goes away with them. The move happens first: a prompt whose task
   * was deleted before the box took it has no home at all.
   *
   * The row folds on the click's own frame — the steering tray's "Recall to input" is the
   * reference, whose rows close the frame the queue clears. Waiting for the DELETE to answer
   * before retiring the row (the old shape) leaves the card sitting disabled for a whole round
   * trip — a phone over the relay, seconds — and only then starts the 220 ms fold on a curve the
   * gesture has long left behind: the reported lag of the pencil. `removeScheduledTask` bumps
   * the store's read generation, so no list read in flight mid-fold resurrects the card.
   */
  function edit() {
    if (!onEdit || sendInFlightRef.current || mutationLocked) return;
    setError(null);
    if (!onEdit(task)) {
      setError(t("chat.sendLaterPendingEditFailed"));
      return;
    }
    // The prompt is already home in the composer; retire its scheduled copy here, on this frame,
    // and let the DELETE land in the background.
    removeScheduledTask(task.id);
    scheduledApi.remove(task.id).then(
      () => void refreshScheduledTasks(),
      () => {
        // The server kept the task, so the row must come back. A prompt living both in the
        // composer and on the schedule would go twice, and the returned dashed row — the only
        // surface that names a schedule — is the notice the reader needs before they press Send.
        void refreshScheduledTasks();
      },
    );
  }

  /**
   * Move the wait. The field's moment is written straight to the task, because the row is read off
   * the task: a moment kept in this box alone would show a time the scheduler does not honour.
   * Writes are serialised and the newest one always lands last — a `datetime-local` field commits a
   * whole value per edit, and two PATCHes in flight would otherwise end on whichever the server
   * heard last, which is not the moment the reader left in the field.
   */
  const savingRef = useRef(false);
  const queuedRef = useRef<number | null>(null);

  async function saveTime(atMs: number) {
    if (sendInFlightRef.current || actionsLocked || busy.edit || busy.cancel) return;
    queuedRef.current = atMs;
    if (savingRef.current) return;
    savingRef.current = true;
    setBusyAction("time", true);
    setError(null);
    try {
      while (queuedRef.current !== null) {
        const next = queuedRef.current;
        queuedRef.current = null;
        const updated = await scheduledApi.update(task.id, { schedule: { kind: "once", at: new Date(next).toISOString() } });
        // Publish the server's accepted schedule, not the field's unconfirmed local draft.
        upsertScheduledTask(updated.task);
      }
      await refreshScheduledTasks();
    } catch (caught) {
      // The task keeps its old moment, so the row keeps showing it: a prompt that will still be sent
      // at the time the reader did NOT choose must say so, not look rescheduled.
      queuedRef.current = null;
      setError(t("chat.sendLaterPendingTimeFailed", { error: errorMessage(caught) }));
    } finally {
      savingRef.current = false;
      setBusyAction("time", false);
    }
  }

  /** The pill opens the field on the moment it wears, and closes it; opening moves focus into it. */
  function togglePicker() {
    if (!canReschedule || sendInFlightRef.current || actionsLocked || busy.edit || busy.cancel) return;
    if (picking) {
      setPicking(false);
      return;
    }
    setField(toSendLaterInputValue(at!));
    setDraft(at!);
    setAdjusted(false);
    setError(null);
    setPicking(true);
  }

  useEffect(() => {
    if (picking) inputRef.current?.focus();
  }, [picking]);

  function applyField(value: string) {
    setField(value);
    setAdjusted(true);
    const time = fromSendLaterInputValue(value);
    setDraft(time ?? Number.NaN);
    // A field with an empty segment names no moment, and a moment already behind the clock is
    // refused in words: the scheduler runs a past `once` at once, the opposite of the pill's promise.
    if (time === null || !sendLaterTimeIsValid(time, now)) return;
    void saveTime(time);
  }

  const showPast = picking && adjusted && !sendLaterTimeIsValid(draft, now);

  return (
    <div
      className="send-later-pending"
      role="group"
      aria-label={label
        ? t("chat.sendLaterPendingLabel", { time: label })
        : t("chat.sendLaterPendingLabelNoTime")}
    >
      <div
        className={suppressEntrance
          ? "composer-send-later-row send-later-pending-row send-later-pending-row--quiet"
          : "composer-send-later-row send-later-pending-row"}
        data-picking={picking ? "true" : undefined}
      >
        {canReschedule ? (
          <button
            type="button"
            className="composer-send-later-pill send-later-pending-pill"
            onClick={togglePicker}
            disabled={actionsLocked || busy.edit || busy.cancel}
            aria-expanded={picking}
            title={`${label} · ${formatSendLaterRelative(at!)} · ${t("chat.sendLaterChange")}`}
            aria-label={`${t("chat.sendLaterAt")} ${label}`}
          >
            <ClockIcon size={12} strokeWidth={1.9} />
            <span className="composer-send-later-pill-time">{label}</span>
            <span className="composer-send-later-pill-relative">{formatSendLaterRelative(at!)}</span>
          </button>
        ) : (
          // A task with no moment (a `manual` one, which the composer never makes) has nothing to
          // move, so its pill stays the readout it always was.
          <span className="composer-send-later-pill send-later-pending-pill" title={label}>
            <ClockIcon size={12} strokeWidth={1.9} />
            <span className="composer-send-later-pill-time">{label}</span>
          </span>
        )}
        <SendLaterIconButton
          onClick={() => void sendNow()}
          label={t("chat.sendLaterPendingSendNow")}
          disabled={mutationLocked}
        >
          <SendNowIcon />
        </SendLaterIconButton>
        {onEdit && (
          <SendLaterIconButton
            onClick={() => void edit()}
            label={t("chat.sendLaterPendingEdit")}
            disabled={mutationLocked}
          >
            <EditPromptIcon />
          </SendLaterIconButton>
        )}
        <SendLaterClearButton
          onClick={() => void cancel()}
          label={t("chat.sendLaterPendingCancel")}
          disabled={mutationLocked}
        />
      </div>
      {picking && canReschedule && (
        // The moment's own field, opened by the pill: the same `datetime-local` control the `+`
        // page's moment row is, boxed here (this is a field the reader opens under a row, not a row
        // of a menu) with the refusal riding the field's own head line. It writes
        // as it is typed, so the pill's label and the bubble's time move with it.
        <div className="composer-send-later-field send-later-pending-field">
          <div className="composer-send-later-field-head">
            <label className="composer-send-later-field-label" htmlFor={fieldId}>
              {t("chat.sendLaterChange")}
            </label>
            {showPast && (
              <span
                id={`${fieldId}-past`}
                className="composer-send-later-past composer-send-later-field-past"
                role="status"
              >
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M10.3 4.1 1.9 18.1a2 2 0 0 0 1.7 3h16.8a2 2 0 0 0 1.7-3L13.7 4.1a2 2 0 0 0-3.4 0Z" />
                  <path d="M12 9.5v4" /><path d="M12 17h.01" />
                </svg>
                <span>{t("chat.sendLaterPast")}</span>
              </span>
            )}
          </div>
          <input
            id={fieldId}
            ref={inputRef}
            className="composer-send-later-input"
            type="datetime-local"
            value={field}
            disabled={actionsLocked}
            // The platform refuses the moment the app will refuse: `min` is the earliest instant
            // the scheduler still treats as a future one, so a past value never leaves the field.
            min={toSendLaterInputValue(now + SEND_LATER_MIN_FUTURE_MS)}
            onChange={(event) => applyField(event.target.value)}
            // Pressing the Hour/Minute box is a keystroke, not a request for the month calendar.
            onClick={suppressCalendarOnTimeSegment}
            onKeyDown={(event) => {
              // Escape closes the field, and it is this field's key: `takeEscape` marks the event
              // handled so the app's global Esc does not also stop a running agent behind it.
              if (event.key === "Escape") {
                takeEscape(event);
                event.stopPropagation();
                setPicking(false);
              }
            }}
            data-invalid={showPast ? "true" : undefined}
            aria-invalid={showPast ? true : undefined}
            aria-describedby={showPast ? `${fieldId}-past` : undefined}
          />
          {/* The same twelve-hour suspect the `+` page speaks: this field writes the task as it is
           * typed, so the distance is said the moment the AM/PM segment moves the wait by half a
           * day. A sentence, never a refusal. */}
          {Number.isFinite(draft) && sendLaterIsProbableAmPmSlip(draft, now) && (
            <span className="composer-send-later-slip-note" role="status">
              {t("chat.sendLaterSlip", {
                time: formatSendLaterTime(draft, locale),
                distance: formatSendLaterRelative(draft, now),
              })}
            </span>
          )}
        </div>
      )}
      <div className="send-later-pending-bubble">
        {task.images?.length ? (
          <div className="send-later-pending-images">
            {task.images.map((image, index) => (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                key={index}
                className="send-later-pending-image"
                src={`data:${image.mimeType};base64,${image.data}`}
                alt=""
              />
            ))}
          </div>
        ) : null}
        {files.length > 0 && <AttachedFileList files={files} />}
        {text ? <span className="send-later-pending-text">{text}</span> : null}
      </div>
      {error && <p className="send-later-pending-error" role="alert">{error}</p>}
    </div>
  );
}

/**
 * The waiting row for a Send Later prompt that is on its way to the scheduler: the
 * composer has cleared and folded, the prompt is animating into THIS row, and the create
 * response replaces the row with the real `SendLaterPendingCard` in the same slot. The row
 * shows the task's FULL shape from the first beat — the pill and the three round plates —
 * with the plates disabled (there is no task to send now, edit, cancel, or reschedule yet).
 * The create in flight is marked by that shape alone: the dot that used to breathe on the
 * pill after "in 1 h" read as a stray bullet and is gone, by the reader's word.
 * The old row carried the
 * pill alone, so the buttons appeared only when the response landed, about a second after
 * the click and on a second flight; the reader's ask is that the message, the time and the
 * buttons show up at the same time, on one animation. The swap keeps that shape (the real
 * card suppresses its own entrance for the swap, ChatWindow's quiet ids), and the plates
 * wear their FINAL ink from the first beat (app/native-theme.css keeps the Creating card's
 * disabled plates at full colour): the disable is behavioural only, so no shallow-to-deep
 * colour change arrives with the response — the swap changes nothing you can see.
 */
export function SendLaterCreatingCard({ prompt, images, atMs, locale }: {
  prompt: string;
  images: { data: string; mimeType: string }[];
  atMs: number;
  locale?: string;
}) {
  const { t } = useI18n();
  const label = formatSendLaterTime(atMs, locale);
  return (
    <div
      className="send-later-pending send-later-pending-creating"
      role="group"
      aria-label={t("chat.sendLaterPendingLabel", { time: label })}
    >
      <div className="composer-send-later-row send-later-pending-row">
        <span className="composer-send-later-pill send-later-pending-pill" title={label}>
          <ClockIcon size={12} strokeWidth={1.9} />
          <span className="composer-send-later-pill-time">{label}</span>
          <span className="composer-send-later-pill-relative">{formatSendLaterRelative(atMs)}</span>
        </span>
        {/* The task's shape from the first beat: the same three plates the real card wears,
            disabled — the task has no id yet, so no press can reach it. They appear WITH the
            pill and the time, in the row's one entrance, and the swap only lifts the disable. */}
        <SendLaterIconButton
          onClick={() => {}}
          label={t("chat.sendLaterPendingSendNow")}
          disabled
        >
          <SendNowIcon />
        </SendLaterIconButton>
        <SendLaterIconButton
          onClick={() => {}}
          label={t("chat.sendLaterPendingEdit")}
          disabled
        >
          <EditPromptIcon />
        </SendLaterIconButton>
        <SendLaterClearButton
          onClick={() => {}}
          label={t("chat.sendLaterPendingCancel")}
          disabled
        />
      </div>
      <div className="send-later-pending-bubble">
        {images.length > 0 ? (
          <div className="send-later-pending-images">
            {images.map((image, index) => (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                key={index}
                className="send-later-pending-image"
                src={`data:${image.mimeType};base64,${image.data}`}
                alt=""
              />
            ))}
          </div>
        ) : null}
        {prompt ? <span className="send-later-pending-text">{prompt}</span> : null}
      </div>
    </div>
  );
}

/**
 * The dock's waiting rows, each on its own close: a row that leaves the list keeps its
 * closing ghost mounted **in the slot it held**, for the length of the fold.
 *
 * The report: with several `Send Later` prompts waiting, only the bottom row closed
 * properly. Clicking the pencil or the × on a row above it made that row vanish in one
 * frame and shoved every row below it up the screen — the other rows moved for a click
 * they never made. React unmounts a task's row the frame its id leaves `pendingSendLater`,
 * and a grid track with no content has no height to animate (`1fr` of an empty box is
 * zero), so the row's space collapsed in one frame. `seenRef` remembers the element each
 * row rendered (a ReactElement snapshot — the same trick as `components/ComposerPrepareRow.tsx`)
 * and `leaving` keeps a removed row mounted in its old slot: the clip's track travels
 * 1fr → 0fr (app/native-theme.css `chat-send-later-dock-row-clip`), the pill, the bubble
 * and the meeting with the neighbour fold together, and the rows above and below slide to
 * their places on the same curve. The click's row is the only row that changes.
 */
const SEND_LATER_ROW_LEAVE_MS = 240;

export function SendLaterDock({ tasks, renderTask }: {
  tasks: ScheduledTaskView[];
  /** Renders one row's card. Called during render, and the element is remembered for the
   *  row's close: the ghost carries the words the row showed when it left, frozen. */
  renderTask: (task: ScheduledTaskView) => ReactNode;
}) {
  const seenRef = useRef(new Map<string, ReactNode>());
  const prevTasksRef = useRef<ScheduledTaskView[]>([]);
  const [leaving, setLeaving] = useState<{ id: string; index: number }[]>([]);
  const leaveTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  const rows: { key: string; closing: boolean; node: ReactNode; index: number }[] =
    tasks.map((task, index) => {
      const node = renderTask(task);
      seenRef.current.set(task.id, node);
      return { key: task.id, closing: false, node, index };
    });
  for (const ghost of [...leaving].sort((a, b) => a.index - b.index)) {
    const node = seenRef.current.get(ghost.id);
    if (!node) continue;
    // The ghost lands in the slot it held when it left. A ghost appended at the tail would
    // shove the rows below the leaving one up in one frame — the jump this component exists
    // to remove; spliced into place, those rows close the gap on the fold's own curve.
    rows.splice(Math.min(ghost.index, rows.length), 0, {
      key: `leaving-${ghost.id}`, closing: true, node, index: ghost.index,
    });
  }

  useLayoutEffect(() => {
    const prev = prevTasksRef.current;
    prevTasksRef.current = tasks;
    const present = new Set(tasks.map((task) => task.id));
    const gone = prev.filter((task) => !present.has(task.id));
    const timers = leaveTimersRef.current;
    setLeaving((current) => {
      // An id that came back (a refresh that restored a task whose DELETE lost a race) is
      // open again: its ghost and its unmount timer go away.
      const kept = current.filter((ghost) => present.has(ghost.id));
      for (const ghost of current) {
        if (present.has(ghost.id)) continue;
        const timer = timers.get(ghost.id);
        if (timer) {
          clearTimeout(timer);
          timers.delete(ghost.id);
        }
        seenRef.current.delete(ghost.id);
      }
      const added = gone
        .filter((task) => !kept.some((ghost) => ghost.id === task.id))
        .map((task) => ({ id: task.id, index: prev.findIndex((row) => row.id === task.id) }));
      for (const ghost of added) {
        // A timer, not `animationend`: under `prefers-reduced-motion: reduce` the CSS
        // switches the fold off, so an event-driven unmount would never arrive.
        timers.set(ghost.id, setTimeout(() => {
          timers.delete(ghost.id);
          seenRef.current.delete(ghost.id);
          setLeaving((now) => now.filter((row) => row.id !== ghost.id));
        }, SEND_LATER_ROW_LEAVE_MS));
      }
      if (added.length === 0 && kept.length === current.length) return current;
      return [...kept, ...added];
    });
  }, [tasks]);

  useEffect(() => () => {
    for (const timer of leaveTimersRef.current.values()) clearTimeout(timer);
    leaveTimersRef.current.clear();
  }, []);

  return (
    <>
      {rows.map((row) => (
        <div
          key={row.key}
          className={`chat-send-later-dock-row-clip${row.closing ? " is-closing" : ""}`}
          aria-hidden={row.closing || undefined}
        >
          <div className="chat-send-later-dock-row">
            {row.node}
          </div>
        </div>
      ))}
    </>
  );
}
