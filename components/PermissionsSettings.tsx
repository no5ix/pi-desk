"use client";

import { useEffect, useState } from "react";
import { readJsonOrThrow } from "@/lib/fetch-json";

interface PermissionSettings {
  mode: "off" | "strict";
  writableRoots: string[];
  runtimeWritableRoots: string[];
  denyRead: string[];
}

const DEFAULT_SETTINGS: PermissionSettings = { mode: "off", writableRoots: [], runtimeWritableRoots: [], denyRead: [] };

function pathsFromText(value: string): string[] {
  return [...new Set(value.split("\n").map((item) => item.trim()).filter(Boolean))];
}

export function PermissionsSettings() {
  const [settings, setSettings] = useState<PermissionSettings>(DEFAULT_SETTINGS);
  const [writableText, setWritableText] = useState("");
  const [runtimeWritableText, setRuntimeWritableText] = useState("");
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
        setRuntimeWritableText(value.runtimeWritableRoots.join("\n"));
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
        runtimeWritableRoots: pathsFromText(runtimeWritableText),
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
      setRuntimeWritableText(value.runtimeWritableRoots.join("\n"));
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
        <p className="settings-permissions-description">Each session automatically receives write access to its own workspace. Session paths apply only to that session; runtime paths below apply to the shared runtime and its child processes. Pi Desk manages its required agent-data locations. The scratch directory is restricted to /tmp/pi.</p>
        <label className="settings-permissions-field-label" htmlFor="permissions-writable-roots">Session additional writable paths</label>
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
        <label className="settings-permissions-field-label" htmlFor="permissions-runtime-writable-roots">Runtime additional writable paths</label>
        <textarea
          id="permissions-runtime-writable-roots"
          className="settings-permissions-textarea"
          rows={5}
          spellCheck={false}
          value={runtimeWritableText}
          disabled={loading || saving}
          onChange={(event) => setRuntimeWritableText(event.target.value)}
          placeholder="~/.peekaboo"
        />
        <p className="settings-permissions-description">These paths are writable by the shared Pi runtime, in-process extensions, and all child processes (including session tasks). This is broader than session-only access; add only narrow, trusted tool-state directories. Built-in credential stores and the Pi agent data directory cannot be added. Changes apply after restarting the runtime.</p>
        <label className="settings-permissions-field-label" htmlFor="permissions-deny-read">Session additional denied read paths</label>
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
