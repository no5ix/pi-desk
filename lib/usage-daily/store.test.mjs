import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  dailyUsageStats,
  forgetDailyUsageStore,
  getDailyUsage,
  readDailyUsage,
  rebuildDailyUsage,
  refreshDailyUsage,
  shrinkDailyUsageStore,
} from "./store.ts";
import { scanSessionUsage } from "./scan.ts";

// The store is the reason the chart can answer an arbitrary month without
// reading a machine's transcripts again. Everything that makes its numbers
// trustworthy is pinned here: a period answers every day in it, a second sweep
// adds nothing, an append grows exactly the day it belongs to, a rewritten or
// deleted transcript is reconciled, a restart answers from the file, and an old
// period is answered from the store rather than by re-reading the world.

const roots = [];

function env() {
  const root = mkdtempSync(join(tmpdir(), "pi-usage-store-"));
  roots.push(root);
  const sessionsDir = join(root, "sessions");
  mkdirSync(join(sessionsDir, "proj"), { recursive: true });
  return { agentDir: root, sessionsDir, storePath: join(root, "pi-web", "usage-daily.json") };
}

test.after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** Local midnights, so the fixtures land in the days the store buckets them into. */
const today = (() => {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
})();
const midnight = (offset) => new Date(today.getFullYear(), today.getMonth(), today.getDate() + offset);
const dayKey = (offset) => {
  const day = midnight(offset);
  return `${day.getFullYear()}-${day.getMonth() + 1}-${day.getDate()}`;
};
const stamp = (offset, hour = 12) => new Date(midnight(offset).getFullYear(), midnight(offset).getMonth(), midnight(offset).getDate(), hour).toISOString();

function assistant(id, at, input, output, parentId = null) {
  return JSON.stringify({
    type: "message", id, parentId, timestamp: at,
    message: { role: "assistant", content: [], model: "m", provider: "p", timestamp: new Date(at).getTime(), usage: { input, output, cacheRead: 900, cacheWrite: 12 } },
  });
}

function sessionFile(options, id, lines) {
  const path = join(options.sessionsDir, "proj", `${id}.jsonl`);
  writeFileSync(path, [
    JSON.stringify({ type: "session", version: 3, id, timestamp: lines.at, cwd: "/code/app" }),
    ...lines.records,
  ].join("\n") + "\n", "utf8");
  return path;
}

function writeSession(options, id, records, at = stamp(0)) {
  return sessionFile(options, id, { at, records });
}

const readDays = (response) => Object.fromEntries(
  response.days.filter((day) => day.input + day.output > 0).map((day) => [day.key, day.input + day.output]),
);

test("a period answers every day in it, including the days nothing ran", async () => {
  const options = env();
  writeSession(options, "quiet", [assistant("a1", stamp(-2), 100, 40)]);
  const response = await getDailyUsage(
    new Date(midnight(-6)).getTime(),
    new Date(midnight(1)).getTime(),
    options,
  );
  assert.equal(response.days.length, 7, "six days back through today is seven bars");
  assert.deepEqual(response.days.map((day) => day.key), [-6, -5, -4, -3, -2, -1, 0].map(dayKey));
  assert.deepEqual(readDays(response), { [dayKey(-2)]: 140 });
  assert.equal(response.totals.input, 100);
  assert.equal(response.totals.output, 40);
  assert.equal(response.totals.total, 140);
  assert.equal(response.max, 140);
  assert.equal(response.peakKey, dayKey(-2));
  for (const day of response.days) {
    assert.equal(day.at, midnight(response.days.indexOf(day) - 6).getTime(), "a day is answered at its own local midnight");
  }
});

test("sweeping again, however often, changes nothing", async () => {
  const options = env();
  writeSession(options, "steady", [assistant("a1", stamp(-1), 60, 9), assistant("a2", stamp(0), 5, 1, "a1")]);
  const first = await getDailyUsage(new Date(midnight(-3)).getTime(), new Date(midnight(1)).getTime(), options);
  const snapshot = readDays(first);
  for (let pass = 0; pass < 4; pass += 1) {
    const again = await getDailyUsage(new Date(midnight(-3)).getTime(), new Date(midnight(1)).getTime(), { ...options, force: true });
    assert.deepEqual(readDays(again), snapshot, `sweep ${String(pass + 1)} counted the same records again`);
  }
});

test("an append grows exactly the day its record belongs to", async () => {
  const options = env();
  const path = writeSession(options, "active", [assistant("a1", stamp(-1), 100, 10)]);
  const before = await getDailyUsage(new Date(midnight(-2)).getTime(), new Date(midnight(1)).getTime(), options);
  assert.deepEqual(readDays(before), { [dayKey(-1)]: 110 });

  const bytes = readFileSync(path, "utf8");
  writeFileSync(path, bytes + assistant("a2", stamp(0), 7, 3, "a1") + "\n", "utf8");
  const after = await getDailyUsage(new Date(midnight(-2)).getTime(), new Date(midnight(1)).getTime(), { ...options, force: true });
  assert.deepEqual(readDays(after), { [dayKey(-1)]: 110, [dayKey(0)]: 10 }, "yesterday's bar is untouched by today's work");
});

