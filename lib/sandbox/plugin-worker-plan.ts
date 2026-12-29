import { DefaultPackageManager, type SettingsManager } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { logicalPluginExtensionIdentity } from "./plugin-identity.ts";

type JsonObject = Record<string, unknown>;

function objectOf(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
}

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

function defaultAppRoot(): string {
  // Do not derive this from import.meta.url: Next/Turbopack interprets the URL
  // constructor as a module dependency and tries to resolve "../../" as a module.
  // The server/runtime is launched with the pi-web checkout as its working directory.
  return process.cwd();
}

function dependencyPackageJson(appRoot: string, name: string, spec: string): string | undefined {
  if (spec.startsWith("file:")) {
    return join(resolve(appRoot, spec.slice(5)), "package.json");
  }
  // Resolve like Node's node_modules lookup without createRequire, which also
  // avoids bundler-specific parser exceptions in the discovery module.
  let directory = appRoot;
  while (true) {
    const candidate = join(directory, "node_modules", name, "package.json");
    if (existsSync(candidate)) return candidate;
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return join(appRoot, "node_modules", name, "package.json");
}

/** Feed app-bundled Pi packages into the SDK's ordinary package resolver. */
function bundledPackageDiscovery(appRoot: string): { roots: string[]; entryPaths: string[]; packageRoots: string[] } {
  const appManifestPath = join(appRoot, "package.json");
  if (!existsSync(appManifestPath)) return { roots: [], entryPaths: [], packageRoots: [] };
  let appManifest: JsonObject;
  try {
    appManifest = objectOf(JSON.parse(readFileSync(appManifestPath, "utf8")));
  } catch {
    return { roots: [], entryPaths: [], packageRoots: [] };
  }
  const dependencies = { ...objectOf(appManifest.dependencies), ...objectOf(appManifest.optionalDependencies) };
  const roots = new Set<string>();
  const packageRoots = new Set<string>();
  const entryPaths = new Set<string>();
  for (const [name, spec] of Object.entries(dependencies)) {
    if (typeof spec !== "string") continue;
    const packageJsonPath = dependencyPackageJson(appRoot, name, spec);
    if (!packageJsonPath || !existsSync(packageJsonPath)) continue;
    let packageManifest: JsonObject;
    try {
      packageManifest = objectOf(JSON.parse(readFileSync(packageJsonPath, "utf8")));
    } catch {
      continue;
    }
    const packageRoot = dirname(packageJsonPath);
    const pi = objectOf(packageManifest.pi);
    const entries: unknown[] = Array.isArray(pi.extensions)
      ? pi.extensions
      : Array.isArray(packageManifest.extensions) ? packageManifest.extensions : [];
    if (entries.length === 0) continue;
    packageRoots.add(packageRoot);
    let allEntriesConcrete = entries.length > 0;
    for (const entry of entries) {
      const entryRecord = objectOf(entry);
      const entryPath = typeof entry === "string" ? entry : typeof entryRecord.path === "string" ? entryRecord.path : undefined;
      if (!entryPath) {
        allEntriesConcrete = false;
        continue;
      }
      const resolved = resolve(packageRoot, entryPath);
      if (existsSync(resolved) && statSync(resolved).isFile()) entryPaths.add(resolved);
      else allEntriesConcrete = false;
    }
    if (!allEntriesConcrete) roots.add(packageRoot);
  }
  return { roots: [...roots], entryPaths: [...entryPaths], packageRoots: [...packageRoots] };
}

function withBundledPackageSources(settingsManager: SettingsManager, roots: string[], entryPaths: string[]): SettingsManager {
  if (roots.length === 0 && entryPaths.length === 0) return settingsManager;
  const facade = Object.create(settingsManager);
  const withEntryPaths = (current: JsonObject, patterns?: unknown[]) => ({
    ...current,
    extensions: [...(patterns ?? (Array.isArray(current.extensions) ? current.extensions : [])), ...entryPaths],
  });
  facade.getGlobalSettings = () => {
    const current = objectOf(settingsManager.getGlobalSettings());
    const packages = Array.isArray(current.packages) ? current.packages : [];
    const configured = new Set(packages.map((entry) =>
      typeof entry === "string" ? entry : entry?.source));
    return withEntryPaths({
      ...current,
      packages: [...packages, ...roots.filter((root) => !configured.has(root))],
    });
  };
  facade.getProjectSettings = () => {
    const current = objectOf(settingsManager.getProjectSettings());
    const global = objectOf(settingsManager.getGlobalSettings());
    const globalPatterns = Array.isArray(global.extensions) ? global.extensions : [];
    const projectPatterns = Array.isArray(current.extensions) ? current.extensions : [];
    return withEntryPaths(current, [...globalPatterns, ...projectPatterns]);
  };
  facade.isProjectTrusted = () => settingsManager.isProjectTrusted();
  return facade;
}

/**
 * Resolve enabled extensions once and load each extension in both execution
 * environments. Discovery is data-only: only paths resolved by the SDK package
 * manager are passed to either loader.
 */
export async function resolveSessionPluginExtensionPaths(
  cwd: string,
  agentDir: string,
  settingsManager: SettingsManager,
  appRoot: string = defaultAppRoot(),
): Promise<SessionPluginExtensionPlan> {
  const bundled = bundledPackageDiscovery(appRoot);
  const manager = new DefaultPackageManager({
    cwd,
    agentDir,
    settingsManager: withBundledPackageSources(settingsManager, bundled.roots, bundled.entryPaths),
  });
  const resolved = await manager.resolve(async () => "skip");
  const extensions = Array.isArray(resolved?.extensions) ? resolved.extensions : [];
  const bundledRootSet = new Set(bundled.packageRoots.map((root) => {
    try { return realpathSync(root); } catch { return resolve(root); }
  }));
  const discovered = extensions.filter((entry) => {
    if (entry?.enabled !== true || typeof entry.path !== "string" || !isAbsolute(entry.path)) return false;
    try {
      // Some SDK versions turn an object-form package manifest into the package
      // directory. The concrete manifest entries above are the loadable files.
      if (statSync(entry.path).isDirectory()
        && bundledRootSet.has(realpathSync(entry.path))) return false;
    } catch {
      // The loader will report a missing/invalid entry with its normal diagnostic.
    }
    return true;
  });
  // A vendored package and an installed copy can describe the same upstream
  // extension under different npm package names. Load only the first enabled
  // entry for each logical extension in both runtimes; keep unrelated extensions
  // (including multiple entrypoints from one package) independent.
  const seenIdentities = new Set<string>();
  const enabled = discovered.filter((entry) => {
    const identity = logicalPluginExtensionIdentity(entry.path as string);
    if (!identity) return true;
    if (seenIdentities.has(identity)) return false;
    seenIdentities.add(identity);
    return true;
  });

  const paths = [...new Set(enabled.map((entry) => entry.path as string))];
  const roots: string[] = [...bundled.packageRoots];
  const sources: SessionPluginExtensionPlan["sandboxedSources"] = [];
  for (const entry of enabled) {
    const path = entry.path as string;
    const metadata = entry.metadata ?? {};
    const baseDir = typeof metadata.packageRoot === "string" && isAbsolute(metadata.packageRoot)
      ? metadata.packageRoot
      : typeof metadata.baseDir === "string" && isAbsolute(metadata.baseDir)
        ? metadata.baseDir
        : dirname(path);
    roots.push(baseDir);
    sources.push({
      path,
      ...(typeof metadata.source === "string" ? { source: metadata.source } : {}),
      ...(typeof metadata.origin === "string" ? { origin: metadata.origin } : {}),
      ...(typeof metadata.scope === "string" ? { scope: metadata.scope } : {}),
    });
  }

  return {
    sandboxedPaths: paths,
    sandboxedRoots: [...new Set(roots)],
    sandboxedSources: [...new Map(sources.map((item) => [item.path, item])).values()],
    unsandboxedPaths: paths,
  };
}
