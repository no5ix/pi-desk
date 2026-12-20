import type { Socket } from "node:net";

import { TRANSIENT_TRANSPORT_CODES } from "./crash-policy.ts";

/**
 * Own a TCP socket's error event and classify expected peer disconnects.
 *
 * Keep this helper isolated from the gateway entrypoint so its behavior can be
 * tested without importing the gateway's application-wide dependency graph.
 *
 * Nothing is hidden: every socket error is logged. The level is the classification -
 * an ordinary peer disconnect (the same code list `runtime/crash-policy.ts` tolerates at
 * the process level: a browser refresh, an HMR reconnect, a roaming client, a Windows
 * peer abort) goes to DEBUG; anything the crash policy does not treat as "a peer hung
 * up" - `ECONNREFUSED`, `EACCES`, a programming error surfacing as a socket event -
 * stays a WARN, because it names a socket problem this process is meant to see.
 */
export function guardSocket(
  socket: Socket,
  side: string,
  log: (message: string, level?: "DEBUG" | "INFO" | "WARN" | "ERROR") => void,
): void {
  socket.once("error", (error: NodeJS.ErrnoException) => {
    const detail = `dropped the ${side} connection: ${error.code ? `${error.code} ${error.message}` : error.message}`;
    // The codes crash-policy tolerates as "a peer hung up" - on the socket itself that is
    // routine traffic, not news worth a warning. One list, two doors: a classification that
    // drifted between the socket and the process-level guard would bury one of them in noise.
    const level = error.code && TRANSIENT_TRANSPORT_CODES.includes(error.code) ? "DEBUG" : "WARN";
    log(detail, level);
    socket.destroy();
  });
}
