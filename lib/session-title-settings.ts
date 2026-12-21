import { getPiDeskConfigPath, readPiDeskSettings, updatePiDeskSettings } from "./artifact-settings";

/**
 * Whether a session is named automatically after its first completed turn.
 * Off by default: the title is one extra request to the session's own model,
 * which costs money on paid providers, so the user opts in.
 */
export function isAutoTitleEnabled(settingsPath = getPiDeskConfigPath()): boolean {
  try {
    return readPiDeskSettings(settingsPath).autoTitle === true;
  } catch {
    return false;
  }
}

export function writeAutoTitleEnabled(enabled: boolean, settingsPath = getPiDeskConfigPath()): boolean {
  updatePiDeskSettings({ autoTitle: enabled }, settingsPath);
  return isAutoTitleEnabled(settingsPath);
}
