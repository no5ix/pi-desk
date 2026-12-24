"use client";

import { useEffect, useState } from "react";
import { useI18n } from "@/hooks/useI18n";

/**
 * Icon-only Log out button for the sidebar header, next to Settings.
 * Rendered only when password authentication is enabled (the same gate the
 * Settings panel used); the icon matches the sidebar chrome buttons' size.
 */
export function WebAuthLogoutButton() {
  const { t } = useI18n();
  const [webAuthEnabled, setWebAuthEnabled] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [logoutFailed, setLogoutFailed] = useState(false);

  useEffect(() => {
    void fetch("/api/web-auth")
      .then((response) => response.ok ? response.json() : null)
      .then((data: { enabled?: boolean } | null) => setWebAuthEnabled(data?.enabled === true))
      .catch(() => {});
  }, []);

  if (!webAuthEnabled) return null;

  const logOut = async () => {
    setLoggingOut(true);
    setLogoutFailed(false);
    try {
      const response = await fetch("/api/web-auth", { method: "DELETE" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      window.location.replace("/login");
    } catch {
      setLogoutFailed(true);
    } finally {
      setLoggingOut(false);
    }
  };

  const label = logoutFailed ? t("auth.logoutFailed") : t("auth.logOut");
  return (
    <button
      type="button"
      className="sidebar-chrome-button"
      disabled={loggingOut}
      aria-busy={loggingOut}
      onClick={() => void logOut()}
      title={label}
      aria-label={label}
    >
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M10 17l5-5-5-5M15 12H3M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4" />
      </svg>
    </button>
  );
}
