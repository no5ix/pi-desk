import assert from "node:assert/strict";
import test from "node:test";

import {
  BYTE_MEASURE_NODE_BUDGET,
  BYTE_MEASURE_STRING_WINDOW,
  ESTIMATE_ENVELOPE_BYTES,
  estimateEntryBytes,
  estimateValueBytes,
  stringBytes,
  utf8Length,
  v8StringBytes,
} from "./byte-estimate.ts";

/**
 * The estimator the runtime's byte bounds are made of.
 *
 * These assertions are not decoration. Every byte bound in the runtime process - the replay
 * window's total and per-event ceilings (`runtime/events.ts`), the idempotency cache
 * (`runtime/host.ts`) - is compared against a number produced here, on payloads whose size is the
 * reason the bounds exist: tool outputs, base64 images, transcripts.
 *
 * The contract is **conservative, and cheap**: an estimate never under-counts the content, it
 * charges a two-byte string as two bytes per character, it never allocates a copy of what it
 * measures (no `JSON.stringify`), it costs a cycle a constant, and one measurement of one huge
 * string is bounded in work by sampling a head window. Over-counting is allowed and deliberate -
 * above the sampling window a plain ASCII string is charged the wide (two-byte) representation,
 * because a 40 MB transcript tail with one CJK character in it *is* a two-byte string on the heap.
 * Under-counting is the failure that turns a byte budget into a lie.
 */

test("utf8Length counts bytes, not characters", () => {
  assert.equal(utf8Length(""), 0);
  assert.equal(utf8Length("abc"), 3);
  assert.equal(utf8Length("é"), 2);
  assert.equal(utf8Length("ümlaut"), 7);
  // Three bytes each: the CJK case a transcript of this app is full of.
  assert.equal(utf8Length("会话"), 6);
  assert.equal(utf8Length("こんにちは"), 15);
  // Four bytes each: the astral plane. The lead surrogate carries the whole cost, its trail none.
  assert.equal(utf8Length("🧨"), 4);
  assert.equal(utf8Length("a🧨b"), 6);
  // An unpaired lead surrogate is counted as the sequence it starts. It must not throw.
  assert.equal(utf8Length("\uD83D"), 4);
  assert.equal(utf8Length("\uDE00"), 3);
});

test("v8StringBytes charges the representation the heap uses, not the wire's", () => {
  // Latin1 storage: one byte per char, exactly, under the sampling window.
  assert.equal(v8StringBytes("tool_output_" + "x".repeat(1000)), 1012);
  // One wide character anywhere makes the whole string two-byte: the test is "any char over 0xff".
  assert.equal(v8StringBytes("a".repeat(1000) + "会"), 2002);
  assert.equal(v8StringBytes("会话".repeat(500)), 2000);
  // Above the window the estimate is scaled from a head sample, and takes the wide cost: the
  // conservative direction, stated as a range rather than an exact number.
  const long = 10 * BYTE_MEASURE_STRING_WINDOW;
  assert.equal(v8StringBytes("x".repeat(long)), long * 2);
  assert.equal(v8StringBytes("会".repeat(long)), long * 2);
  // The cost of one string is **linear** in that string on both sides of the window. The first
  // version of the long branch scaled the window's own length ratio and squared the input: a 40 MB
  // string answered as 859 GB, which put every large frame over the replay ceiling and every large
  // answer out of the idempotency cache. 100 MB of ASCII is 200 MB, not 1000 terabytes.
  const huge = 100 * 1024 * 1024;
  assert.equal(v8StringBytes("x".repeat(huge)), huge * 2);
  assert.equal(v8StringBytes(""), 0);
});

test("stringBytes takes the dearer of wire and heap, so a bound never under-counts", () => {
  // CJK: three wire bytes beat two heap bytes, so the wire cost is taken.
  assert.equal(stringBytes("会话".repeat(500)), 3000);
  // ASCII under the window: one byte per char on both axes.
  assert.equal(stringBytes("x".repeat(1000)), 1000);
  // ASCII above the window: the scaled wide heap cost wins over the wire cost.
  const long = "x".repeat(BYTE_MEASURE_STRING_WINDOW * 4);
  assert.equal(stringBytes(long), long.length * 2);
  for (const length of [0, 1, 63, 64, 1023, 1024, 8191, 8192, 100_000, 1_000_000]) {
    const text = "x".repeat(length);
    assert.ok(stringBytes(text) >= utf8Length(text), `${length}: the estimate must cover the wire bytes`);
  }
});

