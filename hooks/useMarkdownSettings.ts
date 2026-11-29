"use client";

import { useEffect, useState } from "react";
import {
  loadMarkdownSettings,
  MARKDOWN_SETTINGS_CHANGED,
  type MarkdownEditingSettings,
} from "@/lib/editor/markdown/config";
import { APP_PREF_KEYS } from "@/lib/app-prefs";

/**
 * The Markdown editing settings, live.
 *
 * The switches are read by more than one place (the toolbar, the editor's command
 * registration), and a keybinding set cannot be re-read on the next keystroke:
 * a change has to take the keys off and put them back. Both the local write
 * (this tab's Settings panel) and the `storage` event (another tab) are listened
 * to, so a switch flipped anywhere is applied everywhere.
 */
export function useMarkdownSettings(): MarkdownEditingSettings {
  const [settings, setSettings] = useState<MarkdownEditingSettings>(() => loadMarkdownSettings());
  useEffect(() => {
    const refresh = () => setSettings(loadMarkdownSettings());
    window.addEventListener(MARKDOWN_SETTINGS_CHANGED, refresh);
    const onStorage = (event: StorageEvent) => {
      if (event.key === APP_PREF_KEYS.markdownEditing) refresh();
    };
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(MARKDOWN_SETTINGS_CHANGED, refresh);
      window.removeEventListener("storage", onStorage);
    };
  }, []);
  return settings;
}
