import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const {
  compareStamps,
  fileVersion,
  stampFromStat,
  stampIsNotOlderThan,
} = await jiti.import("./file-version-stamp.ts");

/**
 * The version the editor saves against.
 *
 * The report this module exists for: the editor said "the file changed on disk. Reload
 * it before saving." after a save the editor itself had made, on a file nobody else
 * touched. The read answered with `stat.mtime.toISOString()`, the client echoed that
 * string, and the write compared `Math.round(stat.mtimeMs)` against `Date.parse(it)`.
 *
 * Those are not the same number, and the probe in this file is the proof. A file's
 * modification time carries sub-millisecond digits on APFS; `Date` prints milliseconds
 * (rounding the fraction) and its time clip truncates. `Math.round` of the raw value
 * and the parsed string differ by one whenever the fraction is .5 or more, so every
 * such file was a conflict the moment the editor saved it a second time.
 *
 * The fix is not a wider tolerance. The version is a string the server computes and
 * the client echoes verbatim, compared for **equality**; the number is kept only to
 * order two answers, where a one-millisecond difference decides nothing that matters.
 */

test("a version is stable for the same bytes at the same moment", () => {
  const a = fileVersion(1_795_962_892_900.9756, 2048);
  const b = fileVersion(1_795_962_892_900.9756, 2048);
  assert.equal(a, b, "the same facts answer with the same version");
  assert.notEqual(fileVersion(1_795_962_892_900.9756, 2049), a, "a byte more is a different version");
  assert.notEqual(fileVersion(1_795_962_892_901, 2048), a, "a millisecond more is a different version");
});

test("the two ways the app printed a modification time did not agree", () => {
  // Measured, and the whole of the bug. `stats.mtimeMs` is a float; the read printed it
  // through `stat.mtime` (a Date Node builds by **rounding**), the write printed it
  // through `new Date(mtimeMs)` (which **truncates**), and the guard compared
  // `Math.round(mtimeMs)` with `Date.parse(the echoed string)`.
  const mtimeMs = 1_795_962_892_900.9756;
  const readShape = new Date(Math.round(mtimeMs)).toISOString();
  const writeShape = new Date(mtimeMs).toISOString();
  assert.equal(readShape, "2026-11-29T14:34:52.901Z", "the read's string is the rounded millisecond");
  assert.equal(writeShape, "2026-11-29T14:34:52.900Z", "the write's string is the truncated one");
  assert.notEqual(readShape, writeShape, "one file, one instant, two answers");

  // The guard, on the base the write's own answer produced:
  const baseMtimeMs = Date.parse(writeShape);
  assert.notEqual(Math.round(mtimeMs), Math.round(baseMtimeMs), "which is where the 409 came from");

  const stamp = stampFromStat({ mtimeMs, size: 2048 });
  assert.equal(stamp.mtimeMs, Math.trunc(mtimeMs), "the stamp's number is whole, and named as such");
  assert.equal(stamp.version, fileVersion(Math.trunc(mtimeMs), 2048), "and the version is built from it");
});

test("a stamp is built from a stat and answers with three facts", () => {
  const stamp = stampFromStat({ mtimeMs: 1_000.4, size: 7 });
  assert.deepEqual(stamp, { version: fileVersion(1_000, 7), mtimeMs: 1_000, size: 7 });
  assert.match(stamp.version, /^v/, "a version is namespaced, so a payload cannot be mistaken for one");
});

test("two files that share a millisecond and a size share a version", () => {
  // Honest about the collision: the version is (truncated mtime, size), so a file
  // written twice inside one millisecond with the same byte count is one version. The
  // editor's protection is against *a save it did not make*, and the window in which
  // this loses is a millisecond wide. It is recorded here so nobody reads the version
  // as a content hash.
  assert.equal(fileVersion(500, 12), fileVersion(500, 12));
});

test("ordering of two stamps is their time, and the version is for equality", () => {
  assert.ok(compareStamps({ version: "v2", mtimeMs: 20 }, { version: "v1", mtimeMs: 10 }) > 0);
  assert.ok(compareStamps({ version: "v1", mtimeMs: 10 }, { version: "v2", mtimeMs: 20 }) < 0);
  assert.equal(compareStamps(null, { version: "v1", mtimeMs: 10 }), null, "a pair that cannot be ordered is no answer");
  assert.equal(compareStamps({ version: "v1", mtimeMs: 10 }, null), null);
});

test("a base is never moved to an older stamp, and equal versions always pass", () => {
  const base = { version: "v5", mtimeMs: 500, size: 20 };
  assert.equal(stampIsNotOlderThan({ version: "v5", mtimeMs: 500 }, base), true, "the same version is not older");
  assert.equal(stampIsNotOlderThan({ version: "v6", mtimeMs: 501 }, base), true);
  assert.equal(stampIsNotOlderThan({ version: "v4", mtimeMs: 499 }, base), false, "a late read cannot move the base back");
  assert.equal(stampIsNotOlderThan(null, base), false, "no stamp is no news");
  assert.equal(stampIsNotOlderThan({ version: "v1", mtimeMs: 1 }, null), true, "any stamp is newer than no base");
});

test("a one-millisecond rounding difference decides nothing but ordering", () => {
  // The two print forms of one instant, as the two endpoints of the conversation used to
  // answer with them. The version string is what a write is checked against, and the
  // ordering accepts either form as "not older", so a save's own confirmation never
  // moves the base backwards and never meets a refusal.
  const raw = 1_795_962_892_900.9756;
  const fromStat = stampFromStat({ mtimeMs: raw, size: 30 });
  const writeShapeMs = Date.parse(new Date(raw).toISOString());
  const fromRoundTrip = { version: fileVersion(writeShapeMs, 30), mtimeMs: writeShapeMs, size: 30 };
  assert.equal(fromStat.mtimeMs, Math.trunc(raw));
  assert.equal(writeShapeMs, Math.trunc(raw), "the write's print form is the truncated instant");
  assert.equal(fromStat.version, fromRoundTrip.version, "and the version of that instant is one string");
  assert.equal(stampIsNotOlderThan(fromRoundTrip, fromStat), true, "so the confirmation is never read as the file moving backwards");

  // The old guard, for the record, on the same two numbers.
  assert.notEqual(Math.round(raw), Math.round(writeShapeMs), "which is where the 409 came from");
});
