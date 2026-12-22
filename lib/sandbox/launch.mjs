// Pi Desk session sandbox launcher.
//
// The Pi SDK runtime and its integrations run normally, outside Seatbelt. The
// trusted host uses buildWorkerPlan() to prepare the private launcher socket,
// broker snapshot, Git policy hook, and a base profile. The sibling child
// launcher uses that base only when it creates a per-session executor; each
// executor receives its own workspace, sensitive-read denials, private temp,
// Git broker, and process-tree lifecycle. Generic runtime integration children
// are spawned normally. Only children carrying a host-issued session capability
// are routed through the owning session's executor profile.
//
// Fail-closed: on macOS, a plan is returned only when the host-side profile
// assets validate and the trusted launcher can be started. The runtime itself
// is never launched through sandbox-exec.
import { execFileSync, spawn as nodeSpawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import fs from 'node:fs';
import os, { constants as osConstants } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SANDBOX_ENV,
  SANDBOX_MODE_STRICT,
  SANDBOX_TMP_ROOT,
  canonicalPath,
  isPathInside,
  normalizePolicy,
  expandHome,
  regexEscapePath,
  defaultHome,
  readPermissionSettings,
} from './core.mjs';
import { buildSeatbeltProfile, sbplSubpath } from './seatbelt.mjs';
import { CHILD_LAUNCH_CLIENT_SOURCE } from './child-launch-client.mjs';

export const SANDBOX_EXEC_PATH = '/usr/bin/sandbox-exec';
export const BROKER_FD_ENV = 'PI_DESK_BROKER_FD';
export const SANDBOX_STATUS_FILE = 'sandbox-status.json';

/**
 * The broker copy directory under the agent dir: the trusted launcher writes the
 * brokered credential/config files there at runtime startup (materializeBrokerSnapshotFiles);
 * session executors are denied access to these host-owned credential copies.
 */
export const SANDBOX_BROKER_SUBPATH = path.join('pi-web', 'sandbox-broker');

// The launcher token is captured once when this module loads and removed from
// process.env before any model-controlled extension, MCP host, or in-process
// tool can inspect the runtime environment. Children that legitimately talk to
// the trusted launcher receive it (and, for a session-scoped task, the session
// capability) over a private one-shot fd, never through the environment.
const CHILD_LAUNCH_TOKEN = process.env.PI_DESK_CHILD_LAUNCH_TOKEN || '';
if (CHILD_LAUNCH_TOKEN) delete process.env.PI_DESK_CHILD_LAUNCH_TOKEN;
export function getChildLauncherToken() {
  // An explicit env value wins only for the isolated test processes that set it
  // after module load; a production worker has it deleted at import time and
  // nothing model-controlled writes process.env of the trusted runtime.
  return typeof process.env.PI_DESK_CHILD_LAUNCH_TOKEN === 'string' && process.env.PI_DESK_CHILD_LAUNCH_TOKEN
    ? process.env.PI_DESK_CHILD_LAUNCH_TOKEN
    : CHILD_LAUNCH_TOKEN;
}

/** Agent-dir subpaths the worker legitimately writes (named, narrow; never all of ~/.pi/agent). */
export const AGENT_WRITE_DIRS = [
  'sessions',
  'chats',
  'chats-trash',
  'background-tasks',
  'scheduled-tasks',
  'pi-web',
  'trust.json.lock',
  'pi-desk/runtime',
  'pi-subagents',
  'pi-web-run',
  'pi-web-access',
  'missions',
  'browser-harness',
  'skills',
  'git',
  'bin',
];
export const AGENT_WRITE_FILES = [
  'settings.json',
  'pi-web-session-index.json',
  'pi-web-session-state.json',
  'web-push.json',
  'pi-web-update-check.json',
  'git-dashboard.json',
  'trust.json',
  'models.json',
  'models-store.json',
  'scheduled-tasks.json',
  'run-history.jsonl',
  'model-update-cache.json',
  'pi-accounts.json',
  'sandbox.json',
  'pi-desk-permissions.json',
  // Login flows (web) and MCP editors (web) write these; their READS stay denied
  // for the sandboxed tree (auth.json, models.json, mcp.json, mcp-auth.json).
  // Write-only allowance lets /api/auth login work; consumers use brokered copies.
  'auth.json',
  'mcp.json',
  'mcp-auth.json',
];

/**
 * Atomic replacement writes a private sibling named
 * `.<allowed-file>-<randomUUID>.tmp` before renaming it over the destination.
 * Allow only those transient siblings for files already on the explicit
 * agent-state write allowlist; never grant the agent directory itself.
 */
export function agentAtomicTempWriteRegexes(agentDir) {
  const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
  return AGENT_WRITE_FILES.map((file) =>
    '^' + regexEscapePath(agentDir) + String.raw`/\.` + regexEscapePath(file) + '-' + uuid + String.raw`\.tmp$`
  );
}

