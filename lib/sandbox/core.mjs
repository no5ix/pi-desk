// Pi Desk sandbox core: policy normalization, canonical path handling, and the shared
// sensitive-path lists. Plain .mjs so the trusted launcher (bin/runtime.mjs), the web
// process (lib/runtime-launch.mjs), the TS runtime, and the vendored
// pi-background-tasks package can all load it without a build step.
//
// The OS Seatbelt profile is the security boundary. The path checks here are for
// policy construction, validation, and diagnostics only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SANDBOX_ENV = 'PI_DESK_SANDBOX';
export const SANDBOX_MODE_STRICT = 'strict';
export const SANDBOX_MODE_OFF = 'off';

/** Writable scratch root required by the policy (never all of /tmp). */
export const SANDBOX_TMP_ROOT = '/tmp/pi';
export const PERMISSIONS_FILE_NAME = 'pi-desk-permissions.json';

export function defaultPermissionSettings() {
  return {
    mode: SANDBOX_MODE_OFF,
    writableRoots: [],
    denyRead: [],
  };
}

export function normalizePermissionSettings(value) {
  const input = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const cleanPaths = (items) => {
    if (!Array.isArray(items)) return [];
    return [...new Set(items
      .filter((item) => typeof item === 'string' && item.trim().length > 0 && item.length <= 4096 && !item.includes(String.fromCharCode(0)))
      .map((item) => item.trim()))].slice(0, 128);
  };
  return {
    mode: input.mode === SANDBOX_MODE_STRICT ? SANDBOX_MODE_STRICT : SANDBOX_MODE_OFF,
    writableRoots: cleanPaths(input.writableRoots),
    denyRead: cleanPaths(input.denyRead),
  };
}

