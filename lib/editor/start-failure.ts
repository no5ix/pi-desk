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
  const at = recentStaleReloads(record, now);
  if (at.length >= STALE_RELOAD_MAX) return false;
  try {
    // Written before the reload: the reload is what starts the next page, so a record
    // written after it would never be read.
    env.write({ at: [...at, now] });
  } catch {
    // Private mode, a full quota: the reload still happens, and the next page starts
    // from a fresh budget — bounded by the row the failure leaves behind.
  }
  env.reload();
  return true;
}

