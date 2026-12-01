/**
 * Monaco's cancellations, kept out of the page's unhandled-rejection report.
 *
 * The report this file answers is the dev overlay's
 * `⨯ unhandledRejection: Canceled: Canceled`, printed under a stack that ends at
 * `editor.restoreViewState(stored)` in the editor's view-state effect. The editor's
 * own feature — "come back to the line the reader left" — is what asks for it, and the
 * rejection is not the app's: it is made inside Monaco.
 *
 * The chain, in the installed build (0.52.2):
 *
 *   `CodeEditor`'s view-state effect → `editor.restoreViewState(state)`
 *     → `CodeEditorContributions.restoreViewState`
 *       → the word-highlight contribution's `restoreViewState`, taken only when the
 *         saved state carried `hasWordHighlights` — i.e. the reader had a word
 *         highlighted, which is the ordinary case
 *         → `WordHighlighter.restore()` → `runDelayer.cancel()`
 *
 * `Delayer.cancel()` rejects the delayer's completion promise with a
 * `CancellationError`. That promise is the one the word highlighter creates on every
 * cursor move (`runDelayer.trigger(() => this._onPositionChanged(e))`) and discards —
 * the editor's cursor event has nowhere to attach a handler. Restoring a view state
 * moves the cursor, which arms the 50 ms delayer, and the same restore cancels it a
 * line later, so the rejection has no owner and reaches `window`.
 *
 * Upstream knows: monaco-editor #4702 and #4904, fixed in vscode#285887 by suppressing
 * the `runDelayer` triggers — a change in Monaco's own file, with no seam for a
 * consumer. A `node_modules` patch is not this app's way, and the app cannot reach
 * that promise from outside.
 *
 * So the page reports the cancellation as what it is: an operation that was asked to
 * stop. The rule is deliberately the narrowest one that covers the case — the
 * cancellation's own shape, `name` and `message` both `Canceled`, which is how
 * Monaco's `CancellationError` (and WebKit's cancelled-operation `DOMException`, see
 * `lib/fetch-timeout.ts`) present. A rejected `Error`, a `RequestTimeoutError`, an
 * `AbortError`, a rejection with a string reason, and anything carrying a real message
 * all flow to the report untouched. An app code that cancels something of its own on
 * purpose can mark it with `isCancellation: true` and share the rule.
 *
 * Marking the event handled is half of it. `unhandledrejection` is dispatched to every
 * listener on `window`, and `preventDefault` does not stop the dispatch: Next's dev
 * overlay forwards the rejection to the terminal (`[browser] ⨯ unhandledRejection:
 * Canceled: Canceled`, the report this file answers) from its own listener, without
 * asking whether the page handled it. The gate therefore also cuts the propagation chain,
 * which is why it is installed **first** — the document head (`app/layout.tsx`, beside
 * the theme and font init scripts), not a module. Which listener is first is not the
 * app's to reason about: the overlay's bootstrap is Next's own code. The ordering here is
 * the measured one — in the reader's scenario against a real dev server, a gate installed
 * from the editor's module silenced the browser and left
 * `[browser] ⨯ unhandledRejection: Canceled: Canceled` in the terminal; the same gate from
 * the head printed nothing. The module-side install still covers a page that hosts the
 * editor without the root layout, and both installs share one flag, so the listener is
 * added once.
 *
 * Cutting the chain is scoped to the cancellation, and the cost is stated: a page
 * listener added after the gate — an error reporter, an analytics sink — does not see
 * cancellations, exactly as it does not see them in a browser where an unhandled
 * rejection was never raised. Every other rejection is dispatched in full. Only the
 * install that added the listener owns its stop; in the app that is the head script, and
 * the module's stop is the no-op it must be.
 */

/** The word a cancelled operation carries: Monaco's `CancellationError` name and message. */
const CANCELLED = "Canceled";

/** The flag an app-side cancellation can set to take part in the rule. */
export const CANCELLATION_MARKER = "isCancellation";

/** A cancellation, by its own shape: nothing here knows about Monaco's class. */
export function isCancellationReason(reason: unknown): boolean {
  if (!reason || (typeof reason !== "object" && typeof reason !== "function")) return false;
  const shaped = reason as { name?: unknown; message?: unknown; isCancellation?: unknown };
  if (shaped[CANCELLATION_MARKER] === true) return true;
  return shaped.name === CANCELLED && shaped.message === CANCELLED;
}

/** A slice of a `unhandledrejection` event this file needs. */
export interface CancellationEvent {
  readonly reason: unknown;
  readonly defaultPrevented: boolean;
  preventDefault(): void;
  stopImmediatePropagation?(): void;
}

/** A place that reports unhandled rejections: `window`, or a test's own target. */
export interface RejectionTarget {
  addEventListener(type: string, listener: (event: CancellationEvent) => void): void;
  removeEventListener(type: string, listener: (event: CancellationEvent) => void): void;
  /** Set by the gate, and by the head script, so the listener is added once. */
  __piCancellationGate?: unknown;
}

/**
 * Mark Monaco's cancellations handled on `target`, once.
 *
 * Returns the stop, which takes the listener off and lets a later install take the
 * page's reporting back — the tests measure the rule with and without it.
 */
export function installCancellationGate(target: RejectionTarget = window): () => void {
  if (target.__piCancellationGate) return () => undefined;
  const listener = (event: CancellationEvent) => {
    if (!isCancellationReason(event.reason)) return;
    // `preventDefault` is the browser's own "handled": no `Uncaught (in promise)`.
    event.preventDefault();
    // The event is dispatched to every listener on `window`, and `preventDefault` does
    // not stop them: Next's dev overlay forwards the rejection to the terminal from its
    // own listener, without asking whether the page handled it. Cutting the propagation
    // chain is what keeps a cancellation out of the developer's report, and it is the
    // reason the gate is installed first (the document head, not a module).
    event.stopImmediatePropagation?.();
  };
  target.__piCancellationGate = true;
  target.addEventListener("unhandledrejection", listener);
  return () => {
    target.removeEventListener("unhandledrejection", listener);
    if (target.__piCancellationGate === true) target.__piCancellationGate = undefined;
  };
}

/**
 * The same rule, as the head script: a string, because it has to run before any module
 * exists (see the file header). `lib/cancellation-gate.test.mjs` runs this text against
 * the same table of reasons as `isCancellationReason`, so the two cannot drift.
 */
export const CANCELLATION_GATE_SCRIPT = `(function(){var w=window;if(w.__piCancellationGate)return;w.__piCancellationGate=true;`
  + `function cancelled(r){if(!r||(typeof r!=="object"&&typeof r!=="function"))return false;`
  + `if(r.isCancellation===true)return true;return r.name==="Canceled"&&r.message==="Canceled";}`
  + `w.addEventListener("unhandledrejection",function(e){if(!cancelled(e.reason))return;`
  + `e.preventDefault();if(e.stopImmediatePropagation)e.stopImmediatePropagation();});})();`;
