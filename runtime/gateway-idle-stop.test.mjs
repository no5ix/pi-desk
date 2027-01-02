// The gateway starts Next.js on demand and is supposed to put it back to sleep.
//
// The report this pins: `npm run runtime:prod -- --bg`, a browser opens the app, the reader walks
// away, and the Next.js server is still running five minutes later - "I thought it would
// automatically go down after 3 min". Two independent reasons, both measured:
//
//   1. The grace (`PI_WEB_GATEWAY_IDLE_TIMEOUT_MS`) only elapses while **no request is in flight**,
//      and the app keeps its event streams open for the life of a page. Measured on a live gateway:
//      `activeRequests: 4`, a browser on six idle connections, its Next.js 35 minutes past the
//      three-minute grace. An open page counted as activity forever, so the clock never ran.
//   2. When a Next.js is already listening on the gateway's Next port - a terminal's `npm run dev`,
//      a listener left by an older generation - the gateway proxies to a server it does not own, and
//      the idle rule was inert on it **with no trace at all**: `next: "running"`,
//      `activeRequests: 0`, forever.
//
// The rule is therefore two clocks and two refusals, and every case is a real OS process here: a
// detached launcher that signs its own death (`STUB_NEXT_SIGTERM`) is the only proof that a process
// stopped. `runtime/gateway-socket-resets.test.mjs` covers the sockets; this file covers the sleep.

import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { stopOwnedHostGateway } from "../bin/runtime.mjs";
import { prodShapedLauncher } from "./gateway-owned-tree.fixture.mjs";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

/** A launcher shaped like `scripts/start-server.mjs`: takes `--port`, listens, signs its own death. */
const STUB_LAUNCHER = `
const idx = process.argv.indexOf("--port");
const port = Number(process.argv[idx + 1] || 0);
const { createServer } = await import("node:http");
const server = createServer((request, response) => {
  if (request.url === "/stream") {
    // The app's SSE shape: a response that never ends, kept alive by frames.
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write("data: one\\n\\n");
    const tick = setInterval(() => { try { response.write(": tick\\n\\n"); } catch { /* gone */ } }, 50);
    request.on("close", () => { clearInterval(tick); console.log("STUB_STREAM_CLOSED"); });
    return;
  }
  response.writeHead(200, { "content-type": "text/plain" });
  response.end("stub-next");
});
server.listen(port, "127.0.0.1", () => console.log("STUB_NEXT_READY " + String(port)));
process.on("SIGTERM", () => { console.log("STUB_NEXT_SIGTERM"); process.exit(0); });
process.on("SIGINT", () => { console.log("STUB_NEXT_SIGINT"); process.exit(0); });
`;

const GATEWAY_CHILD = (cwd, nextPort) => `
import { startRemoteGateway } from ${JSON.stringify(join(repoRoot, "runtime", "gateway.ts"))};
const running = Number(process.env.PI_PROBE_RUNNING || "0");
const gateway = await startRemoteGateway({
  cwd: ${JSON.stringify(cwd)},
  runtimeStatus: () => ({ ok: true, running, sessions: running }),
  port: 0,
  host: "127.0.0.1",
  log: (message) => console.log("GW " + message),
});
console.log("READY " + JSON.stringify({ gatewayPort: gateway.port, nextPort: ${nextPort} }));
process.on("SIGTERM", () => { void gateway.close().then(() => process.exit(0)).catch(() => process.exit(0)); });
`;

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

/** The port the gateway proxies to and starts launchers on. Reserved by binding and releasing it. */
async function reserveNextPort() {
  const probe = createServer();
  await new Promise((resolveListen) => probe.listen(0, "127.0.0.1", resolveListen));
  const port = probe.address().port;
  await new Promise((resolveClose) => probe.close(resolveClose));
  return port;
}

const portOpen = (port) => new Promise((resolveOpen) => {
  const socket = connect({ host: "127.0.0.1", port });
  socket.setTimeout(300);
  socket.once("connect", () => { socket.destroy(); resolveOpen(true); });
  socket.once("error", () => resolveOpen(false));
  socket.once("timeout", () => { socket.destroy(); resolveOpen(false); });
});