/**
 * The launcher's own probe: can this process perform the atomic-temp write the agent-state
 * stores make (`.<name>-<uuid>.tmp` beside the file)? The worker profile allows those names,
 * but Seatbelt inheritance intersects: a launcher started inside a container — the app's own
 * sandboxed shell, booted from a tree older than the allowance — hands its own container to
 * every child, and the worker's generated profile can never widen it. The worker's
 * self-verification probes the paths the older container also allows (sessions, scratch, the
 * broker), so this probe is the only place the situation is visible before the runtime log
 * starts printing `EPERM … .web-push.json-<uuid>.tmp`.
 */
export function probeAgentDirAtomicWrites(agentDir) {
  const dir = canonicalPath(agentDir);
  if (!fs.existsSync(dir)) return { ok: true, skipped: 'agent dir missing' };
  const temp = path.join(dir, '.pi-desk-sandbox-probe-' + randomBytes(16).toString('hex') + '.tmp');
  try {
    fs.writeFileSync(temp, '{}', { flag: 'wx', mode: 0o600 });
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      code: typeof error?.code === 'string' ? error.code : 'unknown',
      message: String(error?.message ?? error),
    };
  } finally {
    try { fs.unlinkSync(temp); } catch { /* the probe file is transient by design */ }
  }
}

function uid() {
  return typeof process.getuid === 'function' ? process.getuid() : 0;
}

function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

/**
 * Roots available to generic runtime children only. Per-session Git commands
 * and their SSH transport use the owning session's registered workspace and
 * capability; they do NOT use this startup-time list as a workspace allowlist.
 * These roots are never granted to the shared runtime as project write access.
 */
export function discoverProjectWorktreeRoots(workspace) {
  const roots = new Set([canonicalPath(workspace)]);
  try {
    const output = execFileSync('git', ['-C', workspace, 'worktree', 'list', '--porcelain'], {
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: 5000,
      maxBuffer: 1024 * 1024,
    });
    for (const match of output.matchAll(/^worktree (.+)$/gm)) {
      const candidate = match[1].trim();
      if (!candidate) continue;
      try {
        const real = fs.realpathSync(candidate);
        if (fs.statSync(real).isDirectory()) roots.add(real);
      } catch {
        // A stale worktree registration is not an authorization grant.
      }
      if (roots.size >= 64) break;
    }
    // Pi Desk creates isolated subagent worktrees in <checkout>-worktrees.
    // Include that dedicated directory for generic child/Git working-directory
    // validation. Per-session executors authorize their own registered workspace
    // independently. The directory may not exist until the first child is created.
    try {
      const repoRoot = execFileSync('git', ['-C', workspace, 'rev-parse', '--show-toplevel'], {
        encoding: 'utf8', stdio: 'pipe', timeout: 5000, maxBuffer: 64 * 1024,
      }).trim();
      const suffix = process.env.PI_WEB_WORKTREE_BASE_SUFFIX?.trim() || '-worktrees';
      if (repoRoot && suffix && roots.size < 64) roots.add(canonicalPath(repoRoot + suffix));
    } catch {
      // Non-Git workspaces have no managed worktree base.
    }
  } catch {
    // Non-Git workspaces retain their single-root behavior.
  }
  return [...roots].slice(0, 64);
}

/** One backslash, for building SBPL regex sources without literal-escape traps. */
const BS = String.fromCharCode(92);

/**
 * Create the host-only profile directory beneath the canonical temp root.
 * macOS commonly exposes os.tmpdir() as /var/... while realpath resolves it
 * to /private/var/.... The child launcher intentionally rejects non-canonical
 * paths, so pass it a path that is canonical from the moment it is created.
 */
export function createHostChildProfileDir(prefix = 'pi-desk-child-profile-') {
  const tempRoot = fs.realpathSync(os.tmpdir());
  const directory = fs.mkdtempSync(path.join(tempRoot, prefix));
  fs.chmodSync(directory, 0o700);
  return directory;
}

export function sandboxScratchRoot(env = process.env) {
  // A caller (the integration test, a nested launcher) may redirect the scratch
  // into its own directory under the canonical tmp root, so nothing it writes
  // - delegate agent dir, sockets, snapshots - can touch another instance's
  //  scratch. Only a path inside /tmp/pi is honoured: the Seatbelt profile
  // allows exactly that subtree.
  const override = env && typeof env.PI_DESK_SANDBOX_SCRATCH === "string" ? env.PI_DESK_SANDBOX_SCRATCH.trim() : "";
  if (override) {
    const abs = canonicalPath(path.resolve(override));
    const root = canonicalPath(SANDBOX_TMP_ROOT); // macOS: /tmp is /private/tmp
    if (abs === root || abs.startsWith(root + path.sep)) return abs;
  }
  return path.join(SANDBOX_TMP_ROOT, 'pi-web-' + uid());
}


function writeProfileFile(profilePath, text) {
  fs.mkdirSync(path.dirname(profilePath), { recursive: true });
  fs.writeFileSync(profilePath, text, { mode: 0o600, flag: 'w' });
  fs.chmodSync(profilePath, 0o600);
  return profilePath;
}

