/**
 * fetch with a hard deadline, plus one automatic retry.
 *
 * A request that *hangs* is worse than one that fails: a failure rejects and
 * the caller can show an error, while a hang leaves a loading state on screen
 * forever. Hangs are realistic here rather than theoretical — HTTP/1.1 allows
 * only a handful of connections per origin and the app holds several
 * long-lived SSE streams, so a request can sit queued behind them with nothing
 * to react to.
 *
 * Anything driving a user-visible loading state should go through this instead
 * of a bare fetch.
 */

/** Generous enough for a cold packaged server; short enough to not feel stuck. */
export const DEFAULT_FETCH_TIMEOUT_MS = 6_000;

/**
 * A read the reader is looking at, in a panel that lists a project or reads a
 * repository.
 *
 * The server answers a warm directory listing in 12–26 ms and a git command in
 * tens of milliseconds (both measured on a production build), so a panel read
 * that needs twenty seconds is not slow work: it is a request queued behind the
 * page's streams inside the browser, or a server that stopped answering. That
 * case is the one this file exists for — measured with the right sidebar open,
 * a file listing and the Git view's branch read sat queued for one to three
 * minutes while the tree said "No files found" and the panel said "Reading the
 * branches…". A caller with this deadline reports a named failure with a retry
 * instead of leaving the reader to guess.
 */
export const PANEL_READ_TIMEOUT_MS = 20_000;

/** The code that separates "this never came back" from "the server said no". */
export const REQUEST_TIMEOUT_CODE = "TIMEOUT";

/**
 * The sentence a caller shows when it has no message of its own: technical, naming the
 * deadline, because that is what the app's chat load-failure panel prints today. A
 * caller that puts these words in front of a reader passes its own, translated, in the
 * `message` option — the file tree and the Git view both do.
 */
export function defaultRequestTimeoutMessage(timeoutMs: number): string {
  return `Request timed out after ${timeoutMs}ms`;
}

export class RequestTimeoutError extends Error {
  readonly code = REQUEST_TIMEOUT_CODE;
  readonly timeoutMessage: string;
  readonly timeoutMs: number;

  constructor(timeoutMessage: string, timeoutMs: number) {
    // `message` is what a panel prints, so it is a plain sentence with no code in it.
    // The fields are assigned, not constructor parameters: Node runs this file in
    // strip-only mode (`node --experimental-strip-types --test`), which rejects a
    // TypeScript parameter property.
    super(timeoutMessage);
    this.timeoutMessage = timeoutMessage;
    this.timeoutMs = timeoutMs;
    this.name = "RequestTimeoutError";
  }
}

/** A read that ran out of deadline, as opposed to a refusal, a 500, or a cancel. */
export function isRequestTimeout(error: unknown): error is RequestTimeoutError {
  return error instanceof RequestTimeoutError
    || (error as { code?: string } | null)?.code === REQUEST_TIMEOUT_CODE;
}

export interface FetchDeadlineOptions {
  /** The caller's own cancellation. It wins over the deadline, and stays an AbortError. */
  signal?: AbortSignal;
  /** The sentence shown when the deadline passes, in the reader's language. */
  message?: string;
  /** Injectable for the tests; the global `fetch` by default. */
  fetchImpl?: typeof fetch;
}

export async function fetchWithDeadline(
  url: string,
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  init: RequestInit = {},
  options: FetchDeadlineOptions = {},
): Promise<Response> {
  const { signal, message = defaultRequestTimeoutMessage(timeoutMs), fetchImpl } = options;
  const controller = new AbortController();
  // The caller's signal is forwarded by hand, not with `AbortSignal.any()`, which Safari
  // supports only from 17.4 (this app supports 16.2).
  const forwardAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", forwardAbort, { once: true });
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The deadline rejects the race itself, so a request that ignores its signal cannot
  // outlast it, and the caller's `await` settles at the deadline either way. (A bare
  // `AbortError` used to be the only outcome, which read as if the app cancelled on
  // purpose, and a caller with a message of its own had nowhere to put it.)
  const deadline = new Promise<Response>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new RequestTimeoutError(message, timeoutMs));
      // The queued request goes with the deadline: the pool that starved it is the thing
      // to give back, and leaving it open would starve the reader's retry too.
      controller.abort();
    }, timeoutMs);
  });
  const run = (async () => (fetchImpl ?? fetch)(url, { ...init, signal: controller.signal }))();
  try {
    return await Promise.race([run, deadline]);
  } finally {
    // Cleared on every path, so a tree that lists a hundred folders leaves no timers
    // behind — in the browser, and in a test process that must be able to exit.
    if (timer !== undefined) clearTimeout(timer);
    signal?.removeEventListener("abort", forwardAbort);
  }
}

/**
 * Retry gets a longer deadline than the first attempt: reaching it at all
 * means the server was busy, and the most likely reason is a cold start whose
 * work continues server-side after the client gives up — so the retry usually
 * lands on an already-warm server, but deserves room if it does not.
 */
export const DEFAULT_FETCH_RETRY_TIMEOUT_MS = 10_000;

/**
 * One deadline-bounded retry. `shouldRetry` lets the caller drop a retry that
 * has become pointless — the user switching away mid-request, say — so a
 * stale load cannot cost another full timeout.
 */
export async function fetchWithRetry(
  url: string,
  options: {
    timeoutMs?: number;
    retryTimeoutMs?: number;
    init?: RequestInit;
    shouldRetry?: () => boolean;
  } = {},
): Promise<Response> {
  const {
    timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
    retryTimeoutMs = DEFAULT_FETCH_RETRY_TIMEOUT_MS,
    init = {},
    shouldRetry,
  } = options;
  try {
    return await fetchWithDeadline(url, timeoutMs, init);
  } catch (error) {
    if (shouldRetry && !shouldRetry()) throw error;
    return fetchWithDeadline(url, retryTimeoutMs, init);
  }
}
