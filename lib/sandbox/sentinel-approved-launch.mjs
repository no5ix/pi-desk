/** Runtime-side client for the launcher's Sentinel-approved Bash path.
 * The launcher validates and atomically consumes the authorization before
 * spawning the shell without Seatbelt; this client only forwards frames. */
import net from "node:net";
import { getChildLauncherToken } from "./launch.mjs";

function writeFrame(socket, value) { socket.write(JSON.stringify(value) + "\n"); }

export async function runSentinelApprovedBash({ sessionId, requestId, authorization, command, cwd, env, shellPath, signal, timeoutMs, onData }) {
  const socketPath = process.env.PI_DESK_CHILD_LAUNCH_SOCKET;
  const token = getChildLauncherToken();
  if (!socketPath || !token) throw new Error("the trusted child launcher is not running");
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    let buffer = "";
    let settled = false;
    const timer = timeoutMs ? setTimeout(() => { cleanup(); reject(new Error("sentinel-approved bash timed out")); }, timeoutMs) : null;
    timer?.unref?.();
    const onAbort = () => { try { writeFrame(socket, { type: "signal", signal: "SIGTERM" }); } catch {} };
    const cleanup = () => { if (timer) clearTimeout(timer); if (signal) signal.removeEventListener("abort", onAbort); try { socket.destroy(); } catch {} };
    const done = (fn, value) => { if (settled) return; settled = true; cleanup(); fn(value); };
    if (signal?.aborted) { done(reject, new Error("aborted")); return; }
    signal?.addEventListener("abort", onAbort, { once: true });
    socket.once("error", (e) => done(reject, e));
    socket.once("connect", () => writeFrame(socket, { type: "approved-bash", token, requestId, sessionId, authorization, command, cwd, env, shellPath }));
    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      let nl;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl); buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let frame; try { frame = JSON.parse(line); } catch { continue; }
        if (frame.type === "stdout" || frame.type === "stderr") onData?.(Buffer.from(frame.data ?? "", "base64"));
        else if (frame.type === "exit") done(resolve, { exitCode: frame.code ?? null, signal: frame.signal ?? null });
        else if (frame.type === "error") done(reject, new Error(frame.message || "sentinel-approved bash failed"));
      }
    });
  });
}
