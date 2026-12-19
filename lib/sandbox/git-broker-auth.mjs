// Ownership check for a host-mediated Git broker request.
//
// Reaching a session's broker socket is not proof of owning that session. Seatbelt
// has no operation over a Unix socket connect, every session runs as this uid, the
// socket is 0600 uid-owned, and the sessions temp root is listable by design — so a
// process in one strict session can find and connect to another live session's
// broker socket. Measured: an alien `git-command` frame was answered by the victim
// session's own broker with that session's cwd-check error, which means a cwd inside
// the victim's workspace would have run Git there under the victim's metadata
// allowance. The per-generation bearer below is what closes that path: the broker
// requires it on every command. The owning session's own Bash children inherit it
// (that is how the PATH shim presents it), and a foreign session is kept from
// reading it out of those processes' environments by the OS's process-env privacy
// (macOS 27.3 redacts KERN_PROCARGS2 argv/env for every pid) — asserted by the
// launcher integration test, which must fail loudly if that ever stops being true.
import { timingSafeEqual } from "node:crypto";

/**
 * The broker's whole decision for one `git-command` frame, as the launcher makes
 * it: the session record that owns the socket, and the bearer the request carries.
 * Returns the refusal sentence, or null when the command may run. Keeping this in
 * one pure function is what makes the decision testable — the launcher cannot be
 * exercised from inside a session sandbox, because `sandbox_apply` is denied to a
 * process that is already sandboxed.
 */
export function gitBrokerRefusal(message, sessionRecord) {
  if (!gitBrokerAuthorized(message?.token, sessionRecord?.gitToken)) {
    return "unauthorized Git broker request";
  }
  return null;
}

/** True only when the request carries this generation's exact bearer token. */
export function gitBrokerAuthorized(candidate, expected) {
  if (typeof candidate !== "string" || typeof expected !== "string" || expected.length === 0) return false;
  const left = Buffer.from(candidate);
  const right = Buffer.from(expected);
  // Length first: timingSafeEqual throws on a length mismatch, and a length is not
  // a secret. The comparison itself stays constant-time over the token.
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}