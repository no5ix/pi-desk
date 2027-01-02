// The gateway owns raw TCP sockets, and a client that hangs up must stay a client's business.
//
// Measured, before this test existed:
//
//   [runtime] FATAL Error: read ECONNRESET
//       at TCP.onStreamRead (node:internal/stream_base_commons:221:20)
//   [pi-web] the Pi SDK runtime (pid 21016) is gone; stopping the Next.js server it started.
//
// Node's HTTP server answers a socket error while it is parsing a request, and **detaches its own
// socket handlers when it hands the connection to the `upgrade` handler** - from there the socket
// belongs to this process. The gateway proxied websockets by piping one raw socket into another and
// attached no `error` handler to either, so a tab closing, a phone's tailnet roaming, or Next's HMR
// socket reconnecting threw an uncaught `read ECONNRESET` in the process that owns every
// AgentSession. This is a real OS process for the same reason `runtime/process.test.mjs` is one:
// the fault being pinned is a process death, and no in-process shortcut proves a process lived.

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:net";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

/**
 * The gateway, in a child process, in front of a fake Next.js that behaves like the real one:
 * it answers an upgrade with `101` and keeps the tunnel open, it streams an endless event body,
 * and it accepts an upload that a browser can abandon halfway. The child installs the runtime's real
 * crash policy, so its exit code and its log lines are the measurement: `GUARD FATAL` plus exit 1 is
 * the outage from the report, and "still running" is the fix.
 */
const CHILD_SCRIPT = `
import { createServer } from "node:http";
import { createServer as createNetServer, connect as netConnect } from "node:net";
import { installRuntimeCrashGuards } from ${JSON.stringify(join(repoRoot, "runtime", "crash-policy.ts"))};
import { startRemoteGateway } from ${JSON.stringify(join(repoRoot, "runtime", "gateway.ts"))};

// The runtime's real crash policy, installed exactly the way runtime/main.ts installs it: a
// tolerated fault is one line, a real bug is 'GUARD FATAL ...' plus exit 1. The child's exit code is
// therefore the measurement - 9 never happens here, and 1 is the old death.
installRuntimeCrashGuards({
  log: (message) => console.log("GUARD " + message),
  exit: (code) => { console.log("EXIT " + String(code)); process.exit(code); },
});

// A listener whose accepted sockets have no owner at all: the shape of a socket this process cannot
// guard at the source - a proxy tunnel, an SDK's keep-alive socket, an MCP child's pipe. The crash
// policy is the layer that has to survive it.
const unowned = createNetServer((socket) => {
  socket.on("data", () => { /* no error listener, on purpose */ });
  setTimeout(() => { try { socket.write("hello".repeat(4000)); } catch { /* gone */ } }, 10);
});
unowned.listen(0, "127.0.0.1");

const tunnels = new Set();
const next = createServer((request, response) => {
  if (request.url === "/__kill-tunnels") {
    // Next restarts and the dev server's HMR server goes away: every tunnel socket this side owns is
    // reset while the gateway is writing into it. This is the write direction of the same fault -
    // 'write EPIPE at afterWriteDispatched', inside a pipe's data handler - the twin of the read-side
    // ECONNRESET, and the report the gateway's guards have to own on the Next side of the tunnel.
    for (const socket of tunnels) socket.resetAndDestroy();
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("tunnels-reset");
    return;
  }
  if (request.url === "/__leak") {
    // Arm the fault: a client that resets the unowned listener's accepted socket. The error event
    // lands on a socket nobody guards, which is the reported crash.
    const peer = netConnect(unowned.address().port, "127.0.0.1", () => peer.resetAndDestroy());
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("leak-armed");
    return;
  }
  if (request.url === "/stream") {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write("data: one\\n\\n");
    const tick = setInterval(() => { try { response.write(": tick\\n\\n"); } catch { /* gone */ } }, 20);
    request.on("close", () => { clearInterval(tick); console.log("NEXT_STREAM_CLOSED"); });
    return;
  }
  if (request.url === "/upload") {
    let bytes = 0;
    request.on("data", (chunk) => { bytes += chunk.length; });
    request.on("close", () => console.log("NEXT_UPLOAD_CLOSED " + String(bytes)));
    request.on("end", () => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ bytes }));
    });
    return;
  }
  response.writeHead(200, { "content-type": "text/plain" });
  response.end("next-ok");
});
next.on("upgrade", (request, socket) => {
  socket.write("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: aa==\\r\\n\\r\\n");
  const tick = setInterval(() => { try { socket.write(": ping\\n\\n"); } catch { /* gone */ } }, 20);
  tunnels.add(socket);
  socket.on("close", () => { clearInterval(tick); tunnels.delete(socket); console.log("NEXT_TUNNEL_CLOSED"); });
  socket.on("error", () => { clearInterval(tick); console.log("NEXT_TUNNEL_ERROR"); });
});
await new Promise((resolveReady) => next.listen(0, "127.0.0.1", resolveReady));
const nextPort = next.address().port;
// The gateway starts Next.js on demand; a listener on its Next port means one is already running,
// so this fake is the whole upstream and no launcher is spawned.
process.env.PI_WEB_GATEWAY_NEXT_PORT = String(nextPort);
process.env.PI_WEB_GATEWAY_SHUTDOWN_TOKEN = "test-gateway-shutdown-token";
process.env.PI_WEB_DISABLE_TAILSCALE_SERVE = "1";
const gateway = await startRemoteGateway({
  cwd: ${JSON.stringify(repoRoot)},
  runtimeStatus: () => ({ sessions: 0 }),
  port: 0,
  log: (message) => console.log("GW " + message),
});
console.log("READY " + JSON.stringify({ gatewayPort: gateway.port, nextPort }));
process.on("SIGTERM", () => {
  void gateway.close().then(() => process.exit(0)).catch(() => process.exit(0));
});
`;

