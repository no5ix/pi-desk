"use client";

import { useEffect, useMemo, useState } from "react";
import { ConfigButton } from "./SettingsUi";

type Values = { toolNoProgressMs: number; modelNoProgressMs: number; waitingForInputMs: number; turnFinishedMs: number; blockedWaitMs: number; backgroundTaskNoProgressMs: number; subagentNoReportMs: number };
const KEYS: (keyof Values)[] = ["toolNoProgressMs", "modelNoProgressMs", "waitingForInputMs", "turnFinishedMs", "blockedWaitMs", "backgroundTaskNoProgressMs", "subagentNoReportMs"];
const FIELDS: { key: keyof Values; label: string; description: string }[] = [
  { key: "toolNoProgressMs", label: "No progress during a tool call", description: "Silence before escalating a tool call to the evaluator." },
  { key: "modelNoProgressMs", label: "No progress during a model request", description: "Silence before escalating a model request to the evaluator." },
  { key: "waitingForInputMs", label: "Worker waiting for user input", description: "How long a blocking input request waits before evaluator escalation." },
  { key: "turnFinishedMs", label: "Worker finishes a turn", description: "Delay before checking a finished worker turn." },
  { key: "blockedWaitMs", label: "Blocked marker: wait for user", description: "Set a positive delay to enable automatic evaluator assistance after [PI_SUPERVISOR_BLOCKED]. Use 0 to disable automatic assistance." },
  { key: "backgroundTaskNoProgressMs", label: "No progress during a Background Task", description: "Set a positive delay to enable automatic evaluator assistance while a background task of this conversation has said nothing for that long — no new task, no more output. A task that keeps writing is working, and the clock restarts. Use 0 to leave long tasks alone." },
  { key: "subagentNoReportMs", label: "No report from a Subagent", description: "Set a positive delay to enable automatic evaluator assistance while a subagent of this conversation has sent no report back for that long — including a child that finished while the worker never took its result. Use 0 to leave subagents alone." },
];
const MAX_SECONDS = 86400;
const asSeconds = (value: number) => String(Math.round(value / 1000));
const draftOf = (values: Values) =>
  Object.fromEntries(KEYS.map((key) => [key, asSeconds(values[key])])) as Record<keyof Values, string>;

export function SupervisorSettingsSection() {
  const [values, setValues] = useState<Values | null>(null);
  const [draft, setDraft] = useState<Record<keyof Values, string>>(draftOf({
    toolNoProgressMs: 600000, modelNoProgressMs: 300000, waitingForInputMs: 120000, turnFinishedMs: 30000, blockedWaitMs: 0,
    backgroundTaskNoProgressMs: 0, subagentNoReportMs: 0,
  }));
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void fetch("/api/supervisor/settings").then(async (response) => {
      if (!response.ok) throw new Error("HTTP " + response.status);
      return response.json() as Promise<Values>;
    }).then((data) => {
      if (cancelled) return;
      setValues(data);
      setDraft(draftOf(data));
    }).catch((cause) => {
      if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => { cancelled = true; };
  }, []);

  const loaded = values !== null;
  const saved = useMemo(() => (values ? draftOf(values) : null), [values]);
  const dirty = saved !== null && KEYS.some((key) => draft[key] !== saved[key]);

  /** The row that holds a value the server would refuse, so Save can name it and stay put. */
  const invalid = useMemo(() => FIELDS.find(({ key }) => {
    const parsed = Number(draft[key]);
    return !/^\d+$/.test(draft[key].trim()) || !Number.isInteger(parsed) || parsed < 0 || parsed > MAX_SECONDS;
  }), [draft]);

  function discard() {
    if (!saved) return;
    setDraft(saved);
    setNote(null);
    setError(null);
  }

  async function save() {
    if (!loaded || busy) return;
    if (invalid) {
      setError(`Enter a whole number of seconds from 0 to ${MAX_SECONDS} for "${invalid.label}".`);
      return;
    }
    const body = Object.fromEntries(KEYS.map((key) => [key, Number(draft[key]) * 1000]));
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const response = await fetch("/api/supervisor/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(typeof data?.error === "string" ? data.error : "HTTP " + response.status);
      const next = data as Values;
      setValues(next);
      setDraft(draftOf(next));
      setNote("Saved. Active sessions pick the thresholds up on their next watchdog check.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  const status = !loaded
    ? "Loading…"
    : error
      ? error
      : dirty
        ? "Unsaved changes — Save to apply them."
        : note ?? "Every threshold matches what is saved.";

  return (
    <section className="settings-general-section supervisor-settings-section">
      <h3 className="settings-general-heading">Pi Supervisor timeouts</h3>
      <p className="settings-general-description">Set each threshold in seconds. Use 0 to disable that timeout. A positive blocked-marker delay explicitly enables automatic evaluator assistance, as do the two work thresholds: a background task that stops making progress, and a subagent that stops reporting back. Nothing is written until you press Save.</p>
      <div className="settings-option-list">
        {FIELDS.map(({ key, label, description }) => (
          <label className="remote-access-step" key={key}>
            <span className="settings-option-title">{label}</span>
            <span className="settings-option-hint">{description}</span>
            <span className="supervisor-timeout-field">
              <input
                id={"supervisor-timeout-" + key}
                className="mcp-add-input"
                type="number"
                min={0}
                max={MAX_SECONDS}
                step={1}
                inputMode="numeric"
                value={draft[key]}
                disabled={!loaded || busy}
                onChange={(event) => { setDraft((current) => ({ ...current, [key]: event.target.value })); setNote(null); }}
              />
              <span className="supervisor-timeout-unit">seconds</span>
            </span>
          </label>
        ))}
        <span className={error ? "supervisor-settings-status settings-general-error" : "supervisor-settings-status settings-option-hint"} role="status" aria-live="polite">{status}</span>
        <div className="settings-action-group">
          <ConfigButton className="settings-option-action" variant="primary" disabled={!loaded || busy || !dirty} onClick={() => void save()}>
            {busy ? "Saving…" : "Save"}
          </ConfigButton>
          {dirty && (
            <ConfigButton className="settings-option-action" variant="secondary" disabled={busy} onClick={discard}>
              Discard
            </ConfigButton>
          )}
        </div>
      </div>
    </section>
  );
}
