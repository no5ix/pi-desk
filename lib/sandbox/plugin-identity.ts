import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";

function canonicalPath(value: string): string {
  try {
    return realpathSync(value);
  } catch {
    return resolve(value);
  }
}

function normalizedRepository(value: unknown): string | undefined {
  const raw = typeof value === "string"
    ? value
    : value && typeof value === "object" && typeof (value as { url?: unknown }).url === "string"
      ? (value as { url: string }).url
      : undefined;
  if (!raw) return undefined;
  return raw.trim()
    .replace(/^git\\+/i, "")
    .replace(/^git@([^:]+):/i, "https://$1/")
    .replace(/^ssh:\\/\\//i, "https://")
    .replace(/\\.git$/i, "")
    .replace(/\\/$/, "")
    .toLowerCase();
}

/**
 * Stable identity for one logical Pi extension across vendored and installed
 * copies. The declared extension name distinguishes multiple extensions from
 * the same upstream repository; package name + relative path is the fallback
 * for packages without repository metadata.
 */
export function logicalPluginExtensionIdentity(extensionPath: string): string | undefined {
  let directory = dirname(extensionPath);
  while (true) {
    const packageJson = resolve(directory, "package.json");
    if (existsSync(packageJson)) {
      try {
        const metadata = JSON.parse(readFileSync(packageJson, "utf8"));
        if (typeof metadata.name === "string" && metadata.name.length > 0) {
          const entryPoint = relative(directory, extensionPath).replaceAll(String.fromCharCode(92), "/");
          const repository = normalizedRepository(metadata.repository);
          const pi = metadata.pi && typeof metadata.pi === "object" ? metadata.pi : {};
          const entries = Array.isArray(pi.extensions)
            ? pi.extensions
            : Array.isArray(metadata.extensions) ? metadata.extensions : [];
          const declaredEntry = entries.find((entry: unknown) => {
            const entryPath = typeof entry === "string"
              ? entry
              : entry && typeof entry === "object" && typeof (entry as { path?: unknown }).path === "string"
                ? (entry as { path: string }).path
                : undefined;
            return entryPath !== undefined
              && canonicalPath(resolve(directory, entryPath)) === canonicalPath(extensionPath);
          });
          const declaredName = declaredEntry && typeof declaredEntry === "object"
            && typeof (declaredEntry as { name?: unknown }).name === "string"
            ? (declaredEntry as { name: string }).name
            : entries.length === 1
              ? metadata.name
              : `${metadata.name}:${entryPoint}`;
          if (repository) return `repository:${repository}#extension:${declaredName}`;
          return `${metadata.name}:${entryPoint}`;
        }
      } catch {
        // Ignore malformed package metadata and continue looking upward.
      }
    }
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}
