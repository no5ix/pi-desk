import test from "node:test";
import assert from "node:assert/strict";
import { initialTaskPlanFold, taskPlanFoldStep } from "./fold.ts";

/** Drive the rule the way the panel does: one card, one beat per render, fold sampled each beat. */
const beats = (mountedWithContent, events) => {
  let state = initialTaskPlanFold(mountedWithContent);
  const fold = [state.expanded];
  for (const event of events) {
    state = taskPlanFoldStep(state, {
      hasContent: event.hasContent,
      runActive: event.runActive ?? false,
      editing: event.editing ?? false,
    });
    fold.push(state.expanded);
  }
  return fold;
};

const foldOf = (state, event) => taskPlanFoldStep(state, event).expanded;

test("opening a conversation leaves the card folded, including over a replayed plan", () => {
  // The report: "when switch to a session, don't expand the task progress by default". The card is
  // keyed on the session and mounts while the session's messages load, so a switch is a fresh mount
  // with no plan, and the plan the conversation already has arrives on the beat after. The old rule
  // ("a card with content opens") expanded exactly that pair above the composer.
  assert.deepEqual(
    beats(false, [
      { hasContent: false, runActive: false }, // mounted while the session loads
      { hasContent: true, runActive: false },  // the session's plan replayed in from its messages
      { hasContent: true, runActive: false },
    ]),
    [false, false, false, false],
  );
  // A card mounted over a plan it never watched appear (the page finished loading after the plan
  // existed) is the same news: folded.
  assert.deepEqual(beats(true, [{ hasContent: true, runActive: false }]), [false, false]);
});

test("a run the card sees start opens it, and its plan keeps it open", () => {
  // The first prompt in a new conversation: the card mounts with the composer, the reader's run
  // starts, and the task-tracker extension publishes its starter plan before the model works.
  assert.deepEqual(
    beats(false, [
      { hasContent: false, runActive: false }, // the composer before the send
      { hasContent: false, runActive: true },   // the reader's prompt is running
      { hasContent: true, runActive: true },    // the run's plan arrives
      { hasContent: true, runActive: true },    // a task moves to in_progress
      { hasContent: true, runActive: false },   // the run settles
    ]),
    [false, false, true, true, true, true],
  );
  // A conversation switched to while its run is in flight is a live run the reader walked in on.
  assert.equal(foldOf(initialTaskPlanFold(true), { hasContent: true, runActive: true, editing: false }), true);
});

test("the reader's fold stands through a plan that stays full, grows, and a run that ends", () => {
  // The rule that made the old behaviour defensible, kept: a reader who folded a card full of rows
  // is never re-opened under by the plan updating inside the fold.
  const readerOpened = { hadContent: true, wasRunning: false, expanded: true };
  assert.equal(foldOf(readerOpened, { hasContent: true, runActive: false, editing: false }), true);
  const readerFolded = { hadContent: true, wasRunning: false, expanded: false };
  assert.equal(foldOf(readerFolded, { hasContent: true, runActive: false, editing: false }), false);
  // A plan that grows with the run already going is not a run starting: no re-opening.
  assert.equal(foldOf({ hadContent: true, wasRunning: true, expanded: false }, { hasContent: true, runActive: true, editing: false }), false);
  // The run ends and the card keeps the fold the reader left, so a finished plan stays readable.
  assert.equal(foldOf({ hadContent: true, wasRunning: true, expanded: true }, { hasContent: true, runActive: false, editing: false }), true);
});

test("a plan the agent empties folds the card, and a draft's band is never moved", () => {
  const open = { hadContent: true, wasRunning: false, expanded: true };
  assert.equal(foldOf(open, { hasContent: false, runActive: false, editing: false }), false);
  // A draft behind a band that moved is a draft the reader lost.
  assert.equal(foldOf(open, { hasContent: true, runActive: true, editing: true }), true);
  const folded = { hadContent: true, wasRunning: false, expanded: false };
  assert.equal(foldOf(folded, { hasContent: false, runActive: false, editing: true }), false);
});
