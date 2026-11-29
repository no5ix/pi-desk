/**
 * The version of the bytes a file holds, in one place.
 *
 * The editor saves against a version: the read reports the file's version, and the
 * write is refused when the disk no longer holds that version — that is the whole of
 * the external-modification protection, so the two ends must compute it the same way
 * and carry it without loss.
 *
 * The shape this replaced is why the editor kept reporting a save of its own as an
 * outside change. A file's modification time is a float: `stats.mtimeMs` carries the
 * sub-millisecond fraction APFS and ext4 store, and the two ways the app printed it do
 * not agree. The read answered with `stat.mtime.toISOString()` — a Date Node builds by
 * **rounding** that float — and the write answered with `new Date(result.mtimeMs).toISOString()`,
 * which **truncates** it. The guard then compared the fresh stat's `Math.round(mtimeMs)`
 * with `Date.parse(the string the client echoed back)`.
 *
 * On a file whose fraction is .5 or more, the write's own answer named `trunc` and the
 * guard answered `trunc + 1` for the same unchanged bytes: the save that had just
 * succeeded made the *next* save a 409, and the app told the reader the file had changed
 * on disk when the only thing that had touched it was their own save. A fraction below
 * .5 answered "equal", which is why the report named some files and never others — and
 * why a hand-written probe whose fraction was .2 did not reproduce it.
 *
 * A version string computed by the server and echoed verbatim has no arithmetic to
 * lose. It is compared by equality, never derived, and the number kept beside it
 * (`mtimeMs`) is used for ordering only — which way a pair of answers is newer — where
 * a rounding difference is harmless.
 */

/** The wire stamp: what a read reports about the bytes it returned. */
export interface FileStamp {
  /** The exact version of the bytes. Opaque: compared by equality, never parsed. */
  version: string;
  /** Whole milliseconds of the modification time, for ordering only. */
  mtimeMs: number;
  /** The size in bytes, the version's partner. */
  size: number;
}

/**
 * The version of a file from its modification time and size.
 *
 * Base-36, so a stamp stays short in a log line and a request body. `Math.trunc`, not
 * `Math.round`: every producer of a stamp goes through here, so the digits never meet a
 * second rounding rule, and a stamp derived from a string that already lost its
 * fraction stays equal to the stamp the file answers with.
 */
export function fileVersion(mtimeMs: number, size: number): string {
  return `v${Math.trunc(mtimeMs).toString(36)}.${Math.trunc(size).toString(36)}`;
}

/** The stamp from a `fs.Stats`-shaped stat. Accepts anything with the two fields. */
export function stampFromStat(stat: { mtimeMs: number; size: number }): FileStamp {
  const mtimeMs = Math.trunc(stat.mtimeMs);
  const size = Math.trunc(stat.size);
  return { version: fileVersion(mtimeMs, size), mtimeMs, size };
}

/**
 * Ordering of two stamps, newest first. `null` for a pair that cannot be ordered (a
 * file that is gone, a payload with no stamp), which every caller reads as "unknown"
 * and answers by keeping what it has. A stamp's order is its modification time; the
 * `version` string is for equality, never for comparing.
 */
export function compareStamps(a: StampLike | null, b: StampLike | null): number | null {
  if (!a || !b) return null;
  return a.mtimeMs - b.mtimeMs;
}

/**
 * The modification time as the app prints it on the wire.
 *
 * `stats.mtimeMs` is a float — APFS and ext4 store sub-millisecond fractions — and the
 * two forms the app used to print it disagree: `stat.mtime.toISOString()` is a Date Node
 * builds by **rounding** the float, `new Date(stat.mtimeMs).toISOString()` **truncates**
 * it. A save base printed one way and checked the other is a one-millisecond
 * disagreement about an unchanged file, and the app called that an outside modification.
 *
 * One function, one form: the rounded millisecond, which is what `stat.mtime` has always
 * said. Every endpoint that names a file's modification time — the read, the meta,
 * the watcher's frame, a write's answer — prints it here, so the value a client saves
 * against is the value the server checks.
 */
export function mtimeIso(mtimeMs: number): string {
  return new Date(Math.round(mtimeMs)).toISOString();
}

/**
 * The shape a stamp comparison needs: a version and a modification time. `FileStamp`
 * is the full thing; a caller that holds a save base with no `size` on it (the editor's
 * machine) is compared by the same rule, and making the rule ask for `size` would force
 * every one of them to invent a byte count it never uses.
 */
export type StampLike = { version?: string | null; mtimeMs: number };

/**
 * Whether a stamp describes a file at least as new as the one the editor is saving
 * against. Used by the save machine to refuse an answer that arrived late: a read
 * issued before the last save completed reports bytes the disk no longer holds, and
 * letting it move the base backwards is what made the *next* save a conflict.
 */
export function stampIsNotOlderThan(candidate: StampLike | null, base: StampLike | null): boolean {
  if (!candidate) return false;
  if (!base) return true;
  // A real version string is the disk's own name for its bytes: equal names, equal
  // file, no ordering to argue about. A *missing* version is not a shared name — two
  // stamps with no version are two moments, and only their times say which is which.
  if (candidate.version && candidate.version === base.version) return true;
  const order = compareStamps(candidate, base);
  return order === null ? false : order >= 0;
}
