import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

// The module imports its sibling calendar helpers the way the client tree does
// (extensionless, resolved by the bundler), so the test loads it through jiti,
// the same loader the route tests use.
const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });

const {
  buildUsageBars,
  chartDaysFor,
  chartRange,
  DAY_NUMBER_LABEL_PX,
  formatCompactTokens,
  formatTokenCount,
  labelStride,
  MIN_LABEL_WIDTH_PX,
  monthDays,
  showLabel,
  summarizeUsage,
  tooltipEdge,
} = await jiti.import("./usage-chart-helpers.ts");
const { startOfDay, visibleDays, dayKey } = await jiti.import("./calendar-helpers.ts");

// The chart draws the calendar's period, and nothing else. These are the rules
// that keep it honest: seven bars in Week view, one per day of the month in
// Month view (28, 29, 30, 31 of them), every day present in an empty period, a
// day that has not happened claiming no tokens, and a dense month keeping its
// labels legible.

const at = (y, m, d) => new Date(y, m - 1, d);
const midday = (y, m, d) => new Date(y, m - 1, d, 12).getTime();

const usage = (key, input, output) => ({ key, at: 0, input, output });
const response = (days) => ({
  from: 0, to: 0, days, totals: { input: 0, output: 0, total: 0 }, max: 0, peakKey: null, generatedAt: 0,
});

