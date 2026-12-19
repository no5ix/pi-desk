// The Git broker's ownership check. Reaching a broker socket is not ownership:
// Seatbelt has no operation over a Unix socket connect and the sessions temp root
// is listable, so the per-generation bearer is the only barrier a foreign session
// cannot cross. These cases pin that a missing, wrong, or short token never opens
// the broker, and that the comparison does not leak the token through timing.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { gitBrokerAuthorized } from "./git-broker-auth.mjs";

const TOKEN = randomBytes(32).toString("hex");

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