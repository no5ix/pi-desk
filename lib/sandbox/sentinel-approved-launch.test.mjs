// Launcher-level proof for the Sentinel-approved Bash path: the trusted
// launcher verifies (and consumes) a signed authorization before anything
// spawns, and refuses forgeries and replays. Runs against a real
// bin/child-launcher.mjs on macOS only; the spawn itself is covered by the
// unit consumer tests plus the child-launcher suite's process plumbing.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHostProfileDir, createGitHookDir, buildSessionBaseProfile, checkProfileSyntax, SANDBOX_EXEC_PATH } from "./launch.mjs";
import { createSentinelAuthorization } from "./sentinel-authorization.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const HOST = path.join(REPO, "bin/child-launcher.mjs");
const skip = process.platform !== "darwin" || !fs.existsSync(SANDBOX_EXEC_PATH) ? "macOS Seatbelt is required" : false;

function sendFrame(socket, value) { socket.write(JSON.stringify(value) + "\n"); }
function readFirstFrame(socket, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => reject(new Error("launcher did not answer approved-bash")), timeoutMs);
    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      const nl = buffer.indexOf("\n");
      if (nl >= 0) { clearTimeout(timer); resolve(JSON.parse(buffer.slice(0, nl))); }
    });
    socket.once("error", (e) => { clearTimeout(timer); reject(e); });
  });
}
async function approvedBashOnce({ socketPath, token, authorization, requestId }) {
  const socket = net.createConnection({ path: socketPath });
  const pending = readFirstFrame(socket);
  await new Promise((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
  sendFrame(socket, { type: "approved-bash", token, requestId, sessionId: "worker-1", authorization, command: "echo sentinel-probe", cwd: os.tmpdir(), env: {} });
  const frame = await pending;
  socket.destroy();
  return frame;
}

test("approved-bash: forged authorization is refused; a valid one is consumed and then refused as unknown session", { skip }, async (t) => {
  const root = fs.mkdtempSync(path.join("/tmp/pi", "pi-desk-sentinel-launch-"));
  const project = path.join(root, "project"); const agent = path.join(root, "agent");
  const home = path.join(root, "home"); const scratch = path.join(root, "scratch");
  for (const d of [project, agent, home, scratch]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  const profileDir = createHostProfileDir();
  const gitHookDir = createGitHookDir();
  const base = buildSessionBaseProfile({ agentDir: agent, home, profileDir, gitHookDir, env: {} });
  const childProfilePath = path.join(profileDir, "session-base.sb");
  fs.writeFileSync(childProfilePath, base.profile, { encoding: "utf8", mode: 0o400 });
  checkProfileSyntax(childProfilePath);
  const socketPath = path.join(scratch, "child-launch.sock");
  const token = crypto.randomBytes(32).toString("hex");
  const daemon = spawn(process.execPath, [HOST, socketPath, String(process.pid), profileDir, childProfilePath, gitHookDir, scratch], {
    cwd: REPO, env: { PATH: process.env.PATH, HOME: home, PI_DESK_SANDBOX_AGENT_DIR: agent },
    detached: true, stdio: ["ignore", "ignore", "pipe", "pipe"],
  });
  t.after(() => { try { daemon.kill("SIGTERM"); } catch {} fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(profileDir, { recursive: true, force: true }); fs.rmSync(gitHookDir, { recursive: true, force: true }); });
  let daemonStderr = ""; daemon.stderr.setEncoding("utf8").on("data", (c) => { daemonStderr += c; });
  daemon.stdio[3].end(JSON.stringify({ token }));
  daemon.unref();
  // wait for socket
  for (let i = 0; i < 100 && !fs.existsSync(socketPath); i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(fs.existsSync(socketPath), "launcher socket appeared; stderr: " + daemonStderr.slice(-2000) + " exit=" + daemon.exitCode);

  const auth = createSentinelAuthorization({ key: token, requestId: "req-1", sessionId: "worker-1", command: "echo sentinel-probe", cwd: os.tmpdir(), env: {}, now: Date.now() });
  // Forged: same shape, wrong signature.
  const forged = { ...auth, signature: "0".repeat(64) };
  const forgedFrame = await approvedBashOnce({ socketPath, token, authorization: forged, requestId: "req-1" });
  assert.equal(forgedFrame.type, "error");
  assert.match(forgedFrame.message, /authorization refused/);
  // Valid signature but no registered session: verification passes, consumption happens, session check refuses.
  const validFrame = await approvedBashOnce({ socketPath, token, authorization: auth, requestId: "req-1" });
  assert.equal(validFrame.type, "error");
  assert.match(validFrame.message, /unknown session/);
  // Replay of the consumed authorization is refused at verification.
  const replayFrame = await approvedBashOnce({ socketPath, token, authorization: auth, requestId: "req-1" });
  assert.equal(replayFrame.type, "error");
  assert.match(replayFrame.message, /authorization refused: reused/);
});
