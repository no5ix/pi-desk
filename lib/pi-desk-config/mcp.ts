import { resolveAutoCompactionProjectId } from "../auto-compaction.ts";
import { isRecord } from "../is-record.ts";
import { readPiDeskConfigSync, updatePiDeskConfigSync } from "./store.ts";

/** Merge Pi CLI changes into the canonical document without replacing Pi-desk-owned values. */
export function mergeExternalMcpConfig(
  canonical: Record<string, unknown>,
  external: Record<string, unknown>,
): Record<string, unknown> {
  const merged = { ...canonical };
  if (isRecord(external.mcpServers)) {
    const canonicalServers = isRecord(canonical.mcpServers) ? canonical.mcpServers : {};
    // Canonical entries win same-name conflicts; external additions are retained.
    merged.mcpServers = { ...external.mcpServers, ...canonicalServers };
  }
  if (merged.autoEnableCodemode === undefined && typeof external.autoEnableCodemode === "boolean") {
    merged.autoEnableCodemode = external.autoEnableCodemode;
  }
  return merged;
}

/** Merge externally added native MCP servers under the canonical config lock. */
export function mergeExternalGlobalMcpConfig(external: Record<string, unknown>): Record<string, unknown> {
  if (process.env.NODE_TEST_CONTEXT) return external;

  // Avoid taking the config lock and rewriting pi-desk-conf.json on every
  // ordinary read when the native projection contains no external additions.
  const snapshot = readPiDeskConfigSync();
  const snapshotMcp = isRecord(snapshot.mcp) ? snapshot.mcp : {};
  const snapshotCanonical = isRecord(snapshotMcp.global) ? snapshotMcp.global : {};
  const snapshotServers = isRecord(snapshotCanonical.mcpServers) ? snapshotCanonical.mcpServers : {};
  const externalServers = isRecord(external.mcpServers) ? external.mcpServers : {};
  const hasNewServer = Object.keys(externalServers).some((name) => !Object.hasOwn(snapshotServers, name));
  const hasNewMetadata = snapshotCanonical.autoEnableCodemode === undefined
    && typeof external.autoEnableCodemode === "boolean";
  if (!hasNewServer && !hasNewMetadata) return snapshotCanonical;

  return updatePiDeskConfigSync((config) => {
    const mcp = isRecord(config.mcp) ? config.mcp : {};
    const current = isRecord(mcp.global) ? mcp.global : {};
    const merged = mergeExternalMcpConfig(current, external);
    config.mcp = { ...mcp, global: merged };
    return merged;
  });
}

export function readCanonicalMcpConfig(scope: "global" | "project", cwd?: string): Record<string, unknown> | undefined {
  if (process.env.NODE_TEST_CONTEXT) return undefined;
  const config = readPiDeskConfigSync();
  if (scope === "global") {
    const mcp = isRecord(config.mcp) ? config.mcp : {};
    return isRecord(mcp.global) ? mcp.global : undefined;
  }
  if (!cwd) return undefined;
  const id = resolveAutoCompactionProjectId(cwd).id;
  const project = isRecord(config.projects?.[id]) ? config.projects[id] as Record<string, unknown> : {};
  return isRecord(project.mcp) ? project.mcp : undefined;
}

export function writeCanonicalMcpConfig(scope: "global" | "project", document: Record<string, unknown>, cwd?: string): void {
  if (process.env.NODE_TEST_CONTEXT) return;
  updatePiDeskConfigSync((config) => {
    if (scope === "global") {
      config.mcp = { ...config.mcp, global: document };
      return;
    }
    if (!cwd) throw new Error("A project directory is required for project MCP configuration");
    const id = resolveAutoCompactionProjectId(cwd).id;
    const current = isRecord(config.projects?.[id]) ? config.projects[id] as Record<string, unknown> : {};
    config.projects = { ...config.projects, [id]: { ...current, mcp: document } };
  });
}
