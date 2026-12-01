// Who owns the socket, and what the web client does when it does not.
//
// This file pins one outage, measured on a real machine: two `pi-desk-runtime` processes alive at
// once, both endpoint records naming the same socket path, the newer process owning the file, and
// the web process that had connected to the older one answering every request with "the runtime
// token is missing or wrong". The sidebar reported no conversations, the task card reported
// `Request failed (500)`, and a new session answered `HTTP 500` - while both runtimes were healthy.
//
// The cause is two namespaces with one rule: the endpoint record lives in the state directory (per
// `PI_CODING_AGENT_DIR`), and the socket lived in a per-user tmp directory named by the project root
// alone. Two checkouts with different state directories therefore shared one socket, each read "no
// endpoint record" in its own directory, and the second bind unlinked the first one's address.
//
// Everything here runs against real processes: a mock answers, and a mock has never owned an inode.

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  endpointPathFor,
  readRuntimeEndpoint,
  runtimeInstanceKey,
  runtimePaths,
  socketPathFor,
  writeRuntimeEndpoint,
} from "../lib/runtime-endpoint.ts";
import { RUNTIME_PROTOCOL_VERSION } from "../lib/runtime-protocol.ts";
import { closeRuntimeClient, connectRuntime, getRuntimeStatus, requestRuntime } from "../lib/runtime-client.ts";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

const START_ARGS = [
  "--experimental-transform-types",
  "--import", join(repoRoot, "runtime/register-hook.mjs"),
  "--expose-gc",
  join(repoRoot, "runtime/start.mjs"),
];

function runtimeEnv(agentDir, projectRoot) {
  return {
    PI_CODING_AGENT_DIR: agentDir,
    PI_RUNTIME_CWD: projectRoot,
    PI_RUNTIME_PROJECT_ROOT: projectRoot,
    PI_RUNTIME_LOG: join(agentDir, "runtime.log"),
  };
}

