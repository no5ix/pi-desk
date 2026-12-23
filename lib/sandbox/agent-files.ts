// Credential-bearing agent files are brokered into the shared runtime over a private fd.
//
// The trusted launcher reads auth.json, models.json, mcp.json, and mcp-auth.json as the user,
// writes owner-only broker copies, and passes the same snapshot to runtime/start.mjs over an
// inherited fd. The unsandboxed shared runtime parses the payload into
// globalThis.__piDeskBrokeredAgentFiles and closes the fd before loading extensions. Runtime
// integrations use these brokered copies for SDK configuration; they still execute normally
// with the macOS account's filesystem permissions.
//
// Per-session executor profiles deny direct reads of the real credential files AND the broker
// copy directory. Session-owned shell/task processes therefore cannot inherit the runtime's
// credential snapshot. The trusted launcher alone refreshes broker copies; runtime/session
// processes never write them after the session-sandbox-ready marker is set.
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
 * The path of the broker copy for the key, or null when this process has no brokered
 * content for it (an unsandboxed process: callers fall back to the real agent-dir file).
 *
 * Under the strict sandbox the broker directory is write-denied to the worker, and the
 * host launcher has already written the copy at spawn: an existing copy is returned as
 * is, never rewritten (rewriting an existing file is the EPERM that killed new-session
 * initialization), and a missing copy is null - fail closed, never a write attempt.
 * Only a standalone development/test process outside the per-session runtime path
 * writes a missing copy itself. The host launcher materializes copies before a
 * session executor starts; runtime and session processes never write them here.
 */
export function materializeBrokeredFile(agentDir: string, key: keyof BrokeredAgentFiles): string | null {
  const brokered = getBrokeredAgentFiles();
  if (!brokered) return null;
  const dir = join(agentDir, BROKER_SUBDIR);
  const filePath = join(dir, BROKER_FILE_NAMES[key]);
  if (existsSync(filePath)) return filePath;
  if (process.env.PI_DESK_SESSION_SANDBOX_ACTIVE === "1") return null;
  // An absent file in the host snapshot is still an explicit empty file for the
  // sandboxed SDK. Returning null here would make the SDK fall back to the real
  // ~/.pi/agent path, which Seatbelt correctly denies.
  const content = brokered[key] ?? {};
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(filePath, JSON.stringify(content), { mode: 0o600 });
  return filePath;
}

/** The broker copy path already on disk (written by the trusted launcher), else null. */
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