export function readPermissionSettings(agentDir) {
  const file = path.join(agentDir, PERMISSIONS_FILE_NAME);
  try {
    return normalizePermissionSettings(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch (error) {
    if (error?.code === 'ENOENT') return defaultPermissionSettings();
    throw new Error('cannot read Pi Desk permissions settings: ' + (error?.message || String(error)));
  }
}

/** Credential/config read denials. Extend via policy.extraSensitiveReads. */
export const SENSITIVE_READ_DENY = [
  '~/.ssh',
  '~/.aws',
  '~/.gnupg',
  '~/.netrc',
  '~/.git-credentials',
  '~/.pypirc',
  '~/.gem/credentials',
  '~/.vault-token',
  '~/.password-store',
  '~/.config/gcloud',
  '~/.npmrc',
  '~/.docker',
  '~/.azure',
  '~/.kube',
  '~/Library/Keychains',
  '~/.terraform.d/credentials.tfrc.json',
  '~/.config/gh',
];

/**
 * Credential files the sandboxed worker may not read from the real agent dir.
 * The trusted host brokers 0600 copies into the broker directory (inside the
 * sandbox-writable scratch root) and the app resolves these names there.
 */
export const BROKERED_AGENT_FILES = ['auth.json', 'models.json', 'mcp.json', 'mcp-auth.json'];

/**
 * Sensitive write denials applied recursively inside every writable root
 * (.env, .env.*, *.pem, *.key). SBPL regex sources; writePermissionReason()
 * mirrors them for diagnostics. The Seatbelt profile is the enforcement layer.
 */
/** Escape a canonical path for use inside an SBPL regex string. */
export function regexEscapePath(p) {
  const specials = new Set([".", "*", "+", "?", "^", "$", "{", "}", "(", ")", "|", "[", "]", "\\"]);
  let out = "";
  for (const ch of p) out += specials.has(ch) ? "\\" + ch : ch;
  return out;
}

export const SENSITIVE_WRITE_PATTERNS = [
  { id: 'env-file', regex: '^.*\\.env$', reason: '.env and *.env files are not writable' },
  { id: 'env-suffixed', regex: '^.*\\.env\\.[-A-Za-z0-9_]+$', reason: '.env.* files are not writable' },
  { id: 'key-material', regex: '^.*\\.(pem|key)$', reason: '*.pem and *.key files are not writable' },
];

/** Per-project directory write denials appended to every project root. */
export const PROJECT_WRITE_DENY_DIRS = ['.git/hooks'];

export function sandboxModeRequested(env = process.env) {
  return env[SANDBOX_ENV] === SANDBOX_MODE_STRICT;
}

export function defaultHome() {
  const h = process.env.PI_AGENT_HOME || process.env.HOME;
  if (h) return h;
  return os.homedir();
}

/** Expand a leading ~ (the SDK tilde-expands agent dirs; mirror it). */
export function expandHome(p, home = defaultHome()) {
  if (typeof p !== 'string' || p.length === 0) return p;
  if (p === '~') return home;
  if (p.startsWith('~/')) return path.join(home, p.slice(2));
  return p;
}

/**
 * Canonical path: symlinks in the existing prefix resolve (macOS /tmp ->
 * /private/tmp); a trailing component that does not exist is appended to the
 * canonical parent. Used for policy construction and diagnostics only.
 */
export function canonicalPath(p) {
  const abs = path.resolve(expandHome(p));
  let current = abs;
  const suffix = [];
  for (;;) {
    try {
      const real = fs.realpathSync(current);
      return path.join(real, ...suffix);
    } catch {
      const base = path.basename(current);
      const parent = path.dirname(current);
      if (parent === current) return path.join(current, ...suffix);
      suffix.unshift(base);
      current = parent;
    }
  }
}

/**
 * Directory-boundary containment on canonical paths. /tmp/pi-sibling is NOT
 * inside /tmp/pi; naive string-prefix matching is the bug this prevents.
 */
export function isPathInside(dir, child) {
  const d = canonicalPath(dir);
  const c = canonicalPath(child);
  if (c === d) return true;
  return c.startsWith(d + path.sep);
}

/** Closest existing ancestor for a destination path (writes to nonexistent files). */
export function resolveExistingAncestor(p) {
  const abs = path.resolve(expandHome(p));
  let current = abs;
  for (;;) {
    try {
      if (fs.existsSync(current)) return canonicalPath(current);
    } catch {}
    const parent = path.dirname(current);
    if (parent === current) return canonicalPath(path.sep);
    current = parent;
  }
}

/**
 * Diagnostic mirror of the Seatbelt write policy. Returns 'allowed' or a
 * 'denied: ...' reason. Security boundary: the OS profile, never this function.
 */
export function writePermissionReason(policy, targetPath) {
  // Match the canonical target, not its existing ancestor: a new .env/.key file
  // may have a harmless parent directory but must still be reported as denied.
  const resolved = canonicalPath(targetPath);
  for (const pattern of SENSITIVE_WRITE_PATTERNS) {
    if (new RegExp(pattern.regex).test(resolved)) return 'denied: ' + pattern.reason;
  }
  const writableRoots = policy.projectRoots ?? policy.writableRoots ?? [];
  for (const root of writableRoots) {
    for (const deny of policy.projectWriteDenyDirs ?? PROJECT_WRITE_DENY_DIRS) {
      if (isPathInside(path.join(root, deny), resolved)) {
        return 'denied: ' + deny + ' inside a project root is not writable';
      }
    }
    if (isPathInside(root, resolved)) return 'allowed';
  }
  return 'denied: outside the writable roots';
}

/**
 * Normalize a requested policy. Roots canonicalize; a root inside a read-denied
 * path (or the filesystem root) is refused. Returns { ok, policy | errors }.
 */
export function normalizePolicy(request, opts = {}) {
  const home = request.home ?? opts.home ?? defaultHome();
  const mode = request.mode === SANDBOX_MODE_STRICT ? SANDBOX_MODE_STRICT : SANDBOX_MODE_OFF;
  const errors = [];
  const writableRoots = [];
  const seen = new Set();
  for (const raw of request.writableRoots ?? []) {
    const canon = canonicalPath(expandHome(raw, home));
    if (canon === path.sep) { errors.push('refusing to make the filesystem root writable'); continue; }
    if (canon === canonicalPath(home)) { errors.push('refusing to make the home directory writable'); continue; }
    if (seen.has(canon)) continue;
    seen.add(canon);
    writableRoots.push(canon);
  }
  const tmpRoot = canonicalPath(SANDBOX_TMP_ROOT);
  const sensitiveReads = [];
  for (const raw of [...SENSITIVE_READ_DENY, ...(request.extraSensitiveReads ?? [])]) {
    const canon = canonicalPath(expandHome(raw, home));
    if (!sensitiveReads.includes(canon)) sensitiveReads.push(canon);
  }
  for (const root of writableRoots) {
    for (const deny of sensitiveReads) {
      if (isPathInside(deny, root)) errors.push('project root ' + root + ' is inside denied-read path ' + deny);
    }
  }
  const agentDir = request.agentDir ? canonicalPath(expandHome(request.agentDir, home)) : null;
  const maxRoots = request.maxProjectRoots ?? 64;
  const policy = {
    mode,
    workspace: request.workspace ? canonicalPath(expandHome(request.workspace, home)) : null,
    projectRoots: writableRoots.slice(0, maxRoots),
    tmpRoot,
    brokerDir: request.brokerDir ? canonicalPath(expandHome(request.brokerDir, home)) : null,
    agentDir,
    agentWritePaths: request.agentWritePaths ?? [],
    extraWritablePaths: (request.extraWritablePaths ?? []).map((p) => canonicalPath(expandHome(p, home))),
    // Regex write allowances (path-prefixed): sqlite sidecars (journal/wal/shm) and other
    // same-directory siblings a writer creates beside its file. Each one is anchored to the
    // canonical agent dir, never a bare pattern over the filesystem.
    extraWritableRegexes: (request.extraWritableRegexes ?? []).map((rx) => ({ regex: rx })),
    sensitiveReads,
    projectWriteDenyDirs: request.projectWriteDenyDirs ?? PROJECT_WRITE_DENY_DIRS,
    generatedAt: Date.now(),
  };
  if (writableRoots.length > maxRoots) errors.push('more than ' + maxRoots + ' writable roots');
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, policy };
}
, reason: '.env and *.env files are not writable' },
  { id: 'env-suffixed', regex: '^.*\\.env\\.[-A-Za-z0-9_]+$', reason: '.env.* files are not writable' },
  { id: 'key-material', regex: '^.*\\.(pem|key)$', reason: '*.pem and *.key files are not writable' },
];