/** Cheap fail-closed gate: the profile must parse and allow a trivial spawn. */
export function checkProfileSyntax(profilePath) {
  execFileSync(SANDBOX_EXEC_PATH, ['-f', profilePath, '/usr/bin/true'], { stdio: 'pipe', timeout: 5000 });
}

function writeStatus(stateDir, status) {
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, SANDBOX_STATUS_FILE), JSON.stringify(status, null, 2), { mode: 0o600 });
  } catch {}
}

/**
 * Prepare host-side session-launcher assets. The returned profile is a base
 * for per-session executors only; the runtime spawn itself is always plain Node.
 * Returns { ok, plan, status }; plan is null on platforms without Seatbelt.
 */
export function buildWorkerPlan({ cwd, env = process.env, agentDir, stateDir, baseStdio } = {}) {
  const agent = canonicalPath(agentDir ?? (env.PI_CODING_AGENT_DIR ? expandHome(env.PI_CODING_AGENT_DIR) : path.join(defaultHome(), '.pi', 'agent')));
  let permissionSettings;
  try {
    permissionSettings = readPermissionSettings(agent);
  } catch (error) {
    return { ok: false, status: { mode: 'off', applied: false, sessionSandbox: 'unavailable', reason: error?.message || String(error) }, reason: error?.message || String(error) };
  }
  // Runtime Seatbelt is removed. On macOS we still prepare the trusted host
  // launcher and its session-executor profile base; only session-owned executor
  // processes are ever started under Seatbelt. Other platforms keep normal runtime
  // startup and cannot claim per-session Seatbelt enforcement.
  if (process.platform !== 'darwin') {
    return { ok: true, plan: null, status: { mode: 'off', applied: false, sessionSandbox: 'unavailable', reason: 'per-session Seatbelt is macOS-only' } };
  }
  const status = { mode: 'off', applied: false, sessionSandbox: 'host-managed', platform: process.platform, requestedAt: new Date().toISOString() };
  if (!fs.existsSync(SANDBOX_EXEC_PATH)) {
    status.reason = SANDBOX_EXEC_PATH + ' is missing';
    return { ok: false, status, reason: status.reason };
  }
  const sessionTaskStorageRoot = canonicalPath(path.join(agent, 'background-tasks', 'sessions'));
  if (!isPathInside(agent, sessionTaskStorageRoot)) {
    status.reason = 'background task storage escapes the Pi agent directory';
    return { ok: false, status, reason: status.reason };
  }
  try {
    fs.mkdirSync(sessionTaskStorageRoot, { recursive: true, mode: 0o700 });
    fs.chmodSync(sessionTaskStorageRoot, 0o700);
  } catch (error) {
    status.reason = 'could not prepare per-session background task storage: ' + (error?.message || String(error));
    return { ok: false, status, reason: status.reason };
  }
  // Inherited-container detection (see probeAgentDirAtomicWrites) is informational.
  // It reports whether the outer host environment can perform required atomic state writes.
  const inheritedProbe = probeAgentDirAtomicWrites(agent);
  if (!inheritedProbe.ok) {
    status.inheritedContainer = true;
    status.inheritedContainerProbe = inheritedProbe;
  }
  const workspace = canonicalPath(cwd ?? process.cwd());
  const home = env.PI_AGENT_HOME || env.HOME || defaultHome();
  // The host launcher no longer inherits a runtime checkout/worktree ceiling.
  // Every session workspace is canonicalized and authorized independently by
  // buildSessionSecurityContext when that session registers.
  const norm = normalizePolicy({
    mode: SANDBOX_MODE_STRICT,
    home,
    workspace,
    writableRoots: [],
    agentDir: agent,
    agentWritePaths: [
      ...AGENT_WRITE_DIRS.map((d) => path.join(agent, d)),
      ...AGENT_WRITE_FILES.map((f) => path.join(agent, f)),
    ],
    // Runtime integrations execute outside Seatbelt, so their private stores
    // need no grant in the session executor's base profile.
    extraWritablePaths: [],
    // Atomic temporary siblings for the small set of host-managed agent state files
    // remain available to session executors where the session context permits them.
    extraWritableRegexes: agentAtomicTempWriteRegexes(agent),
    extraSensitiveReads: [path.join(agent, 'auth.json'), path.join(agent, 'oauth.json'), path.join(agent, 'models.json'), path.join(agent, 'mcp.json'), path.join(agent, 'mcp-auth.json'), ...permissionSettings.denyRead],
  });
  if (!norm.ok) {
    status.reason = norm.errors.join('; ');
    return { ok: false, status, reason: status.reason };
  }
  const policy = norm.policy;
  const runtimeStateDir = stateDir ?? path.join(agent, 'pi-desk', 'runtime');
  const scratch = sandboxScratchRoot(env);
  const childLaunchId = randomBytes(8).toString('hex');
  let childProfilePath;
  let childProfileDir;
  let gitHookDir;
  const childLaunchSocket = path.join(scratch, 'child-launch-' + childLaunchId + '.sock');
  const childLaunchToken = randomBytes(32).toString('hex');
  let profile;
  try {
    // Keep the session base profile outside every session-writable root. The
    // runtime itself is not sandboxed; this file is consumed only by the host
    // launcher when it composes an individual session profile.
    childProfileDir = createHostChildProfileDir();
    childProfilePath = path.join(childProfileDir, 'task-child-restricted.sb');
    gitHookDir = createHostChildProfileDir('pi-desk-git-hooks-');
    fs.writeFileSync(path.join(gitHookDir, 'pre-push'), "#!/bin/sh\n# Host-created policy hook; it runs inside Seatbelt and is read-only to the worker.\nset -eu\nzero=0000000000000000000000000000000000000000\nwhile read -r local_ref local_sha remote_ref remote_sha; do\n  case \"$remote_ref\" in refs/heads/*|refs/tags/*) ;; *) echo \"pi-desk Git policy: only branches and tags may be pushed\" >&2; exit 1 ;; esac\n  if [ \"$local_sha\" = \"$zero\" ]; then echo \"pi-desk Git policy: remote ref deletion is blocked\" >&2; exit 1; fi\n  case \"$remote_ref\" in\n    refs/tags/*) if [ \"$remote_sha\" != \"$zero\" ]; then echo \"pi-desk Git policy: replacing an existing tag is blocked\" >&2; exit 1; fi ;;\n    refs/heads/*) if [ \"$remote_sha\" != \"$zero\" ] && ! git merge-base --is-ancestor \"$remote_sha\" \"$local_sha\"; then echo \"pi-desk Git policy: non-fast-forward updates are blocked\" >&2; exit 1; fi ;;\n  esac\ndone\n", { encoding: 'utf8', mode: 0o500, flag: 'wx' });
    fs.chmodSync(path.join(gitHookDir, 'pre-push'), 0o500);
    const brokerDir = canonicalPath(path.join(agent, SANDBOX_BROKER_SUBPATH));
    const delegateAgentDir = canonicalPath(path.join(scratch, 'delegate-agent'));
    // The shared session base profile has NO project roots. Only the profile
    // composed for a registered session receives that session's workspace and
    // writable roots. Runtime integrations execute outside this profile.
    const sessionBasePolicy = { ...policy, projectRoots: [] };
    // The session base narrows scratch to host-owned paths. Each session adds
    // its own private temp directory and workspace rules in session-context.mjs.
    profile = buildSeatbeltProfile(sessionBasePolicy, {
      deniedWritePaths: [childProfileDir, gitHookDir, brokerDir],
      deniedReadPaths: [childProfileDir],
      deniedLiteralReads: [childProfilePath],
      narrowTmp: {
        subpaths: [
          path.join(scratch, 'tmp'),
          path.join(scratch, 'sock'),
          path.join(scratch, 'home'),
          path.join(scratch, 'npm-cache'),
          delegateAgentDir,
        ],
        literals: [childLaunchSocket],
        // Atomic state writes in the agent tree (temp + rename) need the rename's
        // unlink component; destination creation stays bound to the writable set.
        unlinkRoots: [canonicalPath(agent)],
        // New state files and lock directories are created under the agent dir.
        createRoots: [canonicalPath(agent)],
      },
    });
    fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(scratch, 'npm-cache'), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(scratch, 'tmp'), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(scratch, 'sock'), { recursive: true, mode: 0o700 });
    // The host launcher applies this profile from outside the worker. It repeats
    // the worker policy and adds a deny for the materialized credential broker.
    // Wildcard write denials lose to the scratch's op-specific create/unlink
    // allowances on the agent dir (SBPL op-specific rules outrank wildcards), so
    // child processes need the op-specific denials to make the directories
    // immutable: no create, no data write, no replace, no delete.
    const childProfile = profile + '\n; additional restrictions for untrusted child processes\n'
      + '(deny file-read* ' + sbplSubpath(brokerDir) + ')\n'
      + '(deny file-write* ' + sbplSubpath(brokerDir) + ')\n'
      + '(deny file-write-create ' + sbplSubpath(brokerDir) + ')\n'
      + '(deny file-write-unlink ' + sbplSubpath(brokerDir) + ')\n'
      + '(deny file-read* ' + sbplSubpath(delegateAgentDir) + ')\n'
      + '(deny file-write* ' + sbplSubpath(delegateAgentDir) + ')\n'
      + '(deny file-write-create ' + sbplSubpath(delegateAgentDir) + ')\n'
      + '(deny file-write-unlink ' + sbplSubpath(delegateAgentDir) + ')\n';
    writeProfileFile(childProfilePath, childProfile);
    fs.chmodSync(childProfilePath, 0o400);
    checkProfileSyntax(childProfilePath);
  } catch (e) {
    if (childProfileDir) {
      try { fs.rmSync(childProfileDir, { recursive: true, force: true }); } catch {}
    }
    if (gitHookDir) {
      try { fs.rmSync(gitHookDir, { recursive: true, force: true }); } catch {}
    }
    status.reason = 'profile generation failed: ' + (e && e.message);
    return { ok: false, status, reason: status.reason };
  }
  const env2 = {
    ...env,
    PI_DESK_SANDBOX_AGENT_DIR: agent,
    PI_DESK_BROKER_REQUIRED: '1',
    PI_DESK_SANDBOX_SCRATCH: scratch,
    TMPDIR: path.join(scratch, 'tmp'),
    // The runtime socket root is the literal /tmp by design (short unix paths); the profile
    // allows only the /tmp/pi subtree, so the worker's sockets live in the scratch root.
    PI_RUNTIME_SOCKET_DIR: path.join(scratch, 'sock'),
    PI_DESK_CHILD_LAUNCH_SOCKET: childLaunchSocket,
    PI_DESK_CHILD_LAUNCH_TOKEN: childLaunchToken,
    PI_DESK_GIT_TRANSPORT_SOCKET: childLaunchSocket,
    PI_DESK_GIT_TRANSPORT_TOKEN: childLaunchToken,
    GIT_SSH_COMMAND: shellQuote(process.execPath) + ' ' + shellQuote(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../bin/git-transport.mjs')),
    GIT_SSH_VARIANT: 'ssh',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.hooksPath',
    GIT_CONFIG_VALUE_0: gitHookDir,
    npm_config_cache: path.join(scratch, 'npm-cache'),
    NPM_CONFIG_CACHE: path.join(scratch, 'npm-cache'),
  };
  // Never pass an inherited legacy runtime sandbox switch/profile into the
  // unrestricted Pi runtime. The generated profile is only the base for session
  // executors launched by the trusted sibling.
  delete env2[SANDBOX_ENV];
  delete env2.PI_DESK_SANDBOX_PROFILE;
  const stdio = Array.isArray(baseStdio) ? [...baseStdio] : baseStdio;
  status.applied = false; // runtime Seatbelt is intentionally not applied
  status.scratch = scratch;
  writeStatus(runtimeStateDir, status);
  return {
    ok: true,
    plan: {
      env: env2,
      stdio,
      policy,
      scratch,
      childProfilePath,
      childProfileDir,
      gitHookDir,
      childLaunchSocket,
      childLaunchToken,
      permissionSettings,
    },
    status,
  };
}