/** Start the gateway child and resolve once it has reported both ports. */
async function withGateway(run) {
  const dir = mkdtempSync(join(tmpdir(), "pi-gateway-sockets-"));
  const scriptPath = join(dir, "gateway-child.mjs");
  writeFileSync(scriptPath, CHILD_SCRIPT, "utf8");
  const child = spawn(process.execPath, [
    "--import", join(repoRoot, "runtime/register-hook.mjs"),
    scriptPath,
  ], { cwd: repoRoot, env: { ...process.env, PI_WEB_DISABLE_TAILSCALE_SERVE: "1" }, stdio: ["ignore", "pipe", "pipe"] });

  const lines = [];
  const waiters = [];
  child.stdout.on("data", (chunk) => {
    for (const line of String(chunk).split("\n")) {
      if (!line.trim()) continue;
      lines.push(line);
      for (const waiter of [...waiters]) {
        if (waiter.matcher.test(line)) {
          waiters.splice(waiters.indexOf(waiter), 1);
          waiter.resolve(line);
        }
      }
    }
  });
  const stderr = [];
  child.stderr.on("data", (chunk) => stderr.push(String(chunk)));

  const expect = (pattern, label, timeoutMs = 5_000) => new Promise((resolveWait, rejectWait) => {
    for (const line of lines) {
      if (pattern.test(line)) {
        resolveWait(line);
        return;
      }
    }
    const timer = setTimeout(() => rejectWait(new Error(`timed out waiting for ${label}. lines:\n${lines.join("\n")}\nstderr:\n${stderr.join("")}`)), timeoutMs);
    waiters.push({ matcher: pattern, resolve: (line) => { clearTimeout(timer); resolveWait(line); } });
  });

  const alive = () => !child.killed && child.exitCode === null;
  const assertAlive = (label) => {
    if (!alive()) {
      assert.fail(`${label}: the gateway process died (exit=${String(child.exitCode)}).\n${lines.join("\n")}\n${stderr.join("")}`);
    }
  };

  const ready = JSON.parse(/^(.+)$/.exec(await expect(/^READY /, "the gateway's ready line"))[0].replace("READY ", ""));
  const helper = {
    port: ready.gatewayPort,
    nextPort: ready.nextPort,
    lines,
    expect,
    assertAlive,
    alive,
    output: () => lines.join("\n"),
  };
  try {
    await run(helper);
  } finally {
    if (alive()) {
      child.kill("SIGTERM");
      await new Promise((resolveExit) => child.once("exit", resolveExit));
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

/** One raw client connection: the gateway fronts raw TCP, so the test speaks TCP, not fetch. */
function client(port) {
  const socket = connect(port, "127.0.0.1");
  const chunks = [];
  socket.on("data", (chunk) => chunks.push(chunk));
  return {
    socket,
    text: () => Buffer.concat(chunks).toString("utf8"),
    send(request) { socket.write(request); },
    reset() { socket.resetAndDestroy(); },
    end() { socket.end(); },
  };
}

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

test("a websocket client that resets its connection does not end the gateway process", async () => {
  await withGateway(async (gateway) => {
    const tab = client(gateway.port);
    tab.send("GET /_next/webpack-hmr?id=1 HTTP/1.1\r\nHost: 127.0.0.1:" + String(gateway.port)
      + "\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: AAAA\r\n\r\n");
    await new Promise((resolveRead) => {
      const timer = setInterval(() => {
        if (tab.text().includes("101 Switching Protocols")) {
          clearInterval(timer);
          resolveRead();
        }
      }, 20);
      setTimeout(() => { clearInterval(timer); resolveRead(); }, 3_000);
    });
    assert.match(tab.text(), /101 Switching Protocols/, "the tunnel is live before the client resets");

    // The tab closes, the phone roams, Next's HMR reconnects: a RST on a socket the gateway owns.
    tab.reset();

    // The guard took the event (the exact line the fix is for), the tunnel's upstream side was
    // closed with it, and the process is still alive to serve the next request.
    await gateway.expect(/dropped the client \(websocket\) connection: ECONNRESET/, "the guard's line about the reset client");
    await gateway.expect(/NEXT_TUNNEL_CLOSED/, "Next.js seeing the tunnel close");
    gateway.assertAlive("after a websocket client reset");
    // The socket layer absorbed it, so the process's last line of defence never had to fire: this is
    // the gateway's own guard being tested, not the crash policy behind it.
    assert.doesNotMatch(gateway.output(), /GUARD transport reset tolerated/,
      "an owned socket must never reach the crash policy: " + gateway.output());

    const survivor = client(gateway.port);
    survivor.send("GET / HTTP/1.1\r\nHost: 127.0.0.1:" + String(gateway.port) + "\r\nX-Pi-Gateway-Shutdown-Token: test-gateway-shutdown-token\r\n\r\n");
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (survivor.text().includes("next-ok")) break;
      await sleep(50);
    }
    assert.match(survivor.text(), /next-ok/, "the gateway keeps proxying after a reset");
    assert.doesNotMatch(gateway.output(), /GUARD FATAL/, "no uncaught exception reached the fatal path");
    survivor.end();
  });
});

test("a reset storm on reconnecting websockets is tolerated, and the tunnel pair is torn down once", async () => {
  await withGateway(async (gateway) => {
    const tabs = [];
    for (let index = 0; index < 12; index += 1) {
      const tab = client(gateway.port);
      tab.send("GET /_next/webpack-hmr?id=storm" + String(index) + " HTTP/1.1\r\nHost: 127.0.0.1:" + String(gateway.port)
        + "\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: AAAA\r\n\r\n");
      tabs.push(tab);
    }
    await sleep(400);
    for (const tab of tabs) tab.reset();
    await sleep(500);

    gateway.assertAlive("after a reset storm");
    assert.doesNotMatch(gateway.output(), /GUARD FATAL/);
    assert.doesNotMatch(gateway.output(), /GUARD transport reset tolerated/,
      "every tunnel socket is owned, so a storm of resets never reaches the crash policy");
    const closed = gateway.lines.filter((line) => line.includes("NEXT_TUNNEL_CLOSED")).length;
    assert.equal(closed, 12, "every tunnel's upstream side closed, exactly once each");
    // The idle clock saw every request finish: a leaked tunnel would hold the gateway's Next.js open.
    const status = client(gateway.port);
    status.send("GET /__gateway/status HTTP/1.1\r\nHost: 127.0.0.1:" + String(gateway.port) + "\r\nX-Pi-Gateway-Shutdown-Token: test-gateway-shutdown-token\r\n\r\n");
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (status.text().includes("activeRequests")) break;
      await sleep(50);
    }
    assert.match(status.text(), /"activeRequests":0/, "no request was left counted after the storm");
    status.end();
    for (const tab of tabs) tab.socket.destroy();
  });
});

test("a client that vanishes mid-stream, mid-upload, or mid-handshake is closed, not fatal", async () => {
  await withGateway(async (gateway) => {
    // 1. An event stream the reader closes by leaving the page (the app's SSE streams).
    const stream = client(gateway.port);
    stream.send("GET /stream HTTP/1.1\r\nHost: 127.0.0.1:" + String(gateway.port) + "\r\n\r\n");
    for (let attempt = 0; attempt < 60 && !stream.text().includes("data: one"); attempt += 1) await sleep(50);
    assert.match(stream.text(), /data: one/);
    stream.reset();
    await gateway.expect(/NEXT_STREAM_CLOSED/, "Next.js seeing the stream close");

    // 2. An upload whose body stops mid-flight (a tab closed during a large composer attachment).
    const upload = client(gateway.port);
    upload.send("POST /upload HTTP/1.1\r\nHost: 127.0.0.1:" + String(gateway.port)
      + "\r\nContent-Length: 2000000\r\nContent-Type: application/octet-stream\r\n\r\n" + "x".repeat(4096));
    await sleep(200);
    upload.reset();
    await gateway.expect(/NEXT_UPLOAD_CLOSED/, "Next.js seeing the abandoned upload close");

    // A peer that disconnects while Node is parsing a request is not a malformed-request
    // refusal. The gateway should close it with an accurate diagnostic.
    const partialLogStart = gateway.lines.length;
    const partial = client(gateway.port);
    partial.send("GET / HTTP/1.1\r\nHost: 127.0.0.1:");
    partial.reset();
    await gateway.expect(/dropped the client connection: ECONNRESET/, "the accepted socket's transport-reset diagnostic");
    assert.doesNotMatch(gateway.lines.slice(partialLogStart).join("\n"),
      /client disconnected before request completed: ECONNRESET/,
      "the HTTP parser notification does not duplicate the socket guard's reset log");

    // 3. Garbage on a fresh connection: refused, logged, closed.
    const garbage = client(gateway.port);
    garbage.send("GARBAGE-LINE\r\n\r\n");
    await gateway.expect(/refused a malformed request/, "the gateway's own refusal of a bad request line");

    // 4. A client that is gone before the upgrade is relayed.
    const early = client(gateway.port);
    early.send("GET /_next/webpack-hmr?id=early HTTP/1.1\r\nHost: 127.0.0.1:" + String(gateway.port)
      + "\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: AAAA\r\n\r\n");
    early.reset();
    await sleep(200);

    gateway.assertAlive("after mid-stream, mid-upload and mid-handshake resets");
    assert.doesNotMatch(gateway.output(), /GUARD FATAL/);
    const survivor = client(gateway.port);
    survivor.send("GET / HTTP/1.1\r\nHost: 127.0.0.1:" + String(gateway.port) + "\r\n\r\n");
    for (let attempt = 0; attempt < 60 && !survivor.text().includes("next-ok"); attempt += 1) await sleep(50);
    assert.match(survivor.text(), /next-ok/);
    for (const socket of [stream, upload, garbage, early, survivor]) socket.socket.destroy();
  });
});

test("the tunnel's write side: Next resetting mid-stream is owned, not fatal", async () => {
  await withGateway(async (gateway) => {
    // The twin of the reported read-side crash. The user's second report is the write direction:
    //   FATAL Error: write EPIPE
    //     at afterWriteDispatched (node:internal/stream_base_commons:138:10)
    //     ...
    //     at Socket.ondata (node:internal/streams/readable:1031:24)
    // - a pipe's data handler writing into a socket whose peer is gone, on a socket that had no
    // owner. Here the gateway is streaming client bytes into the tunnel while the Next side resets:
    // a dev-server restart, an HMR server that goes away, Next killed mid-request.
    const tab = client(gateway.port);
    tab.send("GET /_next/webpack-hmr?id=write HTTP/1.1\r\nHost: 127.0.0.1:" + String(gateway.port)
      + "\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: AAAA\r\n\r\n");
    for (let attempt = 0; attempt < 60 && !tab.text().includes("101 Switching Protocols"); attempt += 1) await sleep(50);
    assert.match(tab.text(), /101 Switching Protocols/);

    // The client keeps talking, so the gateway keeps writing into the tunnel's Next side.
    const streaming = setInterval(() => { try { tab.socket.write(Buffer.alloc(4096, 120)); } catch { /* gone */ } }, 15);
    try {
      const killer = client(gateway.port);
      killer.send("GET /__kill-tunnels HTTP/1.1\r\nHost: 127.0.0.1:" + String(gateway.port) + "\r\n\r\n");
      for (let attempt = 0; attempt < 60 && !killer.text().includes("tunnels-reset"); attempt += 1) await sleep(50);
      // An unowned tunnel socket dies here: the reset of the Next side is the fault, and a process
      // that dies of it never answers the kill request. Say that in the message, with the log.
      gateway.assertAlive("after the tunnel's Next side was reset mid-write");
      assert.match(killer.text(), /tunnels-reset/, "the gateway relayed the kill request: " + gateway.output());

      await gateway.expect(/dropped the Next.js \(websocket\) connection:/, "the guard's line for the tunnel's Next side");
      await sleep(250);
      gateway.assertAlive("after the tunnel's Next side reset mid-write");
      assert.doesNotMatch(gateway.output(), /GUARD FATAL/, "the write-side fault never reached the fatal path");
      assert.doesNotMatch(gateway.output(), /GUARD transport reset tolerated/,
        "the tunnel socket is owned, so the crash policy never had to take it: " + gateway.output());

      // The tunnel is torn down on both sides and the gateway keeps serving.
      await gateway.expect(/NEXT_TUNNEL_CLOSED/, "the tunnel's close, seen by Next");
      const survivor = client(gateway.port);
      survivor.send("GET / HTTP/1.1\r\nHost: 127.0.0.1:" + String(gateway.port) + "\r\n\r\n");
      for (let attempt = 0; attempt < 60 && !survivor.text().includes("next-ok"); attempt += 1) await sleep(50);
      assert.match(survivor.text(), /next-ok/);
      for (const socket of [tab, killer, survivor]) socket.socket.destroy();
    } finally {
      clearInterval(streaming);
    }
  });
});

test("an unowned socket reset anywhere else in the process is tolerated by the crash policy", async () => {
  await withGateway(async (gateway) => {
    // The child runs a listener whose accepted sockets have no owner at all - the shape of a proxy
    // tunnel, an SDK keep-alive socket, an MCP child's pipe: sockets the gateway's guards cannot
    // reach. This is the exact stack from the report, arriving through a socket nothing guards.
    const arm = client(gateway.port);
    arm.send("GET /__leak HTTP/1.1\r\nHost: 127.0.0.1:" + String(gateway.port) + "\r\n\r\n");
    for (let attempt = 0; attempt < 60 && !arm.text().includes("leak-armed"); attempt += 1) await sleep(50);
    assert.match(arm.text(), /leak-armed/);

    // The old behaviour: `GUARD FATAL Error: read ECONNRESET at TCP.onStreamRead`, exit 1, and the
    // Next.js server started with it dying through the parent-death watch. The policy's answer: one
    // line, and the daemon goes on serving.
    await gateway.expect(/GUARD transport reset tolerated: ECONNRESET/, "the crash policy's tolerated-fault line");
    gateway.assertAlive("after an unowned socket reset");
    assert.doesNotMatch(gateway.output(), /GUARD FATAL/, "the fault never reached the fatal path");
    assert.doesNotMatch(gateway.output(), /EXIT /, "the process was not asked to exit");

    // The daemon is still the daemon: the gateway keeps serving.
    const survivor = client(gateway.port);
    survivor.send("GET / HTTP/1.1\r\nHost: 127.0.0.1:" + String(gateway.port) + "\r\n\r\n");
    for (let attempt = 0; attempt < 60 && !survivor.text().includes("next-ok"); attempt += 1) await sleep(50);
    assert.match(survivor.text(), /next-ok/, "the process keeps serving after the tolerated fault");
    arm.end();
    survivor.end();
  });
});
