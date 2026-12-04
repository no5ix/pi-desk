import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

/**
 * The token chart's read, at its edge.
 *
 * The shape is what the chart draws from, so it is pinned here:
 *
 *   - **A period is answered day by day.** `days` carries every local day in
 *     [from, to) — a week is seven entries, a month is 28 to 31 — with zeros for
 *     the days nothing ran, because a chart that omitted a quiet day would draw
 *     a Monday next to a Wednesday.
 *   - **A range that is not a range is refused by name.** A missing, garbage or
 *     backwards pair is a 400 with a sentence, not a 500 and not an empty chart.
 *   - **A period wider than any calendar is refused.** The chart asks for a week
 *     or a month; a request for a decade is a caller that lost its arithmetic.
 */
const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const { GET } = await jiti.import("./route.ts");

const DAY_MS = 24 * 60 * 60 * 1000;
const today = new Date();
const midnight = (offset) => new Date(today.getFullYear(), today.getMonth(), today.getDate() + offset).getTime();
const dayKey = (offset) => {
  const day = new Date(today.getFullYear(), today.getMonth(), today.getDate() + offset);
  return `${day.getFullYear()}-${day.getMonth() + 1}-${day.getDate()}`;
};

async function read(query) {
  const response = await GET(new Request(`http://localhost/api/usage/daily?${query}`));
  return { status: response.status, body: await response.json(), headers: response.headers };
}

test("a week is seven days, every one of them answered, and the totals add up", async () => {
  const { status, body, headers } = await read(`from=${String(midnight(-6))}&to=${String(midnight(1))}`);
  assert.equal(status, 200);
  assert.equal(body.days.length, 7);
  assert.deepEqual(body.days.map((day) => day.key), [-6, -5, -4, -3, -2, -1, 0].map(dayKey));
  assert.equal(headers.get("cache-control"), "no-store");
  for (const day of body.days) {
    assert.ok(Number.isSafeInteger(day.at), "a day is answered at its own local midnight");
    assert.ok(Number.isInteger(day.input) && day.input >= 0);
    assert.ok(Number.isInteger(day.output) && day.output >= 0);
  }
  const input = body.days.reduce((sum, day) => sum + day.input, 0);
  const output = body.days.reduce((sum, day) => sum + day.output, 0);
  assert.equal(body.totals.input, input);
  assert.equal(body.totals.output, output);
  assert.equal(body.totals.total, input + output, "the total is input plus output; cache tokens are not in it");
  assert.equal(body.max, Math.max(...body.days.map((day) => day.input + day.output)));
  assert.ok(!("messages" in body) && !("sessions" in body), "no session history rides along");
});

test("a month of any length is answered for all of its days, and an older one too", async () => {
  // A year back: a period the retention of a rolling window would refuse.
  const from = midnight(-400);
  const { status, body } = await read(`from=${String(from)}&to=${String(from + 31 * DAY_MS)}`);
  assert.equal(status, 200);
  assert.equal(body.days.length, 31, "a 31-day period is 31 bars, old or new");
  assert.ok(body.days.every((day) => day.input === 0 && day.output === 0), "a period with no history is zeros, not a 404");
  assert.equal(body.totals.total, 0);
  assert.equal(body.max, 0);
  assert.equal(body.peakKey, null);
});

test("a range that is not a range is refused with a sentence", async () => {
  const cases = [
    "",
    "from=abc&to=def",
    `from=${String(midnight(-6))}`,
    `to=${String(midnight(1))}`,
    `from=${String(midnight(1))}&to=${String(midnight(-6))}`,
    `from=${String(midnight(0))}&to=${String(midnight(0))}`,
    `from=${String(Number.MAX_SAFE_INTEGER)}&to=${String(Number.MAX_SAFE_INTEGER + 2)}`,
  ];
  for (const query of cases) {
    const { status, body } = await read(query);
    assert.equal(status, 400, `${query || "(no parameters)"} is refused`);
    assert.equal(typeof body.error, "string");
    assert.ok(body.error.length > 0, "the refusal says why");
    assert.ok(!Array.isArray(body.days), "a refused read does not answer a chart payload");
  }
});

test("a period wider than any calendar is refused", async () => {
  const { status, body } = await read(`from=${String(midnight(-4000))}&to=${String(midnight(1))}`);
  assert.equal(status, 400);
  assert.match(body.error, /400 days/);
});

test("refresh=1 is accepted and answers the same period", async () => {
  const { status, body } = await read(`from=${String(midnight(-2))}&to=${String(midnight(1))}&refresh=1`);
  assert.equal(status, 200);
  assert.equal(body.days.length, 3);
  assert.equal(body.from, midnight(-2));
  assert.equal(body.to, midnight(1));
  assert.ok(Number.isFinite(body.generatedAt));
});
