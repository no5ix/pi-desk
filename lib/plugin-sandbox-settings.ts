import type { PiDeskConfig } from "./pi-desk-config/store";

export const PLUGIN_SANDBOX_SETTINGS_ENABLED = false;

export type PluginSandboxScope = "global" | "project";
export type PluginSandboxKind = "package" | "extension";

export function pluginSandboxConfigKey(kind: PluginSandboxKind, scope: PluginSandboxScope, identity: string): string {
  return JSON.stringify([kind, scope, identity]);
}

export function packagePluginSandboxKey(scope: PluginSandboxScope, source: string): string {
  return pluginSandboxConfigKey("package", scope, source);
}

export function standaloneExtensionSandboxKey(scope: PluginSandboxScope, path: string): string {
  return pluginSandboxConfigKey("extension", scope, path);
}

/** Third-party extensions use the legacy worker sandbox only when its feature gate is enabled. */
export function isPluginSandboxed(config: PiDeskConfig | undefined, key: string): boolean {
  // Keep the per-plugin worker sandbox implementation and persisted preferences,
  // but route all plugins through the runtime while this legacy setting is gated off.
  if (!PLUGIN_SANDBOX_SETTINGS_ENABLED) return false;
  return config?.plugins?.sandboxed?.[key] !== false;
}

export function setPluginSandboxed(config: PiDeskConfig, key: string, sandboxed: boolean): void {
  config.plugins = {
    ...config.plugins,
    sandboxed: {
      ...config.plugins?.sandboxed,
      [key]: sandboxed,
    },
  };
}
