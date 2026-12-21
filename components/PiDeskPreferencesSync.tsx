"use client";

import { useEffect } from "react";
import { applyPersistedAppPreferences, PERSISTED_APP_PREF_KEYS } from "@/lib/app-prefs";

export function PiDeskPreferencesSync() {
  useEffect(() => {
    let active = true;
    void fetch("/api/pi-desk-config/preferences", { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error("Could not load Pi-desk preferences");
        const payload: unknown = await response.json();
        const server = payload && typeof payload === "object" && "preferences" in payload
          ? (payload as { preferences?: Record<string, unknown> }).preferences ?? {}
          : {};
        if (!active) return;
        if (Object.keys(server).length > 0) {
          applyPersistedAppPreferences(server);
          return;
        }
        // First-run migration: preserve the durable values already held by this browser.
        const legacy: Record<string, string> = {};
        for (const key of PERSISTED_APP_PREF_KEYS) {
          try {
            const value = window.localStorage.getItem(key);
            if (value !== null) legacy[key] = value;
          } catch {}
        }
        if (Object.keys(legacy).length > 0) {
          await fetch("/api/pi-desk-config/preferences", {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ preferences: legacy }),
          });
        }
      })
      .catch(() => {
        // The browser cache remains available offline or when the server is restarting.
      });
    return () => { active = false; };
  }, []);
  return null;
}
