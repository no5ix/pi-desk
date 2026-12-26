// npm run ns:stop must stop the Next.js server this checkout is talking to, whoever started it.
//
// The report this pins: npm run dev:lan starts Next on the gateway's Next port (30142) and
// writes the dev-server record; the gateway proxies that server but never owns it, so
// npm run ns:stop answered "Next.js is running but is not owned by this gateway; refusing to
// stop it" and the user had no way to stop the server from a second terminal. The gateway
// keeps its refusal for a listener no record of this checkout claims; the record the launcher
// wrote is the second, validated path - stopDevServer, the one dev-stop already uses.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { connect } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  readDevServerRecord,
  stopNextServer,
  stopNextServerForCheckout,
  writeDevServerRecord,
} from "./runtime.mjs";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const POSIX = process.platform !== "win32";

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function kill(pid, signal) {
  try {
    process.kill(pid, signal);
  } catch {
    // already gone
  }
}

async function waitFor(predicate, deadlineMs, label) {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
  assert.fail("timed out waiting for " + label);
}

const portOpen = (port) => new Promise((resolveOpen) => {
  const socket = connect({ host: "127.0.0.1", port });
  socket.setTimeout(300);
  socket.once("connect", () => { socket.destroy(); resolveOpen(true); });
  socket.once("error", () => resolveOpen(false));
  socket.once("timeout", () => { socket.destroy(); resolveOpen(false); });
});

async function reserveClosedPort() {
  // A port with a bindable history and no listener: the "gateway is not there" answer
  // must be reached without ever touching the real gateway on 30141.
  const probe = http.createServer();
  await new Promise((resolveListen) => probe.listen(0, "127.0.0.1", resolveListen));
  const port = probe.address().port;
  await new Promise((resolveClose) => probe.close(resolveClose));
  return port;
}

function stateDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "pi-desk-ns-stop-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function envFor(dir) {
  return { ...process.env, PI_RUNTIME_STATE_DIR: dir };
}

/** Collect stdout lines until one satisfies done; resolves that line, fails on timeout. */
function readUntil(child, done, label, timeoutMs = 15_000) {
  return new Promise((resolvePromise, rejectPromise) => {
    let buffer = "";
    const timer = setTimeout(() => rejectPromise(new Error("timed out waiting for " + label
      + "; saw: " + buffer.slice(0, 400))), timeoutMs);
    const onData = (chunk) => {
      buffer += chunk.toString("utf8");
      const got = buffer.split("\n");
      buffer = got.pop() ?? "";
      for (const line of got) {
        if (done(line)) {
          clearTimeout(timer);
          child.stdout.off("data", onData);
          resolvePromise(line);
          return;
        }
      }
    };
    child.stdout.on("data", onData);
  });
}

const GATEWAY_CHILD = (cwd) => [
  "import { startRemoteGateway } from " + JSON.stringify(join(repoRoot, "runtime", "gateway.ts")) + ";",
  "const gateway = await startRemoteGateway({",
  "  cwd: " + JSON.stringify(cwd) + ",",
  "  runtimeStatus: () => ({ ok: true, running: 0, sessions: 0 }),",
  "  port: 0,",
  "  host: \"127.0.0.1\",",
  "  log: () => {},",
  "});",
  "console.log(\"READY \" + JSON.stringify({ gatewayPort: gateway.port }));",
  "process.on(\"SIGTERM\", () => { void gateway.close().then(() => process.exit(0)).catch(() => process.exit(0)); });",
].join("\n");

/** A foreign server: it answers on 127.0.0.1 and leads its own process group. */
const FOREIGN_SERVER = [
  "import { createServer } from \"node:http\";",
  "const server = createServer((_request, response) => response.end(\"foreign-next\"));",
  "server.listen(0, \"127.0.0.1\", () => console.log(\"FOREIGN_READY \" + String(server.address().port)));",
  "process.on(\"SIGTERM\", () => process.exit(0));",
  "setTimeout(() => process.exit(0), 300_000);",
].join("\n");

