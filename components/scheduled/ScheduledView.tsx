"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { refreshScheduledTasks, useScheduledTasks } from "@/hooks/useScheduledTasks";
import { useI18n } from "@/hooks/useI18n";
import { formatRelativeTime } from "@/lib/i18n/format";
import { apiErrorText, scheduledApi } from "@/lib/scheduled-tasks/client";
import type { ScheduledRun, ScheduledTaskView } from "@/lib/scheduled-tasks/types";
import { isSendLaterTask } from "@/lib/send-later";
import { AttachedImageStrip, base64ImagesToAttachedImages } from "../ComposerAttachments";
import { ScheduledRunHistory } from "./ScheduledRunHistory";
import { ScheduledTaskEditor } from "./ScheduledTaskEditor";
import { TOOL_PRESET_KEYS, canWrite, describeSchedule, formatDateTime, taskStatus } from "./scheduled-helpers";

interface Props {
  projectRoots: string[];
  /** Folder preselected for a new task. */
  defaultCwd: string | null;
  onBrowseFolder?: () => Promise<string | null>;
  /** Open a run's session in the chat view. Resolves false when the session no longer exists. */
  onOpenSession: (sessionId: string) => Promise<boolean>;
  /** The page's mode. The app header owns it (components/AppShell.tsx): the "All tasks"
   * back control rides the header's leftmost corner, so the header knows where the page
   * stands and moves it back. */
  mode: Mode;
  onModeChange: (mode: Mode) => void;
}

export type Mode = { kind: "list" } | { kind: "detail"; id: string } | { kind: "edit"; id: string | null };

