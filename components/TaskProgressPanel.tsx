"use client";

import { useEffect, useMemo, useState } from "react";
import "./task-progress.css";
import {
  parseTaskPlanLines,
  taskPlanProgress,
  type SubagentProgressItem,
  type TaskPlan,
  type TaskPlanItem,
  type TaskStatus,
} from "@/lib/task-tracker/plan";
import type { AgentPhase, AgentRunStall } from "@/hooks/useAgentSession";

/** The same chevron the turn's "Edited files" header uses: it points right folded
 *  and turns a quarter turn when the card opens, so the motion is the control's answer. */
function Chevron({ className }: { className?: string }) {
  return (
    <svg className={className} width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="4.5 2.5 8 6 4.5 9.5" />
    </svg>
  );
}

function statusMark(status: TaskStatus): string {
  if (status === "completed") return "✓";
  if (status === "in_progress") return "●";
  if (status === "blocked") return "!";
  return "○";
}

function statusLabel(status: TaskStatus): string {
  if (status === "completed") return "Completed";
  if (status === "in_progress") return "In progress";
  if (status === "blocked") return "Blocked";
  return "Upcoming";
}

function subagentStatusLabel(status: SubagentProgressItem["status"]): string {
  if (status === "completed") return "Completed";
  if (status === "failed") return "Failed";
  if (status === "aborted") return "Stopped";
  if (status === "interrupted") return "Interrupted";
  if (status === "queued") return "Queued";
  return status === "starting" ? "Starting" : "Running";
}

