/**
 * Pi Desk host seam: sanitize the environment of every child process this
 * extension spawns (bg_run shells, delegate Pi children, Fusion children,
 * attested runs, the telemetry wrapper). See src/core/host-env.ts.
 *
 * The Pi SDK runtime worker runs unsandboxed: a child gets the parent
 * environment minus the app's Pi runtime coordinates. Those coordinates name
 * the runtime's socket, token, and per-session state of the PARENT session;
 * children reach the runtime over their own host channel, so a child that
 * inherits them gets an unintended runtime credential (an attested Pi child
 * pointed at its own parent runtime, a shell that can stop the session that
 * spawned it). `HOME` and `TMPDIR` are real paths and stay as they are.
 *
 * The `globalThis.__piDeskAgentChildEnv` seam is consulted first when a host
 * installs one (a sandboxed host aims children at per-child copies); with no
 * seam the strip below is the whole contract.
 */
const PI_DESK_RUNTIME_KEYS: readonly string[] = [
  "PI_RUNTIME_TOKEN",
  "PI_RUNTIME_ENDPOINT_FILE",
  "PI_RUNTIME_ENDPOINT_HOST",
  "PI_RUNTIME_ENDPOINT_PORT",
  "PI_RUNTIME_CWD",
  "PI_RUNTIME_PROJECT_ROOT",
  "PI_RUNTIME_LOG",
  "PI_DESK_CHILD_LAUNCH_SOCKET",
  "PI_DESK_SANDBOX",
  "PI_DESK_SANDBOX_PROJECTS",
  "PI_DESK_SANDBOX_SCRATCH",
  "PI_DESK_SANDBOX_AGENT_DIR",
  "PI_DESK_DELEGATE_AGENT_DIR",
  "PI_DESK_BROKER_FD",
  "PI_DESK_BROKER_ROOTS_FILE",
  "PI_DESK_BROKER_AGENT_DIR",
  "PI_DESK_GIT_COMMAND_SOCKET",
  "PI_DESK_GIT_COMMAND_TOKEN",
  "PI_DESK_GIT_COMMAND_SCRIPT",
  "PI_DESK_GIT_COMMAND_NODE",
];

function stripRuntimeCoordinates(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = { ...env };
  for (const key of PI_DESK_RUNTIME_KEYS) delete child[key];
  return child;
}

export function hostChildEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const seam = (globalThis as Record<string, unknown>).__piDeskAgentChildEnv;
  if (typeof seam === "function") {
    try {
      const out = (seam as (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv)(env);
      if (out && typeof out === "object")
        return out;
    }
    catch {
      return stripRuntimeCoordinates(env);
    }
  }
  return stripRuntimeCoordinates(env);
}

/** Child environment for trusted Pi subprocesses (delegate, Fusion, attested runs). */
export function hostPiChildEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const seam = (globalThis as Record<string, unknown>).__piDeskAgentPiChildEnv;
  if (typeof seam === "function") {
    try {
      const out = (seam as (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv)(env);
      if (out && typeof out === "object")
        return out;
    }
    catch {
      return stripRuntimeCoordinates(env);
    }
  }
  return hostChildEnv(env);
}

/**
 * Resolve the npm/npx launcher from the pty npm cache layout before the shell
 * starts: the layout is computed from `HOME` (the child's own real home).
 */
export function resolvePtyNpm(env: NodeJS.ProcessEnv = process.env, home = env.HOME, sep = "/"): string | undefined {
  if (!home) return undefined;
  const version = process.env.npm_config_ptyjs_version || process.env.npm_config_version || "0.4.0";
  const platform = process.platform === "win32" ? "win32" : process.platform;
  const arch = process.arch;
  const stem = `pty-${version}`;
  const layout = "lib/node_modules/pty-prebuilt";
  const binaryName = platform === "win32" ? "npm.cmd" : "npm";
  const candidates = [
    `${home}/.npm/${stem}/${platform}-${arch}/${layout}/bin/${binaryName}`,
    `${home}/.npm/_cacache/${stem}/${platform}-${arch}/${layout}/bin/${binaryName}`,
    `${home}/.npm/${stem}/${arch}/${layout}/bin/${binaryName}`,
    `${home}/.npm/_cacache/${stem}/${arch}/${layout}/bin/${binaryName}`,
    `${home}/.npm/${stem}/${platform}/${layout}/bin/${binaryName}`,
  ];
  return candidates.find((candidate) => sep && candidate.includes(sep));
}
