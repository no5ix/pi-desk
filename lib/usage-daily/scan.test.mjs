import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { scanSessionUsage, scanUsageTail } from "./scan.ts";

// The chart's numbers come from reading pi's own usage records out of a
// transcript, from a byte offset, and never twice. Every rule that decides what
// a day's bar says is pinned here on fixtures, so a change to the reader is a
// change to the chart's meaning and has to be said out loud.

const dir = mkdtempSync(join(tmpdir(), "pi-usage-scan-"));
let counter = 0;

function fixture(lines) {
  const path = join(dir, `session-${String(counter++)}.jsonl`);
  writeFileSync(path, lines.join("\n") + "\n", "utf8");
  return path;
}

const header = (id = "s-1") => JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-11-03T10:00:00.000Z", cwd: "/code/app" });

/** Local timestamps, so the day each record lands on is the fixture's day here. */
const stamp = (y, m, d, h = 12) => new Date(y, m - 1, d, h).toISOString();

const user = (id, at, text = "do the thing") => JSON.stringify({
  type: "message", id, parentId: null, timestamp: at,
  message: { role: "user", content: [{ type: "text", text }], timestamp: new Date(at).getTime() },
});

const assistant = (id, parentId, at, usage) => JSON.stringify({
  type: "message", id, parentId, timestamp: at,
  message: { role: "assistant", content: [], model: "m", provider: "p", timestamp: new Date(at).getTime(), usage },
});

const usage = { input: 100, output: 20, cacheRead: 5000, cacheWrite: 700, cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10 } };

test("a day's bar is input plus output of every record that carries usage, and nothing else", async () => {
  const at = stamp(2026, 11, 3);
  const path = fixture([
    header(),
    user("u1", at),
    assistant("a1", "u1", at, usage),
    JSON.stringify({ type: "usage", id: "w1", parentId: "a1", timestamp: at, kind: "cache_warm", provider: "p", model: "m", usage: { input: 5, output: 1, cacheRead: 900, cacheWrite: 0 } }),
    JSON.stringify({ type: "compaction", id: "c1", parentId: "w1", timestamp: at, summary: "s", firstKeptEntryId: "u1", tokensBefore: 10, usage: { input: 30, output: 3 } }),
    JSON.stringify({ type: "branch_summary", id: "b1", parentId: "c1", timestamp: at, fromId: "u1", summary: "s", usage: { input: 4, output: 2 } }),
    JSON.stringify({ type: "model_change", id: "m1", parentId: "b1", timestamp: at, provider: "p", modelId: "m" }),
  ]);
  const scan = await scanSessionUsage(path);
  // 100 + 5 + 30 + 4, and 20 + 1 + 3 + 2. `cacheRead`/`cacheWrite` are the same
  // tokens sent again: counting them would inflate a bar for doing nothing.
  assert.deepEqual([...scan.days], [["2026-11-3", { input: 139, output: 26 }]]);
  assert.equal(scan.records, 4);
  assert.equal(scan.unattributed, 0);
  assert.equal(scan.offset, readFileSync(path).length, "a whole file is scanned to its last byte");
});

test("a tool result's usage counts, and a user message's never does", async () => {
  const at = stamp(2026, 11, 3);
  const path = fixture([
    header(),
    user("u1", at, "read the usage docs"),
    assistant("a1", "u1", at, { input: 10, output: 1 }),
    JSON.stringify({ type: "message", id: "t1", parentId: "a1", timestamp: at, message: { role: "toolResult", toolCallId: "call-1", content: [], usage: { input: 7, output: 2 } } }),
  ]);
  const scan = await scanSessionUsage(path);
  assert.deepEqual([...scan.days], [["2026-11-3", { input: 17, output: 3 }]]);
});

test("a prompt whose text mentions usage is not a usage record", async () => {
  const at = stamp(2026, 11, 3);
  const path = fixture([
    header(),
    user("u1", at, 'the line {"usage":{"input":999999,"output":999999}} is in my file, explain it'),
  ]);
  const scan = await scanSessionUsage(path);
  assert.equal(scan.days.size, 0);
  assert.equal(scan.records, 0);
  assert.equal(scan.offset, readFileSync(path).length, "the cheap gate never skips bytes the resume needs");
});

