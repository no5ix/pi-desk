/**
 * Compare two files the way the file tree's "Select for Compare" does it: the
 * pair is read from disk, and Git — which the app already runs for everything
 * Git — writes the patch. `git diff --no-index` compares two paths as plain
 * files, so a comparison works inside a repository, outside one, and between
 * the two, and the answer is the unified patch `lib/patch.ts` already renders.
 *
 * Both paths go through the file API's authorization: a browsable root, resolved
 * through symlinks, and never a credential store.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { isCredentialPath } from "./credential-paths.ts";
import { getAllowedFileRoots } from "./file-access.ts";
import { isWriteProtectedPath } from "./file-write.ts";
import { GitExecutor } from "./git/core/git-executor.ts";
import { isPathWithinRoots, resolveRealRoots } from "./path-security.ts";
import { looksBinary } from "./file-write.ts";

/** The cap is per file. A bigger pair is a binary or a generated bundle, and a
 *  patch of it is not something a person reads. */
export const MAX_COMPARE_BYTES = 2 * 1024 * 1024;

export type CompareFailureCode = "DENIED" | "NOT_FOUND" | "TOO_LARGE" | "BINARY" | "DIFF_FAILED";

/**
 * The pair, or the reason it has no diff.
 *
 * `aContent` / `bContent` are the two files' text: the file panel's Diff tab hands
 * them to Monaco's diff editor, which needs the pair to lay out columns, colour
 * changes, fold, and switch between split and unified. `patch` stays for a surface
 * that renders a patch (the `DiffView` fallback).
 *
 * One line on purpose: node's type stripper, which the focused tests run under,
 * cannot blank a multi-line type alias, and an unimportable module has no tests.
 */
export type CompareResult = { ok: true; patch: string; identical: boolean; aContent: string; bContent: string } | { ok: false; code: CompareFailureCode; message: string };

export const COMPARE_FAILURE_STATUS: Record<CompareFailureCode, number> = {
  DENIED: 403,
  NOT_FOUND: 404,
  TOO_LARGE: 413,
  BINARY: 415,
  // The pair is readable and authorized; git could not write the patch. The pane
  // answers with its own "the comparison did not load" sentence, so no new words
  // are needed and the failure is not dressed up as a permission problem.
  DIFF_FAILED: 500,
};

async function authorizedReadable(absolutePath: string, roots: Set<string>): Promise<boolean> {
  if (isCredentialPath(absolutePath) || isWriteProtectedPath(absolutePath)) return false;
  let real: string;
  try {
    real = await fs.realpath(absolutePath);
  } catch {
    return false;
  }
  return isPathWithinRoots(real, roots);
}

/** The patch between two files on disk. */
export async function compareFiles(
  left: string,
  right: string,
  options: { roots?: Set<string> } = {},
): Promise<CompareResult> {
  const roots = options.roots ?? resolveRealRoots(await getAllowedFileRoots());
  const readTexts: string[] = [];
  for (const target of [left, right]) {
    // Existence first, then authorization. The order is the answer's honesty: the
    // shape this replaces asked the gate first, and its `fs.realpath` throws for a
    // path that is not there, so a comparison of a file the reader deleted answered
    // "Both files must be inside a browsable folder" — a permission story about a
    // missing file, and the app's "the file is not on disk" sentence was
    // unreachable. Asking for the file leaks nothing: the gate still decides what
    // may be read, and no bytes travel on either answer.
    const stat = await fs.stat(target).catch(() => null);
    if (!stat) return { ok: false, code: "NOT_FOUND", message: "The file is not on disk" };
    if (stat.isDirectory()) return { ok: false, code: "NOT_FOUND", message: "A folder cannot be compared" };
    if (!stat.isFile()) return { ok: false, code: "NOT_FOUND", message: "Only files can be compared" };
    if (!await authorizedReadable(target, roots)) {
      return { ok: false, code: "DENIED", message: "Both files must be inside a browsable folder" };
    }
    if (stat.size > MAX_COMPARE_BYTES) {
      return { ok: false, code: "TOO_LARGE", message: "Each file must be under 2 MB to compare" };
    }
    const text = await fs.readFile(target, "utf8").catch(() => null);
    if (text === null) {
      // The gate passed and the read failed: a permission change, a device, a
      // path that moved between the two calls. Named as what it is.
      return { ok: false, code: "DENIED", message: "The file cannot be read" };
    }
    if (looksBinary(text)) {
      return { ok: false, code: "BINARY", message: "A binary file has no text diff" };
    }
    readTexts.push(text);
  }
  const executor = new GitExecutor(path.dirname(left));
  const patch = await executor
    .text(
      ["-c", "core.quotepath=false", "diff", "--no-index", "--no-color", "--unified=3", "--", left, right],
      { allowedExitCodes: [0, 1], maxBuffer: 16 * 1024 * 1024 },
    )
    .catch(() => null);
  if (patch === null) {
    // Any git exit outside 0 and 1 (no git on the box, the output over the cap).
    // Throwing out of here reached the route with no handler: a 500 with no JSON
    // body, which the client can only read as an unnamed failure.
    return { ok: false, code: "DIFF_FAILED", message: "Git could not compare the pair" };
  }
  // Exit 0 means no difference, and git prints nothing for it.
  return { ok: true, patch, identical: patch.trim() === "", aContent: readTexts[0] ?? "", bContent: readTexts[1] ?? "" };
}