function durationLabel(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function TaskRow({ task }: { task: TaskPlanItem }) {
  return (
    <li className={`task-progress-item task-progress-item--${task.status}`}>
      <span className="task-progress-mark" aria-hidden="true">{statusMark(task.status)}</span>
      <span className="task-progress-item-copy">
        <span className={`task-progress-item-title${task.status === "completed" ? " is-complete" : ""}`}>{task.title}</span>
        {task.description && <span className="task-progress-item-description">{task.description}</span>}
      </span>
      <span className="task-progress-item-status">{statusLabel(task.status)}</span>
    </li>
  );
}

function TaskEditor({ plan, onCancel, onSave }: { plan: TaskPlan; onCancel: () => void; onSave: (plan: TaskPlan) => void }) {
  const [draft, setDraft] = useState<TaskPlan>(() => ({ ...plan, tasks: plan.tasks.map((task) => ({ ...task })) }));
  const updateTask = (id: string, patch: Partial<TaskPlanItem>) => setDraft((current) => ({
    ...current,
    tasks: current.tasks.map((task) => task.id === id
      ? { ...task, ...patch }
      : patch.status === "in_progress" ? { ...task, status: "pending" } : task),
  }));
  const addTask = () => {
    if (draft.tasks.length >= 30) return;
    const id = `manual-${Date.now()}-${draft.tasks.length}`;
    setDraft((current) => ({ ...current, tasks: [...current.tasks, { id, title: "", status: "pending" }] }));
  };
  const removeTask = (id: string) => setDraft((current) => ({ ...current, tasks: current.tasks.filter((task) => task.id !== id) }));
  const valid = draft.title.trim().length > 0 && draft.tasks.length > 0 && draft.tasks.every((task) => task.title.trim().length > 0);
  return (
    <div className="task-progress-editor">
      <label className="task-progress-editor-label">
        Plan title
        <input value={draft.title} maxLength={160} onChange={(event) => setDraft((current) => ({ ...current, title: event.target.value }))} />
      </label>
      {draft.tasks.map((task) => (
        <div className="task-progress-editor-task" key={task.id}>
          <input aria-label="Task title" value={task.title} maxLength={240} onChange={(event) => updateTask(task.id, { title: event.target.value })} />
          <select aria-label="Task status" value={task.status} onChange={(event) => updateTask(task.id, { status: event.target.value as TaskStatus })}>
            <option value="pending">Upcoming</option>
            <option value="in_progress">In progress</option>
            <option value="completed">Completed</option>
            <option value="blocked">Blocked</option>
          </select>
          <button type="button" className="task-progress-editor-remove" onClick={() => removeTask(task.id)} aria-label="Remove task">×</button>
          <input className="task-progress-editor-description" aria-label="Task description" placeholder="Optional detail" value={task.description ?? ""} maxLength={500} onChange={(event) => updateTask(task.id, { description: event.target.value })} />
        </div>
      ))}
      <div className="task-progress-editor-actions">
        <button type="button" onClick={addTask} disabled={draft.tasks.length >= 30}>Add task</button>
        <span />
        <button type="button" onClick={onCancel}>Cancel</button>
        <button type="button" className="is-primary" disabled={!valid} onClick={() => onSave(draft)}>Save plan</button>
      </div>
      <p className="task-progress-editor-hint">Saving asks the agent to persist these changes with its task-plan tool.</p>
    </div>
  );
}

export function TaskProgressPanel({
  lines,
  subagents = [],
  activity = null,
  stall = null,
  onSavePlan,
}: {
  lines: string[];
  subagents?: SubagentProgressItem[];
  activity?: AgentPhase;
  stall?: AgentRunStall | null;
  onSavePlan?: (plan: TaskPlan) => void;
}) {
  const planKey = lines.join("\n");
  const plan = useMemo(() => parseTaskPlanLines(planKey ? [planKey] : []), [planKey]);
  const [expanded, setExpanded] = useState(true);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<TaskPlan | null>(plan);
  useEffect(() => {
    if (!editing) setDraft(plan);
  }, [plan, editing]);
  if (!plan && subagents.length === 0 && !activity && !stall) return null;

  const displayedPlan = editing ? draft : plan;
  const progress = displayedPlan ? taskPlanProgress(displayedPlan) : null;
  const activeTask = displayedPlan?.tasks.find((task) => task.status === "in_progress");
  const blockedCount = displayedPlan?.tasks.filter((task) => task.status === "blocked").length ?? 0;
  const runningSubagents = subagents.filter((item) => ["starting", "queued", "running"].includes(item.status)).length;
  const save = (next: TaskPlan) => {
    onSavePlan?.(next);
    setEditing(false);
  };

  return (
    <section className="task-progress-panel" aria-label="Task progress">
      <div className="task-progress-heading-row collapsible-card-header">
        <button
          type="button"
          className="task-progress-heading"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          <span className="task-progress-heading-main">
            <span className="task-progress-heading-title">{plan?.title ?? "Task progress"}</span>
            {progress && <span className="task-progress-count">{progress.completed}/{progress.total}</span>}
          </span>
          <span className="task-progress-heading-meta">
            {blockedCount > 0 && <span className="task-progress-blocked-count">{blockedCount} blocked</span>}
            {runningSubagents > 0 && <span className="task-progress-count">{runningSubagents} agent{runningSubagents === 1 ? "" : "s"} running</span>}
            <Chevron className="task-progress-chevron" />
          </span>
        </button>
        {plan && onSavePlan && !editing && (
          <button type="button" className="task-progress-edit" onClick={() => { setDraft({ ...plan, tasks: plan.tasks.map((task) => ({ ...task })) }); setEditing(true); }}>Edit</button>
        )}
      </div>
      {/* Everything under the header band is padded by this box: the band itself runs
          edge to edge so its plate carries the card's radius. */}
      <div className="task-progress-content">
        {progress && (
          <div className="task-progress-meter" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress.percent} aria-label={`${progress.percent}% complete`}>
            <span className="task-progress-meter-fill" style={{ width: `${progress.percent}%` }} />
          </div>
        )}
        {stall && (
          <div className="task-progress-stall" role="status">
            <strong>Session may be stalled</strong>
            <span>No progress for {durationLabel(stall.noProgressMs)} during {stall.phase.replaceAll("_", " ")}. The existing Stop control remains available.</span>
          </div>
        )}
        {/* Folded, the rows stay mounted and the grid track closes over them
            (`grid-template-rows: 0fr → 1fr` with a child that clips): the one height-to-auto
            transition every engine in this app animates, and `inert` takes the clipped rows
            out of the tab order. Unmounting them — as this card used to — is a collapse
            that jumps. */}
        {!editing && (
          <div className={`task-progress-body${expanded ? " is-open" : ""}`} inert={!expanded}>
            <div className="task-progress-body-inner">
              {activeTask && (
                <div className="task-progress-current">
                  <span className="task-progress-current-label">CURRENT</span>
                  <span>{activeTask.title}</span>
                </div>
              )}
              {activity && (
                <div className="task-progress-activity">
                  <span className="task-progress-section-label">CURRENT ACTIVITY</span>
                  {activity.kind === "running_tools"
                    ? activity.tools.map((tool) => (
                        <div className="task-progress-activity-row" key={tool.id}>
                          <span>{tool.name}</span>
                          {tool.progress && <span>{tool.progress}</span>}
                        </div>
                      ))
                    : <div className="task-progress-activity-row">{activity.kind === "running_command" ? "Running command" : "Waiting for model response"}</div>}
                </div>
              )}
              {displayedPlan && (
                <ol className="task-progress-list">
                  {displayedPlan.tasks.map((task) => <TaskRow key={task.id} task={task} />)}
                </ol>
              )}
              {subagents.length > 0 && (
                <div className="task-progress-subagents">
                  <span className="task-progress-section-label">DELEGATED AGENTS</span>
                  {subagents.map((item) => (
                    <div className="task-progress-subagent" key={item.sessionId}>
                      <span className={`task-progress-subagent-dot is-${item.status}`} />
                      <span className="task-progress-subagent-copy">
                        <strong>{item.description}</strong>
                        <small>{item.profile}</small>
                      </span>
                      <span className="task-progress-item-status">{subagentStatusLabel(item.status)}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
        {expanded && editing && draft && <TaskEditor plan={draft} onCancel={() => setEditing(false)} onSave={save} />}
      </div>
    </section>
  );
}
