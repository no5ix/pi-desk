/**
 * Why the editor did not start, in the shapes the app can say anything useful about.
 *
 * A panel that paints an empty box explains nothing, and the one failure that
 * produces an empty box with no other trace is Monaco's construction throwing:
 * every editor contribution is instantiated inside `editor.create()`, and
 * `InstantiationService` answers a contribution whose service is not in the
 * registry with
 *
 *   [createInstance] CodeLensContribution depends on UNKNOWN service ICodeLensCache.
 *
 * That sentence names a page, not a file: the module graph the page is running
 * no longer matches the one the dev server is serving. Turbopack's dev graph is
 * rebuilt in place — a hot update, a server restarted under a page that stayed
 * open, a build directory that outlived a dependency change — and when the page
 * ends up holding two copies of Monaco's `platform/instantiation` module, the
 * registrations land in one copy's registry and the editor reads the other's.
 * The contributions and the classes they need exist; the registrations do not.
 *
 * Nothing in the app can repair a module graph, and the app must not pretend to:
 * it says what happened and offers the one gesture that fixes it, a reload — and for
 * that reason it takes the gesture itself, inside a bounded budget, because the
 * reader is looking at an empty box and a page refresh is not a decision worth
 * asking for. A failure this classifier does not recognise keeps its own message,
 * because a broken chunk, a broken language tokenizer and a stale page are three
 * different news, and only one of them is repaired by a reload.
 */
export type EditorStartFailureReason = "stale-modules" | "unknown";

export interface EditorStartFailure {
  reason: EditorStartFailureReason;
  /** Monaco's own words, trimmed. Empty when the thrown value carried none. */
  detail: string;
}

/**
 * The messages that mean "this page's modules and this server's modules disagree".
 *
 * Both halves of Monaco's strict-instantiation sentence, kept apart so a message
 * that merely mentions a service is not read as a stale graph.
 */
const STALE_MODULE_MESSAGES: readonly RegExp[] = [
  /\bdepends on UNKNOWN service\b/i,
  /\[createInstance\][^\n]*UNKNOWN service/i,
];

export function isStaleEditorModuleFailure(message: string): boolean {
  return STALE_MODULE_MESSAGES.some((pattern) => pattern.test(message));
}

/** The words a rejected value carries, whatever shape it arrived in. */
function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string") return message;
  }
  return "";
}

export function classifyEditorStartFailure(error: unknown): EditorStartFailure {
  const detail = messageOf(error).trim();
  return {
    reason: detail && isStaleEditorModuleFailure(detail) ? "stale-modules" : "unknown",
    detail,
  };
}

/**
 * The self-reload: the one gesture that rebuilds a page's modules, taken by the app
 * on the reader's behalf, and bounded so it can never become a reload loop.
 *
 * A stale graph is not news the reader can act on better than the app can: the
 * modules are rebuilt by a reload and by nothing else, and the box they are reading
 * is empty while the page waits. So the editor reloads the page the first time it
 * hits this failure, and the second, and no further — after that the row with its
 * own Reload button is the whole UI, because a page that fails again after two fresh
 * compiles is a build directory the operator has to clear, not a page to refresh.
 *
 * The budget lives in storage, not in a module variable, for the reason
 * `public/offline-recovery.js` gives for the same shape: the reload *causes* the next
 * page load, so a counter that dies with the page is no budget at all. Storage can
 * be unavailable (private mode, a full quota); that costs the budget, never the reload.
 */

