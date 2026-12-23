// Pi Desk session sandbox core: policy normalization, canonical path handling, and the shared
// sensitive-path lists. Plain .mjs so the trusted launcher (bin/runtime.mjs), the trusted child
// launcher (bin/child-launcher.mjs), the runtime process, and the web process can all load it
// without a build step.
//
// The OS Seatbelt profile is the security boundary, and there is exactly one of them per worker
// session: the per-session executor profile applied by the trusted child launcher. The Pi SDK
// runtime itself runs unsandboxed (normal macOS user permissions); `mode` here is the per-session
// sandbox policy switch. The path checks here are for policy construction, validation, and
// diagnostics only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Marker set in the environment of a session executor and everything it spawns (shell tools,
 * task children) so in-session code can tell it runs under a per-session Seatbelt profile.
 * The runtime process never carries it.
 */
export const SANDBOX_ENV = 'PI_DESK_SANDBOX';
export const SANDBOX_MODE_STRICT = 'strict';
export const SANDBOX_MODE_OFF = 'off';

/** Writable scratch root required by the policy (never all of /tmp). */
export const SANDBOX_TMP_ROOT = '/tmp/pi';
export const PERMISSIONS_FILE_NAME = 'pi-desk-permissions.json';

/**
 * The persisted policy. `mode` is the PER-SESSION sandbox switch (strict = every worker session
 * runs its model-controlled work under its own Seatbelt profile; off = no OS sandbox at all). The
 * runtime has no sandbox and no mode of its own. `writableRoots` and `denyRead` are per-session
 * settings. A legacy file may still carry `runtimeWritableRoots`; the runtime is unsandboxed now,
 * so that field is dropped on read and rewritten away on the next save. A file with no `mode`
 * defaults to STRICT (fail closed): removing the runtime sandbox must never silently leave
 * sessions unrestricted.
 */
