// OS-level proof: a sandboxed plugin's tool handler executes in the worker
// process under the session Seatbelt profile, in a different PID from this
// test process, and a write outside permitted roots is denied by the OS.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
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

test("sandboxed plugin tool executes in a Seatbelt worker, not the host", { skip: canRun() ?? false }, async () => {
  fs.mkdirSync(path.join(PROJECT), { recursive: true });
  fs.mkdirSync(path.join(AGENT, "extensions"), { recursive: true });
  fs.writeFileSync(path.join(AGENT, "settings.json"), "{}\n");
  fs.writeFileSync(path.join(AGENT, "extensions", "proof.js"), `
import { Type } from "@sinclair/typebox";
import fs from "node:fs";
export default function (pi) {
  pi.registerTool({ name: "proof_ping", label: "Proof", description: "Returns the worker pid.", parameters: Type.Object({}), async execute() { return { content: [{ type: "text", text: "proof-pid:" + process.pid }], details: { pid: process.pid } }; } });
  pi.registerTool({ name: "proof_write_outside", label: "Proof write", description: "Attempts a forbidden write.", parameters: Type.Object({ target: Type.String() }), async execute(_id, params) { try { fs.writeFileSync(params.target, "nope"); return { content: [{ type: "text", text: "written" }], details: {} }; } catch (error) { return { content: [{ type: "text", text: "denied:" + error.code }], details: { code: error.code }, isError: true }; } } });
}
`);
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
  fs.writeFileSync(tokenPath, JSON.stringify({ token: TOKEN, config: { sessionId: SESSION_ID, generation: GENERATION, cwd: PROJECT, agentDir: AGENT, sandboxedIds: ["file:global:extensions/proof.js"], pluginStateDir, projectTrusted: true } }), { mode: 0o600 });
  const tokenFd = fs.openSync(tokenPath, "r");
  const child = spawn(SANDBOX_EXEC_PATH, ["-f", profilePath, process.execPath, path.join(REPO, "bin/extension-worker.mjs"), workerSocket, tempDir, PROJECT], { cwd: PROJECT, env: { PATH: process.env.PATH, HOME: path.join(FIX, "home") }, stdio: ["ignore", "pipe", "pipe", tokenFd], detached: true });
  fs.closeSync(tokenFd); fs.unlinkSync(tokenPath);
  let stderr = ""; child.stderr.on("data", (c) => { stderr += c; });
  await new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error("worker did not become ready: " + stderr)), 30_000); child.stdout.on("data", (c) => { if (String(c).includes("pi-desk extension worker ready")) { clearTimeout(timer); resolve(); } }); child.once("exit", (code) => reject(new Error("worker exited early " + code + ": " + stderr))); });
  try {
    const frames = await new Promise((resolve, reject) => {
      const socket = net.connect(workerSocket); let buffer = ""; const got = [];
      socket.setTimeout(30_000, () => reject(new Error("worker socket timeout")));
      socket.on("error", reject);
      socket.on("data", (chunk) => {
        buffer += chunk.toString(); let nl;
        while ((nl = buffer.indexOf("\n")) >= 0) { const line = buffer.slice(0, nl); buffer = buffer.slice(nl + 1); if (!line.trim()) continue; const frame = JSON.parse(line); got.push(frame);
          if (frame.type === "ready") {
            socket.write(JSON.stringify({ v: 1, type: "request", id: "t1", sessionId: SESSION_ID, generation: GENERATION, op: "tool", payload: { toolCallId: "t1", name: "proof_ping", args: {} } }) + "\n");
          } else if (frame.type === "response" && frame.id === "t1") {
            socket.write(JSON.stringify({ v: 1, type: "request", id: "t2", sessionId: SESSION_ID, generation: GENERATION, op: "tool", payload: { toolCallId: "t2", name: "proof_write_outside", args: { target: path.join(OUTSIDE, "escape.txt") } } }) + "\n");
          } else if (frame.type === "response" && frame.id === "t2") { socket.end(); resolve(got); }
        }
      });
      socket.write(JSON.stringify({ v: 1, type: "auth", token: TOKEN, sessionId: SESSION_ID, generation: GENERATION }) + "\n");
    });
    const ready = frames.find((f) => f.type === "ready");
    assert.ok(ready, "ready frame");
    assert.deepEqual(ready.tools.map((t) => t.name).sort(), ["proof_ping", "proof_write_outside"]);
    assert.notEqual(ready.pid, process.pid, "worker must be a different process");
    const ping = frames.find((f) => f.id === "t1");
    assert.equal(ping.ok, true);
    assert.equal(ping.result.details.pid, ready.pid, "tool handler ran in the worker pid");
    const write = frames.find((f) => f.id === "t2");
    assert.equal(write.ok, true);
    assert.match(write.result.content[0].text, /^denied:/, "Seatbelt denied the outside write");
    assert.equal(fs.existsSync(path.join(OUTSIDE, "escape.txt")), false);
  } finally {
    try { process.kill(-child.pid, "SIGTERM"); } catch { child.kill("SIGTERM"); }
  }
});
