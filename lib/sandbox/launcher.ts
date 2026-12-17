import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { resolve } from "node:path";
import { compileSeatbeltPolicy, type SeatbeltPolicyOptions } from "./seatbelt";

export interface SeatbeltSpawnOptions extends Omit<SpawnOptions, "shell"> {
  projectRoot: string;
  agentHome?: string;
  tempRoot?: string;
}

/**
 * Start a process under the macOS Seatbelt policy shared by Pi, subagents and background
 * execution. This is the single process-launch seam: callers must use it instead of spawn()
 * for any untrusted command or agent process.
 *
 * There is intentionally no non-macOS or sandbox-exec-missing fallback. An error is surfaced
 * to the caller, and the requested process is never started outside its security boundary.
 */
export function spawnSeatbelted(
  command: string,
  args: readonly string[] = [],
  options: SeatbeltSpawnOptions,
): ChildProcess {
  if (!command || command.includes("\u0000") || args.some((arg) => arg.includes("\u0000"))) {
    throw new Error("Sandbox command and arguments must be non-empty strings without NUL bytes");
  }

  const policyOptions: SeatbeltPolicyOptions = {
    projectRoot: options.projectRoot,
    ...(options.agentHome ? { agentHome: options.agentHome } : {}),
    ...(options.tempRoot ? { tempRoot: options.tempRoot } : {}),
    env: options.env as NodeJS.ProcessEnv | undefined,
  };
  const policy = compileSeatbeltPolicy(policyOptions);
  const env = {
    ...process.env,
    ...(options.env ?? {}),
    PI_WEB_SANDBOX_ACTIVE: "1",
    PI_WEB_SANDBOX_PROJECT_ROOT: policy.projectRoot,
    PI_WEB_SANDBOX_TEMP_ROOT: policy.tempRoot,
  };

  const spawnOptions: SpawnOptions = {
    ...options,
    cwd: options.cwd ? resolve(options.cwd) : policy.projectRoot,
    env,
    shell: false,
  };
  delete (spawnOptions as SeatbeltSpawnOptions).projectRoot;
  delete (spawnOptions as SeatbeltSpawnOptions).agentHome;
  delete (spawnOptions as SeatbeltSpawnOptions).tempRoot;

  return spawn("/usr/bin/sandbox-exec", ["-p", policy.profile, "--", command, ...args], spawnOptions);
}