/** The Scheduled page: task list, a task's detail with its run history, and the editor. */
export function ScheduledView({ projectRoots, defaultCwd, onBrowseFolder, onOpenSession, mode, onModeChange }: Props) {
  const { t, locale } = useI18n();
  const { tasks, loaded, error, schedulerOwner, schedulerOwnerInfo, schedulerOwnerKind, schedulerOwnerReason, runningTaskIds } = useScheduledTasks();
  const setMode = onModeChange;
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<ScheduledTaskView | null>(null);
  const [confirmSweep, setConfirmSweep] = useState(false);
  const rootRef = useRef<HTMLElement>(null);

  useEffect(() => { rootRef.current?.focus({ preventScroll: true }); }, []);

  const selected = mode.kind === "list" ? null : tasks.find((task) => task.id === mode.id) ?? null;
  // The task's images as previews. The task stores them as base64 (the wire format the run
  // sends), so the detail view derives the strip's preview URLs from those bytes: data URLs, so
  // there is no object URL to revoke and nothing to clean up.
  const selectedImages = useMemo(() => base64ImagesToAttachedImages(selected?.images), [selected?.images]);
  // A task that disappeared (deleted elsewhere) sends a detail view back to the list.
  const effectiveMode: Mode = mode.kind === "detail" && !selected ? { kind: "list" } : mode;
  // The report goes up with the fallback: the header's "All tasks" control reads the parent's
  // mode, so a vanished task must hide that control on the same beat it hides the detail.
  useEffect(() => {
    if (mode.kind === "detail" && !selected) onModeChange({ kind: "list" });
  }, [mode, selected, onModeChange]);

  async function act(key: string, action: () => Promise<unknown>) {
    setBusy(key);
    setActionError(null);
    try {
      await action();
      await refreshScheduledTasks();
    } catch (caught) {
      setActionError(apiErrorText(caught, t));
    } finally {
      setBusy(null);
    }
  }

  /**
   * The sweep's targets, and only these: a finished task is a one-shot whose prompt was
   * delivered (its `enabled` is off with a run behind it), so it has nothing left to fire and
   * is the clutter the reader wants gone. An active, paused, auto-paused, manual-only or
   * running row is still a task, and the sweep never touches it.
   */
  const finishedTasks = tasks.filter((task) => taskStatus(task, runningTaskIds) === "done");

  /**
   * One sweep of the finished rows. There is no bulk endpoint, so each finished task goes
   * through its own DELETE in list order: one that refuses stops the sweep and its sentence is
   * what the page shows, rather than a half-cleaned list nobody named.
   */
  async function sweepFinishedTasks() {
    const list = finishedTasks;
    setConfirmSweep(false);
    await act("sweep-finished", async () => {
      for (const task of list) await scheduledApi.remove(task.id);
    });
  }

  // A Send Later task's detail has no editor: the prompt belongs to a conversation
  // the reader already has, so the button that would open the form opens that
  // conversation instead. A missing target (deleted since scheduling) says so in
  // words, as a run's missing session does.
  async function openTargetSession(task: ScheduledTaskView) {
    if (!task.targetSessionId) return;
    setActionError(null);
    if (!(await onOpenSession(task.targetSessionId))) setActionError(t("scheduled.sessionMissing"));
  }

  async function openRun(sessionId: string, task: ScheduledTaskView, run: ScheduledRun) {
    setActionError(null);
    if (!(await onOpenSession(sessionId))) {
      // Deleted from the sidebar's menu or on disk since the run; nothing to open.
      setActionError(t("scheduled.sessionMissing"));
      return;
    }
    if (!run.seenAt) void scheduledApi.markSeen(task.id, run.runId).catch(() => undefined);
  }

  const statusLabel = (task: ScheduledTaskView) => t(`scheduled.status.${taskStatus(task, runningTaskIds)}`);
  const lastRunText = (task: ScheduledTaskView) => {
    const time = task.lastRun?.startedAt ?? task.lastRun?.scheduledFor;
    return time ? formatRelativeTime(time, locale) : t("scheduled.never");
  };
  const ownerTakeoverReady = Boolean(schedulerOwnerInfo && (!schedulerOwnerInfo.fresh || !schedulerOwnerInfo.alive));
  // Three truths about the clock, and the page says the one that is true:
  //  - the Pi SDK runtime owns the lease, so tasks fire with the web server closed (the normal case,
  //    and the one worth stating, because the reader is entitled to know a task will run at 03:00
  //    with this window shut);
  //  - this window owns it as the fallback, and `schedulerOwnerReason` says why the runtime cannot
  //    (it is not running, it is an older build, the environment chose this);
  //  - somebody else holds it - a window, another app, a process that died. That is the takeover row.
  const ownerSentence = schedulerOwner === false
    ? { short: t("scheduled.ownerNoticeShort"), long: t("scheduled.ownerNotice") }
    : schedulerOwnerKind === "runtime"
      ? { short: t("scheduled.ownerRuntimeNoticeShort"), long: t("scheduled.ownerRuntimeNotice") }
      : {
          short: t("scheduled.ownerWebNoticeShort"),
          long: t(`scheduled.ownerReason.${schedulerOwnerReason ?? "runtime-absent"}`),
        };
  const ownerPanel = schedulerOwner !== null && (
    // One quiet line; the process details are for troubleshooting, so they sit
    // behind a disclosure instead of taking half the page.
    <div
      className={`scheduled-notice scheduled-owner-notice${schedulerOwner === false ? "" : " scheduled-owner-notice--quiet"}`}
      role="status"
    >
      <div className="scheduled-owner-summary">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="9" />
          <path d="M12 8h.01M11 12h1v4h1" />
        </svg>
        <span>{ownerSentence.short}</span>
      </div>
      <details className="scheduled-owner-details">
        <summary>{t("scheduled.ownerDetailsToggle")}</summary>
        <p>{ownerSentence.long}</p>
        {schedulerOwnerInfo && (
          <p className="scheduled-mono">
            {t("scheduled.ownerDetails", {
              pid: schedulerOwnerInfo.pid,
              heartbeat: formatRelativeTime(schedulerOwnerInfo.heartbeatAt, locale),
              started: formatDateTime(schedulerOwnerInfo.startedAt, locale),
            })}
          </p>
        )}
        {schedulerOwner === false && (
          <p>{t(ownerTakeoverReady ? "scheduled.ownerTakeoverReady" : "scheduled.ownerTakeoverHint")}</p>
        )}
      </details>
      {schedulerOwner === false && (
        <div className="scheduled-owner-actions">
          <button
            type="button"
            className="scheduled-button"
            disabled={busy !== null}
            onClick={() => void act("scheduler-refresh", () => refreshScheduledTasks())}
          >
            {t("scheduled.checkAgain")}
          </button>
          {ownerTakeoverReady && (
            <button
              type="button"
              className="scheduled-button scheduled-button--primary"
              disabled={busy !== null}
              onClick={() => void act("scheduler-takeover", () => scheduledApi.takeoverScheduler())}
            >
              {busy === "scheduler-takeover" ? t("scheduled.takingOver") : t("scheduled.takeOver")}
            </button>
          )}
        </div>
      )}
    </div>
  );

  return (
    <section
      ref={rootRef}
      className="scheduled-view scheduled-view--page"
      tabIndex={-1}
      aria-label={t("scheduled.title")}
      // Esc here must not reach the global shortcut that stops the agent running behind this page.
      onKeyDown={(event) => { if (event.key === "Escape") event.preventDefault(); }}
    >
      <div className="scheduled-scroll">
      <div className="scheduled-shell">
        {effectiveMode.kind === "list" && (
          <>
            <header className="scheduled-header">
              <div>
                <h2 className="scheduled-title">{t("scheduled.title")}</h2>
                <p className="scheduled-subtitle">{t("scheduled.subtitle")}</p>
              </div>
              {/* One row: the page's own action keeps its content width, and the sweep sits at
                  the row's right edge as an icon-only plate (no text, a fill deeper than the page).
                  A broom, not a trash can: it clears the finished rows, not the list. */}
              <div className="scheduled-actions scheduled-header-actions">
                <button type="button" className="scheduled-button scheduled-button--primary" onClick={() => setMode({ kind: "edit", id: null })}>
                  {t("scheduled.new")}
                </button>
                <button
                  type="button"
                  className="scheduled-icon-button scheduled-icon-button--danger"
                  disabled={busy !== null || finishedTasks.length === 0}
                  title={t("scheduled.sweepFinished")}
                  aria-label={t("scheduled.sweepFinished")}
                  onClick={() => setConfirmSweep(true)}
                >
                  <BroomIcon />
                </button>
              </div>
            </header>
            {ownerPanel}
            {error && <p className="scheduled-error" role="alert">{t("scheduled.loadFailed", { error })}</p>}
            {!loaded && <p className="scheduled-hint">{t("scheduled.loading")}</p>}
            {loaded && !error && tasks.length === 0 && (
              <div className="scheduled-empty">
                <h3>{t("scheduled.empty.title")}</h3>
                <p>{t("scheduled.empty.body")}</p>
              </div>
            )}
            <ul className="scheduled-list">
              {tasks.map((task) => {
                const status = taskStatus(task, runningTaskIds);
                return (
                  <li key={task.id}>
                    <button type="button" className="scheduled-card" onClick={() => setMode({ kind: "detail", id: task.id })}>
                      <span className={`scheduled-status-dot scheduled-status-dot--${status}`} aria-hidden="true" />
                      <span className="scheduled-card-main">
                        <span className="scheduled-card-name">{task.name}</span>
                        <span className="scheduled-hint">{describeSchedule(task.schedule, t, locale)}</span>
                      </span>
                      <span className="scheduled-card-meta">
                        <span className={`scheduled-tag scheduled-tag--${status}`}>{statusLabel(task)}</span>
                        <span className="scheduled-hint">
                          {task.nextRunAt ? `${t("scheduled.nextRun")}: ${formatDateTime(task.nextRunAt, locale)}` : `${t("scheduled.lastRun")}: ${lastRunText(task)}`}
                        </span>
                      </span>
                      {task.unreadRuns > 0 && <span className="scheduled-unread-count" aria-label={t("sidebar.scheduledUnread", { count: task.unreadRuns })}>{task.unreadRuns}</span>}
                    </button>
                  </li>
                );
              })}
            </ul>
          </>
        )}

        {effectiveMode.kind === "edit" && (
          <>
            <button type="button" className="scheduled-back" onClick={() => setMode(selected ? { kind: "detail", id: selected.id } : { kind: "list" })}>← {selected ? selected.name : t("scheduled.back")}</button>
            <h2 className="scheduled-title">{selected ? t("scheduled.edit") : t("scheduled.new")}</h2>
            <ScheduledTaskEditor
              key={selected?.id ?? "new"}
              task={selected}
              projectRoots={projectRoots}
              defaultCwd={defaultCwd}
              onBrowseFolder={onBrowseFolder}
              onCancel={() => setMode(selected ? { kind: "detail", id: selected.id } : { kind: "list" })}
              onSaved={(saved) => {
                void refreshScheduledTasks();
                setMode({ kind: "detail", id: saved.id });
              }}
            />
          </>
        )}

        {effectiveMode.kind === "detail" && selected && (
          <>
            <header className="scheduled-header">
              <div>
                <h2 className="scheduled-title">{selected.name}</h2>
                {selected.description && <p className="scheduled-subtitle">{selected.description}</p>}
              </div>
              <div className="scheduled-actions">
                <button type="button" className="scheduled-button scheduled-button--primary" disabled={busy !== null || runningTaskIds.has(selected.id)} onClick={() => void act("run", () => scheduledApi.run(selected.id))}>
                  {busy === "run" ? t("scheduled.runStarting") : t("scheduled.runNow")}
                </button>
                {selected.schedule.kind !== "manual" && taskStatus(selected, runningTaskIds) !== "done" && (
                  <button type="button" className="scheduled-button" disabled={busy !== null} onClick={() => void act("toggle", () => scheduledApi.update(selected.id, { enabled: !selected.enabled }))}>
                    {selected.enabled ? t("scheduled.pause") : t("scheduled.resume")}
                  </button>
                )}
                {/* A Send Later row has no editor: its prompt belongs to a conversation the
                    reader already has, so this button opens that conversation instead. Every
                    other task's detail opens its editor. */}
                {isSendLaterTask(selected) && selected.targetSessionId ? (
                  <button type="button" className="scheduled-button" onClick={() => void openTargetSession(selected)}>{t("scheduled.openSession")}</button>
                ) : (
                  <button type="button" className="scheduled-button" onClick={() => setMode({ kind: "edit", id: selected.id })}>{t("scheduled.edit")}</button>
                )}
                <button type="button" className="scheduled-button scheduled-button--danger" onClick={() => setConfirmDelete(selected)}>{t("scheduled.delete")}</button>
              </div>
            </header>

            {actionError && <p className="scheduled-error" role="alert">{actionError}</p>}
            {selected.autoPausedReason && <p className="scheduled-warning" role="status">{t("scheduled.autoPaused", { reason: selected.autoPausedReason })}</p>}
            {ownerPanel}

            <dl className="scheduled-facts">
              <div><dt>{t("scheduled.field.schedule")}</dt><dd>{describeSchedule(selected.schedule, t, locale)}</dd></div>
              <div><dt>{t("scheduled.nextRun")}</dt><dd>{selected.nextRunAt ? formatDateTime(selected.nextRunAt, locale) : "—"}</dd></div>
              <div><dt>{t("scheduled.lastRun")}</dt><dd>{lastRunText(selected)}</dd></div>
              <div><dt>{t("scheduled.field.folder")}</dt><dd className="scheduled-mono">{selected.cwd}</dd></div>
              <div>
                <dt>{t("scheduled.field.tools")}</dt>
                <dd><span className={`scheduled-tag${canWrite(selected.toolPreset) ? " scheduled-tag--write" : ""}`}>{t(TOOL_PRESET_KEYS[selected.toolPreset])}</span></dd>
              </div>
              <div><dt>{t("scheduled.field.model")}</dt><dd>{selected.model ? `${selected.model.provider}/${selected.model.modelId}` : t("scheduled.model.default")}{selected.thinkingLevel ? ` · ${selected.thinkingLevel}` : ""}</dd></div>
              <div><dt>{t("scheduled.field.timeLimit")}</dt><dd>{t("scheduled.timeLimit.minutes", { count: selected.maxDurationMin })}</dd></div>
            </dl>

            <section className="scheduled-section">
              <h3 className="scheduled-section-title">{t("scheduled.field.prompt")}</h3>
              {/* The prompt's pictures, above its words, as the composer's box shows them. A
                  Send Later prompt is written in the composer with its attachments and this page
                  is the only place its task is read, so a task that carried images and showed
                  only text read as "the attachments were dropped on the way in". They are shown
                  read-only: the strip's × belongs to a box that edits the prompt, and a
                  Send Later row has no editor here. */}
              {selectedImages.length > 0 && (
                <AttachedImageStrip
                  images={selectedImages}
                  className="scheduled-prompt-attachments scheduled-prompt-attachments--detail"
                />
              )}
              <pre className="scheduled-prompt">{selected.prompt}</pre>
            </section>

            <ScheduledRunHistory task={selected} onOpenSession={(sessionId, run) => openRun(sessionId, selected, run)} />
          </>
        )}
      </div>
      </div>

      {confirmDelete && (
        <ConfirmDialog
          title={t("scheduled.deleteTitle", { name: confirmDelete.name })}
          body={t("scheduled.deleteBody")}
          confirmLabel={t("scheduled.confirmDelete")}
          onCancel={() => setConfirmDelete(null)}
          onConfirm={async () => {
            const task = confirmDelete;
            setConfirmDelete(null);
            await act("delete", () => scheduledApi.remove(task.id));
            setMode({ kind: "list" });
          }}
        />
      )}

      {confirmSweep && (
        <ConfirmDialog
          title={t("scheduled.sweepFinishedTitle")}
          body={t("scheduled.sweepFinishedBody", { count: finishedTasks.length })}
          confirmLabel={t("scheduled.confirmSweepFinished")}
          onCancel={() => setConfirmSweep(false)}
          onConfirm={() => void sweepFinishedTasks()}
        />
      )}
    </section>
  );
}

