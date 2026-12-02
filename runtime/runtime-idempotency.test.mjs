// The idempotency cache's bounds, in a real host.
//
// The cache replays an answer to a retried request, and it is keyed by the caller's idempotency key.
// Its bound used to be a key count, and each value is a complete answer - a `session.command` answer
// carries the composer queue, and the composer queue carries base64 images. Five hundred of those is
// not a bound. This suite drives the cache through the host's own dispatch and reads the counters
// back out of the memory report, so the numbers an operator sees are the numbers the cache keeps.

import assert from "node:assert/strict";
import test from "node:test";

import { startRuntimeHost } from "./host-harness.mjs";
import { RUNTIME_IDEMPOTENCY_RETENTION_MS } from "../lib/runtime-protocol.ts";

async function host(t) {
  const harness = await startRuntimeHost({ cwd: process.cwd() });
  t.after(() => harness.stop());
  return harness;
}

/**
 * A mutating method the host answers without a model, a session, or a side effect: a cwd with no
 * sessions destroys nothing and answers a list. It goes through the same idempotency path a prompt
 * does, which is the path under test. The key is the *transport's* key (`context.key`), the one the
 * web process attaches to a retried POST - not a field of the params.
 */
function call(h, method, params, key) {
  return h.host.call(method, params, key ? { key } : {});
}
const CWD = "/tmp/pi-runtime-idempotency-unused-cwd";

test("the cache is bounded in keys, and the eviction is counted", async (t) => {
  const h = await host(t);
  const limits = (await h.call("runtime.memory", { limit: 1 })).idempotency;
  assert.ok(limits.maxKeys > 10, "the default bound is a number of keys");

  // More keys than the bound, each answered. The report is the host's own accounting.
  for (let i = 0; i < limits.maxKeys + 100; i += 1) {
    await call(h, "sessions.destroyForCwd", { cwd: CWD }, `key-${i}`);
  }
  const report = (await h.call("runtime.memory", { limit: 1 })).idempotency;
  assert.ok(report.entries <= limits.maxKeys, `entries ${report.entries} <= ${limits.maxKeys}`);
  assert.ok(report.evicted >= 100, `the overflow was evicted and counted: ${report.evicted}`);
  assert.ok(report.bytes >= 0 && report.bytes <= report.maxBytes, `bytes ${report.bytes} <= ${report.maxBytes}`);
  assert.ok(report.cached >= limits.maxKeys + 100, "every answer was offered to the cache");
});

test("a retry is answered from the cache, and the same answer comes back", async (t) => {
  const h = await host(t);
  const key = "same-key-twice";
  const first = await call(h, "sessions.destroyForCwd", { cwd: CWD }, key);
  const second = await call(h, "sessions.destroyForCwd", { cwd: CWD }, key);
  assert.deepEqual(second, first, "a replayed answer is the answer, not a fresh side effect");

  const report = (await h.call("runtime.memory", { limit: 1 })).idempotency;
  assert.ok(report.hits >= 1, "the replay is counted, so the report can say the cache earned its memory");

  // A request with no key is never cached: two sends of the same params, unkeyed, are two requests
  // and the cache stays empty. This is the half of the contract that keeps ordinary traffic out of
  // the cache - the bound is spent on retries, not on every call the app makes.
  const before = report.entries;
  await call(h, "sessions.destroyForCwd", { cwd: CWD });
  await call(h, "sessions.destroyForCwd", { cwd: CWD });
  const after = (await h.call("runtime.memory", { limit: 1 })).idempotency;
  assert.equal(after.entries, before, "an unkeyed request adds no cache entry");
});

test("answers expire on a clock, not only when a new key arrives", async (t) => {
  // Expiry on the beat is the point: a cache that pruned itself when a *new* key arrived kept every
  // answer of a busy hour in a process that had since gone quiet, because the arrival of a new key is
  // exactly the traffic a quiet process does not have.
  const h = await host(t);
  for (let i = 0; i < 20; i += 1) await call(h, "sessions.destroyForCwd", { cwd: `${CWD}-${i}` }, `aging-${i}`);
  const before = (await h.call("runtime.memory", { limit: 1 })).idempotency;
  assert.ok(before.entries >= 20, "the answers are cached");

  // White-box on purpose: expiry is a clock, and the alternative is a ten-minute test. The beat calls
  // the same method with the same arguments.
  h.host.expireIdempotency(Date.now() + RUNTIME_IDEMPOTENCY_RETENTION_MS + 1_000);

  const after = (await h.call("runtime.memory", { limit: 1 })).idempotency;
  assert.equal(after.entries, 0, "the entries are gone");
  assert.equal(after.bytes, 0, "and their bytes are subtracted, not forgotten");
  assert.ok(after.expired >= 20, "the report says how many expired");
});

test("the report's limits are the limits the process applies", async (t) => {
  const h = await host(t);
  const memory = await h.call("runtime.memory", { limit: 1 });
  const status = await h.call("status", {});
  assert.equal(memory.idempotency.maxKeys, memory.limits.idempotency.maxKeys, "one source for the bound");
  assert.equal(memory.idempotency.maxValueBytes, memory.limits.idempotency.maxValueBytes, "including the per-answer ceiling");
  assert.equal(memory.replay.maxFrameBytes, status.replay.maxFrameBytes, "and the replay ceiling, in both reports");
  assert.equal(memory.replay.maxBytes, status.replay.maxBytes);
  assert.equal(memory.replay.maxEvents, status.replay.maxEvents);
  assert.ok(memory.idempotency.maxValueBytes > 0, "a per-answer ceiling exists by default");
});
