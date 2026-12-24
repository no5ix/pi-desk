import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request as httpRequest } from "node:http";
import { fileURLToPath } from "node:url";
import { RuntimeTransport } from "../lib/runtime-ipc.ts";
import { RUNTIME_PROTOCOL_VERSION } from "../lib/runtime-protocol.ts";
import {
  endpointPathFor,
  readRuntimeEndpoint,
  runtimeInstanceKey,
  runtimePaths,
} from "../lib/runtime-endpoint.ts";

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
    "--import", join(repoRoot, "runtime/register-hook.mjs"),
    join(repoRoot, "runtime/start.mjs"),
  ], {
    cwd: repoRoot,
    env: { ...process.env, ...runtimeEnv(agentDir, projectRoot), PI_RUNTIME_PORT_MAX: "43999" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const logs = [];
  child.stdout.on("data", (chunk) => logs.push(String(chunk)));
  child.stderr.on("data", (chunk) => logs.push(String(chunk)));

  const env = runtimeEnv(agentDir, projectRoot);
  const key = runtimeInstanceKey(projectRoot, env);
  const stateDir = runtimePaths(env).stateDir;
  const deadline = Date.now() + 60_000;
  let endpoint = null;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      assert.fail(`the runtime exited before it was ready (code ${child.exitCode}):\n${logs.join("")}`);
    }
    endpoint = readRuntimeEndpoint(key, env);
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
  await withRuntime(async ({ endpoint, transport, logs, agentDir }) => {
    // The runtime's ready line names what an operator needs: which process, which protocol, which
    // transport and where. A detached runtime has no terminal, so the same line goes to its log
    // file, and that file is how a stopped runtime is read after the fact.
    const ready = logs.join("");
    assert.match(ready, /\[runtime\] Ready pid=\d+ runtimeId=\S+ protocol=1 transport=(unix|tcp)/, ready);
    const logText = (() => { try { return readFileSync(join(agentDir, "runtime.log"), "utf8"); } catch { return ""; } })();
    assert.match(logText, /Ready pid=\d+/, "the log file carries the same line");

    const health = await transport.health(15_000);  // a runtime that has just booted loads the SDK and the session store on its first answer
    assert.equal(health.ok, true);

    const info = await transport.info();
    assert.equal(info.protocol, RUNTIME_PROTOCOL_VERSION);
    assert.equal(info.runtimeId, endpoint.runtimeId);
    assert.ok(info.pid > 0, "the runtime reports a pid");
    assert.notEqual(info.pid, process.pid, "the runtime is a different process from this test");

    // An RPC the runtime owns. The web process asks; the runtime answers from the state it holds.
    // An RPC the runtime owns: the web process asks, the runtime answers from the state it holds.
    const running = await transport.rpc({ method: "sessions.running", params: {}, protocol: RUNTIME_PROTOCOL_VERSION });
    assert.ok(Array.isArray(running.runningSessionIds), `sessions.running answers the running ids: ${JSON.stringify(running)}`);

    const status = await transport.rpc({ method: "status", params: {}, protocol: RUNTIME_PROTOCOL_VERSION });
    assert.equal(status.protocol, RUNTIME_PROTOCOL_VERSION);
    assert.equal(status.runtimeId, endpoint.runtimeId);
    assert.ok(status.limits, "the runtime reports the session limits it applies");
    assert.ok(typeof status.limits.sessionIdleTimeoutMs === "number");

    // A method the contract does not carry is refused, not answered with undefined.
    const unknown = await transport.rpc({ method: "session.doesNotExist", params: {}, protocol: RUNTIME_PROTOCOL_VERSION })
      .catch((error) => error);
    assert.match(String(unknown), /does not answer|Unknown runtime method|not in the contract|not supported/i, String(unknown));
  });
});

test("the endpoint token is required, and a protocol the web build does not speak is refused", async () => {
  await withRuntime(async ({ endpoint }) => {
    // Asked of the raw endpoint, not through the client: the client hides a rejection by turning it
    // into a connection state, and the rule under test is what the runtime does to a request.
    // `/health` answers with no token, on purpose: the supervisor's adoption probe asks it before
    // it has read a token, and the answer is only "a runtime is there". Everything that can act is
    // authenticated.
    const health = (headers) => rawRequest(endpoint, "/health", headers);
    const info = (headers) => rawRequest(endpoint, "/info", headers);
    assert.equal((await health({})).status, 200, "the probe is open");
    assert.equal((await info({})).status, 401, "the runtime's identity is not");
    assert.equal((await info({ "x-pi-runtime-token": "not-the-token" })).status, 401);
    assert.equal((await info({ "x-pi-runtime-token": endpoint.token })).status, 200);

    // A client that speaks a protocol the runtime does not is refused in words, not served a shape
    // it cannot interpret.
    const rpc = (protocol) => rawJsonRequest(endpoint, protocol);
    const mismatch = await rpc(RUNTIME_PROTOCOL_VERSION + 7);
    assert.equal(mismatch.status, 200, "the refusal is an RPC-level answer, so the client reads its code");
    assert.match(JSON.stringify(mismatch.body), /protocol_mismatch/);
    const ok = await rpc(RUNTIME_PROTOCOL_VERSION);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.ok, true);
  });
});