test("a session active across many sweeps is counted once, to the byte", async () => {
  const options = env();
  const path = writeSession(options, "chatty", [assistant("a1", stamp(0), 1, 1)]);
  const from = new Date(midnight(-1)).getTime();
  const to = new Date(midnight(1)).getTime();
  let total = 2;
  for (let step = 1; step <= 6; step += 1) {
    const bytes = readFileSync(path, "utf8");
    writeFileSync(path, bytes + assistant(`a${String(step + 1)}`, stamp(0), 10, 5, "a1") + "\n", "utf8");
    total += 15;
    const response = await getDailyUsage(from, to, { ...options, force: true });
    assert.equal(response.totals.total, total, `after ${String(step)} appends the store has seen ${String(total)} tokens, nothing more`);
  }
  // The store's answer is the whole file's answer, record for record.
  const direct = await scanSessionUsage(path);
  const whole = [...direct.days.values()].reduce((sum, day) => sum + day.input + day.output, 0);
  const response = await getDailyUsage(from, to, { ...options, force: true });
  assert.equal(response.totals.total, whole, "the incremental answer equals the full-file answer");
});

test("a restart answers from the persisted file, with the same numbers", async () => {
  const options = env();
  writeSession(options, "restart", [assistant("a1", stamp(-1), 250, 25), assistant("a2", stamp(0), 4, 4, "a1")]);
  const from = new Date(midnight(-2)).getTime();
  const to = new Date(midnight(1)).getTime();
  const first = await getDailyUsage(from, to, options);
  assert.ok(existsSync(options.storePath), "the aggregation is persisted, that being the point of it");
  const persisted = JSON.parse(readFileSync(options.storePath, "utf8"));
  const stored = Object.values(persisted.sources)[0];
  assert.ok(stored.offset >= stored.size, "a fully read transcript is remembered as fully read");

  forgetDailyUsageStore(options);
  // Before any sweep: the loaded file alone is the answer a restart sees first.
  const loaded = readDailyUsage(from, to, options);
  assert.deepEqual(readDays(loaded), readDays(first), "the file carries the history; a restart does not re-derive it");

  const swept = await getDailyUsage(from, to, options);
  assert.deepEqual(readDays(swept), readDays(first), "and the first sweep after it adds nothing");
});

test("a rewritten transcript is reconciled, not added to", async () => {
  const options = env();
  const path = writeSession(options, "rewritten", [assistant("a1", stamp(0), 1000, 100), assistant("a2", stamp(0), 500, 50, "a1")]);
  const from = new Date(midnight(-1)).getTime();
  const to = new Date(midnight(1)).getTime();
  const before = await getDailyUsage(from, to, options);
  assert.equal(before.totals.total, 1650);

  // pi rewrites a session file (a branch, a compaction, a repair). The file is
  // now smaller than the bytes already counted: its whole contribution starts over.
  writeSession(options, "rewritten", [assistant("a1", stamp(0), 1000, 100)]);
  assert.ok(statSync(path).size < 2000, "the rewrite really is shorter than what was counted");
  const after = await getDailyUsage(from, to, { ...options, force: true });
  assert.equal(after.totals.total, 1100, "the removed record left the totals; the kept one is counted once");
});

test("a deleted session leaves the totals it was in", async () => {
  const options = env();
  writeSession(options, "keeper", [assistant("a1", stamp(0), 20, 5)]);
  const gone = writeSession(options, "gone", [assistant("a1", stamp(0), 700, 300)]);
  const from = new Date(midnight(-1)).getTime();
  const to = new Date(midnight(1)).getTime();
  const before = await getDailyUsage(from, to, options);
  assert.equal(before.totals.total, 1025);
  rmSync(gone);
  const after = await getDailyUsage(from, to, { ...options, force: true });
  assert.equal(after.totals.total, 25, "a session the user deleted stops being spend the chart claims");
});

test("a store from another version is rebuilt from the transcripts, not shown as an error", async () => {
  const options = env();
  writeSession(options, "versioned", [assistant("a1", stamp(0), 30, 7)]);
  const from = new Date(midnight(-1)).getTime();
  const to = new Date(midnight(1)).getTime();
  await getDailyUsage(from, to, options);
  mkdirSync(join(options.storePath, ".."), { recursive: true });
  writeFileSync(options.storePath, JSON.stringify({ version: 999_999, sources: { "/nonexistent.jsonl": { size: 1, mtimeMs: 1, offset: 1, days: { "1999-1-1": { input: 10_000, output: 10_000 } } } } }), "utf8");
  forgetDailyUsageStore(options);
  const response = await getDailyUsage(from, to, options);
  assert.deepEqual(readDays(response), { [dayKey(0)]: 37 }, "a store this version cannot read is thrown away and rebuilt");
});

