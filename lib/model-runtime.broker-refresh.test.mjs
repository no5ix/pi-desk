// The model-runtime seam for the brokered worker: before every offline
// ModelRuntime refresh, a process that holds the broker snapshot (the sandboxed
// runtime worker) asks the trusted host launcher to re-mint the broker copies,
// so a catalog refresh, a new sign-in and an edited mcp.json reach the long-lived
// worker. An unsandboxed process reads the real files and must ask for nothing,
// and a worker with no launcher answers quickly from the copies it already has.
//
// The copies themselves freeze nothing: the launcher integration proof in
// lib/sandbox/child-launcher.test.mjs rewrites them, and
// lib/sandbox/broker-refresh.test.mjs pins the client's rate limit and failure
// paths.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "mrb"));
const agentDir = path.join(root, "agent");
fs.mkdirSync(agentDir, { recursive: true });
fs.mkdirSync(path.join(root, "home"), { recursive: true });
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.HOME = path.join(root, "home");
process.env.USERPROFILE = path.join(root, "home");
process.env.PI_OFFLINE = "1";

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});

function startFakeLauncher(t, onMessage) {
  // Keep the whole socket path short: macOS sun_path caps at 104 chars, and a
  // sandboxed test process runs with a long TMPDIR (/tmp/pi/sessions/<id>/...),
  // where a verbose fixture name answers `listen EINVAL`.
  const dir = fs.mkdtempSync(path.join(root, "l"));
  const socketPath = path.join(dir, "c.sock");
  const server = net.createServer((socket) => {
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      let message;
      try { message = JSON.parse(buffer.slice(0, newline)); } catch { socket.end(); return; }
      onMessage(message, socket);
    });
  });
  return new Promise((resolve) => {
    server.listen(socketPath, () => {
      t.after(() => {
        server.close();
        fs.rmSync(dir, { recursive: true, force: true });
      });
      resolve(socketPath);
    });
  });
}

function withEnv(t, values) {
  const saved = new Map();
  for (const [key, value] of Object.entries(values)) {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

test("a brokered process re-materializes the copies through the host launcher before refreshing", async (t) => {
  const seen = [];
  const socketPath = await startFakeLauncher(t, (message, socket) => {
    seen.push(message);
    socket.write(JSON.stringify({ type: "broker-refreshed", parts: { models_json: { refreshed: true } } }) + "\n");
    socket.end();
  });
  withEnv(t, { PI_DESK_CHILD_LAUNCH_SOCKET: socketPath, PI_DESK_CHILD_LAUNCH_TOKEN: "seam-token" });
  globalThis.__piDeskBrokeredAgentFiles = { models_json: { refreshed: false } };
  t.after(() => { delete globalThis.__piDeskBrokeredAgentFiles; });
  const { refreshBrokeredFilesFromHost } = await jiti.import("./model-runtime.ts");
  await refreshBrokeredFilesFromHost();
  assert.equal(seen.length, 1, "the brokered worker asks the launcher once");
  assert.equal(seen[0].type, "broker-refresh");
  assert.equal(seen[0].token, "seam-token");
  assert.deepEqual(globalThis.__piDeskBrokeredAgentFiles, { models_json: { refreshed: true } },
    "the in-memory snapshot follows, so delegate agent dirs for Pi children get the fresh copy");
});

test("an unsandboxed process asks for nothing", async (t) => {
  let hits = 0;
  const socketPath = await startFakeLauncher(t, (_message, socket) => {
    hits++;
    socket.end();
  });
  withEnv(t, { PI_DESK_CHILD_LAUNCH_SOCKET: socketPath, PI_DESK_CHILD_LAUNCH_TOKEN: "seam-token" });
  delete globalThis.__piDeskBrokeredAgentFiles;
  const { refreshBrokeredFilesFromHost } = await jiti.import("./model-runtime.ts");
  await refreshBrokeredFilesFromHost();
  assert.equal(hits, 0, "the dev web reads the real files and leaves the launcher alone");
});

test("a brokered worker with no launcher resolves quickly on the copies it has", async (t) => {
  withEnv(t, { PI_DESK_CHILD_LAUNCH_SOCKET: undefined, PI_DESK_CHILD_LAUNCH_TOKEN: undefined });
  globalThis.__piDeskBrokeredAgentFiles = {};
  t.after(() => { delete globalThis.__piDeskBrokeredAgentFiles; });
  const { refreshBrokeredFilesFromHost } = await jiti.import("./model-runtime.ts");
  const started = Date.now();
  await refreshBrokeredFilesFromHost();
  assert.ok(Date.now() - started < 1000, "no launcher env is an immediate no-op, never a session-start hang");
});
