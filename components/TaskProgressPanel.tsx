"use client";

import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  parseTaskPlanLines,
  taskPlanActiveIndex,
  taskPlanProgress,
  type SubagentProgressItem,
  type TaskPlan,
  type TaskPlanItem,
  type TaskPlanStaleness,
  type TaskStatus,
} from "@/lib/task-tracker/plan";
import { initialTaskPlanFold, taskPlanFoldStep } from "@/lib/task-tracker/fold";
import { useElapsedSince } from "@/hooks/useElapsedSince";
import { AppSelect } from "./AppSelect";
import { GitCommitIcon } from "./git/git-ui";
import { LineStats, TurnWrittenFilesList, sumLineStats } from "./TurnWrittenFiles";
import type { WrittenFile } from "@/lib/turn-written-files";
import { stalledForMs } from "@/lib/chat-run-stall";
import type { AgentRunStall } from "@/hooks/useAgentSession";

/** The retired manual editor offers its status choices on the shared app-menu picker
 *  (AppSelect): the raw OS control is the shape the menu-consistency rule forbids. */
const TASK_STATUS_OPTIONS = [
  { value: "pending", label: "Upcoming" },
  { value: "in_progress", label: "In progress" },
  { value: "completed", label: "Completed" },
  { value: "blocked", label: "Blocked" },
] as const;

/** The same chevron the turn's "Edited files" header uses: it points right folded
 *  and turns a quarter turn when the card opens, so the motion is the control's answer. */
function Chevron({ className }: { className?: string }) {
  return (
    <svg className={className} width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="4.5 2.5 8 6 4.5 9.5" />
    </svg>
  );
}

/** The fold's own length, from `.task-progress-body`'s `grid-template-rows` transition in
 *  `app/native-theme.css`: a Cancelled draft is unmounted exactly this long after it closes,
 *  so the collapse is the animation and not a jump. Keep the two numbers together. */
const FOLD_MS = 220;

/** The sheet damps every transition under `prefers-reduced-motion: reduce`, so the unmount
 *  delay that lets a movement be seen must not become a stall. */
