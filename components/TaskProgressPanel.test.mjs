import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { TaskProgressPanel } = await jiti.import("./TaskProgressPanel.tsx");

const panelSource = readFileSync(new URL("./TaskProgressPanel.tsx", import.meta.url), "utf8");
const chatWindowSource = readFileSync(new URL("./ChatWindow.tsx", import.meta.url), "utf8");

const render = (props) => renderToStaticMarkup(React.createElement(TaskProgressPanel, props));

const planLines = (tasks, title = "Ship the fix") => [JSON.stringify({
  version: 1,
  title,
  tasks,
  updatedAt: 1_700_000_000_000,
})];

const task = (id, status, label = `Task ${id}`) => ({ id, title: label, status });

test("an empty conversation renders the card instead of nothing", () => {
  // The report: the card flashed up while the turn waited for the model (the transient
  // activity phase) and disappeared when the turn settled, because no plan existed.
  // Nothing to show is a state the card paints, never a reason to unmount it.
  const html = render({ lines: [] });
  assert.match(html, /Task Progress/);
  assert.match(html, /No plan/);
  assert.match(html, /No plan yet\. During multi-step work the agent keeps its steps here\./);
  assert.ok(html.includes("task-progress-panel"));
});

test("the empty state opens a plan from the header, not from a button in its body", () => {
  // The card's verbs live in its band. The empty state is one muted sentence: the pencil in the
  // header is the way into a plan, in every state, and it reuses the card's own editing logic.
  const writable = render({ lines: [], onSavePlan: () => {} });
  assert.match(writable, /aria-label="Edit plan"/);
  assert.match(writable, /task-progress-edit/);
  assert.doesNotMatch(writable, /Add tasks/);
  assert.doesNotMatch(writable, /task-progress-empty-add/);
  // The glyph is a sheet with a pen over its corner, not the bare diagonal this band shipped
  // with: at 13px one lone stroke read as a mark, not as a verb, and the sheet is what says the
  // verb targets the plan (and keeps the control distinct from the card's checked square).
  assert.match(panelSource, /function EditPlanIcon/);
  assert.match(panelSource, /<EditPlanIcon \/>/);
  assert.doesNotMatch(panelSource, /function PencilIcon|<PencilIcon \/>/);
});

test("a session task progress card starts collapsed until the reader opens it", () => {
  const empty = render({ lines: [], onSavePlan: () => {} });
  assert.match(empty, /aria-expanded="false"/);
  assert.doesNotMatch(empty, /aria-expanded="true"/);
  assert.doesNotMatch(empty, /task-progress-body is-open/);
  const planned = render({ lines: planLines([task("a", "in_progress", "Read the report")]), onSavePlan: () => {} });
  assert.match(planned, /aria-expanded="false"/);
  assert.doesNotMatch(planned, /task-progress-body is-open/);
  assert.match(planned, /Read the report/);
  assert.match(panelSource, /useState\(\(\) => initialTaskPlanFold\(hasContent\)\.expanded\)/);
  assert.match(panelSource, /useRef\(initialTaskPlanFold\(hasContent\)\)/);
  assert.match(panelSource, /taskPlanFoldStep\(foldRef\.current, \{ hasContent, runActive, editing \}\)/);
  assert.match(panelSource, /if \(\(event\.target as HTMLElement\)\.closest\("button"\)\) return/);
  assert.match(panelSource, /task-progress-heading-row collapsible-card-header/);
  assert.match(chatWindowSource, /key=\{session\?\.id \?\? "new-session"\}/,
    "each session remounts its card, resetting the manual fold");
  assert.match(chatWindowSource, /runActive=\{sessionBusy\}/);
});

