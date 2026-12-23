// Per-session sandbox security context: the immutable, host-owned policy record for
// one worker session, plus the Seatbelt layer that turns it into OS-enforced rules.
//
// Trust model:
//  - Only trusted host/runtime code calls buildSessionSecurityContext(). The model
//    never supplies a session id, a project root, a temp dir, or a profile: tool
//    calls are routed by the runtime through a per-session closure, and the launcher
//    spawns the executor from the context the runtime computed, canonicalized and
//    revalidated on the host side.
//  - Every root is canonicalized (macOS /tmp -> /private/tmp, symlinked prefixes).
//    Containment uses directory-boundary checks (isPathInside), never string prefixes,
//    so /project-a-evil is not "inside" /project-a.
//  - Fail closed: a context that cannot be canonicalized or validated is refused
//    with structured errors, and no executor (and no sandboxed operation) starts.
import path from 'node:path';
import fs from 'node:fs';
import {
  SANDBOX_TMP_ROOT,
  SENSITIVE_READ_DENY,
  SENSITIVE_READ_PATTERNS,
  SENSITIVE_WRITE_PATTERNS,
  PROJECT_WRITE_DENY_DIRS,
  canonicalPath,
  isPathInside,
  expandHome,
  defaultHome,
  regexEscapePath,
} from './core.mjs';
import { sbplSubpath, sbplLiteral, sbplString } from './seatbelt.mjs';

export const SESSION_POLICY_VERSION = 1;

/** The shared parent of every session's private temp directory (never writable as a root). */
export const SESSION_TEMP_ROOT = canonicalPath(SANDBOX_TMP_ROOT + '/sessions');

/** One canonical session-private temp directory. The id is validated by the caller. */
export function sessionTempDir(sessionId) {
  return path.join(SESSION_TEMP_ROOT, sessionId);
}

/**
 * Build the immutable security context for one worker session.
 *
 * opts: { sessionId, cwd, agentDir, permissionSettings, foreignRoots, home, scratch, env }
 *  - cwd: the session's workspace (canonicalized here).
 *  - permissionSettings: the Settings -> Permissions snapshot applicable at creation
 *    time ({ writableRoots, denyRead }); the per-session snapshot is frozen into the
 *    context so a later settings change never mutates a live executor.
 *  - foreignRoots: project roots owned by OTHER live sessions, write-denied for this one.
 *  - scratch: the worker scratch root (its write allowance is revoked in the session layer).
 * Returns { ok, context } or { ok: false, errors }.
 */
