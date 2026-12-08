"use client";

import { useEffect, useMemo, useState } from "react";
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

/** The card's own glyph: a checked square, the plan's one idea — a task that got ticked.
 *  It sits in front of the header's words, so the band reads as the Task Progress card at a
 *  glance. Deliberately *not* `BackgroundTasksIcon` (the app's checked-list glyph): that one
 *  belongs to background shell tasks (the header chip, the task card's head, a sidebar row),
 *  and drawing it here would read as those runs, not as this conversation's plan. */
function PlanGlyph({ className }: { className?: string }) {
  return (
    <svg className={className} width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m9 11 3 3L22 4" />
      <path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11" />
    </svg>
  );
}

/** The small arrow that opens one task's detail. It points down folded and turns
 *  half a turn open, so the arrow's own angle is the row's state. */
function ChevronDown({ className }: { className?: string }) {
  return (
    <svg className={className} width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="2.5 4.5 6 8 9.5 4.5" />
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

/** One task's row. Its detail text is folded behind the small arrow after the title: a
 *  completed plan is nine rows of prose, and the reader comes for the titles first. Only the
 *  arrow opens it — clicking the title does nothing, so a row never expands under a reader
 *  who was reading the row. A finished task keeps its muted ink and loses its strike: the
 *  check and the word "Completed" say done, and struck text reads as a task that was deleted. */
function TaskRow({ task }: { task: TaskPlanItem }) {
  const [open, setOpen] = useState(false);
  const details = task.description?.trim() ?? "";
  return (
    <li className={`task-progress-item task-progress-item--${task.status}`}>
      <span className="task-progress-mark" aria-hidden="true">{statusMark(task.status)}</span>
      <span className="task-progress-item-copy">
        <span className="task-progress-item-line">
          <span className={`task-progress-item-title${task.status === "completed" ? " is-complete" : ""}`}>{task.title}</span>
          {details && (
            <button
              type="button"
              className="task-progress-item-toggle"
              aria-expanded={open}
              aria-label={open ? `Hide details for ${task.title}` : `Show details for ${task.title}`}
              onClick={() => setOpen((value) => !value)}
            >
              <ChevronDown className={`task-progress-item-chevron${open ? " is-open" : ""}`} />
            </button>
          )}
        </span>
        {details && (
          <span className={`task-progress-item-details${open ? " is-open" : ""}`} inert={!open}>
            <span className="task-progress-item-description">{details}</span>
          </span>
        )}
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
          {/* A row the reader has not written yet has nothing to add detail *to*: the empty
              plan opens as a title box, a status and a ×, and the detail box appears with the
              first word of a task. */}
          {(task.description?.trim() || task.title.trim()) && (
            <input className="task-progress-editor-description" aria-label="Task description" placeholder="Optional detail" value={task.description ?? ""} maxLength={500} onChange={(event) => updateTask(task.id, { description: event.target.value })} />
          )}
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

/** A plan the reader starts by hand: one empty row, so the editor is already in the shape
 *  a plan has to have (a title and one task) the moment they open it. */
function emptyPlanDraft(): TaskPlan {
  return {
    version: 1,
    title: "",
    tasks: [{ id: `manual-${Date.now()}`, title: "", status: "pending" }],
    updatedAt: Date.now(),
  };
}

export function TaskProgressPanel({
  lines,
  subagents = [],
  activity = null,
  stall = null,
  onSavePlan,
  canEditPlan = true,
}: {
  lines: string[];
  subagents?: SubagentProgressItem[];
  activity?: AgentPhase;
  stall?: AgentRunStall | null;
  onSavePlan?: (plan: TaskPlan) => void;
  /** False where the conversation registers no `update_plan` tool — a locked chat, a side
   *  chat — so the card never offers a plan that conversation cannot persist. */
  canEditPlan?: boolean;
}) {
  const planKey = lines.join("\n");
  const plan = useMemo(() => parseTaskPlanLines(planKey ? [planKey] : []), [planKey]);
  const [expanded, setExpanded] = useState(true);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<TaskPlan | null>(plan);
  useEffect(() => {
    if (!editing) setDraft(plan);
  }, [plan, editing]);
  // The card is a fixture of the conversation, never a widget that comes and goes: an
  // empty plan is a state it renders, not a reason to unmount. The conversation page owns
  // the one visibility rule that remains (a session with no plan tool shows the card only
  // when it has content) — see `planToolAvailable` in `ChatWindow`.
  const hasContent = Boolean(plan) || subagents.length > 0 || Boolean(activity) || Boolean(stall);
  const canWritePlan = Boolean(onSavePlan) && canEditPlan;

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
            <PlanGlyph className="task-progress-heading-icon" />
            <span className="task-progress-heading-title">Task Progress</span>
            {/* The meter lives in the band, between the words and the count, so the card's
                one number is a length and a fraction at the same glance. It flexes into the
                room the title leaves; the label and the count never shrink. */}
            {progress && (
              <span className="task-progress-meter" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress.percent} aria-label={`${progress.percent}% complete`}>
                <span className="task-progress-meter-fill" style={{ width: `${progress.percent}%` }} />
              </span>
            )}
            {progress && <span className="task-progress-count">{progress.completed}/{progress.total}</span>}
          </span>
          <span className="task-progress-heading-meta">
            {!progress && <span className="task-progress-count">No plan</span>}
            {blockedCount > 0 && <span className="task-progress-blocked-count">{blockedCount} blocked</span>}
            {runningSubagents > 0 && <span className="task-progress-count">{runningSubagents} agent{runningSubagents === 1 ? "" : "s"} running</span>}
          </span>
        </button>
        {/* The band's order is the card's own: words, the plan's fraction, then the two
            controls at the end of the line — `Edit` first, the fold last, the arrow the
            rightmost thing on the header. The arrow is the card's fold, so it is its own
            button and carries the `aria-expanded` its rotation answers. */}
        {plan && canWritePlan && !editing && (
          <button type="button" className="task-progress-edit" onClick={() => { setDraft({ ...plan, tasks: plan.tasks.map((task) => ({ ...task })) }); setEditing(true); }}>Edit</button>
        )}
        <button
          type="button"
          className="task-progress-collapse"
          aria-expanded={expanded}
          aria-label={expanded ? "Collapse task progress" : "Expand task progress"}
          onClick={() => setExpanded((value) => !value)}
        >
          <Chevron className="task-progress-chevron" />
        </button>
      </div>
      {/* Everything under the header band is padded by this box: the band itself runs
          edge to edge so its plate carries the card's radius. */}
      <div className="task-progress-content">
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
              {/* Nothing to show is a state with words, and where the conversation can write a
                  plan it carries the way to start one. */}
              {!hasContent && (
                <div className="task-progress-empty">
                  <span className="task-progress-empty-copy">
                    No plan yet. During multi-step work the agent keeps its steps here.
                  </span>
                  {canWritePlan && (
                    <button
                      type="button"
                      className="task-progress-empty-add"
                      onClick={() => { setDraft(emptyPlanDraft()); setEditing(true); }}
                    >
                      Add tasks
                    </button>
                  )}
                </div>
              )}
              {/* The plan's own title is the panel's first line: the band says what the card
                  is, the first line says which plan this is. */}
              {displayedPlan && <div className="task-progress-plan-title">{displayedPlan.title}</div>}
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
                      {/* A finished run is ticked, not dotted: the check is the same mark the
                          plan's own rows use, so the two lists read as one idea. */}
                      {item.status === "completed"
                        ? <span className="task-progress-subagent-mark" aria-hidden="true">{statusMark("completed")}</span>
                        : <span className={`task-progress-subagent-dot is-${item.status}`} />}
                      <span className="task-progress-subagent-copy">
                        <strong>{item.description}</strong>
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