/**
 * Trusted-host credential snapshot: write the credential files to a private
 * temp file, open an fd for the worker spawn, and unlink the path immediately.
 * The fd survives (open file table), the path does not: the runtime receives a
 * bounded snapshot without inheriting a credential-file path or raw secret env.
 */
/** Broker snapshot keys -> agent-dir file names (the worker reads `__piDeskBrokeredAgentFiles[key]`). */
export const BROKERED_FILE_KEYS = {
  auth_json: 'auth.json',
  models_json: 'models.json',
  mcp_json: 'mcp.json',
  mcp_auth_json: 'mcp-auth.json',
};

/**
 * Read the real agent-dir credential/config files as parsed snapshot parts.
 * A missing file is an absent key; a malformed or oversized file is an error
 * (fail closed: the broker never hands over half a credential store).
 *
 * This is the one reader for both the spawn snapshot (openCredentialSnapshot)
 * and the runtime-lifetime broker-refresh the trusted child launcher serves:
 * the copies under <agentDir>/pi-web/sandbox-broker/ are minted at spawn and
 * refreshed by the host, giving trusted runtime consumers a consistent view
 * without making child processes inherit broker descriptors or host capabilities.
 */
export function readBrokerSnapshotParts(agentDir, keys = Object.keys(BROKERED_FILE_KEYS)) {
  const parts = {};
  for (const key of keys) {
    const src = path.join(agentDir, BROKERED_FILE_KEYS[key] ?? key);
    try {
      const raw = fs.readFileSync(src, 'utf8');
      if (Buffer.byteLength(raw, 'utf8') > 8 * 1024 * 1024) {
        throw new Error('credential file exceeds the 8 MiB broker limit: ' + path.basename(src));
      }
      parts[key] = JSON.parse(raw);
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      throw new Error('cannot broker ' + path.basename(src) + ': ' + (error?.message || String(error)));
    }
  }
  return parts;
}

