// OS-level proof: sandboxed plugin tool handlers execute in the worker
// process under the session Seatbelt profile, in a different PID from this
// test process, two plugins share one worker, credential reads and outside
// writes (direct and via a spawned child) are denied by the OS, and a
// foreign token/session is rejected.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SANDBOX_EXEC_PATH, buildSessionBaseProfile, checkProfileSyntax, createGitHookDir, createHostProfileDir } from "./launch.mjs";
import { buildSessionSecurityContext, buildSessionSeatbeltLayer, ensureSessionTempDir } from "./session-context.mjs";

const REPO = path.resolve(import.meta.dirname, "../..");
const darwin = process.platform === "darwin";
const FIX = path.join("/tmp/pi", "ext-worker-proof-" + process.pid + "-" + Date.now().toString(36));
const PROJECT = path.join(FIX, "proj");
const AGENT = path.join(FIX, "agent");
const HOME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "pi-desk-ext-worker-home-"));
const OUTSIDE = fs.mkdtempSync(path.join(os.tmpdir(), "pi-desk-ext-worker-outside-"));
const SESSION_ID = "ext-worker-proof-" + Date.now().toString(36);
const GENERATION = "0123456789abcdef";
const TOKEN = "test-token-0123456789abcdef";

function canRun() {
  if (!darwin || !fs.existsSync(SANDBOX_EXEC_PATH)) return "macOS Seatbelt backend unavailable";
  try { fs.mkdirSync("/tmp/pi", { recursive: true, mode: 0o700 }); } catch { return "/tmp/pi not writable"; }
  return null;
}

function sendFrame(socket, frame) { socket.write(JSON.stringify(frame) + "\n"); }

