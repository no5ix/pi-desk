import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { writePrivateFileAtomicSync } from "./atomic-file";
import { isRecord } from "./is-record.ts";
import { toSlashPath } from "./paths";

// Roots the app **granted** during a run: a folder the user picked in the native
// open panel (`/api/desktop/open-path`), a folder adopted through
// `/api/cwd/validate` (the app's own file/folder window, "Add project"), a chat
// workspace, the cwd of a new session.
//
// Everything else in the file allow-list is re-derived from disk on every read —
// session cwds, project roots, the `~/pi-cwd` family — so those come back by
// themselves after the server restarts. The grants do not, and a grant lost at a
// restart is the tab that read fine before the reboot and prints `Access denied`
// after it: the panel's tabs and the panel's folder live in the browser and are
// restored on the next load, while the grant that made them readable lived only
// in this process's memory.
//
// So the grants are persisted beside Pi Web's own settings, in the same state
// directory, and read back the first time the set is asked for.

declare global {
  var __piAllowedRootsCache: { roots: Set<string>; expiresAt: number } | undefined;
  var __piAdditionalAllowedRoots: Set<string> | undefined;
  var __piAdditionalAllowedRootsLoaded: boolean | undefined;
  /** The roots whose bytes are in the file, so a re-grant costs no write. */
  var __piAllowedRootsOnDisk: Set<string> | undefined;
  /** This run only: a directory link's approval, never written to the file. */
  var __piAllowedRootsRunOnly: Set<string> | undefined;
  var __piAllowedRootsFlush: ReturnType<typeof setTimeout> | undefined;
}

/** The list is bounded: a day of picks must not grow a file forever. */
export const MAX_PERSISTED_ALLOWED_ROOTS = 200;
/** Grants arrive in bursts (a pick, a session start); the file is written once. */
const FLUSH_DELAY_MS = 250;

/**
 * The stored keys are internal bookkeeping that is never displayed, so they are
 * slash-normalized for consistent Set membership. Correctness does not depend on
 * it — `isPathWithinRoots()` re-normalizes whatever it is given.
 */
export function normalizeSlashes(filePath: string): string {
  return toSlashPath(filePath);
}

export function getAllowedRootsFile(agentDir = getAgentDir()): string {
  return join(agentDir, "pi-web", "allowed-roots.json");
}

/**
 * A grant under the machine's temp root is not worth persisting: those folders
 * are recreated by definition, and the app's own test fixtures live there — a
 * test sweep would fill the list and evict the folders a real reader opened.
 * Compared on resolved paths, because macOS `/tmp` is a link to `/private/tmp`.
 */
function isEphemeralRoot(root: string): boolean {
  const resolveName = (name: string): string => {
    try {
      return realpathSync(name);
    } catch {
      return resolve(name);
    }
  };
  const target = resolveName(root);
  const temp = resolveName(tmpdir());
  if (target === temp) return true;
  // Inside the temp root: `relative` answers a relative path with no `..` climb.
  // Anywhere else it climbs out, or answers an absolute path (a Windows drive change).
  const rel = relative(temp, target);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function parsePersistedRoots(raw: unknown): string[] {
  // Both shapes are read: `{ version, roots }` is what this writes, a bare array
  // is what an earlier build would write. Anything else is no list.
  const entries = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw.roots)
      ? raw.roots
      : [];
  const roots: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (trimmed) roots.push(normalizeSlashes(trimmed));
  }
  return roots;
}

/** The grants on disk. A file that cannot be parsed is no grants, never a throw. */
export function readPersistedAllowedRoots(filePath = getAllowedRootsFile()): string[] {
  try {
    if (!existsSync(filePath)) return [];
    return parsePersistedRoots(JSON.parse(readFileSync(filePath, "utf8")) as unknown);
  } catch {
    // The reads that use this set are the reads every session does; a half-written
    // state file must not turn them into a failure.
    return [];
  }
}

export function getAdditionalAllowedRoots(): Set<string> {
  if (!globalThis.__piAdditionalAllowedRoots) globalThis.__piAdditionalAllowedRoots = new Set();
  if (!globalThis.__piAllowedRootsOnDisk) globalThis.__piAllowedRootsOnDisk = new Set();
  const roots = globalThis.__piAdditionalAllowedRoots;
  if (globalThis.__piAdditionalAllowedRootsLoaded !== true) {
    globalThis.__piAdditionalAllowedRootsLoaded = true;
    const onDisk = globalThis.__piAllowedRootsOnDisk;
    for (const root of readPersistedAllowedRoots()) {
      roots.add(root);
      onDisk.add(root);
    }
  }
  return roots;
}

