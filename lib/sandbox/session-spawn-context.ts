import { AsyncLocalStorage } from "node:async_hooks";

type TrustedSessionSpawnScope = {
  readonly sessionId: string;
  readonly executionMode: "sandboxed" | "unsandboxed";
};

// The store lives on `globalThis`: the trusted tool boundaries (the web/runtime
// graph) and the spawn guard (the launcher's graph) must read ONE instance. Next
// hot-reloads and jiti-based test harnesses load this module more than once, and
// a per-copy AsyncLocalStorage writes the scope into a copy the guard never
// reads — every host-routed task spawn then reads "no trusted invoking session
// identity". Same reason the session registry and the supervisor store are global.
const SPAWN_SCOPE_KEY = "__piDeskSessionSpawnScope";
const scopeHost = globalThis as unknown as Record<string, AsyncLocalStorage<TrustedSessionSpawnScope> | undefined>;
const sessionSpawnScope = scopeHost[SPAWN_SCOPE_KEY] ??= new AsyncLocalStorage<TrustedSessionSpawnScope>();

/**
 * Bind host-owned asynchronous work to the Pi session that invoked it.
 *
 * The scope is established from the real ExtensionToolContext at the public
 * host-tool boundary. It is deliberately not represented in tool arguments,
 * environment variables, task metadata, or process-global mutable state.
 * AsyncLocalStorage keeps concurrent session invocations isolated while the
 * scope follows promises and callbacks created by the invocation.
 */
export function withTrustedSessionSpawnScope<T>(
  sessionId: string,
  operation: () => T,
  executionMode: "sandboxed" | "unsandboxed" = "sandboxed",
): T {
  if (typeof sessionId !== "string" || sessionId.length === 0 || sessionId.length > 256) {
    throw new Error("host tool invocation has no valid trusted session identity");
  }
  if (executionMode !== "sandboxed" && executionMode !== "unsandboxed") {
    throw new Error("host tool invocation has an invalid trusted execution mode");
  }
  return sessionSpawnScope.run(Object.freeze({ sessionId, executionMode }), operation);
}

/** Returns only the identity bound by the trusted host invocation boundary. */
export function getTrustedSessionSpawnSessionId(): string | null {
  return sessionSpawnScope.getStore()?.sessionId ?? null;
}

/** Returns the execution mode bound by the trusted host invocation boundary. */
export function getTrustedSessionSpawnExecutionMode(): "sandboxed" | "unsandboxed" | null {
  return sessionSpawnScope.getStore()?.executionMode ?? null;
}