/** Per-project directory write denials appended to every project root. */
export const PROJECT_WRITE_DENY_DIRS = ['.git/hooks'];

export function sandboxModeRequested(env = process.env) {
  return env[SANDBOX_ENV] === SANDBOX_MODE_STRICT;
}

export function defaultHome() {
  const h = process.env.PI_AGENT_HOME || process.env.HOME;
  if (h) return h;
  return os.homedir();
}

/** Expand a leading ~ (the SDK tilde-expands agent dirs; mirror it). */
export function expandHome(p, home = defaultHome()) {
  if (typeof p !== 'string' || p.length === 0) return p;
  if (p === '~') return home;
  if (p.startsWith('~/')) return path.join(home, p.slice(2));
  return p;
}

/**
 * Canonical path: symlinks in the existing prefix resolve (macOS /tmp ->
 * /private/tmp); a trailing component that does not exist is appended to the
 * canonical parent. Used for policy construction and diagnostics only.
 */
export function canonicalPath(p) {
  const abs = path.resolve(expandHome(p));
  let current = abs;
  const suffix = [];
  for (;;) {
    try {
      const real = fs.realpathSync(current);
      return path.join(real, ...suffix);
    } catch {
      const base = path.basename(current);
      const parent = path.dirname(current);
      if (parent === current) return path.join(current, ...suffix);
      suffix.unshift(base);
      current = parent;
    }
  }
}

/**
 * Directory-boundary containment on canonical paths. /tmp/pi-sibling is NOT
 * inside /tmp/pi; naive string-prefix matching is the bug this prevents.
 */
export function isPathInside(dir, child) {
  const d = canonicalPath(dir);
  const c = canonicalPath(child);
  if (c === d) return true;
  return c.startsWith(d + path.sep);
}

