// Pi Desk session-sandbox launcher.
//
// The Pi SDK runtime runs UNSANDBOXED: normal macOS user permissions for the worker,
// its MCP servers, plugins, extensions, browsers, and every subprocess they spawn.
// There is exactly one OS boundary, and it is per-session:
//
//  - The trusted host (bin/runtime.mjs) starts the runtime worker as a plain process
//    and, beside it, the trusted child launcher (bin/child-launcher.mjs) - also a plain
//    process. Because the launcher is never inside a Seatbelt container, every session
//    executor it spawns receives exactly its own session profile (macOS Seatbelt
//    restrictions accumulate through inheritance; a child of a sandboxed parent could
//    never receive a profile that is not a subset of the parent's).
//  - initializeSessionSandbox() creates ONLY what session execution needs: the session
//    base profile (the write-centric baseline the per-session layer is appended to),
//    the host-owned Git hook directory, the launcher socket coordinates, and the
//    launcher's private scratch under /tmp/pi.
//  - A session executor applies the base profile + its session layer. Direct tool
//    invocations use that executor; tools explicitly called through run_unsandboxed
//    spawn as host children and do not inherit the session's Seatbelt profile.
//
// Fail-closed: initializeSessionSandbox() returns { ok: false } when the session base
// profile cannot be generated and parsed (spawned /usr/bin/sandbox-exec as a syntax
// check). The host then starts NO launcher, and sessionSandboxActive() reports the
// session sandbox unavailable - sessions run without relay and the UI says so; the
// runtime itself still starts, because it is not sandboxed.
import { execFileSync, spawn as nodeSpawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os, { constants as osConstants } from 'node:os';
import path from 'node:path';
import {
  SANDBOX_MODE_STRICT,
  SANDBOX_TMP_ROOT,
  canonicalPath,
  normalizePolicy,
  expandHome,
  defaultHome,
  readPermissionSettings,
  regexEscapePath,
} from './core.mjs';
import { buildSeatbeltProfile } from './seatbelt.mjs';
import { CHILD_LAUNCH_CLIENT_SOURCE } from './child-launch-client.mjs';
// ESM circular (registry imports getChildLauncherToken from this file) is safe:
// both sides reference function declarations, resolved at call time.
import { getSessionExecutorRegistry, sessionSandboxActive } from './session-executor-registry.mjs';
import { getTrustedSessionSpawnExecutionMode, getTrustedSessionSpawnSessionId } from './session-spawn-context.ts';

export const SANDBOX_EXEC_PATH = '/usr/bin/sandbox-exec';

/**
 * The launcher token is captured once when this module loads and removed from
 * process.env before any model-controlled extension, MCP host, or in-process
 * tool can inspect the runtime environment. Children that legitimately talk to
 * the trusted launcher receive it (and, for a session-scoped task, the session
 * capability) over a private one-shot fd, never through the environment.
 */
const CHILD_LAUNCH_TOKEN = process.env.PI_DESK_CHILD_LAUNCH_TOKEN || '';
if (CHILD_LAUNCH_TOKEN) delete process.env.PI_DESK_CHILD_LAUNCH_TOKEN;
export function getChildLauncherToken() {
  // An explicit env value wins only for the isolated test processes that set it
  // after module load; a production runtime has it deleted at import time and
  // nothing model-controlled writes process.env of the trusted runtime.
  return typeof process.env.PI_DESK_CHILD_LAUNCH_TOKEN === 'string' && process.env.PI_DESK_CHILD_LAUNCH_TOKEN
    ? process.env.PI_DESK_CHILD_LAUNCH_TOKEN
    : CHILD_LAUNCH_TOKEN;
}

/** Agent-dir subpaths a session executor legitimately writes (named, narrow; never all of ~/.pi/agent). */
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
];
/** Host-only credential/config files: written only by the unsandboxed web
 *  process (login, MCP editors, SDK stores) - never by a sandboxed session.
 *  Their READS stay denied too (see SENSITIVE_AGENT_FILES). A session must not
 *  be able to overwrite, truncate, delete, rename or temp+rename-replace them,
 *  so they are deliberately absent from AGENT_WRITE_FILES and from every
 *  atomic-temp write regex derived from it. */
