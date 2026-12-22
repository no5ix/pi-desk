// macOS Seatbelt (SBPL) profile generation for the Pi Desk worker sandbox.
//
// Shape: (allow default) then (deny file-write*) + explicit write allowances,
// recursive sensitive write denials (.env / .env.* / *.pem / *.key / .git/hooks),
// and credential read denials. Network stays unrestricted (documented: readable
// data can be transmitted externally). All paths in the profile are canonical
// (macOS /tmp resolves to /private/tmp); (subpath ...) matches a directory and
// strictly below it, so /private/tmp/pi does NOT match /private/tmp/pi-sibling.
import {
  SENSITIVE_WRITE_PATTERNS,
  SENSITIVE_READ_PATTERNS,
  PROJECT_WRITE_DENY_DIRS,
  canonicalPath,
  isPathInside,
} from './core.mjs';

/** SBPL string escaping: backslash and double quote. No shell involved. */
export function sbplString(p) {
  return String(p).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export function sbplLiteral(p) {
  return '(literal "' + sbplString(p) + '")';
}

export function sbplSubpath(p) {
  return '(subpath "' + sbplString(p) + '")';
}

/**
 * Build the Seatbelt profile for a normalized policy.
 * opts.systemReadPaths: libraries/system paths readable (system defaults cover
 * them via (allow default) — the profile is write-centric plus read denials).
 */
export function buildSeatbeltProfile(policy, opts = {}) {
  if (policy.mode !== 'strict') throw new Error('buildSeatbeltProfile requires mode=strict');
  const writable = [];
  const seen = new Set();
  const addWritable = (p) => {
    const canon = canonicalPath(p);
    if (canon === '/') throw new Error('refusing filesystem-root write allowance');
    if (seen.has(canon)) return;
    seen.add(canon);
    writable.push(canon);
  };
  // tmpRoot is writable as a whole only when the caller did not narrow it.
  // With narrowTmp the shared scratch is NOT a shared writable root: only the
  // named host-owned scratch subpaths are, the scratch root itself accepts
  // directory creation (the worker's own mkdirs), and the named sockets accept
  // data. Per-session executors additionally revoke /tmp/pi in their session
  // layer (session-context.mjs), so no process model controls ever gets the
  // broad scratch back.
  const narrow = opts.narrowTmp ?? null;
  if (!narrow) addWritable(policy.tmpRoot);
  for (const root of policy.projectRoots) addWritable(root);
  for (const p of policy.agentWritePaths) addWritable(canonicalPath(p));
  for (const p of policy.extraWritablePaths) addWritable(p);
  if (opts.brokerDir) addWritable(opts.brokerDir);

  const lines = [];
  lines.push('(version 1)');
  lines.push('(allow default)');
  lines.push('');
  lines.push('; write: deny-all, then allow only the roots below');
  lines.push('(deny file-write*)');
  for (const dev of ['/dev/null', '/dev/dtracehelper', '/dev/zero', '/dev/random', '/dev/urandom', '/dev/tty']) {
    lines.push('(allow file-write-data ' + sbplLiteral(dev) + ')');
  }
  lines.push('(allow file-write-data (subpath "/dev/fd/"))');
  lines.push('(allow file-write-create (literal "/dev/ptmx"))');
  lines.push('(allow file-write-data (literal "/dev/ptmx"))');
  lines.push('(allow file-write* (regex "^/dev/ttys[0-9]+$"))');
  lines.push('(allow file-write-create ' + sbplLiteral('/dev/fd/') + ')');
  lines.push('(allow file-write*');
  for (const w of writable) lines.push('  ' + sbplSubpath(w));
  lines.push(')');
  if (narrow) {
    lines.push('; narrowed scratch: the shared root is NOT writable at all. SBPL evaluates a');
    lines.push('; create against the PARENT directory, so even a (literal tmpRoot) create allowance');
    lines.push('; makes everything under the root creatable (and SBPL subpath matching is a string');
    lines.push('; prefix, so (subpath /tmp/pi) reaches /tmp/pi-sibling-*). The host creates the');
    lines.push('; scratch root and its fixed subdirectories at plan time, unsandboxed; the worker');
    lines.push('; only ever writes inside the named subpaths below, and only named sockets take data.');
    for (const p of narrow.subpaths ?? []) {
      lines.push('(allow file-write* ' + sbplSubpath(canonicalPath(p)) + ')');
    }
    for (const s of narrow.literals ?? []) {
      lines.push('(allow file-write-data ' + sbplLiteral(canonicalPath(s)) + ')');
    }
    // A rename is enforced as an UNLINK on the source's parent directory plus a
    // CREATE on the destination's. The old profile granted both by making the
    // whole scratch root writable; with the root narrowed, the state trees that
    // atomically replace files (temp + rename) need the unlink component
    // explicitly. Destination creation stays bound to the writable-root set, so
    // this never lets a rename mint a name where writes were never allowed.
    // Directory creation is checked against the PARENT, so the state trees that
    // atomically replace files (temp + rename) and take lock directories need an
    // explicit create allowance on their own directory; the destination-content
    // and unlink checks stay bound to the writable-root set above.
    for (const r of narrow.createRoots ?? []) {
      lines.push('(allow file-write-create ' + sbplSubpath(canonicalPath(r)) + ')');
    }
    for (const r of narrow.unlinkRoots ?? []) {
      lines.push('(allow file-write-unlink ' + sbplSubpath(canonicalPath(r)) + ')');
    }
  }
  // Explicit host-owned directories that must remain non-writable even when
  // a broader writable root or optional regex allowance would otherwise include them.
  for (const deny of (opts.deniedWritePaths ?? [])) {
    lines.push('(deny file-write* ' + sbplSubpath(canonicalPath(deny)) + ')');
  }
  // Path-anchored regex allowances for same-directory sidecars (sqlite journal/wal/shm).
  for (const rx of policy.extraWritableRegexes ?? []) {
    lines.push('(allow file-write* (regex "' + sbplString(rx.regex) + '"))');
  }
  lines.push('');
  lines.push('; recursive sensitive write denials (precede the root allowances in evaluation)');
  for (const pattern of SENSITIVE_WRITE_PATTERNS) {
    lines.push('(deny file-write* (regex "' + sbplString(pattern.regex) + '"))');
  }
  for (const root of policy.projectRoots) {
    for (const deny of policy.projectWriteDenyDirs ?? PROJECT_WRITE_DENY_DIRS) {
      lines.push('(deny file-write* ' + sbplSubpath(canonicalPath(root + '/' + deny)) + ')');
    }
  }
  // Reassert host-owned paths after every optional write allowance.
  for (const deny of (opts.deniedWritePaths ?? [])) {
    lines.push('(deny file-write* ' + sbplSubpath(canonicalPath(deny)) + ')');
  }
  // SBPL resolves create/unlink checks against the directory a path enters, and an
  // operation-specific allowance (the narrow scratch's file-write-create/unlink on
  // the agent dir) outranks a wildcard (deny file-write*) for that operation. Without
  // these op-specific denials a worker can mint and delete names INSIDE a host-owned
  // denied directory (measured on macOS 15: mkdir/create/unlink under the broker
  // directory returned EPERM only after these lines were added). The wildcard stays
  // for data/rename/chmod; these close the create/unlink gap.
  for (const deny of (opts.deniedWritePaths ?? [])) {
    const p = sbplSubpath(canonicalPath(deny));
    lines.push('(deny file-write-create ' + p + ')');
    lines.push('(deny file-write-unlink ' + p + ')');
  }
  lines.push('');
  lines.push('; credential read denials');
  // SDKs commonly lstat/stat credential files before deciding whether to read them.
  // Denying file-read* also denies metadata operations and causes EPERM during model
  // discovery. Deny file contents only: metadata is not secret, while credentials
  // remain unreadable and are supplied exclusively through the brokered snapshot.
  for (const deny of policy.sensitiveReads) {
    lines.push('(deny file-read-data ' + sbplSubpath(deny) + ')');
  }
  // Path-pattern credential reads (.env / .env.* contents, recursively, any
  // canonical path). The regex runs over the kernel-resolved path, so a
  // symlink cannot dodge it; metadata stays visible for ordinary tooling.
  for (const pattern of (policy.sensitiveReadPatterns ?? SENSITIVE_READ_PATTERNS)) {
    lines.push('(deny file-read-data (regex "' + sbplString(pattern.regex) + '"))');
  }
  for (const deny of (opts.deniedReadPaths ?? [])) {
    lines.push('(deny file-read* ' + sbplSubpath(canonicalPath(deny)) + ')');
  }
  for (const deny of opts.deniedLiteralReads ?? []) {
    lines.push('(deny file-read-data ' + sbplLiteral(deny) + ')');
  }
  return lines.join('\n') + '\n';
}

/** The agent-dir credential files to deny reading from the real agent dir. */
export function agentCredentialReads(policy, names) {
  if (!policy.agentDir) return [];
  const out = [];
  for (const name of names) {
    const p = canonicalPath(policy.agentDir + '/' + name);
    if (!isPathInside(policy.agentDir, p)) throw new Error('brokered file escapes agentDir: ' + name);
    out.push(p);
  }
  return out;
}
