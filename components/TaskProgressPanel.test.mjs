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

test("a card with nothing to read is folded by default; a card with a plan opens", () => {
  const empty = render({ lines: [], onSavePlan: () => {} });
  assert.match(empty, /aria-expanded="false"/);
  assert.doesNotMatch(empty, /aria-expanded="true"/);
  const planned = render({ lines: planLines([task("a", "in_progress", "Read the report")]), onSavePlan: () => {} });
  assert.match(planned, /aria-expanded="true"/);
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

test("a plan renders its rows, its current task and the header fraction", () => {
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
  assert.match(html, /CURRENT/);
  assert.match(html, /Patch the gate/);
  assert.match(html, /1 blocked/);
  // The header's write control is a glyph on a plate, not a word: its name is the label.
  assert.match(html, /aria-label="Edit plan"/);
  assert.doesNotMatch(html, /No plan/);
});

test("activity and delegated agents keep their sections in an empty-plan card", () => {
  const html = render({
    lines: [],
    activity: { kind: "running_tools", tools: [{ id: "t1", name: "read", progress: "src/a.ts" }] },
    subagents: [{
      sessionId: "s1",
      description: "Inspect the gate",
      profile: "explore",
      status: "running",
    }],
  });
  assert.match(html, /CURRENT ACTIVITY/);
  assert.match(html, /read/);
  assert.match(html, /DELEGATED AGENTS/);
  assert.match(html, /Inspect the gate/);
  assert.match(html, /1 agent running/);
  // The sections are the content, so the empty-state line stays out of the way.
  assert.doesNotMatch(html, /No plan yet\./);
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
