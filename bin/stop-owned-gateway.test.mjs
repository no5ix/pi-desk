// `npm run dev:lan` runs `stopOwnedHostGateway` before it binds the port Tailscale Serve
// points at (30141 by default). Whatever answers there, the helper must ANSWER: a launcher
// that dies on an uncaught response leaves the operator with a dead `dev:lan` and no
// message. The cases below are real listeners on real sockets.
//
//   - a foreign listener that answers the gateway routes with plain text is left untouched
//     and reported `{ stopped: false, foreign: true }`;
//   - an owned gateway that acknowledges its authenticated shutdown and closes is
//     `{ stopped: true }`;
//   - a listener that hangs up mid-shutdown (the socket closes before the acknowledgement -
//     exactly how a gateway dying in its own close looks from outside) is not an exception:
//     the release loop decides, and the gateway's exit is `{ stopped: true }`;
//   - a listener that keeps the port after the acknowledged shutdown is a wedged gateway:
//     the helper escalates only against the proven `bin/gateway.mjs` identity and reports
//     `{ stopped: false, wedged: true }` so the caller moves to the next free port - it
//     never throws, because throwing is what killed `npm run dev:lan` on the default port.

import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:net";

import { stopOwnedHostGateway } from "./runtime.mjs";

const TOKEN = "stop-owned-gateway-test-token";

function stateDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "pi-stop-gw-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function listen(server, port) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return server.address().port;
}

const closeServer = (server) => new Promise((resolve) => server.close(resolve));

const portOpen = (port) => new Promise((resolveOpen) => {
  const socket = connect({ host: "127.0.0.1", port });
  socket.setTimeout(300);
  socket.once("connect", () => { socket.destroy(); resolveOpen(true); });
  socket.once("error", () => resolveOpen(false));
  socket.once("timeout", () => { socket.destroy(); resolveOpen(false); });
});

const envFor = (port) => ({ ...process.env, PI_WEB_GATEWAY_PORT: String(port), PI_WEB_GATEWAY_SHUTDOWN_TOKEN: TOKEN });

test("a foreign listener answering the gateway routes with plain text is left untouched", async (t) => {
  // The Tailscale-Serve-side neighbor, a leftover dev server, anything: a 200 whose body is
  // not the gateway's JSON must never be treated as a shutdownable gateway.
  const server = createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/plain", connection: "close" });
    response.end("foreign-listener");
  });
  const port = await listen(server, 0);
  t.after(() => closeServer(server));

  const result = await stopOwnedHostGateway({ cwd: stateDir(t), env: envFor(port) });
  assert.equal(result.stopped, false, "nothing is stopped");
  assert.equal(result.foreign, true, "and the reason is said");
  assert.equal(await portOpen(port), true, "the foreign listener survives untouched");
});

test("an owned gateway that acknowledges its authenticated shutdown is stopped", async (t) => {
  const dir = stateDir(t);
  const server = createServer((request, response) => {
    if (request.method === "GET" && request.url === "/__gateway/status") {
      const body = JSON.stringify({ gateway: "running", cwd: dir });
      response.writeHead(200, { "content-type": "application/json", connection: "close" });
      response.end(body);
      return;
    }
    if (request.method === "POST" && request.url === "/__gateway/shutdown"
      && request.headers["x-pi-gateway-shutdown-token"] === TOKEN) {
      const body = JSON.stringify({ stopping: true });
      response.writeHead(200, { "content-type": "application/json", connection: "close" });
      response.end(body);
      response.once("finish", () => void server.close());
      return;
    }
    response.writeHead(403, { connection: "close" });
    response.end();
  });
  const port = await listen(server, 0);
  t.after(() => closeServer(server));

  const result = await stopOwnedHostGateway({ cwd: dir, env: envFor(port) });
  assert.equal(result.stopped, true, "the acknowledged shutdown lands");
  assert.equal(result.port, port);
});

test("a listener that hangs up mid-shutdown is judged by the release loop, not an exception", async (t) => {
  // The socket closes before the acknowledgement - the shape of a gateway that dies while
  // closing. The old code threw out of the POST and killed `npm run dev:lan`; the release
  // loop is the arbiter, and this exit is a success.
  const dir = stateDir(t);
  let shutDownSeen = false;
  const server = createServer((request, response) => {
    if (request.method === "GET" && request.url === "/__gateway/status") {
      const body = JSON.stringify({ gateway: "running", cwd: dir });
      response.writeHead(200, { "content-type": "application/json", connection: "close" });
      response.end(body);
      return;
    }
    if (request.method === "POST" && request.url === "/__gateway/shutdown") {
      shutDownSeen = true;
      request.socket.destroy(); // dies mid-request: no response ever lands
      setTimeout(() => void server.close(), 300);
    }
  });
  const port = await listen(server, 0);
  t.after(() => closeServer(server));

  const result = await stopOwnedHostGateway({ cwd: dir, env: envFor(port) });
  assert.ok(shutDownSeen, "the authenticated shutdown was sent");
  assert.equal(result.stopped, true, "the gateway's exit releases the port and settles the stop");
});

test("a listener that keeps the port after the acknowledged shutdown reports wedged and never throws", { timeout: 90_000 }, async (t) => {
  // The 20s release window is fixed - the escalation it unlocks is the point of the test.
  const dir = stateDir(t);
  const server = createServer((request, response) => {
    if (request.method === "GET" && request.url === "/__gateway/status") {
      const body = JSON.stringify({ gateway: "running", cwd: dir });
      response.writeHead(200, { "content-type": "application/json", connection: "close" });
      response.end(body);
      return;
    }
    if (request.method === "POST" && request.url === "/__gateway/shutdown") {
      const body = JSON.stringify({ stopping: true });
      response.writeHead(200, { "content-type": "application/json", connection: "close" });
      response.end(body);
      return; // and never closes: wedged
    }
    response.writeHead(403, { connection: "close" });
    response.end();
  });
  const port = await listen(server, 0);
  t.after(() => closeServer(server));

  const result = await stopOwnedHostGateway({ cwd: dir, env: envFor(port) });
  assert.equal(result.stopped, false, "the port is not released");
  assert.equal(result.wedged, true, "and the launcher is told why, so it moves to the next free port");
  assert.equal(result.pid, undefined, "a listener that is not this checkout's bin/gateway.mjs is never escalated");
  assert.equal(await portOpen(port), true, "the wedged listener is untouched");
});
