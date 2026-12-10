"use client";

import { useEffect, useState } from "react";

type Values = { toolNoProgressMs: number; modelNoProgressMs: number; waitingForInputMs: number; turnFinishedMs: number; blockedWaitMs: number };
const FIELDS: { key: keyof Values; label: string; description: string }[] = [
  { key: "toolNoProgressMs", label: "No progress during a tool call", description: "Silence before escalating a tool call to the evaluator." },
  { key: "modelNoProgressMs", label: "No progress during a model request", description: "Silence before escalating a model request to the evaluator." },
  { key: "waitingForInputMs", label: "Worker waiting for user input", description: "How long a blocking input request waits before evaluator escalation." },
  { key: "turnFinishedMs", label: "Worker finishes a turn", description: "Delay before checking a finished worker turn." },
  { key: "blockedWaitMs", label: "Blocked marker: wait for user", description: "How long to give you to resolve [PI_SUPERVISOR_BLOCKED] before opening the evaluator." },
];
const DEFAULTS: Values = { toolNoProgressMs: 600000, modelNoProgressMs: 300000, waitingForInputMs: 120000, turnFinishedMs: 30000, blockedWaitMs: 300000 };
const asSeconds = (value: number) => String(Math.round(value / 1000));

export function SupervisorSettingsSection() {
  const [values, setValues] = useState<Values>(DEFAULTS);
  const [draft, setDraft] = useState<Record<keyof Values, string>>({
    toolNoProgressMs: "600", modelNoProgressMs: "300", waitingForInputMs: "120", turnFinishedMs: "30", blockedWaitMs: "300",
  });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState<keyof Values | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    void fetch("/api/supervisor/settings").then(async (response) => {
      if (!response.ok) throw new Error("HTTP " + response.status);
      return response.json() as Promise<Values>;
    }).then((data) => {
      if (cancelled) return;
      setValues(data);
      setDraft(Object.fromEntries(Object.entries(data).map(([key, value]) => [key, asSeconds(value)])) as Record<keyof Values, string>);
    }).catch((cause) => { if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, []);

  async function save(key: keyof Values) {
    const parsed = Number(draft[key]);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 86400) { setError("Enter a whole number of seconds from 0 to 86400."); return; }
    const nextValue = parsed * 1000;
    if (nextValue === values[key]) return;
    setSaving(key); setError("");
    try {
      const response = await fetch("/api/supervisor/settings", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ [key]: nextValue }) });
      const data = await response.json();
      if (!response.ok) throw new Error(data?.error ?? ("HTTP " + response.status));
      setValues(data as Values);
      setDraft(Object.fromEntries(Object.entries(data).map(([name, value]) => [name, asSeconds(value)])) as Record<keyof Values, string>);
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setSaving(null); }
  }

  return (
    <section className="settings-general-section">
      <h3 className="settings-general-heading">Pi Supervisor timeouts</h3>
      <p className="settings-general-description">Set each threshold in seconds. Use 0 to disable that timeout. Changes apply to active sessions on their next watchdog check.</p>
      {FIELDS.map(({ key, label, description }) => (
        <div className="settings-chat-option settings-chat-range-option settings-supervisor-field" key={key}>
          <span className="settings-option-text">
            <label className="settings-option-title" htmlFor={"supervisor-timeout-" + key}>{label}</label>
            <span className="settings-option-hint">{description}</span>
          </span>
          <div className="settings-shell-option">
            <input id={"supervisor-timeout-" + key} type="number" min="0" max="86400" step="1" inputMode="numeric"
              value={draft[key]} disabled={loading || saving !== null}
              onChange={(event) => setDraft((current) => ({ ...current, [key]: event.target.value }))}
              onBlur={() => void save(key)} />
            <span>seconds</span>
            {saving === key && <span aria-live="polite">Saving…</span>}
          </div>
        </div>
      ))}
      {loading && <p className="settings-general-description">Loading…</p>}
      {error && <p role="alert" className="settings-general-error">{error}</p>}
    </section>
  );
}