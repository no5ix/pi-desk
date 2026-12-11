/**
 * The snapshot of a temp file (`Untitled-2`) that makes it comparable.
 *
 * A comparison is a pair of **paths**: `GET /api/files/compare` reads both sides from
 * disk, and the pair's tab id, its label and the pane's caption are all built from
 * paths. A temp file is a buffer with no path — its words live in the tab record and
 * in Monaco's model — so the comparison cannot name it, and the tab's menu had no
 * comparison row at all: the rows are the file rows, and a temp tab has no file.
 *
 * This module answers the one missing fact. It writes the buffer into a folder **the
 * app owns**, under the machine's temp root, and hands back the path the compare
 * route can read. The press that snapshots is the press the reader pressed: the
 * snapshot is taken from the tab's current buffer, so the pair is the bytes on screen.
 *
 * The folder is disposable by definition, so its grant is the run's
 * (`allowFileRootForRun`) and it is never written to the persisted allow-list: after a
 * restart the folder is recreated on the next press, and a comparison tab naming a
 * snapshot the restart dropped says the truth the compare route already says — "one of
 * the two files is no longer on disk", never a pane of an empty file.
 *
 * One file per temp tab, named from the tab's own index (`untitled-2.md`), so the tab
 * strip, the tab's label and the diff's caption all read alike. Pressing compare again
 * overwrites the same snapshot, which bounds the folder by the highest tab index in
 * use; `sweepTempCompareSnapshots` bounds a server that runs for a month.
 */
import { errorMessage } from "./errors.ts";
import { MAX_COMPARE_BYTES } from "./file-compare.ts";
import { isSaveableFileName } from "./save-untitled-file.ts";
import { allowFileRootForRun } from "./allowed-roots.ts";
import { toSlashPath } from "./paths.ts";
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The app's own folder for comparison snapshots, inside the machine's temp root. */
export const TEMP_COMPARE_DIR_NAME = "pi-web-compare";

/** A snapshot older than this is a buffer whose tab is long closed. */
export const TEMP_COMPARE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The folder the snapshots live in.
 *
 * The temp root is what `lib/allowed-roots.ts` calls an ephemeral root: a folder that
 * is recreated by definition, so a grant taken in it is never written down.
 */
export function tempCompareRoot(): string {
  return toSlashPath(join(tmpdir(), TEMP_COMPARE_DIR_NAME));
}

export type TempCompareWrite =
  | { ok: true; path: string }
  | { ok: false; code: "BAD_NAME" | "TOO_LARGE" | "FAILED"; message: string };

/**
 * Write one buffer into the app's compare folder and answer with its path.
 *
 * The name is validated by the same rule the save window uses (`isSaveableFileName`),
 * which refuses separators: the file lands in this folder and nowhere else, whatever a
 * client sends. The size cap is the comparison's own (`MAX_COMPARE_BYTES`), so a
 * snapshot is never bigger than a pair the compare route would read.
 */
export function writeTempCompareSnapshot(name: string, content: string): TempCompareWrite {
  const trimmed = (name ?? "").trim();
  if (!isSaveableFileName(trimmed)) {
    return { ok: false, code: "BAD_NAME", message: "The temp file's name is not a file name" };
  }
  if (typeof content !== "string") {
    return { ok: false, code: "BAD_NAME", message: "content must be text" };
  }
  if (Buffer.byteLength(content, "utf8") > MAX_COMPARE_BYTES) {
    return { ok: false, code: "TOO_LARGE", message: `The buffer is larger than ${MAX_COMPARE_BYTES} bytes` };
  }
  const root = tempCompareRoot();
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    // The folder belongs to the app and to this run: the compare route must be able
    // to read both sides, and a disposable folder is never added to the durable list.
    allowFileRootForRun(root);
    writeFileSync(join(root, trimmed), content, { mode: 0o600 });
    sweepTempCompareSnapshots(root);
    return { ok: true, path: `${root}/${trimmed}` };
  } catch (error) {
    return { ok: false, code: "FAILED", message: errorMessage(error) };
  }
}

/** Is this path one of the app's own comparison snapshots? */
export function isTempComparePath(target: string): boolean {
  const root = tempCompareRoot();
  const path = toSlashPath(target ?? "");
  return path === root || path.startsWith(`${root}/`);
}

/**
 * Drop the snapshots nobody can reach any more.
 *
 * Every temp tab already has exactly one file (the name follows the tab's index, and a
 * closed tab frees its index), so this is not the growth bound — the bound is for a
 * server whose tab indices grew over weeks, and for the names this folder used before.
 * Bounded work: one listing of a folder the app owns, and only files older than
 * `TEMP_COMPARE_MAX_AGE_MS` are removed.
 */
export function sweepTempCompareSnapshots(root = tempCompareRoot(), now = Date.now()): number {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    try {
      const stat = statSync(join(root, name));
      if (stat.isDirectory() || now - stat.mtimeMs <= TEMP_COMPARE_MAX_AGE_MS) continue;
      rmSync(join(root, name), { force: true });
      removed += 1;
    } catch {
      // A file that vanished mid-sweep is the next sweep's problem, not a failure.
    }
  }
  return removed;
}