function prefersReducedMotion() {
  return typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches === true;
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

/** The row's mark. The active task wears a breathing **solid** dot (`.task-progress-mark.is-dot`),
 *  and it is the dot of the row the agent marked `in_progress` — the card's dot never moves on its
 *  own, because a dot sitting downstream of unchecked rows reads as "those rows are finished", and
 *  that is the one thing the host cannot know. So `statusMark` answers only the states that are a
 *  glyph: a check, the blocked bang, the ring. */
function statusMark(status: TaskStatus): string {
  if (status === "completed") return "✓";
  if (status === "blocked") return "!";
  return "○";
}

/** The state's words. They are never painted — the mark is the state, and a row that says
 *  `Create task plan  Completed` under a green check says it twice — and they stay the row's
 *  accessible name and its pointer tip, where "Completed" carries meaning a check cannot. */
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

/**
 * The header's stall number, counted from the moment the silence began.
 *
 * The notice's number is the silence **as of the moment it was sent**. Painted as a constant,
 * it is the report "no progress for 5min 9s" above a turn that started seconds ago — the
 * number of a silence that ended when the run answered, never growing while a real one runs.
 * This leaf counts from `stall.sinceAt`, with the announced length as its floor, and keeps the
 * interval to itself so the card is not re-rendered once a second. The mirror it counts from
 * is dropped by the hook the moment an event says the run moved, so a working conversation
 * carries no stall number at all.
 */
function StallDuration({ stall }: { stall: AgentRunStall }) {
  const silenceMs = useElapsedSince(stall.sinceAt);
  const ms = stalledForMs(stall, silenceMs);
  return (
    <span
      className="task-progress-stall-duration"
      role="status"
      title={`No progress for ${durationLabel(ms)} during ${stall.phase.replaceAll("_", " ")}. The existing Stop control remains available.`}
    >
      {durationLabel(ms)}
    </span>
  );
}

/** The row's accessible name and pointer tip: the state's words, which the mark paints and the row
 *  never repeats. */
function rowState(task: TaskPlanItem): string {
  return statusLabel(task.status);
}

/** The two numbers the card used to paint as a paragraph above the rows, kept as the active step's
 *  own. The strip made the reader read thirty words to find `39` and `3`; the numbers belong to the
 *  step they describe, so they ride at the end of that row's words — the turns on a breathing disc
 *  (the card's one running beat), the asks after it as a speaking head, the times the run was told.
 *  The sentence is not painted: it is the badge's pointer tip and its accessible name, so the
 *  meaning is one hover away and the rows stay the card's only prose.
 *  It replaces the inferred dot, whose row was a guess about *which* step was running (a dot on the
 *  10th of 10 rows beside nine hollow ones is the report "it just skips 2-9"); "the plan has not
 *  moved for 45 turns" is a fact, and it is the same fact the run is asked about. */
function stalenessTip(stale: TaskPlanStaleness): string {
  const asked = stale.asks === 0
    ? "the run has not been asked to move it yet"
    : `the run has been asked ${stale.asks} time${stale.asks === 1 ? "" : "s"} to move it`;
  return `The plan has not moved for ${stale.turns} turns — ${asked}. The checks and the count are the run's own.`;
}

/** The active step's two numbers, in one place so the row and the folded strip never drift.
 *  The expanded card wears it at the end of the active row's words; the folded card wears the
 *  same badge on the current-step strip, because folding takes nothing away from the reader —
 *  the strip is that same step the dot marks. */
function StalenessBadge({ stale }: { stale: TaskPlanStaleness }) {
  return (
    <span
      className="task-progress-item-stale"
      role="img"
      aria-label={stalenessTip(stale)}
      title={stalenessTip(stale)}
    >
      <span className="task-progress-stale-turns" aria-hidden="true">{stale.turns}</span>
      <span className="task-progress-stale-asks" aria-hidden="true">
        <span className="task-progress-stale-asks-glyph">🗣️</span>
        {stale.asks}
      </span>
    </span>
  );
}

/** One task's row. Its detail text is folded behind the small arrow after the title: a
 *  completed plan is nine rows of prose, and the reader comes for the titles first. The row
 *  opens on its own words: clicking the title (or the open description) folds the detail,
 *  and the arrow stays the keyboard-accessible control that does the same. A finished task keeps its muted ink and loses its strike: the
 *  check says done, and struck text reads as a task that was deleted. */
function TaskRow({ task, active = false, stale }: { task: TaskPlanItem; active?: boolean; stale?: TaskPlanStaleness }) {
  const [open, setOpen] = useState(false);
  const details = task.description?.trim() ?? "";
  const state = rowState(task);
  return (
    <li className={`task-progress-item task-progress-item--${task.status}${active ? " is-active" : ""}`}>
      {active
        ? <span className="task-progress-mark is-dot" role="img" aria-label={state} title={state} />
        : <span className="task-progress-mark" role="img" aria-label={state} title={state}>{statusMark(task.status)}</span>}
      <span
        className={`task-progress-item-copy${details ? " is-expandable" : ""}`}
        onClick={details ? () => setOpen((value) => !value) : undefined}
      >
        <span className="task-progress-item-line">
          <span className={`task-progress-item-title${task.status === "completed" ? " is-complete" : ""}`}>{task.title}</span>
          {/* The current step's staleness, at the end of its own words. Only the row the dot marks
              carries it: a count pinned to a step the run is not on would restate the very guess the
              dot's rule buried. */}
          {active && stale && <StalenessBadge stale={stale} />}
          {details && (
            <button
              type="button"
              className="task-progress-item-toggle"
              aria-expanded={open}
              aria-label={open ? `Hide details for ${task.title}` : `Show details for ${task.title}`}
              onClick={(event) => {
                event.stopPropagation();
                setOpen((value) => !value);
              }}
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
    </li>
  );
}

/** The header band's one-glyph controls. A card header has no room for words at a phone's
 *  width, so `Edit`, `Add task`, `Cancel` and `Save plan` are glyphs on a plate: each is a real
 *  button carrying its own `aria-label` and the `title` that spells it out on the pointer. */
/** The band's way into the plan. The bare diagonal this card shipped with was a 13px slash: one
 *  stroke with nothing around it, so at the band's size it read as a mark, not as a verb, and it
 *  rhymed with nothing on the card. This is the "edit" affordance with a body — a sheet and the
 *  pen over its corner — so the glyph says *edit this plan*, and it stays distinct from the
 *  card's own checked square (the plan) and from the chevron (the fold). */
function EditPlanIcon({ className }: { className?: string }) {
  return (
    <svg className={className} width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
      <path d="M18.375 2.625a2.121 2.121 0 1 1 3 3L12 17l-4 1 1-4 9.375-9.375Z" />
    </svg>
  );
}

/** The strip's files glyph: the "Edited files" card's own header mark — the plate with the
 *  plus and the minus — so the segment names the panel by the very glyph the panel wears. */
function FilesGlyph({ className }: { className?: string }) {
  return (
    <svg className={className} width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" aria-hidden="true">
      <rect x="1.5" y="1.5" width="11" height="11" rx="2" />
      <path d="M7 3.8v4M5 5.8h4M5 10h4" />
    </svg>
  );
}

function PlusIcon({ className }: { className?: string }) {
  return (
    <svg className={className} width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

function CloseIcon({ className }: { className?: string }) {
  return (
    <svg className={className} width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
      <path d="M6 6 18 18M18 6 6 18" />
    </svg>
  );
}

function CheckIcon({ className }: { className?: string }) {
  return (
    <svg className={className} width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m5 13 4 4L19 7" />
    </svg>
  );
}

/* The glyph in front of each editor box. The placeholders say what a box takes; the glyph says
   which *kind* of box it is at a glance, so a plan's title, one task's title and one task's
   detail are three shapes before they are three sentences. They are `aria-hidden`: the input
   carries its own `aria-label`, and a name read twice is noise for a reader with no eyes. */
function PlanFieldIcon({ className }: { className?: string }) {
  return (
    <svg className={className} width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 6h13M8 12h13M8 18h13" />
      <path d="M3.5 6h.01M3.5 12h.01M3.5 18h.01" />
    </svg>
  );
}

function TaskFieldIcon({ className }: { className?: string }) {
  return (
    <svg className={className} width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m3 6 2 2 3-3M3 15l2 2 3-3" />
      <path d="M12 6h9M12 17h9" />
    </svg>
  );
}

function DetailFieldIcon({ className }: { className?: string }) {
  return (
    <svg className={className} width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 6h16M4 12h11M4 18h7" />
    </svg>
  );
}

/** One editor box: the glyph, then the field. The plate is the *box*, so the icon sits inside
 *  the well and the input itself stays transparent — the focus ring is drawn on the box
 *  (`:focus-within`), which is the ring around the whole field, not around its words. */
function Field({ className, icon, children }: { className?: string; icon: ReactNode; children: ReactNode }) {
  return (
    <label className={`task-progress-field${className ? ` ${className}` : ""}`}>
      {icon}
      {children}
    </label>
  );
}

/** A plan cannot carry more tasks than the tracker's own ceiling. */
const MAX_PLAN_TASKS = 30;

/** The plan's editable body: the fields, and only the fields. The draft's state and its verbs
 *  live in the card's header band (beside the fold, where the card's controls are), so this
 *  reads the draft and reports every change upward. Each box carries a glyph in front of its
 *  words, and the labels live *inside* the boxes as the placeholders a plan needs when it is
 *  empty: `Plan title`, `Task title`, `Optional detail`. The row's remove plate is a red square
 *  the height of the task's box, so the thing it deletes and the thing it deletes are the same size. */
function TaskEditor({ plan, onChange, onRemoveTask }: { plan: TaskPlan; onChange: (next: TaskPlan) => void; onRemoveTask: (id: string) => void }) {
  const updateTask = (id: string, patch: Partial<TaskPlanItem>) => onChange({
    ...plan,
    tasks: plan.tasks.map((task) => task.id === id
      ? { ...task, ...patch }
      : patch.status === "in_progress" ? { ...task, status: "pending" } : task),
  });
  return (
    <div className="task-progress-editor">
      <Field icon={<PlanFieldIcon className="task-progress-field-icon" />}>
        <input aria-label="Plan title" placeholder="Plan title" value={plan.title} maxLength={160} onChange={(event) => onChange({ ...plan, title: event.target.value })} />
      </Field>
      {plan.tasks.map((task) => (
        <div className="task-progress-editor-task" key={task.id}>
          <Field icon={<TaskFieldIcon className="task-progress-field-icon" />}>
            <input aria-label="Task title" placeholder="Task title" value={task.title} maxLength={240} onChange={(event) => updateTask(task.id, { title: event.target.value })} />
          </Field>
          <AppSelect
            aria-label="Task status"
            value={task.status}
            options={TASK_STATUS_OPTIONS}
            onValueChange={(value) => updateTask(task.id, { status: value as TaskStatus })}
          />
          <button type="button" className="task-progress-editor-remove" onClick={() => onRemoveTask(task.id)} aria-label="Remove task" title="Remove task"><CloseIcon /></button>
          <Field className="task-progress-editor-description" icon={<DetailFieldIcon className="task-progress-field-icon" />}>
            <input aria-label="Task description" placeholder="Optional detail" value={task.description ?? ""} maxLength={500} onChange={(event) => updateTask(task.id, { description: event.target.value })} />
          </Field>
        </div>
      ))}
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

/** The card's stable empty list reference, for the memo pair: a chat page with the files panel
 *  switched off (or a test that passes none) must not hand the card a fresh `[]` every token. */
const EMPTY_FILES: WrittenFile[] = [];

function TaskProgressPanelBase({
  lines,
  subagents = [],
  stall = null,
  runActive = false,
  onOpenGit,
  files = EMPTY_FILES,
  filesSessionId,
  onOpenFile,
}: {
  lines: string[];
  subagents?: SubagentProgressItem[];
  stall?: AgentRunStall | null;
  /** True while this conversation has a run in flight. Run state is tracked, but never opens
   *  the panel; expansion is an explicit reader choice (see `lib/task-tracker/fold.ts`). */
  runActive?: boolean;
  /** The band's git glyph: opens the right panel's Git view on the commits log. */
  onOpenGit?: () => void;
  /** The running turn's written files — the band's second panel. The chat page keeps this
   *  reference stable (the live list is memoized at the source), as the memo pair demands. */
  files?: WrittenFile[];
  /** The conversation whose rows these are: the diff opens from its window, not the shell's. */
  filesSessionId?: string;
  onOpenFile?: (filePath: string, sessionId?: string) => void;
}) {
  const planKey = lines.join("\n");
  const plan = useMemo(() => parseTaskPlanLines(planKey ? [planKey] : []), [planKey]);
  // The card is a fixture of the conversation, never a widget that comes and goes: an
  // empty plan is a state it renders, not a reason to unmount. The conversation page owns
  // the one visibility rule that remains (a session with no plan tool shows the card only
  // when it has content) — see `planToolAvailable` in `ChatWindow`.
  const hasContent = Boolean(plan) || subagents.length > 0;
  // Each keyed session starts collapsed on its first paint. The plan may arrive on a later render,
  // but replaying that plan never changes the fold; the reader chooses when to expand it.
  const [expanded, setExpanded] = useState(() => initialTaskPlanFold(hasContent).expanded);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<TaskPlan | null>(plan);
  // The rows and the draft are one animated pair, never two boxes that trade places: the rows
  // stay in the tree (closed and inert) under a draft, and the draft leaves only after its
  // collapse has run, so Cancel and Save cross-fade the two heights instead of snapping from
  // one to the other. `editorMounted` is the fields' presence in the DOM (they stay mounted while
  // a reader folds the card mid-edit, so their values and caret survive an unfold); `editorOpen`
  // is the class that drives `0fr → 1fr`. A track mounted at `1fr` has no starting value to move
  // from, so the fields mount closed and open on the next frame — that is the pop a mount at the
  // final state is.
  const editorVisible = editing && expanded;
  const [editorMounted, setEditorMounted] = useState(editorVisible);
  const [editorOpen, setEditorOpen] = useState(editorVisible);
  useEffect(() => {
    if (editorVisible) {
      if (!editorMounted) {
        setEditorMounted(true);
        const openFrame = requestAnimationFrame(() => setEditorOpen(true));
        return () => cancelAnimationFrame(openFrame);
      }
      setEditorOpen(true);
      return;
    }
    setEditorOpen(false);
    if (editing) return;
    if (!editorMounted) return;
    // The delay exists so the collapse is seen. A reduced-motion reader gets no transition at
    // all, so the fields leave at once rather than sitting closed for 220ms.
    const fold = setTimeout(() => setEditorMounted(false), prefersReducedMotion() ? 0 : FOLD_MS);
    return () => clearTimeout(fold);
  }, [editorVisible, editorMounted, editing]);
  // The draft is the fields' model while they are on screen. Restoring it the instant editing
  // ends repaints a collapsing draft with the saved plan mid-flight, so the reset waits for the
  // fields to be gone.
  useEffect(() => {
    if (!editing && !editorMounted) setDraft(plan);
  }, [plan, editing, editorMounted]);
  // The fold belongs to the reader (`lib/task-tracker/fold.ts`). Session remounts start collapsed;
  // run starts and plan replay never reopen a card the reader has not chosen to expand.
  const foldRef = useRef(initialTaskPlanFold(hasContent));
  useEffect(() => {
    const next = taskPlanFoldStep(foldRef.current, { hasContent, runActive, editing });
    foldRef.current = next;
    setExpanded(next.expanded);
  }, [hasContent, runActive, editing]);
  // The reader's own gestures are the rule's fourth case, and they are written into the rule's
  // **state**, never only into `expanded`. A fold set on the state alone leaves `foldRef.expanded`
  // on the fold the reader left, and the next beat of the effect — the `editing` beat that opening
  // the plan editor is — writes that stale value back over the gesture. That is the pair: the edit
  // glyph on a folded band opened nothing, and Cancel folded the card back to a bare band instead of
  // leaving the expanded rows the draft replaced.
  const setFold = (next: boolean) => {
    foldRef.current = { ...foldRef.current, expanded: next };
    setExpanded(next);
  };
  const toggleFold = () => setFold(!foldRef.current.expanded);
  // The band's panel strip: the card is two panels — the conversation's plan, and the files the
  // running turn wrote — and the strip at the band's head is the switch, the file list's
  // "Names / Content" recipe in icon-only form. One card of one width carries both, so tapping a
  // segment moves the content, never the measure, and the switch reads as a slide.
  const [mode, setMode] = useState<"plan" | "files">("plan");
  const switchMode = (next: "plan" | "files") => {
    setMode(next);
    // The panel the reader switched to is the panel they want to read: it opens on the spot,
    // written through the fold's own state so the rule's next beat leaves it open.
    setFold(true);
  };
  const filesTotals = sumLineStats(files);
  // Task plans are model-authored. The panel is read-only; it never creates or edits task state.
  const canWritePlan = false;

  const displayedPlan = editing ? draft : plan;
  // The dot marks the row the plan itself says the run is on: the task the agent marked
  // `in_progress`, failing that the row after the last completed one. Nothing moves it on the host's
  // clock. The card used to walk it forward from elapsed turns, and the reader's sentence about the
  // result was exact — "it just skips 2-9 and jumps from the 1st step to the 10th" — because a dot
  // on the last row beside nine unchecked ones is read as "those nine are done". The card says what
  // the run's length actually proves instead: `stale`, below.
  const activeIndex = displayedPlan ? taskPlanActiveIndex(displayedPlan) : -1;
  const stale = editing ? undefined : displayedPlan?.stale;
  const progress = displayedPlan ? taskPlanProgress(displayedPlan) : null;
  const blockedCount = displayedPlan?.tasks.filter((task) => task.status === "blocked").length ?? 0;
  const currentStep = activeIndex >= 0 ? (displayedPlan?.tasks[activeIndex]?.title ?? "").trim() : "";
  const save = (_next: TaskPlan) => {
    // The editor is disabled; retain a harmless close handler for its unreachable markup.
    setEditing(false);
  };
  // The draft's verbs live in the header band, beside the fold, so the draft's state lives
  // here too: the editor under the band is the fields, the band is the verbs.
  const addDraftTask = () => setDraft((current) => !current || current.tasks.length >= MAX_PLAN_TASKS
    ? current
    : { ...current, tasks: [...current.tasks, { id: `manual-${Date.now()}-${current.tasks.length}`, title: "", status: "pending" }] });
  const removeDraftTask = (id: string) => setDraft((current) => current && { ...current, tasks: current.tasks.filter((task) => task.id !== id) });
  // The header's edit glyph is the card's one way into a plan, in every state: with a plan it
  // edits that plan, with none it opens the same one-row draft the empty state used to carry.
  const startEditing = () => {
    setDraft(plan ? { ...plan, tasks: plan.tasks.map((task) => ({ ...task })) } : emptyPlanDraft());
    setEditing(true);
    // A draft belongs to the plan panel: opening the editor from any state lands the reader on
    // the plan, never on a draft under the files rows.
    setMode("plan");
    // A draft behind a folded band is a draft nobody sees, so opening the editor opens the card —
    // through the fold's own state, so the rule's next beat leaves it open.
    setFold(true);
  };
  const canSaveDraft = Boolean(draft?.title.trim())
    && (draft?.tasks.length ?? 0) > 0
    && (draft?.tasks.every((task) => task.title.trim().length > 0) ?? false);

  return (
    <section className="task-progress-panel" aria-label={mode === "files" ? "Edited files" : "Task progress"}>
      <div
        className="task-progress-heading-row collapsible-card-header"
        onClick={(event) => {
          // Dedicated header controls keep their own actions; all remaining header space toggles.
          if ((event.target as HTMLElement).closest("button")) return;
          toggleFold();
        }}
      >
        {/* The panel strip takes the glyph's place at the band's head: two icon-only segments —
            the plan's checked square, the files card's plate — the file list's "Names / Content"
            strip at the band's 24px plate size. The words stay out: the band carries a meter, a
            number and the fold, and each segment is a real button with its own `aria-label` and
            `title`, and the `aria-pressed` the lit plate answers. */}
        <div className="task-progress-mode" role="group" aria-label="Card panel">
          <button
            type="button"
            className={`task-progress-mode-button task-progress-mode-plan${mode === "plan" ? " is-active" : ""}`}
            aria-pressed={mode === "plan"}
            aria-label="Task progress"
            title="Task progress"
            onClick={() => switchMode("plan")}
          >
            <PlanGlyph />
          </button>
          <button
            type="button"
            className={`task-progress-mode-button task-progress-mode-files${mode === "files" ? " is-active" : ""}`}
            aria-pressed={mode === "files"}
            aria-label="Edited files"
            title="Edited files"
            onClick={() => switchMode("files")}
          >
            <FilesGlyph />
          </button>
        </div>
        <button
          type="button"
          className="task-progress-heading"
          aria-expanded={expanded}
          onClick={toggleFold}
        >
          <span className="task-progress-heading-main">
            {/* The band speaks for both panels at once, whichever segment is lit: the plan's
                fraction, its progress bar, then the files' count and lines — `2/5 [bar] 2 files
                +40 -0`. Tapping a segment moves the body under the band; it never moves what the
                band says. The bar rides after the fraction it draws, and flexes into the room the
                band leaves; the numbers never shrink. */}
            {/* The fraction leads, in every state: a plan with no steps is `0/0`, the same number
                the band carries once steps arrive. The empty state's words belong to the body,
                never to the band. */}
            <span className="task-progress-count">{progress ? `${progress.completed}/${progress.total}` : "0/0"}</span>
            {progress && (
              <span className="task-progress-meter" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress.percent} aria-label={`${progress.percent}% complete`}>
                <span className="task-progress-meter-fill" style={{ width: `${progress.percent}%` }} />
              </span>
            )}
            {/* A stall is the header's number, not a paragraph under it: the seconds since the
                run last moved ride after the bar, in the danger ink. The phase and
                what ends the run stay in the tooltip — the band says how long, the card's Stop
                control is the verb. */}
            {stall && <StallDuration stall={stall} />}
            {files.length > 0 && (
              <>
                {/* The files panel's band number is its count, and the lines gained and lost ride
                    beside it on the card's own stats plate: the band answers "how many, how big",
                    the rows under it answer "which". */}
                <span className="task-progress-count">{files.length === 1 ? "1 file" : `${files.length} files`}</span>
                {filesTotals.counted > 0 && <LineStats added={filesTotals.added} removed={filesTotals.removed} />}
              </>
            )}
          </span>
          <span className="task-progress-heading-meta">
            {mode === "plan" && blockedCount > 0 && <span className="task-progress-blocked-count">{blockedCount} blocked</span>}
          </span>
        </button>
        {/* The band's order is the card's own: words, the plan's fraction, then its controls
            at the end of the line — and the fold last, the arrow the rightmost thing on the
            header. The arrow is the card's fold, so it is its own button and carries the
            `aria-expanded` its rotation answers. Editing takes the band over: `Add task`,
            `Cancel` and `Save plan` ride here as glyphs, the deepest plate committed last. */}
        {canWritePlan && !editing && (
          <button
            type="button"
            className="task-progress-edit"
            aria-label="Edit plan"
            title="Edit plan"
            onClick={startEditing}
          >
            <EditPlanIcon />
          </button>
        )}
        {editing && draft && (
          <>
            <button
              type="button"
              className="task-progress-editor-action"
              aria-label="Add task"
              title="Add task"
              onClick={addDraftTask}
              disabled={draft.tasks.length >= MAX_PLAN_TASKS}
            >
              <PlusIcon />
            </button>
            <button
              type="button"
              className="task-progress-editor-action"
              aria-label="Cancel editing"
              title="Cancel"
              onClick={() => setEditing(false)}
            >
              <CloseIcon />
            </button>
            <button
              type="button"
              className="task-progress-editor-action is-primary"
              aria-label="Save plan"
              title="Save plan"
              disabled={!canSaveDraft}
              onClick={() => draft && save(draft)}
            >
              <CheckIcon />
            </button>
          </>
        )}
        {onOpenGit && (
          <button
            type="button"
            className="task-progress-edit"
            aria-label="Open Git commits"
            title="Open Git commits"
            onClick={onOpenGit}
          >
            <GitCommitIcon />
          </button>
        )}
        <button
          type="button"
          className="task-progress-collapse"
          aria-expanded={expanded}
          aria-label={expanded
            ? (mode === "files" ? "Collapse edited files" : "Collapse task progress")
            : (mode === "files" ? "Expand edited files" : "Expand task progress")}
          onClick={toggleFold}
        >
          <Chevron className="task-progress-chevron" />
        </button>
      </div>
      {/* Everything under the header band is padded by this box: the band itself runs
          edge to edge so its plate carries the card's radius. */}
      <div className="task-progress-content">
        {/* The rows and the draft share one grid cell (`.task-progress-swap`): the card is as
            tall as the taller track, so a swap is a cross-fade between two heights — the closing
            rows and the opening draft overlap instead of dipping to zero and reopening. Folded,
            the rows stay mounted and the grid track closes over them (`grid-template-rows: 0fr →
            1fr` with a child that clips): the one height-to-auto transition every engine in this
            app animates, and `inert` takes the clipped rows out of the tab order. Unmounting them
            — as this card used to — is a collapse that jumps, and unmounting a draft on Cancel is
            the same jump on the way out. */}
        <div className="task-progress-swap">
          {/* A folded card still answers "what is the run doing?": while a run is in flight the
              step the dot marks rides under the band. The strip is the swap's SECOND track, mounted
              whenever the plan has an active row: expand/collapse and run start/stop flip a class,
              they never unmount it. Mounting it conditionally — as this card used to — removed 26px
              in one frame exactly when the rows track began animating, so the band dipped and rose
              mid-gesture and the composer spacer chased the flap. */}
          {currentStep && (
            <div
              className={`task-progress-body task-progress-current-fold${!expanded && runActive && mode === "plan" ? " is-open" : ""}`}
              inert={!expanded && runActive && mode === "plan" ? undefined : true}
            >
              <div className="task-progress-body-inner">
                <div className="task-progress-current" title={currentStep}>
                  <span className="task-progress-mark task-progress-current-mark" aria-hidden="true" />
                  <span className="task-progress-current-copy">{currentStep}</span>
                  {/* Folding the card must not take the two numbers away: the strip marks the same
                      step the row's dot marks, so it wears the same staleness badge. */}
                  {stale && <StalenessBadge stale={stale} />}
                </div>
              </div>
            </div>
          )}
          <div className={`task-progress-body${expanded && !editing && mode === "plan" ? " is-open" : ""}`} inert={!expanded || editing || mode !== "plan"}>
            <div className="task-progress-body-inner">
              {/* Nothing to show is a state with words. The way to start a plan is the header's
                  edit glyph, never a button in this body: the card's verbs live in its band, and
                  an empty band is one line, not a panel with a call to action in it. */}
              {!hasContent && (
                <div className="task-progress-empty">
                  <span className="task-progress-empty-copy">
                    No plan yet. During multi-step work the agent keeps its steps here.
                  </span>
                </div>
              )}
              {/* The plan's own title is the panel's first line: the band says what the card
                  is, the first line says which plan this is. */}
              {displayedPlan && <div className="task-progress-plan-title">{displayedPlan.title}</div>}
              {/* The plan left behind is the current step's two numbers, not a paragraph: see
                  `stalenessTip`. The reader cannot see the turns since the plan moved or the asks
                  spent anywhere else, and they belong to the step the run is standing on. */}
              {/* No "CURRENT" line and no live-activity list: the active task is the row whose
                  dot breathes, and the running tool with its live output is already the
                  conversation's own status line under the composer. Repeating them here made the
                  card restate the page, and it pulled the phase stream into a component that
                  showed nothing the rows did not already say. */}
              {displayedPlan && (
                <ol className="task-progress-list">
                  {displayedPlan.tasks.map((task, index) => (
                    <TaskRow
                      key={task.id}
                      task={task}
                      active={index === activeIndex}
                      stale={stale}
                    />
                  ))}
                </ol>
              )}
              {subagents.length > 0 && (
                <div className="task-progress-subagents">
                  <span className="task-progress-section-label">SUBAGENTS</span>
                  {subagents.map((item) => (
                    <div className="task-progress-subagent" key={item.sessionId}>
                      {/* A finished run is ticked, not dotted: the check is the same mark the
                          plan's own rows use, so the two lists read as one idea. */}
                      {item.status === "completed"
                        ? <span className="task-progress-subagent-mark" role="img" aria-label={subagentStatusLabel(item.status)} title={subagentStatusLabel(item.status)}>{statusMark("completed")}</span>
                        : <span className={`task-progress-subagent-dot is-${item.status}`} role="img" aria-label={subagentStatusLabel(item.status)} title={subagentStatusLabel(item.status)} />}
                      <span className="task-progress-subagent-copy">
                        <strong>{item.description}</strong>
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
          {/* The "Edited files" panel rides the rows' own cell: the strip's second segment shows
              the running turn's written files as the same rows the finished turn's card wears, in
              this card's width — one card, one measure, so a segment tap moves no edge. Folded in
              the plan panel, the card shows its current step, not the files: the strip's tap is
              what opens this panel, and it opens it full. The `task-progress-body-files` class is
              what the panel's cap rounds to a whole row (app/native-theme.css): the cap is half
              the viewport, and left alone it lands between two rows and slices the last one. */}
          <div
            className={`task-progress-body task-progress-body-files${expanded && mode === "files" ? " is-open" : ""}`}
            inert={!(expanded && mode === "files")}
          >
            <div className="task-progress-body-inner">
              {files.length === 0 && (
                <div className="task-progress-empty">
                  <span className="task-progress-empty-copy">
                    No files yet. During a running turn the files the agent writes are listed here.
                  </span>
                </div>
              )}
              {files.length > 0 && (
                <TurnWrittenFilesList files={files} sessionId={filesSessionId} onOpenFile={onOpenFile} />
              )}
            </div>
          </div>
          {/* The draft rides the rows' own clipped track, and it leaves the tree only once its
              collapse has finished: a reader who folds the card mid-edit watches the boxes close,
              and Cancel closes the fields over the same beat the rows open under them. `inert`
              keeps the clipped fields out of the tab order. */}
          {editorMounted && draft && mode === "plan" && (
            <div className={`task-progress-body${editorOpen ? " is-open" : ""}`} inert={!editorVisible}>
              <div className="task-progress-body-inner">
                <TaskEditor plan={draft} onChange={(next) => setDraft(next)} onRemoveTask={removeDraftTask} />
              </div>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

/**
 * The composer band lives inside the conversation page, and the page re-renders on every streamed
 * token. The card answers the PLAN, the subagent list, the stall and the run — none of which move
 * per token — so the plan/subagent scans and the row trees re-rendered thousands of times per
 * reply for nothing. The chat page keeps the prop references stable (the plan lines and the
 * subagent list are memoized at the source); this memo is the second half of that pair.
 */
export const TaskProgressPanel = memo(TaskProgressPanelBase);
