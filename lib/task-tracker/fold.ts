/**
 * The Task Progress card's fold, as a rule with no DOM in it.
 *
 * The card lives above the composer and is keyed on the session, so **opening a conversation is a
 * fresh mount**: the panel is first mounted over an empty plan (its `lines` come from messages that
 * have not loaded yet) and then receives the plan the session already has. The fold therefore
 * cannot be a value the page writes once the plan lands: a card mounted folded and opened on the
 * beat its conversation's plan arrives **expands** rows above the composer a moment after the
 * conversation rendered — the report "when I switch to a session, the task progress panel should
 * already be open, right now it starts expanding after the session opens". The open belongs to the
 * first paint, so the birth state is open (`initialTaskPlanFold`) and the plan that arrives on a
 * later beat walks into a track that is already `1fr`: its rows are painted, and nothing moves.
 *
 * The rule is about the reader, not about the plan:
 *
 * 1. A card is **open when it is opened** (`initialTaskPlanFold`): the reader walking into a
 *    conversation came for its plan, and the card is there already open, not animated open.
 * 2. A run that the card sees start **opens** it: that is work happening under the reader's eyes,
 *    and it re-opens a card the reader had folded over the plan that run is working in.
 * 3. A plan the agent **empties** folds it: there is nothing left to read.
 * 4. Everything else is the reader's: the fold they left is kept, including over a plan that stays
 *    full, a plan that grows mid-run, and a run that ends. This is the anti-flap half — the plan
 *    has content the whole time, and it never moves the card the reader folded.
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
 * The fold a card starts with: **open**, and with **no** run recorded on the previous beat. The
 * open is the card's birth state, so the panel's first paint carries it (`useState` starts here)
 * and no beat of the effect has to write it — that pair, folded at the mount and opened on a later
 * beat, is the expansion the reader sees land after the conversation. `wasRunning: false` is the
 * seed that lets a run in flight in the conversation the reader walked into open a card the reader
 * had folded, and it is never a trigger for the card's own opening.
 */
export function initialTaskPlanFold(hasContent: boolean): TaskPlanFoldState {
  return { hadContent: hasContent, wasRunning: false, expanded: true };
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