export function buildSessionSecurityContext(opts = {}) {
  const home = opts.home ?? defaultHome();
  const errors = [];
  const sessionId = opts.sessionId;
  if (typeof sessionId !== 'string' || !sessionId || sessionId.includes('/') || sessionId.includes('\0')
    || sessionId.includes('..') || sessionId.length > 128) {
    return { ok: false, errors: ['invalid session id for a sandbox executor'] };
  }
  const workspace = canonicalPath(expandHome(opts.cwd ?? process.cwd(), home));
  if (!path.isAbsolute(workspace) || workspace === path.sep) {
    return { ok: false, errors: ['session workspace is not a safe absolute path'] };
  }
  try {
    if (!fs.statSync(workspace).isDirectory()) {
      return { ok: false, errors: ['session workspace is not a directory'] };
    }
  } catch {
    return { ok: false, errors: ['session workspace does not exist or is inaccessible'] };
  }
  const sharedScratchRoot = canonicalPath(SANDBOX_TMP_ROOT);
  const reservedScratchRoots = [
    canonicalPath(SESSION_TEMP_ROOT),
    ...['tmp', 'sock', 'home', 'npm-cache', 'delegate-agent'].map((name) => canonicalPath(path.join(sharedScratchRoot, name))),
  ];
  const customScratchRoot = opts.scratch ? canonicalPath(opts.scratch) : null;
  if (customScratchRoot && customScratchRoot !== sharedScratchRoot) reservedScratchRoots.push(customScratchRoot);
  const overlapsPath = (a, b) => a === b || isPathInside(a, b) || isPathInside(b, a);
  if (workspace === sharedScratchRoot || isPathInside(workspace, sharedScratchRoot)
    || reservedScratchRoots.some((root) => overlapsPath(root, workspace))
    || (customScratchRoot && customScratchRoot !== sharedScratchRoot && overlapsPath(customScratchRoot, workspace))) {
    return { ok: false, errors: ['session workspace overlaps host-owned scratch storage'] };
  }
  const agentDir = opts.agentDir ? canonicalPath(expandHome(opts.agentDir, home)) : null;
  if (agentDir && (overlapsPath(agentDir, sharedScratchRoot)
    || reservedScratchRoots.some((root) => overlapsPath(root, agentDir))
    || (customScratchRoot && customScratchRoot !== sharedScratchRoot && overlapsPath(customScratchRoot, agentDir)))) {
    return { ok: false, errors: ['Pi agent directory overlaps host-owned scratch storage'] };
  }
  const protectedWriteRoots = [];
  if (opts.protectedWriteRoots !== undefined && !Array.isArray(opts.protectedWriteRoots)) {
    return { ok: false, errors: ['invalid host-protected write roots'] };
  }
  for (const raw of (opts.protectedWriteRoots ?? [])) {
    try {
      const canon = canonicalPath(expandHome(String(raw), home));
      if (canon === path.sep) return { ok: false, errors: ['refusing an invalid host-protected root'] };
      if (!protectedWriteRoots.includes(canon)) protectedWriteRoots.push(canon);
    } catch {
      return { ok: false, errors: ['cannot canonicalize a host-protected write root: ' + raw] };
    }
  }
  if (protectedWriteRoots.some((root) => overlapsPath(root, workspace))) {
    return { ok: false, errors: ['session workspace overlaps a host-protected path'] };
  }
  // Session JSONL and metadata are shared SDK persistence, not executor workspace.
  // Executors may read them (the app intentionally keeps ordinary reads open), but
  // model-controlled filesystem operations must never mutate any session's records.
  const sessionStorageRoot = agentDir ? canonicalPath(path.join(agentDir, 'sessions')) : null;
  if (agentDir && (isPathInside(agentDir, workspace) || isPathInside(workspace, agentDir))) {
    return { ok: false, errors: ['session workspace overlaps the Pi agent data directory'] };
  }
  // Background-task artifacts are persisted under a session-specific agent-dir
  // subtree. Give the owning executor only its own directory; the parent is a
  // foreign write-denied root and is re-allowed narrowly below.
  const sessionTaskStorageRoot = agentDir
    ? canonicalPath(path.join(agentDir, 'background-tasks', 'sessions'))
    : null;
  const sessionTaskRoot = sessionTaskStorageRoot
    ? canonicalPath(path.join(sessionTaskStorageRoot, sessionId))
    : null;
  if (agentDir && (!isPathInside(agentDir, sessionTaskStorageRoot) || !isPathInside(sessionTaskStorageRoot, sessionTaskRoot))) {
    return { ok: false, errors: ['session task storage escapes the Pi agent data directory'] };
  }
  const settings = opts.permissionSettings ?? {};
  const wantedRoots = [workspace, ...(settings.writableRoots ?? []), ...(sessionTaskRoot ? [sessionTaskRoot] : [])];
  const projectRoots = [];
  const seen = new Set();
  for (const raw of wantedRoots) {
    let canon;
    try {
      canon = canonicalPath(expandHome(String(raw), home));
    } catch (error) {
      errors.push('cannot canonicalize writable root: ' + raw + ' (' + (error?.message || error) + ')');
      continue;
    }
    if (canon === path.sep) { errors.push('refusing to make the filesystem root writable: ' + raw); continue; }
    if (canon === canonicalPath(home)) { errors.push('refusing to make the home directory writable: ' + raw); continue; }
    const isInternalTaskRoot = sessionTaskRoot && canon === sessionTaskRoot;
    if (agentDir && !isInternalTaskRoot && (isPathInside(agentDir, canon) || isPathInside(canon, agentDir))) {
      errors.push('writable root overlaps the Pi agent data directory: ' + raw);
      continue;
    }
    if (canon === sharedScratchRoot || isPathInside(canon, sharedScratchRoot)
      || reservedScratchRoots.some((root) => overlapsPath(root, canon))
      || (customScratchRoot && customScratchRoot !== sharedScratchRoot && overlapsPath(customScratchRoot, canon))) {
      errors.push('writable root overlaps host-owned scratch storage: ' + raw);
      continue;
    }
    if (protectedWriteRoots.some((root) => overlapsPath(root, canon))) {
      errors.push('writable root overlaps a host-protected path: ' + raw);
      continue;
    }
    if (seen.has(canon)) continue;
    seen.add(canon);
    projectRoots.push(canon);
    if (projectRoots.length > 66) { errors.push('more than 64 configured writable roots for one session'); break; }
  }
  const privateTempDir = sessionTempDir(sessionId);
  const scratch = opts.scratch ? canonicalPath(opts.scratch) : null;

  // Reads stay open by default (the app's model). Preserve the worker's built-in
  // credential denials (content-only at the OS layer, see buildSessionSeatbeltLayer),
  // the broker/delegated credential copies, and explicit user denyRead settings;
  // other workspaces and transient session temp files remain readable; persistent task artifacts are private to their owner.
  const denyRead = [];
  const userDenyRead = [];
  const pushDeny = (p, target = denyRead) => {
    try {
      const canon = canonicalPath(expandHome(String(p), home));
      if (!target.includes(canon)) target.push(canon);
      if (!denyRead.includes(canon)) denyRead.push(canon);
    } catch { /* an unexpandable deny entry fails closed below when checked */ }
  };
  for (const entry of SENSITIVE_READ_DENY) pushDeny(entry);
  for (const entry of (settings.denyRead ?? [])) pushDeny(entry, userDenyRead);
  if (agentDir) {
    pushDeny(path.join(agentDir, 'pi-web', 'sandbox-broker'));
    if (scratch) pushDeny(path.join(scratch, 'delegate-agent'));
  }
  const foreignRoots = [];
  for (const raw of (opts.foreignRoots ?? [])) {
    try {
      const canon = canonicalPath(expandHome(String(raw), home));
      if (seen.has(canon)) continue; // this session owns it: do not deny its own writes
      if (!foreignRoots.includes(canon)) foreignRoots.push(canon);
    } catch {
      errors.push('cannot canonicalize foreign root: ' + raw);
    }
  }
  // Deny the whole shared task-artifact parent, then the Seatbelt layer re-allows
  // only this session's own task root after foreign-root denials.
  if (sessionTaskStorageRoot && !foreignRoots.includes(sessionTaskStorageRoot)) {
    foreignRoots.push(sessionTaskStorageRoot);
  }
  for (const root of projectRoots) {
    for (const deny of denyRead) {
      if (isPathInside(deny, root)) errors.push('writable root ' + root + ' is inside the read-denied path ' + deny);
    }
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    context: {
      version: SESSION_POLICY_VERSION,
      sessionId,
      createdAt: Date.now(),
      workspace,
      projectRoots,
      sessionTaskStorageRoot,
      sessionTaskRoot,
      agentDir,
      reservedScratchRoots,
      protectedWriteRoots,
      privateTempDir,
      scratch,
      sessionStorageRoot,
      foreignRoots,
      denyRead,
      userDenyRead,
      projectWriteDenyDirs: PROJECT_WRITE_DENY_DIRS,
    },
  };
}