test("each record lands on the day its own timestamp names, across midnight", async () => {
  const late = stamp(2026, 11, 3, 23);
  const justAfter = stamp(2026, 11, 4, 0);
  const path = fixture([
    header(),
    assistant("a1", null, late, { input: 40, output: 5 }),
    assistant("a2", "a1", justAfter, { input: 6, output: 1 }),
  ]);
  const scan = await scanSessionUsage(path);
  assert.deepEqual([...scan.days].sort(), [["2026-11-3", { input: 40, output: 5 }], ["2026-11-4", { input: 6, output: 1 }]]);
});

test("a record with no timestamp is reported, not guessed onto today", async () => {
  const path = fixture([
    header(),
    JSON.stringify({ type: "message", id: "a1", parentId: null, message: { role: "assistant", content: [], usage: { input: 50, output: 5 } } }),
  ]);
  const scan = await scanSessionUsage(path);
  assert.equal(scan.days.size, 0);
  assert.equal(scan.records, 0);
  assert.equal(scan.unattributed, 1);
});

test("a resume reads only the bytes appended after the offset, so nothing is counted twice", async () => {
  const at = stamp(2026, 11, 3);
  const path = fixture([header(), assistant("a1", null, at, { input: 100, output: 10 })]);
  const first = await scanSessionUsage(path);
  assert.deepEqual([...first.days], [["2026-11-3", { input: 100, output: 10 }]]);

  const next = JSON.stringify({
    type: "message", id: "a2", parentId: "a1", timestamp: stamp(2026, 11, 4),
    message: { role: "assistant", content: [], usage: { input: 7, output: 3 } },
  });
  writeFileSync(path, readFileSync(path, "utf8") + next + "\n", "utf8");

  const second = await scanUsageTail(path, first.offset);
  assert.deepEqual([...second.days], [["2026-11-4", { input: 7, output: 3 }]], "the new bytes only; the first day is not read again");
  assert.equal(second.records, 1);

  const third = await scanUsageTail(path, second.offset);
  assert.equal(third.days.size, 0, "a file that did not move adds nothing, however often it is swept");
  assert.equal(third.records, 0);
  assert.equal(third.offset, second.offset);
});

test("a half-written last line is left for the next pass, whole", async () => {
  const at = stamp(2026, 11, 3);
  const path = join(dir, "partial.jsonl");
  const whole = assistant("a1", null, at, { input: 11, output: 2 });
  const tail = assistant("a2", "a1", stamp(2026, 11, 4), { input: 88, output: 4 });
  // The writer was mid-append: the last line has no newline and is cut in half.
  writeFileSync(path, `${header()}\n${whole}\n${tail.slice(0, 40)}`, "utf8");

  const first = await scanUsageTail(path, 0);
  assert.deepEqual([...first.days], [["2026-11-3", { input: 11, output: 2 }]]);
  assert.ok(first.offset < readFileSync(path).length, "the offset stops before the bytes of an unfinished line");

  writeFileSync(path, readFileSync(path, "utf8") + tail.slice(40) + "\n", "utf8");
  const second = await scanUsageTail(path, first.offset);
  assert.deepEqual([...second.days], [["2026-11-4", { input: 88, output: 4 }]], "the finished line is read once, on the pass that completes it");
});

test("a record spanning many chunks is one record, and the offset lands on its newline", async () => {
  const at = stamp(2026, 11, 3);
  // A content block far past the reader's 64 KiB chunk, the shape of a real
  // file: one assistant message of a written file is often megabytes.
  const big = "x".repeat(300_000);
  const path = fixture([
    header(),
    JSON.stringify({
      type: "message", id: "a1", parentId: null, timestamp: at,
      message: { role: "assistant", content: [{ type: "text", text: big }], usage: { input: 1234, output: 56 } },
    }),
  ]);
  const scan = await scanSessionUsage(path);
  assert.equal(scan.records, 1);
  assert.deepEqual([...scan.days], [["2026-11-3", { input: 1234, output: 56 }]]);
  assert.equal(scan.offset, readFileSync(path).length);
});

test("a malformed line is skipped, and the file keeps being read past it", async () => {
  const at = stamp(2026, 11, 3);
  const path = fixture([
    header(),
    "{ not json",
    assistant("a1", null, at, { input: 3, output: 1 }),
  ]);
  const scan = await scanSessionUsage(path);
  assert.deepEqual([...scan.days], [["2026-11-3", { input: 3, output: 1 }]]);
});
