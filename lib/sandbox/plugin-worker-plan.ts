import { DefaultPackageManager } from "@earendil-works/pi-coding-agent";
import { dirname, isAbsolute } from "node:path";

export interface SessionPluginExtensionPlan {
  /** Extension entry points loaded inside this session's strict plugin worker. */
  sandboxedPaths: string[];
  /** Approved package roots needed by the plugin worker. */
  sandboxedRoots: string[];
  /** Provenance retained for diagnostics and worker registration metadata. */
  sandboxedSources: Array<{ path: string; source?: string; origin?: string; scope?: string }>;
  /** The same enabled extension entry points loaded in the parent runtime. */
  unsandboxedPaths: string[];
}

/**
 * Resolve enabled extensions once and load each extension in both execution
 * environments. The parent instance owns host-side execution; the session
 * worker instance owns session-side execution. Tool names remain identical:
 * the worker proxy provides the direct session tool, while run_unsandboxed
 * invokes the matching parent-runtime tool from the host registry.
 *
 * Do not consult the legacy per-plugin sandbox preference here. In the
 * dual-instance architecture the session copy is always inside the strict
 * per-session plugin worker, while the host copy is deliberately loaded in
 * the runtime. A plugin is never imported into the worker by discovery: only
 * the paths resolved by DefaultPackageManager are passed to the worker.
 */
export async function resolveSessionPluginExtensionPaths(
  cwd: string,
  agentDir: string,
  settingsManager: any,
): Promise<SessionPluginExtensionPlan> {
  const manager = new DefaultPackageManager({ cwd, agentDir, settingsManager });
  const resolved = await manager.resolve(async () => "skip");
  const extensions = Array.isArray(resolved?.extensions) ? resolved.extensions : [];
  const enabled = extensions.filter((entry) =>
    entry?.enabled === true && typeof entry.path === "string" && entry.path.length > 0,
  );

  const paths = [...new Set(enabled.map((entry) => entry.path as string))];
  const roots: string[] = [];
  const sources: SessionPluginExtensionPlan["sandboxedSources"] = [];
  for (const entry of enabled) {
    const path = entry.path as string;
    const baseDir = typeof entry.metadata?.baseDir === "string" && isAbsolute(entry.metadata.baseDir)
      ? entry.metadata.baseDir
      : dirname(path);
    roots.push(baseDir);
    sources.push({
      path,
      ...(typeof entry.metadata?.source === "string" ? { source: entry.metadata.source } : {}),
      ...(typeof entry.metadata?.origin === "string" ? { origin: entry.metadata.origin } : {}),
      ...(typeof entry.metadata?.scope === "string" ? { scope: entry.metadata.scope } : {}),
    });
  }

  return {
    sandboxedPaths: paths,
    sandboxedRoots: [...new Set(roots)],
    sandboxedSources: [...new Map(sources.map((item) => [item.path, item])).values()],
    unsandboxedPaths: paths,
  };
}
