/**
 * The files of a workspace, in the one way this app lists them.
 *
 * `git ls-files` first: it is fast, and it honours `.gitignore`, which is the
 * difference between searching a project and searching its `node_modules`. A
 * folder that is not a repository falls back to a shallow breadth-first walk with
 * the file tree's own visibility rule, so a plain folder is searched too.
 *
 * Two callers use it: the `@` mention index (`app/api/file-index/route.ts`, which
 * adds a short cache because it runs on every keystroke) and content search
 * (`app/api/files/search/route.ts`, which does not: a file created a second ago
 * is a file a search should find).
 */

import fs from "fs";
import path from "path";
import { execFile } from "child_process";
import { promisify } from "util";

// Outside a Git work tree there is no generated-name heuristic (see
// lib/file-tree-visibility.ts): every entry is listed except the two names
// that are never worth listing, whatever a repository says about them.
const ALWAYS_HIDDEN_NAMES = new Set([".git", ".DS_Store"]);

const execFileAsync = promisify(execFile);

/** Hard caps on the listing. A workspace larger than these is truncated, and says so. */
export const GIT_LISTING_HARD_CAP = 200_000;
export const WALK_LISTING_HARD_CAP = 50_000;
export const MAX_WALK_DEPTH = 8;

export type WorkspaceFileListing = {
  /** Workspace-relative paths with forward slashes. */
  files: string[];
  /** True when even the hard cap was exceeded: the caller must say it stopped. */
  hardTruncated: boolean;
  /** `git` answered; false means the walk did, so `.gitignore` did not apply. */
  usedGit: boolean;
};

async function listWithGit(cwd: string): Promise<WorkspaceFileListing | null> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", cwd, "ls-files", "--cached", "--others", "--exclude-standard", "-z"],
      { timeout: 10_000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" } },
    );
    const all = stdout.split("\0").filter(Boolean);
    if (all.length > GIT_LISTING_HARD_CAP) {
      return { files: all.slice(0, GIT_LISTING_HARD_CAP), hardTruncated: true, usedGit: true };
    }
    return { files: all, hardTruncated: false, usedGit: true };
  } catch {
    // Not a git repo (or git unavailable) — caller falls back to readdir walk.
    return null;
  }
}

function listWithWalk(cwd: string): WorkspaceFileListing {
  const files: string[] = [];
  // BFS so shallow files win when the cap truncates the listing.
  const queue: Array<{ abs: string; rel: string; depth: number }> = [{ abs: cwd, rel: "", depth: 0 }];
  while (queue.length > 0) {
    const { abs, rel, depth } = queue.shift()!;
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of dirents) {
      // Only the always-hidden names, for this non-git fallback. Git repos
      // rely on .gitignore instead.
      if (ALWAYS_HIDDEN_NAMES.has(d.name)) continue;
      const childRel = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) {
        if (depth + 1 <= MAX_WALK_DEPTH) {
          queue.push({ abs: path.join(abs, d.name), rel: childRel, depth: depth + 1 });
        }
      } else if (d.isFile()) {
        if (files.length >= WALK_LISTING_HARD_CAP) {
          return { files, hardTruncated: true, usedGit: false };
        }
        files.push(childRel);
      }
    }
  }
  return { files, hardTruncated: false, usedGit: false };
}

/** Every file of a workspace, git's list when there is a git repo. */
export async function listWorkspaceFiles(cwd: string): Promise<WorkspaceFileListing> {
  return (await listWithGit(cwd)) ?? listWithWalk(cwd);
}
