"use client";

import { useState } from "react";
import "./task-progress.css";
import { parseTaskPlanLines, taskPlanProgress, type TaskPlanItem, type TaskStatus } from "@/lib/task-tracker/plan";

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

export function TaskProgressPanel({ lines }: { lines: string[] }) {
  const plan = parseTaskPlanLines(lines);
  const [expanded, setExpanded] = useState(true);
  if (!plan) return null;

  const progress = taskPlanProgress(plan);
  const activeTask = plan.tasks.find((task) => task.status === "in_progress");
  const blockedCount = plan.tasks.filter((task) => task.status === "blocked").length;

  return (
    <section className="task-progress-panel" aria-label="Task progress">
      <button
        type="button"
        className="task-progress-heading"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
      >
        <span className="task-progress-heading-main">
          <span className="task-progress-heading-title">{plan.title}</span>
          <span className="task-progress-count">{progress.completed}/{progress.total}</span>
        </span>
        <span className="task-progress-heading-meta">
          {blockedCount > 0 && <span className="task-progress-blocked-count">{blockedCount} blocked</span>}
          <span className="task-progress-chevron" aria-hidden="true">{expanded ? "⌃" : "⌄"}</span>
        </span>
      </button>
      <div className="task-progress-meter" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress.percent} aria-label={`${progress.percent}% complete`}>
        <span className="task-progress-meter-fill" style={{ width: `${progress.percent}%` }} />
      </div>
      {expanded && (
        <>
          {activeTask && (
            <div className="task-progress-current">
              <span className="task-progress-current-label">CURRENT</span>
              <span>{activeTask.title}</span>
            </div>
          )}
          <ol className="task-progress-list">
            {plan.tasks.map((task) => <TaskRow key={task.id} task={task} />)}
          </ol>
        </>
      )}
    </section>
  );
}
