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
import { isCredentialPath } from "./credential-paths.ts";
import { getAllowedFileRoots } from "./file-access.ts";
import { isWriteProtectedPath } from "./file-write.ts";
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
export type CompareResult = { ok: true; identical: boolean; aContent: string; bContent: string } | { ok: false; code: CompareFailureCode; message: string };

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

/**
 * Read one side after checking its type, authorization, size, and text encoding.
 * The two independent sides can be read concurrently by compareFiles().
 */
async function readComparableFile(
  target: string,
  roots: Set<string>,
): Promise<{ ok: true; content: string } | { ok: false; code: CompareFailureCode; message: string }> {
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
  const content = await fs.readFile(target, "utf8").catch(() => null);
  if (content === null) return { ok: false, code: "DENIED", message: "The file cannot be read" };
  if (looksBinary(content)) return { ok: false, code: "BINARY", message: "A binary file has no text diff" };
  return { ok: true, content };
}

/**
 * Read both files concurrently. Monaco calculates the comparison in its worker,
 * so running git diff --no-index here duplicated work and sent an unused patch.
 */
export async function compareFiles(
  left: string,
  right: string,
  options: { roots?: Set<string> } = {},
): Promise<CompareResult> {
  const roots = options.roots ?? resolveRealRoots(await getAllowedFileRoots());
  const [a, b] = await Promise.all([
    readComparableFile(left, roots),
    readComparableFile(right, roots),
  ]);
  if (!a.ok) return a;
  if (!b.ok) return b;
  return { ok: true, identical: a.content === b.content, aContent: a.content, bContent: b.content };
}