test("the draft rides the card's animated fold instead of unmounting under it", () => {
  // Folding the card mid-edit used to drop the fields out of the tree: the collapse jumped. The
  // editor is a `0fr → 1fr` track like the rows, so the boxes close and reopen in one move.
  assert.doesNotMatch(panelSource, /expanded && editing && draft/);
  assert.match(panelSource, /editorMounted && draft && \(\n\s*<div className=\{`task-progress-body/);
  assert.match(panelSource, /inert=\{!expanded \|\| editing\}/, "the rows are clipped and inert under a draft");
  assert.match(panelSource, /inert=\{!editorVisible\}/, "the clipped fields are out of the tab order");
});

test("Cancel cross-fades the draft and the rows in one beat, not a swap of boxes", () => {
  // The report: pressing Cancel closed the panel and reopened it (a jump), because the draft
  // unmounted the instant `editing` went false. Both tracks are in the tree through the swap —
  // the rows never unmount, the draft leaves only after the fold — and they share one grid cell,
  // so the card is as tall as the taller track and the two heights cross in the same 220ms.
  assert.match(panelSource, /const editorVisible = editing && expanded;/);
  // A track mounted at `1fr` has no starting value, so the fields mount closed and open on the
  // next frame.
  assert.match(panelSource, /setEditorMounted\(true\);\n\s*const openFrame = requestAnimationFrame\(\(\) => setEditorOpen\(true\)\);/);
  // The rows are mounted in every state: closed and inert under a draft, never unmounted.
  assert.doesNotMatch(panelSource, /\{!editing && \(\n\s*<div className=\{`task-progress-body/);
  assert.match(panelSource, /className=\{`task-progress-body\$\{expanded && !editing \? " is-open" : ""\}\`\} inert=\{!expanded \|\| editing\}/);
  // The unmount waits exactly the sheet's fold, and the reduced-motion rule (no transition) must
  // not become a stall.
  assert.match(panelSource, /const FOLD_MS = 220;/);
  assert.match(panelSource, /setTimeout\(\(\) => setEditorMounted\(false\), prefersReducedMotion\(\) \? 0 : FOLD_MS\)/);
  // Folding the card mid-edit closes the fields; it does not remove them, so an unfold reopens the
  // draft the reader was typing. Only the end of the edit arms the unmount.
  assert.match(panelSource, /setEditorOpen\(false\);\n\s*if \(editing\) return;/);
  const theme = readFileSync(new URL("../app/native-theme.css", import.meta.url), "utf8");
  assert.match(theme, /grid-template-rows 220ms/, "the sheet's fold is FOLD_MS");
  assert.match(theme, /\.task-progress-swap \{[\s\S]*?display: grid;\n  align-items: start;/);
  assert.match(theme, /\.task-progress-swap > \.task-progress-body \{\n  grid-area: 1 \/ 1;/);
  // The draft's model is restored when its fields are gone, not mid-collapse.
  assert.match(panelSource, /if \(!editing && !editorMounted\) setDraft\(plan\);/);
});

test("every editor box carries a glyph and the remove plate is a red square", () => {
  const theme = readFileSync(new URL("../app/native-theme.css", import.meta.url), "utf8");
  assert.match(panelSource, /<Field icon=\{<PlanFieldIcon className="task-progress-field-icon" \/>/);
  assert.match(panelSource, /<Field icon=\{<TaskFieldIcon className="task-progress-field-icon" \/>/);
  assert.match(panelSource, /task-progress-editor-description" icon=\{<DetailFieldIcon/);
  // Same height as the task's box, and a square: width === height. Red at 30% of the app's
  // destructive ink — 70% shallower than the filled plate, so the row is marked destructive
  // without a saturated block punching through the card.
  assert.match(theme, /\.task-progress-editor-remove \{[\s\S]*?width: 30px;\s*height: 30px;/);
  assert.match(theme, /\.task-progress-editor-remove \{[\s\S]*?background: color-mix\(in srgb, var\(--danger\) 30%, transparent\);/);
  assert.match(theme, /\.task-progress-editor-task \{ display: grid; grid-template-columns: minmax\(0, 1fr\) auto 30px;/);
  // The header's pencil is a ghost of the band: no plate at rest, one only on the pointer. The
  // card's committed plate belongs to the draft's `Save plan`, not to a control always visible.
  assert.match(theme, /\.task-progress-collapse,\n\.task-progress-edit \{[\s\S]*?background: transparent;/);
  assert.doesNotMatch(theme, /\.task-progress-edit,\n\.task-progress-editor-action \{/);
});

test("a locked chat or side chat gets no write affordance in any state", () => {
  // Their session registers no `update_plan` tool (lib/rpc-manager.ts builds no Pi Desk
  // builtins for a locked chat or a side chat), so a plan offered there is a dead end:
  // the prompt would ask the model for a tool the conversation does not have.
  const empty = render({ lines: [], onSavePlan: () => {}, canEditPlan: false });
  assert.doesNotMatch(empty, /Add tasks/);
  const planned = render({
    lines: planLines([task("a", "in_progress", "Read the report")]),
    onSavePlan: () => {},
    canEditPlan: false,
  });
  assert.match(planned, /Read the report/);
  assert.doesNotMatch(planned, /aria-label="Edit plan"/);
});

test("a plan renders its rows and the header fraction; the mark is the state, never a word", () => {
  const html = render({
    lines: planLines([
      task("a", "completed", "Read the report"),
      task("b", "in_progress", "Patch the gate"),
      task("c", "blocked", "Wait on the reviewer"),
    ]),
    onSavePlan: () => {},
  });
  assert.match(html, /Ship the fix/);
  assert.match(html, /1\/3/);
  assert.match(html, /Patch the gate/);
  assert.match(html, /1 blocked/);
  // The header's write control is a glyph on a plate, not a word: its name is the label.
  assert.match(html, /aria-label="Edit plan"/);
  assert.doesNotMatch(html, /No plan/);
  // No `CURRENT` line: the active task is the row whose dot breathes, and the row itself names
  // the task — a second copy of it above the list restated the list.
  assert.doesNotMatch(html, /CURRENT/);
  // A row's state is the mark. The words stay as its accessible name and its pointer tip, where
  // "Completed" carries meaning a check cannot; painted, they repeat the glyph being looked at.
  assert.match(html, /task-progress-mark is-dot/);
  assert.match(html, /aria-label="In progress"/);
  assert.match(html, /title="In progress"/);
  for (const word of ["Completed", "In progress", "Upcoming", "Blocked"]) {
    assert.doesNotMatch(html, new RegExp(`>${word}<`), `${word} is not painted as a row's status`);
  }
});

test("a plan the run left behind is the current step's two numbers, and the dot never moves on its own", () => {
  const html = render({
    lines: [JSON.stringify({
      version: 1,
      title: "Fix three reports",
      tasks: [
        task("a", "completed", "Investigate root causes"),
        task("b", "in_progress", "Fix the queued prompt row"),
        task("c", "pending", "Run the focused tests"),
      ],
      updatedAt: 1_700_000_000_000,
      stale: { turns: 45, asks: 3 },
    })],
    onSavePlan: () => {},
  });
  // The report this replaces: a 10-step run showed a breathing dot on the last row with rows 2 to 9
  // hollow, and the reader's sentence was "it just skips 2-9 and jumps from the 1st step to the
  // 10th". A dot is never placed on a row the run has not claimed. The numbers the card proved — the
  // turns since the plan moved, and the asks spent — are the current step's own, not a paragraph.
  assert.match(html, /class="task-progress-item-stale" role="img"/);
  assert.match(html, /aria-label="The plan has not moved for 45 turns/);
  assert.match(html, /asked 3 times to move it/);
  // The turns ride on the disc, the asks after them on a speaker, and the order is the reader's:
  // the count, then the times the run was told.
  assert.match(html, /class="task-progress-stale-turns" aria-hidden="true">45<\/span>/);
  assert.match(html, /class="task-progress-stale-asks" aria-hidden="true"><span class="task-progress-stale-asks-glyph">🗣️<\/span>3<\/span>/);
  assert.ok(html.indexOf("task-progress-stale-turns") < html.indexOf("task-progress-stale-asks"));
  // Exactly one badge, and it sits on the row the dot marks — a count pinned to a step the run is
  // not on is the positional guess the dot's rule buried.
  assert.equal(html.match(/task-progress-item-stale/g)?.length, 1, "one staleness badge on the card");
  const activeRow = html.split('<li class="task-progress-item').find((row) => row.includes("is-active")) ?? "";
  assert.match(activeRow, /task-progress-item-stale/, "the numbers belong to the active row");
  // The sentence is the badge's tip, never painted prose above the rows: the reader's report was
  // that strip's words, and the two numbers inside them were the only part worth reading.
  assert.doesNotMatch(html, /class="task-progress-stale"/);
  assert.doesNotMatch(html, /a step is marked only when the run says it is/);
  // The dot sits on the row the agent marked in progress, and on one row only.
  assert.equal(html.match(/task-progress-mark is-dot/g)?.length, 1, "the run's dot is on one row only");
  assert.match(html, /class="task-progress-mark is-dot" role="img" aria-label="In progress"/);
  // No positional guess survives anywhere on the card.
  assert.doesNotMatch(html, /is-inferred|inferred from the run/);
  // The badge is a note, never a check: the count is still the run's own.
  assert.match(html, /1\/3/);
  const theme = readFileSync(new URL("../app/native-theme.css", import.meta.url), "utf8");
  assert.match(theme, /\.task-progress-stale-turns \{[\s\S]*?animation: task-progress-dot-breathe/, "the disc breathes on the card's running beat");
  assert.match(theme, /\.task-progress-stale-turns \{[\s\S]*?background: var\(--bg-selected\)/, "a neutral plate, never the stall's danger stripe");
  assert.doesNotMatch(theme, /\.task-progress-stale \{/, "the paragraph plate is gone");
  assert.doesNotMatch(theme, /is-inferred|task-progress-item-inferred/, "the inferred dot and its caption are gone");
});

test("a plan the run keeps current carries no staleness badge", () => {
  const html = render({
    lines: [JSON.stringify({
      version: 1,
      title: "Fix three reports",
      tasks: [task("a", "in_progress", "Investigate root causes"), task("b", "pending", "Run the focused tests")],
      updatedAt: 1_700_000_000_000,
    })],
    onSavePlan: () => {},
  });
  assert.doesNotMatch(html, /task-progress-item-stale/);
  assert.match(html, /class="task-progress-mark is-dot" role="img" aria-label="In progress"/);
});

test("the folded card's current-step strip carries the same staleness badge as the active row", () => {
  // The report: expanded, the active step wore its `77` and its `4` asks; folded, the strip
  // under the band showed the step's words alone — closing the card took the two numbers away.
  // The strip marks the same step the row's dot marks, so it wears the same badge.
  const html = render({
    lines: [JSON.stringify({
      version: 1,
      title: "Fix jitter",
      tasks: [task("a", "completed", "Map the feature"), task("b", "in_progress", "Find the jitter root cause")],
      updatedAt: 1_700_000_000_000,
      stale: { turns: 77, asks: 4 },
    })],
    runActive: true,
    onSavePlan: () => {},
  });
  // The card starts folded, and a run in flight rides the current step under the band.
  assert.match(html, /aria-expanded="false"/);
  const strip = (html.split('<div class="task-progress-current"')[1] ?? "").split("</div>")[0];
  assert.ok(strip, "the folded card shows the current step");
  assert.match(strip, /Find the jitter root cause/);
  assert.match(strip, /class="task-progress-item-stale" role="img"/);
  assert.match(strip, /aria-label="The plan has not moved for 77 turns/);
  assert.match(strip, /class="task-progress-stale-turns" aria-hidden="true">77<\/span>/);
  assert.match(strip, /class="task-progress-stale-asks" aria-hidden="true"><span class="task-progress-stale-asks-glyph">🗣️<\/span>4<\/span>/);
  // One component for both places, so the row and the folded strip never drift apart.
  assert.match(panelSource, /function StalenessBadge\(\{ stale \}: \{ stale: TaskPlanStaleness \}\)/);
  assert.match(panelSource, /\{stale && <StalenessBadge stale=\{stale\} \/>\}/);
});

test("the row the agent marked in progress is the dotted row, in its own filled disc", () => {
  const html = render({
    lines: planLines([
      task("a", "completed", "Investigate root causes"),
      task("b", "in_progress", "Fix the queued prompt row"),
      task("c", "pending", "Run the focused tests"),
    ]),
    onSavePlan: () => {},
  });
  assert.match(html, /class="task-progress-mark is-dot"/);
  assert.match(html, /aria-label="In progress"/);
  assert.doesNotMatch(html, /is-inferred/);
});

test("delegated agents keep their section, and the dot is the row's state", () => {
  const html = render({
    lines: [],
    subagents: [{
      sessionId: "s1",
      description: "Inspect the gate",
      profile: "explore",
      status: "running",
    }],
  });
  assert.match(html, /DELEGATED AGENTS/);
  assert.match(html, /Inspect the gate/);
  // The header counts the plan, never the agents: a running subagent is the dot on its own
  // row in Delegated agents below, and the app header carries the app-wide count.
  assert.doesNotMatch(html, /\d+ agents? running/);
  assert.match(html, /task-progress-subagent-dot is-running/);
  assert.match(html, /aria-label="Running"/);
  assert.doesNotMatch(html, />Running</);
  assert.doesNotMatch(html, />Completed</);
  // The live phase is the conversation's status line under the composer (`phaseLabel`), never a
  // second list in the card: the card takes no `activity` prop at all.
  assert.doesNotMatch(html, /CURRENT ACTIVITY/);
  // The sections are the content, so the empty-state line stays out of the way.
  assert.doesNotMatch(html, /No plan yet\./);
});

test("the running dots breathe, and the card carries no live-phase stream", () => {
  const theme = readFileSync(new URL("../app/native-theme.css", import.meta.url), "utf8");
  // One running beat for the card: the active task's dot and a live agent's dot, 1.6s, damped
  // for a reader who asks for no motion.
  assert.match(theme, /\.task-progress-mark\.is-dot::after \{[^}]*task-progress-dot-breathe/);
  assert.match(theme, /\.task-progress-subagent-dot\.is-running,[^{]*\{[^}]*task-progress-dot-breathe/);
  assert.match(theme, /@keyframes task-progress-dot-breathe/);
  assert.match(
    theme,
    /@media \(prefers-reduced-motion: reduce\) \{\s*\.task-progress-mark\.is-dot::after,\s*\.task-progress-subagent-dot \{\s*animation: none;/,
  );
  // The two blocks and the stream that fed them are gone from the card; the composer's status
  // line is the one place the running phase is read. The folded card's current-step strip
  // (`.task-progress-current`) is the card's own answer to "what is the run doing", added later
  // and pinned by the folded-strip test below — it is not part of that deleted live-phase pair.
  assert.doesNotMatch(panelSource, /AgentPhase|CURRENT ACTIVITY|task-progress-activity|task-progress-item-status/);
  assert.doesNotMatch(chatWindowSource, /activity=\{agentPhase\}/);
  assert.doesNotMatch(chatWindowSource, /const hasTaskTrackerContent = Boolean\(taskTrackerLines \|\| subagentTasks\.length \|\| agentPhase/);
  assert.match(chatWindowSource, /<WorkingPhaseLabel phase=\{agentPhase\} isCompacting=\{isCompacting\} stall=\{runStall\} t=\{t\} \/>/);
});

test("the stall number is the silence that is happening, not the notice's frozen number", () => {
  // The card's chip counts from the silence's own start, with the announced length as its
  // floor, and the interval belongs to the chip — a per-second tick that re-rendered the
  // card would re-render every task row with it.
  assert.match(panelSource, /function StallDuration\(\{ stall \}: \{ stall: AgentRunStall \}\)/);
  assert.match(panelSource, /useElapsedSince\(stall\.sinceAt\)/);
  assert.match(panelSource, /stalledForMs\(stall, silenceMs\)/);
  assert.match(panelSource, /\{stall && <StallDuration stall=\{stall\} \/>\}/);
  assert.doesNotMatch(panelSource, /durationLabel\(stall\.noProgressMs\)/,
    "nothing paints the notice's frozen number any more");

  // The server render prints the announced length: the ticking hook has not measured on the
  // first paint, and the mirror's floor is what the notice said.
  const html = render({
    lines: [],
    stall: { phase: "waiting_model", noProgressMs: 309_000, sinceAt: Date.now() - 309_000, at: Date.now() },
  });
  assert.match(html, /class="task-progress-stall-duration"/);
  assert.match(html, />5m 9s</);
});

test("the card never unmounts itself on an empty plan", () => {
  // The old early return is what made the card vanish; the visibility rule belongs to
  // the conversation page (`planToolAvailable` in ChatWindow), never to the card.
  assert.doesNotMatch(panelSource, /if \(!plan && subagents\.length === 0 && !activity && !stall\) return null;/);
  assert.doesNotMatch(panelSource, /return null;\n\}\nexport/);
});

test("a started conversation keeps the card; a fresh composer shows no card", () => {
  assert.match(chatWindowSource, /const planToolAvailable = session\?\.relation\?\.kind !== "side" && \(!chatOnly \|\| chatAccess\?\.state\.unlocked === true\);/);
  // `isEmptyNew` is the composer that has never sent a prompt: no work to track, so no card.
  // Once the session has started the card is a fixture: it survives the end of every turn.
  assert.match(chatWindowSource, /const showTaskProgress = hasTaskTrackerContent \|\| \(planToolAvailable && !isEmptyNew\);/);
  assert.match(chatWindowSource, /\{\(showTaskProgress \|\| aboveEditorWidgets\.length > 0\) && \(/);
  assert.match(chatWindowSource, /\{showTaskProgress && \(\n              <TaskProgressPanel/);
  assert.match(chatWindowSource, /canEditPlan=\{planToolAvailable\}/);
  // The content-only gate alone is gone: it is the rule that hid the card the moment a turn settled.
  assert.doesNotMatch(chatWindowSource, /\{hasTaskTrackerContent && \(/);
});

test("the card's styles are fork-sheet rules, not a stylesheet a component owns", () => {
  // Every fork rule belongs to app/native-theme.css; the card's rules sat in a component-side
  // sheet, the one shape this project forbids (and a css import a component cannot resolve).
  const theme = readFileSync(new URL("../app/native-theme.css", import.meta.url), "utf8");
  for (const name of [
    "task-progress-panel",
    "task-progress-content",
    "task-progress-heading",
    "task-progress-empty",
    "task-progress-empty-copy",
    "task-progress-field",
    "task-progress-field-icon",
    "task-progress-editor-remove",
  ]) {
    assert.ok(theme.includes(`.${name}`), `.${name} is a rule in app/native-theme.css`);
  }
  assert.doesNotMatch(panelSource, /import "\.\/[^"]+\.css";/);
  assert.throws(() => statSync(new URL("./task-progress.css", import.meta.url)));
});

test("expanding and collapsing the task progress panel does not trigger scroll anchoring", () => {
  const theme = readFileSync(new URL("../app/native-theme.css", import.meta.url), "utf8");
  // The panel animates its height inside the conversation scroller, and may itself become a
  // scrollport for long plans. Neither scroller should compensate its scroll position against
  // rows whose positions are changing on every frame of the fold.
  assert.match(theme, /\.task-progress-panel \{[\s\S]*?overflow-anchor: none;/);
  assert.match(theme, /\.task-progress-content \{\n  overflow-anchor: none;/);
});