/** The durable list, newest use first of the tail, cut to the cap. */
function durableRoots(): string[] {
  const runOnly = runOnlyRoots();
  // Disposable folders (the machine's temp root) are never written down: they are
  // recreated by definition, and the app's own fixtures live there. A directory
  // link's approval is a run's choice, so it is not written down either.
  return [...getAdditionalAllowedRoots()]
    .filter((root) => !runOnly.has(root) && !isEphemeralRoot(root))
    .slice(-MAX_PERSISTED_ALLOWED_ROOTS);
}

function runOnlyRoots(): Set<string> {
  if (!globalThis.__piAllowedRootsRunOnly) globalThis.__piAllowedRootsRunOnly = new Set();
  return globalThis.__piAllowedRootsRunOnly;
}

function persistedBytes(roots: readonly string[]): string {
  return JSON.stringify({ version: 1, roots }, null, 2);
}

function rootsMatchDisk(roots: readonly string[]): boolean {
  const onDisk = globalThis.__piAllowedRootsOnDisk;
  if (!onDisk) return false;
  if (roots.length !== onDisk.size) return false;
  return roots.every((root) => onDisk.has(root));
}

/** Write the grants now. A state directory that cannot be written costs durability, never the grant. */
export function persistAllowedRoots(): boolean {
  const roots = durableRoots();
  if (rootsMatchDisk(roots)) return false;
  const filePath = getAllowedRootsFile();
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    writePrivateFileAtomicSync(filePath, persistedBytes(roots));
    const onDisk = globalThis.__piAllowedRootsOnDisk;
    if (onDisk) {
      onDisk.clear();
      for (const root of roots) onDisk.add(root);
    }
    return true;
  } catch {
    // Read-only state directory, full disk, a permission problem: the grant stays
    // in memory for this run, exactly as it did before it was persisted at all.
    return false;
  }
}

function schedulePersistAllowedRoots(): void {
  if (globalThis.__piAllowedRootsFlush) return;
  const timer = setTimeout(() => {
    globalThis.__piAllowedRootsFlush = undefined;
    persistAllowedRoots();
  }, FLUSH_DELAY_MS);
  // A pending write must never hold the process open.
  timer.unref?.();
  globalThis.__piAllowedRootsFlush = timer;
}

/** Write any pending grant immediately (shutdown, and the tests that read the file back). */
export function flushAllowedRoots(): void {
  const pending = globalThis.__piAllowedRootsFlush;
  if (pending) {
    clearTimeout(pending);
    globalThis.__piAllowedRootsFlush = undefined;
  }
  persistAllowedRoots();
}

/**
 * Record a grant in the process's set and in the running cache, returning whether
 * it is new to the durable list (so a caller that must not widen the list past
 * this run can decline the write).
 */
function recordGrantedRoot(normalizedRoot: string): boolean {
  const roots = getAdditionalAllowedRoots();
  // Re-granting moves the root to the newest end, so the cap drops the folders
  // nothing has asked for lately rather than the ones opened first.
  roots.delete(normalizedRoot);
  roots.add(normalizedRoot);
  globalThis.__piAllowedRootsCache?.roots.add(normalizedRoot);
  return !globalThis.__piAllowedRootsOnDisk?.has(normalizedRoot);
}

/**
 * Grant a folder for browsing, and remember it across a restart: the folders the
 * user opened (a native panel pick, an adopted project, a chat workspace, a
 * session cwd) outlive the process that granted them, and the panel's tabs and
 * folder are restored from the browser on the next load.
 */
export function allowFileRoot(root: string): void {
  const normalizedRoot = normalizeSlashes((root ?? "").trim());
  if (!normalizedRoot) return;
  const alreadyOnDisk = !recordGrantedRoot(normalizedRoot);
  // A folder the user genuinely opened is durable, even when a link's approval
  // had only carried it through an earlier run.
  runOnlyRoots().delete(normalizedRoot);
  // Disposable folders (the machine's temp root) are never written down.
  if (isEphemeralRoot(normalizedRoot)) return;
  if (alreadyOnDisk) return;
  schedulePersistAllowedRoots();
}

/**
 * Grant a folder for this run only. The one caller is the file listing's "Allow
 * browsing" for a directory link that leads outside every root: an explicit
 * operator choice, and a deliberate widening of the allow-list beyond a folder
 * anyone opened, whose documentation and tests say it lasts until the server
 * restarts. Keep it a run's choice, not a permanent one.
 */
export function allowFileRootForRun(root: string): void {
  const normalizedRoot = normalizeSlashes((root ?? "").trim());
  if (!normalizedRoot) return;
  recordGrantedRoot(normalizedRoot);
  runOnlyRoots().add(normalizedRoot);
}