/** The broom the list header's sweep plate carries: it clears the finished rows. */
function BroomIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M20 3.5 11.5 12" />
      <path d="M9 9.5 14.5 15" />
      <path d="M9 9.5 14.5 15 9.5 20.5H3.5l2-6L9 9.5Z" />
      <path d="M11 13 7 20.5" />
      <path d="M12.8 14.8 9.6 20.5" />
    </svg>
  );
}

/** One confirm card for the page's destructive actions (a task, and the whole list). */
function ConfirmDialog({ title, body, confirmLabel, onCancel, onConfirm }: {
  title: string;
  body: string;
  confirmLabel: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useI18n();
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      onCancel();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onCancel]);

  return (
    <div className="scheduled-dialog-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onCancel(); }}>
      <div className="scheduled-dialog" role="alertdialog" aria-modal="true" aria-labelledby="scheduled-confirm-title">
        <h3 id="scheduled-confirm-title">{title}</h3>
        <p>{body}</p>
        <div className="scheduled-actions">
          <button type="button" className="scheduled-button" autoFocus onClick={onCancel}>{t("scheduled.cancel")}</button>
          <button type="button" className="scheduled-button scheduled-button--danger" onClick={onConfirm}>{confirmLabel}</button>
        </div>
      </div>
    </div>
  );
}
