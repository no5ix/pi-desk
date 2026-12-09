/**
 * The Task Progress card's fold, as a rule with no DOM in it.
 *
 * The card lives above the composer and is keyed on the session, so **opening a conversation is a
 * fresh mount**: the panel is first mounted over an empty plan (its `lines` come from messages that
 * have not loaded yet) and then receives the plan the session already has. A card that opens itself
 * over a plan that arrives is a block of rows pushed above the composer that the reader never
 * watched appear — which is the report "when I switch to a session, the task progress expands".
 * Keying the fold on the plan's presence is therefore wrong in both directions: it opens a
 * conversation the reader only walked into, and it is the rule that re-opens a card the reader
 * folded while the plan stayed full.
 *
 * The rule is about the reader, not about the plan:
 *
 * 1. A card is **folded when it is opened** (`initialTaskPlanFold`).
 * 2. A run that the card sees start **opens** it: that is work happening under the reader's eyes.
 * 3. A plan the agent **empties** folds it: there is nothing left to read.
 * 4. Everything else is the reader's: the fold they left is kept, including over a plan that stays
 *    full, a plan that grows mid-run, and a run that ends.
 *
 * The reader's own gestures (the band, the fold chevron, the plan editor) live outside this rule —
 * they set the fold directly, and `editing` keeps the rule from moving the card under a draft.
 */

export interface TaskPlanFoldState {
  /** The plan the card had on the previous beat — the transition, not the state, is the trigger. */
  hadContent: boolean;
  /** Whether a run was in flight on the previous beat, as this card saw it. */
  wasRunning: boolean;
  /** The fold the reader is standing on. */
  expanded: boolean;
}

export interface TaskPlanFoldEvent {
  hasContent: boolean;
  runActive: boolean;
  editing: boolean;
}

/**
 * The fold a card starts with: closed, and with **no** run recorded on the previous beat. A card
 * mounted over a conversation whose run is already going is still a card the reader just walked in
 * on, and the run's plan arrives on the next beat — seeding `wasRunning: false` is what lets that
 * live run open the card it is working in, while a replayed plan (an idle session opened) never
 * opens anything.
 */
export function initialTaskPlanFold(hasContent: boolean): TaskPlanFoldState {
  return { hadContent: hasContent, wasRunning: false, expanded: false };
}

/** One beat of the fold. Pure: it never reads the DOM, the plan, or the clock. */
export function taskPlanFoldStep(state: TaskPlanFoldState, event: TaskPlanFoldEvent): TaskPlanFoldState {
  const runStarted = event.runActive && !state.wasRunning;
  const contentEmptied = state.hadContent && !event.hasContent;
  // A draft behind a band that moved is a draft the reader lost, so the rule is silent while the
  // plan editor is open; the fold's own content bookkeeping still advances.
  const expanded = event.editing ? state.expanded : runStarted ? true : contentEmptied ? false : state.expanded;
  return { hadContent: event.hasContent, wasRunning: event.runActive, expanded };
}