export function openCredentialSnapshot(agentDir, keys = Object.keys(BROKERED_FILE_KEYS), opts = {}) {
  const scratch = opts.scratch ?? sandboxScratchRoot();
  fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
  const parts = readBrokerSnapshotParts(agentDir, keys);
  const payload = JSON.stringify(parts);
  if (Buffer.byteLength(payload, 'utf8') > 8 * 1024 * 1024) {
    throw new Error('credential snapshot exceeds the 8 MiB broker limit');
  }
  const file = path.join(scratch, 'snapshot-' + Date.now().toString(36) + '.json');
  fs.writeFileSync(file, payload, { mode: 0o600 });
  const fd = fs.openSync(file, 'r');
  try {
    fs.unlinkSync(file);
  } catch {}
  // parts travels with the fd: the same host snapshot goes to the worker over the
  // fd AND to the read-only broker copies on disk (materializeBrokerSnapshotFiles).
  return { fd, hasContent: Object.keys(parts).length > 0, parts };
}

/**
 * The trusted host's broker copies: write each snapshot key as a 0600 file under
 * <agentDir>/pi-web/sandbox-broker/ (directory 0700). The runtime loads
 * these files for ModelRuntime and the MCP config reader; the session base profile denies
 * session executors all reads and writes there, so the copy is minted by
 * the host, at runtime startup, and session executors cannot modify, replace,
 * delete, or add broker state. An absent snapshot key becomes an explicit empty object: the SDK
 * must read a real empty file, never fall back to the OS-denied real agent-dir
 * file. Runs OUTSIDE the sandbox; callers must fail closed when this fails.
 */