/**
 * Create (or safely reattach) the session's private temp directory, 0700.
 * Runs in the trusted launcher (outside Seatbelt), never in the worker, so the
 * create-time owner is the host and the executor only receives a path already
 * bounded by its own OS profile. Reattach on resume is safe: the path is derived
 * from the session id, mode is re-asserted, and no contents are removed.
 * Returns the canonical path; throws on any failure (fail closed).
 */
export function ensureSessionTempDir(dir) {
  const canon = canonicalPath(dir);
  if (!isPathInside(SESSION_TEMP_ROOT, canon) || canon === SESSION_TEMP_ROOT) {
    throw new Error('session temp dir escapes the sessions temp root: ' + dir);
  }
  fs.mkdirSync(SESSION_TEMP_ROOT, { recursive: true, mode: 0o700 });
  // mkdir is atomic and EEXIST-safe; a pre-existing directory (crash, resume) is
  // reused only when it is a directory owned by this uid with 0700, never a
  // symlink and never a file.
  let stat;
  try { stat = fs.lstatSync(canon); } catch { stat = null; }
  if (stat) {
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('session temp dir is not a safe directory: ' + canon);
    const uid = typeof process.getuid === 'function' ? process.getuid() : null;
    if (uid !== null && stat.uid !== uid) throw new Error('session temp dir is not owned by this user: ' + canon);
  } else {
    fs.mkdirSync(canon, { mode: 0o700 });
  }
  try { fs.chmodSync(canon, 0o700); } catch {}
  return canonicalPath(canon);
}