export const HOST_ONLY_AGENT_FILES = [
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

/** One backslash, for building SBPL regex sources without literal-escape traps. */
const BS = String.fromCharCode(92);

/**
 * The host-owned directory for launcher-selected Seatbelt profiles. macOS commonly
 * exposes os.tmpdir() as /var/... while realpath resolves it to /private/var/....
 * The child launcher intentionally rejects non-canonical paths, so pass it a path
 * that is canonical from the moment it is created.
 */
export function createHostProfileDir(prefix = 'pi-desk-session-profile-') {
  const tempRoot = fs.realpathSync(os.tmpdir());
  const directory = fs.mkdtempSync(path.join(tempRoot, prefix));
  fs.chmodSync(directory, 0o700);
  return directory;
}

export function sandboxScratchRoot(env = process.env) {
  // A caller (the integration test, a nested launcher) may redirect the scratch
  // into its own directory under the canonical tmp root, so nothing it writes -
  // sockets, snapshots - can touch another instance's scratch. Only a path
  // inside /tmp/pi is honoured: the session base profile allows exactly that subtree.
  const override = env && typeof env.PI_DESK_SANDBOX_SCRATCH === "string" ? env.PI_DESK_SANDBOX_SCRATCH.trim() : "";
  if (override) {
    const abs = canonicalPath(path.resolve(override));
    const root = canonicalPath(SANDBOX_TMP_ROOT); // macOS: /tmp is /private/tmp
    if (abs === root || abs.startsWith(root + path.sep)) return abs;
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  return path.join(SANDBOX_TMP_ROOT, 'pi-web-' + uid);
}

/**
 * The directory the trusted launcher hands a session executor as HOME. It lives
 * inside the app's scratch, so the sandboxed child never carries the host HOME
 * (whose credential stores the profile denies) into an extension process.
 */
export const SANDBOX_SCRATCH_HOME_NAME = 'home';

/**
 * Named extension stores under a HOME (relative paths). An in-process extension
 * resolves them through `os.homedir()` / `~`, so the sandbox must name each store
 * the child can reach - and only the store, never the HOME root.
 */
export const HOME_EXTENSION_STORES = [
  '.context-mode',
  '.peekaboo',
  path.join('Library', 'Application Support', 'Peekaboo'),
];

/** The HOME directory the launcher gives a session executor for this scratch root. */
export function sandboxScratchHome(scratchRoot = null, env = process.env) {
  return canonicalPath(path.join(scratchRoot ?? sandboxScratchRoot(env), SANDBOX_SCRATCH_HOME_NAME));
}

/** Every named extension store under one HOME, canonicalized. */
export function homeExtensionStorePaths(home) {
  const base = canonicalPath(home);
  return HOME_EXTENSION_STORES.map((store) => canonicalPath(path.join(base, store)));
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

/** The credential/config files the session profile denies reading from the real agent dir. */
export const SENSITIVE_AGENT_FILES = ['auth.json', 'oauth.json', 'models.json', 'mcp.json', 'mcp-auth.json'];

/**
 * The host-created read-only Git pre-push policy hook. The trusted child launcher
 * points every brokered Git command's core.hooksPath at this host-owned directory
 * (above repository-local config), so a session cannot replace the push policy.
 */
export function createGitHookDir() {
  const gitHookDir = createHostProfileDir('pi-desk-git-hooks-');
  fs.writeFileSync(path.join(gitHookDir, 'pre-push'), "#!/bin/sh\n# Host-created policy hook; it runs inside Seatbelt and is read-only to the session.\nset -eu\nzero=0000000000000000000000000000000000000000\nwhile read -r local_ref local_sha remote_ref remote_sha; do\n  case \"$remote_ref\" in refs/heads/*|refs/tags/*) ;; *) echo \"pi-desk Git policy: only branches and tags may be pushed\" >&2; exit 1 ;; esac\n  if [ \"$local_sha\" = \"$zero\" ]; then echo \"pi-desk Git policy: remote ref deletion is blocked\" >&2; exit 1; fi\n  case \"$remote_ref\" in\n    refs/tags/*) if [ \"$remote_sha\" != \"$zero\" ]; then echo \"pi-desk Git policy: replacing an existing tag is blocked\" >&2; exit 1; fi ;;\n    refs/heads/*) if [ \"$remote_sha\" != \"$zero\" ] && ! git merge-base --is-ancestor \"$remote_sha\" \"$local_sha\"; then echo \"pi-desk Git policy: non-fast-forward updates are blocked\" >&2; exit 1; fi ;;\n  esac\ndone\n", { encoding: 'utf8', mode: 0o500, flag: 'wx' });
  fs.chmodSync(path.join(gitHookDir, 'pre-push'), 0o500);
  return gitHookDir;
}

/**
 * Build the session BASE profile: the write-centric Seatbelt baseline every
 * per-session layer (lib/sandbox/session-context.mjs buildSessionSeatbeltLayer)
 * is appended to. The base grants NO project-root writes - the session layer is
 * the only place a workspace becomes writable, and only for its owning session -
 * and it denies the host-owned profile/hook directories, the Git binaries, the
 * credential stores, and .env / *.pem / *.key writes.
 *
 * This is the session sandbox's own profile; the runtime needs no profile at all,
 * so nothing here references a runtime policy.
 */
export function buildSessionBaseProfile({ agentDir, home, profileDir, gitHookDir, env = process.env } = {}) {
  const agent = canonicalPath(agentDir ?? (env.PI_CODING_AGENT_DIR ? expandHome(env.PI_CODING_AGENT_DIR) : path.join(defaultHome(), '.pi', 'agent')));
  const realHome = home ?? (env.PI_AGENT_HOME || env.HOME || defaultHome());
  const norm = normalizePolicy({
    mode: SANDBOX_MODE_STRICT,
    home: realHome,
    workspace: null,
    writableRoots: [],
    agentDir: agent,
    agentWritePaths: [
      ...AGENT_WRITE_DIRS.map((d) => path.join(agent, d)),
      ...AGENT_WRITE_FILES.map((f) => path.join(agent, f)),
    ],
    // Named extension stores under HOME that in-session code keeps state in
    // (context-mode's store, peekaboo's). These are session-executor allowances
    // (the runtime is unsandboxed and needs no named paths): one allowance per
    // store, never the HOME root. Which HOME a sandboxed child resolves depends on
    // the path it was reached by, so both homes are named:
    //  - the REAL home: Sentinel-approved Bash runs with the host HOME
    //    (child-launcher's approved-bash path), and
    //  - the scratch home: the session executor and the extension plugin worker
    //    inside it run with HOME=<scratch>/home, which is where an extension hook
    //    resolves ~/.context-mode. That directory sits under the shared scratch,
    //    which every session layer revokes, so the session layer re-asserts these
    //    same stores under it (buildSessionSeatbeltLayer's homeExtensionStores).
    extraWritablePaths: [
      ...homeExtensionStorePaths(realHome),
      path.join(os.tmpdir(), 'PeekabooOperationReceipts'),
    ],
    // The coordinator's sqlite database lives at the agent-dir root; sqlite writes
    // its journal/wal/shm sidecars beside it, which a literal allowance cannot name.
    extraWritableRegexes: [
      '^' + regexEscapePath(agent) + '/operation-coordinator' + BS + '.sqlite',
      ...agentAtomicTempWriteRegexes(agent),
    ],
    extraSensitiveReads: SENSITIVE_AGENT_FILES.map((name) => path.join(agent, name)),
  });
  if (!norm.ok) throw new Error('session base policy refused: ' + norm.errors.join('; '));
  const profile = buildSeatbeltProfile(norm.policy, {
    // The launcher writes each session's profile inside profileDir; the session may
    // never read, replace, or delete the profile it runs under, nor the Git hooks.
    deniedWritePaths: [profileDir, gitHookDir],
    deniedReadPaths: [profileDir],
  });
  return { profile, policy: norm.policy, agent };
}

/**
 * Create the resources the per-session sandbox needs, independent of the runtime
 * process's own (absent) sandboxing. Returns the plan the host uses to start the
 * trusted child launcher; the launcher applies the session profiles.
 *
 * { ok: true, plan: { socketPath, token, scratch, profileDir, profilePath, gitHookDir,
 *                     permissionSettings, gitShimEnv } }
 * { ok: false, reason }  (macOS-only backend, missing sandbox-exec, profile failure)
 */
export function initializeSessionSandbox({ cwd, env = process.env, agentDir } = {}) {
  if (process.platform !== 'darwin') {
    return { ok: false, reason: 'the per-session Seatbelt backend is macOS-only; running on ' + process.platform };
  }
  if (!fs.existsSync(SANDBOX_EXEC_PATH)) {
    return { ok: false, reason: SANDBOX_EXEC_PATH + ' is missing' };
  }
  const agent = canonicalPath(agentDir ?? (env.PI_CODING_AGENT_DIR ? expandHome(env.PI_CODING_AGENT_DIR) : path.join(defaultHome(), '.pi', 'agent')));
  let permissionSettings;
  try {
    permissionSettings = readPermissionSettings(agent);
  } catch (error) {
    return { ok: false, reason: error?.message || String(error) };
  }
  if (permissionSettings.mode !== SANDBOX_MODE_STRICT) {
    return { ok: true, plan: null, status: { mode: 'off', reason: 'per-session sandbox mode is off' } };
  }
  const workspace = canonicalPath(cwd ?? process.cwd());
  const scratch = sandboxScratchRoot(env);
  const childLaunchId = randomBytes(8).toString('hex');
  const childLaunchSocket = path.join(scratch, 'child-launch-' + childLaunchId + '.sock');
  const childLaunchToken = randomBytes(32).toString('hex');
  let profileDir;
  let gitHookDir;
  let profilePath;
  try {
    profileDir = createHostProfileDir();
    gitHookDir = createGitHookDir();
    const built = buildSessionBaseProfile({ agentDir: agent, home: env.PI_AGENT_HOME || env.HOME || defaultHome(), profileDir, gitHookDir, env });
    profilePath = path.join(profileDir, 'session-base.sb');
    writeProfileFile(profilePath, built.profile);
    checkProfileSyntax(profilePath);
    fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
    // The launcher hands <scratch>/home to a session executor as HOME, so create it
    // host-side: the executor's profile names only the stores under it, and a store
    // created inside a HOME that does not exist would need a write to the scratch
    // tree the session layer revokes.
    fs.mkdirSync(path.join(scratch, SANDBOX_SCRATCH_HOME_NAME), { recursive: true, mode: 0o700 });
  } catch (e) {
    if (profileDir) {
      try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch {}
    }
    if (gitHookDir) {
      try { fs.rmSync(gitHookDir, { recursive: true, force: true }); } catch {}
    }
    return { ok: false, reason: 'session base profile generation failed: ' + (e && e.message) };
  }
  return {
    ok: true,
    plan: {
      socketPath: childLaunchSocket,
      token: childLaunchToken,
      scratch,
      profileDir,
      profilePath,
      gitHookDir,
      workspace,
      permissionSettings,
    },
    status: { mode: 'strict', profilePath },
  };
}

/**
 * Build a credential-free, host-scoped environment for a child the launcher starts
 * under a session profile. The child-launch token and the session capability travel
 * over a private one-shot fd, never in the environment; inheriting process.env would
 * leak API keys, cloud credentials and the runtime bearer token. Per-server MCP
 * secrets are supplied only for that specific server.
 *
 * HOME/TMPDIR are NOT remapped: the launcher hands a session child its owning
 * session's private temp directory, while an unsandboxed host child keeps the
 * caller's real HOME/TMPDIR but not private Pi Desk runtime coordinates.
 */
export function sessionChildEnv(baseEnv = process.env, { includeChildLauncher = false } = {}) {
  const env = /** @type {NodeJS.ProcessEnv} */ ({});
  const allowedExact = new Set([
    'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'PWD', 'TMPDIR', 'TMP', 'TEMP',
    'LANG', 'TERM', 'COLORTERM', 'NO_COLOR', 'FORCE_COLOR', 'CI', 'NODE_ENV',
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
  return env;
}

/**
 * The runtime's per-session Pi coordinates. Children of the (unsandboxed)
 * runtime that do NOT belong to a session sandbox — plain task children when
 * the policy is off — must not inherit them: they name the runtime's socket,
 * token, and per-session state of the PARENT session. `HOME`/`TMPDIR` are real
 * paths and stay.
 */
export const RUNTIME_COORDINATE_KEYS = [
  'PI_RUNTIME_TOKEN',
  'PI_RUNTIME_ENDPOINT_FILE',
  'PI_RUNTIME_ENDPOINT_HOST',
  'PI_RUNTIME_ENDPOINT_PORT',
  'PI_RUNTIME_CWD',
  'PI_RUNTIME_PROJECT_ROOT',
  'PI_RUNTIME_LOG',
  'PI_DESK_CHILD_LAUNCH_SOCKET',
  'PI_DESK_SANDBOX',
  'PI_DESK_SANDBOX_PROJECTS',
  'PI_DESK_SANDBOX_SCRATCH',
  'PI_DESK_SANDBOX_AGENT_DIR',
  'PI_DESK_DELEGATE_AGENT_DIR',
  'PI_DESK_BROKER_FD',
  'PI_DESK_BROKER_ROOTS_FILE',
  'PI_DESK_BROKER_AGENT_DIR',
  'PI_DESK_GIT_COMMAND_SOCKET',
  'PI_DESK_GIT_COMMAND_TOKEN',
  'PI_DESK_GIT_COMMAND_SCRIPT',
  'PI_DESK_GIT_COMMAND_NODE',
];

export function stripRuntimeCoordinates(env = process.env) {
  const child = { ...env };
  for (const key of RUNTIME_COORDINATE_KEYS) delete child[key];
  return child;
}

/**
 * Spawn a host-owned task child according to the trusted invocation mode. Direct
 * tool calls use the OWNING SESSION's Seatbelt profile through the trusted launcher.
 * Calls made through run_unsandboxed use a plain host child. The mode and session
 * identity come only from AsyncLocalStorage established at the trusted tool boundary.
 */
export async function sandboxTaskChildSpawn(command, args, options = {}) {
  const baseEnv = options.env ?? process.env;
  const spawnOptions = { ...options };
  let sessionCapability = typeof options.sessionCapability === 'string' ? options.sessionCapability : '';
  const scopedSessionId = getTrustedSessionSpawnSessionId();
  const executionMode = getTrustedSessionSpawnExecutionMode();
  const optionSessionId = typeof options.__piDeskSessionId === 'string' ? options.__piDeskSessionId : '';
  if (scopedSessionId && optionSessionId && scopedSessionId !== optionSessionId) {
    throw new Error("background task session identity does not match its trusted host invocation scope");
  }
  // Neither a task option nor a bearer is an identity credential. Only the
  // AsyncLocalStorage scope established by a trusted tool boundary may select
  // the invoking session and its execution mode.
  delete spawnOptions.sessionCapability;
  delete spawnOptions.__piDeskSessionId;
  delete spawnOptions.configuredEnv;

  // run_unsandboxed establishes this mode at the trusted gateway boundary.
  // The session id remains bound for attribution and mismatch checks, but its
  // Seatbelt executor must not be re-applied to a tool explicitly invoked via
  // run_unsandboxed. Direct host-tool dispatch uses the default sandboxed mode.
  if (executionMode === "unsandboxed") {
    if (!scopedSessionId) {
      throw new Error("unsandboxed background task spawn has no trusted invoking session identity");
    }
    // A shared adapter may have resolved a capability before reaching this
    // boundary. Never forward it: the trusted gateway explicitly chose host mode.
    return nodeSpawn(command, args, { ...spawnOptions, env: stripRuntimeCoordinates(baseEnv) });
  }

  if (!scopedSessionId) {
    if (optionSessionId || sessionCapability || sessionSandboxActive()) {
      throw new Error("background task spawn has no trusted invoking session identity; refusing an unrestricted child");
    }
  } else {
    const registry = getSessionExecutorRegistry();
    const target = registry.resolveSessionSpawnTarget(scopedSessionId);
    if (target.mode === "strict") {
      const executorSessionId = target.executorSessionId;
      const session = registry.getSession(executorSessionId);
      if (!session) {
        throw new Error("the invoking session's sandbox executor disappeared; refusing an unrestricted background task");
      }
      // Resolve the live capability from the host-registered executor identity.
      // Subagent aliases select their root executor; no caller-provided field
      // can choose or override that target.
      await registry.ensureSession(executorSessionId);
      const registeredCapability = registry.getSessionCapability(executorSessionId) ?? '';
      if (!registeredCapability) {
        throw new Error("the invoking session's sandbox executor has no active capability; refusing an unrestricted background task");
      }
      if (sessionCapability && sessionCapability !== registeredCapability) {
        throw new Error("background task capability does not belong to its trusted invoking session");
      }
      sessionCapability = registeredCapability;
    } else if (target.mode === "released") {
      throw new Error("the invoking session's sandbox executor was released; refusing an unrestricted background task");
    } else if (target.mode === "off") {
      if (sessionCapability) {
        throw new Error("an unrestricted session cannot use a sandbox executor capability");
      }
    } else if (sessionSandboxActive()) {
      // In strict mode an unregistered session is not permission to fall back
      // to the host. Strict session initialization must register either its
      // executor or an explicit host-registered non-strict policy.
      throw new Error("the invoking session has no registered sandbox policy; refusing an unrestricted background task");
    } else if (sessionCapability) {
      throw new Error("background task capability cannot be validated for its invoking session");
    }
  }

  if (!sessionCapability) {
    // No session sandbox is active for this invocation. This is the explicit
    // non-strict session path, not a fallback from a failed capability lookup.
    return nodeSpawn(command, args, { ...spawnOptions, env: stripRuntimeCoordinates(baseEnv) });
  }
  const launcherToken = getChildLauncherToken();
  // The caller's env may have been sanitized by hostChildEnv (the background-
  // tasks package's spawn env), which strips PI_DESK_CHILD_LAUNCH_SOCKET. The
  // trusted socket is host state, not caller state: fall back to this
  // process's own copy so a sanitized env cannot fail the launcher check.
  const env = sessionChildEnv(
    typeof baseEnv.PI_DESK_CHILD_LAUNCH_SOCKET === 'string' && baseEnv.PI_DESK_CHILD_LAUNCH_SOCKET
      ? baseEnv
      : { ...baseEnv, PI_DESK_CHILD_LAUNCH_SOCKET: process.env.PI_DESK_CHILD_LAUNCH_SOCKET },
    { includeChildLauncher: true },
  );
  if (!env.PI_DESK_CHILD_LAUNCH_SOCKET || !launcherToken) {
    throw new Error('the trusted child launcher is unavailable; refusing an unrestricted session child');
  }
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
  // The launcher token and session capability go into a one-shot private fd the
  // command never inherits, not into the environment.
  child.stdio[3]?.end(JSON.stringify({
    token: launcherToken,
    sessionCapability,
  }));
  return child;
}

/**
 * Bash operations use the same trusted spawn boundary as session background
 * tasks. Direct tool calls use the owning session's profile; run_unsandboxed
 * calls deliberately use the trusted host runtime's normal permissions.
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
      const executionMode = getTrustedSessionSpawnExecutionMode();
      const sessionCapability = executionMode === "unsandboxed"
        ? undefined
        : sessionCapabilityProvider ? await sessionCapabilityProvider() : undefined;
      if (executionMode !== "unsandboxed" && !sessionCapability && sessionSandboxActive()) {
        // A session context (trusted launcher reachable) with no executor
        // capability ready: a session shell must never run unsandboxed. With
        // no session sandbox active this is the unsandboxed runtime's own
        // generic path, and the command runs below as a plain host process.
        throw new Error('the session sandbox is active for this session but no executor capability is ready; refusing an unsandboxed command');
      }
      const child = await sandboxTaskChildSpawn(shell, ['-c', command], {
        cwd,
        env,
        sessionCapability,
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


// Install the trusted host spawn bridge before the background-task extension is
// loaded. Next.js/Turbopack and development HMR can evaluate this module more than
// once in the same process, producing a new function identity on each evaluation.
// A process-global, versioned registration lets those copies recognize the
// original trusted installation without accepting an arbitrary pre-existing
// function at the public bridge key.
const TASK_CHILD_SPAWN_KEY = "__piDeskTaskChildSpawn";
const TASK_CHILD_SPAWN_REGISTRY = Symbol.for("pi-desk.trusted-task-child-spawn.v1");
const existingTaskChildSpawn = globalThis[TASK_CHILD_SPAWN_KEY];
const existingRegistration = globalThis[TASK_CHILD_SPAWN_REGISTRY];
if (existingRegistration !== undefined) {
  const bridgeDescriptor = Object.getOwnPropertyDescriptor(globalThis, TASK_CHILD_SPAWN_KEY);
  if (existingRegistration?.version !== 1
    || typeof existingRegistration.bridge !== "function"
    || existingTaskChildSpawn !== existingRegistration.bridge
    || bridgeDescriptor?.configurable !== false
    || bridgeDescriptor?.writable !== false) {
    throw new Error("Pi Desk background-task spawn bridge registration is invalid");
  }
} else {
  if (existingTaskChildSpawn !== undefined) {
    // No trusted registration proves who installed this value. Never adopt it.
    throw new Error("Pi Desk background-task spawn bridge was occupied before trusted launcher initialization");
  }
  const registration = Object.freeze({ version: 1, bridge: sandboxTaskChildSpawn });
  Object.defineProperty(globalThis, TASK_CHILD_SPAWN_KEY, {
    configurable: false,
    enumerable: false,
    writable: false,
    value: sandboxTaskChildSpawn,
  });
  Object.defineProperty(globalThis, TASK_CHILD_SPAWN_REGISTRY, {
    configurable: false,
    enumerable: false,
    writable: false,
    value: registration,
  });
}