/** One raw client connection: the gateway fronts raw TCP, so the test speaks TCP, not fetch. */
function client(port) {
  const socket = connect(port, "127.0.0.1");
  const chunks = [];
  socket.on("data", (chunk) => chunks.push(chunk));
  return {
    socket,
    text: () => Buffer.concat(chunks).toString("utf8"),
    send(request) { socket.write(request); },
    end() { socket.end(); },
  };
}

/**
 * A gateway in a child process, in front of a stub launcher the gateway starts itself.
 *
 * `env` carries the idle switches (`PI_WEB_GATEWAY_IDLE_TIMEOUT_MS`,
 * `PI_WEB_GATEWAY_ACTIVITY_TIMEOUT_MS`) and `PI_PROBE_RUNNING`, which is the runtime's
 * "a run is in progress" answer the idle rule refuses to stop in front of.
 */
async function withGateway(env, run, launcherSource = STUB_LAUNCHER) {
  const dir = mkdtempSync(join(tmpdir(), "pi-gateway-idle-"));
  // The gateway names the launcher by path: `scripts/<dev-server|start-server>.mjs` under its cwd.
  const scriptsDir = join(dir, "scripts");
  mkdirSync(scriptsDir, { recursive: true });
  writeFileSync(join(scriptsDir, "dev-server.mjs"), launcherSource, "utf8");
  const nextPort = await reserveNextPort();
  const scriptPath = join(dir, "gateway-child.mjs");
  writeFileSync(scriptPath, GATEWAY_CHILD(dir, nextPort), "utf8");

  const child = spawn(process.execPath, [
    "--import", join(repoRoot, "runtime/register-hook.mjs"),
    scriptPath,
  ], {
    cwd: repoRoot,
    env: {
      ...process.env,
      PI_WEB_GATEWAY_NEXT_MODE: "dev",
      PI_WEB_GATEWAY_SHUTDOWN_TOKEN: "test-gateway-shutdown-token",
      PI_WEB_GATEWAY_NEXT_PORT: String(nextPort),
      PI_WEB_DISABLE_TAILSCALE_SERVE: "1",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const lines = [];
  child.stdout.on("data", (chunk) => {
    for (const line of String(chunk).split("\n")) if (line.trim()) lines.push(line);
  });
  const stderr = [];
  child.stderr.on("data", (chunk) => stderr.push(String(chunk)));

  const output = () => lines.join("\n");
  const expect = async (pattern, label, timeoutMs = 15_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const line = lines.find((entry) => pattern.test(entry));
      if (line) return line;
      await sleep(50);
    }
    assert.fail(`timed out waiting for ${label}.\n${output()}\nstderr:\n${stderr.join("")}`);
  };
  const never = (pattern, ms) => sleep(ms).then(() => {
    assert.doesNotMatch(output(), pattern, "the pattern must not appear in " + ms + "ms:\n" + output());
  });

  const readyLine = await expect(/^READY /, "the gateway's ready line");
  const ready = JSON.parse(readyLine.replace("READY ", ""));

  const status = async () => {
    const probe = client(ready.gatewayPort);
    probe.send("GET /__gateway/status HTTP/1.1\r\nHost: 127.0.0.1:" + String(ready.gatewayPort) + "\r\n\r\n");
    const deadline = Date.now() + 5_000;
    let body = "";
    while (Date.now() < deadline) {
      const text = probe.text();
      const start = text.indexOf("{");
      if (start >= 0 && text.includes("}}")) {
        try {
          body = JSON.parse(text.slice(start, text.lastIndexOf("}") + 1));
          break;
        } catch {
          // A partial frame: keep reading.
        }
      }
      await sleep(50);
    }
    probe.end();
    assert.ok(body && body.next, "the gateway answered the status request: " + probe.text());
    return body;
  };

  const helper = {
    dir,
    port: ready.gatewayPort,
    nextPort: ready.nextPort,
    lines,
    expect,
    never,
    status,
    output,
    client: () => client(ready.gatewayPort),
    request: async (path = "/") => {
      const tab = client(ready.gatewayPort);
      tab.send("GET " + path + " HTTP/1.1\r\nHost: 127.0.0.1:" + String(ready.gatewayPort) + "\r\n\r\n");
      await new Promise(async (resolveRead) => {
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
          if (tab.text().includes("stub-next") || tab.text().includes("data: one")) break;
          await sleep(50);
        }
        resolveRead();
      });
      const text = tab.text();
      tab.end();
      return text;
    },
    portOpen: () => portOpen(ready.nextPort),
  };

  try {
    await run(helper);
  } finally {
    // The launcher is the gateway's detached child: it survives the gateway's own death in the
    // fixture, so this file cleans up the whole temp tree's processes by name.
    spawnSync("pkill", ["-f", join(dir, "scripts")]);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await new Promise((resolveExit) => child.once("exit", resolveExit));
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the grace stops the Next.js this gateway started once nothing is in flight", async () => {
  await withGateway({ PI_WEB_GATEWAY_IDLE_TIMEOUT_MS: "1500", PI_WEB_GATEWAY_ACTIVITY_TIMEOUT_MS: "0" }, async (gw) => {
    assert.match(await gw.request(), /stub-next/, "the gateway started its own Next.js and proxied the request");
    assert.equal(await gw.portOpen(), true, "the launcher is listening");
    await gw.expect(/STUB_NEXT_SIGTERM/, "the launcher seeing the idle stop");
    await gw.expect(/stopped the Next\.js server/, "the gateway's own line about the stop");
    assert.equal(await gw.portOpen(), false, "the Next.js port is free again after the idle grace");
    const status = await gw.status();
    assert.equal(status.next, "stopped", "the status reports the sleep");
    assert.equal(status.activeRequests, 0, "no request was left counted after the stop");
    assert.equal(status.idle.state, "idle");
  });
});

test("an open event stream buys no immunity: the activity ceiling stops an owned Next.js", async () => {
  // The report the ceiling exists for. The page keeps its event stream open - a request that never
  // finishes, which is why the grace alone can never elapse - and nobody uses the page.
  await withGateway({ PI_WEB_GATEWAY_IDLE_TIMEOUT_MS: "1500", PI_WEB_GATEWAY_ACTIVITY_TIMEOUT_MS: "3000" }, async (gw) => {
    assert.match(await gw.request(), /stub-next/);
    const stream = gw.client();
    stream.send("GET /stream HTTP/1.1\r\nHost: 127.0.0.1:" + String(gw.port) + "\r\n\r\n");
    await gw.expect(/STUB_NEXT_READY|stub-next/, "the stub launcher answering");
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && !stream.text().includes("data: one")) await sleep(50);
    assert.match(stream.text(), /data: one/, "the event stream is open");

    const armed = await gw.status();
    assert.equal(armed.activeRequests, 1, "the open stream is a request in flight: the grace cannot run");
    assert.equal(armed.idle.state, "armed", "the activity ceiling is what is armed");

    await gw.expect(/STUB_NEXT_SIGTERM/, "the launcher stopped by the activity ceiling, stream and all");
    // The stub logs SIGTERM the moment it takes the signal; the port frees when the process is
    // gone. The gateway's own line about the stop is the settlement point (the first test
    // waits for the same one) - on a loaded machine the exit lands after the log.
    await gw.expect(/stopped the Next\.js server/, "the gateway saw the launcher exit");
    assert.equal(await gw.portOpen(), false, "the server is gone while the page is still connected");
    // The client's side of a stream whose server died is closed with it: a browser's EventSource
    // reconnects on that end, and the request count goes with it.
    const released = await gw.status();
    assert.equal(released.activeRequests, 0, "the stream the stop truncated is not left counted as activity");
    assert.equal(released.next, "stopped");
    stream.end();
  });
});

