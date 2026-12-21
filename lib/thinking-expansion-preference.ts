import { APP_PREF_KEYS, getPref, setPref } from "./app-prefs.ts";

const STORAGE_KEY = APP_PREF_KEYS.thinkingExpanded;

// Broadcast so already-mounted ThinkingBlock instances update when the
// preference changes in the settings panel.
export const THINKING_EXPANDED_EVENT = "pi-thinking-expanded-changed";

export function isThinkingExpandedByDefault(): boolean {
  return getPref(STORAGE_KEY) === "true";
}

export function setThinkingExpandedByDefault(expanded: boolean): void {
  setPref(STORAGE_KEY, String(expanded));
  if (typeof window !== "undefined") window.dispatchEvent(new Event(THINKING_EXPANDED_EVENT));
}
