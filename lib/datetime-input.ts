import type { MouseEvent } from "react";

/**
 * The segments a `datetime-local` field is built from.
 *
 * Chromium renders the field as several boxes inside the input's **own** shadow tree — a
 * `.webkit-datetime-edit-hour-field`, a `.webkit-datetime-edit-minute-field`, and so on — and
 * those nodes are reachable (`input.shadowRoot` is open), which is what makes a press
 * attributable to one segment. The platform's month calendar opens from the field's click, so
 * a reader who presses the Hour/Minute box to type a number gets a date picker they never
 * asked for; a press on a time segment is the one press whose default action is suppressed.
 */
const TIME_SEGMENT_CLASSES = [
  "webkit-datetime-edit-hour-field",
  "webkit-datetime-edit-minute-field",
  "webkit-datetime-edit-second-field",
  "webkit-datetime-edit-millisecond-field",
  "webkit-datetime-edit-meridiem-field",
] as const;

const DATE_SEGMENT_CLASSES = [
  "webkit-datetime-edit-year-field",
  "webkit-datetime-edit-month-field",
  "webkit-datetime-edit-day-field",
] as const;

/** A press counts on a segment when it lands on the segment's box, plus the gap around it. */
const SEGMENT_HIT_PADDING = 2;

function segmentRects(input: HTMLInputElement, classes: readonly string[]): DOMRect[] {
  const root = input.shadowRoot;
  if (!root) return [];
  const rects: DOMRect[] = [];
  for (const className of classes) {
    const nodes = root.querySelectorAll(`.${className}`);
    for (const node of nodes) {
      const rect = (node as HTMLElement).getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) rects.push(rect);
    }
  }
  return rects;
}

function containsPoint(rect: DOMRect, x: number, y: number): boolean {
  return x >= rect.left - SEGMENT_HIT_PADDING
    && x <= rect.right + SEGMENT_HIT_PADDING
    && y >= rect.top - SEGMENT_HIT_PADDING
    && y <= rect.bottom + SEGMENT_HIT_PADDING;
}

/**
 * Did this press land on the **time** half of a `datetime-local` field (hour, minute, second,
 * meridiem) rather than on its date half, its padding, or the calendar indicator?
 *
 * Chromium answers from the segment boxes. Firefox and Safari keep their shadow tree closed,
 * so the template is the map: the field reads `date , time` left to right (mirrored in RTL),
 * and a press past the middle belongs to the time. A field the reader is editing by keyboard
 * has no press at all, so its click is never attributed.
 */
export function isTimeSegmentPress(input: HTMLInputElement, clientX: number, clientY: number): boolean {
  const timeRects = segmentRects(input, TIME_SEGMENT_CLASSES);
  if (timeRects.length > 0) {
    return timeRects.some((rect) => containsPoint(rect, clientX, clientY));
  }
  const box = input.getBoundingClientRect();
  if (box.width <= 0) return false;
  const middle = box.left + box.width / 2;
  const mirrored = typeof window !== "undefined" && getComputedStyle(input).direction === "rtl";
  return mirrored ? clientX < middle : clientX > middle;
}

/**
 * The `onClick` for a `datetime-local` input: a press on the Hour/Minute/AM-PM segment keeps
 * the caret and the typing (nothing here blurs the field) and stops the platform's month
 * calendar from opening. A press on the date half, on the field's padding, or on the
 * calendar indicator is left alone, so the picker is still one deliberate click away.
 */
export function suppressCalendarOnTimeSegment(event: MouseEvent<HTMLInputElement>): void {
  if (event.defaultPrevented) return;
  const input = event.currentTarget;
  if (input.type !== "datetime-local") return;
  // A click with no pointer behind it (Space/Enter, `input.click()`) opens the picker on
  // purpose and has no press to attribute.
  if ((event.nativeEvent as PointerEvent).pointerType === "") return;
  if (isTimeSegmentPress(input, event.clientX, event.clientY)) event.preventDefault();
}