test("a Next.js this gateway did not start is never stopped, and says so", async () => {
  // The `npm run dev` in a terminal case: a listener is already on the gateway's Next port, so the
  // gateway proxies it and the idle rule has nothing to stop. Before the fix that was silent.
  await withGateway({ PI_WEB_GATEWAY_IDLE_TIMEOUT_MS: "1000", PI_WEB_GATEWAY_ACTIVITY_TIMEOUT_MS: "2000" }, async (gw) => {
    const foreign = spawn(process.execPath, [join(gw.dir, "scripts", "dev-server.mjs"), "--port", String(gw.nextPort)], {
      cwd: gw.dir,
      stdio: "pipe",
    });
    const foreignLines = [];
    foreign.stdout.on("data", (chunk) => foreignLines.push(String(chunk)));
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && !(await portOpen(gw.nextPort))) await sleep(50);
    assert.equal(await portOpen(gw.nextPort), true, "a server this gateway did not start holds the Next port");

    assert.match(await gw.request(), /stub-next/, "the gateway proxies the server it attached to");
    await gw.expect(/is not this gateway's child/, "the gateway naming the server it cannot stop");

    // Two full idle windows on both clocks: the server stays up, because it is not the gateway's.
    await gw.never(/STUB_NEXT_SIGTERM/, 4_000);
    assert.equal(await portOpen(gw.nextPort), true, "an attached Next.js is not stopped by this process (AGENTS §7)");
    const status = await gw.status();
    assert.equal(status.nextOwned, false, "the status says who owns the server");
    assert.equal(status.next, "running (not started by this gateway)");
    assert.equal(status.idle.state, "not-owned", "and why the idle rule is inert");
    assert.doesNotMatch(foreignLines.join("\n"), /SIGTERM/, "the foreign server never saw a signal");

    foreign.kill("SIGKILL");
    await new Promise((resolveExit) => foreign.once("exit", resolveExit));
  });
});