export function defaultPermissionSettings() {
  return {
    mode: SANDBOX_MODE_STRICT,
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
    mode: input.mode === SANDBOX_MODE_OFF ? SANDBOX_MODE_OFF : SANDBOX_MODE_STRICT,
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

/**
 * Credential/config read denials. Extend via policy.extraSensitiveReads.
 *
 * Content-only at the OS layer (file-read-data): stat/lstat/directory listing
 * stay allowed (the base profile documents why - SDKs lstat credential paths
 * during model discovery, and metadata of a credential store is not the
 * secret), while reading the credential bytes themselves is EPERM. Paths are
 * canonicalized in normalizePolicy, so a symlinked prefix (~/.config -> a
 * symlinked directory, /tmp -> /private/tmp) resolves to the same denied
 * vnode path the kernel checks; the kernel matches the RESOLVED path, so a
 * symlink inside a project pointing at ~/.ssh/id_rsa lands on the denial.
 *
 * .pem/.key are deliberately NOT denied by name: they are overwhelmingly
 * ordinary source and certificate material (public certs, TLS chains, test
 * fixtures, package data), and blanket name denials break the intended broad
 * readability. Private keys live in stores denied above (SSH, GPG, cloud
 * CLIs, ACME clients below); the OS Keychain denial covers the platform
 * store. Symlink-anchored key files outside those stores remain readable -
 * the same exposure the broad-read model accepts for every other file.
 */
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
  // Additional credential stores (measured common on developer machines):
  '~/.config/git/credentials', // git credential.helper store (XDG location)
  '~/.dockercfg', // legacy Docker registry auth file
  '~/.config/containers', // podman/containers registry authfile
  '~/.config/npm', // npm global prefix store: .npmrc with registry tokens
  '~/.config/configstore', // update-notifier/legacy CLI token store
  '~/.config/aws-sso', // aws sso / aws-sso-tools token caches
  '~/.aws-sso', // aws-sso-cli profile/token store
  '~/.boto', // legacy AWS SDK credentials file
  '~/.gsutil', // gsutil stored credentials/OAuth caches
  '~/.oci', // Oracle Cloud CLI config with API signing keys
  '~/.bluemix', // IBM Cloud CLI apikeys/config
  '~/.config/openstack', // clouds.yaml with passwords
  '~/.config/doctl', // DigitalOcean CLI access tokens
  '~/.config/azure', // azure CLI service-principal/token store
  '~/.config/pypoetry', // poetry pypi-token configuration
  '~/.subversion/auth', // svn auth store (server passwords)
  '~/.acme.sh', // acme.sh account keys and issued certificates/keys
  '~/.copilot', // GitHub Copilot CLI auth
  '~/.op', // 1Password CLI session/account material
  '~/.lastpass', // LastPass CLI credentials cache
  '~/.huggingface', // HF CLI/stored access tokens
  '~/.cache/huggingface', // huggingface_hub token file
  '~/.android/adbkey', // adb private key
  '~/.m2/settings-security.xml', // Maven master password
];

/**
 * Path-pattern credential read denials applied recursively (SBPL regex
 * sources; readPermissionReason() mirrors them for diagnostics).
 *
 * .env / .env.* are denied by CONTENT (file-read-data): a project secret file
 * is the single most common credential location on developer machines, and
 * the app's model is "read anything except explicit credential stores". A
 * template committed as .env.example is denied too - path-based enforcement
 * cannot see content, and the deny is the safer side of that trade. .pem/.key
 * are NOT read-denied by name (see the note above); their write denials stay
 * in SENSITIVE_WRITE_PATTERNS.
 */
export const SENSITIVE_READ_PATTERNS = [
  { id: 'env-file', regex: '^.*\\.env$', reason: '.env files are not readable' },
  { id: 'env-suffixed', regex: '^.*\\.env\\.[-A-Za-z0-9_]+$', reason: '.env.* files are not readable' },
];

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
export const PROJECT_WRITE_DENY_DIRS = ['.git'];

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
 * Diagnostic mirror of the Seatbelt credential READ policy. Returns 'allowed'
 * or a 'denied: ...' reason for the canonical target. Security boundary: the
 * OS profile, never this function. Symlinks resolve via canonicalPath, so a
 * symlinked path reports exactly what the kernel will enforce on the target.
 */
export function readPermissionReason(policy, targetPath) {
  const resolved = canonicalPath(targetPath);
  for (const pattern of policy.sensitiveReadPatterns ?? SENSITIVE_READ_PATTERNS) {
    if (new RegExp(pattern.regex).test(resolved)) return 'denied: ' + pattern.reason;
  }
  for (const deny of policy.sensitiveReads ?? []) {
    if (isPathInside(deny, resolved)) return 'denied: inside a protected credential store';
  }
  return 'allowed';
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
      if (deny === '.git' && isPathInside(root, resolved)) {
        const relative = path.relative(root, resolved);
        if (relative.split(path.sep).includes('.git')) {
          return 'denied: Git metadata inside a project root is not writable';
        }
      } else if (isPathInside(path.join(root, deny), resolved)) {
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
  const agentDir = request.agentDir ? canonicalPath(expandHome(request.agentDir, home)) : null;
  const extraWritablePaths = (request.extraWritablePaths ?? []).map((p) => canonicalPath(expandHome(p, home)));
  for (const root of extraWritablePaths) {
    if (root === path.sep) errors.push('refusing to make the filesystem root writable');
    if (root === canonicalPath(home)) errors.push('refusing to make the home directory writable');
    if (agentDir && (isPathInside(root, agentDir) || isPathInside(agentDir, root))) {
      errors.push('additional writable path ' + root + ' overlaps the Pi agent data directory');
    }
  }
  const sensitiveReads = [];
  for (const raw of [...SENSITIVE_READ_DENY, ...(request.extraSensitiveReads ?? [])]) {
    const canon = canonicalPath(expandHome(raw, home));
    if (!sensitiveReads.includes(canon)) sensitiveReads.push(canon);
  }
  for (const root of extraWritablePaths) {
    for (const deny of sensitiveReads) {
      if (isPathInside(deny, root) || isPathInside(root, deny)) {
        errors.push('additional writable path ' + root + ' overlaps the read-denied path ' + deny);
      }
    }
  }
  for (const root of writableRoots) {
    for (const deny of sensitiveReads) {
      if (isPathInside(deny, root)) errors.push('project root ' + root + ' is inside denied-read path ' + deny);
    }
  }
  const maxRoots = request.maxProjectRoots ?? 64;
  const policy = {
    mode,
    workspace: request.workspace ? canonicalPath(expandHome(request.workspace, home)) : null,
    projectRoots: writableRoots.slice(0, maxRoots),
    tmpRoot,
    brokerDir: request.brokerDir ? canonicalPath(expandHome(request.brokerDir, home)) : null,
    agentDir,
    agentWritePaths: request.agentWritePaths ?? [],
    extraWritablePaths,
    // Regex write allowances (path-prefixed): sqlite sidecars (journal/wal/shm) and other
    // same-directory siblings a writer creates beside its file. Each one is anchored to the
    // canonical agent dir, never a bare pattern over the filesystem.
    extraWritableRegexes: (request.extraWritableRegexes ?? []).map((rx) => ({ regex: rx })),
    sensitiveReads,
    sensitiveReadPatterns: SENSITIVE_READ_PATTERNS.map((pattern) => ({ ...pattern })),
    projectWriteDenyDirs: request.projectWriteDenyDirs ?? PROJECT_WRITE_DENY_DIRS,
    generatedAt: Date.now(),
  };
  if (writableRoots.length > maxRoots) errors.push('more than ' + maxRoots + ' writable roots');
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, policy };
}