export function materializeBrokerSnapshotFiles(agentDir, parts = {}) {
  const dir = path.join(agentDir, SANDBOX_BROKER_SUBPATH);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  for (const key of Object.keys(BROKERED_FILE_KEYS)) {
    const file = path.join(dir, BROKERED_FILE_KEYS[key]);
    fs.writeFileSync(file, JSON.stringify(parts[key] ?? {}), { mode: 0o600 });
    fs.chmodSync(file, 0o600);
  }
  return dir;
}

/** The child-facing agent dir: the delegate/Fusion/attested Pi children read their credentials here. */
export const DELEGATE_AGENT_DIR_ENV = 'PI_DESK_DELEGATE_AGENT_DIR';

/**
 * Build the agent dir a delegated Pi child runs with, from the brokered payload:
 * every real agent-dir entry is symlinked (sessions, extensions, settings - the
 * child reads and writes them through the same named allowances the worker has),
 * and the credential files are REAL files materialized from the snapshot the
 * trusted launcher brokered at spawn. The child never sees the real auth.json:
 * its inherited profile denies that read exactly like the worker's, and the only
 * credential bytes reachable in its agent dir are the ones the host handed over
 * out of band, so `pi` children authenticate without a readable real store.
 */
export function buildDelegateAgentDir(agentDir, payload, scratch = sandboxScratchRoot()) {
  const dir = path.join(scratch, 'delegate-agent');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const credentialNames = new Set(Object.values(BROKERED_FILE_KEYS));
  for (const name of fs.readdirSync(agentDir)) {
    if (credentialNames.has(name)) continue;
    const link = path.join(dir, name);
    try {
      fs.lstatSync(link);
      continue; // already present (idempotent rebuild)
    } catch {}
    try {
      fs.symlinkSync(path.join(agentDir, name), link);
    } catch {}
  }
  for (const key of Object.keys(BROKERED_FILE_KEYS)) {
    const data = payload && payload[key];
    if (data === undefined) continue;
    try {
      fs.writeFileSync(path.join(dir, BROKERED_FILE_KEYS[key]), JSON.stringify(data, null, 2), { mode: 0o600 });
    } catch {}
  }
  return dir;
}

/**
 * Build a credential-free environment for session-owned child processes. These
 * children retain only the scoped host-launch coordinates needed to request their
 * owning session profile. HOME and temp state are moved into scratch; the host
 * launcher replaces them with the session's private temp directory.
 */
/**
 * @param {NodeJS.ProcessEnv} [baseEnv=process.env]
 * @param {{ includeChildLauncher?: boolean }} [options]
 * @returns {NodeJS.ProcessEnv}
 */
export function agentChildEnv(baseEnv = process.env, { includeChildLauncher = false } = {}) {
  // Session-owned commands receive an explicit credential-free environment. The
  // launcher token is a scoped capability and is sent over a private fd, never env.
  // Inheriting process.env would leak unrelated API keys and cloud credentials.
  const env = /** @type {NodeJS.ProcessEnv} */ ({});
  const allowedExact = new Set([
    'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'PWD', 'TMPDIR', 'TMP', 'TEMP',
    'LANG', 'TERM', 'COLORTERM', 'NO_COLOR', 'FORCE_COLOR', 'CI', 'NODE_ENV',
    'PI_DESK_SANDBOX_SCRATCH',
    'PI_RUNTIME_CWD', 'PI_RUNTIME_PROJECT_ROOT',
    'npm_config_cache', 'NPM_CONFIG_CACHE',
    'PI_DESK_GIT_TRANSPORT_SOCKET', 'PI_DESK_GIT_TRANSPORT_TOKEN',
    'GIT_SSH_COMMAND', 'GIT_SSH_VARIANT', 'GIT_TERMINAL_PROMPT',
    'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0',
  ]);
  for (const [key, value] of Object.entries(baseEnv)) {
    if (allowedExact.has(key) || /^LC_[A-Z0-9_]+$/.test(key)) {
      if (typeof value === 'string') env[key] = value;
    }
  }
  if (includeChildLauncher) {
    // The socket is safe: reaching it proves nothing without the token. The
    // token travels over a private fd in sandboxTaskChildSpawn, never in env.
    if (typeof baseEnv.PI_DESK_CHILD_LAUNCH_SOCKET === 'string') {
      env.PI_DESK_CHILD_LAUNCH_SOCKET = baseEnv.PI_DESK_CHILD_LAUNCH_SOCKET;
    }
  }
  // Session shell children must not receive the delegated Pi agent directory.
  // It contains brokered credentials and is granted only to explicitly launched Pi children.
  const scratch = env.PI_DESK_SANDBOX_SCRATCH || sandboxScratchRoot();
  const home = path.join(scratch, 'home');
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(home, '.cache'), { recursive: true, mode: 0o700 });
  env.HOME = home;
  env.XDG_CACHE_HOME = path.join(home, '.cache');
  env.XDG_CONFIG_HOME = path.join(home, '.config');
  env.XDG_DATA_HOME = path.join(home, '.local', 'share');
  return env;
}