test("a run in progress defers the stop instead of cutting the page's streams", async () => {
  await withGateway({
    PI_WEB_GATEWAY_IDLE_TIMEOUT_MS: "1000",
    PI_WEB_GATEWAY_ACTIVITY_TIMEOUT_MS: "0",
    PI_PROBE_RUNNING: "1",
  }, async (gw) => {
    assert.match(await gw.request(), /stub-next/);
    // The grace deadline passes with the runtime busy, so the rule defers instead of cutting streams.
    let state = "";
    const until = Date.now() + 8_000;
    while (Date.now() < until && state !== "waiting-for-run") {
      state = String((await gw.status()).idle?.state);
      if (state !== "waiting-for-run") await sleep(200);
    }
    assert.equal(state, "waiting-for-run", "the deadline passed while the runtime was running");
    const status = await gw.status();
    assert.equal(status.idle.state, "waiting-for-run", "the deadline passed while the runtime was running");
    assert.ok(status.idle.stopInMs > 0, "the deferral re-arms, so the rule is not disarmed by the run");
    await gw.never(/STUB_NEXT_SIGTERM/, 3_000);
    assert.equal(await gw.portOpen(), true, "a page reading a live run keeps its server");
  });
});


test("gateway shutdown rejects a loopback request without the shutdown credential", async () => {
  await withGateway({ PI_WEB_GATEWAY_IDLE_TIMEOUT_MS: "60000", PI_WEB_GATEWAY_ACTIVITY_TIMEOUT_MS: "60000" }, async (gw) => {
    const probe = client(gw.port);
    probe.send("POST /__gateway/shutdown HTTP/1.1\r\nHost: 127.0.0.1:" + String(gw.port) + "\r\nConnection: close\r\n\r\n");
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline && !probe.text().includes("403")) await sleep(20);
    assert.match(probe.text(), /403 Forbidden/);
    assert.equal(await portOpen(gw.port), true, "an unauthenticated local request cannot stop the gateway");
    probe.end();
  });
});

test("a local shutdown request is acknowledged before an idle gateway closes", async () => {
  await withGateway({ PI_WEB_GATEWAY_IDLE_TIMEOUT_MS: "60000", PI_WEB_GATEWAY_ACTIVITY_TIMEOUT_MS: "60000" }, async (gw) => {
    assert.equal(await gw.portOpen(), false, "Next.js has not been started");
    const result = await stopOwnedHostGateway({
      cwd: gw.dir,
      env: { ...process.env, PI_WEB_GATEWAY_PORT: String(gw.port), PI_WEB_GATEWAY_SHUTDOWN_TOKEN: "test-gateway-shutdown-token" },
    });
    assert.equal(result.stopped, true, "the helper receives the acknowledgement even when shutdown has no Next child to wait for");
    assert.equal(await portOpen(gw.port), false, "the idle gateway releases its listener");
  });
});