/** A launcher shaped like scripts/lan-server.mjs: argv names it, it owns the server child. */
const FOREIGN_LAUNCHER = [
  "import { spawn } from \"node:child_process\";",
  "const child = spawn(process.execPath, [\"-e\", " + JSON.stringify(FOREIGN_SERVER) + ", \"foreign-next\"], { detached: true, stdio: [\"ignore\", \"pipe\", \"inherit\"] });",
  "child.stdout.on(\"data\", (chunk) => process.stdout.write(chunk));",
  "console.log(\"LAUNCHER_CHILD \" + String(child.pid));",
  "process.on(\"SIGTERM\", () => process.exit(0));",
  "setTimeout(() => process.exit(0), 300_000);",
].join("\n");

async function startForeignLauncher(t) {
  const launcher = spawn(process.execPath, ["-e", FOREIGN_LAUNCHER, "lan-server.mjs"],
    { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => kill(launcher.pid, "SIGKILL"));
  const childLine = await readUntil(launcher, (line) => line.startsWith("LAUNCHER_CHILD "), "LAUNCHER_CHILD");
  const readyLine = await readUntil(launcher, (line) => line.startsWith("FOREIGN_READY "), "FOREIGN_READY");
  const serverPid = Number(childLine.split(" ")[1]);
  t.after(() => kill(serverPid, "SIGKILL"));
  return { launcherPid: launcher.pid, serverPid, port: Number(readyLine.split(" ")[1]) };
}

async function startGateway(t, cwd, nextPort, env) {
  const entry = join(t.dir, "gateway-entry.mjs");
  writeFileSync(entry, GATEWAY_CHILD(cwd), "utf8");
  const child = spawn(process.execPath,
    ["--import", join(repoRoot, "runtime", "register-hook.mjs"), entry],
    { stdio: ["ignore", "pipe", "pipe"], env: { ...env, PI_WEB_GATEWAY_NEXT_PORT: String(nextPort) } });
  t.after(() => kill(child.pid, "SIGKILL"));
  const ready = JSON.parse((await readUntil(child, (line) => line.startsWith("READY "), "gateway READY")).slice(6));
  return { child, port: ready.gatewayPort };
}

test("ns-stop stops the launcher-started server the gateway does not own", { skip: !POSIX }, async (t) => {
  const dir = stateDir(t);
  t.dir = dir;
  const env = envFor(dir);
  const cwd = join(dir, "checkout");
  const { launcherPid, serverPid, port } = await startForeignLauncher(t);
  writeDevServerRecord(cwd, {
    launcherPid,
    pid: serverPid,
    port,
    launcher: "lan-server.mjs",
    startedAt: Date.now(),
  }, env);
  const gateway = await startGateway(t, cwd, port, env);
  const gatewayEnv = { ...env, PI_WEB_GATEWAY_PORT: String(gateway.port) };

  const result = await stopNextServerForCheckout({ cwd, env: gatewayEnv });
  assert.equal(result.stopped, true);
  assert.equal(result.via, "dev-server-record");
  assert.equal(result.pid, serverPid);
  assert.equal(result.launcherPid, launcherPid);

  await waitFor(() => !alive(launcherPid) && !alive(serverPid), 10_000, "the launcher and its server to die");
  assert.equal(await portOpen(port), false, "the gateway's Next port is freed");
  assert.equal(readDevServerRecord(cwd, env), null, "the record is cleared with the server");

  const status = await new Promise((resolvePromise, rejectPromise) => {
    http.get("http://127.0.0.1:" + String(gateway.port) + "/__gateway/status", (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolvePromise(JSON.parse(Buffer.concat(chunks).toString("utf8"))));
    }).on("error", rejectPromise);
  });
  assert.equal(status.next, "stopped");
  assert.equal(status.nextOwned, false);
});

