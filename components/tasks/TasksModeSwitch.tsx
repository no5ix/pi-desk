"use client";

import { useI18n } from "@/hooks/useI18n";

export type TasksMode = "list" | "calendar";

interface Props {
  mode: TasksMode;
  onModeChange: (mode: TasksMode) => void;
}

/**
 * The Tasks / Calendar switch. It lives in the app header's centred page-title row
 * (components/AppShell.tsx): the header names the page and switches its two modes in one
 * stroke, the switch sits in the same place in both modes, and the row under it is the
 * page's own toolbar with nothing borrowed into it.
 */
export function TasksModeSwitch({ mode, onModeChange }: Props) {
  const { t } = useI18n();
  return (
    <div
      className="task-seg is-small app-topbar-tasks-mode"
      role="group"
      aria-label={t("tasks.modeLabel")}
    >
      <button type="button" aria-pressed={mode === "list"} onClick={() => onModeChange("list")}>
        {t("tasks.mode.list")}
      </button>
      <button type="button" aria-pressed={mode === "calendar"} onClick={() => onModeChange("calendar")}>
        {t("tasks.mode.calendar")}
      </button>
    </div>
  );
}
