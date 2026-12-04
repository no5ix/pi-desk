// The fixture data the token chart is measured against, shared by
// `token-usage-trend.fixture.jsx` (which answers `/api/usage/daily` with it) and
// `token-usage-trend.mjs` (which predicts what the chart must then draw).
//
// One source on both sides is the point: if the chart's summary, bar count,
// quiet bars and future rule are computed from these functions, a chart that
// disagrees with its own calendar period is a failing measurement, not a fixture
// that quietly agrees with whatever the component did.

export const DAY_MS = 24 * 60 * 60 * 1000;

/** A day's usage. Days whose date is a multiple of 5 are quiet, in any period. */
export function usageFor(day) {
  const seed = day.getDate() % 5;
  return seed === 0 ? { input: 0, output: 0 } : { input: seed * 1000 + 1234, output: seed * 250 + 21 };
}

export function startOfDay(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

export function addDays(date, days) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
}

export function dayKey(date) {
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

/** The seven days of the week containing `anchor`, Monday first. */
export function weekOf(anchor) {
  const monday = addDays(startOfDay(anchor), -((anchor.getDay() + 6) % 7));
  return Array.from({ length: 7 }, (_, index) => addDays(monday, index));
}

/** The days of `anchor`'s month: 28, 29, 30 or 31 of them. */
export function monthOf(anchor) {
  const first = new Date(anchor.getFullYear(), anchor.getMonth(), 1);
  const last = new Date(anchor.getFullYear(), anchor.getMonth() + 1, 0);
  const days = [];
  for (let day = first; day <= last; day = addDays(day, 1)) days.push(day);
  return days;
}

/** What `/api/usage/daily` answers for [from, to): every day in it, zeros included. */
export function payloadFor(from, to) {
  const days = [];
  for (let day = new Date(from); day.getTime() < to; day = addDays(day, 1)) {
    const tokens = usageFor(day);
    days.push({ key: dayKey(day), at: day.getTime(), input: tokens.input, output: tokens.output });
  }
  let max = 0;
  let peakKey = null;
  let input = 0;
  let output = 0;
  for (const day of days) {
    input += day.input;
    output += day.output;
    const total = day.input + day.output;
    if (total > max) {
      max = total;
      peakKey = day.key;
    }
  }
  return { from, to, days, totals: { input, output, total: input + output }, max, peakKey, generatedAt: Date.now() };
}

/**
 * What the chart must draw for `days`: one bar each, the quiet and future days
 * zero, and a summary over the days that have happened.
 *
 * A day after today is drawn empty by the chart's own rule, so it is excluded
 * from the expected totals here — which is what measures the rule rather than
 * restating it.
 */
export function expectedPeriod(days, now = new Date()) {
  const today = startOfDay(now).getTime();
  let input = 0;
  let output = 0;
  let max = 0;
  let zeroBars = 0;
  let futureBars = 0;
  for (const day of days) {
    if (day.getTime() > today) {
      futureBars += 1;
      zeroBars += 1;
      continue;
    }
    const tokens = usageFor(day);
    input += tokens.input;
    output += tokens.output;
    const total = tokens.input + tokens.output;
    if (total === 0) zeroBars += 1;
    if (total > max) max = total;
  }
  return { bars: days.length, input, output, total: input + output, max, zeroBars, futureBars };
}

/** A compact number as the browser writes it, for the summary row. */
export function compact(value, locale = "en-US") {
  return new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 }).format(value);
}
