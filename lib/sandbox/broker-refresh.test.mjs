// Unit proof for the worker-side broker-refresh client: the trusted launcher is
// answered exactly once per window, the reply lands in the in-memory broker
// snapshot (delegate agent dirs are built from it), and every failure path
// (no env, launcher gone, silent launcher, token-refusing launcher) resolves
// null without throwing - the runtime keeps the spawn-time copies.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { requestBrokerRefresh, resetBrokerRefreshState, applyBrokerSnapshotParts, BROKER_REFRESH_MIN_INTERVAL_MS } from "./broker-refresh.mjs";

function startFakeLauncher(t, onMessage) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-desk-broker-refresh-"));
  const socketPath = path.join(dir, "launch.sock");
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
  const keys = Object.keys(values);
  const saved = new Map(keys.map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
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

test("broker-refresh sends the token-authenticated request and applies the reply", async (t) => {
  resetBrokerRefreshState();
  delete globalThis.__piDeskBrokeredAgentFiles;
  const seen = [];
  const socketPath = await startFakeLauncher(t, (message, socket) => {
    seen.push(message);
    socket.write(JSON.stringify({
      type: "broker-refreshed",
      parts: { models_json: { providers: { splash: { models: ["new-model"] } } }, auth_json: { splash: { type: "api_key" } } },
    }) + "\n");
    socket.end();
  });
  withEnv(t, { PI_DESK_CHILD_LAUNCH_SOCKET: socketPath, PI_DESK_CHILD_LAUNCH_TOKEN: "test-token" });
  const parts = await requestBrokerRefresh(2000);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].type, "broker-refresh");
  assert.equal(seen[0].token, "test-token");
  assert.deepEqual(parts.models_json.providers.splash.models, ["new-model"]);
  assert.deepEqual(globalThis.__piDeskBrokeredAgentFiles, parts, "the in-memory snapshot (delegate agent dirs) is updated");
});

test("broker-refresh is rate limited and concurrent callers share one request", async (t) => {
  resetBrokerRefreshState();
  let hits = 0;
  const socketPath = await startFakeLauncher(t, (message, socket) => {
    hits++;
    setTimeout(() => {
      socket.write(JSON.stringify({ type: "broker-refreshed", parts: { models_json: { hit: hits } } }) + "\n");
      socket.end();
    }, 10);
  });
  withEnv(t, { PI_DESK_CHILD_LAUNCH_SOCKET: socketPath, PI_DESK_CHILD_LAUNCH_TOKEN: "test-token" });
  const first = requestBrokerRefresh(2000);
  const second = requestBrokerRefresh(2000);
  assert.equal(first, second, "concurrent callers share the in-flight request");
  await first;
  const third = await requestBrokerRefresh(2000);
  assert.equal(third, null, "inside the min-interval window the copies are reused, not re-asked");
  assert.equal(hits, 1);
  resetBrokerRefreshState();
  const fourth = await requestBrokerRefresh(2000);
  assert.equal(hits, 2, "after the state reset the next caller asks again");
  assert.ok(BROKER_REFRESH_MIN_INTERVAL_MS >= 1000);
  void fourth;
});

test("broker-refresh degrades to null on every failure path", async (t) => {
  resetBrokerRefreshState();
  withEnv(t, { PI_DESK_CHILD_LAUNCH_SOCKET: undefined, PI_DESK_CHILD_LAUNCH_TOKEN: undefined });
  assert.equal(await requestBrokerRefresh(500), null, "no launcher env: resolve null, never throw");

  resetBrokerRefreshState();
  withEnv(t, { PI_DESK_CHILD_LAUNCH_SOCKET: path.join(os.tmpdir(), "pi-desk-broker-refresh-missing.sock"), PI_DESK_CHILD_LAUNCH_TOKEN: "t" });
  assert.equal(await requestBrokerRefresh(500), null, "no listener: resolve null");

  resetBrokerRefreshState();
  const socketPath = await startFakeLauncher(t, (_message, socket) => {
    socket.write(JSON.stringify({ type: "error", message: "unauthorized child-launch request" }) + "\n");
    socket.end();
  });
  withEnv(t, { PI_DESK_CHILD_LAUNCH_SOCKET: socketPath, PI_DESK_CHILD_LAUNCH_TOKEN: "t" });
  assert.equal(await requestBrokerRefresh(500), null, "refusal: resolve null");

  resetBrokerRefreshState();
  const silentPath = await startFakeLauncher(t, () => { /* never answers */ });
  withEnv(t, { PI_DESK_CHILD_LAUNCH_SOCKET: silentPath, PI_DESK_CHILD_LAUNCH_TOKEN: "t" });
  const started = Date.now();
  assert.equal(await requestBrokerRefresh(300), null, "silent launcher: the deadline answers");
  assert.ok(Date.now() - started < 2000, "the refresh never blocks a session start for long");
  resetBrokerRefreshState();
});

test("applyBrokerSnapshotParts refuses non-object payloads", () => {
  delete globalThis.__piDeskBrokeredAgentFiles;
  assert.equal(applyBrokerSnapshotParts(null), false);
  assert.equal(applyBrokerSnapshotParts([1, 2]), false);
  assert.equal(applyBrokerSnapshotParts("json"), false);
  assert.equal(globalThis.__piDeskBrokeredAgentFiles, undefined, "a bad payload never replaces the snapshot");
  assert.equal(applyBrokerSnapshotParts({ models_json: { ok: true } }), true);
  delete globalThis.__piDeskBrokeredAgentFiles;
});