/** The self-reloads one browser gets inside {@link STALE_RELOAD_WINDOW_MS}. */
export const STALE_RELOAD_MAX = 2;
/** How long a self-reload counts against the budget. Older ones are forgotten. */
export const STALE_RELOAD_WINDOW_MS = 10 * 60 * 1000;
/**
 * How close together two self-reloads have to be to belong to one automatic chain.
 *
 * The budget exists to stop the app reloading a page forever, and it does that well:
 * the reloads the app takes land one after another in a couple of seconds, so the
 * second one spends the budget and the row arrives. The same counter read the plain
 * way also locked the *reader* out — the report this is the answer to is "I pressed
 * Reload, and I refreshed the whole page, and the row is still there": every manual
 * refresh met a record left by a chain that ended ten minutes ago, so the fresh page
 * the reader asked for was refused its own repair before it tried anything.
 *
 * So the budget counts the chain, not the calendar. Reloads inside
 * {@link STALE_RELOAD_CHAIN_MS} of each other are the app chasing one broken compile
 * and stay bounded at {@link STALE_RELOAD_MAX}; a page that arrives later than that is
 * a human gesture — Reload clicked, the browser's refresh pressed, a tab reopened —
 * and it starts a chain of its own. Loop safety is unchanged: an automatic chain is
 * still capped at two, and nothing reloads a page that is sitting quietly.
 */
export const STALE_RELOAD_CHAIN_MS = 30 * 1000;

/** What the record holds: the times of the reloads this caused. */
export interface StaleReloadRecord {
  at: number[];
}

/** The effects, handed in so the rule is testable in plain Node. */
export interface StaleReloadEnv {
  now: () => number;
  /** The stored record, parsed, or `null`. Allowed to throw: storage can be broken. */
  read: () => unknown;
  write: (record: StaleReloadRecord) => void;
  reload: () => void;
}

/**
 * The reloads in `record` that still count at `now`.
 *
 * A stamp in the future (a clock that moved backwards) is kept: it is counted
 * against the budget, which is the direction that cannot produce a reload loop.
 */
export function recentStaleReloads(record: unknown, now: number): number[] {
  const at = record && typeof record === "object" && Array.isArray((record as StaleReloadRecord).at)
    ? (record as StaleReloadRecord).at
    : [];
  return at.filter(
    (value): value is number => typeof value === "number" && Number.isFinite(value) && now - value < STALE_RELOAD_WINDOW_MS,
  );
}

/**
 * The reloads in the current chain: the ones close enough to `now` to be the same
 * automatic repair, as opposed to a page the reader reloaded by hand.
 */
export function currentStaleReloadChain(at: readonly number[], now: number): number[] {
  return at.filter((value) => now - value < STALE_RELOAD_CHAIN_MS);
}

/**
 * Reload the page when the budget allows it.
 *
 * @returns `true` when it reloaded (the caller says nothing: the page is going away),
 * `false` when the budget is spent and the caller must show the row.
 */
export function reloadForStaleEditorModules(env: StaleReloadEnv): boolean {
  const now = env.now();
  let record: unknown = null;
  try {
    record = env.read();
  } catch {
    record = null;
  }
  // The chain, not the whole record: a page the reader reloaded by hand gets the
  // repair the automatic path has, and the stamps of a chain that ended a while ago
  // are dropped rather than carried into the next one.
  const chain = currentStaleReloadChain(recentStaleReloads(record, now), now);
  if (chain.length >= STALE_RELOAD_MAX) return false;
  try {
    // Written before the reload: the reload is what starts the next page, so a record
    // written after it would never be read.
    env.write({ at: [...chain, now] });
  } catch {
    // Private mode, a full quota: the reload still happens, and the next page starts
    // from a fresh budget — bounded by the row the failure leaves behind.
  }
  env.reload();
  return true;
}

/**
 * Wipe the budget: the reader's own gesture is the request for a fresh compile.
 *
 * The row's Reload is the reader asking the server to rebuild the page, so the page it
 * produces must not inherit the exhausted chain that produced the row — that is the
 * state where clicking Reload, and refreshing the whole page, change nothing. Clearing
 * the record hands the new page its own two automatic repairs; the bound survives
 * because the app's own reloads all land inside {@link STALE_RELOAD_CHAIN_MS}.
 *
 * Storage is best-effort here as it is in the budget: a write that throws costs the
 * budget, never the reload.
 */
export function resetStaleReloadBudget(write: (record: StaleReloadRecord) => void): void {
  try {
    write({ at: [] });
  } catch {
    // Storage broken: the reload goes ahead, and the chain is bounded by the row.
  }
}

