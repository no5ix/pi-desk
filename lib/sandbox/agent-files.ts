// Files the trusted launcher brokers into the sandboxed worker over a private fd.
//
// The Seatbelt profile denies the worker (and every descendant, including extensions) direct
// READS of the credential-bearing agent-dir files (auth.json, models.json, mcp.json,
// mcp-auth.json). At spawn the launcher reads them as the user, writes a 0600 snapshot, passes
// the open fd, and unlinks the path; the worker (runtime/start.mjs) parses the payload into
// globalThis.__piDeskBrokeredAgentFiles and closes the fd, so no child process can inherit it.
//
// A consumer that needs the bytes as a FILE (ModelRuntime modelsPath, the MCP config reader)
// materializes the brokered content under <agentDir>/pi-web/sandbox-broker/ - a path the
// profile allows to be written and read. The real credential files stay OS-denied; this copy
// carries exactly the brokered content and nothing else.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type BrokeredAgentFiles = {
  auth_json?: Record<string, unknown>;
  models_json?: Record<string, unknown>;
  mcp_json?: Record<string, unknown>;
  mcp_auth_json?: Record<string, unknown>;
};

declare global {
  // Set by runtime/start.mjs from the broker fd before any module reads it.
  // eslint-disable-next-line no-var
  var __piDeskBrokeredAgentFiles: BrokeredAgentFiles | undefined;
}

/** True in a process that received a broker snapshot (the sandboxed worker). */
export function hasBrokeredAgentFiles(): boolean {
  return typeof globalThis.__piDeskBrokeredAgentFiles === "object" && globalThis.__piDeskBrokeredAgentFiles !== null;
}

export function getBrokeredAgentFiles(): BrokeredAgentFiles | null {
  return hasBrokeredAgentFiles() ? globalThis.__piDeskBrokeredAgentFiles! : null;
}

export const BROKER_SUBDIR = join("pi-web", "sandbox-broker");

const BROKER_FILE_NAMES: Record<string, string> = {
  auth_json: "auth.json",
  models_json: "models.json",
  mcp_json: "mcp.json",
  mcp_auth_json: "mcp-auth.json",
};

/**
 * Write the brokered content for the key into the sandbox-readable broker copy and return its
 * path, or null when this process holds no brokered content for that key (an unsandboxed
 * process: callers fall back to the real agent-dir file).
 */
export function materializeBrokeredFile(agentDir: string, key: keyof BrokeredAgentFiles): string | null {
  const brokered = getBrokeredAgentFiles();
  if (!brokered) return null;
  // An absent file in the host snapshot is still an explicit empty file for the
  // sandboxed SDK. Returning null here would make the SDK fall back to the real
  // ~/.pi/agent path, which Seatbelt correctly denies.
  const content = brokered[key] ?? {};
  const dir = join(agentDir, BROKER_SUBDIR);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filePath = join(dir, BROKER_FILE_NAMES[key]);
  writeFileSync(filePath, JSON.stringify(content), { mode: 0o600 });
  return filePath;
}

/** The broker copy path already on disk (written by the worker), else null. */
export function existingBrokeredFile(agentDir: string, key: keyof BrokeredAgentFiles): string | null {
  const path = join(agentDir, BROKER_SUBDIR, BROKER_FILE_NAMES[key]);
  return existsSync(path) ? path : null;
}

/**
 * The directory whose `mcp.json` the SDK's `loadMcpConfig()` should read.
 * A sandboxed process is denied the real agent-dir file, so when this process
 * holds brokered MCP config (or a broker copy is on disk), the loader is aimed
 * at the broker directory; an unsandboxed process keeps the real directory.
 */
export function brokeredMcpConfigDir(agentDir: string): string {
  const fresh = materializeBrokeredFile(agentDir, "mcp_json");
  return fresh ? join(agentDir, BROKER_SUBDIR) : agentDir;
}
