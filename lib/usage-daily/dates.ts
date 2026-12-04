// The local-calendar-day arithmetic behind the token chart.
//
// Pi Desk's Tasks calendar groups by local day (`dayKey` in
// `components/tasks/calendar-helpers.ts`), and a chart that bucketed by UTC
// date would put a 23:58 session on the wrong bar. So the server uses the
// calendar's own definition, and `lib/usage-daily/dates.test.mjs` pins that
// the two implementations agree for every hour of a DST transition month, the
// month edges, and midnight.
//
// Days are built through the `Date` constructors, never by adding 86 400 000 ms:
// a DST day is 23 or 25 hours long, and a fixed step drifts out of the calendar.

/** A local day: its calendar key and the ms at its midnight. */
export interface DayRef {
  key: string;
  at: number;
}

/** Midnight starting `date`'s local day. Mirrors the calendar's `startOfDay`. */
export function startOfDayDate(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

/** `date` shifted by whole local days, keeping the local calendar honest. */
export function addDaysDate(date: Date, days: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
}

/**
 * The calendar's day key: `2026-11-3`, unpadded, month 1-based. Byte-for-byte
 * what `components/tasks/calendar-helpers.ts` `dayKey()` returns, so a bar, a
 * grid cell and a stored bucket name the same day.
 */
export function usageDayKey(value: Date | number): string {
  const date = typeof value === "number" ? new Date(value) : value;
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

/** The local day a timestamp belongs to. */
export function usageDayOf(value: Date | number): DayRef {
  const date = typeof value === "number" ? new Date(value) : value;
  return { key: usageDayKey(date), at: startOfDayDate(date).getTime() };
}

/**
 * Every local day whose midnight falls in [from, to), oldest first. A
 * timestamp at any hour of a day falls inside the day's own slot, so a period
 * that starts at midnight answers exactly its whole days, and every day in the
 * period is present — a day nobody used is a zero, not a gap.
 */
export function daysInRange(from: number, to: number): DayRef[] {
  const days: DayRef[] = [];
  if (!(to > from)) return days;
  let day = startOfDayDate(new Date(from));
  // A period beginning after midnight starts on its first day's slot; one that
  // begins on a midnight excludes that midnight's day, which is [from, to).
  if (day.getTime() < from) day = addDaysDate(day, 1);
  while (day.getTime() < to) {
    days.push({ key: usageDayKey(day), at: day.getTime() });
    day = addDaysDate(day, 1);
  }
  return days;
}

/** Whole days in [from, to), as a count an API can refuse a range over. */
export function dayCountInRange(from: number, to: number): number {
  return daysInRange(from, to).length;
}

/** The first and last local midnight covering a period, for a `[from, to)` query. */
export function periodBounds(from: number, to: number): { from: number; to: number } {
  const days = daysInRange(from, to);
  if (days.length === 0) return { from, to };
  return { from: days[0].at, to: addDaysDate(new Date(days[days.length - 1].at), 1).getTime() };
}
