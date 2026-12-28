/**
 * Resolve the Background Tasks package entrypoint for the generic plugin loader.
 * Runtime ownership, tool registration, and host/worker dispatch are handled by
 * the same dual-instance pipeline as every other plugin.
 */

import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

export const BACKGROUND_TASKS_PACKAGE_NAME = "pi-background-tasks";
export const BACKGROUND_TASKS_ENTRY_RELATIVE_PATH = "dist/extensions/background-tasks.js";
/** A checkout to load instead of the installed package, for developing against an unreleased version. */
export function backgroundTasksOverridePath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = (env.PI_WEB_BACKGROUND_TASKS_PATH ?? "").trim();
  return value.length > 0 ? resolve(value) : undefined;
}

interface PackageManifest {
  pi?: { extensions?: unknown };
}

/** How long a cwd's resolved entrypoint is reused, so a plugin installed while the app runs appears. */
export const BACKGROUND_TASKS_ENTRY_TTL_MS = 30_000;
const entryPathCache = new Map<string, { at: number; entryPath: string | null }>();

/** Drop the per-cwd resolution (a plugin was installed, removed, or a test needs a clean slate). */
export function invalidateBackgroundTasksEntryCache(cwd?: string): void {
  if (cwd === undefined) entryPathCache.clear();
  else entryPathCache.delete(cwd);
}

/**
 * Resolve only the Pi Desk-shipped package. The compatibility source parameter remains a
 * narrow test seam; user/project package discovery is intentionally not consulted.
 */
export function resolveBackgroundTasksEntryForCwd(
  cwd: string,
  source: { resolveShippedPackage?: () => string | null } = {},
): string | null {
  const cached = entryPathCache.get(cwd);
  if (cached && Date.now() - cached.at < BACKGROUND_TASKS_ENTRY_TTL_MS) return cached.entryPath;
  const shipped = (source.resolveShippedPackage ?? resolveInstalledBackgroundTasksEntry)();
  const entryPath = shipped && existsSync(shipped) ? shipped : null;
  entryPathCache.set(cwd, { at: Date.now(), entryPath });
  return entryPath;
}

/** The path of the installed package's host entrypoint, from its own manifest. */
export function resolveInstalledBackgroundTasksEntry(packageName = BACKGROUND_TASKS_PACKAGE_NAME): string | null {
  try {
    const require = createRequire(join(process.cwd(), "package.json"));
    const manifestPath = require.resolve(`${packageName}/package.json`);
    const manifest = JSON.parse(require("node:fs").readFileSync(manifestPath, "utf8")) as PackageManifest;
    const declared = Array.isArray(manifest.pi?.extensions) ? (manifest.pi.extensions as unknown[]) : [];
    // Prefer the manifest's own ordering; fall back to the documented path when the
    // manifest lists nothing (an older package layout).
    const entries = declared.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
    const candidate = entries.find((entry) => entry.includes("background-tasks"))
      ?? entries[entries.length - 1]
      ?? BACKGROUND_TASKS_ENTRY_RELATIVE_PATH;
    const entry = resolve(dirname(manifestPath), candidate.replace(/^\.\//, ""));
    return existsSync(entry) ? entry : null;
  } catch {
    return null;
  }
}

export interface BackgroundTasksExtensionSource {
  /** The absolute entrypoint the loader should load, or null when there is nothing to load. */
  entryPath: string | null;
  /** Why there is nothing, for the panel's "unavailable" state and the docs. */
  reason: "disabled" | "not-installed" | null;
}

export function resolveBackgroundTasksExtension(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
  source: Parameters<typeof resolveBackgroundTasksEntryForCwd>[1] = {},
): BackgroundTasksExtensionSource {
  // The development switch points at a working copy of the extension; with no
  // runtime sandbox to protect, the env override is the documented dev path.
  const override = backgroundTasksOverridePath(env);
  if (override) return existsSync(override) ? { entryPath: override, reason: null } : { entryPath: null, reason: "not-installed" };
  const installed = resolveBackgroundTasksEntryForCwd(cwd, source);
  return installed ? { entryPath: installed, reason: null } : { entryPath: null, reason: "not-installed" };
}
