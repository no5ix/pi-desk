import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { compileSeatbeltPolicy, type SeatbeltPolicyOptions } from "./seatbelt";

export interface SeatbeltSpawnOptions extends Omit<SpawnOptions, "shell"> {
  projectRoot: string;
  agentHome?: string;
  agentDir?: string;
  tempRoot?: string;
}

function isWithin(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path === "" || (!path.startsWith(".." + sep) && path !== ".." && !isAbsolute(path));
}

/**
 * Start a process under the shared macOS Seatbelt policy. There is no fallback to an
 * unsandboxed process: policy compilation or sandbox-exec launch failures are surfaced.
 */
export function spawnSeatbelted(
  command: string,
  args: readonly string[],
  options: SeatbeltSpawnOptions,
): ChildProcess {
  if (!command || command.includes("\u0000") || args.some((arg) => arg.includes("\u0000"))) {
    throw new Error("Sandbox command and arguments must be non-empty strings without NUL bytes");
  }

  const {
    projectRoot,
    agentHome,
    agentDir,
    tempRoot,
    ...spawnOptions
  } = options;
  const policyOptions: SeatbeltPolicyOptions = {
    projectRoot,
    ...(agentHome ? { agentHome } : {}),
    ...(agentDir ? { agentDir } : {}),
    ...(tempRoot ? { tempRoot } : {}),
    env: spawnOptions.env as NodeJS.ProcessEnv | undefined,
  };
  const policy = compileSeatbeltPolicy(policyOptions);
  const requestedCwd = spawnOptions.cwd ?? policy.projectRoot;
  if (typeof requestedCwd !== "string") {
    throw new Error("Seatbelt child cwd must be a filesystem path string");
  }
  const cwd = realpathSync(resolve(requestedCwd));
  const env = {
    ...process.env,
    ...(spawnOptions.env ?? {}),
    PI_WEB_SANDBOX_ACTIVE: "1",
    PI_WEB_SANDBOX_PROJECT_ROOT: policy.projectRoot,
    PI_WEB_SANDBOX_TEMP_ROOT: policy.tempRoot,
  };

  // A process must not begin outside the two roots it is allowed to mutate. Resolve
  // symlinks before checking so a project-local symlink cannot select an external cwd.
  if (!isWithin(policy.projectRoot, cwd) && !isWithin(policy.tempRoot, cwd)) {
    throw new Error("Seatbelt child cwd must be inside the project root or sandbox temporary root");
  }

  return spawn(
    "/usr/bin/sandbox-exec",
    ["-p", policy.profile, "--", command, ...args],
    {
      ...spawnOptions,
      cwd,
      env,
      shell: false,
    },
  );
}
