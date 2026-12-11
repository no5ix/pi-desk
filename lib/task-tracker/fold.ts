/**
 * The Task Progress card's fold, as a rule with no DOM in it.
 *
 * The card is keyed on the session, so each conversation gets a fresh fold state. Every session
 * starts collapsed, including while its messages and plan are loading. Replaying a saved plan or
 * starting a run must never open the card; only an explicit reader gesture does that.
 *
 * The rule is about the reader, not about the plan:
 *
 * 1. A session always starts **collapsed** (`initialTaskPlanFold`), whether it has a plan yet or
 *    not. Switching sessions remounts the card and resets this state.
 * 2. A run starting never opens the card: background updates must not override the reader's fold.
 * 3. A plan becoming empty may fold an open card; a plan arriving or growing never opens one.
 * 4. Everything else is the reader's: only their explicit header gesture opens or closes it.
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
 * The fold a card starts with: **collapsed**, with no run recorded on the previous beat. The
 * first paint is folded even while a session's messages and plan are replayed. A run already in
 * flight, or one that starts later, is never a reason to open the card.
 */
export function initialTaskPlanFold(hasContent: boolean): TaskPlanFoldState {
  return { hadContent: hasContent, wasRunning: false, expanded: false };
}

/** One beat of the fold. Pure: it never reads the DOM, the plan, or the clock. */
export function taskPlanFoldStep(state: TaskPlanFoldState, event: TaskPlanFoldEvent): TaskPlanFoldState {
  const contentEmptied = state.hadContent && !event.hasContent;
  // A draft behind a band that moved is a draft the reader lost, so the rule is silent while the
  // plan editor is open; the fold's own content bookkeeping still advances.
  const expanded = event.editing || !contentEmptied ? state.expanded : false;
  return { hadContent: event.hasContent, wasRunning: event.runActive, expanded };
}
