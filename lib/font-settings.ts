import { getPiDeskConfigPath, readPiDeskSettings, updatePiDeskSettings } from "./artifact-settings";
import { isFontPreferences, type FontPreferences } from "./font-preferences";

export function readFontPreferences(path = getPiDeskConfigPath()): FontPreferences | null {
  const fonts = readPiDeskSettings(path).fonts;
  return isFontPreferences(fonts) ? { ui: fonts.ui, mono: fonts.mono } : null;
}

export function writeFontPreferences(fonts: FontPreferences, path = getPiDeskConfigPath()): void {
  updatePiDeskSettings({ fonts: { ui: fonts.ui, mono: fonts.mono } }, path);
}
