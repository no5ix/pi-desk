// Worker-side client for the trusted host child launcher's `broker-refresh`.
//
// Why this exists: the sandboxed runtime worker reads its credential/config
// files (auth.json, models.json, mcp.json, mcp-auth.json) only through the
// broker copies under <agentDir>/pi-web/sandbox-broker/, and those copies are
// minted ONCE at spawn by the trusted launcher. The real files are OS-denied
// to every sandboxed process, and ModelRuntime.refresh({ allowNetwork: false })
// only re-reads the copies - so a long-lived daemon froze its model catalog,
// credentials and MCP config at the spawn moment. A catalog refresh that
// removes the configured default model then diverged in exactly the way the
// reader sees: the web process (reading the real models.json) shows the new
// model on the new-session composer, while the worker's scope resolution still
// finds the stale default in its frozen catalog and starts the session on it -
// the provider answers `404 model_not_found`.
//
// The fix travels the existing trust line: the child launcher is the long-lived,
// unsandboxed, token-authenticated server the worker already uses for shell
// children, Git and executors. The worker asks it to re-snapshot the real
// agent-dir files (which only it can read) into the broker directory (which
// only it may write). The reply carries the fresh payload so the worker also
// updates its in-memory snapshot - the delegate agent dirs for Pi children are
// built from that.
//
// Degradation: every failure path (no launcher, no token, launcher vanished,
// timeout) resolves null and leaves the spawn-time copies - exactly the
// behaviour from before this seam existed. It must never throw, never kill a
// session start, and never block the runtime past `timeoutMs`.
import net from "node:net";

/** Two seconds: refresh runs on every model-list read and session start; the
 * copies only need to follow human edits, and the launcher's write is 4 small
 * files. One request per window, shared by every caller. */
export const BROKER_REFRESH_MIN_INTERVAL_MS = 2000;

let inFlight = null;
let lastAttemptAt = 0;

/** Apply a fresh snapshot to the in-memory broker payload (delegate dirs). */
export function applyBrokerSnapshotParts(parts) {
  if (parts && typeof parts === "object" && !Array.isArray(parts)) {
    globalThis.__piDeskBrokeredAgentFiles = parts;
    return true;
  }
  return false;
}

/**
 * Ask the trusted host launcher to re-materialize the broker copies.
 * Resolves the fresh snapshot parts on success, null on any failure.
 * Concurrent callers share one request; requests are rate-limited to
 * `BROKER_REFRESH_MIN_INTERVAL_MS`.
 */
export function requestBrokerRefresh(timeoutMs = 3000) {
  const socketPath = process.env.PI_DESK_CHILD_LAUNCH_SOCKET;
  const token = process.env.PI_DESK_CHILD_LAUNCH_TOKEN;
  if (!socketPath || !token) return Promise.resolve(null);
  if (inFlight) return inFlight;
  if (Date.now() - lastAttemptAt < BROKER_REFRESH_MIN_INTERVAL_MS) return Promise.resolve(null);
  lastAttemptAt = Date.now();
  const promise = new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    const socket = net.createConnection({ path: socketPath });
    socket.setEncoding("utf8");
    socket.setTimeout(Math.max(100, timeoutMs));
    let buffer = "";
    socket.on("connect", () => {
      socket.write(JSON.stringify({ type: "broker-refresh", token }) + "\n");
    });
    socket.on("data", (chunk) => {
      buffer += chunk;
      if (buffer.length > 16 * 1024 * 1024) {
        finish(null);
        return;
      }
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let frame;
        try { frame = JSON.parse(line); } catch {
          finish(null);
          return;
        }
        if (frame.type === "broker-refreshed") {
          applyBrokerSnapshotParts(frame.parts);
          finish(frame.parts ?? null);
        } else if (frame.type === "error") {
          finish(null);
        }
      }
    });
    socket.on("timeout", () => finish(null));
    socket.on("error", () => finish(null));
    socket.on("close", () => finish(null));
  });
  inFlight = promise;
  promise.then(
    (value) => { if (inFlight === promise) inFlight = null; return value; },
    () => { if (inFlight === promise) inFlight = null; },
  );
  return promise;
}

/** Test seam: drop the rate-limit and in-flight state. */
export function resetBrokerRefreshState() {
  inFlight = null;
  lastAttemptAt = 0;
}
