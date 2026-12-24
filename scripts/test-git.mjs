import { execFileSync } from "node:child_process";
import { closeSync, existsSync, openSync, readSync } from "node:fs";
import { delimiter, join } from "node:path";

/**
 * Test fixtures that run `git` need the real binary, not the sandbox's PATH shim.
 *
 * `bin/git` is a shell script that forwards to the host's Git broker; it is on the
 * PATH of every strict session, so a suite run from one of those sessions spawns
 * the shim instead of Git, and every fixture that builds a repository fails with
 * "pi-desk Git broker is unavailable in this session". The shim is the only `git`
 * on the PATH that starts with `#!` — a real Git binary never does — so the scrub
 * drops exactly the PATH entries that hold one, and fixtures keep spawning `git`
 * by name. Call this once at a test file's top, before any fixture runs; the
 * GitExecutor and friends read `process.env` at call time, so they see the scrub
 * too. A test that installs its own tracing shim after this call is untouched:
 * the scrub runs once, at module load.
 */
let scrubbed = false;

function isGitShim(candidate) {
  let handle;
  try {
    handle = openSync(candidate, "r");
    const head = Buffer.alloc(2);
    const read = readSync(handle, head, 0, 2, 0);
    return read === 2 && head[0] === 0x23 && head[1] === 0x21; // "#!"
  } catch {
    return false;
  } finally {
    if (handle !== undefined) closeSync(handle);
  }
}

export function scrubGitShimFromPath() {
  if (scrubbed) return;
  scrubbed = true;
  const entries = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  const kept = entries.filter((dir) => {
    const candidate = join(dir, "git");
    return !existsSync(candidate) || !isGitShim(candidate);
  });
  if (kept.length !== entries.length) process.env.PATH = kept.join(delimiter);
  // The broker coordinates only the shim reads; fixtures never use them.
  for (const key of [
    "PI_DESK_GIT_COMMAND_NODE",
    "PI_DESK_GIT_COMMAND_SOCKET",
    "PI_DESK_GIT_COMMAND_TOKEN",
    "PI_DESK_GIT_COMMAND_SCRIPT",
  ]) delete process.env[key];
}

/** The real Git binary, skipping any PATH shim. Resolves through the scrubbed PATH. */
export function realGitBinary() {
  scrubGitShimFromPath();
  return execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
}
