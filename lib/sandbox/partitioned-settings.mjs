/**
 * A SettingsManager view that pre-filters package/extension lists before the
 * SDK's DefaultResourceLoader discovers extension paths.
 *
 * Why this seam: extension factories run during loadExtensionsCached, and
 * extensionsOverride runs after loading, so filtering there is too late for
 * isolation. PackageManager.resolve() reads packages/extensions only through
 * getGlobalSettings()/getProjectSettings(), while SettingsManager writes go
 * through the storage backend directly. Overriding the two getters therefore
 * partitions loading without ever mutating settings.json.
 */
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { filterSettingsForPartition } from "../plugin-sandbox.mjs";
import { join } from "node:path";

export class PartitionedSettingsManager extends SettingsManager {
  getGlobalSettings() {
    return filterSettingsForPartition(super.getGlobalSettings(), {
      mode: this.partition.mode, scope: "global", baseDir: this.partition.agentDir,
      sandboxedIds: this.partition.sandboxedIds, autoDiscovered: this.partition.autoDiscovered,
    });
  }
  getProjectSettings() {
    return filterSettingsForPartition(super.getProjectSettings(), {
      mode: this.partition.mode, scope: "project", baseDir: join(this.partition.cwd, ".pi"),
      sandboxedIds: this.partition.sandboxedIds, autoDiscovered: this.partition.autoDiscovered,
    });
  }
}

export function createPartitionedSettingsManager({ cwd, agentDir, mode, sandboxedIds, autoDiscovered, projectTrusted }) {
  const manager = SettingsManager.create(cwd, agentDir, { projectTrusted });
  Object.setPrototypeOf(manager, PartitionedSettingsManager.prototype);
  manager.partition = { mode, cwd, agentDir, sandboxedIds, autoDiscovered: autoDiscovered ?? [] };
  return manager;
}
