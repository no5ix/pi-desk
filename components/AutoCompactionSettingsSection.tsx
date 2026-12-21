"use client";

import { useCallback, useEffect, useState } from "react";
import { AppSelect } from "./AppSelect";
import { ConfigButton } from "./SettingsUi";

type Pattern = { value: string; source: "learned" | "manual" };
type ProjectOption = { id: string; label: string };
type Settings = {
  enabled: boolean;
  contextThreshold: number;
  learningDurationThresholdMs: number;
  currentProject: ProjectOption;
  projectOptions: ProjectOption[];
  projects: Record<string, { label: string; taskPatterns: Pattern[] }>;
};

/** The editable half of the settings as the fields show them, so a half-typed number stays on screen. */
type Draft = { enabled: boolean; contextThreshold: string; learningMinutes: string };
const draftOf = (s: { enabled: boolean; contextThreshold: number; learningDurationThresholdMs: number }): Draft => ({
  enabled: s.enabled,
  contextThreshold: String(s.contextThreshold),
  learningMinutes: String(s.learningDurationThresholdMs / 60000),
});

const samePatterns = (a: Pattern[], b: Pattern[]) =>
  a.length === b.length && a.every((p, i) => p.value === b[i].value && p.source === b[i].source);

/**
 * Settings › General › Automatic Compaction. Every field is held locally: nothing reaches
 * the server until Save writes it, exactly like the supervisor's timeout card, so a number
 * mid-edit and a pattern row being arranged never half-write the configuration.
 */
