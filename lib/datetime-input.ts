import type { MouseEvent } from "react";

/**
 * A `datetime-local` field is one native control with two jobs in it: the **date** half opens
 * the platform's month calendar (Chromium opens it from a click anywhere in the field, not only
 * from its calendar glyph), and the **time** half is typed. A reader who presses the Hour box to
 * type a number therefore got a calendar they never asked for.
 *
 * The shadow tree that would name the segments is **closed** (`input.shadowRoot` is null in
 * Chromium), so the segments are not DOM nodes and a press cannot be attributed to one by
 * structure. The field's own rendered text can be measured, and it says where the date stops and
 * the time begins: measure the locale template in the field's own font, take the width of
 * `date + separator`, and that is the boundary.
 *
 * A press past the boundary is refused its default action and nothing more — the caret and the
 * typing are `mousedown`'s work and survive. A press on the date half, on the field's calendar
 * glyph, or in the empty space past the field's text is refused the native open **and** answered
 * with `showPicker()`, so the calendar is opened by the app's own call on a deliberate press
 * instead of by a browser default that cannot be aimed. Where `showPicker` does not exist, the
 * click is left completely alone and the platform behaves as it always did.
 */

/** Where Chromium paints the field's calendar glyph: the right edge inside the border box. */
export const CALENDAR_INDICATOR_ZONE = 26;

/** A press this far past the measured separator is the time, absorbing the measure's rounding. */
export const SEPARATOR_SLACK = 4;

export type FieldPress = "date" | "time" | "indicator";

export interface FieldGeometry {
  /** The press's x, in viewport coordinates. */
  x: number;
  /** The field's border box, so the calendar glyph's zone is found without the shadow tree. */
  fieldLeft: number;
  fieldRight: number;
  /** Where the field's content box starts and ends (the text lives inside this). */
  contentLeft: number;
  contentRight: number;
  /** The measured width of the field's rendered text, or null when it could not be measured. */
  textWidth: number | null;
  /** The measured x of the boundary between the date and the time, or null when unmeasurable. */
  separatorX: number | null;
  rtl?: boolean;
  indicatorZone?: number;
}

/**
 * Which half of the field did this press belong to? Pure arithmetic on measured numbers, so the
 * rule is checkable without a browser: the calendar glyph's zone, then the space outside the
 * field's rendered text, then the measured separator (a measured text width, and the fraction of
 * it the date occupies, is used when the separator itself could not be located). A mirrored field
 * mirrors all three: its text starts at the content box's right edge.
 */
export function classifyPress(press: FieldGeometry): FieldPress {
  const width = press.fieldRight - press.fieldLeft;
  if (width <= 0) return "time";
  const zone = Math.min(press.indicatorZone ?? CALENDAR_INDICATOR_ZONE, width / 3);
  if (press.rtl ? press.x <= press.fieldLeft + zone : press.x >= press.fieldRight - zone) return "indicator";
  const textWidth = press.textWidth;
  if (textWidth != null && textWidth > 0) {
    // The text's own span, laid out from the edge the field writes from.
    const high = press.rtl ? press.contentRight : press.contentLeft + textWidth;
    const low = press.rtl ? press.contentRight - textWidth : press.contentLeft;
    // Outside the field's text is the field's affordance (its glyph, the empty plate beside it):
    // a press there never meant to type a number, and swallowing it is the report "even if I
    // click it, nothing happens".
    if (press.x < low || press.x > high) return "indicator";
    const boundary = press.separatorX != null
      ? press.separatorX + SEPARATOR_SLACK
      : press.rtl ? high - textWidth * 0.48 : low + textWidth * 0.52;
    return press.rtl ? (press.x > boundary ? "date" : "time") : (press.x < boundary ? "date" : "time");
  }
  const boundary = press.fieldLeft + width / 2;
  return press.rtl ? (press.x > boundary ? "date" : "time") : (press.x < boundary ? "date" : "time");
}

const REFERENCE_MOMENT = "2026-12-07T12:30:00";

/** The field's rendered text, in the browser's own locale template, for the value it holds. */
function fieldTemplate(input: HTMLInputElement): { text: string; dateText: string; timeText: string } | null {
  const moment = input.value ? new Date(input.value) : new Date(REFERENCE_MOMENT);
  if (Number.isNaN(moment.getTime())) return null;
  const locale = typeof navigator !== "undefined" ? navigator.language : undefined;
  try {
    const both = new Intl.DateTimeFormat(locale, { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).format(moment);
    const dateText = new Intl.DateTimeFormat(locale, { year: "numeric", month: "2-digit", day: "2-digit" }).format(moment);
    const timeText = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }).format(moment);
    return { text: both, dateText, timeText };
  } catch {
    return null;
  }
}

/**
 * Measure the field: where its text starts, how wide it is, and where the date stops. The
 * measurement is the field's own font on a canvas, so it follows the app's typography and the
 * browser's locale template (mirrored in RTL) without touching a closed shadow tree.
 */
