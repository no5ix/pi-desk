import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DefaultPackageManager, type SettingsManager } from "@earendil-works/pi-coding-agent";

/** Refuse extension code that shares a process with brokered provider credentials. */
function directoryContainsExtensionCode(directory: string): boolean {
  if (!existsSync(directory)) return false;
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    throw new Error("Strict sandbox cannot verify extension directory: " + directory);
  }
  return entries.some((entry) => {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) return true;
    if (entry.isFile()) return /\.(?:c|m)?(?:js|ts)$/i.test(entry.name);
    return entry.isDirectory() && directoryContainsExtensionCode(path);
  });
}

export function assertStrictExtensionTrust(
  cwd: string,
  agentDir: string,
  settingsManager: SettingsManager,
  trustedExtensions: readonly string[] = [],
): void {
  const configured = new DefaultPackageManager({ cwd, agentDir, settingsManager }).listConfiguredPackages();
  const trustedSources = new Set(trustedExtensions.map((source) => source.trim()).filter(Boolean));
  const untrusted = configured.flatMap((pkg) => {
    if (!pkg.installedPath || pkg.filtered) return [];
    let manifest: { pi?: { extensions?: unknown } };
    try {
      manifest = JSON.parse(readFileSync(join(pkg.installedPath, "package.json"), "utf8"));
    } catch {
      throw new Error("Strict sandbox cannot verify configured package: " + pkg.source);
    }
    return Array.isArray(manifest.pi?.extensions) && manifest.pi.extensions.length > 0
      && !trustedSources.has(pkg.source)
      ? [pkg.source]
      : [];
  });
  const projectSettings = settingsManager.getProjectSettings();
  if (Array.isArray(projectSettings.extensions) && projectSettings.extensions.length > 0) {
    untrusted.push("project extensions setting");
  }
  if (directoryContainsExtensionCode(join(agentDir, "extensions"))) untrusted.push("global extensions directory");
  if (directoryContainsExtensionCode(join(cwd, ".pi", "extensions"))) untrusted.push("project .pi/extensions directory");
  if (untrusted.length > 0) {
    throw new Error(
      "Strict sandbox blocks third-party in-process Pi extensions because they share memory with provider credentials. "
      + "Trust the exact package source in Permissions, remove or disable it, or turn off the strict sandbox: "
      + untrusted.join(", "),
    );
  }
}
