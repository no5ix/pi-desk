import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request as httpRequest } from "node:http";
import { fileURLToPath } from "node:url";
import { RuntimeTransport } from "../lib/runtime-ipc.ts";
import {
  RUNTIME_PROTOCOL_VERSION,
  readRuntimeEndpoint,
  runtimeEndpointPathForRoot,
  runtimeStateDirPath,
} from "../lib/runtime-protocol.ts";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

/**
 * Start a real runtime in a throwaway agent dir.
 *
 * The runtime is a separate OS process, so the test spawns it the way the supervisor does and
 * waits for the endpoint record — there is no in-process shortcut that proves the same thing.
 */
async function withRuntime(run) {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-runtime-agent-"));
  const projectRoot = mkdtempSync(join(tmpdir(), "pi-runtime-project-"));
  const child = spawn(process.execPath, [
    "--experimental-transform-types",
    "--import", join(repoRoot, "runtime/register-hook.mjs"),
    join(repoRoot, "runtime/main.ts"),
  ], {
    cwd: repoRoot,
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: agentDir,
      PI_RUNTIME_CWD: projectRoot,
      PI_RUNTIME_PROJECT_ROOT: projectRoot,
      PI_RUNTIME_LOG: join(agentDir, "runtime.log"),
      PI_RUNTIME_PORT_MAX: "43999",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const logs = [];
  child.stdout.on("data", (chunk) => logs.push(String(chunk)));
  child.stderr.on("data", (chunk) => logs.push(String(chunk)));

  const stateDir = runtimeStateDirPath(agentDir);
  const endpointPath = runtimeEndpointPathForRoot(projectRoot, stateDir);
  const deadline = Date.now() + 60_000;
  let endpoint = null;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      assert.fail(`the runtime exited before it was ready (code ${child.exitCode}):\n${logs.join("")}`);
    }
    endpoint = readRuntimeEndpoint(endpointPath);
    if (endpoint) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!endpoint) {
    child.kill("SIGKILL");
    assert.fail(`the runtime never wrote its endpoint record.\nlogs:\n${logs.join("")}`);
  }

  const transport = new RuntimeTransport(endpoint);
  try {
    await run({ endpoint, transport, logs, agentDir, projectRoot, stateDir, child });
  } finally {
    transport.close();
    if (child.exitCode === null) child.kill("SIGTERM");
    const stopped = Date.now() + 20_000;
    while (child.exitCode === null && Date.now() < stopped) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (child.exitCode === null) child.kill("SIGKILL");
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(projectRoot, { recursive: true, force: true });
  }
}

test("the runtime is a separate process that answers health, info and RPC over its local endpoint", async () => {
  await withRuntime(async ({ endpoint, transport, logs }) => {
    // The ready line is the runtime's own statement of what it is, written to its log: a detached
    // runtime has no terminal, so the log is how an operator reads it.
    assert.match(logs.join(""), /runtime ready/, logs.join(""));

    const health = await transport.health();
    assert.equal(health.ok, true);

    const info = await transport.info();
    assert.equal(info.protocol, RUNTIME_PROTOCOL_VERSION);
    assert.equal(info.runtimeId, endpoint.runtimeId);
    assert.ok(info.pid > 0, "the runtime reports a pid");
    assert.notEqual(info.pid, process.pid, "the runtime is a different process from this test");

    // An RPC the runtime owns. The web process asks; the runtime answers from the state it holds.
    const running = await transport.rpc({ method: "sessions.running", params: {}, protocol: RUNTIME_PROTOCOL_VERSION });
    assert.ok(Array.isArray(running), "session.running answers an array");

    const status = await transport.rpc({ method: "status", params: {}, protocol: RUNTIME_PROTOCOL_VERSION });
    assert.equal(status.protocol, RUNTIME_PROTOCOL_VERSION);
    assert.equal(status.runtimeId, endpoint.runtimeId);
    assert.ok(status.limits, "the runtime reports the session limits it applies");
    assert.ok(typeof status.limits.sessionIdleTimeoutMs === "number");

    // A method the contract does not carry is refused, not answered with undefined.
    await assert.rejects(
      () => transport.rpc({ method: "session.doesNotExist", params: {}, protocol: RUNTIME_PROTOCOL_VERSION }),
      /Unknown runtime method|not in the contract|no runtime method|bad_request|not supported/,
    );
  });
});

