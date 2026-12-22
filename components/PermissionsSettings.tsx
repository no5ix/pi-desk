"use client";

import { useEffect, useState } from "react";
import { readJsonOrThrow } from "@/lib/fetch-json";

interface PermissionSettings {
  writableRoots: string[];
  denyRead: string[];
}

function pathsFromText(value: string): string[] {
  return [...new Set(value.split("\n").map((item) => item.trim()).filter(Boolean))];
}

export function PermissionsSettings() {
  const [writableText, setWritableText] = useState("");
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
        setWritableText(value.writableRoots.join("\n"));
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
        writableRoots: pathsFromText(writableText),
        denyRead: pathsFromText(denyReadText),
      };
      const response = await fetch("/api/sandbox/permissions", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(next),
      });
      const value = await readJsonOrThrow<PermissionSettings>(response);
      setWritableText(value.writableRoots.join("\n"));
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
        <h3 className="settings-general-heading">Session isolation</h3>
        <p className="settings-permissions-description">Saved to ~/.pi/agent/pi-desk-permissions.json by default, or the configured Pi agent directory. On macOS, each Pi session executor and its session-owned subprocesses always run under an independent Seatbelt profile. The shared runtime and its integrations are not sandboxed.</p>
      </section>

      <section className="settings-general-section">
        <h3 className="settings-general-heading">Filesystem access</h3>
        <p className="settings-permissions-description">Each session automatically receives write access to its own workspace. Additional writable paths and denied-read paths apply only to that session. Runtime integrations such as MCP servers, plugins, browser automation, and background services run normally with your macOS account's permissions.</p>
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
        <p className="settings-permissions-description">MCP servers, enabled plugins, and browser automation are trusted runtime integrations. They run outside Seatbelt with your macOS account's normal filesystem permissions; only session-owned Pi executors and their subprocesses receive per-session Seatbelt restrictions.</p>
      </section>

      <section className="settings-general-section">
        <h3 className="settings-general-heading">Execution and network</h3>
        <div className="settings-permissions-row">
          <span><strong>Network access</strong><span className="settings-permissions-description">Unrestricted. Network access is not restricted by the Seatbelt profile.</span></span>
          <span className="settings-permissions-value">Allowed</span>
        </div>
        <div className="settings-permissions-row">
          <span><strong>Session shell and child processes</strong><span className="settings-permissions-description">Allowed inside the owning session's Seatbelt profile. Runtime integration subprocesses run normally outside Seatbelt.</span></span>
          <span className="settings-setting-value">Allowed</span>
        </div>
      </section>

      {error && <p role="alert" className="settings-permissions-error">{error}</p>}
      {saved && <p role="status" className="settings-permissions-description">Permissions saved. Active session executors are retired when their policy changes; new executors use the updated settings.</p>}
      <div className="settings-permissions-actions">
        <button type="button" className="settings-permissions-save" onClick={() => void save()} disabled={loading || saving}>
          {saving ? "Saving…" : "Save permissions"}
        </button>
      </div>
    </div>
  );
}