/** Start a runtime the way the supervisor does, and wait for the endpoint record it publishes. */
async function startRuntime(env) {
  const child = spawn(process.execPath, START_ARGS, {
    cwd: repoRoot,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const logs = [];
  child.stdout.on("data", (chunk) => logs.push(String(chunk)));
  child.stderr.on("data", (chunk) => logs.push(String(chunk)));

  const key = runtimeInstanceKey(env.PI_RUNTIME_CWD, env);
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      assert.fail(`the runtime exited before it was ready (code ${child.exitCode}):\n${logs.join("")}`);
    }
    const endpoint = readRuntimeEndpoint(key, env);
    if (endpoint) return { child, endpoint, key, logs, env };
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  child.kill("SIGKILL");
  assert.fail(`the runtime never wrote its endpoint record.\nlogs:\n${logs.join("")}`);
}

async function stopRuntime(child) {
  if (child.exitCode === null) child.kill("SIGTERM");
  const stopped = Date.now() + 20_000;
  while (child.exitCode === null && Date.now() < stopped) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (child.exitCode === null) child.kill("SIGKILL");
}

/** One HTTP request to an endpoint over its own transport, with the headers the caller names. */
function rawRequest(endpoint, path, headers) {
  return new Promise((resolve, reject) => {
    const options = endpoint.transport === "unix"
      ? { socketPath: endpoint.socketPath, path, method: "GET", headers }
      : { host: endpoint.host ?? "127.0.0.1", port: endpoint.port, path, method: "GET", headers };
    const req = httpRequest(options, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("two checkouts of one project root get two sockets, and neither takes the other's address", async () => {
  const projectRoot = mkdtempSync(join(tmpdir(), "pi-own-project-"));
  const agentA = mkdtempSync(join(tmpdir(), "pi-own-agent-a-"));
  const agentB = mkdtempSync(join(tmpdir(), "pi-own-agent-b-"));
  const envA = runtimeEnv(agentA, projectRoot);
  const envB = runtimeEnv(agentB, projectRoot);

  // The layout decides it before any process starts: the socket is keyed by the project root *and*
  // the state directory, because the state directory is where the record that proves a runtime
  // belongs to this checkout lives.
  const pathA = socketPathFor(runtimeInstanceKey(projectRoot, envA), envA);
  const pathB = socketPathFor(runtimeInstanceKey(projectRoot, envB), envB);
  if (pathA && pathB) assert.notEqual(pathA, pathB, "the same root in two state directories gets two sockets");

  const a = await startRuntime(envA);
  const b = await startRuntime(envB);
  try {
    assert.ok(a.child.exitCode === null && b.child.exitCode === null, "both runtimes stay running: the second one did not need the first one's socket");
    if (a.endpoint.transport === "unix" && b.endpoint.transport === "unix") {
      assert.notEqual(a.endpoint.socketPath, b.endpoint.socketPath, "one socket per state directory");
    }
    assert.notEqual(a.endpoint.runtimeId, b.endpoint.runtimeId);
    assert.ok(a.endpoint.token !== b.endpoint.token, "each runtime has its own token");

    // Each record opens its own runtime, and only its own. Two records, one address, one working
    // token is the outage; four requests, two addresses, two working tokens is the fix.
    const tokenHeader = (token) => ({ "x-pi-runtime-token": token, "x-pi-protocol": String(RUNTIME_PROTOCOL_VERSION) });
    assert.equal((await rawRequest(a.endpoint, "/health", {})).status, 200, "a is answering");
    assert.equal((await rawRequest(b.endpoint, "/health", {})).status, 200, "b is answering");
    assert.equal((await rawRequest(a.endpoint, "/info", tokenHeader(a.endpoint.token))).status, 200);
    assert.equal((await rawRequest(b.endpoint, "/info", tokenHeader(b.endpoint.token))).status, 200);
    assert.equal((await rawRequest(a.endpoint, "/info", tokenHeader(b.endpoint.token))).status, 401);
    assert.equal((await rawRequest(b.endpoint, "/info", tokenHeader(a.endpoint.token))).status, 401);

    // The record each runtime reads is the one in its own state directory, and each names its own
    // process: a supervisor looking for "its" runtime finds it, and never finds the other's.
    assert.equal(readRuntimeEndpoint(a.key, envA)?.pid, a.endpoint.pid);
    assert.equal(readRuntimeEndpoint(b.key, envB)?.pid, b.endpoint.pid);
    assert.notEqual(endpointPathFor(a.key, envA), endpointPathFor(b.key, envB));
  } finally {
    await stopRuntime(a.child);
    await stopRuntime(b.child);
    for (const dir of [projectRoot, agentA, agentB]) rmSync(dir, { recursive: true, force: true });
  }
});

test("a record that does not match the socket is named, and the client is not left `connected`", async () => {
  // The wedge this outage left behind: the transport stayed open, the state stayed `connected`, and
  // every call was refused forever - so every route answered 500, the sidebar reported no
  // conversations, and nothing re-read the record that would have told the truth.
  const projectRoot = mkdtempSync(join(tmpdir(), "pi-own-project-"));
  const agentDir = mkdtempSync(join(tmpdir(), "pi-own-agent-"));
  const live = await startRuntime(runtimeEnv(agentDir, projectRoot));

  // A second checkout whose record names the live socket and carries a token it never had: exactly
  // the state a stolen socket leaves for the checkout that lost it.
  const foreignRoot = mkdtempSync(join(tmpdir(), "pi-own-foreign-root-"));
  const foreignAgent = mkdtempSync(join(tmpdir(), "pi-own-foreign-agent-"));
  const foreignEnv = runtimeEnv(foreignAgent, foreignRoot);
  const foreignKey = runtimeInstanceKey(foreignRoot, foreignEnv);
  writeRuntimeEndpoint({
    version: 1,
    protocol: RUNTIME_PROTOCOL_VERSION,
    runtimeId: live.endpoint.runtimeId,
    pid: live.endpoint.pid,
    key: foreignKey,
    cwd: foreignRoot,
    transport: live.endpoint.transport,
    socketPath: live.endpoint.socketPath,
    host: null,
    port: null,
    token: "not-the-token-the-runtime-uses",
    startedAt: Date.now(),
    heartbeatAt: Date.now(),
    appVersion: "test",
    nodeVersion: process.version,
    logPath: "",
  }, foreignEnv);

  const previous = {
    PI_RUNTIME_STATE_DIR: process.env.PI_RUNTIME_STATE_DIR,
    PI_RUNTIME_CWD: process.env.PI_RUNTIME_CWD,
  };
  try {
    process.env.PI_RUNTIME_STATE_DIR = runtimePaths(foreignEnv).stateDir;
    process.env.PI_RUNTIME_CWD = foreignRoot;

    const refused = await connectRuntime({ force: true }).catch((error) => error);
    assert.equal(refused?.code, "unauthorized", `the handshake names the refusal: ${String(refused?.message ?? refused)}`);
    const status = getRuntimeStatus();
    assert.notEqual(status.state, "connected", "a socket this record cannot open is never reported as connected");
    assert.match(String(status.lastError), /socket/, `the message names the address: ${String(status.lastError)}`);

    // A call through the client carries the same news, so the route can answer it in words.
    const call = await requestRuntime("status").catch((error) => error);
    assert.equal(call?.code, "unauthorized");

    // The log the operator reads after the fact says the same thing.
    const runtimeLog = (() => { try { return readFileSync(live.env.PI_RUNTIME_LOG, "utf8"); } catch { return ""; } })();
    assert.match(runtimeLog, /Ready pid=/, "the live runtime kept working through all of this");
  } finally {
    closeRuntimeClient();
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await stopRuntime(live.child);
    for (const dir of [projectRoot, agentDir, foreignRoot, foreignAgent]) rmSync(dir, { recursive: true, force: true });
  }
});