/**
 * The reader's own reload, and the stamp that makes it a different gesture.
 *
 * The app's automatic repair is a plain `location.reload()`, and that is the right
 * budget for a first attempt. It is not enough for the reader who is staring at the
 * row after that repair failed twice: a normal reload revalidates the *document*, and a
 * page served from the disk cache comes back naming the same chunk URLs, so the fresh
 * compile the reader asked for is never requested and the row returns. The report is
 * exactly that loop — Reload clicked, the whole page refreshed, the same sentence.
 *
 * So the reader's gesture navigates to the same route under a stamp the cache has never
 * answered: a new document, and with it the chunks the server is serving *now*. The
 * stamp is consumed on arrival (the page takes it off its own URL and starts with a
 * whole reload budget), so it never lingers in the address bar, never enters the app's
 * URL state, and never becomes a bookmark.
 */
export const STALE_RELOAD_PARAM = "piEditorReload";

/** The current href with the reload stamp set, as a URL string. */
export function buildStaleHardReloadUrl(href: string, now: number): string {
  const url = new URL(href);
  url.searchParams.set(STALE_RELOAD_PARAM, String(Math.trunc(now)));
  return url.toString();
}

/**
 * The current location with the stamp taken off, for `history.replaceState`.
 *
 * `null` when there is no stamp: a page that did not arrive by the reader's forced
 * reload keeps its budget and changes nothing.
 */
export function stripStaleHardReloadParam(href: string): string | null {
  const url = new URL(href);
  if (!url.searchParams.has(STALE_RELOAD_PARAM)) return null;
  url.searchParams.delete(STALE_RELOAD_PARAM);
  return `${url.pathname}${url.search}${url.hash}`;
}

/**
 * The asynchronous half of the same failure, and the gate that takes it out of the
 * page's uncaught report.
 *
 * `editor.create()` builds the eager contributions and throws when one of their
 * services is missing — the half `reportStartFailure` catches around the create call.
 * But Monaco instantiates the rest lazily (after the first render, before the first
 * interaction, eventually), and a contribution that fails there is routed to
 * `onUnexpectedError`, whose default handler rethrows it in a `setTimeout`: an
 * uncaught exception on the page, in a console and a dev overlay the reader is not
 * looking at, while the editor itself sits there half-built. The report is the same
 * sentence — `[createInstance] … depends on UNKNOWN service …` — and so is the
 * repair, which is why this file owns both halves.
 *
 * The gate is `lib/cancellation-gate.ts`'s shape: a narrow rule over the page's
 * `error` event, installed in the document head so it precedes Next's own listener
 * (which forwards what it is handed without asking whether the page handled it), that
 * marks the stale-graph exception handled, cuts the propagation chain, and tells the
 * app through one custom event. The gate does not repair — the app owns the repair,
 * because the row is React's: `components/CodeEditor.tsx` routes the event into the
 * same reporter the synchronous half uses, which paints the row first and then takes
 * the bounded reload.
 */

/** The event the gate raises when it takes a stale-graph exception out of the page. */
export const STALE_EDITOR_ERROR_EVENT = "pi-web:editor-stale";

/** The gate's detail: the message the exception carried. */
export interface StaleEditorGateDetail {
  message: string;
}

/**
 * The message an `error` event carries, in the shapes the page delivers one.
 *
 * An uncaught exception reaches `window` as an `ErrorEvent`: `error` is the value
 * that threw and `message` its text. A thrown string has no `error`; a thrown object
 * with a `message` does. Whatever the shape, the classifier is asked of the words —
 * the same words `classifyEditorStartFailure` is asked of.
 */
export function staleEditorMessageFromEvent(event: { message?: unknown; error?: unknown }): string {
  if (typeof event.error === "string") return event.error;
  if (event.error && typeof event.error === "object") {
    const message = (event.error as { message?: unknown }).message;
    if (typeof message === "string") return message;
  }
  if (typeof event.message === "string") return event.message;
  return "";
}

/** A slice of an `error` event this file needs. */
export interface StaleEditorErrorEvent {
  readonly message?: unknown;
  readonly error?: unknown;
  readonly defaultPrevented: boolean;
  preventDefault(): void;
  stopImmediatePropagation?(): void;
}

