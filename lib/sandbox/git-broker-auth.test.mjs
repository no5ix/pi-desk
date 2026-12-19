// The Git broker's ownership check. Reaching a broker socket is not ownership:
// Seatbelt has no operation over a Unix socket connect and the sessions temp root
// is listable, so the per-generation bearer is the only barrier a foreign session
// cannot cross. These cases pin that a missing, wrong, or short token never opens
// the broker, and that the comparison does not leak the token through timing.
import test from "node:test";
import assert from "node:assert/strict";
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

test("the comparison does not leak the token through an early length exit", () => {
  // A prefix of the right length must cost the same as a mismatch deep in the
  // token: a shared-prefix early return would turn the check into an oracle.
  const timings = (candidate) => {
    const start = process.hrtime.bigint();
    for (let i = 0; i < 20_000; i += 1) gitBrokerAuthorized(candidate, TOKEN);
    return Number(process.hrtime.bigint() - start);
  };
  const sharedPrefix = timings(TOKEN.slice(0, 32) + "00000000000000000000000000000000");
  const disjoint = timings("00000000000000000000000000000000" + TOKEN.slice(0, 32));
  const ratio = Math.max(sharedPrefix, disjoint) / Math.min(sharedPrefix, disjoint);
  assert.ok(ratio < 4, `shared-prefix and disjoint tokens cost differently (ratio ${ratio.toFixed(2)})`);
});