/** Closest existing ancestor for a destination path (writes to nonexistent files). */
export function resolveExistingAncestor(p) {
  const abs = path.resolve(expandHome(p));
  let current = abs;
  for (;;) {
    try {
      if (fs.existsSync(current)) return canonicalPath(current);
    } catch {}
    const parent = path.dirname(current);
    if (parent === current) return canonicalPath(path.sep);
    current = parent;
  }
}

/**
 * Diagnostic mirror of the Seatbelt write policy. Returns 'allowed' or a
 * 'denied: ...' reason. Security boundary: the OS profile, never this function.
 */
export function writePermissionReason(policy, targetPath) {
  // Match the canonical target, not its existing ancestor: a new .env/.key file
  // may have a harmless parent directory but must still be reported as denied.
  const resolved = canonicalPath(targetPath);
  for (const pattern of SENSITIVE_WRITE_PATTERNS) {
    if (new RegExp(pattern.regex).test(resolved)) return 'denied: ' + pattern.reason;
  }
  const writableRoots = policy.projectRoots ?? policy.writableRoots ?? [];
  for (const root of writableRoots) {
    for (const deny of policy.projectWriteDenyDirs ?? PROJECT_WRITE_DENY_DIRS) {
      if (isPathInside(path.join(root, deny), resolved)) {
        return 'denied: ' + deny + ' inside a project root is not writable';
      }
    }
    if (isPathInside(root, resolved)) return 'allowed';
  }
  return 'denied: outside the writable roots';
}

/**
 * Normalize a requested policy. Roots canonicalize; a root inside a read-denied
 * path (or the filesystem root) is refused. Returns { ok, policy | errors }.
 */
export function normalizePolicy(request, opts = {}) {
  const home = request.home ?? opts.home ?? defaultHome();
  const mode = request.mode === SANDBOX_MODE_STRICT ? SANDBOX_MODE_STRICT : SANDBOX_MODE_OFF;
  const errors = [];
  const writableRoots = [];
  const seen = new Set();
  for (const raw of request.writableRoots ?? []) {
    const canon = canonicalPath(expandHome(raw, home));
    if (canon === path.sep) { errors.push('refusing to make the filesystem root writable'); continue; }
    if (canon === canonicalPath(home)) { errors.push('refusing to make the home directory writable'); continue; }
    if (seen.has(canon)) continue;
    seen.add(canon);
    writableRoots.push(canon);
  }
  const tmpRoot = canonicalPath(SANDBOX_TMP_ROOT);
  const sensitiveReads = [];
  for (const raw of [...SENSITIVE_READ_DENY, ...(request.extraSensitiveReads ?? [])]) {
    const canon = canonicalPath(expandHome(raw, home));
    if (!sensitiveReads.includes(canon)) sensitiveReads.push(canon);
  }
  for (const root of writableRoots) {
    for (const deny of sensitiveReads) {
      if (isPathInside(deny, root)) errors.push('project root ' + root + ' is inside denied-read path ' + deny);
    }
  }
  const agentDir = request.agentDir ? canonicalPath(expandHome(request.agentDir, home)) : null;
  const maxRoots = request.maxProjectRoots ?? 64;
  const policy = {
    mode,
    workspace: request.workspace ? canonicalPath(expandHome(request.workspace, home)) : null,
    projectRoots: writableRoots.slice(0, maxRoots),
    tmpRoot,
    brokerDir: request.brokerDir ? canonicalPath(expandHome(request.brokerDir, home)) : null,
    agentDir,
    agentWritePaths: request.agentWritePaths ?? [],
    extraWritablePaths: (request.extraWritablePaths ?? []).map((p) => canonicalPath(expandHome(p, home))),
    // Regex write allowances (path-prefixed): sqlite sidecars (journal/wal/shm) and other
    // same-directory siblings a writer creates beside its file. Each one is anchored to the
    // canonical agent dir, never a bare pattern over the filesystem.
    extraWritableRegexes: (request.extraWritableRegexes ?? []).map((rx) => ({ regex: rx })),
    sensitiveReads,
    projectWriteDenyDirs: request.projectWriteDenyDirs ?? PROJECT_WRITE_DENY_DIRS,
    generatedAt: Date.now(),
  };
  if (writableRoots.length > maxRoots) errors.push('more than ' + maxRoots + ' writable roots');
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, policy };
}
