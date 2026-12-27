import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, resolve } from "node:path";

export const CONTEXT_MODE_PACKAGE_NAME = "pi-context-mode";

interface ContextModeManifest {
  name?: string;
  pi?: { extensions?: unknown[] };
}

export interface ContextModeExtensionSource {
  entryPath: string;
  packageRoot: string;
}

/** Resolve only the Pi Desk-shipped package; never select a user-installed copy. */
export function resolveContextModeExtension(): ContextModeExtensionSource | null {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (!Number.isFinite(major) || major < 24 || (major === 24 && minor < 15)) {
    console.warn(`pi-desk: Context Mode requires Node.js >=24.15.0; current runtime is ${process.versions.node}. The managed extension was not loaded.`);
    return null;
  }
  try {
    const require = createRequire(resolve(process.cwd(), "package.json"));
    const manifestPath = require.resolve(`${CONTEXT_MODE_PACKAGE_NAME}/package.json`);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as ContextModeManifest;
    const packageRoot = realpathSync(dirname(manifestPath));
    const entries = Array.isArray(manifest.pi?.extensions) ? manifest.pi.extensions : [];
    const candidates = entries.flatMap((entry) => {
      if (typeof entry === "string" && entry.length > 0) return [entry];
      if (entry && typeof entry === "object" && typeof (entry as { path?: unknown }).path === "string") {
        return [(entry as { path: string }).path];
      }
      return [];
    });
    const relativeEntry = candidates.find((candidate) => candidate.includes("context-mode"))
      ?? candidates[0];
    if (!relativeEntry) return null;
    const candidate = isAbsolute(relativeEntry) ? relativeEntry : resolve(packageRoot, relativeEntry);
    if (!existsSync(candidate)) return null;
    const entryPath = realpathSync(candidate);
    return { entryPath, packageRoot };
  } catch {
    return null;
  }
}