/** Environment input for a trusted nested Pi child; its actual launch still requires a session capability. */
/** Preserve the normal host environment for unsandboxed runtime integrations. */
export function runtimeIntegrationEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  // Internal host-to-launcher capabilities must never be handed to an integration.
  for (const key of [
    'PI_DESK_CHILD_LAUNCH_SOCKET',
    'PI_DESK_CHILD_LAUNCH_TOKEN',
    'PI_DESK_GIT_TRANSPORT_SOCKET',
    'PI_DESK_GIT_TRANSPORT_TOKEN',
    'PI_DESK_GIT_TRANSPORT_SESSION_CAPABILITY',
    'PI_DESK_GIT_COMMAND_SOCKET',
    'PI_DESK_GIT_COMMAND_TOKEN',
    'PI_DESK_BROKER_FD',
    'PI_DESK_BROKER_REQUIRED',
    'PI_RUNTIME_TOKEN',
    'PI_RUNTIME_ENDPOINT_FILE',
    'PI_RUNTIME_STATE_DIR',
    'PI_WEB_GATEWAY_OWNED',
    'PI_WEB_GATEWAY_TOKEN',
    'PI_WEB_GATEWAY_AUTH_TOKEN',
    'PI_DESK_SANDBOX',
    'PI_DESK_SANDBOX_AGENT_DIR',
    'PI_DESK_SANDBOX_PROFILE',
    'PI_DESK_SANDBOX_SCRATCH',
    'GIT_SSH_COMMAND',
    'GIT_SSH_VARIANT',
    'GIT_CONFIG_COUNT',
    'GIT_CONFIG_KEY_0',
    'GIT_CONFIG_VALUE_0',
  ]) delete env[key];
  return env;
}

export function agentPiChildEnv(baseEnv = process.env) {
  // A nested Pi agent is session-owned and inherits the parent session's Seatbelt
  // profile at launch. Preserve its ordinary configured environment, but strip
  // private launcher/broker capabilities before it starts.
  const env = runtimeIntegrationEnv(baseEnv);
  const delegateAgentDir = process.env[DELEGATE_AGENT_DIR_ENV] || baseEnv[DELEGATE_AGENT_DIR_ENV];
  const agentDir = delegateAgentDir || baseEnv.PI_CODING_AGENT_DIR || process.env.PI_CODING_AGENT_DIR;
  if (agentDir) env.PI_CODING_AGENT_DIR = agentDir;
  return env;
}

/**
 * Build the immutable base profile inherited by every session executor. It contains
 * global sensitive-read and agent-storage protections but no project roots or runtime
 * integration allowances. Each executor appends only its own session-specific rules.
 */
