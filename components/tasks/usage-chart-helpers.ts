// The pure side of the Tasks page token chart: which days the chart draws, how
// their bars are scaled, and how their numbers are written. No fetching, no
// DOM, no React — `usage-chart-helpers.test.mjs` runs it over weeks, months of
// 28/29/30/31 days, empty periods and the future.
//
// The days come from the calendar's own date helpers, so a bar and a grid cell
// are the same local day, and the chart has no date state of its own: it is
// given the calendar's `view` and `anchor` and derives everything else.

import type { CalendarView } from "./calendar-helpers";
import { addDays, dayKey, startOfDay } from "./calendar-helpers";
import type { DailyUsageResponse } from "@/lib/usage-daily-types";

/** One bar: a calendar day, its tokens, and whether it has happened yet. */
export interface UsageBar {
  key: string;
  /** ms at the day's local midnight — the calendar's own slot. */
  at: number;
  input: number;
  output: number;
  total: number;
  /** A day after today: it has no usage to report, and must not claim any. */
  future: boolean;
}

export interface UsageSummary {
  input: number;
  output: number;
  total: number;
  /** Largest single-day total, the scale the bars are drawn against. */
  max: number;
  peakKey: string | null;
  usedDays: number;
}

/** Every day of `anchor`'s month, in order: 28, 29, 30 or 31 of them. */
export function monthDays(anchor: Date): Date[] {
  const first = new Date(anchor.getFullYear(), anchor.getMonth(), 1);
  const last = new Date(anchor.getFullYear(), anchor.getMonth() + 1, 0);
  const days: Date[] = [];
  for (let day = first; day <= last; day = addDays(day, 1)) days.push(day);
  return days;
}

/**
 * The days the chart draws: the week's seven, or the month's own days.
 *
 * The month grid shows whole weeks, so it carries days of the next and previous
 * months at the edges; the chart draws the month it is titled by, which is what
 * "one bar per day in the selected month" means and keeps a 30-day month at
 * exactly 30 bars.
 */
export function chartDaysFor(view: CalendarView, anchor: Date, visible: Date[]): Date[] {
  if (view === "week") return visible.slice(0, 7);
  return monthDays(anchor);
}

/** `[from, to)` in ms covering `days`, the same shape the calendar asks with. */
export function chartRange(days: Date[]): { from: number; to: number } {
  if (days.length === 0) return { from: 0, to: 0 };
  return { from: days[0].getTime(), to: addDays(days[days.length - 1], 1).getTime() };
}

/**
 * One bar per day in `days`, in order, zeros kept.
 *
 * A day with no usage is a zero-height bar, not a gap: the sequence is the
 * calendar's, and a chart that dropped quiet days would draw a Monday next to a
 * Wednesday. A day after today is marked `future` and carries no numbers.
 */
export function buildUsageBars(days: Date[], data: DailyUsageResponse | null, now: number): UsageBar[] {
  const byKey = new Map((data?.days ?? []).map((day) => [day.key, day]));
  const today = startOfDay(new Date(now)).getTime();
  return days.map((day) => {
    const key = dayKey(day);
    const at = day.getTime();
    const entry = byKey.get(key);
    const future = at > today;
    const input = future ? 0 : entry?.input ?? 0;
    const output = future ? 0 : entry?.output ?? 0;
    return { key, at, input, output, total: input + output, future };
  });
}

/** The summary line's numbers: what the period used and where its peak was. */
export function summarizeUsage(bars: UsageBar[]): UsageSummary {
  let input = 0;
  let output = 0;
  let max = 0;
  let peakKey: string | null = null;
  let usedDays = 0;
  for (const bar of bars) {
    input += bar.input;
    output += bar.output;
    if (bar.total > 0) usedDays += 1;
    if (bar.total > max) {
      max = bar.total;
      peakKey = bar.key;
    }
  }
  return { input, output, total: input + output, max, peakKey, usedDays };
}

/** Labels need this much room, so a month at 400px shows a label every 5th day. */
export const MIN_LABEL_WIDTH_PX = 34;
/** A month's labels are day numbers, which need less room than a weekday name.
 *  A 31-day month inside a phone gives each column about nine pixels, so one
 *  width for both views either hides a week's labels or prints a month's
 *  numbers on top of each other. */
export const DAY_NUMBER_LABEL_PX = 22;

/**
 * Draw a label every `stride`-th day. The plot's measured width decides the
 * stride, so a week always labels all seven days and a dense month at a narrow
 * panel labels enough of them to stay readable without overlapping.
 */
export function labelStride(count: number, widthPx: number, minLabelWidth = MIN_LABEL_WIDTH_PX): number {
  if (count <= 1) return 1;
  if (!(widthPx > 0)) return Math.max(1, Math.ceil(count / 7));
  const fit = Math.max(1, Math.floor(widthPx / minLabelWidth));
  return Math.max(1, Math.ceil(count / fit));
}

/** Whether the bar at `index` gets a date label. */
export function showLabel(index: number, count: number, stride: number): boolean {
  if (count <= 1) return true;
  if (index % stride === 0) return true;
  // The last day keeps its own label — it names where the period ends — but only
  // when it sits far enough from the label before it to be read. A 30-day month
  // in a phone gives nine-pixel columns, and an extra label welded to the last
  // column lands on top of its neighbour.
  if (index !== count - 1 || stride <= 1) return false;
  return (count - 1) % stride >= Math.ceil(stride * 0.75);
}

/** Where a bar's tooltip sits, so the first and last columns are not clipped. */
export type TooltipEdge = "start" | "center" | "end";

export function tooltipEdge(index: number, count: number): TooltipEdge {
  if (index <= 1) return "start";
  if (index >= count - 2) return "end";
  return "center";
}

const fullFormatters = new Map<string, Intl.NumberFormat>();
const compactFormatters = new Map<string, Intl.NumberFormat>();

/** A token count as the locale writes it, with separators: `12,480`. */
export function formatTokenCount(value: number, locale: string): string {
  const formatter = fullFormatters.get(locale) ?? fullFormatters.set(locale, new Intl.NumberFormat(locale)).get(locale)!;
  return formatter.format(value);
}

/** A token count short enough for a summary row: `12.5K`, `2.1M`. */
export function formatCompactTokens(value: number, locale: string): string {
  const formatter = compactFormatters.get(locale) ?? compactFormatters.set(locale, new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 })).get(locale)!;
  return formatter.format(value);
}
