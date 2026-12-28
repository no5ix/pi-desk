import { DefaultPackageManager } from "@earendil-works/pi-coding-agent";
import { dirname, isAbsolute } from "node:path";
import { readPiDeskConfigSync } from "../pi-desk-config/store";
import { isPluginSandboxed, packagePluginSandboxKey, standaloneExtensionSandboxKey, PLUGIN_SANDBOX_SETTINGS_ENABLED } from "../plugin-sandbox-settings";

/**
 * Resolve extension entry points without importing their JavaScript. The SDK's
 * package resolver provides the same provenance and enable/disable decisions
 * used by ResourceLoader. The shared feature gate decides whether any resolved
 * extension is classified for the Seatbelt worker or loaded in the runtime.
 */
export async function resolveSessionPluginExtensionPaths(cwd: string, agentDir: string, settingsManager: any): Promise<{
  sandboxedPaths: string[];
  sandboxedRoots: string[];
  sandboxedSources: Array<{ path: string; source?: string; origin?: string; scope?: string }>;
  unsandboxedPaths: string[];
}> {
  const manager = new DefaultPackageManager({ cwd, agentDir, settingsManager });
  const resolved = await manager.resolve(async () => "skip");
  const extensions = Array.isArray(resolved?.extensions) ? resolved.extensions : [];

  // Fast path for the current runtime-only mode: do not construct preference
  // keys or allocate worker metadata when no third-party extension can enter
  // the per-session plugin worker.
  if (!PLUGIN_SANDBOX_SETTINGS_ENABLED) {
    return {
      sandboxedPaths: [],
      sandboxedRoots: [],
      sandboxedSources: [],
      unsandboxedPaths: [...new Set(
        extensions
          .filter((entry) => entry?.enabled === true && typeof entry.path === "string")
          .map((entry) => entry.path),
      )],
    };
  }

  const config = readPiDeskConfigSync();
  const sandboxedPaths: string[] = [];
  const sandboxedRoots: string[] = [];
  const sandboxedSources: Array<{ path: string; source?: string; origin?: string; scope?: string }> = [];
  const unsandboxedPaths: string[] = [];
  for (const entry of extensions) {
    if (entry?.enabled !== true || typeof entry.path !== "string") continue;
    const scope = entry.metadata?.scope === "project" ? "project" : "global";
    const key = entry.metadata?.origin === "package"
      ? packagePluginSandboxKey(scope, String(entry.metadata?.source ?? ""))
      : standaloneExtensionSandboxKey(scope, entry.path);
    if (isPluginSandboxed(config, key)) {
      sandboxedPaths.push(entry.path);
      sandboxedSources.push({
        path: entry.path,
        ...(typeof entry.metadata?.source === "string" ? { source: entry.metadata.source } : {}),
        ...(typeof entry.metadata?.origin === "string" ? { origin: entry.metadata.origin } : {}),
        ...(typeof entry.metadata?.scope === "string" ? { scope: entry.metadata.scope } : {}),
      });
      const baseDir = typeof entry.metadata?.baseDir === "string" && isAbsolute(entry.metadata.baseDir)
        ? entry.metadata.baseDir
        : dirname(entry.path);
      sandboxedRoots.push(baseDir);
    } else {
      unsandboxedPaths.push(entry.path);
    }
  }
  const uniqueSandboxedPaths = [...new Set(sandboxedPaths)];
  const sandboxedPathSet = new Set(uniqueSandboxedPaths);
  return {
    sandboxedPaths: uniqueSandboxedPaths,
    sandboxedRoots: [...new Set(sandboxedRoots)],
    sandboxedSources: [...new Map(sandboxedSources.map((item) => [item.path, item])).values()],
    // If one physical entry is configured in more than one scope, the more
    // restrictive sandboxed classification wins; never load it in both hosts.
    unsandboxedPaths: [...new Set(unsandboxedPaths)].filter((path) => !sandboxedPathSet.has(path)),
  };
}
