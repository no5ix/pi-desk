/** Per-session plugin execution plan computed from Pi settings + pi-desk-conf. */
import { getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import { readPiDeskConfigSync } from "./pi-desk-config/store.ts";
import {
  buildPluginExecutionPlan,
  readSandboxedMap,
  scanAutoDiscoveredExtensions,
} from "./plugin-sandbox.mjs";
import { getProjectTrustStatus } from "./project-trust.ts";

export interface PluginPlanEntry { identity: string; kind: string; scope: string; source?: string; entry?: unknown; path?: string; relativePath?: string; }
export interface PluginPlan { runtime: PluginPlanEntry[]; sandboxed: PluginPlanEntry[]; disabled: PluginPlanEntry[]; autoDiscovered: PluginPlanEntry[]; }

export interface PluginExecutionPlanResult {
  plan: PluginPlan;
  sandboxedIds: string[];
  autoDiscovered: PluginPlanEntry[];
  projectTrusted: boolean;
}

export function computePluginExecutionPlan(cwd: string, agentDir = getAgentDir()): PluginExecutionPlanResult {
  const projectTrusted = getProjectTrustStatus(cwd, agentDir).trusted;
  const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted });
  const global = settingsManager.getGlobalSettings();
  const project = projectTrusted ? settingsManager.getProjectSettings() : {};
  const autoDiscovered = scanAutoDiscoveredExtensions({ agentDir, cwd, projectTrusted } as never) as unknown as PluginPlanEntry[];
  const plan = buildPluginExecutionPlan({
    packages: { global: (global as { packages?: unknown[] }).packages ?? [], project: (project as { packages?: unknown[] }).packages ?? [] },
    extensions: { global: (global as { extensions?: string[] }).extensions ?? [], project: (project as { extensions?: string[] }).extensions ?? [] },
    agentDir, cwd, autoDiscovered, sandboxedMap: readSandboxedMap(readPiDeskConfigSync()),
  }) as unknown as PluginPlan;
  return { plan, sandboxedIds: plan.sandboxed.map((entry) => entry.identity), autoDiscovered, projectTrusted };
}
