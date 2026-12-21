import { CONFIGURED_TOOL_PRESET, isToolPreset, type ToolPreset } from "./tool-presets";
import { getBrowserStorage } from "./browser-storage";
import { APP_PREF_KEYS, getPref, setPref } from "./app-prefs.ts";

const STORAGE_KEY = APP_PREF_KEYS.toolPreset;

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * Only an explicit pick from the tool dropdown is ever stored, so a missing value
 * means "never chose". Those users fall back to the configured preset rather than
 * silently pinning pi-web's four built-ins over settings.json defaultTools (#700).
 */
export function getPreferredToolPreset(
  storage: StorageLike | null | undefined = undefined,
): ToolPreset {
  try {
    const value = storage === undefined ? getPref(STORAGE_KEY) : storage?.getItem(STORAGE_KEY) ?? null;
    return isToolPreset(value) ? value : CONFIGURED_TOOL_PRESET;
  } catch {
    return CONFIGURED_TOOL_PRESET;
  }
}

export function setPreferredToolPreset(
  preset: ToolPreset,
  storage: StorageLike | null | undefined = undefined,
): void {
  try {
    if (storage === undefined) setPref(STORAGE_KEY, preset);
    else storage?.setItem(STORAGE_KEY, preset);
  } catch {
    // Browser storage is best-effort.
  }
}
