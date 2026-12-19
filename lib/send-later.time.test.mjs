// Send Later's clock face: every moment the app prints reads 24-hour, and the twelve-hour
// AM/PM slip is named as a shape. The report this pins: "the send later feature is totally
// broken" — a prompt armed at 11:56, typed `11` `57` into the native field whose AM/PM segment
// kept its previous value (PM), fired at 11:57 **PM** — twelve hours out, silent, enabled.
// The scheduler honoured it exactly; the reader saw "nothing happened".
import test from "node:test";
import assert from "node:assert/strict";
import { createJiti } from "jiti";

// The machine of the report runs UTC+7; pin the zone so the hour arithmetic is deterministic
// on every CI host (the helper answers in the viewer's own clock, which is what matters).
process.env.TZ = "Asia/Bangkok";

// The module graph is TypeScript with extensionless imports, so the test loads it the way the
// sibling lib tests do (`send-later.transcript.test.mjs`).
const jiti = createJiti(import.meta.url);
const {
  formatSendLaterTime,
  sendLaterTaskName,
  sendLaterIsProbableAmPmSlip,
} = await jiti.import("./send-later.ts");

/** Local wall-clock instant — the field's and the helper's frame of reference. */
const at = (y, mo, d, h, mi, s = 0) => new Date(y, mo - 1, d, h, mi, s, 0).getTime();

test("formatSendLaterTime reads 24-hour in en-US: no AM/PM segment to misread", () => {
  const label = formatSendLaterTime(at(2026, 12, 19, 23, 57), "en-US");
  assert.match(label, /23:57/);
  assert.doesNotMatch(label, /AM|PM/i);
});

test("formatSendLaterTime reads 24-hour at the noon boundary (00:08 and 12:09)", () => {
  assert.match(formatSendLaterTime(at(2026, 12, 19, 0, 8), "en-US"), /00:08/);
  assert.match(formatSendLaterTime(at(2026, 12, 19, 12, 9), "en-US"), /12:09/);
});

test("the Send Later task name carries the 24-hour moment", () => {
  const name = sendLaterTaskName(
    "don't modify anything , just say hi7 to me.",
    at(2026, 12, 19, 23, 57),
    "en-US",
  );
  assert.match(name, /23:57/);
  assert.doesNotMatch(name, /AM|PM/i);
});

test("the AM/PM slip fires on the exact 12-hour trap from the report", () => {
  // Created 11:56:29 local, field typed `11:57`, the field's AM/PM segment kept PM → 23:57 armed.
  const now = at(2026, 12, 19, 11, 56, 29);
  assert.equal(sendLaterIsProbableAmPmSlip(at(2026, 12, 19, 23, 57), now), true);
});

test("a real evening or tomorrow moment is never a slip", () => {
  const now = at(2026, 12, 19, 11, 56, 29);
  // The "tonight" preset: 21:00, ~9 h ahead — far less than 12 h.
  assert.equal(sendLaterIsProbableAmPmSlip(at(2026, 12, 19, 21, 0), now), false);
  // The "tomorrow" preset: 09:00, ~21 h ahead.
  assert.equal(sendLaterIsProbableAmPmSlip(at(2026, 12, 20, 9, 0), now), false);
  // 23:57 armed from 09:00: a quarter past the day, not a wall-clock echo.
  assert.equal(sendLaterIsProbableAmPmSlip(at(2026, 12, 19, 23, 57), at(2026, 12, 19, 9, 0)), false);
});

test("a short wait is never a slip", () => {
  const now = at(2026, 12, 19, 11, 56, 29);
  assert.equal(sendLaterIsProbableAmPmSlip(at(2026, 12, 19, 12, 15), now), false);
  assert.equal(sendLaterIsProbableAmPmSlip(at(2026, 12, 19, 17, 0), now), false);
});

test("the slip hint survives minutes of drift and closes past 12.5 hours", () => {
  // The pill's clock keeps ticking: at 12:05 the 23:57 pill is 11 h 52 m out — still the slip.
  assert.equal(sendLaterIsProbableAmPmSlip(at(2026, 12, 19, 23, 57), at(2026, 12, 19, 12, 5)), true);
  // From 11:20 the same moment is 12 h 37 m out: a real plan for later, not a wall-clock echo.
  assert.equal(sendLaterIsProbableAmPmSlip(at(2026, 12, 19, 23, 57), at(2026, 12, 19, 11, 20)), false);
});

test("non-finite moments say nothing", () => {
  assert.equal(sendLaterIsProbableAmPmSlip(Number.NaN, Date.now()), false);
  assert.equal(sendLaterIsProbableAmPmSlip(Date.now(), Number.NaN), false);
});
