/**
 * The selected-text toolbar's open/dismiss state machine, kept apart from the
 * React tree so the phone's gestures can be pinned as plain event sequences.
 *
 * Two rules, and the phone taught both of them:
 *
 * 1. The strip lives while the page has a selection to quote. So everything that
 *    ends that selection ends the strip: a pointer that went down outside it, a
 *    gesture that took the pointer over, the selection collapsing on its own, a
 *    scroll of the text under it, Escape, and a bound for the case where the
 *    browser hands the page nothing at all.
 *
 * 2. The page's selection is cleared by **one** event: the release of a pointer
 *    that went down outside the strip and never moved. iOS Safari cancels the
 *    pointer the moment its own selection gesture takes over, and auto-scrolls
 *    near the text's edges, so a `pointercancel` and a `scroll` land *mid-drag*.
 *    Clearing the selection there wipes the range the reader is dragging, which
 *    is the report "I can't drag to select". Only a tap is finished by the time
 *    it releases, and only then is it the page's own business.
 *
 * Not clearing on an outside tap is the other half of the same bug: iOS keeps a
 * long-press selection alive under a tap, so the strip's capture reads that same
 * surviving selection on the tap's own `pointerup` and the strip reopens in the
 * gesture that closed it. A dismissal therefore stamps `suppressUntil`, and the
 * capture stays quiet for `QUOTE_RECAPTURE_SUPPRESS_MS` after it.
 *
 * "Quote" never clears: inserting the quote focuses the composer, which already
 * collapses the page selection, and `removeAllRanges()` afterwards also clears
 * the composer's own selection and drops its caret to offset 0 (upstream #1319).
 */

/** How long a dismissal keeps the capture quiet, so the releasing gesture cannot
 *  reopen the strip on the selection it just cleared. */
export const QUOTE_RECAPTURE_SUPPRESS_MS = 400;

/** The bound for a browser that delivers no dismissal event at all (Safari can
 *  swallow the tap that closes its own selection callout). */
export const QUOTE_TOOLBAR_AUTOHIDE_MS = 8000;

/** How far a pointer may travel and still count as a tap. Past this the gesture
 *  is a drag, and a drag must never touch the page's selection. */
export const TAP_MOVE_SLOP_PX = 10;

export type ToolbarDismissEvent =
  | { type: "pointerdown"; pointerId: number; x: number; y: number; insideToolbar: boolean; inputOpen: boolean }
  | { type: "pointermove"; pointerId: number; x: number; y: number }
  | { type: "pointerup"; pointerId: number; insideToolbar: boolean; inputOpen: boolean }
  | { type: "pointercancel"; pointerId: number }
  | { type: "selectionchange"; selectionGone: boolean; inputOpen: boolean }
  | { type: "scroll"; insideToolbar: boolean; inputOpen: boolean }
  | { type: "autohide"; inputOpen: boolean }
  | { type: "escape"; submitting: boolean };

export type ToolbarDismissDecision = {
  /** Take the strip off the screen. */
  close: boolean;
  /** Call `removeAllRanges()` on the page. Reserved for a finished tap. */
  clearPageSelection: boolean;
};

export type ToolbarTap = { pointerId: number; x: number; y: number; moved: boolean };

export type ToolbarDismissState = {
  /** A pending outside tap: the only thing allowed to clear the selection. */
  tap: ToolbarTap | null;
  /** Timestamp until which the capture stays quiet. */
  suppressUntil: number;
};

export type ToolbarDismissOutcome = { state: ToolbarDismissState; decision: ToolbarDismissDecision };

const NO_DISMISS: ToolbarDismissDecision = { close: false, clearPageSelection: false };

export function createToolbarDismissState(now = 0): ToolbarDismissState {
  return { tap: null, suppressUntil: now };
}

/** A pointer went down and the strip opened: the gesture is a selection, not a dismissal. */
export function openedToolbarState(state: ToolbarDismissState, now: number): ToolbarDismissState {
  return { ...state, tap: null, suppressUntil: now };
}

export function idleToolbarState(state: ToolbarDismissState): ToolbarDismissState {
  return { ...state, tap: null };
}

/** Can a selection be captured into the strip right now? */
export function canCaptureToolbarSelection(state: ToolbarDismissState, now: number): boolean {
  return now >= state.suppressUntil;
}

function distance(x1: number, y1: number, x2: number, y2: number): number {
  return Math.hypot(x2 - x1, y2 - y1);
}

/**
 * One event in, the next state and what the host must do with it. The reducer is
 * total and touches no DOM: a sequence of events is a whole regression, pinned
 * by `lib/selection-toolbar.test.mjs`.
 */
export function reduceToolbarDismiss(
  state: ToolbarDismissState,
  event: ToolbarDismissEvent,
  now: number,
): ToolbarDismissOutcome {
  switch (event.type) {
    case "pointerdown": {
      // The small composer is a dialog of its own: a tap beside it stays the
      // reader's business and leaves the strip where it is.
      if (event.inputOpen || event.insideToolbar) return { state, decision: NO_DISMISS };
      return {
        state: {
          tap: { pointerId: event.pointerId, x: event.x, y: event.y, moved: false },
          suppressUntil: now + QUOTE_RECAPTURE_SUPPRESS_MS,
        },
        // Close now, clear nothing yet: the pointer is down, and the gesture may
        // still turn into a drag, which is not the page's to clear.
        decision: { close: true, clearPageSelection: false },
      };
    }
    case "pointermove": {
      const tap = state.tap;
      if (!tap || tap.pointerId !== event.pointerId || tap.moved) return { state, decision: NO_DISMISS };
      if (distance(tap.x, tap.y, event.x, event.y) <= TAP_MOVE_SLOP_PX) return { state, decision: NO_DISMISS };
      return { state: { ...state, tap: { ...tap, moved: true } }, decision: NO_DISMISS };
    }
    case "pointerup": {
      const tap = state.tap;
      if (!tap || tap.pointerId !== event.pointerId) return { state, decision: NO_DISMISS };
      // A drag that ended outside the strip is a selection, not a dismissal.
      if (tap.moved || event.insideToolbar || event.inputOpen) return { state: idleToolbarState(state), decision: NO_DISMISS };
      return { state: idleToolbarState(state), decision: { close: true, clearPageSelection: true } };
    }
    case "pointercancel": {
      // WebKit took the pointer over: mid-drag. The selection is the reader's.
      if (!state.tap || state.tap.pointerId !== event.pointerId) return { state, decision: NO_DISMISS };
      return { state: idleToolbarState(state), decision: NO_DISMISS };
    }
    case "selectionchange": {
      if (event.inputOpen || !event.selectionGone) return { state, decision: NO_DISMISS };
      return { state, decision: { close: true, clearPageSelection: false } };
    }
    case "scroll": {
      // A flick is the one gesture WebKit never swallows, and a strip fixed to
      // the viewport is stale once its text moved. Scrolling inside the strip,
      // and under the open composer, is the strip's own work.
      if (event.inputOpen || event.insideToolbar) return { state, decision: NO_DISMISS };
      return { state, decision: { close: true, clearPageSelection: false } };
    }
    case "autohide": {
      if (event.inputOpen) return { state, decision: NO_DISMISS };
      // A timer is not a live gesture: if a drag were in progress, its own
      // pointerdown has already closed the strip and unmounted this timer.
      return { state: idleToolbarState(state), decision: { close: true, clearPageSelection: true } };
    }
    case "escape": {
      if (event.submitting) return { state, decision: NO_DISMISS };
      return { state: idleToolbarState(state), decision: { close: true, clearPageSelection: false } };
    }
  }
}
