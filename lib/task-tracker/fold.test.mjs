import test from "node:test";
import assert from "node:assert/strict";
import { initialTaskPlanFold, taskPlanFoldStep } from "./fold.ts";

const foldOf = (state, event) => taskPlanFoldStep(state, event).expanded;

test("every session starts collapsed while its messages and plan load", () => {
  let state = initialTaskPlanFold(false);
  assert.equal(state.expanded, false);
  state = taskPlanFoldStep(state, { hasContent: true, runActive: false, editing: false });
  assert.equal(state.expanded, false, "replaying a saved plan must not open the panel");
  state = taskPlanFoldStep(state, { hasContent: true, runActive: true, editing: false });
  assert.equal(state.expanded, false, "switching into a running session must not open it");
  state = initialTaskPlanFold(true);
  assert.equal(state.expanded, false, "a session first rendered with a plan is also collapsed");
});

test("a run starting or ending never overrides the reader fold", () => {
  const folded = { hadContent: true, wasRunning: false, expanded: false };
  assert.equal(foldOf(folded, { hasContent: true, runActive: true, editing: false }), false);
  const open = { hadContent: true, wasRunning: false, expanded: true };
  assert.equal(foldOf(open, { hasContent: true, runActive: true, editing: false }), true);
  assert.equal(foldOf({ ...open, wasRunning: true }, { hasContent: true, runActive: false, editing: false }), true);
});

test("plan updates preserve the reader choice; an emptied plan may fold", () => {
  const folded = { hadContent: true, wasRunning: true, expanded: false };
  assert.equal(foldOf(folded, { hasContent: true, runActive: true, editing: false }), false);
  assert.equal(foldOf(folded, { hasContent: false, runActive: false, editing: false }), false);
  const open = { hadContent: true, wasRunning: false, expanded: true };
  assert.equal(foldOf(open, { hasContent: true, runActive: false, editing: false }), true);
  assert.equal(foldOf(open, { hasContent: false, runActive: false, editing: false }), false);
});

test("an open editor protects its fold from background plan and run updates", () => {
  const open = { hadContent: true, wasRunning: false, expanded: true };
  assert.equal(foldOf(open, { hasContent: true, runActive: true, editing: true }), true);
  const folded = { hadContent: true, wasRunning: false, expanded: false };
  assert.equal(foldOf(folded, { hasContent: false, runActive: false, editing: true }), false);
});
