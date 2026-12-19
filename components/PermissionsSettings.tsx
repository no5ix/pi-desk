"use client";

import { useEffect, useState } from "react";
import { readJsonOrThrow } from "@/lib/fetch-json";

interface PermissionSettings {
  mode: "off" | "strict";
  writableRoots: string[];
  approvedSessionRoots: string[];
  denyRead: string[];
}

const DEFAULT_SETTINGS: PermissionSettings = { mode: "off", writableRoots: [], approvedSessionRoots: [], denyRead: [] };

function pathsFromText(value: string): string[] {
  return [...new Set(value.split("\n").map((item) => item.trim()).filter(Boolean))];
}

export function PermissionsSettings() {
  const [settings, setSettings] = useState<PermissionSettings>(DEFAULT_SETTINGS);
  const [writableText, setWritableText] = useState("");
  const [approvedSessionRootsText, setApprovedSessionRootsText] = useState("");
  const [denyReadText, setDenyReadText] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void fetch("/api/sandbox/permissions")
      .then(readJsonOrThrow<PermissionSettings>)
      .then((value) => {
        if (cancelled) return;
        setSettings(value);
        setWritableText(value.writableRoots.join("\n"));
        setApprovedSessionRootsText((value.approvedSessionRoots ?? []).join("\n"));
        setDenyReadText(value.denyRead.join("\n"));
      })
      .catch((cause) => { if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, []);

  const save = async () => {
    setSaving(true);
    setSaved(false);
    setError(null);
    try {
      const next = {
        mode: settings.mode,
        writableRoots: pathsFromText(writableText),
        approvedSessionRoots: pathsFromText(approvedSessionRootsText),
        denyRead: pathsFromText(denyReadText),
      };
      const response = await fetch("/api/sandbox/permissions", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(next),
      });
      const value = await readJsonOrThrow<PermissionSettings>(response);
      setSettings(value);
      setWritableText(value.writableRoots.join("\n"));
      setApprovedSessionRootsText((value.approvedSessionRoots ?? []).join("\n"));
      setDenyReadText(value.denyRead.join("\n"));
      setSaved(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="settings-general">
      <h2 className="settings-general-title">Permissions</h2>
      <section className="settings-general-section">
        <h3 className="settings-general-heading">Sandbox</h3>
        <p className="settings-permissions-description">Saved to ~/.pi/agent/pi-desk-permissions.json by default, or the configured Pi agent directory.</p>
        <label className="settings-permissions-row">
          <span>
            <strong>Strict Mode: Enforce macOS Seatbelt sandbox</strong>
            <span className="settings-permissions-description">When enabled, the agent and its child processes run under the configured filesystem restrictions. Changes apply when the runtime next starts.</span>
          </span>
          <input
            type="checkbox"
            checked={settings.mode === "strict"}
            disabled={loading || saving}
            onChange={(event) => setSettings((current) => ({ ...current, mode: event.target.checked ? "strict" : "off" }))}
          />
        </label>
      </section>

      <section className="settings-general-section">
        <h3 className="settings-general-heading">Filesystem access</h3>
        <p className="settings-permissions-description">The open project and Pi Desk's required agent-data locations remain available. Add any additional writable directories below. The scratch directory is restricted to /tmp/pi.</p>
        <label className="settings-permissions-field-label" htmlFor="permissions-writable-roots">Additional writable paths</label>
        <textarea
          id="permissions-writable-roots"
          className="settings-permissions-textarea"
          rows={5}
          spellCheck={false}
          value={writableText}
          disabled={loading || saving}
          onChange={(event) => setWritableText(event.target.value)}
          placeholder="/path/to/another/workspace"
        />
        <label className="settings-permissions-field-label" htmlFor="permissions-approved-session-roots">Approved session workspace roots</label>
        <textarea
          id="permissions-approved-session-roots"
          className="settings-permissions-textarea"
          rows={5}
          spellCheck={false}
          value={approvedSessionRootsText}
          disabled={loading || saving}
          onChange={(event) => setApprovedSessionRootsText(event.target.value)}
          placeholder="/Users/you/Documents/github"
        />
        <p className="settings-permissions-description">These paths only authorize a session to use a workspace beneath them. They do not grant other sessions write access. Each session still receives only its own workspace. Changes require a runtime restart.</p>
        <label className="settings-permissions-field-label" htmlFor="permissions-deny-read">Additional denied read paths</label>
        <textarea
          id="permissions-deny-read"
          className="settings-permissions-textarea"
          rows={5}
          spellCheck={false}
          value={denyReadText}
          disabled={loading || saving}
          onChange={(event) => setDenyReadText(event.target.value)}
          placeholder="~/.config/example\n~/private"
        />
        <p className="settings-permissions-description">Built-in credential protections (SSH, cloud credentials, keychains, Git credentials, and other secret stores) cannot be removed here.</p>
        <p className="settings-permissions-description">Enabled third-party extensions in the Plugins tab are trusted and load inside the main Pi process, where they may access provider credentials. Disable an extension in Plugins to prevent it from loading. Nested Pi-agent tasks remain disabled in Strict mode because they share access to provider credentials.</p>
      </section>

      <section className="settings-general-section">
        <h3 className="settings-general-heading">Execution and network</h3>
        <div className="settings-permissions-row">
          <span><strong>Network access</strong><span className="settings-permissions-description">Unrestricted. Network access is not restricted by the Seatbelt profile.</span></span>
          <span className="settings-permissions-value">Allowed</span>
        </div>
        <div className="settings-permissions-row">
          <span><strong>Shell and child processes</strong><span className="settings-permissions-description">Allowed, with the same inherited Seatbelt restrictions.</span></span>
          <span className="settings-setting-value">Allowed</span>
        </div>
      </section>

      {error && <p role="alert" className="settings-permissions-error">{error}</p>}
      {saved && <p role="status" className="settings-permissions-description">Permissions saved. Restart the Pi Desk runtime to apply the new policy.</p>}
      <div className="settings-permissions-actions">
        <button type="button" className="settings-permissions-save" onClick={() => void save()} disabled={loading || saving}>
          {saving ? "Saving…" : "Save permissions"}
        </button>
      </div>
    </div>
  );
}
