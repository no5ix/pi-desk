// Wire format of GET /api/usage/daily (the Tasks page token chart). Plain data,
// shared by the route and the client, the same shape `lib/calendar-types.ts`
// is for the calendar.
//
// A day is one *local* calendar day: the key is the Tasks calendar's own
// `dayKey` format (`2026-11-3`, unpadded, month 1-based) and `at` is the ms at
// that day's local midnight. The chart's bars, the calendar's cells and the
// server's buckets all use that one definition, so a session at 23:58 local
// lands on the same day in all three.

/** One calendar day of token usage. Zero-usage days are present, not omitted. */
export interface DailyUsageDay {
  key: string;
  at: number;
  input: number;
  output: number;
}

export interface DailyUsageTotals {
  input: number;
  output: number;
  /** `input + output`. Cache read/write are deliberately not part of it. */
  total: number;
}

/** Daily input/output totals for one exact period, in the calendar's day terms. */
export interface DailyUsageResponse {
  from: number;
  to: number;
  /** Every local day in [from, to), oldest first, zeros included. */
  days: DailyUsageDay[];
  totals: DailyUsageTotals;
  /** Largest single-day total in the period; 0 when the period used nothing. */
  max: number;
  /** The day `max` belongs to, null when the period used nothing. */
  peakKey: string | null;
  /** When this answer was built (ms), so a client can tell two identical payloads apart. */
  generatedAt: number;
}