/** Remove a session's private temp directory, refusing anything outside the sessions root. */
export function cleanupSessionTempDir(dir) {
  const canon = canonicalPath(dir);
  if (!isPathInside(SESSION_TEMP_ROOT, canon) || canon === SESSION_TEMP_ROOT) {
    throw new Error('refusing to clean a session temp dir outside the sessions root: ' + dir);
  }
  fs.rmSync(canon, { recursive: true, force: true });
}

/**
 * Seatbelt layer for one session, appended after the host-owned base child
 * profile (task-child-restricted.sb: the worker policy plus broker/delegate
 * denies). The base grants NO project-root writes - the shared worker profile
 * carries none (buildWorkerPlan's runtimeProfilePolicy.projectRoots is []) -
 * so the effective executor policy is base + this layer: this layer is the
 * ONLY place a workspace becomes writable, and only for its owning session.
 *
 * SBPL is last-match-wins, so the emitted order is load-bearing:
 *  1. revoke the shared scratch (/tmp/pi) write allowance the base profile grants;
 *  2. allow only this session's private temp dir and its own roots;
 *  3. re-assert the sensitive write denials and the per-root .git/hooks
 *     denials AFTER the new allowances (the allowances come later, so the denials
 *     must come last to keep winning);
 *  4. deny the project roots of other live sessions. A foreign workspace nested
 *     inside one of this session's allowed roots stays denied. The registry
 *     retires only executors whose writable roots contain a newly registered root,
 *     so the next launch receives a complete foreign-root snapshot;
 *  5. re-allow only this exact workspace after foreign-root denials, preserving a
 *     nested session's own workspace without reopening its foreign parent's siblings;
 *  6. re-assert sensitive writes, Git metadata, shared session storage, and
 *     credential/read denials after the narrow workspace re-allow.
 * A running profile never widens: policy changes retire the executor and build a
 * new one.
 */
