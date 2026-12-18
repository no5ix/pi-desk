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
  addWritable(policy.tmpRoot);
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
  // Explicit metadata subdirectories that must remain non-writable even when
  // their parent Git directory is granted for ordinary Git operations.
  for (const deny of (opts.deniedWritePaths ?? [])) {
    lines.push('(deny file-write* ' + sbplSubpath(canonicalPath(deny)) + ')');
  }
  for (const deny of (opts.deniedLiteralWrites ?? [])) {
    lines.push('(deny file-write* ' + sbplLiteral(canonicalPath(deny)) + ')');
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
  for (const deny of (opts.deniedLiteralWrites ?? [])) {
    lines.push('(deny file-write* ' + sbplLiteral(canonicalPath(deny)) + ')');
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