test("ns-stop keeps the gateway refusal when no record claims the listener", { skip: !POSIX }, async (t) => {
  const dir = stateDir(t);
  t.dir = dir;
  const env = envFor(dir);
  const { port } = await startForeignLauncher(t);
  const gateway = await startGateway(t, join(dir, "checkout"), port, env);
  const gatewayEnv = { ...env, PI_WEB_GATEWAY_PORT: String(gateway.port) };

  const error = await stopNextServerForCheckout({ cwd: join(dir, "no-record"), env: gatewayEnv })
    .then(() => null, (caught) => caught);
  assert.ok(error, "the refusal stands");
  assert.equal(error.code, "next_not_owned");
  assert.match(error.message, /not owned by this gateway/);
  assert.equal(await portOpen(port), true, "the foreign listener survives untouched");
});

test("ns-stop passes the gateway-owned stop through untouched", async () => {
  const result = await stopNextServerForCheckout({
    cwd: "/unused",
    gatewayStop: async () => ({ stopped: true, interruptedRequests: 3 }),
  });
  assert.equal(result.via, "gateway");
  assert.equal(result.stopped, true);
  assert.equal(result.interruptedRequests, 3);
});

test("a record naming a reused launcher pid is refused, not signalled", { skip: !POSIX }, async (t) => {
  const dir = stateDir(t);
  const env = envFor(dir);
  const cwd = join(dir, "checkout");
  const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), 300_000)"],
    { stdio: "ignore" });
  t.after(() => kill(sleeper.pid, "SIGKILL"));
  writeDevServerRecord(cwd, {
    launcherPid: sleeper.pid,
    pid: sleeper.pid,
    port: null,
    launcher: "lan-server.mjs",
    startedAt: Date.now(),
  }, env);

  const error = await stopNextServerForCheckout({
    cwd,
    env,
    gatewayStop: async () => {
      throw Object.assign(new Error("Next.js is running but is not owned by this gateway; refusing to stop it"),
        { code: "next_not_owned" });
    },
  }).then(() => null, (caught) => caught);
  assert.ok(error);
  assert.equal(error.code, "dev_server_refused");
  assert.match(error.message, /lan-server\.mjs/);
  assert.ok(alive(sleeper.pid), "the stranger pid is untouched");
});

test("ns-stop stops a launcher-started server when the gateway is not there at all", { skip: !POSIX }, async (t) => {
  // npm run dev:lan --no-runtime, or a runtime that is gone: no gateway answers stop-next,
  // and the dev-server record is the only account of the server this checkout launched.
  const dir = stateDir(t);
  const env = envFor(dir);
  const cwd = join(dir, "checkout");
  const { launcherPid, serverPid, port } = await startForeignLauncher(t);
  writeDevServerRecord(cwd, {
    launcherPid,
    pid: serverPid,
    port,
    launcher: "lan-server.mjs",
    startedAt: Date.now(),
  }, env);
  const closed = await reserveClosedPort();

  const result = await stopNextServerForCheckout({ cwd, env: { ...env, PI_WEB_GATEWAY_PORT: String(closed) } });
  assert.equal(result.stopped, true);
  assert.equal(result.via, "dev-server-record");
  await waitFor(() => !alive(launcherPid) && !alive(serverPid), 10_000, "the launcher and its server to die");
  assert.equal(readDevServerRecord(cwd, env), null, "the record is cleared with the server");
});

test("stopNextServer carries the gateway refusal code to the caller", async (t) => {
  const server = http.createServer((request, response) => {
    response.writeHead(409, { "content-type": "application/json" });
    response.end(JSON.stringify({
      error: "Next.js is running but is not owned by this gateway; refusing to stop it",
      code: "next_not_owned",
    }));
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const port = server.address().port;
  t.after(() => new Promise((resolveClose) => server.close(resolveClose)));

  const coded = await stopNextServer(2_000, { PI_WEB_GATEWAY_PORT: String(port) })
    .then(() => null, (caught) => caught);
  assert.equal(coded.code, "next_not_owned");
  assert.equal(coded.status, 409);
  assert.match(coded.message, /not owned by this gateway/);

  const closed = await reserveClosedPort();
  const unreachable = await stopNextServer(2_000, { PI_WEB_GATEWAY_PORT: String(closed) })
    .then(() => null, (caught) => caught);
  assert.ok(unreachable.message.includes("could not reach the local Pi gateway on port " + String(closed)));
  assert.equal(unreachable.code, "gateway_unreachable");
});