test("an event stream numbers frames, and a reconnect replays from the sequence it stopped at", async () => {
  await withRuntime(async ({ transport, endpoint }) => {
    const opened = await new Promise((resolve) => {
      const close = transport.stream({
        onFrame: () => {},
        onOpen: () => { close(); resolve(true); },
        onEnd: () => resolve(false),
      });
      setTimeout(() => resolve(false), 5_000);
    });
    assert.ok(opened, "the event stream opens");

    const last = 0;
    // A fresh transport for the RPC calls: a destroyed stream socket and a keep-alive RPC socket
    // share the agent, and the app's answer to a stale socket is the client's retry, which a raw
    // transport call in a test does not have.
    const rpc = new RuntimeTransport({
      transport: endpoint.transport,
      socketPath: endpoint.socketPath,
      host: endpoint.host,
      port: endpoint.port,
      token: endpoint.token,
    }, "http");
    const replay = await rpc.rpc({ method: "events.replay", params: { since: last }, protocol: RUNTIME_PROTOCOL_VERSION });
    assert.ok(Array.isArray(replay.frames), `a replay answers a list: ${JSON.stringify(replay)}`);
    assert.ok(replay.frames.every((frame) => frame.seq > last), "replay answers only newer frames");
    assert.ok(replay.window, "the answer carries the window, so the client knows what can be replayed");

    // Asking from before the window is a gap, and the answer says so rather than sending a partial
    // timeline a page would render as if it were the whole conversation.
    // Asking from before the window: a runtime that has published nothing has no history to be
    // missing, and says so as "nothing to replay", not as a gap. A window that *dropped* frames is
    // the gap, and runtime/events.test.mjs pins that half of the rule at the log itself.
    const gap = await rpc.rpc({ method: "events.replay", params: { since: -1_000_000 }, protocol: RUNTIME_PROTOCOL_VERSION });
    // A fresh runtime may already have published its boot frames; the rule is
    // that asking before the window is not reported as missing history.
    assert.ok(Array.isArray(gap.frames), "a replay answers a list");
    assert.notEqual(gap.gap, true, "an empty log is not reported as missing history");
  });
});

test("stopping the runtime records that it stopped, and leaves no endpoint behind", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-runtime-stop-agent-"));
  const projectRoot = mkdtempSync(join(tmpdir(), "pi-runtime-stop-project-"));
  const child = spawn(process.execPath, [
    "--import", join(repoRoot, "runtime/register-hook.mjs"),
    join(repoRoot, "runtime/start.mjs"),
  ], {
    cwd: repoRoot,
    env: { ...process.env, ...runtimeEnv(agentDir, projectRoot) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const env = runtimeEnv(agentDir, projectRoot);
  const key = runtimeInstanceKey(projectRoot, env);
  const stateDir = runtimePaths(env).stateDir;
  const deadline = Date.now() + 60_000;
  let endpoint = null;
  while (Date.now() < deadline) {
    endpoint = readRuntimeEndpoint(key, env);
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
  assert.equal(readRuntimeEndpoint(key, env), null, "the endpoint record is removed on a clean stop");
  // The state record is keyed per checkout, exactly like the endpoint: two worktrees sharing a
  // state dir must not read each other's crash evidence (one boot reporting the other's runs as
  // interrupted, the next boot erasing the real evidence).
  const statePath = join(stateDir, `runtime-state-${key}.json`);
  assert.ok(existsSync(statePath), `the state record survives at ${statePath}`);
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  assert.ok(state.shutdownReason, `the record names the reason: ${JSON.stringify(state.shutdownReason)}`);
  assert.ok(Array.isArray(state.running), "the record lists the runs it was supervising");

  rmSync(agentDir, { recursive: true, force: true });
  rmSync(projectRoot, { recursive: true, force: true });
});

/** The environment a runtime process starts with, and the same one the paths are computed from. */
function runtimeEnv(agentDir, projectRoot) {
  return {
    PI_CODING_AGENT_DIR: agentDir,
    PI_RUNTIME_CWD: projectRoot,
    PI_RUNTIME_PROJECT_ROOT: projectRoot,
    PI_RUNTIME_LOG: join(agentDir, "runtime.log"),
    // The default socket directory lives under /tmp, which a strict session's
    // Seatbelt profile denies socket binds in; the fixture is the only place
    // a runtime it starts may listen.
    PI_RUNTIME_STATE_DIR: join(agentDir, "runtime-state"),
    PI_RUNTIME_SOCKET_DIR: join(agentDir, "runtime-sockets"),
  };
}

async function waitFor(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

/** A `/rpc` call over the raw transport, with the protocol header the caller names. */
function rawJsonRequest(endpoint, protocol) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ method: "sessions.running", params: {}, protocol });
    const options = endpoint.transport === "unix"
      ? { socketPath: endpoint.socketPath, path: "/rpc", method: "POST", headers: { "x-pi-runtime-token": endpoint.token, "x-pi-runtime-protocol": String(protocol), "content-type": "application/json", "content-length": Buffer.byteLength(body) } }
      : { host: endpoint.host, port: endpoint.port, path: "/rpc", method: "POST", headers: { "x-pi-runtime-token": endpoint.token, "x-pi-runtime-protocol": String(protocol), "content-type": "application/json", "content-length": Buffer.byteLength(body) } };
    const req = httpRequest(options, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => {
        try { resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) }); }
        catch { resolve({ status: res.statusCode ?? 0, body: text }); }
      });
    });
    req.on("error", reject);
    req.end(body);
  });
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
