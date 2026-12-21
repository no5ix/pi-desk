"use client";
import { useCallback, useEffect, useState } from "react";
import { AppSelect } from "./AppSelect";
type Pattern = { value: string; source: "learned" | "manual" };
type ProjectOption = { id: string; label: string };
type Settings = { enabled: boolean; contextThreshold: number; learningDurationThresholdMs: number; currentProject: ProjectOption; projectOptions: ProjectOption[]; projects: Record<string, { label: string; taskPatterns: Pattern[] }> };
export function AutoCompactionSettingsSection({ cwd }: { cwd: string | null }) {
  const [settings, setSettings] = useState<Settings | null>(null); const [selectedProject, setSelectedProject] = useState(""); const [saving, setSaving] = useState(false); const [failed, setFailed] = useState(false); const [newPattern, setNewPattern] = useState("");
  const load = useCallback(() => { fetch(`/api/auto-compaction?cwd=${encodeURIComponent(cwd ?? "")}`, { cache: "no-store" }).then((r) => r.ok ? r.json() : Promise.reject(new Error("load failed"))).then((data: Settings) => { setSettings(data); setSelectedProject((current) => current || data.currentProject.id); }).catch(() => setFailed(true)); }, [cwd]);
  useEffect(() => { load(); }, [load]);
  const save = useCallback(async (patch: Record<string, unknown>) => { setSaving(true); setFailed(false); try { const response = await fetch("/api/auto-compaction", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(patch) }); const data = await response.json(); if (!response.ok) throw new Error(data.error ?? "save failed"); setSettings((current) => current ? { ...current, ...data } : data); } catch { setFailed(true); } finally { setSaving(false); } }, []);
  const patterns = settings?.projects[selectedProject]?.taskPatterns ?? [];
  const updatePatterns = (next: Pattern[]) => void save({ projectId: selectedProject, taskPatterns: next });
  return <section className="settings-general-section">
    <h3 className="settings-general-heading">Automatic Compaction</h3>
    <p className="settings-general-description">Compact an idle session while it is waiting for a matching execution task.</p>
    <div className="settings-chat-options">
      <div className="settings-chat-option settings-chats-field"><label htmlFor="auto-compact-enabled">Enable automatic compaction</label><AppSelect id="auto-compact-enabled" aria-label="Enable automatic compaction" className="settings-chats-control" value={settings?.enabled ? "on" : "off"} disabled={!settings || saving} onValueChange={(v) => void save({ enabled: v === "on" })} options={[{value:"on",label:"Enabled"},{value:"off",label:"Disabled"}]} /></div>
      <div className="settings-chat-option settings-chats-field"><label htmlFor="auto-compact-context">Context threshold (%)</label><input id="auto-compact-context" className="settings-chats-control" type="number" min={1} max={100} value={settings?.contextThreshold ?? 80} disabled={!settings || saving} onChange={(e) => setSettings((s) => s ? {...s,contextThreshold:Number(e.target.value)} : s)} onBlur={() => { if(settings) void save({contextThreshold:settings.contextThreshold}); }} /></div>
      <div className="settings-chat-option settings-chats-field"><label htmlFor="auto-compact-learning">Learning duration threshold (minutes)</label><input id="auto-compact-learning" className="settings-chats-control" type="number" min={1} step={0.5} value={(settings?.learningDurationThresholdMs ?? 300000)/60000} disabled={!settings || saving} onChange={(e) => setSettings((s) => s ? {...s,learningDurationThresholdMs:Math.round(Number(e.target.value)*60000)} : s)} onBlur={() => { if(settings) void save({learningDurationThresholdMs:settings.learningDurationThresholdMs}); }} /></div>
    </div>
    <div className="settings-chat-options">
      <div className="settings-chat-option settings-chats-field"><label htmlFor="auto-compact-project">Project patterns</label><AppSelect id="auto-compact-project" aria-label="Project patterns" className="settings-chats-control" value={selectedProject} disabled={!settings || saving} onValueChange={setSelectedProject} options={(settings?.projectOptions ?? []).map((p) => ({value:p.id,label:p.label}))} /></div>
      <div className="settings-chat-option settings-chats-field">
        {patterns.map((pattern,index) => <div key={`${pattern.value}:${index}`} className="settings-chat-pattern-row"><input className="settings-chats-control" aria-label="Task pattern" value={pattern.value} disabled={saving} onChange={(e) => setSettings((s) => { if(!s) return s; const list=[...(s.projects[selectedProject]?.taskPatterns ?? [])]; list[index]={...list[index],value:e.target.value}; return {...s,projects:{...s.projects,[selectedProject]:{label:s.projects[selectedProject]?.label ?? selectedProject,taskPatterns:list}}}; })} onBlur={() => { if(settings) updatePatterns(settings.projects[selectedProject]?.taskPatterns ?? []); }} /><span className="settings-chats-hint">{pattern.source === "learned" ? "Learned" : "Manual"}</span><button type="button" disabled={saving} onClick={() => updatePatterns(patterns.filter((_,i)=>i!==index))}>Remove</button></div>)}
        <div className="settings-chat-pattern-row"><input className="settings-chats-control" aria-label="New task pattern" placeholder="e.g. npm run build" value={newPattern} disabled={!selectedProject || saving} onChange={(e)=>setNewPattern(e.target.value)} /><button type="button" disabled={!selectedProject || !newPattern.trim() || saving} onClick={()=>{updatePatterns([...patterns,{value:newPattern.trim(),source:"manual"}]);setNewPattern("");}}>Add</button></div>
      </div>
    </div>
    <p className="settings-chats-hint" role={failed ? "alert" : undefined}>{failed ? "Could not load or save automatic compaction settings." : saving ? "Saving…" : "Project patterns are stored centrally in the pi-desk repository configuration."}</p>
  </section>;
}
