import { resolveAutoCompactionProjectId } from "../auto-compaction.ts";
import { isRecord } from "../is-record.ts";
import { readPiDeskConfigSync, updatePiDeskConfigSync } from "./store.ts";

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
