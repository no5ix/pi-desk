"use client";

import { useI18n } from "@/hooks/useI18n";

export type TasksMode = "list" | "calendar";

interface Props {
  mode: TasksMode;
  onModeChange: (mode: TasksMode) => void;
}

/** The calendar page's mark: the month sheet with its two hangers and the rule under them,
 * drawn in the app's stroke style (fill none, stroke 2, round caps) like every header glyph. */
function CalendarModeIcon({ size = 14, className }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <rect x="3" y="4" width="18" height="18" rx="2" />
      <path d="M16 2v4M8 2v4M3 10h18" />
    </svg>
  );
}

/** The list mode's mark: three rows with leading ticks — a list of sessions. The switch
 * draws its two modes (list rows, month sheet), never the page's own pulse: that glyph is
 * the centred title right beside the switch, and repeating it inside the switch would make
 * one drawing name two things. */
function ListModeIcon({ size = 14, className }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01" />
    </svg>
  );
}

/**
 * The Tasks / Calendar switch. It rides the app header's **leftmost corner** as a direct
 * child of the bar (components/AppShell.tsx), while the page's glyph and word stay centred
 * over the bar like every other page. The two modes are drawn, not written: the list rows
 * and the month sheet. Each button keeps its word as the accessible name and the tip, so
 * the control reads the same to a screen reader and to a finger that holds it.
 */
export function TasksModeSwitch({ mode, onModeChange }: Props) {
  const { t } = useI18n();
  const listLabel = t("tasks.mode.list");
  const calendarLabel = t("tasks.mode.calendar");
  return (
    <div className="task-seg is-small app-topbar-tasks-mode" role="group" aria-label={t("tasks.modeLabel")}>
      <button
        type="button"
        aria-pressed={mode === "list"}
        aria-label={listLabel}
        title={listLabel}
        onClick={() => onModeChange("list")}
      >
        <ListModeIcon size={14} />
      </button>
      <button
        type="button"
        aria-pressed={mode === "calendar"}
        aria-label={calendarLabel}
        title={calendarLabel}
        onClick={() => onModeChange("calendar")}
      >
        <CalendarModeIcon size={14} />
      </button>
    </div>
  );
}
