import { mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export interface SeatbeltPolicyOptions {
  projectRoot: string;
  agentHome?: string;
  agentDir?: string;
  tempRoot?: string;
  env?: NodeJS.ProcessEnv;
}
export interface CompiledSeatbeltPolicy {
  projectRoot: string;
  tempRoot: string;
  profile: string;
}
function quote(value: string): string {
  if (/[\u0000-\u001f\u007f]/.test(value)) throw new Error("Seatbelt paths cannot contain control characters");
  return '"' + value.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}
function existingDirectory(path: string, label: string): string {
  if (!isAbsolute(path)) throw new Error(label + " must be an absolute path");
  try { return realpathSync(path); }
  catch { throw new Error(label + " does not exist: " + path); }
}
function subpathRule(operation: string, path: string): string {
  return "(" + operation + " (subpath " + quote(path) + "))";
}
function literalRule(operation: string, path: string): string {
  return "(" + operation + " (literal " + quote(path) + "))";
}
function escapeRegex(value: string): string {
  return value.replace(/[.*+?^\${}()|[\]\\]/g, "\\$&");
}
function regexRule(operation: string, pattern: string): string {
  return "(" + operation + " (regex #" + JSON.stringify(pattern) + "))";
}
function denyReadPaths(agentHome: string, agentDir: string): string[] {
  return [
    join(agentHome, ".ssh"), join(agentHome, ".aws"), join(agentHome, ".gnupg"),
    join(agentHome, ".netrc"), join(agentHome, ".git-credentials"), join(agentHome, ".pypirc"),
    join(agentHome, ".gem", "credentials"), join(agentHome, ".vault-token"),
    join(agentHome, ".password-store"), join(agentHome, ".config", "gcloud"),
    join(agentDir, "auth.json"), join(agentDir, "oauth.json"),
  ];
}

/**
 * Read all paths except denyRead; allow writes only in the canonical project root and
 * /tmp/pi; deny env files, private keys and Git hooks even inside the project.
 * Network access is intentionally unrestricted.
 */
export function compileSeatbeltPolicy(options: SeatbeltPolicyOptions): CompiledSeatbeltPolicy {
  if (process.platform !== "darwin") throw new Error("The Pi Desk Seatbelt sandbox is supported only on macOS");
  const env = options.env ?? process.env;
  const projectRoot = existingDirectory(options.projectRoot, "Project root");
  const agentHome = resolve(options.agentHome ?? env.PI_AGENT_HOME ?? homedir());
  const configuredAgentDir = env.PI_CODING_AGENT_DIR
    ? env.PI_CODING_AGENT_DIR.replace(/^~(?=\/|$)/, agentHome)
    : join(agentHome, ".pi", "agent");
  const agentDir = resolve(options.agentDir ?? configuredAgentDir);
  const tempRootInput = resolve(options.tempRoot ?? "/tmp/pi");
  mkdirSync(tempRootInput, { recursive: true, mode: 0o700 });
  const tempRoot = existingDirectory(tempRootInput, "Sandbox temporary root");
  if (projectRoot === tempRoot || projectRoot.startsWith(tempRoot + "/") || tempRoot.startsWith(projectRoot + "/")) {
    throw new Error("Project root and sandbox temporary root must be disjoint");
  }

  const root = escapeRegex(projectRoot);
  const protectedWrites = [
    "^" + root + "(/[^/]+)*/\\.env(\\..*)?$",
    "^" + root + "(/[^/]+)*/[^/]+\\.(pem|key)$",
    "^" + root + "(/[^/]+)*/\\.git/hooks(/.*)?$",
  ];
  const rules = [
    "(version 1)",
    "(deny default)",
    "(allow file-read*)",
    ...denyReadPaths(agentHome, agentDir).map((path) => subpathRule("deny file-read*", path)),
    ...protectedWrites.map((pattern) => regexRule("deny file-write*", pattern)),
    subpathRule("allow file-write*", projectRoot),
    subpathRule("allow file-write*", tempRoot),
    ...["/dev/null", "/dev/zero", "/dev/random", "/dev/urandom"].map((path) => literalRule("allow file-write*", path)),
    "(allow process*)",
    "(allow sysctl-read)",
    "(allow mach-lookup)",
    "(allow ipc-posix-shm)",
    "(allow network*)",
  ];
  return { projectRoot, tempRoot, profile: rules.join("\n") + "\n" };
}
export function describeSeatbeltPolicy(policy: CompiledSeatbeltPolicy): string {
  return [
    "macOS Seatbelt",
    "project-write=" + policy.projectRoot,
    "temp-write=" + policy.tempRoot,
    "read=all-except-denyRead",
    "denyWrite=.env,.env.*,*.pem,*.key,.git/hooks/**",
    "network=unrestricted",
    "fallback=deny",
  ].join("; ");
}
