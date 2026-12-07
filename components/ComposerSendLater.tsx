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

import { useEffect, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { refreshScheduledTasks } from "@/hooks/useScheduledTasks";
import { scheduledApi } from "@/lib/scheduled-tasks/client";
import type { ScheduledTaskView } from "@/lib/scheduled-tasks/types";
import { errorMessage } from "@/lib/errors";
import { splitAttachedFiles } from "@/lib/chat-attachments";
import {
  SEND_LATER_PRESETS,
  defaultSendLaterTime,
  formatSendLaterRelative,
  formatSendLaterTime,
  fromSendLaterInputValue,
  sendLaterMomentMs,
  sendLaterPresetTime,
  sendLaterTimeIsValid,
  toSendLaterInputValue,
  type SendLaterPresetId,
} from "@/lib/send-later";
import { AttachedFileList } from "./AttachedFileList";
import { ClockIcon } from "./ClockIcon";

const PRESET_KEYS: Record<SendLaterPresetId, string> = {
  in15m: "chat.sendLaterIn15m",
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
 * The `+` › Send Later page: the quick moments as rows, plus a `datetime-local` field
 * for a moment of the reader's own. A row arms the moment and closes the page; the field
 * arms it as it is typed. Nothing repeats the chosen time back in words — the pill above
 * the composer card is where the armed moment is read — and a moment in the past marks its
 * own field and says why, in words riding the field's own `PICK A TIME` line behind a
 * warning glyph, at the line's right edge. The note answers an edit: it is never the page's
 * opening line, because the page opens on a moment it chose to be good. The page never
 * clears a moment: the pill's × above the composer card is the one way out of the wait, so
 * no row repeats it here.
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
      <div className="composer-send-later-field">
        <div className="composer-send-later-field-head">
          <label className="composer-send-later-field-label" htmlFor="composer-send-later-time">
            {t("chat.sendLaterCustom")}
          </label>
          {/* The line's right edge, level with the words it explains, with the glyph that says
           * "look at this": the field alone in warning ink left the reader with a coloured box and
           * no sentence saying what is wrong with it. */}
          {showPast && (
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
          )}
        </div>
        <input
          id="composer-send-later-time"
          className="composer-send-later-input"
          type="datetime-local"
          value={field}
          onChange={(event) => applyField(event.target.value)}
          data-invalid={showPast ? "true" : undefined}
          aria-invalid={showPast ? true : undefined}
          aria-describedby={showPast ? "composer-send-later-past" : undefined}
        />
      </div>
    </>
  );
}

/** The × that ends the wait: in the composer it drops the schedule, in the chat it deletes the task. */
function SendLaterClearButton({ onClick, label, disabled }: { onClick: () => void; label: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      className="composer-send-later-clear"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
    >
      <svg width="8" height="8" viewBox="0 0 8 8" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
        <line x1="1" y1="1" x2="7" y2="7" /><line x1="7" y1="1" x2="1" y2="7" />
      </svg>
    </button>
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
      </button>
      <SendLaterClearButton onClick={() => onChange(null)} label={t("chat.sendLaterClear")} />
      {/* The pill only marks the moment it wears (warning ink, and the refusal in its tooltip):
       * the words that explain live on the `+` page, beside its `PICK A TIME` label, where the
       * moment is chosen. The disabled Send repeats the reason, so the refusal is never silent. */}
    </div>
  );
}

/**
 * The waiting prompt inside the conversation it belongs to: the same pill and the same ×,
 * above a bubble wearing the composer card's dashed edge and carrying the prompt's own
 * words.
 *
 * This is not a second prompt box with its own copy of the text: the card is read off the
 * `Once` task the composer created (`pendingSendLaterTasks`), so every way of ending the
 * wait ends this row. The × here deletes the task, and so does the Scheduled page's
 * Delete; when the moment arrives the run delivers the prompt into this conversation, the
 * task gains its run, and the card is gone — the prompt reads there as a normal one.
 */
export function SendLaterPendingCard({ task, locale }: { task: ScheduledTaskView; locale?: string }) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const at = sendLaterMomentMs(task);
  const label = at !== null ? formatSendLaterTime(at, locale) : "";
  // Files a chat attached travel inside the prompt's own text; show them as the chips the
  // delivered prompt will show, not as the markup that carries them.
  const { text, files } = splitAttachedFiles(task.prompt);

  async function cancel() {
    setBusy(true);
    setError(null);
    try {
      await scheduledApi.remove(task.id);
      await refreshScheduledTasks();
    } catch (caught) {
      // The task is still there, so the card stays: a prompt that will still be sent must
      // never be hidden from the conversation it is coming to.
      setError(t("chat.sendLaterPendingCancelFailed", { error: errorMessage(caught) }));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="send-later-pending"
      role="group"
      aria-label={label
        ? t("chat.sendLaterPendingLabel", { time: label })
        : t("chat.sendLaterPendingLabelNoTime")}
    >
      <div className="composer-send-later-row send-later-pending-row">
        <span
          className="composer-send-later-pill send-later-pending-pill"
          title={at !== null ? `${label} · ${formatSendLaterRelative(at)}` : label}
        >
          <ClockIcon size={12} strokeWidth={1.9} />
          <span className="composer-send-later-pill-time">{label}</span>
        </span>
        <SendLaterClearButton
          onClick={() => void cancel()}
          label={t("chat.sendLaterPendingCancel")}
          disabled={busy}
        />
      </div>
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
