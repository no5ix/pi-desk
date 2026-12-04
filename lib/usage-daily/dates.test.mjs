import assert from "node:assert/strict";
import test from "node:test";

import { addDaysDate, daysInRange, startOfDayDate, usageDayKey, usageDayOf } from "./dates.ts";

// The Tasks calendar groups by local day, and the chart's bars must be the
// calendar's days. Two implementations of "which day is this timestamp?" is how
// a session at 23:58 ends up on the wrong bar, so this file's whole job is to
// prove the server's answer is byte-for-byte the calendar's, at the hours where
// a UTC boundary would disagree.
const calendar = await import("../../components/tasks/calendar-helpers.ts");

/** Local times, so the tests hold in any time zone. */
const local = (y, m, d, h = 9, min = 0, s = 0, ms = 0) => new Date(y, m - 1, d, h, min, s, ms).getTime();
/** A period bound: the local midnight that opens (or closes) a day. */
const at = (y, m, d) => new Date(y, m - 1, d).getTime();

test("the server's day key is the calendar's day key, at every hour that matters", () => {
  const stamps = [];
  // Every hour of a DST-transition weekend (March and November in the northern
  // hemisphere) plus a month edge, a year edge, and both midnights.
  for (const [y, m, d] of [[2026, 3, 7], [2026, 3, 8], [2026, 11, 1], [2026, 11, 2], [2026, 10, 31], [2026, 12, 31], [2027, 1, 1]]) {
    for (let hour = 0; hour < 24; hour += 1) {
      stamps.push(local(y, m, d, hour, 0, 0, 0));
      stamps.push(local(y, m, d, hour, 59, 59, 999));
    }
  }
  for (const at of stamps) {
    assert.equal(usageDayKey(at), calendar.dayKey(at), `${new Date(at).toISOString()} must key as the calendar keys it`);
  }
});

test("a session at 23:59 local is that day's, and one at 00:00 is the next", () => {
  const late = local(2026, 11, 3, 23, 59, 59, 999);
  const early = local(2026, 11, 4, 0, 0, 0, 0);
  assert.equal(usageDayOf(late).key, "2026-11-3");
  assert.equal(usageDayOf(early).key, "2026-11-4");
  assert.equal(usageDayOf(late).at, at(2026, 11, 3));
  assert.equal(usageDayOf(early).at, at(2026, 11, 4));
});

test("a month's range answers every day of that month, in order, at local midnight", () => {
  const from = at(2026, 11, 1);
  const to = at(2026, 12, 1);
  const days = daysInRange(from, to);
  assert.equal(days.length, 30, "November has 30 days");
  assert.equal(days[0].key, "2026-11-1");
  assert.equal(days[days.length - 1].key, "2026-11-30");
  for (const day of days) {
    assert.equal(day.at, startOfDayDate(new Date(day.at)).getTime(), `${day.key} sits at its own local midnight`);
    assert.equal(usageDayKey(day.at), day.key);
  }
});

test("28, 29, 30 and 31-day months all come back whole", () => {
  const cases = [
    [2026, 2, 28],
    [2028, 2, 29],
    [2026, 4, 30],
    [2026, 3, 31],
    [2026, 12, 31],
  ];
  for (const [year, month, expected] of cases) {
    const from = at(year, month, 1);
    const to = at(year, month + 1, 1);
    assert.equal(daysInRange(from, to).length, expected, `${year}-${month} has ${expected} days`);
  }
});

test("one week is seven days, and a period that starts mid-day starts on its first whole day", () => {
  const monday = new Date(2026, 10, 2).getTime();
  const week = daysInRange(monday, new Date(2026, 10, 9).getTime());
  assert.equal(week.length, 7);
  assert.deepEqual(week.map((day) => day.key), ["2026-11-2", "2026-11-3", "2026-11-4", "2026-11-5", "2026-11-6", "2026-11-7", "2026-11-8"]);

  // The store's buckets are whole days, so a period is a set of whole days: a
  // `from` at nine in the morning begins on the day whose midnight follows it,
  // because that day's own bucket would otherwise spend tokens from 02:00 that
  // the period never asked for. The chart's ranges come from day midnights, so
  // this is the rule stated for the callers that build a range by hand.
  const midDay = new Date(2026, 10, 2, 9, 0).getTime();
  const lateStart = daysInRange(midDay, new Date(2026, 10, 9).getTime());
  assert.equal(lateStart.length, 6);
  assert.equal(lateStart[0].key, "2026-11-3");
  assert.equal(lateStart[lateStart.length - 1].key, "2026-11-8");
});

test("an empty or backwards range answers nothing rather than inventing a day", () => {
  const bound = at(2026, 11, 3);
  assert.deepEqual(daysInRange(bound, bound), []);
  assert.deepEqual(daysInRange(bound + 1000, bound), []);
});

test("days step by calendar days, so a 23- or 25-hour DST day does not drift the sequence", () => {
  const days = daysInRange(at(2026, 3, 1), at(2026, 4, 1));
  const keys = days.map((day) => day.key);
  assert.equal(new Set(keys).size, 31, "one slot per March date, none of them skipped or doubled");
  for (let index = 1; index < days.length; index += 1) {
    const step = days[index].at - days[index - 1].at;
    assert.ok(step === 86_400_000 || step === 82_800_000 || step === 90_000_000, `a local day is 23, 24 or 25 hours, got ${String(step)}`);
  }
  const forward = addDaysDate(new Date(2026, 2, 7), 1);
  assert.equal(forward.getDate(), 8);
});
