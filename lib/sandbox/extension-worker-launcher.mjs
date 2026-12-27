import net from "node:net";
import { getChildLauncherToken } from "./launch.mjs";

function writeFrame(socket, value) { socket.write(JSON.stringify(value) + String.fromCharCode(10)); }

/** Ask the trusted child launcher to start one Seatbelt extension worker for a session. */
function launchExtensionWorkerAttempt({ sessionId, workspace, permissionSettings, sandboxedIds, pluginStateDir, projectTrusted }) {
  const socketPath = process.env.PI_DESK_CHILD_LAUNCH_SOCKET;
  const token = getChildLauncherToken();
  if (!socketPath || !token) return Promise.reject(new Error("the trusted child launcher is not running; sandboxed plugins cannot start (fail closed)"));
  if (!Array.isArray(sandboxedIds) || sandboxedIds.length === 0) return Promise.reject(new Error("extension worker requires at least one sandboxed plugin"));
  return new Promise((resolve, reject) => {
    const lease = net.connect(socketPath);
    let settled = false; let buffer = "";
    const done = (fn, value) => { if (!settled) { settled = true; fn(value); } };
    lease.setTimeout(20_000);
    lease.once("error", (error) => { done(reject, error); lease.destroy(); });
    lease.once("timeout", () => { done(reject, new Error("child launcher did not answer the extension worker request")); lease.destroy(); });
    lease.on("close", () => { if (!settled) done(reject, new Error("the trusted child launcher closed the extension worker request")); });
    lease.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
        let frame; try { frame = JSON.parse(line); } catch { continue; }
        if (frame.type === "extension-worker-launched") { lease.setTimeout(0); lease.end(); done(resolve, frame); }
        else if (frame.type === "error") { done(reject, new Error(frame.message || "extension worker launch refused")); lease.end(); }
      }
    });
    writeFrame(lease, { type: "extension-worker", token, sessionId, context: { workspace, permissionSettings: permissionSettings ?? {}, sandboxedIds, pluginStateDir, projectTrusted: projectTrusted !== false } });
  });
}

/** Retry once the previous worker is exiting: the launcher refuses a second worker while the old child is still shutting down. */
export async function launchExtensionWorkerViaLauncher(params) {
  let lastError;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try { return await launchExtensionWorkerAttempt(params); }
    catch (error) {
      lastError = error;
      if (!String(error?.message ?? error).includes("already has an extension worker")) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
    }
  }
  throw lastError;
}