test("the endpoint token is required, and a protocol the web build does not speak is refused", async () => {
  await withRuntime(async ({ endpoint }) => {
    // Asked of the raw endpoint, not through the client: the client hides a rejection by turning it
    // into a connection state, and the rule under test is what the runtime does to a request.
    const call = (headers) => rawRequest(endpoint, "/health", headers);
    assert.equal((await call({})).status, 401, "no token: refused");
    assert.equal((await call({ "x-pi-runtime-token": "not-the-token" })).status, 401);
    assert.equal((await call({ "x-pi-runtime-token": endpoint.token })).status, 401, "no protocol header: refused");
    // A protocol the web build does not speak is refused with a 400, and the body names the pair.
    const mismatch = await call({ "x-pi-runtime-token": endpoint.token, "x-pi-runtime-protocol": String(RUNTIME_PROTOCOL_VERSION + 7) });
    assert.equal(mismatch.status, 400);
    assert.match(mismatch.body, /protocol/);
    assert.equal((await call({ "x-pi-runtime-token": endpoint.token, "x-pi-runtime-protocol": String(RUNTIME_PROTOCOL_VERSION) })).status, 200);
  });
});

test("an event stream numbers frames, and a reconnect replays from the sequence it stopped at", async () => {
  await withRuntime(async ({ transport }) => {
    const seen = [];
    const ended = [];
    const close = transport.stream({
      onFrame: (frame) => { seen.push(frame); },
      onEnd: (error) => { ended.push(error); },
    });
    // The stream opens, and the runtime's current sequence is reported: the client stores it and
    // asks for what comes after it when it reconnects.
    await new Promise((resolve) => setTimeout(resolve, 500));
    close();
    const seqs = seen.map((frame) => frame.seq);
    assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), "frames arrive in sequence order");

    const last = seqs.length > 0 ? seqs[seqs.length - 1] : 0;
    const replay = await transport.rpc({ method: "events.replay", params: { since: last }, protocol: RUNTIME_PROTOCOL_VERSION });
    assert.ok(Array.isArray(replay.frames), "a replay answers a list");
    assert.ok(replay.frames.every((frame) => frame.seq > last), "replay answers only newer frames");
    assert.ok(replay.window, "the answer carries the window, so the client knows what can be replayed");

    // Asking from before the window is a gap, and the answer says so rather than sending a partial
    // timeline a page would render as if it were the whole conversation.
    const gap = await transport.rpc({ method: "events.replay", params: { since: -1_000_000 }, protocol: RUNTIME_PROTOCOL_VERSION });
    assert.equal(gap.gap, true);
    assert.ok(typeof gap.fromSeq === "number");
  });
});

test("stopping the runtime records that it stopped, and leaves no endpoint behind", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-runtime-stop-agent-"));
  const projectRoot = mkdtempSync(join(tmpdir(), "pi-runtime-stop-project-"));
  const child = spawn(process.execPath, [
    "--experimental-transform-types",
    "--import", join(repoRoot, "runtime/register-hook.mjs"),
    join(repoRoot, "runtime/main.ts"),
  ], {
    cwd: repoRoot,
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: agentDir,
      PI_RUNTIME_CWD: projectRoot,
      PI_RUNTIME_PROJECT_ROOT: projectRoot,
      PI_RUNTIME_LOG: join(agentDir, "runtime.log"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stateDir = runtimeStateDirPath(agentDir);
  const endpointPath = runtimeEndpointPathForRoot(projectRoot, stateDir);
  const deadline = Date.now() + 60_000;
  let endpoint = null;
  while (Date.now() < deadline) {
    endpoint = readRuntimeEndpoint(endpointPath);
    if (endpoint) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(endpoint, "the runtime started");

  child.kill("SIGTERM");
  const stopped = Date.now() + 30_000;
  while (child.exitCode === null && Date.now() < stopped) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.notEqual(child.exitCode, null, "the runtime exited on SIGTERM");

  // The endpoint is gone, so the web process's next read says "no runtime" in words, and the state
  // record names why the runtime stopped: that is the difference between "crashed" and "stopped".
  assert.equal(readRuntimeEndpoint(endpointPath), null);
  const statePath = join(stateDir, "runtime-state.json");
  assert.ok(existsSync(statePath), `the state record survives at ${statePath}`);
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  assert.ok(state.shutdownReason, `the record names the reason: ${JSON.stringify(state.shutdownReason)}`);
  assert.ok(Array.isArray(state.running), "the record lists the runs it was supervising");

  rmSync(agentDir, { recursive: true, force: true });
  rmSync(projectRoot, { recursive: true, force: true });
});

async function waitFor(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

/**
 * One HTTP request to the endpoint, over its own transport, with the headers the caller names.
 *
 * Raw on purpose: the client turns a refusal into a connection state, and what is under test is
 * what the runtime does to a request that arrives without a token, or with a protocol it cannot
 * serve.
 */
function rawRequest(endpoint, path, headers) {
  return new Promise((resolve, reject) => {
    const options = endpoint.transport === "unix"
      ? { socketPath: endpoint.socketPath, path, method: "GET", headers }
      : { host: endpoint.host, port: endpoint.port, path, method: "GET", headers };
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
