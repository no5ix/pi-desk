import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { resolve } from "node:path";
import { compileSeatbeltPolicy, type SeatbeltPolicyOptions } from "./seatbelt";

export interface SeatbeltSpawnOptions extends Omit<SpawnOptions, "shell"> {
  projectRoot: string;
  agentHome?: string;
  agentDir?: string;
  tempRoot?: string;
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
  const env = {
    ...process.env,
    ...(spawnOptions.env ?? {}),
    PI_WEB_SANDBOX_ACTIVE: "1",
    PI_WEB_SANDBOX_PROJECT_ROOT: policy.projectRoot,
    PI_WEB_SANDBOX_TEMP_ROOT: policy.tempRoot,
  };

  return spawn(
    "/usr/bin/sandbox-exec",
    ["-p", policy.profile, "--", command, ...args],
    {
      ...spawnOptions,
      cwd: spawnOptions.cwd ? resolve(spawnOptions.cwd) : policy.projectRoot,
      env,
      shell: false,
    },
  );
}
