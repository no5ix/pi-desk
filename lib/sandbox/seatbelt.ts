import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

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

/** Resolve existing symlink components without requiring the final path to exist. */
function canonicalPath(path: string): string {
  let candidate = resolve(path);
  const suffix: string[] = [];
  while (!existsSync(candidate)) {
    const parent = dirname(candidate);
    if (parent === candidate) throw new Error("Unable to resolve sandbox path: " + path);
    suffix.unshift(basename(candidate));
    candidate = parent;
  }
  return resolve(realpathSync(candidate), ...suffix);
}
function quote(value: string): string {
  if (/[\u0000-\u001f\u007f]/.test(value)) throw new Error("Seatbelt paths cannot contain control characters");
  return '"' + value.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}
function existingDirectory(path: string, label: string): string {
  if (!isAbsolute(path)) throw new Error(label + " must be an absolute path");
  try {
    const canonical = realpathSync(path);
    if (!statSync(canonical).isDirectory()) throw new Error("not a directory");
    return canonical;
  } catch {
    throw new Error(label + " does not exist: " + path);
  }
}
function subpathRule(operation: string, path: string): string {
  return "(" + operation + " (subpath " + quote(path) + "))";
}
function literalRule(operation: string, path: string): string {
  return "(" + operation + " (literal " + quote(path) + "))";
}
function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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
    join(agentHome, ".config", "gh"), join(agentHome, ".docker"), join(agentHome, ".kube"),
    join(agentHome, ".azure"), join(agentHome, ".npmrc"),
    join(agentHome, ".terraform.d", "credentials.tfrc.json"),
    join(agentHome, "Library", "Keychains"),
    join(agentDir, "auth.json"), join(agentDir, "oauth.json"),
  ];
}

/**
 * Read all paths except denyRead; allow writes only below the canonical project root and
 * /tmp/pi; deny env files, private keys and Git hooks even inside the project.
 * Network access is intentionally unrestricted.
 */
export function compileSeatbeltPolicy(options: SeatbeltPolicyOptions): CompiledSeatbeltPolicy {
  if (process.platform !== "darwin") throw new Error("The Pi Desk Seatbelt sandbox is supported only on macOS");
  const env = options.env ?? process.env;
  const projectRoot = existingDirectory(options.projectRoot, "Project root");
  const agentHomeInput = resolve(options.agentHome ?? env.PI_AGENT_HOME ?? homedir());
  const configuredAgentDir = env.PI_CODING_AGENT_DIR
    ? env.PI_CODING_AGENT_DIR.replace(/^~(?=\/|$)/, agentHomeInput)
    : join(agentHomeInput, ".pi", "agent");
  const agentDirInput = resolve(options.agentDir ?? configuredAgentDir);
  const agentHome = canonicalPath(agentHomeInput);
  const agentDir = canonicalPath(agentDirInput);
  const tempRootInput = resolve(options.tempRoot ?? "/tmp/pi");
  mkdirSync(tempRootInput, { recursive: true, mode: 0o700 });
  const tempRoot = existingDirectory(tempRootInput, "Sandbox temporary root");
  const expectedTempRoot = resolve(realpathSync(dirname(tempRootInput)), basename(tempRootInput));
  if (tempRoot !== expectedTempRoot) {
    throw new Error("Sandbox temporary root must not be a symlink to another location");
  }
  if (projectRoot === tempRoot || projectRoot.startsWith(tempRoot + "/") || tempRoot.startsWith(projectRoot + "/")) {
    throw new Error("Project root and sandbox temporary root must be disjoint");
  }

  // Deny both the configured spelling and its resolved target. This closes the
  // common symlink case where a credential directory points outside $HOME.
  const protectedReadPaths = new Set<string>();
  for (const path of [
    ...denyReadPaths(agentHomeInput, agentDirInput),
    ...denyReadPaths(agentHome, agentDir),
  ]) {
    protectedReadPaths.add(resolve(path));
    protectedReadPaths.add(canonicalPath(path));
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
    ...[...protectedReadPaths].map((path) => subpathRule("deny file-read*", path)),
    ...protectedWrites.map((pattern) => regexRule("deny file-write*", pattern)),
    subpathRule("allow file-write*", projectRoot),
    subpathRule("allow file-write*", tempRoot),
    ...["/dev/null", "/dev/zero", "/dev/random", "/dev/urandom"].map((path) => literalRule("allow file-write*", path)),
    "(allow process*)",
    "(allow sysctl-read)",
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
