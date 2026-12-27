"use client";

import { useEffect, useState } from "react";
import { AppSelect } from "./AppSelect";
import { readJsonOrThrow } from "@/lib/fetch-json";

interface PermissionSettings {
  mode: "off" | "strict";
  writableRoots: string[];
  denyRead: string[];
  runtimeRestarted?: boolean;
}

const DEFAULT_SETTINGS: PermissionSettings = { mode: "strict", writableRoots: [], denyRead: [] };

function pathsFromText(value: string): string[] {
  return [...new Set(value.split("\n").map((item) => item.trim()).filter(Boolean))];
}

/**
 * The per-session sandbox policy (macOS Seatbelt).
 *
 * The Pi SDK runtime, the web server, and everything the runtime starts
 * (MCP servers, plugins, browsers) run with normal macOS permissions - there
 * is no runtime sandbox. Every Pi conversation is enforced as its own
 * Seatbelt sandbox: the conversation and every process it spawns may write
 * its workspace, its session temp area, and the extra paths below, nothing
 * else; reads of the denied paths below are refused. The trusted launcher
 * refuses a sandboxed session when the policy is not enforceable, fail
 * closed; it never runs the conversation unsandboxed under a weakened policy.
 */
export function PermissionsSettings({ cwd }: { cwd: string | null }) {
  const [settings, setSettings] = useState<PermissionSettings>(DEFAULT_SETTINGS);
  const [writableText, setWritableText] = useState("");
  const [denyReadText, setDenyReadText] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [runtimeRestarted, setRuntimeRestarted] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void fetch("/api/sandbox/permissions")
      .then(readJsonOrThrow<PermissionSettings>)
      .then((value) => {
        if (cancelled) return;
        setSettings({
          mode: value.mode === "off" ? "off" : "strict",
          writableRoots: Array.isArray(value.writableRoots) ? value.writableRoots : [],
          denyRead: Array.isArray(value.denyRead) ? value.denyRead : [],
        });
        setWritableText((Array.isArray(value.writableRoots) ? value.writableRoots : []).join("\n"));
        setDenyReadText((Array.isArray(value.denyRead) ? value.denyRead : []).join("\n"));
      })
      .catch((cause) => { if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, []);

  const save = async () => {
    setSaving(true);
    setSaved(false);
    setRuntimeRestarted(false);
    setError(null);
    try {
      const next = {
        mode: settings.mode,
        writableRoots: pathsFromText(writableText),
        denyRead: pathsFromText(denyReadText),
      };
      const response = await fetch("/api/sandbox/permissions", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(next),
      });
      const value = await readJsonOrThrow<PermissionSettings>(response);
      if (value.mode === "off") {
        const pluginResponse = await fetch("/api/plugins", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "sandbox-all-off", ...(cwd ? { cwd } : {}) }),
        });
        await readJsonOrThrow(pluginResponse);
        window.dispatchEvent(new Event("pi:plugins-sandbox-updated"));
      }
      setSettings({
        mode: value.mode === "off" ? "off" : "strict",
        writableRoots: Array.isArray(value.writableRoots) ? value.writableRoots : [],
        denyRead: Array.isArray(value.denyRead) ? value.denyRead : [],
      });
      setWritableText(value.writableRoots.join("\n"));
      setDenyReadText(value.denyRead.join("\n"));
      setRuntimeRestarted(value.runtimeRestarted === true);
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
        <h3 className="settings-general-heading">Session sandbox</h3>
        <p className="settings-permissions-description">
          Saved to ~/.pi/agent/pi-desk-permissions.json (the configured Pi agent directory).
          The Pi SDK runtime itself is not sandboxed: it and the servers it starts (MCP servers,
          plugins, browsers) run with normal macOS permissions. The policy below is enforced per
          conversation by the trusted launcher.
        </p>
        <label className="settings-permissions-row">
          <span>
            <strong>Enforce per-session sandboxes</strong>
            <span className="settings-permissions-description">
              Strict: every conversation runs under its own macOS Seatbelt profile, and every
              process it spawns inherits it (the launcher refuses a session whose policy cannot
              be enforced - fail closed). Off: conversations run with normal macOS permissions.
              This setting never adds a sandbox to the runtime. Switching from Off to Strict restarts the Pi runtime so its trusted session launcher is initialized; active sessions will be interrupted. If Strict was already enabled before this update, restart once with `node bin/runtime.mjs restart`.
            </span>
          </span>
          <AppSelect
            aria-label="Per-session sandbox mode"
            value={settings.mode}
            onValueChange={(value) => setSettings((current) => ({ ...current, mode: value === "off" ? "off" : "strict" }))}
            options={[
              { value: "strict", label: "Strict (recommended)" },
              { value: "off", label: "Off" },
            ]}
          />
        </label>
        {loading && <p className="settings-permissions-description">Loading permissions…</p>}
      </section>

      <section className="settings-general-section">
        <h3 className="settings-general-heading">Filesystem access</h3>
        <p className="settings-permissions-description">
          Each conversation automatically receives write access to its own workspace and its
          private temp area. The paths below are added to every conversation&apos;s sandbox;
          they apply to conversations started after saving. Sensitive credential stores are
          always content-denied, listed here or not.
        </p>
        <label className="settings-permissions-field-label" htmlFor="permissions-writable-roots">Session additional writable paths</label>
        <textarea
          id="permissions-writable-roots"
          className="settings-permissions-textarea"
          value={writableText}
          onChange={(event) => setWritableText(event.target.value)}
          placeholder="/Users/me/Documents/notes"
          rows={4}
          spellCheck={false}
        />
        <label className="settings-permissions-field-label" htmlFor="permissions-deny-read">Sensitive read denies</label>
        <textarea
          id="permissions-deny-read"
          className="settings-permissions-textarea"
          value={denyReadText}
          onChange={(event) => setDenyReadText(event.target.value)}
          placeholder="~/.ssh"
          rows={4}
          spellCheck={false}
        />
      </section>

      {error && <p role="alert" className="settings-permissions-error">{error}</p>}
      {saved && <p role="status" className="settings-permissions-description">{runtimeRestarted ? "Permissions saved. The Pi runtime was restarted with the strict session launcher; active sessions were interrupted." : "Permissions saved. Conversations started after the save use them."}</p>}
      <div className="settings-permissions-actions">
        <button type="button" className="settings-permissions-save" onClick={() => void save()} disabled={loading || saving}>
          {saving ? "Saving…" : "Save permissions"}
        </button>
      </div>
    </div>
  );
}
