import type { Socket } from "node:net";

/**
 * Own a TCP socket's error event and classify expected peer disconnects.
 *
 * Keep this helper isolated from the gateway entrypoint so its behavior can be
 * tested without importing the gateway's application-wide dependency graph.
 */
export function guardSocket(
  socket: Socket,
  side: string,
  log: (message: string, level?: "DEBUG" | "INFO" | "WARN" | "ERROR") => void,
): void {
  socket.once("error", (error: NodeJS.ErrnoException) => {
    const detail = `dropped the ${side} connection: ${error.code ? `${error.code} ${error.message}` : error.message}`;
    // Browser refreshes, HMR reconnects, and roaming clients commonly close sockets with a reset.
    // Keep those events available in DEBUG logs without presenting normal disconnects as warnings.
    const level = error.code === "ECONNRESET" || error.code === "EPIPE" ? "DEBUG" : "WARN";
    log(detail, level);
    socket.destroy();
  });
}
