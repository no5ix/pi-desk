/**
 * Pi Desk host seam: sanitize the environment of every child process this
 * extension spawns (bg_run shells, delegate Pi children, Fusion children,
 * attested runs, the telemetry wrapper).
 *
 * Under the Pi Desk sandbox the worker receives its credential snapshot on a
 * private fd named by PI_DESK_BROKER_FD. Node's spawn passes fds through when
 * the child env is inherited wholesale, so a task child could inherit the
 * broker fd and read the user's credentials. The trusted host (the Pi Desk
 * runtime) publishes a sanitizer on globalThis (`__piDeskAgentChildEnv`) that
 * strips the worker's private coordinates. Children remain under the inherited
 * Seatbelt profile - the OS boundary - with or without this seam; the seam
 * closes the fd/env leak on top of it.
 *
 * Outside Pi Desk (plain `pi` with this extension) the seam is absent and the
 * base env is returned untouched.
 */
export type ChildEnvSanitizer = (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;

// This package's ProcessEnv declaration requires NODE_ENV. Keep the strict-mode
// fallback otherwise empty while satisfying that contract; NODE_ENV is not a
// credential or sandbox capability.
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
      return process.env.PI_DESK_SANDBOX === "strict" ? emptyChildEnv() : env;
    }
  }
  return process.env.PI_DESK_SANDBOX === "strict" ? emptyChildEnv() : env;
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
