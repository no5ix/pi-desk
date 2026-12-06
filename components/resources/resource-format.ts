/**
 * The dashboard's number formatting, in one place, so "MB" means the same thing in every card and
 * a byte figure is never printed as a raw integer the eye cannot read.
 */

const KB = 1024;
const MB = 1024 * KB;
const GB = 1024 * MB;

/**
 * Bytes in binary units. Below a megabyte the figure is in KB (a queue of 900 bytes printed as
 * `0.9 MB` is a chart's rounding, not an answer); a whole megabyte gets one decimal above 100 MB.
 */
/**
 * The mark for a metric the app does not collect. One constant, so the cards, the rows and the
 * chart cannot disagree about what "not measured" looks like, and so no locale ever translates a
 * zero into an unavailable figure.
 */
export const UNAVAILABLE_MARK = "—";

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return "—";
  if (bytes < 0) return "—";
  if (bytes < KB) return `${Math.round(bytes)} B`;
  if (bytes < MB) return `${(bytes / KB).toFixed(bytes / KB >= 10 ? 0 : 1)} KB`;
  if (bytes < GB) {
    const mb = bytes / MB;
    return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} MB`;
  }
  return `${(bytes / GB).toFixed(2)} GB`;
}

/** A count, with thousands separators. */
export function formatCount(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return Math.round(value).toLocaleString("en-US");
}

/** A percentage, clamped to the range a bar can draw. */
export function formatPercent(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return `${Math.round(Math.min(100, Math.max(0, value)))}%`;
}

/** A duration in the app's words: `42 s`, `7 min`, `3 h 12 m`, `2 d 4 h`. */
/**
 * A figure the app keeps in **megabytes** (`PI_WEB_MEMORY_BUDGET_MB`). Not `formatBytes`: the budget
 * is declared in MB, and running it through the byte formatter turned a 1024 MB budget into
 * "1.0 KB" — a factor-of-a-million wrong figure on the one row that says what the valve acts on.
 */
export function formatMegabytes(megabytes: number | null | undefined): string {
  if (megabytes === null || megabytes === undefined || !Number.isFinite(megabytes)) return UNAVAILABLE_MARK;
  return `${formatCount(megabytes)} MB`;
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return "—";
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return hours < 24 ? `${hours} h ${minutes % 60} m` : `${Math.floor(hours / 24)} d ${hours % 24} h`;
  return `${Math.floor(hours / 24)} d ${Math.floor((hours % 24) / 1)} h`;
}

/** A clock time, as the page prints it: `14:32:05`. */
export function formatTime(at: number | null | undefined): string {
  if (at === null || at === undefined || !Number.isFinite(at)) return "—";
  return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

/** The unit a chart's axis prints, chosen once for the whole series so the ticks stay comparable. */
export function axisUnit(maxBytes: number): { divisor: number; label: "B" | "KB" | "MB" | "GB" } {
  if (maxBytes >= GB) return { divisor: GB, label: "GB" };
  if (maxBytes >= MB) return { divisor: MB, label: "MB" };
  if (maxBytes >= KB) return { divisor: KB, label: "KB" };
  return { divisor: 1, label: "B" };
}