test("an old period is answered without reading the transcripts, and a cold store skips files that predate it", async () => {
  // A warm store: the file is known and its bytes have not moved, so a sweep for
  // any period at all costs one `stat` and no read at all.
  const options = env();
  writeSession(options, "recent", [assistant("a1", stamp(0), 500, 50)]);
  const recent = await getDailyUsage(new Date(midnight(-1)).getTime(), new Date(midnight(1)).getTime(), options);
  assert.equal(recent.totals.total, 550);

  // Three years back, 365 bars: no retention window.
  const from = new Date(midnight(-1095)).getTime();
  const to = from + 365 * 86_400_000;
  const old = await getDailyUsage(from, to, { ...options, force: true });
  assert.equal(old.days.length, 365, "an old year is 365 bars, not 30");
  assert.ok(old.days.every((day) => day.input === 0 && day.output === 0));
  assert.equal(dailyUsageStats(options).scannedFiles, 0, "a transcript whose bytes did not move was not read");

  // A cold store for the same old period: a transcript whose last activity
  // postdates the period is not a candidate for it, and is not read.
  const cold = env();
  writeSession(cold, "recent", [assistant("a1", stamp(0), 500, 50)]);
  const firstOld = await getDailyUsage(from, to, cold);
  assert.equal(firstOld.days.length, 365);
  assert.equal(firstOld.totals.total, 0);
  assert.equal(dailyUsageStats(cold).scannedFiles, 0, "a cold sweep for an old period reads nothing that postdates it");
  assert.equal(dailyUsageStats(cold).skippedFiles, 1);
});

test("a rebuild from source reproduces the incremental store exactly", async () => {
  const options = env();
  writeSession(options, "one", [assistant("a1", stamp(-3), 11, 1), assistant("a2", stamp(-1), 22, 2, "a1")]);
  writeSession(options, "two", [assistant("a1", stamp(-1), 33, 3)]);
  const from = new Date(midnight(-4)).getTime();
  const to = new Date(midnight(1)).getTime();
  const incremental = await getDailyUsage(from, to, options);
  const rebuilt = await rebuildDailyUsage(from, to, options);
  assert.deepEqual(readDays(rebuilt), readDays(incremental));
  assert.deepEqual(rebuilt.totals, incremental.totals);
});

test("the memory valve's drop is rebuilt from the sources on the next read, not shown as zero usage", async () => {
  // The pressure valve empties the derived totals while keeping the sources. The
  // sweep that follows skips a transcript whose bytes did not move, so without
  // a rebuild from the sources the dropped days would stay at zero for the life
  // of the process: "No tokens used in this period" over a period the
  // transcripts plainly filled.
  const options = env();
  writeSession(options, "pruned", [assistant("a1", stamp(-1), 400, 50), assistant("a2", stamp(0), 30, 5, "a1")]);
  const from = new Date(midnight(-2)).getTime();
  const to = new Date(midnight(1)).getTime();
  const before = await getDailyUsage(from, to, options);
  assert.equal(before.totals.total, 485);

  const freed = shrinkDailyUsageStore(0, options);
  assert.ok(freed > 0, "the valve really dropped the derived totals");

  // The next read must answer the same numbers without re-reading the transcripts.
  const after = readDailyUsage(from, to, options);
  assert.deepEqual(readDays(after), readDays(before), "the dropped totals come back from the sources");
  assert.deepEqual(after.totals, before.totals);

  // And a forced sweep over unchanged bytes still adds nothing.
  const swept = await getDailyUsage(from, to, { ...options, force: true });
  assert.deepEqual(readDays(swept), readDays(before));
});

test("a sweep younger than the TTL is reused, so rapid navigation costs nothing", async () => {
  const options = env();
  writeSession(options, "rapid", [assistant("a1", stamp(0), 9, 1)]);
  const from = new Date(midnight(-2)).getTime();
  const to = new Date(midnight(1)).getTime();
  await getDailyUsage(from, to, options);
  const first = dailyUsageStats(options).sweptAt;
  await refreshDailyUsage(from, to, options);
  await refreshDailyUsage(from, to, options);
  assert.equal(dailyUsageStats(options).sweptAt, first, "three reads in a row are one sweep");
});

test("a transcript whose mtime is moved back is still swept when its bytes moved", async () => {
  const options = env();
  const path = writeSession(options, "clock", [assistant("a1", stamp(0), 4, 1)]);
  const from = new Date(midnight(-1)).getTime();
  const to = new Date(midnight(1)).getTime();
  const before = await getDailyUsage(from, to, options);
  assert.equal(before.totals.total, 5);
  // Append, then set the mtime back to what the store recorded: size moved, so
  // the sweep must trust the bytes and not the clock.
  writeFileSync(path, readFileSync(path, "utf8") + assistant("a2", stamp(0), 6, 2, "a1") + "\n", "utf8");
  const recorded = statSync(path);
  utimesSync(path, new Date(recorded.atimeMs), new Date(midnight(0).getTime() - 3_600_000));
  const after = await getDailyUsage(from, to, { ...options, force: true });
  assert.equal(after.totals.total, 13, "a size change is enough: the mtime is not the only witness");
});