export function AutoCompactionSettingsSection({ cwd }: { cwd: string | null }) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [draft, setDraft] = useState<Draft>(() => draftOf({ enabled: false, contextThreshold: 80, learningDurationThresholdMs: 300000 }));
  const [patternDrafts, setPatternDrafts] = useState<Record<string, Pattern[]>>({});
  const [selectedProject, setSelectedProject] = useState("");
  const [newPattern, setNewPattern] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    fetch(`/api/auto-compaction?cwd=${encodeURIComponent(cwd ?? "")}`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error("load failed"))))
      .then((data: Settings) => {
        setSettings(data);
        setDraft(draftOf(data));
        setPatternDrafts({});
        setSelectedProject((current) => current || data.currentProject.id);
      })
      .catch(() => setError("Could not load automatic compaction settings."));
  }, [cwd]);
  useEffect(() => { load(); }, [load]);

  const savedPatterns = settings?.projects[selectedProject]?.taskPatterns ?? [];
  const patterns = patternDrafts[selectedProject] ?? savedPatterns;
  const setPatterns = (next: Pattern[]) => setPatternDrafts((current) => ({ ...current, [selectedProject]: next }));
  const setPatternAt = (index: number, value: string) =>
    setPatterns(patterns.map((p, i) => (i === index ? { ...p, value } : p)));

  const thresholdsDirty = settings !== null && (
    draft.enabled !== settings.enabled
    || Number(draft.contextThreshold.trim()) !== settings.contextThreshold
    || Number(draft.learningMinutes.trim()) * 60000 !== settings.learningDurationThresholdMs
  );
  const patternsDirty = selectedProject !== "" && !samePatterns(patterns, savedPatterns);
  const dirty = thresholdsDirty || patternsDirty;

  async function put(patch: Record<string, unknown>): Promise<Settings> {
    const response = await fetch("/api/auto-compaction", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(typeof data?.error === "string" ? data.error : "HTTP " + response.status);
    return data as Settings;
  }

  async function save() {
    if (!settings || busy || !dirty) return;
    const contextText = draft.contextThreshold.trim();
    const contextThreshold = Number(contextText);
    if (!/^\d+$/.test(contextText) || contextThreshold < 1 || contextThreshold > 100) {
      setError("Context threshold must be a whole number from 1 to 100.");
      return;
    }
    const learningMinutes = Number(draft.learningMinutes.trim());
    if (!Number.isFinite(learningMinutes) || learningMinutes <= 0) {
      setError("Learning duration threshold must be a positive number of minutes.");
      return;
    }
    const learningDurationThresholdMs = Math.round(learningMinutes * 60000);
    if (learningDurationThresholdMs < 1000) {
      setError("Learning duration threshold is at least 1 second.");
      return;
    }
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      let data: Settings | null = null;
      if (thresholdsDirty) {
        data = await put({ enabled: draft.enabled, contextThreshold, learningDurationThresholdMs });
      }
      if (patternsDirty) {
        data = await put({
          projectId: selectedProject,
          taskPatterns: patterns.map((p) => ({ value: p.value.trim(), source: p.source })).filter((p) => p.value),
        });
      }
      if (data) {
        setSettings((current) => (current ? { ...current, ...data } : data));
        setDraft(draftOf(data));
        setPatternDrafts((current) => {
          const next = { ...current };
          delete next[selectedProject];
          return next;
        });
      }
      setNote("Saved. Idle sessions pick the settings up on their next check.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  function discard() {
    if (!settings) return;
    setDraft(draftOf(settings));
    setPatternDrafts((current) => {
      const next = { ...current };
      delete next[selectedProject];
      return next;
    });
    setNote(null);
    setError(null);
  }

  const status = !settings
    ? "Loading…"
    : error
      ? error
      : dirty
        ? "Unsaved changes — Save to apply them."
        : note ?? "Project patterns are stored centrally in the pi-desk repository configuration.";

  return <section className="settings-general-section">
    <h3 className="settings-general-heading">Automatic Compaction</h3>
    <p className="settings-general-description">Compact an idle session while it is waiting for a matching execution task. Nothing is written until you press Save.</p>
    <div className="settings-chat-options">
      <div className="settings-chat-option settings-chats-field"><label htmlFor="auto-compact-enabled">Enable automatic compaction</label><AppSelect id="auto-compact-enabled" aria-label="Enable automatic compaction" className="settings-chats-control" value={draft.enabled ? "on" : "off"} disabled={!settings || busy} onValueChange={(v) => { setDraft((d) => ({ ...d, enabled: v === "on" })); setNote(null); }} options={[{value:"on",label:"Enabled"},{value:"off",label:"Disabled"}]} /></div>
      <div className="settings-chat-option settings-chats-field"><label htmlFor="auto-compact-context">Context threshold (%)</label><input id="auto-compact-context" className="settings-chats-control" type="number" min={1} max={100} value={draft.contextThreshold} disabled={!settings || busy} onChange={(e) => { setDraft((d) => ({ ...d, contextThreshold: e.target.value })); setNote(null); }} /></div>
      <div className="settings-chat-option settings-chats-field"><label htmlFor="auto-compact-learning">Learning duration threshold (minutes)</label><input id="auto-compact-learning" className="settings-chats-control" type="number" min={1} step={0.5} value={draft.learningMinutes} disabled={!settings || busy} onChange={(e) => { setDraft((d) => ({ ...d, learningMinutes: e.target.value })); setNote(null); }} /></div>
    </div>
    <div className="settings-chat-options">
      <div className="settings-chat-option settings-chats-field"><label htmlFor="auto-compact-project">Project patterns</label><AppSelect id="auto-compact-project" aria-label="Project patterns" className="settings-chats-control" value={selectedProject} disabled={!settings || busy} onValueChange={setSelectedProject} options={(settings?.projectOptions ?? []).map((p) => ({value:p.id,label:p.label}))} /></div>
      <div className="settings-chat-option settings-chats-field">
        {patterns.map((pattern, index) => <div key={`${pattern.value}:${index}`} className="settings-chat-pattern-row"><input className="settings-chats-control" aria-label="Task pattern" value={pattern.value} disabled={busy} onChange={(e) => setPatternAt(index, e.target.value)} /><span className="settings-chats-hint">{pattern.source === "learned" ? "Learned" : "Manual"}</span><button type="button" disabled={busy} onClick={() => setPatterns(patterns.filter((_, i) => i !== index))}>Remove</button></div>)}
        <div className="settings-chat-pattern-row"><input className="settings-chats-control" aria-label="New task pattern" placeholder="e.g. npm run build" value={newPattern} disabled={!selectedProject || busy} onChange={(e)=>setNewPattern(e.target.value)} /><button type="button" disabled={!selectedProject || !newPattern.trim() || busy} onClick={()=>{setPatterns([...patterns,{value:newPattern.trim(),source:"manual"}]);setNewPattern("");}}>Add</button></div>
      </div>
    </div>
    <div className="settings-action-group">
      <ConfigButton className="settings-option-action" variant="primary" disabled={!settings || busy || !dirty} onClick={() => void save()}>{busy ? "Saving…" : "Save"}</ConfigButton>
      {dirty && <ConfigButton className="settings-option-action" variant="secondary" disabled={busy} onClick={discard}>Discard</ConfigButton>}
    </div>
    <p className={error ? "settings-chats-hint settings-general-error" : "settings-chats-hint"} role={error ? "alert" : "status"} aria-live="polite">{status}</p>
  </section>;
}
