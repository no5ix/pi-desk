import { AsyncLocalStorage } from "node:async_hooks";

type TrustedSessionSpawnScope = {
  readonly sessionId: string;
};

const sessionSpawnScope = new AsyncLocalStorage<TrustedSessionSpawnScope>();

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
): T {
  if (typeof sessionId !== "string" || sessionId.length === 0 || sessionId.length > 256) {
    throw new Error("host tool invocation has no valid trusted session identity");
  }
  return sessionSpawnScope.run(Object.freeze({ sessionId }), operation);
}

/** Returns only the identity bound by the trusted host invocation boundary. */
export function getTrustedSessionSpawnSessionId(): string | null {
  return sessionSpawnScope.getStore()?.sessionId ?? null;
}