test("a local shutdown request closes the gateway and its owned Next.js without stopping the runtime", async () => {
  await withGateway({ PI_WEB_GATEWAY_IDLE_TIMEOUT_MS: "60000", PI_WEB_GATEWAY_ACTIVITY_TIMEOUT_MS: "60000" }, async (gw) => {
    assert.match(await gw.request(), /stub-next/);
    assert.equal(await gw.portOpen(), true);
    const status = await gw.status();
    assert.equal(status.cwd, gw.dir, "the status identifies the checkout that owns this gateway");

    const result = await stopOwnedHostGateway({
      cwd: gw.dir,
      env: { ...process.env, PI_WEB_GATEWAY_PORT: String(gw.port), PI_WEB_GATEWAY_SHUTDOWN_TOKEN: "test-gateway-shutdown-token" },
    });
    assert.equal(result.stopped, true, "the launcher helper receives the shutdown acknowledgement and waits for the gateway to exit");

    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && await portOpen(gw.port)) await sleep(50);
    assert.equal(await portOpen(gw.port), false, "the gateway releases its listener");
    assert.equal(await gw.portOpen(), false, "the gateway closes its owned Next.js child");
  });
});

test("the launcher-shaped gateway stop ends the whole tree, fast, with no polite signal reaching the loader pool", async () => {
  // `npm run dev:lan` on the default port runs `stopOwnedHostGateway` before it binds 30141 -
  // the gateway's Next.js is the Tailscale Serve entry server, so on this port a page compile
  // is very often in flight when the stop lands. Measured before the fix: the polite stop
  // reached the running dev server, its loader-pool teardown SIGINT-ed the workers (the
  // "crashed while evaluating loaders ... signal: 2 (SIGINT)" wall), and the launcher's
  // `process.exit()` hung on the parent-death watch's pending read, so this call burned the
  // gateway's full 10s SIGKILL ladder. Under the fix the tree dies as one group kill: no
  // signal handler runs anywhere below the launcher, and the call returns in milliseconds.
  await withGateway({ PI_WEB_GATEWAY_IDLE_TIMEOUT_MS: "600000", PI_WEB_GATEWAY_ACTIVITY_TIMEOUT_MS: "600000" }, async (gw) => {
    assert.match(await gw.request(), /stub-next/, "the gateway started its owned dev tree and proxied the request");
    const pidsLine = gw.lines.find((entry) => entry.startsWith("PIDS "));
    assert.ok(pidsLine, "the launcher reported its process ids");
    const pids = JSON.parse(pidsLine.slice(5));
    const ready = gw.lines.find((entry) => entry.startsWith("STUB_NEXT_READY "));
    const loaderPid = Number(ready.split("loader=")[1]);
    assert.ok(pids.server && loaderPid, "the dev server and its loader subprocess are running");

    const t0 = Date.now();
    const result = await stopOwnedHostGateway({
      cwd: gw.dir,
      env: { ...process.env, PI_WEB_GATEWAY_PORT: String(gw.port), PI_WEB_GATEWAY_SHUTDOWN_TOKEN: "test-gateway-shutdown-token" },
    });
    const elapsed = Date.now() - t0;
    assert.equal(result.stopped, true, "the shutdown is acknowledged");
    assert.ok(elapsed < 5_000, "the stop returns in " + elapsed + "ms: the launcher's exit is not hung, so the 10s SIGKILL ladder never runs");

    const portDeadline = Date.now() + 5_000;
    while (Date.now() < portDeadline && (await portOpen(gw.port))) await sleep(25);
    assert.equal(await portOpen(gw.port), false, "the gateway releases its listener - the LAN server can take the default port");
    assert.equal(await gw.portOpen(), false, "the gateway's Next port is free too");

    const deadDeadline = Date.now() + 5_000;
    while (Date.now() < deadDeadline && (isAlive(pids.launcher) || isAlive(pids.server) || isAlive(loaderPid))) await sleep(25);
    assert.ok(!isAlive(pids.launcher), "the launcher is gone");
    assert.ok(!isAlive(pids.server), "the dev server is gone");
    assert.ok(!isAlive(loaderPid), "the loader subprocess is gone with the group");

    assert.doesNotMatch(gw.output(), /STUB_NEXT_SIGTERM|STUB_NEXT_SIGINT|LOADER_SIGTERM|LOADER_SIGINT/,
      "no polite signal reached the dev server or its loader subprocesses - no teardown storm to print");
    assert.match(gw.output(), /Next\.js exited/,
      "the gateway saw the launcher exit and stopped its own ladder (not the 10s backstop)");
  }, prodShapedLauncher(repoRoot));
});
