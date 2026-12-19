// The Git broker's ownership check. Reaching a broker socket is not ownership:
// Seatbelt has no operation over a Unix socket connect and the sessions temp root
// is listable, so the per-generation bearer is the barrier a foreign session is
// expected to fail at. These cases pin that a missing, wrong, stale, adversarially
// shaped, or position-mismatched token never opens the broker, that the answer is
// a bare boolean with no token material, and that crypto.timingSafeEqual() itself
// is retained in the implementation (pinned by source, never by timing).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { gitBrokerAuthorized, gitBrokerRefusal } from "./git-broker-auth.mjs";

const TOKEN = randomBytes(32).toString("hex");
// A second generation's bearer. Generations never share one, so presenting the
// older token to the newer record is the stale-generation case.
const STALE_TOKEN = randomBytes(32).toString("hex");
const record = (gitToken) => ({ gitToken });

test("only the exact bearer authorizes a broker command", () => {
  assert.equal(gitBrokerAuthorized(TOKEN, TOKEN), true);
  assert.equal(gitBrokerAuthorized(TOKEN + "x", TOKEN), false, "a longer token is refused");
  assert.equal(gitBrokerAuthorized(TOKEN.slice(0, -1), TOKEN), false, "a shorter token is refused");
  assert.equal(gitBrokerAuthorized(randomBytes(32).toString("hex"), TOKEN), false, "a foreign token is refused");
  assert.equal(gitBrokerAuthorized(TOKEN.toUpperCase(), TOKEN), false, "case is not interchangeable");
});

test("a missing, empty, or non-string bearer is refused", () => {
  assert.equal(gitBrokerAuthorized(undefined, TOKEN), false);
  assert.equal(gitBrokerAuthorized(null, TOKEN), false);
  assert.equal(gitBrokerAuthorized("", TOKEN), false);
  assert.equal(gitBrokerAuthorized(42, TOKEN), false);
  assert.equal(gitBrokerAuthorized({ toString: () => TOKEN }, TOKEN), false);
});

test("a session with no bearer of its own authorizes nothing", () => {
  // Fail closed on the host side too: an unset or empty expected token must never
  // be treated as "no check".
  assert.equal(gitBrokerAuthorized(TOKEN, ""), false);
  assert.equal(gitBrokerAuthorized(TOKEN, undefined), false);
  assert.equal(gitBrokerAuthorized("", ""), false);
});

test("the broker's own decision refuses every token that is not this generation's", () => {
  // These are the shapes requirement 5 names, judged by the same function the
  // launcher calls, so the refusal is exercised without a live launcher.
  assert.equal(gitBrokerRefusal({ token: TOKEN }, record(TOKEN)), null);
  assert.equal(gitBrokerRefusal({ token: STALE_TOKEN }, record(TOKEN)),
    "unauthorized Git broker request", "a stale generation's bearer is refused");
  assert.equal(gitBrokerRefusal({ token: TOKEN }, record(STALE_TOKEN)),
    "unauthorized Git broker request", "another session's bearer is refused");
  assert.equal(gitBrokerRefusal({}, record(TOKEN)), "unauthorized Git broker request", "missing bearer");
  assert.equal(gitBrokerRefusal({ token: "" }, record(TOKEN)), "unauthorized Git broker request", "empty bearer");
  assert.equal(gitBrokerRefusal({ token: 7 }, record(TOKEN)), "unauthorized Git broker request", "non-string bearer");
  assert.equal(gitBrokerRefusal(undefined, record(TOKEN)), "unauthorized Git broker request", "no frame");
  assert.equal(gitBrokerRefusal({ token: TOKEN }, record(undefined)),
    "unauthorized Git broker request", "a record with no bearer of its own authorizes nothing");
  assert.equal(gitBrokerRefusal({ token: TOKEN }, undefined),
    "unauthorized Git broker request", "no session record on this socket");
});