/** A place that reports uncaught errors: `window`, or a test's own target. */
export interface StaleEditorErrorTarget {
  addEventListener(type: string, listener: (event: StaleEditorErrorEvent) => void): void;
  removeEventListener(type: string, listener: (event: StaleEditorErrorEvent) => void): void;
  /** Where the gate raises {@link STALE_EDITOR_ERROR_EVENT}; optional so a target can opt out. */
  dispatchEvent?(event: { type: string; detail?: StaleEditorGateDetail }): boolean;
  /** Set by the gate, and by the head script, so the listener is added once. */
  __piStaleEditorGate?: unknown;
}

/**
 * Take the stale-graph exception out of the page's uncaught report, once.
 *
 * Returns the stop, which takes the listener off — the shape `installCancellationGate`
 * keeps, for the same reason: the tests measure the rule with and without it.
 *
 * The gate marks the exception handled (so the browser and the dev overlay stay quiet
 * about a failure the app owns), cuts the propagation chain (so Next's own listener,
 * which ignores `defaultPrevented`, does not forward it to the terminal), and raises
 * {@link STALE_EDITOR_ERROR_EVENT} with the message — the one channel a head script
 * has to the app. It does not repair: the row is React's, and the repair is the
 * editor's reporter's, which paints the news before it takes the reload.
 */
export function installStaleEditorGate(target: StaleEditorErrorTarget = window): () => void {
  if (target.__piStaleEditorGate) return () => undefined;
  const listener = (event: StaleEditorErrorEvent): void => {
    const message = staleEditorMessageFromEvent(event);
    if (!message || !isStaleEditorModuleFailure(message)) return;
    // `preventDefault` is the browser's own "handled": no `Uncaught Error` line.
    event.preventDefault();
    // …and the chain is cut, for the reason the cancellation gate gives: Next's
    // dev-overlay listener forwards what it is handed without asking whether the page
    // handled it. Which listener is first is not the app's to reason about — the head
    // script is what was measured to precede it.
    event.stopImmediatePropagation?.();
    const detail: StaleEditorGateDetail = { message };
    // A real `CustomEvent` where the platform has one — the browser, and the Node the
    // tests run on — because that is what `dispatchEvent` and the app's listener
    // speak. The plain shape is the fallback for a target that only records.
    const notice = typeof CustomEvent === "function"
      ? new CustomEvent(STALE_EDITOR_ERROR_EVENT, { detail })
      : { type: STALE_EDITOR_ERROR_EVENT, detail };
    target.dispatchEvent?.(notice);
  };
  target.__piStaleEditorGate = true;
  target.addEventListener("error", listener);
  return () => {
    target.removeEventListener("error", listener);
    if (target.__piStaleEditorGate === true) target.__piStaleEditorGate = undefined;
  };
}

/**
 * The same rule, as the head script: a string, because it has to run before any module
 * exists and before Next's own `error` listener is attached (see the file header and
 * `lib/cancellation-gate.ts` for the measurement). `lib/editor/start-failure.test.mjs`
 * runs this text against the same table of messages as `isStaleEditorModuleFailure`,
 * so the two cannot drift.
 */
export const STALE_EDITOR_GATE_SCRIPT = String.raw`(function(){var w=window;if(w.__piStaleEditorGate)return;w.__piStaleEditorGate=true;function stale(m){return !!m&&/\bdepends on UNKNOWN service\b|\[createInstance\][^\n]*UNKNOWN service/i.test(m);}function msg(e){if(e&&typeof e.error==="string")return e.error;if(e&&e.error&&typeof e.error.message==="string")return e.error.message;if(e&&typeof e.message==="string")return e.message;return "";}w.addEventListener("error",function(e){var m=msg(e);if(!stale(m))return;e.preventDefault();if(e.stopImmediatePropagation)e.stopImmediatePropagation();try{w.dispatchEvent(new CustomEvent("pi-web:editor-stale",{detail:{message:m}}));}catch(_){}});})();`;

