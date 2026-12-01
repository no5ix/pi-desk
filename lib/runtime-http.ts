// What a runtime failure answers the browser, in one place.
//
// The web process is a client of the Pi SDK runtime (`docs/agents/runtime.md`), so a large class of
// failures is "the app cannot reach the thing that owns the sessions": it is not the route's fault,
// it is not fixed by a retry of the same request, and the browser can be told what to do about it.
// Every one of those used to arrive as a bare `HTTP 500` with the reason only in the server log, and
// the composer said `HTTP 500` while the runtime's own sentence sat in the response body.
//
// The rule:
//
//   - **A name, not a stack.** The answer carries the runtime's `code` and its message, so a card,
//     the sidebar and the composer can each say the same true sentence.
//   - **A status that means "the server side is not ready", not "the route broke".** A runtime
//     outage is 503 (and 504 for a timeout): a client can tell an outage from a bug, and a proxy
//     reading the log can too.
//   - **Nothing is invented.** A non-runtime error answers `null`, so the route keeps its own
//     existing 400/500 shape. No route's argument validation is rewritten by this helper.

import { NextResponse } from "next/server";

import { RuntimeClientError } from "./runtime-client.ts";

export interface RuntimeHttpFailure {
  status: number;
  body: {
    error: string;
    /** The same sentence under the name the background-task card reads (`body.reason`). */
    reason: string;
    code: string;
    /** Marks the answer as the runtime's news, so a client can show the runtime chip beside it. */
    runtime: true;
  };
}

const STATUS_BY_CODE: Record<string, number> = {
  runtime_unavailable: 503,
  runtime_disconnecting: 503,
  runtime_shutting_down: 503,
  unauthorized: 503,
  protocol_mismatch: 503,
  timeout: 504,
  session_not_found: 404,
  bad_request: 400,
  unknown_method: 400,
  payload_too_large: 413,
  cancelled: 400,
  internal: 500,
};

/**
 * The answer for a runtime failure, or `null` when the error is the route's own.
 *
 * `code` keeps the runtime's name for itself (`unauthorized`, `runtime_unavailable`, …) so a client
 * that already branches on a code keeps working; the status is the HTTP shape of the same news.
 */
export function runtimeHttpFailure(error: unknown, fallback?: string): RuntimeHttpFailure | null {
  const runtimeError = asRuntimeClientError(error);
  if (!runtimeError) return null;
  const status = STATUS_BY_CODE[runtimeError.code] ?? 503;
  const message = runtimeError.message || fallback || "the Pi SDK runtime did not answer";
  return {
    status,
    body: {
      error: message,
      reason: message,
      code: runtimeError.code === "unauthorized" ? "runtime_unauthorized" : runtimeError.code,
      runtime: true,
    },
  };
}

/** `true` when a runtime call is failing because the runtime is not there to be called. */
export function isRuntimeOutage(error: unknown): boolean {
  const runtimeError = asRuntimeClientError(error);
  if (!runtimeError) return false;
  return runtimeError.code === "runtime_unavailable"
    || runtimeError.code === "runtime_disconnecting"
    || runtimeError.code === "runtime_shutting_down"
    || runtimeError.code === "unauthorized"
    || runtimeError.code === "protocol_mismatch";
}

/**
 * A runtime failure, recognized without `instanceof`.
 *
 * The web modules are loaded through more than one loader in this repository - Next loads them one
 * way, the suites load them through jiti, and `--experimental-strip-types` makes a third copy - so
 * the class identity of `RuntimeClientError` is not stable across a module boundary. The name and
 * the code are set by the constructor and travel with the object, and they are the news a route
 * needs: a structural check is the one that works on every copy of the file. (`runtime/host-harness.mjs`
 * puts its seam on `globalThis` for exactly this reason.)
 */
interface RuntimeClientErrorLike {
  name: string;
  code: string;
  message: string;
  data?: Record<string, unknown>;
}

function asRuntimeClientError(error: unknown): RuntimeClientErrorLike | null {
  if (error instanceof RuntimeClientError) return error;
  if (typeof error !== "object" || error === null) return null;
  const candidate = error as Partial<RuntimeClientErrorLike>;
  if (candidate.name !== "RuntimeClientError" || typeof candidate.code !== "string") return null;
  return candidate as RuntimeClientErrorLike;
}

/**
 * The answer for a runtime failure, or `null` when the error is the route's own - so a route's
 * existing answer for a bad body stays exactly as it was:
 *
 * ```ts
 * } catch (error) {
 *   return runtimeFailureResponse(error, "the task read did not reach the runtime")
 *     ?? NextResponse.json({ error: "the task read failed" }, { status: 500 });
 * }
 * ```
 *
 * A route that catches is also a route that keeps the rejection inside the request: a thrown runtime
 * call that reaches Next uncaught is logged as `unhandledRejection` and answers a bare 500, which is
 * what the task card showed while the runtime's sentence sat in the log.
 */
export function runtimeFailureResponse(
  error: unknown,
  fallback?: string,
  extra: Record<string, unknown> = {},
): NextResponse | null {
  const failure = runtimeHttpFailure(error, fallback);
  if (!failure) return null;
  return NextResponse.json(
    { ...failure.body, ...extra },
    { status: failure.status, headers: { "Cache-Control": "no-store" } },
  );
}