test("the decision is pure, so the launcher's ordering cannot change it", () => {
  // The launcher only reaches its Git launch after this returns null, and a
  // refusal ends the connection instead — so no argv ever reaches Git. That
  // ordering is only sound if the decision is a pure function of the frame and
  // the record: no state, no mutation, same answer twice.
  const message = { token: "nope" };
  const session = record(TOKEN);
  const first = gitBrokerRefusal(message, session);
  const second = gitBrokerRefusal(message, session);
  assert.equal(first, "unauthorized Git broker request");
  assert.equal(second, first, "the decision does not depend on call history");
  assert.deepEqual(message, { token: "nope" }, "the frame is not mutated");
  assert.deepEqual(session, { gitToken: TOKEN }, "the session record is not mutated");
  assert.equal(gitBrokerRefusal({ token: TOKEN }, session), null);
});

test("constant-time comparison is retained, not replaced by string equality", async () => {
  // The behavioral tests below cannot observe timingSafeEqual from the outside,
  // and a future refactor silently swapping in `===` is the regression this
  // guards. Pin the implementation, deterministically: no timing measurement.
  const source = await readFile(new URL("./git-broker-auth.mjs", import.meta.url), "utf8");
  assert.match(source, /import\s*\{\s*timingSafeEqual\s*\}\s*from\s*"node:crypto"/);
  assert.match(source, /return timingSafeEqual\(left, right\);/);
  assert.doesNotMatch(source, /candidate\s*===\s*expected|expected\s*===\s*candidate/, "no constant-foldable string equality on the decision path");
});

test("mismatches at every position are refused identically", () => {
  // A prefix-matching early return would answer the first differing byte
  // differently from the last; every same-length mismatch must produce the
  // same boolean and the same refusal, so the check carries no byte signal.
  const positions = [0, 1, 16, 31, 32, 48, 63];
  for (const index of positions) {
    const candidate = TOKEN.slice(0, index) + (TOKEN[index] === "a" ? "b" : "a") + TOKEN.slice(index + 1);
    assert.equal(candidate.length, TOKEN.length, "fixture keeps the length equal");
    assert.equal(gitBrokerAuthorized(candidate, TOKEN), false, `a mismatch at byte ${index} is refused`);
    assert.equal(gitBrokerRefusal({ token: candidate }, record(TOKEN)),
      "unauthorized Git broker request", `the refusal sentence at byte ${index} is the shared one`);
  }
});

test("the decision never throws, whatever the candidate's shape", () => {
  // timingSafeEqual throws on a length mismatch; the length guard ahead of it
  // must make every adversarial input a plain false, never an exception the
  // broker would surface as a different answer shape.
  const shapes = [
    "",
    "a",
    "a".repeat(TOKEN.length - 1),
    "a".repeat(TOKEN.length),
    "a".repeat(TOKEN.length + 1),
    "a".repeat(1 << 16),
    TOKEN.repeat(2),
    "\u0000".repeat(TOKEN.length),
    "🦥".repeat(TOKEN.length),
    Number.MAX_SAFE_INTEGER,
    Symbol.iterator,
    [],
    {},
    () => TOKEN,
  ];
  for (const shape of shapes) {
    assert.doesNotThrow(() => gitBrokerAuthorized(shape, TOKEN));
    assert.equal(gitBrokerAuthorized(shape, TOKEN), false);
    assert.equal(gitBrokerRefusal({ token: shape }, record(TOKEN)), "unauthorized Git broker request");
  }
});

test("the answer is a strict boolean, never a value carrying token material", () => {
  // An answer that echoes the expected value (length, prefix, or the token
  // itself on success paths beyond a bare true) is an oracle. The API surface
  // is a boolean and a constant sentence; assert that shape.
  const answer = gitBrokerAuthorized(TOKEN, TOKEN);
  assert.equal(typeof answer, "boolean");
  assert.equal(Object.getPrototypeOf(answer), Object.getPrototypeOf(true));
  const refusal = gitBrokerRefusal({ token: STALE_TOKEN }, record(TOKEN));
  assert.ok(!String(refusal).includes(TOKEN) && !String(refusal).includes(STALE_TOKEN), "no bearer material in the refusal");
  assert.equal(refusal.length < 64, true, "the refusal is a fixed sentence, not a computed echo");
});