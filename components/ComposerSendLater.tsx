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
import {
  SEND_LATER_PRESETS,
  formatSendLaterRelative,
  formatSendLaterTime,
  fromSendLaterInputValue,
  sendLaterPresetTime,
  sendLaterTimeIsValid,
  toSendLaterInputValue,
  type SendLaterPresetId,
} from "@/lib/send-later";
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
 * The `+` › Send Later page. Quick moments are rows; the field is the reader's own
 * moment, and it is checked by the same rule the send will apply.
 */
export function SendLaterRows({ at, onChange, onClose, locale }: SendLaterControls & { onClose: () => void }) {
  const { t } = useI18n();
  // A page opened with no moment offers the next quarter hour, so pressing a row is
  // never needed to make the send possible, and "past" is impossible by construction.
  const [draft, setDraft] = useState(() => at ?? Date.now());
  const [field, setField] = useState(() => toSendLaterInputValue(at ?? Date.now()));
  useEffect(() => {
    if (at !== null) setField(toSendLaterInputValue(at));
  }, [at]);

  const valid = sendLaterTimeIsValid(draft);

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
    const time = fromSendLaterInputValue(value);
    if (time === null) return;
    setDraft(time);
    onChange(time);
  };

  return (
    <>
      <div className="composer-menu-heading">{t("chat.sendLaterAt")}</div>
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
        <label className="composer-send-later-field-label" htmlFor="composer-send-later-time">
          {t("chat.sendLaterCustom")}
        </label>
        <input
          id="composer-send-later-time"
          className="composer-send-later-input"
          type="datetime-local"
          value={field}
          onChange={(event) => applyField(event.target.value)}
        />
      </div>
      {!valid && <div className="composer-send-later-notice" role="note">{t("chat.sendLaterPast")}</div>}
      <div className="composer-send-later-actions">
        <button
          type="button"
          role="menuitem"
          className="composer-plus-row"
          data-active="true"
          disabled={!valid}
          onClick={() => { onClose(); }}
        >
          <span className="composer-plus-row-icon" aria-hidden="true"><ClockIcon size={14} /></span>
          <span className="composer-plus-row-label">{t("chat.sendLaterConfirm")}</span>
          <span className="composer-plus-row-value">{formatSendLaterTime(draft, locale)}</span>
        </button>
        {at !== null && (
          <button
            type="button"
            role="menuitem"
            className="composer-plus-row"
            data-danger="true"
            onClick={() => { onChange(null); onClose(); }}
          >
            <span className="composer-plus-row-label">{t("chat.sendLaterClear")}</span>
          </button>
        )}
      </div>
    </>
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
}: {
  at: number;
  locale?: string;
  onChange: (at: number | null) => void;
  onOpen: () => void;
}) {
  const { t } = useI18n();
  const label = formatSendLaterTime(at, locale);
  return (
    <div className="composer-send-later-row">
      <button
        type="button"
        className="composer-send-later-pill"
        onClick={onOpen}
        title={`${label} · ${formatSendLaterRelative(at)} · ${t("chat.sendLaterChange")}`}
        aria-label={`${t("chat.sendLaterAt")} ${label}`}
      >
        <ClockIcon size={12} strokeWidth={1.9} />
        <span className="composer-send-later-pill-time">{label}</span>
      </button>
      <button
        type="button"
        className="composer-send-later-clear"
        onClick={() => onChange(null)}
        aria-label={t("chat.sendLaterClear")}
        title={t("chat.sendLaterClear")}
      >
        <svg width="8" height="8" viewBox="0 0 8 8" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
          <line x1="1" y1="1" x2="7" y2="7" /><line x1="7" y1="1" x2="1" y2="7" />
        </svg>
      </button>
    </div>
  );
}
