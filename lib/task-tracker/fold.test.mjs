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

test("opening a conversation opens the card, and its replayed plan keeps it open", () => {
  // The report: "when I switch to a session, the task progress panel should already be open — right
  // now it starts expanding after the session opens". The card is keyed on the session and mounts
  // while that session's messages load, so a switch is a fresh mount and the conversation's own plan
  // arrives on the beat after. The open is the mount's own state — the FIRST paint is expanded, and
  // the plan landing moves no track (a card mounted folded and opened on that beat is the expansion
  // that lands after the conversation rendered).
  assert.deepEqual(
    beats(false, [
      { hasContent: false, runActive: false }, // mounted while the session loads
      { hasContent: true, runActive: false },  // the session's plan replayed in from its messages
      { hasContent: true, runActive: false },
    ]),
    [true, true, true, true],
  );
  // A card mounted over a plan that already existed (the page finished loading after the plan
  // landed) is open on its first paint too — the reader walking in came for that plan.
  assert.deepEqual(beats(true, [{ hasContent: true, runActive: false }]), [true, true]);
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
    [true, true, true, true, true, true],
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