export function buildSessionSeatbeltLayer(context, opts = {}) {
  const lines = [];
  lines.push('');
  lines.push('; ===== pi-desk per-session sandbox (session ' + context.sessionId + ', v' + context.version + ') =====');
  const tmpRoot = canonicalPath(SANDBOX_TMP_ROOT);
  lines.push('; host scratch is never a shared writable root: revoke it, then allow only this session');
  const hostScratchRoots = new Set([
    tmpRoot,
    ...(context.reservedScratchRoots ?? []),
    context.scratch ? canonicalPath(context.scratch) : null,
  ].filter(Boolean));
  for (const root of hostScratchRoots) {
    lines.push('(deny file-write* ' + sbplSubpath(root) + ')');
  }
  lines.push('(allow file-write* ' + sbplSubpath(context.privateTempDir) + ')');

  const sessionSocketPath = opts.sessionSocketPath ? canonicalPath(opts.sessionSocketPath) : null;
  if (sessionSocketPath) {
    // The executor binds its own control socket; create/write/unlink of exactly
    // that path, never the sock directory.
    lines.push('(allow file-write* ' + sbplLiteral(sessionSocketPath) + ')');
  }

  for (const root of context.projectRoots) {
    lines.push('(allow file-write* ' + sbplSubpath(root) + ')');
  }

  // SBPL is last-match-wins. Deny foreign roots after the base grants, then
  // restore every exact root owned by this session (workspace, configured roots,
  // and its private persistent task directory). If a foreign root is nested
  // inside an owned root, deny that nested subtree again after the re-allow.
  for (const root of context.foreignRoots ?? []) {
    lines.push('(deny file-write* ' + sbplSubpath(root) + ')');
  }
  for (const root of context.projectRoots) {
    lines.push('(allow file-write* ' + sbplSubpath(root) + ')');
  }
  for (const foreignRoot of context.foreignRoots ?? []) {
    if (context.projectRoots.some((ownedRoot) => isPathInside(ownedRoot, foreignRoot) && foreignRoot !== ownedRoot)) {
      lines.push('(deny file-write* ' + sbplSubpath(foreignRoot) + ')');
    }
  }
  // Host-owned profiles, Git hooks, broker copies, and delegated-agent material
  // remain write-denied even if a future caller accidentally grants a parent root.
  for (const root of context.protectedWriteRoots ?? []) {
    lines.push('(deny file-write* ' + sbplSubpath(root) + ')');
  }

  // Sensitive paths and Git metadata remain denied after every workspace allow.
  for (const pattern of SENSITIVE_WRITE_PATTERNS) {
    lines.push('(deny file-write* (regex "' + sbplString(pattern.regex) + '"))');
  }
  for (const root of context.projectRoots) {
    for (const deny of (context.projectWriteDenyDirs ?? PROJECT_WRITE_DENY_DIRS)) {
      const deniedPath = canonicalPath(path.join(root, deny));
      lines.push('(deny file-write* ' + sbplSubpath(deniedPath) + ')');
      if (deny === '.git') {
        // A linked worktree's .git is a pointer FILE, not a directory. Deny the
        // literal too so the worker cannot replace the pointer itself.
        lines.push('(deny file-write* ' + sbplLiteral(deniedPath) + ')');
        // Deny nested repositories and submodule gitdir pointers below every
        // writable root. The host Git profile re-allows only verified metadata.
        const gitRegex = '^' + regexEscapePath(root) + '(/[^/]+)*/\\.git(/.*)?$';
        lines.push('(deny file-write* (regex "' + sbplString(gitRegex) + '"))');
      }
    }
  }

  // Shared SDK session records are readable but never mutable.
  if (context.sessionStorageRoot) {
    const sessions = sbplSubpath(context.sessionStorageRoot);
    lines.push('(deny file-write* ' + sessions + ')');
    lines.push('(deny file-write-create ' + sessions + ')');
    lines.push('(deny file-write-unlink ' + sessions + ')');
  }

  // Persistent task artifacts are private to their owning session. Deny content
  // reads from the shared parent, then re-allow only this session's exact subtree.
  if (context.sessionTaskStorageRoot && context.sessionTaskRoot) {
    lines.push('(deny file-read-data ' + sbplSubpath(context.sessionTaskStorageRoot) + ')');
    lines.push('(allow file-read-data ' + sbplSubpath(context.sessionTaskRoot) + ')');
  }

  lines.push('; prevent direct Git binaries/helpers from bypassing the host Git broker');
  lines.push('(deny process-exec (regex "^.*/git[^/]*$"))');
  for (const binaryPath of opts.gitBinaryPaths ?? []) {
    lines.push('(deny file-read* ' + sbplLiteral(canonicalPath(binaryPath)) + ')');
  }
  if (opts.gitShimPath) {
    lines.push('(allow process-exec ' + sbplLiteral(canonicalPath(opts.gitShimPath)) + ')');
  }
  if (opts.gitSocketPath) {
    const gitSocket = sbplLiteral(canonicalPath(opts.gitSocketPath));
    // The worker may send requests to its own broker socket, but cannot create,
    // unlink, chmod, or replace the host listener with a fake endpoint.
    lines.push('(allow file-write-data ' + gitSocket + ')');
    lines.push('(deny file-write-create ' + gitSocket + ')');
    lines.push('(deny file-write-unlink ' + gitSocket + ')');
    lines.push('(deny file-write-mode ' + gitSocket + ')');
  }

  lines.push('; reads: broad visibility stays; only credential CONTENT is denied');
  // Content-only, mirroring the base profile: SDKs and ordinary tooling stat/list
  // credential paths during discovery ("ls ~/.ssh", provider model discovery), and
  // metadata of a store is not the secret. The bytes stay EPERM, and the kernel
  // evaluates the RESOLVED path, so symlinks inside a project cannot dodge it.
  // .env / .env.* contents are denied recursively by the same mechanism.
  for (const deny of context.denyRead) {
    lines.push('(deny file-read-data ' + sbplSubpath(deny) + ')');
  }
  for (const pattern of SENSITIVE_READ_PATTERNS) {
    lines.push('(deny file-read-data (regex "' + sbplString(pattern.regex) + '"))');
  }
  return lines.join(String.fromCharCode(10)) + String.fromCharCode(10);
}

/**
 * Additional write layer for the trusted host-mediated Git process only.
 *
 * Linked worktrees keep their index/HEAD in a per-worktree gitdir but share
 * objects, refs, and config in the common git directory, which is outside the
 * worktree path. Never add this allowance to the worker/executor profile: the
 * caller appends it only to the separate profile used for the brokered Git
 * process. The common directory is resolved and verified by the host launcher.
 */
