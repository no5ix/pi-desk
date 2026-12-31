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
// The base profile's named agent-state write allowlist, re-asserted at the end
// of the session layer (SBPL is last-match-wins). These are const arrays and a
// function declaration consumed at call time, so the launch <-> session-context
// import cycle cannot observe an uninitialized binding.
import { AGENT_WRITE_DIRS, AGENT_WRITE_FILES, HOST_ONLY_AGENT_FILES, agentAtomicTempWriteRegexes } from './launch.mjs';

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
 * opts: { sessionId, cwd, agentDir, permissionSettings, foreignRoots, sharedWritableFiles, home }
 *  - cwd: the session's workspace (canonicalized here).
 *  - permissionSettings: the Settings -> Permissions snapshot applicable at creation
 *    time ({ writableRoots, denyRead }); the per-session snapshot is frozen into the
 *    context so a later settings change never mutates a live executor.
 *  - foreignRoots: project roots owned by OTHER live sessions, write-denied for this one.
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
  const agentDir = opts.agentDir ? canonicalPath(expandHome(opts.agentDir, home)) : null;
  // Session JSONL and metadata are shared SDK persistence, not executor workspace.
  // Executors may read them (the app intentionally keeps ordinary reads open), but
  // model-controlled filesystem operations must never mutate any session's records.
  const sessionStorageRoot = agentDir ? canonicalPath(path.join(agentDir, 'sessions')) : null;
  if (agentDir && (isPathInside(agentDir, workspace) || isPathInside(workspace, agentDir))) {
    return { ok: false, errors: ['session workspace overlaps the Pi agent data directory'] };
  }
  const settings = opts.permissionSettings ?? {};
  const wantedRoots = [workspace, ...(settings.writableRoots ?? [])];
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
    if (seen.has(canon)) continue;
    seen.add(canon);
    projectRoots.push(canon);
    if (projectRoots.length > 64) { errors.push('more than 64 writable roots for one session'); break; }
  }
  // Exact shared files are host-owned capabilities (for example the canonical
  // pi-desk-conf.json). Never turn their parent directory into a writable root.
  const sharedWritableFiles = [];
  for (const raw of (opts.sharedWritableFiles ?? [])) {
    if (typeof raw !== 'string' || !path.isAbsolute(raw)) {
      errors.push('shared writable file must be an absolute path: ' + raw);
      continue;
    }
    let canon;
    try {
      canon = canonicalPath(raw);
      if (canon === path.sep) { errors.push('refusing to make the filesystem root a shared writable file'); continue; }
      if (fs.existsSync(canon) && !fs.statSync(canon).isFile()) {
        errors.push('shared writable path is not a file: ' + canon);
        continue;
      }
    } catch (error) {
      errors.push('cannot canonicalize shared writable file: ' + raw + ' (' + (error?.message || error) + ')');
      continue;
    }
    if (!sharedWritableFiles.includes(canon)) sharedWritableFiles.push(canon);
    if (sharedWritableFiles.length > 8) { errors.push('more than 8 shared writable files for one session'); break; }
  }
  const privateTempDir = sessionTempDir(sessionId);

  // Reads stay open by default (the app's model). Preserve the base profile's
  // built-in credential denials (content-only at the OS layer, see
  // buildSessionSeatbeltLayer) and explicit user denyRead settings; other
  // workspaces and session temp files remain readable.
  const denyRead = [];
  const pushDeny = (p) => {
    try {
      const canon = canonicalPath(expandHome(String(p), home));
      if (!denyRead.includes(canon)) denyRead.push(canon);
    } catch { /* an unexpandable deny entry fails closed below when checked */ }
  };
  for (const entry of SENSITIVE_READ_DENY) pushDeny(entry);
  for (const entry of (settings.denyRead ?? [])) pushDeny(entry);
  if (agentDir) {
    // A legacy broker copy directory left behind by an older install still
    // carries credential copies: no session may read it.
    pushDeny(path.join(agentDir, 'pi-web', 'sandbox-broker'));
  }
  // Older installs materialized delegated agent credentials under the shared
  // scratch; those copies stay content-denied forever, sessions included.
  pushDeny(canonicalPath(SANDBOX_TMP_ROOT + '/delegate-agent'));
  const foreignRoots = [];
  for (const raw of (opts.foreignRoots ?? [])) {
    try {
      const canon = canonicalPath(expandHome(String(raw), home));
      if (seen.has(canon)) continue; // this session owns it: never read-deny its own roots
      if (!foreignRoots.includes(canon)) foreignRoots.push(canon);
    } catch {
      errors.push('cannot canonicalize foreign root: ' + raw);
    }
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
      sharedWritableFiles,
      privateTempDir,
      sessionStorageRoot,
      agentDir,
      foreignRoots,
      denyRead,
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
 * Seatbelt layer for one session, appended after the host-owned session BASE
 * profile (session-base.sb: lib/sandbox/launch.mjs buildSessionBaseProfile -
 * the agent-state baseline with NO project-root writes and the credential,
 * sensitive-write, host-profile and Git-execution denials). The effective
 * executor policy is base + this layer: this layer is the ONLY place a
 * workspace becomes writable, and only for its owning session.
 *
 * SBPL is last-match-wins, so the emitted order is load-bearing:
 *  1. revoke the shared scratch (/tmp/pi) write allowance the base profile grants;
 *  2. allow only this session's private temp dir, the named extension stores under
 *     the scratch HOME the launcher hands the executor (opts.homeExtensionStores -
 *     the base's store allowances are swallowed by step 1, so they are re-asserted
 *     here, each with the create-only chain under opts.homeExtensionStoreRoot that
 *     makes a NESTED store reachable) and its own roots;
 *  3. re-assert the sensitive write denials and the per-root .git/hooks
 *     denials AFTER the new allowances (the allowances come later, so the denials
 *     must come last to keep winning);
 *  4. deny the project roots of other live sessions. Those roots are not in this
 *     session's allowance set (the base grants no project roots), so this is
 *     defense in depth - it matters for a foreign workspace NESTED inside one of
 *     this session's allowed roots, where the subpath allowance would otherwise
 *     reach it (documented limitation: roots registered after this executor
 *     launched are not denied, process profiles are immutable by OS design).
 *     A foreign root that ENCLOSES one of this session's own roots is denied
 *     BEFORE the allowances instead: last-match-wins would otherwise let the
 *     parent's denial swallow the nested own root, leaving the inner session
 *     unable to write its own workspace. Shared config files are granted again
 *     after the foreign denials, so the canonical config stays writable even
 *     when it sits beneath another session's workspace;
 *  5. re-assert only credential and explicit user read denials. Ordinary files,
 *     foreign workspaces, and other sessions' temp files remain readable by design.
 * A running profile never widens: policy changes retire the executor and build a
 * new one.
 */
/**
 * The intermediate directories under `root` that lead to a named `store`. `root` (the
 * HOME) is never named: creating it is a write to the HOME root, which stays denied.
 * Returns nothing when no root is given, so a caller that names only top-level stores is
 * unaffected. Callers pass the HOME the store sits under - passing a directory ABOVE the
 * HOME would name the HOME itself, which is why the launcher names `scratchHome`.
 */
function homeStoreParentPaths(store, root) {
  if (typeof root !== 'string' || !root) return [];
  const base = canonicalPath(root);
  const relative = path.relative(base, store);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return [];
  const out = [];
  let current = base;
  for (const part of relative.split(path.sep).slice(0, -1)) {
    current = path.join(current, part);
    if (current === base) continue;
    out.push(canonicalPath(current));
  }
  return out;
}

export function buildSessionSeatbeltLayer(context, opts = {}) {
  const lines = [];
  lines.push('');
  lines.push('; ===== pi-desk per-session sandbox (session ' + context.sessionId + ', v' + context.version + ') =====');
  const tmpRoot = canonicalPath(SANDBOX_TMP_ROOT);
  lines.push('; the shared scratch is NOT a shared writable root: revoke it, then allow only this session');
  lines.push('(deny file-write* ' + sbplSubpath(tmpRoot) + ')');
  lines.push('(allow file-write* ' + sbplSubpath(context.privateTempDir) + ')');

  // The executor's HOME is <scratch>/home (bin/child-launcher.mjs), which the
  // revocation above just closed. Re-open ONLY the named extension stores under it:
  // an in-process extension hook resolves ~/.context-mode through the child's HOME,
  // and a store under a revoked HOME fails with EPERM at session start (the report:
  // `hooks: store failed: EPERM: operation not permitted, mkdir '<scratch>/home/.context-mode'`).
  // The argument is host-owned and may name nothing outside the shared scratch: a
  // grant above the revoked subtree would silently undo the revocation.
  for (const store of (opts.homeExtensionStores ?? [])) {
    const canon = canonicalPath(store);
    if (!isPathInside(tmpRoot, canon) || canon === tmpRoot) {
      throw new Error('home extension store escapes the shared scratch root: ' + store);
    }
    // A store nested below the HOME root (Library/Application Support/Peekaboo) is
    // unreachable by its own allowance alone: creating <HOME>/Library is a write ABOVE
    // the leaf, and the HOME root stays denied by design. Open each intermediate
    // directory CREATE-ONLY - file-write-create on exactly that path, never a subpath
    // write - so the store can be created and written while the HOME root, the
    // directories' contents and every unnamed path stay closed.
    for (const parent of homeStoreParentPaths(canon, opts.homeExtensionStoreRoot)) {
      lines.push('(allow file-write-create ' + sbplLiteral(parent) + ')');
    }
    lines.push('(allow file-write* ' + sbplSubpath(canon) + ')');
  }

  const sessionSocketPath = opts.sessionSocketPath ? canonicalPath(opts.sessionSocketPath) : null;
  if (sessionSocketPath) {
    // The executor binds its own control socket; create/write/unlink of exactly
    // that path, never the sock directory.
    lines.push('(allow file-write* ' + sbplLiteral(sessionSocketPath) + ')');
  }
  // A foreign workspace that CONTAINS one of this session's roots (the inner half
  // of a nested topology: Session B's workspace sits inside Session A's) is denied
  // here, before the allowances, so the own-root allowance below still wins inside
  // that root while the rest of the foreign root stays denied. Denying it after the
  // allowances would swallow the own root too (last-match-wins) and the inner
  // session could not write its own workspace.
  const ownRoots = context.projectRoots ?? [];
  const foreignRoots = context.foreignRoots ?? [];
  const enclosesOwnRoot = (foreign) => ownRoots.some((root) => root !== foreign && isPathInside(foreign, root));
  for (const root of foreignRoots.filter(enclosesOwnRoot)) {
    lines.push('(deny file-write* ' + sbplSubpath(root) + ')');
  }
  for (const root of ownRoots) {
    lines.push('(allow file-write* ' + sbplSubpath(root) + ')');
  }

  // SBPL is last-match-wins. Revoke every other live workspace after the
  // allowances, except the ones that enclose an own root: those were denied
  // before the allowances, and denying them again here would swallow the own
  // root the allowance just opened. A foreign workspace nested inside one of
  // this session's roots stays denied here, after its allowance.
  for (const root of foreignRoots.filter((foreign) => !enclosesOwnRoot(foreign))) {
    lines.push('(deny file-write* ' + sbplSubpath(root) + ')');
  }

  // Shared config files are exact-file capabilities, not writable roots.
  // Permit the lock and same-directory atomic replacement temp files too.
  // This follows foreign-root denials so the canonical config stays writable
  // even if it happens to be beneath another session's workspace.
  for (const file of (context.sharedWritableFiles ?? [])) {
    const dir = path.dirname(file);
    const base = path.basename(file);
    lines.push('(allow file-write* ' + sbplLiteral(file) + ')');
    lines.push('(allow file-write* ' + sbplLiteral(file + '.lock') + ')');
    const tempRegex = '^' + regexEscapePath(dir) + String.raw`/\.` + regexEscapePath(base) + String.raw`-.*\.tmp$`;
    lines.push('(allow file-write* (regex "' + sbplString(tempRegex) + '"))');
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
  // Revoke shared SDK session persistence AFTER all user/project write allows.
  // The trusted worker owns session writes; executors retain read-only visibility.
  if (context.sessionStorageRoot) {
    const sessions = sbplSubpath(context.sessionStorageRoot);
    lines.push('(deny file-write* ' + sessions + ')');
    lines.push('(deny file-write-create ' + sessions + ')');
    lines.push('(deny file-write-unlink ' + sessions + ')');
  }

  lines.push('; prevent direct Git binaries/helpers from bypassing the host Git broker');
  lines.push('(deny process-exec (regex "^.*/git[^/]*$"))');
  for (const binaryPath of opts.gitBinaryPaths ?? []) {
    lines.push('(deny file-read* ' + sbplLiteral(canonicalPath(binaryPath)) + ')');
  }
  if (opts.gitShimPath) {
    const shimPath = path.resolve(opts.gitShimPath);
    const canonicalShimPath = canonicalPath(shimPath);
    lines.push('(allow process-exec ' + sbplLiteral(canonicalShimPath) + ')');
    // The shim carries the owning session's Git broker bearer in its environment.
    // A worker must not replace it with a copied Git binary or another program
    // while retaining the process-exec exception above.
    lines.push('(deny file-write* ' + sbplLiteral(shimPath) + ')');
    if (canonicalShimPath !== shimPath) {
      lines.push('(deny file-write* ' + sbplLiteral(canonicalShimPath) + ')');
    }
  }
  if (opts.gitSocketPath) {
    const gitSocket = sbplLiteral(canonicalPath(opts.gitSocketPath));
    // The worker may connect to its own broker socket, but cannot unlink or
    // replace the host listener with a symlink or a fake endpoint.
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

  // Re-assert the base profile's named agent-state write grants LAST, in the
  // base's exact shape (named dirs, named files, atomic-temp siblings). The
  // base emits them before this layer revokes the shared scratch, and Seatbelt
  // is last-match-wins: with the agent dir under the scratch root (the suites;
  // a moved agent dir) the revocation would silently swallow every agent grant
  // the base emitted. The shared session-record tree is deliberately excluded:
  // this layer's denial of AGENT/sessions must stay the last match for it, so
  // model-facing executors can never mutate session records.
  if (context.agentDir) {
    const agent = canonicalPath(context.agentDir);
    const tmpRoot = canonicalPath(SANDBOX_TMP_ROOT);
    if (isPathInside(tmpRoot, agent) && agent !== tmpRoot) {
      // Measured Seatbelt semantics: a subpath denial beats any later regex
      // grant, and no regex grant can restore writes inside a denied subtree.
      // With the agent tree under the shared scratch, the revocation above
      // swallows every named base grant, so the only shape that works is a
      // subpath re-allow of the agent tree, immediately re-constrained by this
      // layer's own denials: the shared session-record tree stays unwritable,
      // and every sensitive write pattern (.env, *.pem, *.key, ...) stays
      // denied inside the tree. Outside the scratch (the production agent dir)
      // this branch never runs; the tree's width there stays the base's
      // named allowlist, unchanged.
      lines.push('(allow file-write* ' + sbplSubpath(agent) + ')');
      if (context.sessionStorageRoot && isPathInside(agent, context.sessionStorageRoot)) {
        const records = sbplSubpath(context.sessionStorageRoot);
        lines.push('(deny file-write* ' + records + ')');
        lines.push('(deny file-write-create ' + records + ')');
        lines.push('(deny file-write-unlink ' + records + ')');
      }
      for (const pattern of SENSITIVE_WRITE_PATTERNS) {
        lines.push('(deny file-write* (regex "' + sbplString(pattern.regex) + '"))');
      }
      // The subpath re-allow above would re-grant the host-only credential files
      // (the base profile no longer grants them); deny them last, in every
      // write operation, so a session cannot overwrite, truncate, unlink or
      // rename-replace auth.json / mcp.json / mcp-auth.json.
      for (const file of HOST_ONLY_AGENT_FILES) {
        const lit = sbplLiteral(path.join(agent, file));
        lines.push('(deny file-write* ' + lit + ')');
        lines.push('(deny file-write-create ' + lit + ')');
        lines.push('(deny file-write-unlink ' + lit + ')');
        // Temp+rename staging siblings (.<file>-<uuid>.tmp) are denied too:
        // the subpath re-allow above would otherwise let a session stage a
        // replacement beside the host-only file.
        const tmpRx = '^' + regexEscapePath(agent) + String.raw`/\.` + regexEscapePath(file) + String.raw`-.*\.tmp$`;
        lines.push('(deny file-write* (regex "' + sbplString(tmpRx) + '"))');
      }
    } else {
      for (const dir of AGENT_WRITE_DIRS) {
        if (dir === 'sessions') continue;
        lines.push('(allow file-write* ' + sbplSubpath(path.join(agent, dir)) + ')');
      }
      for (const file of AGENT_WRITE_FILES) {
        lines.push('(allow file-write* ' + sbplLiteral(path.join(agent, file)) + ')');
      }
      for (const rx of agentAtomicTempWriteRegexes(agent)) {
        lines.push('(allow file-write* (regex "' + sbplString(rx) + '"))');
      }
      // Host-only credential/config files: denied last so no earlier grant
      // (base profile, temp siblings) can make them session-writable.
      for (const file of HOST_ONLY_AGENT_FILES) {
        const lit = sbplLiteral(path.join(agent, file));
        lines.push('(deny file-write* ' + lit + ')');
        lines.push('(deny file-write-create ' + lit + ')');
        lines.push('(deny file-write-unlink ' + lit + ')');
      }
    }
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