export function measureField(input: HTMLInputElement): Omit<FieldGeometry, "x" | "fieldLeft" | "fieldRight"> | null {
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") return null;
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const style = getComputedStyle(input);
  ctx.font = style.font;
  if (typeof (ctx as CanvasRenderingContext2D & { letterSpacing?: string }).letterSpacing === "string") {
    (ctx as CanvasRenderingContext2D & { letterSpacing?: string }).letterSpacing = style.letterSpacing;
  }
  const template = fieldTemplate(input);
  if (!template) return null;
  const box = input.getBoundingClientRect();
  const paddingLeft = Number.parseFloat(style.paddingLeft);
  const paddingRight = Number.parseFloat(style.paddingRight);
  const contentLeft = box.left + (Number.isFinite(paddingLeft) ? paddingLeft : 0) + 1;
  const contentRight = box.right - (Number.isFinite(paddingRight) ? paddingRight : 0) - 1;
  const rtl = style.direction === "rtl";
  const textWidth = ctx.measureText(template.text).width;
  const at = template.text.indexOf(template.dateText);
  const after = at >= 0 ? template.text.indexOf(template.timeText, at + template.dateText.length) : -1;
  const separator = after >= 0 ? template.text.slice(at + template.dateText.length, after) : "";
  const dateWidth = at >= 0 && after >= 0 ? ctx.measureText(`${template.dateText}${separator}`).width : null;
  // A mirrored field writes from the content box's right edge, so the boundary is measured from
  // the same edge the text starts at.
  const separatorX = dateWidth == null ? null : (rtl ? contentRight - dateWidth : contentLeft + dateWidth);
  return { contentLeft, contentRight, textWidth, separatorX, rtl };
}

function openCalendar(input: HTMLInputElement): void {
  try {
    input.showPicker();
    watchForDismissal(input);
  } catch {
    // The browser refused (no user activation, or a page that hides the control). The press is
    // already over: the field keeps the value and the caret, which is what the reader has.
  }
}

/** The fields whose picker this code opened, to the one call that stops watching that picker. */
const openPickers = new WeakMap<HTMLInputElement, () => void>();

/** The platform's own ways out of its picker: focus gone, dismissed, a value chosen. */
const PICKER_DISMISS_EVENTS = ["blur", "cancel", "change", "input"] as const;

/**
 * Is this field's platform picker one this code opened and has not seen dismissed?
 *
 * `showPicker()` is the whole picker API: there is no `hidePicker()` and no state to read, so an
 * open picker is not measured — it is remembered at the call that opened it and forgotten at the
 * first of the platform's own closings (the field blurs, Escape is pressed, the `cancel` event
 * says the widget was dismissed, a value lands). The question is only ever asked at a press
 * inside the field, which is where the answer changes what the press should do.
 */
export function pickerIsOpen(input: HTMLInputElement): boolean {
  return openPickers.has(input);
}

/** Remember that this field's picker is open, until the platform says it is not. */
function watchForDismissal(input: HTMLInputElement): void {
  if (openPickers.has(input)) return;
  const stop = () => {
    for (const type of PICKER_DISMISS_EVENTS) input.removeEventListener(type, dismiss);
    input.removeEventListener("keydown", dismiss);
  };
  function dismiss(event: Event): void {
    // A key that is not Escape leaves the widget alone: typing in a segment is not a closing.
    if (event.type === "keydown" && (event as KeyboardEvent).key !== "Escape") return;
    openPickers.delete(input);
    stop();
  }
  openPickers.set(input, stop);
  for (const type of PICKER_DISMISS_EVENTS) input.addEventListener(type, dismiss);
  input.addEventListener("keydown", dismiss);
}

/**
 * The `onClick` of a `datetime-local` input (`components/ComposerSendLater.tsx`,
 * `components/scheduled/ScheduledTaskEditor.tsx`). Returns what the press was classified as, so
 * a check can see the decision; `null` means the click was left to the platform.
 */
export function suppressCalendarOnTimeSegment(event: MouseEvent<HTMLInputElement>): FieldPress | null {
  if (event.defaultPrevented) return null;
  const input = event.currentTarget;
  if (input.type !== "datetime-local") return null;
  const canOpenPicker = typeof input.showPicker === "function";

  // Keyboard activation has no pointer coordinates to classify. Prefer the explicit API where
  // available; otherwise leave the native keyboard behavior untouched.
  if (event.detail === 0) {
    if (!canOpenPicker) return null;
    event.preventDefault();
    openCalendar(input);
    return "indicator";
  }

  const measured = measureField(input);
  if (!measured) return null;
  const box = input.getBoundingClientRect();
  const press = classifyPress({ x: event.clientX, fieldLeft: box.left, fieldRight: box.right, ...measured });

  if (press === "time") {
    // Safari does not expose showPicker(). Still cancel the input's broad native click action
    // for the time segment: mousedown has already placed the caret, so the segment remains
    // selectable/editable while the date picker stays closed.
    //
    // With this field's own picker open, the press is the way out of it. There is no API to close
    // the widget, and suppressing this press is what kept it on screen, so the app stands down and
    // lets the platform light-dismiss its own popup — the report "when the date picker is open and
    // I click the hour/minute, the date picker should disappear".
    if (pickerIsOpen(input)) return press;
    event.preventDefault();
    return press;
  }

  // For the date and calendar-indicator zones, use showPicker() when available. Without it,
  // leave the click alone so the browser's native date picker remains reachable.
  if (!canOpenPicker) return press;
  event.preventDefault();
  openCalendar(input);
  return press;
}