/** Wait until the sibling host launcher is accepting requests; session startup fails closed otherwise. */
export async function waitForChildLauncher(timeoutMs = 5000) {
  const socketPath = process.env.PI_DESK_CHILD_LAUNCH_SOCKET;
  if (!socketPath || !getChildLauncherToken()) return false;
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (Date.now() <= deadline) {
    const connected = await new Promise((resolve) => {
      const socket = net.createConnection({ path: socketPath });
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        resolve(value);
      };
      socket.setTimeout(200);
      socket.once('connect', () => finish(true));
      socket.once('error', () => finish(false));
      socket.once('timeout', () => finish(false));
    });
    if (connected) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

export function sandboxTaskChildSpawn(command, args, options = {}) {
  const baseEnv = options.env ?? process.env;
  const sessionCapability = typeof options.sessionCapability === 'string' ? options.sessionCapability : '';
  if (!sessionCapability) {
    // Runtime-owned integrations (MCP servers, browser automation, plugin helpers,
    // background services) execute as ordinary host processes. Preserve their real
    // HOME/XDG/PATH and configured environment, but strip Pi Desk's private broker
    // and launcher capabilities.
    const configuredEnv = options.configuredEnv && typeof options.configuredEnv === 'object'
      ? options.configuredEnv
      : {};
    const env = { ...runtimeIntegrationEnv(baseEnv), ...runtimeIntegrationEnv(configuredEnv) };
    const spawnOptions = { ...options };
    delete spawnOptions.sessionCapability;
    delete spawnOptions.configuredEnv;
    return nodeSpawn(command, args, { ...spawnOptions, env });
  }

  // A session-owned child must carry the host-issued capability for its owning
  // session. It is launched by the trusted sibling under that session's profile.
  const env = agentChildEnv(baseEnv, { includeChildLauncher: true });
  const launcherToken = getChildLauncherToken();
  if (!env.PI_DESK_CHILD_LAUNCH_SOCKET || !launcherToken) {
    throw new Error('session child launcher is unavailable; refusing an unrestricted child');
  }
  const configuredEnv = options.configuredEnv;
  const spawnOptions = { ...options };
  delete spawnOptions.sessionCapability;
  delete spawnOptions.configuredEnv;
  const stdio = Array.isArray(options.stdio)
    ? [...options.stdio]
    : options.stdio === 'inherit'
      ? ['inherit', 'inherit', 'inherit']
      : ['ignore', 'pipe', 'pipe'];
  while (stdio.length < 3) stdio.push('ignore');
  stdio[3] = 'pipe';
  const child = nodeSpawn(process.execPath, [
    '--input-type=module',
    '-e',
    CHILD_LAUNCH_CLIENT_SOURCE,
    command,
    ...args,
  ], {
    ...spawnOptions,
    stdio,
    env,
    shell: false,
  });
  // The launcher token, session capability, and optional configured child env go into
  // a one-shot private fd the command never inherits, not into the environment.
  child.stdio[3]?.end(JSON.stringify({
    token: launcherToken,
    sessionCapability,
    ...(configuredEnv !== undefined ? { configuredEnv } : {}),
  }));
  return child;
}

/**
 * Bash operations that use the same trusted host launcher as background tasks.
 * No mutable shell wrapper is written into the worker-writable scratch directory.
 */
export function createSandboxedBashOperations(shellPath, sessionCapabilityProvider) {
  return {
    async exec(command, cwd, { onData, signal, timeout, env }) {
      if (signal?.aborted) throw new Error('aborted');
      const shell = shellPath || '/bin/bash';
      if (shellPath && !fs.existsSync(shellPath)) {
        throw new Error('Custom shell path not found: ' + shellPath);
      }
      if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0 || timeout * 1000 > 2_147_483_647)) {
        throw new Error('Invalid timeout: must be a finite number of seconds within the supported range');
      }
      if (!sessionCapabilityProvider) throw new Error('session sandbox capability provider is unavailable; refusing an unrestricted shell');
      const sessionCapability = await sessionCapabilityProvider();
      if (!sessionCapability) throw new Error('session sandbox capability is unavailable; refusing an unrestricted shell');
      const child = sandboxTaskChildSpawn(shell, ['-c', command], {
        cwd,
        env,
        ...(sessionCapability ? { sessionCapability } : {}),
        detached: true,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let timedOut = false;
      let timeoutHandle;
      const onAbort = () => { try { child.kill('SIGTERM'); } catch {} };
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
      if (timeout !== undefined) {
        timeoutHandle = setTimeout(() => {
          timedOut = true;
          try { child.kill('SIGTERM'); } catch {}
        }, timeout * 1000);
        timeoutHandle.unref?.();
      }
      child.stdout?.on('data', onData);
      child.stderr?.on('data', onData);
      try {
        const result = await new Promise((resolve, reject) => {
          child.once('error', reject);
          child.once('close', (code, childSignal) => resolve({ code, childSignal }));
        });
        if (signal?.aborted) throw new Error('aborted');
        if (timedOut) throw new Error('timeout:' + timeout);
        const { code, childSignal } = result;
        const exitCode = Number.isInteger(code)
          ? code
          : childSignal ? 128 + (osConstants.signals[childSignal] ?? 1) : 1;
        return { exitCode };
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
        signal?.removeEventListener('abort', onAbort);
      }
    },
  };
}

/**
 * Worker-side self-verification. The profile denies reads of the real
 * agent-dir credential file and writes outside the roots; verify that the OS
 * really enforces them. Returns { applied, checks } — never throws.
 */
export function readWorkerSandboxStatus(agentDir, env = process.env) {
  const stateDir = env.PI_RUNTIME_STATE_DIR ?? path.join(agentDir, 'pi-desk', 'runtime');
  try {
    return JSON.parse(fs.readFileSync(path.join(stateDir, SANDBOX_STATUS_FILE), 'utf8'));
  } catch {
    return { mode: env[SANDBOX_ENV] ?? 'off', applied: false, reason: 'no sandbox status recorded' };
  }
}

/** Record runtime and independent session-launcher readiness. */
export function recordWorkerSandboxStatus(env, result) {
  const agent = env.PI_DESK_SANDBOX_AGENT_DIR;
  const stateDir = env.PI_RUNTIME_STATE_DIR ?? (agent ? path.join(agent, 'pi-desk', 'runtime') : path.join(sandboxScratchRoot(), 'state'));
  const record = { mode: env[SANDBOX_ENV] ?? 'off', ...result, recordedAt: new Date().toISOString(), pid: process.pid };
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, SANDBOX_STATUS_FILE), JSON.stringify(record, null, 2), { mode: 0o600 });
  } catch {}
  return record;
}