export function buildSessionGitSeatbeltLayer(context, gitCommonDir, opts = {}) {
  const commonDir = canonicalPath(gitCommonDir);
  if (!path.isAbsolute(commonDir) || commonDir === path.sep) {
    throw new Error('Git common directory is not a safe absolute path');
  }
  if (context.sessionStorageRoot
    && (isPathInside(context.sessionStorageRoot, commonDir) || isPathInside(commonDir, context.sessionStorageRoot))) {
    throw new Error('Git common directory overlaps shared session storage');
  }
  if (context.agentDir
    && (isPathInside(context.agentDir, commonDir) || isPathInside(commonDir, context.agentDir))) {
    throw new Error('Git common directory overlaps the Pi agent data directory');
  }
  if ((context.reservedScratchRoots ?? []).some((root) => isPathInside(root, commonDir) || isPathInside(commonDir, root))) {
    throw new Error('Git common directory overlaps host-owned scratch storage');
  }
  if ((context.protectedWriteRoots ?? []).some((root) => isPathInside(root, commonDir) || isPathInside(commonDir, root))) {
    throw new Error('Git common directory overlaps a host-protected path');
  }
  if ((context.denyRead ?? []).some((deny) => isPathInside(deny, commonDir) || isPathInside(commonDir, deny))) {
    throw new Error('Git common directory overlaps an explicitly denied read path');
  }
  if (isPathInside(commonDir, context.workspace) && !isPathInside(context.workspace, commonDir)) {
    throw new Error('Git common directory contains the session workspace');
  }
  // If the common directory contains a foreign workspace, allowing it would
  // silently make that entire workspace writable to this Git process.
  for (const foreignRoot of context.foreignRoots ?? []) {
    if (isPathInside(commonDir, foreignRoot)) {
      throw new Error('Git common directory contains another session workspace');
    }
  }

  const lines = [
    '',
    '; ===== host-mediated Git metadata allowance (never granted to the worker) =====',
    '(allow file-write* ' + sbplSubpath(commonDir) + ')',
    '(allow file-write* ' + sbplLiteral(commonDir) + ')',
  ];
  // Reassert protections after the metadata allowance.
  for (const pattern of SENSITIVE_WRITE_PATTERNS) {
    lines.push('(deny file-write* (regex "' + sbplString(pattern.regex) + '"))');
  }
  const hooksPath = canonicalPath(path.join(commonDir, 'hooks'));
  const hooks = sbplSubpath(hooksPath);
  lines.push('(deny file-write* ' + hooks + ')');
  lines.push('(deny file-write* ' + sbplLiteral(hooksPath) + ')');
  lines.push('(deny file-write-create ' + hooks + ')');
  lines.push('(deny file-write-unlink ' + hooks + ')');

  // The Git command child does not own either session control socket. Revoke
  // the executor's bind permission and the Git broker server's client permission
  // from this broker process; only the host launcher transport socket is needed.
  for (const socketPath of [opts.sessionSocketPath, opts.gitSocketPath]) {
    if (!socketPath) continue;
    lines.push('(deny file-write* ' + sbplLiteral(canonicalPath(socketPath)) + ')');
  }

  // The Git transport shim is copied into a host-owned, write-protected
  // directory before sessions start. The broker may read only that exact copy,
  // never a mutable script from the project checkout.
  if (opts.gitTransportScriptPath) {
    const transportScript = canonicalPath(opts.gitTransportScriptPath);
    const transportRoot = canonicalPath(opts.gitTransportScriptRoot ?? '');
    if (!(context.protectedWriteRoots ?? []).includes(transportRoot)
      || path.dirname(transportScript) !== transportRoot) {
      throw new Error('Git transport script is not in a host-protected directory');
    }
    // These two host-managed scripts are safe to read even when a user denyRead
    // rule covers the temp directory; no other files in the directory are opened.
    lines.push('(allow file-read* ' + sbplLiteral(transportRoot) + ')');
    lines.push('(allow file-read* ' + sbplLiteral(path.join(transportRoot, 'pre-push')) + ')');
    lines.push('(allow file-read* ' + sbplLiteral(transportScript) + ')');
    lines.push('(deny file-write* ' + sbplLiteral(transportScript) + ')');
  }

  // The host Git broker's SSH transport must connect back to the trusted
  // child launcher. Re-open data writes to that exact socket only; the session
  // executor profile itself keeps the socket fully write-denied.
  if (opts.childLauncherSocketPath) {
    const launcherSocket = canonicalPath(opts.childLauncherSocketPath);
    if (!(context.protectedWriteRoots ?? []).includes(launcherSocket)) {
      throw new Error('Git transport socket is not protected by the session base profile');
    }
    lines.push('(allow file-write-data ' + sbplLiteral(launcherSocket) + ')');
  }

  // The worker profile denies Git executables. Re-enable only the trusted
  // system Git binaries for this broker process; the worker never gets these.
  for (const binaryPath of opts.gitBinaryPaths ?? ['/usr/bin/git']) {
    const canonicalBinary = canonicalPath(binaryPath);
    if ((context.denyRead ?? []).some((deny) => isPathInside(deny, canonicalBinary) || isPathInside(canonicalBinary, deny))) {
      throw new Error('Git executable overlaps an explicitly denied read path');
    }
    lines.push('(allow file-read* ' + sbplLiteral(binaryPath) + ')');
    lines.push('(allow process-exec ' + sbplLiteral(binaryPath) + ')');
    if (canonicalBinary !== binaryPath) {
      lines.push('(allow file-read* ' + sbplLiteral(canonicalBinary) + ')');
      lines.push('(allow process-exec ' + sbplLiteral(canonicalBinary) + ')');
    }
  }
  return lines.join(String.fromCharCode(10)) + String.fromCharCode(10);
}

