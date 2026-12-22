/**
 * Pi Desk host seam: sanitize environments for background-task and delegate
 * child processes. The shared runtime is unsandboxed, but private broker and
 * launcher coordinates must not leak into ordinary integrations. The runtime
 * publishes the sanitizer on globalThis (__piDeskAgentChildEnv). Session-owned
 * commands are separately routed through the host launcher with a session
 * capability; this helper only prepares their environment.
 *
 * Outside Pi Desk (plain pi with this extension), the seam is absent and the
 * base environment is returned untouched.
 */
export type ChildEnvSanitizer = (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;

// This package's ProcessEnv declaration requires NODE_ENV. Keep the host-managed
// fallback otherwise empty while satisfying that contract; NODE_ENV is not a capability.
function emptyChildEnv(): NodeJS.ProcessEnv {
  return { NODE_ENV: process.env.NODE_ENV ?? "production" };
}

export function hostChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const seam = (globalThis as { __piDeskAgentChildEnv?: unknown }).__piDeskAgentChildEnv;
  if (typeof seam === "function") {
    try {
      const out = (seam as ChildEnvSanitizer)(env);
      if (out && typeof out === "object") return out;
    } catch {
      // A failed sanitizer must never fall back to a credential-bearing environment.
      return process.env.PI_DESK_SANDBOX_AGENT_DIR ? emptyChildEnv() : env;
    }
  }
  return process.env.PI_DESK_SANDBOX_AGENT_DIR ? emptyChildEnv() : env;
}


/** Child environment for trusted Pi subprocesses that need the brokered agent directory. */
export function hostPiChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const seam = (globalThis as { __piDeskAgentPiChildEnv?: unknown }).__piDeskAgentPiChildEnv;
  if (typeof seam === "function") {
    try {
      const out = (seam as ChildEnvSanitizer)(env);
      if (out && typeof out === "object") return out;
    } catch {
      // Fail closed: a Pi child without its brokered agent directory cannot authenticate.
      return emptyChildEnv();
    }
  }
  return hostChildEnv(env);
}