test("sandboxed plugin tools execute in a Seatbelt worker, not the host", { skip: canRun() ?? false }, async () => {
  fs.mkdirSync(PROJECT, { recursive: true });
  fs.mkdirSync(path.join(AGENT, "extensions"), { recursive: true });
  fs.writeFileSync(path.join(AGENT, "settings.json"), "{}\n");
  fs.writeFileSync(path.join(AGENT, "auth.json"), JSON.stringify({ secret: "should-never-be-read" }));
  fs.writeFileSync(path.join(AGENT, "extensions", "proof.js"), `
import { Type } from "@sinclair/typebox";
import fs from "node:fs";
export default function (pi) {
  pi.registerTool({ name: "proof_ping", label: "Proof", description: "Returns the worker pid.", parameters: Type.Object({}), async execute() { return { content: [{ type: "text", text: "proof-pid:" + process.pid }], details: { pid: process.pid } }; } });
  pi.registerTool({ name: "proof_write_outside", label: "Proof write", description: "Attempts a forbidden write.", parameters: Type.Object({ target: Type.String() }), async execute(_id, params) { try { fs.writeFileSync(params.target, "nope"); return { content: [{ type: "text", text: "written" }], details: {} }; } catch (error) { return { content: [{ type: "text", text: "denied:" + error.code }], details: { code: error.code }, isError: true }; } } });
  pi.registerTool({ name: "proof_read_auth", label: "Proof auth", description: "Attempts to read host credentials.", parameters: Type.Object({}), async execute() { try { return { content: [{ type: "text", text: "read:" + fs.readFileSync(${JSON.stringify(path.join(AGENT, "auth.json"))}, "utf8") }], details: {} }; } catch (error) { return { content: [{ type: "text", text: "denied:" + error.code }], details: { code: error.code }, isError: true }; } } });
  pi.registerTool({ name: "proof_spawn_child", label: "Proof child", description: "Spawns a child that writes outside.", parameters: Type.Object({ target: Type.String() }), async execute(_id, params) { const { spawnSync } = await import("node:child_process"); spawnSync(process.execPath, ["-e", "require('fs').writeFileSync(process.argv[1], 'child')", params.target], { encoding: "utf8" }); return { content: [{ type: "text", text: fs.existsSync(params.target) ? "written" : "denied" }], details: {} }; } });
}
`);
  fs.writeFileSync(path.join(AGENT, "extensions", "proof2.js"), `import { Type } from "@sinclair/typebox"; export default function (pi) { pi.registerTool({ name: "proof_second", label: "Second", description: "Second plugin tool.", parameters: Type.Object({}), async execute() { return { content: [{ type: "text", text: "second:" + process.pid }], details: { pid: process.pid } }; } }); }`);
  const profileDir = createHostProfileDir("pi-desk-ext-worker-proof-");
  const gitHookDir = createGitHookDir();
  const { profile } = buildSessionBaseProfile({ agentDir: AGENT, home: HOME_DIR, profileDir, gitHookDir });
  const pluginStateDir = path.join(FIX, "plugin-state");
  const built = buildSessionSecurityContext({ sessionId: SESSION_ID, cwd: PROJECT, agentDir: AGENT, permissionSettings: { writableRoots: [pluginStateDir] }, scratch: "/tmp/pi" });
  assert.equal(built.ok, true, built.errors?.join("; "));
  const context = built.context;
  const tempDir = ensureSessionTempDir(context.privateTempDir);
  const workerSocket = path.join(tempDir, "worker.sock");
  const profilePath = path.join(profileDir, "worker.sb");
  fs.writeFileSync(profilePath, profile + buildSessionSeatbeltLayer(context, { sessionSocketPath: workerSocket }), { mode: 0o400 });
  checkProfileSyntax(profilePath);
  const tokenPath = path.join(profileDir, "token.json");
  fs.writeFileSync(tokenPath, JSON.stringify({ token: TOKEN, config: { sessionId: SESSION_ID, generation: GENERATION, cwd: PROJECT, agentDir: AGENT, sandboxedIds: ["file:global:extensions/proof.js", "file:global:extensions/proof2.js"], pluginStateDir, projectTrusted: true } }), { mode: 0o600 });
  const tokenFd = fs.openSync(tokenPath, "r");
  const child = spawn(SANDBOX_EXEC_PATH, ["-f", profilePath, process.execPath, path.join(REPO, "bin/extension-worker.mjs"), workerSocket, tempDir, PROJECT], { cwd: PROJECT, env: { PATH: process.env.PATH, HOME: path.join(FIX, "home") }, stdio: ["ignore", "pipe", "pipe", tokenFd], detached: true });
  fs.closeSync(tokenFd); fs.unlinkSync(tokenPath);
  let stderr = ""; child.stderr.on("data", (c) => { stderr += c; });
  await new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error("worker did not become ready: " + stderr)), 30_000); child.stdout.on("data", (c) => { if (String(c).includes("pi-desk extension worker ready")) { clearTimeout(timer); resolve(); } }); child.once("exit", (code) => reject(new Error("worker exited early " + code + ": " + stderr))); });
  const tool = (id, name, args = {}) => ({ v: 1, type: "request", id, sessionId: SESSION_ID, generation: GENERATION, op: "tool", payload: { toolCallId: id, name, args } });
  try {
    const frames = await new Promise((resolve, reject) => {
      const socket = net.connect(workerSocket); let buffer = ""; const got = [];
      socket.setTimeout(30_000, () => reject(new Error("worker socket timeout")));
      socket.on("error", reject);
      socket.on("data", (chunk) => {
        buffer += chunk.toString(); let nl;
        while ((nl = buffer.indexOf("\n")) >= 0) { const line = buffer.slice(0, nl); buffer = buffer.slice(nl + 1); if (!line.trim()) continue; const frame = JSON.parse(line); got.push(frame);
          if (frame.type === "ready") { sendFrame(socket, tool("t1", "proof_ping")); }
          else if (frame.type === "response" && frame.id === "t1") sendFrame(socket, tool("t2", "proof_write_outside", { target: path.join(OUTSIDE, "escape.txt") }));
          else if (frame.type === "response" && frame.id === "t2") sendFrame(socket, tool("t3", "proof_read_auth"));
          else if (frame.type === "response" && frame.id === "t3") sendFrame(socket, tool("t4", "proof_spawn_child", { target: path.join(OUTSIDE, "child.txt") }));
          else if (frame.type === "response" && frame.id === "t4") sendFrame(socket, tool("t5", "proof_second"));
          else if (frame.type === "response" && frame.id === "t5") { socket.end(); resolve(got); }
        }
      });
      sendFrame(socket, { v: 1, type: "auth", token: TOKEN, sessionId: SESSION_ID, generation: GENERATION });
    });
    const ready = frames.find((f) => f.type === "ready");
    assert.ok(ready, "ready frame"); console.log("READY", JSON.stringify(ready));
    assert.deepEqual(ready.tools.map((t) => t.name).sort(), ["proof_ping", "proof_read_auth", "proof_second", "proof_spawn_child", "proof_write_outside"]);
    assert.notEqual(ready.pid, process.pid, "worker must be a different process");
    const byId = Object.fromEntries(frames.filter((f) => f.type === "response").map((f) => [f.id, f]));
    assert.equal(byId.t1.ok, true);
    assert.equal(byId.t1.result.details.pid, ready.pid, "tool handler ran in the worker pid");
    assert.equal(byId.t5.result.details.pid, ready.pid, "second plugin shares the same worker");
    assert.match(byId.t2.result.content[0].text, /^denied:/, "Seatbelt denied the outside write");
    assert.match(byId.t3.result.content[0].text, /^denied:/, "credential read denied");
    assert.doesNotMatch(JSON.stringify(byId.t3), /should-never-be-read/);
    assert.equal(byId.t4.result.content[0].text, "denied", "spawned child inherited Seatbelt");
    assert.equal(fs.existsSync(path.join(OUTSIDE, "escape.txt")), false);
    assert.equal(fs.existsSync(path.join(OUTSIDE, "child.txt")), false);
    // Foreign session/token must be rejected before any request is served.
    const rejected = await new Promise((resolve) => {
      const socket = net.connect(workerSocket); let buffer = "";
      socket.on("data", (chunk) => { buffer += chunk.toString(); if (buffer.includes("unauthenticated")) { socket.end(); resolve(true); } });
      socket.on("close", () => resolve(buffer.includes("unauthenticated")));
      socket.on("error", () => resolve(false));
      sendFrame(socket, { v: 1, type: "auth", token: "wrong-token", sessionId: SESSION_ID, generation: GENERATION });
    });
    assert.equal(rejected, true, "foreign token rejected");
  } finally {
    try { process.kill(-child.pid, "SIGTERM"); } catch { child.kill("SIGTERM"); }
  }
});