/**
 * Narrow profile for the host-launched SSH transport child. It inherits the
 * session's read restrictions and private temp, but cannot write any project
 * root, Git metadata, session socket, or launcher socket. Its only host
 * capability is data access to the user's SSH-agent socket.
 */
export function buildSessionGitTransportSeatbeltLayer(context, opts = {}) {
  if (opts.sshAuthSocket && !opts.knownHostsPath) {
    throw new Error('SSH transport requires an explicit known-hosts file');
  }
  const lines = [
    '',
    '; ===== per-session SSH transport child: no project or broker writes =====',
    '(deny process-exec)',
    '(allow process-exec ' + sbplLiteral('/usr/bin/ssh') + ')',
  ];
  const sshAgentSockets = [];
  const allowMetadataAncestors = (filePath) => {
    let current = path.dirname(filePath);
    while (true) {
      lines.push('(allow file-read-metadata ' + sbplLiteral(current) + ')');
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  };

  const transportReadDenyRoots = [
    ...(context.projectRoots ?? []),
    ...(context.foreignRoots ?? []),
    ...(context.protectedWriteRoots ?? []),
    ...(context.reservedScratchRoots ?? []),
    context.agentDir,
    context.sessionStorageRoot,
    context.scratch,
  ].filter(Boolean);
  for (const root of transportReadDenyRoots) {
    lines.push('(deny file-read* ' + sbplSubpath(root) + ')');
    lines.push('(deny file-write* ' + sbplSubpath(root) + ')');
  }
  // The SSH process may use only its own private temporary directory, never
  // another session's scratch or workspace.
  if (context.privateTempDir) {
    allowMetadataAncestors(context.privateTempDir);
    lines.push('(allow file-read* ' + sbplSubpath(context.privateTempDir) + ')');
    lines.push('(allow file-write* ' + sbplSubpath(context.privateTempDir) + ')');
  }
  for (const socketPath of [opts.sessionSocketPath, opts.gitSocketPath, opts.childLauncherSocketPath]) {
    if (!socketPath) continue;
    const socket = canonicalPath(socketPath);
    lines.push('(deny file-read* ' + sbplLiteral(socket) + ')');
    lines.push('(deny file-write* ' + sbplLiteral(socket) + ')');
  }

  if (opts.sshAuthSocket) {
    const socketValue = String(opts.sshAuthSocket);
    if (!path.isAbsolute(socketValue)) throw new Error('SSH agent socket path must be absolute');
    const rawSocket = path.resolve(socketValue);
    const canonicalSocket = canonicalPath(rawSocket);
    const forbiddenRoots = [
      ...(context.projectRoots ?? []),
      ...(context.protectedWriteRoots ?? []),
      ...(context.reservedScratchRoots ?? []),
      context.agentDir,
      context.sessionStorageRoot,
      context.privateTempDir,
    ].filter(Boolean);
    if (forbiddenRoots.some((root) => [rawSocket, canonicalSocket].some((socket) =>
      isPathInside(root, socket) || isPathInside(socket, root)))) {
      throw new Error('SSH agent socket overlaps a session or host-protected path');
    }
    if ((context.userDenyRead ?? []).some((deny) => [rawSocket, canonicalSocket].some((socket) =>
      isPathInside(deny, socket) || isPathInside(socket, deny)))) {
      throw new Error('SSH agent socket overlaps a denied-read path');
    }
    for (const socket of new Set([rawSocket, canonicalSocket])) {
      sshAgentSockets.push(socket);
      lines.push('(deny file-write* ' + sbplLiteral(socket) + ')');
      allowMetadataAncestors(socket);
      lines.push('(allow file-read-metadata ' + sbplLiteral(socket) + ')');
      lines.push('(allow file-read-data ' + sbplLiteral(socket) + ')');
      lines.push('(allow file-write-data ' + sbplLiteral(socket) + ')');
    }
  }

  if (opts.knownHostsPath) {
    const knownHostsValue = String(opts.knownHostsPath);
    if (!path.isAbsolute(knownHostsValue)) throw new Error('SSH known-hosts path must be absolute');
    const rawKnownHosts = path.resolve(knownHostsValue);
    if (path.basename(rawKnownHosts) !== 'known_hosts'
      || path.basename(path.dirname(rawKnownHosts)) !== '.ssh') {
      throw new Error('SSH known-hosts path must be the user .ssh/known_hosts file');
    }
    const canonicalKnownHosts = canonicalPath(rawKnownHosts);
    const hostHome = path.dirname(path.dirname(rawKnownHosts));
    const canonicalHome = canonicalPath(hostHome);
    const canonicalSshDir = canonicalPath(path.dirname(rawKnownHosts));
    if (!isPathInside(canonicalHome, canonicalSshDir)
      || !isPathInside(canonicalHome, canonicalKnownHosts)) {
      throw new Error("SSH known-hosts file must resolve inside the user's home directory");
    }
    const forbiddenRoots = [
      ...(context.projectRoots ?? []),
      ...(context.protectedWriteRoots ?? []),
      ...(context.reservedScratchRoots ?? []),
      context.agentDir,
      context.sessionStorageRoot,
      context.privateTempDir,
    ].filter(Boolean);
    if (forbiddenRoots.some((root) => [rawKnownHosts, canonicalKnownHosts].some((knownHosts) =>
      isPathInside(root, knownHosts) || isPathInside(knownHosts, root)))) {
      throw new Error('SSH known-hosts file overlaps a session or host-protected path');
    }
    if ((context.userDenyRead ?? []).some((deny) => [rawKnownHosts, canonicalKnownHosts].some((knownHosts) =>
      isPathInside(deny, knownHosts) || isPathInside(knownHosts, deny)))) {
      throw new Error('SSH known-hosts file overlaps a denied-read path');
    }
    // SSH runs with a private HOME. Deny the real host home entirely, then
    // reopen only known_hosts (and the exact agent socket above, if it lives
    // there) so the transport cannot read unrelated user files or credentials.
    for (const home of new Set([hostHome, canonicalHome])) {
      lines.push('(deny file-read* ' + sbplSubpath(home) + ')');
      lines.push('(deny file-write* ' + sbplSubpath(home) + ')');
    }
    // A user may choose a scratch root under HOME. Re-open only this session's
    // private temp directory after the host-home denial, never its shared parent.
    if (context.privateTempDir) {
      allowMetadataAncestors(context.privateTempDir);
      lines.push('(allow file-read* ' + sbplSubpath(context.privateTempDir) + ')');
      lines.push('(allow file-write* ' + sbplSubpath(context.privateTempDir) + ')');
    }
    // If the launchd agent socket itself lives under HOME, re-open only that
    // exact socket after the broader home denial. No other home content returns.
    for (const socket of sshAgentSockets) {
      allowMetadataAncestors(socket);
      lines.push('(allow file-read-metadata ' + sbplLiteral(socket) + ')');
      lines.push('(allow file-read-data ' + sbplLiteral(socket) + ')');
      lines.push('(allow file-write-data ' + sbplLiteral(socket) + ')');
    }
    for (const knownHosts of new Set([rawKnownHosts, canonicalKnownHosts])) {
      allowMetadataAncestors(knownHosts);
      lines.push('(deny file-write* ' + sbplLiteral(knownHosts) + ')');
      lines.push('(allow file-read-metadata ' + sbplLiteral(knownHosts) + ')');
      lines.push('(allow file-read-data ' + sbplLiteral(knownHosts) + ')');
    }
  }

  return lines.join(String.fromCharCode(10)) + String.fromCharCode(10);
}