test("Week view draws exactly the calendar week's seven days, in the grid's own order", () => {
  const anchor = at(2026, 11, 4);
  const visible = visibleDays("week", anchor);
  const days = chartDaysFor("week", anchor, visible);
  assert.equal(days.length, 7);
  assert.deepEqual(days.map((day) => day.getDay()), [1, 2, 3, 4, 5, 6, 0], "Monday first, the grid's own week");
  assert.deepEqual(days.map((day) => day.getDate()), [2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(days.map((day) => dayKey(day)), visible.map((day) => dayKey(day)), "the bars are the cells");
});

test("Month view draws the month's own days, for 28, 29, 30 and 31-day months", () => {
  const cases = [[2026, 2, 28], [2028, 2, 29], [2026, 4, 30], [2026, 3, 31], [2026, 12, 31]];
  for (const [year, month, expected] of cases) {
    const anchor = at(year, month, 15);
    const days = chartDaysFor("month", anchor, visibleDays("month", anchor));
    assert.equal(days.length, expected, `${year}-${String(month)} draws ${expected} bars`);
    assert.equal(days[0].getDate(), 1);
    assert.equal(days[days.length - 1].getDate(), expected);
    assert.equal(days[0].getMonth(), month - 1);
    assert.equal(days[days.length - 1].getMonth(), month - 1, "a month's chart is that month, not the grid's edge weeks");
  }
});

test("the period the chart asks for is its days, end exclusive", () => {
  const days = chartDaysFor("week", at(2026, 11, 4), visibleDays("week", at(2026, 11, 4)));
  const range = chartRange(days);
  assert.equal(range.from, at(2026, 11, 2).getTime());
  assert.equal(range.to, at(2026, 11, 9).getTime());
  assert.deepEqual(chartRange([]), { from: 0, to: 0 });
});

test("every day of the period is a bar, and a quiet day is a zero, not a gap", () => {
  const days = chartDaysFor("week", at(2026, 11, 4), visibleDays("week", at(2026, 11, 4)));
  const now = midday(2026, 11, 8);
  const bars = buildUsageBars(days, response([
    usage("2026-11-2", 100, 20),
    usage("2026-11-5", 5, 1),
  ]), now);
  assert.equal(bars.length, 7);
  assert.deepEqual(bars.map((bar) => bar.key), ["2026-11-2", "2026-11-3", "2026-11-4", "2026-11-5", "2026-11-6", "2026-11-7", "2026-11-8"]);
  assert.deepEqual(bars.map((bar) => bar.total), [120, 0, 0, 6, 0, 0, 0]);
  assert.deepEqual(bars.map((bar) => bar.future), [false, false, false, false, false, false, false]);
});

test("an empty period is seven zero bars, and a period with no answer at all is the same", () => {
  const days = chartDaysFor("week", at(2026, 11, 4), visibleDays("week", at(2026, 11, 4)));
  const now = midday(2026, 11, 8);
  assert.deepEqual(buildUsageBars(days, response([]), now).map((bar) => bar.total), [0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(buildUsageBars(days, null, now).map((bar) => bar.total), [0, 0, 0, 0, 0, 0, 0]);
});

test("a day that has not happened yet is marked future and claims no tokens", () => {
  const days = chartDaysFor("week", at(2026, 11, 4), visibleDays("week", at(2026, 11, 4)));
  const now = midday(2026, 11, 4);
  const bars = buildUsageBars(days, response([usage("2026-11-6", 900, 90)]), now);
  assert.deepEqual(bars.map((bar) => bar.future), [false, false, false, true, true, true, true], "today is today; the days after it are not");
  const tomorrow = bars.find((bar) => bar.key === "2026-11-6");
  assert.equal(tomorrow.input, 0);
  assert.equal(tomorrow.output, 0);
  assert.equal(tomorrow.total, 0, "a future day is never shown as spend that has not happened");
});

test("the summary adds the period up and names its busiest day", () => {
  const bars = buildUsageBars(chartDaysFor("week", at(2026, 11, 4), visibleDays("week", at(2026, 11, 4))), response([
    usage("2026-11-2", 100, 20),
    usage("2026-11-5", 5_000, 1_000),
    usage("2026-11-8", 1, 1),
  ]), midday(2026, 11, 8));
  const summary = summarizeUsage(bars);
  assert.equal(summary.input, 5_101);
  assert.equal(summary.output, 1_021);
  assert.equal(summary.total, 6_122);
  assert.equal(summary.max, 6_000);
  assert.equal(summary.peakKey, "2026-11-5");
  assert.equal(summary.usedDays, 3);
  assert.deepEqual(summarizeUsage([]), { input: 0, output: 0, total: 0, max: 0, peakKey: null, usedDays: 0 });
});

test("a week labels all seven days; a dense month thins them to what fits", () => {
  assert.equal(labelStride(7, 640), 1);
  assert.equal(labelStride(7, 240), 1);
  assert.equal(labelStride(31, 1200), 1, "a wide month labels every day");
  assert.ok(labelStride(31, 400) > 1, "a narrow month's labels thin out");
  assert.ok(labelStride(31, 240) >= labelStride(31, 400), "narrower thins them further");
  assert.equal(labelStride(31, 0), Math.ceil(31 / 7), "an unmeasured plot falls back to a readable stride");
  assert.equal(labelStride(1, 0), 1);

  // At a 400px month, labels land on whole days and the last day keeps its own.
  const stride = labelStride(31, 400);
  const shown = Array.from({ length: 31 }, (_, index) => showLabel(index, 31, stride));
  assert.ok(shown[0], "the month's first day is labelled");
  assert.ok(shown[30], "the month's last day is labelled");
  assert.ok(shown.filter(Boolean).length * 34 <= 400, "the labels that show fit the width");
  assert.ok(showLabel(0, 1, 5), "a single bar is always labelled");
  // The last day names the period's end, but only where there is room for it.
  assert.ok(showLabel(30, 31, 3), "the month's last day when it falls on the stride");
  assert.ok(showLabel(29, 30, 5), "a wide month's last day keeps its own label");
  assert.ok(!showLabel(29, 30, 2), "a phone's dense month does not weld a label onto its neighbour's");

  // A month prints day numbers and a week prints weekday names, so the stride
  // depends on which is printed: a 31-day month inside a phone (a 346px plot,
  // nine-pixel columns) thins its numbers, and the band each label gets is at
  // least as wide as the label.
  assert.equal(labelStride(31, 400, DAY_NUMBER_LABEL_PX), 2);
  assert.ok(labelStride(31, 400, DAY_NUMBER_LABEL_PX) < labelStride(31, 400, MIN_LABEL_WIDTH_PX),
    "a month's numbers thin later than a week's weekday names");
  for (const width of [346, 390, 700, 1200]) {
    const stride = labelStride(31, width, DAY_NUMBER_LABEL_PX);
    // The CSS gap between columns, and the width a two-digit day number prints at
    // the sheet's smallest type. A labelled band — its column plus the gaps it
    // leans into — must clear the printed label, or two numbers meet.
    const gap = 2;
    const printed = 16;
    const band = ((width - (31 - 1) * gap) / 31) * stride;
    assert.ok(band >= printed, `${width}px: a labelled band is ${band.toFixed(1)}px, room for a ${printed}px day number (stride ${stride})`);
    assert.ok(stride > 1 || width / 31 >= DAY_NUMBER_LABEL_PX, `${width}px: every day labelled only when its column is comfortably wide`);
  }
  assert.ok(DAY_NUMBER_LABEL_PX >= 16, "the stride's band is never tighter than the number it carries");
});

test("the first and last columns lean their tooltip inward, the middle centres it", () => {
  assert.equal(tooltipEdge(0, 31), "start");
  assert.equal(tooltipEdge(1, 31), "start");
  assert.equal(tooltipEdge(2, 31), "center");
  assert.equal(tooltipEdge(28, 31), "center");
  assert.equal(tooltipEdge(29, 31), "end");
  assert.equal(tooltipEdge(30, 31), "end");
  assert.equal(tooltipEdge(0, 1), "start");
});

test("numbers are written with the locale's separators, and short in the summary", () => {
  assert.equal(formatTokenCount(1234, "en-US"), "1,234");
  assert.equal(formatCompactTokens(12_400, "en-US"), "12.4K");
  assert.equal(formatCompactTokens(2_100_000, "en-US"), "2.1M");
  assert.equal(formatTokenCount(0, "en-US"), "0");
});

test("a month's days are the calendar's days, at local midnight", () => {
  const days = monthDays(at(2026, 11, 17));
  assert.equal(days.length, 30);
  for (const day of days) {
    assert.equal(day.getTime(), startOfDay(day).getTime(), "a bar sits on its day's local midnight");
  }
  assert.equal(days[days.length - 1].getDate(), 30);
});
