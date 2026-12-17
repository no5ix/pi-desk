import { mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";

/**
 * The filesystem and network boundary for an untrusted Pi execution process.
 *
 * This module deliberately compiles a Seatbelt profile rather than trying to emulate
 * filesystem permissions in Pi tools. The kernel evaluates the policy for every process
 * in the execution tree, including extension-created children and shell descendants.
 */
export interface SeatbeltPolicyOptions {
  projectRoot: string;
  agentHome?: string;
  tempRoot?: string;
  env?: NodeJS.ProcessEnv;
}

export interface CompiledSeatbeltPolicy {
  projectRoot: string;
  tempRoot: string;
  profile: string;
}

function quote(value: string): string {
  // Seatbelt strings use quoted literals; reject control characters rather than emitting
  // a profile whose meaning differs from the paths we validated.
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error("Seatbelt paths cannot contain control characters");
  }
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function existingDirectory(path: string, label: string): string {
  if (!isAbsolute(path)) throw new Error(`${label} must be an absolute path`);
  let canonical: string;
  try {
    canonical = realpathSync(path);
  } catch {
    throw new Error(`${label} does not exist: ${path}`);
  }
  return canonical;
}

function subpathRule(operation: string, path: string): string {
  return `(${operation} (subpath ${quote(path)}))`;
}

function literalRule(operation: string, path: string): string {
  return `(${operation} (literal ${quote(path)}))`;
}

function denyReadPaths(agentHome: string): string[] {
  return [
    join(agentHome, ".ssh"),
    join(agentHome, ".aws"),
    join(agentHome, ".gnupg"),
    join(agentHome, ".netrc"),
    join(agentHome, ".git-credentials"),
    join(agentHome, ".pypirc"),
    join(agentHome, ".gem", "credentials"),
    join(agentHome, ".vault-token"),
    join(agentHome, ".password-store"),
    join(agentHome, ".config", "gcloud"),
    join(agentHome, ".pi", "agent", "auth.json"),
    join(agentHome, ".pi", "agent", "oauth.json"),
  ];
}

/**
 * Compile a fail-closed Seatbelt profile. Read access is intentionally broad, with
 * explicit secret-path denials; writes are allow-listed to the active checkout and
 * /tmp/pi. Network access is unrestricted by design.
 *
 * The caller must pass the canonical active project root. The kernel's subpath checks
 * then apply to resolved filesystem objects, including symlink targets; string-prefix
 * checks are never used as an authorization decision.
 */
export function compileSeatbeltPolicy(options: SeatbeltPolicyOptions): CompiledSeatbeltPolicy {
  if (process.platform !== "darwin") {
    throw new Error("The Pi Desk Seatbelt sandbox is supported only on macOS");
  }

  const env = options.env ?? process.env;
  const projectRoot = existingDirectory(options.projectRoot, "Project root");
  const agentHome = resolve(options.agentHome ?? env.PI_AGENT_HOME ?? homedir());
  const tempRootInput = resolve(options.tempRoot ?? "/tmp/pi");

  // Create the one writable temporary root before entering the sandbox. Never grant /tmp.
  mkdirSync(tempRootInput, { recursive: true, mode: 0o700 });
  const tempRoot = existingDirectory(tempRootInput, "Sandbox temporary root");

  if (projectRoot === tempRoot || projectRoot.startsWith(`${tempRoot}/`) || tempRoot.startsWith(`${projectRoot}/`)) {
    throw new Error("Project root and sandbox temporary root must be disjoint");
  }

  const rules = [
    "(version 1)",
    "(deny default)",
    // Reading source, tools, SDK packages and arbitrary websites is allowed, except the
    // explicit denyRead set below. Deny rules take precedence over this broad read grant.
    "(allow file-read*)",
    ...denyReadPaths(agentHome).map((path) => subpathRule("deny file-read*", path)),
    // Project and the dedicated temp directory are the only writable trees.
    subpathRule("allow file-write*", projectRoot),
    subpathRule("allow file-write*", tempRoot),
    // The runtime and ordinary CLI tools expect these device nodes to be writable.
    ...["/dev/null", "/dev/zero", "/dev/random", "/dev/urandom"].map((path) => literalRule("allow file-write*", path)),
    // Programs and their descendants remain inside the same Seatbelt boundary.
    "(allow process*)",
    "(allow sysctl-read)",
    "(allow mach-lookup)",
    "(allow ipc-posix-shm)",
    // Network is intentionally unrestricted; filesystem confidentiality is not a
    // protection against exfiltration of data the process is allowed to read.
    "(allow network*)",
  ];

  return { projectRoot, tempRoot, profile: rules.join("\n") + "\n" };
}

/** Return a stable diagnostic description without exposing any secret paths. */
export function describeSeatbeltPolicy(policy: CompiledSeatbeltPolicy): string {
  return [
    "macOS Seatbelt",
    `project-write=${policy.projectRoot}`,
    `temp-write=${policy.tempRoot}`,
    "read=all-except-denyRead",
    "network=unrestricted",
    "fallback=deny",
  ].join("; ");
}