test("one huge string is measured by sampling, and the estimate stays in the documented band", () => {
  const content = 40 * 1024 * 1024;
  const narrow = "y".repeat(content);
  const estimate = stringBytes(narrow);
  // Never below the content, and at most the documented two-byte charge for it.
  assert.ok(estimate >= content, `a 40 MB string must not estimate small: ${estimate}`);
  assert.ok(estimate <= content * 2 + 64, `the scaled estimate is bounded: ${estimate}`);
  // Per character, a wide string is dearer than a narrow one of the same length.
  const same = 100_000;
  assert.ok(stringBytes("会".repeat(same)) > stringBytes("y".repeat(same)));
});

test("containers cost their shell, their keys, their slots, and a bounded number of nodes", () => {
  const small = estimateValueBytes({ type: "text", text: "short" });
  assert.ok(small > 5 + 5 + 8 + 8, "keys and values are charged");
  assert.ok(small < 500, "a three-field object is not a kilobyte of overhead");

  const many = estimateValueBytes(Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`k${i}`, i])));
  const few = estimateValueBytes(Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${i}`, i])));
  assert.ok(many > few, "more nodes cost more");

  // The node budget bounds the *work*, and the walk's scaling keeps the estimate over the content.
  const rows = Array.from({ length: 500_000 }, (_, i) => ({ i, s: "x".repeat(40) }));
  const content = 500_000 * 40;
  const walked = estimateValueBytes(rows);
  assert.ok(walked >= content, `content bytes are charged, so the ceiling cannot under-count: ${walked}`);
  assert.ok(walked <= content * 2, `the queue is priced at the sampled average, not at a scaled fact: ${walked}`);
  // A flat array of strings, which is what a big tool result's content list is.
  const strings = Array.from({ length: 100_000 }, () => "y".repeat(80));
  const stringBytesTotal = 100_000 * 80;
  const flat = estimateValueBytes(strings);
  assert.ok(flat >= stringBytesTotal, `the content is charged: ${flat}`);
  assert.ok(flat <= stringBytesTotal * 1.5, `the sample is the right shape: ${flat}`);
  assert.ok(BYTE_MEASURE_NODE_BUDGET >= 1_000, "the budget has to be large enough to sample from");
});

test("cycles cost a constant, not the process's stack", () => {
  const node = { name: "loop", children: [] };
  node.children.push(node);
  node.self = node;
  const estimate = estimateValueBytes(node);
  assert.ok(Number.isFinite(estimate));
  assert.ok(estimate < 1_000, `a cycle must not recurse: ${estimate}`);

  const a = [];
  const b = [a];
  a.push(b);
  assert.ok(Number.isFinite(estimateValueBytes(a)));
});

test("primitives: numbers and booleans cost a slot, nullish and non-serialisable cost nothing", () => {
  assert.equal(estimateValueBytes(null), 0);
  assert.equal(estimateValueBytes(undefined), 0);
  assert.equal(estimateValueBytes(true), 8);
  assert.equal(estimateValueBytes(42), 8);
  // A function or a symbol carries no serialisable content, and the runtime's payloads never hold
  // one: the estimator is for JSON-shaped frames, and it says so by costing these nothing.
  assert.equal(estimateValueBytes(() => 0), 0);
  assert.equal(estimateValueBytes(Symbol("x")), 0);
  // A Date is an object with no enumerable own keys: the shell only.
  assert.ok(estimateValueBytes(new Date()) >= 0);
});

test("the leaf content is charged at depth, so a wrapper cannot hide a big payload", () => {
  let deep = { leaf: "z".repeat(100_000) };
  for (let i = 0; i < 400; i += 1) deep = { child: deep };
  const estimate = estimateValueBytes(deep);
  assert.ok(estimate >= 100_000, `the leaf's content is charged at depth: ${estimate}`);
  assert.ok(Number.isFinite(estimate));
});

test("estimateEntryBytes adds the envelope, which is what a bound is compared against", () => {
  assert.equal(estimateEntryBytes(null), ESTIMATE_ENVELOPE_BYTES);
  const payload = { type: "tool_update", toolCallId: "t1", text: "a".repeat(50_000) };
  const estimate = estimateEntryBytes(payload);
  // 50 000 ASCII characters over the sampling window are charged the wide representation: the
  // conservative direction the module documents. A bound of 1 MiB therefore holds a payload of
  // about half that in ASCII, and the report says the estimate is an estimate.
  assert.ok(estimate > 100_000, `the payload dominates: ${estimate}`);
  assert.ok(estimate < 110_000, `the overhead is a shell, not a copy: ${estimate}`);
});
