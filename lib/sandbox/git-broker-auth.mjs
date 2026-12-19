// Ownership check for a host-mediated Git broker request.
//
// Reaching a session's broker socket is not proof of owning that session. Seatbelt
// has no operation over a Unix socket connect, every session runs as this uid, the
// socket is 0600 uid-owned, and the sessions temp root is listable by design — so a
// process in one strict session can find and connect to another live session's
// broker socket. Measured: an alien `git-command` frame was answered by the victim
// session's own broker with that session's cwd-check error, which means a cwd inside
// the victim's workspace would have run Git there under the victim's metadata
// allowance. The per-generation bearer below is the only thing a foreign session
// cannot obtain, so the broker requires it on every command.
import { timingSafeEqual } from "node:crypto";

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