import { getPiDeskConfigPath, readPiDeskConfigSync, updatePiDeskConfigSync } from "./pi-desk-config/store.ts";

export { getPiDeskConfigPath };

type StoredSettings = Record<string, unknown>;

/** Read the Pi-desk-owned preferences used by the former Pi Web feature modules. */
export function readPiDeskSettings(settingsPath = getPiDeskConfigPath()): StoredSettings {
  const config = readPiDeskConfigSync(settingsPath);
  return {
    ...(config.artifacts?.promptEnabled !== undefined ? { artifactsPrompt: config.artifacts.promptEnabled } : {}),
    ...(config.chat?.chats ? { chats: config.chat.chats } : {}),
    ...(config.appearance?.fonts ? { fonts: config.appearance.fonts } : {}),
    ...(config.notifications?.ntfy ? { ntfy: config.notifications.ntfy } : {}),
    ...(config.sessions?.autoTitle !== undefined ? { autoTitle: config.sessions.autoTitle } : {}),
    ...(config.terminal?.shell !== undefined ? { terminalShell: config.terminal.shell } : {}),
  };
}

/** Update the canonical Pi-desk file, mapping domain settings to their owning sections. */
export function updatePiDeskSettings(patch: StoredSettings, settingsPath = getPiDeskConfigPath()): void {
  updatePiDeskConfigSync((config) => {
    for (const [key, value] of Object.entries(patch)) {
      switch (key) {
        case "artifactsPrompt":
          config.artifacts = { ...config.artifacts, promptEnabled: value as boolean };
          break;
        case "chats":
          config.chat = { ...config.chat, chats: value as Record<string, unknown> };
          break;
        case "fonts":
          config.appearance = { ...config.appearance, fonts: value as Record<string, unknown> };
          break;
        case "ntfy":
          config.notifications = { ...config.notifications, ntfy: value as Record<string, unknown> };
          break;
        case "autoTitle":
          config.sessions = { ...config.sessions, autoTitle: value as boolean };
          break;
        case "terminalShell":
          config.terminal = { ...config.terminal, shell: value as string };
          break;
        default:
          throw new Error(`Unknown Pi-desk settings key: ${key}`);
      }
    }
  }, settingsPath);
}

/** Artifact prompts are enabled by default; only an explicit false disables them. */
export function isArtifactsPromptEnabled(settingsPath = getPiDeskConfigPath()): boolean {
  try { return readPiDeskSettings(settingsPath).artifactsPrompt !== false; }
  catch { return true; }
}

export function writeArtifactsPromptEnabled(enabled: boolean, settingsPath = getPiDeskConfigPath()): boolean {
  updatePiDeskSettings({ artifactsPrompt: enabled }, settingsPath);
  return isArtifactsPromptEnabled(settingsPath);
}
