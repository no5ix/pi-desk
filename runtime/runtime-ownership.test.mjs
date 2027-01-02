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
import { createServer, connect } from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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
import { readInstallStamp } from "../lib/runtime-install-stamp.mjs";
import { ensureRuntime, runtimeLaunchLine, runtimeLogPath, RUNTIME_START_ARGS as START_ARGS, stopOwnedHostGateway, stopRuntime as supervisorStop } from "../bin/runtime.mjs";
import { RUNTIME_PROTOCOL_VERSION } from "../lib/runtime-protocol.ts";
import { closeRuntimeClient, connectRuntime, getRuntimeStatus, requestRuntime } from "../lib/runtime-client.ts";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

// The argv is the production one (`RUNTIME_START_ARGS`), so this test boots the runtime exactly
// the way the supervisor and every launcher do - flag for flag. A local copy of the list drifts.

function runtimeEnv(agentDir, projectRoot) {
  return {
    PI_CODING_AGENT_DIR: agentDir,
    PI_RUNTIME_CWD: projectRoot,
    PI_RUNTIME_PROJECT_ROOT: projectRoot,
    PI_RUNTIME_LOG: join(agentDir, "runtime.log"),
    // The default state directory lives under /tmp, which a strict session's
    // Seatbelt profile denies socket binds in. The test's own fixture is the
    // only place a runtime it starts may listen.
    PI_RUNTIME_STATE_DIR: join(agentDir, "runtime-state"),
    PI_RUNTIME_SOCKET_DIR: join(agentDir, "runtime-sockets"),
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
    // A long socket path makes the runtime answer on TCP; the record must carry
    // the address it actually listens on, or it fails endpoint validation.
    host: live.endpoint.host,
    port: live.endpoint.port,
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

// ---------------------------------------------------------------------------
// The install tree under a live runtime (`npm ci` in a checkout that is in use)
//
// `/health` is answered from memory, so a runtime whose `node_modules` was replaced answers `ok`
// while a lazy `import()` of a moved path would fail. The first answer this repo gave was to stop
// such a runtime, and the user's `npm ci` habit showed what that costs: a daemon serving six agents
// died over a rewrite that changed nothing (`receipt … 434098 bytes` at every boot, a new inode each
// time), and `--keep-runtime` became a flag that could not work.
//
// The rule these tests pin is the opposite: **an install never stops the runtime.** It reports what
// moved, in the runtime's own words, and keeps serving the tree it booted from - reads *and* writes -
// until the user stops it. `npm ci` from an unchanged lockfile is not even news.
// ---------------------------------------------------------------------------

/** A checkout the runtime can boot in, with npm's install receipt in place. */
function checkoutRoot() {
  const dir = mkdtempSync(join(tmpdir(), "pi-own-checkout-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "pi-web", version: "0.15.0" }));
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  writeFileSync(join(dir, "node_modules/.package-lock.json"), "{\"lockfileVersion\":3}");
  return dir;
}

/** The shape of `npm ci`: the receipt is replaced, and npm gives the new file a new inode. */
function reinstallReceipt(dir, content = "{\"lockfileVersion\":3,\"packages\":{\"next\":{}}}") {
  const temp = join(dir, "receipt.json");
  writeFileSync(temp, content);
  renameSync(temp, join(dir, "node_modules/.package-lock.json"));
  return readInstallStamp(dir);
}

async function healthOf(endpoint) {
  const response = await rawRequest(endpoint, "/health", {});
  let body = null;
  try { body = JSON.parse(response.body); } catch { /* not JSON; the assertions below say so */ }
  return { status: response.status, body };
}

/**
 * The runtime's `/info` over the socket, with the record's token. It carries the same install
 * fields as `/health`, and answering it with a token is the proof that the runtime is being served,
 * not just reporting.
 */
async function infoOf(endpoint) {
  const response = await rawRequest(endpoint, "/info", {
    "x-pi-runtime-token": endpoint.token,
    "x-pi-protocol": String(RUNTIME_PROTOCOL_VERSION),
  });
  let body = null;
  try { body = JSON.parse(response.body); } catch { /* the assertion below names it */ }
  return { status: response.status, body };
}

test("a moved install tree is reported and the runtime keeps running: the daemon rule", async () => {
  // The runtime is the user's daemon. The tree moved under it, so `/health` and `/status` say so and
  // name the user's own command; the process, its record and its socket are untouched, and the only
  // thing that ends it in this test is the user's stop at the end.
  const projectRoot = checkoutRoot();
  const agentDir = mkdtempSync(join(tmpdir(), "pi-own-agent-drift-"));
  const env = { ...runtimeEnv(agentDir, projectRoot), PI_RUNTIME_INSTALL_GUARD_MS: "120", PI_RUNTIME_INSTALL_GUARD_CONFIRMATIONS: "2" };
  const live = await startRuntime(env);
  try {
    const booted = await healthOf(live.endpoint);
    assert.equal(booted.status, 200);
    assert.ok(booted.body?.installStamp, "the runtime says what it booted from");
    assert.equal(booted.body.installStamp.ino, readInstallStamp(projectRoot).ino);
    assert.equal(booted.body.installDrift, undefined);

    reinstallReceipt(projectRoot);

    let drift = null;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && !drift) {
      drift = (await healthOf(live.endpoint).catch(() => null))?.body?.installDrift ?? null;
      if (!drift) await new Promise((resolve) => setTimeout(resolve, 150));
    }
    assert.ok(drift, "the drift is named on /health, so a page can say what is happening");
    assert.match(drift, /npm rewrote node_modules\/\.package-lock\.json/);
    assert.match(drift, /npm run dev:stop/, "and the sentence tells the user how to move the daemon, which is the only way it moves");

    // The process is still here, serving, long past the confirmations the old rule stopped on.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    assert.equal(live.child.exitCode, null, `the install did not stop the runtime (logs:\n${live.logs.join("")})`);
    const record = readRuntimeEndpoint(live.key, env);
    assert.ok(record, "its endpoint record survives: the address is not taken away from a live listener");
    assert.equal(record.runtimeId, live.endpoint.runtimeId, "the same runtime the clients are connected to");
    const status = await infoOf(live.endpoint);
    assert.equal(status.status, 200, "it answers a real authenticated call");
    assert.equal(status.body.installDrift, drift, "and the report is on the call the debug panel reads");
    assert.match(readFileSync(env.PI_RUNTIME_LOG, "utf8"), /install drift confirmed /);

    // And only the user ends it.
    const stopped = await supervisorStop({ cwd: projectRoot, env, reason: "the user's stop" });
    assert.equal(stopped.stopped, true);
    const gone = Date.now() + 20_000;
    while (live.child.exitCode === null && Date.now() < gone) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(live.child.exitCode, 0, `the user's stop ended it through its own stop path (code ${String(live.child.exitCode)})`);
    assert.equal(readRuntimeEndpoint(live.key, env), null, "and it removed its own record");
  } finally {
    await stopRuntime(live.child);
    for (const dir of [projectRoot, agentDir]) rmSync(dir, { recursive: true, force: true });
  }
});

test("an install that rewrote the same content is not news, and is not a reason to restart anything", async () => {
  // The case the user lives in: `npm ci` from an unchanged `package-lock.json`. npm moves the
  // receipt's inode and writes the same bytes, so the installed set - and every path a lazy import
  // resolves to - is unchanged. The guard re-baselines and says so in the log; `/health` stays clean.
  const projectRoot = checkoutRoot();
  const agentDir = mkdtempSync(join(tmpdir(), "pi-own-agent-identical-"));
  const env = { ...runtimeEnv(agentDir, projectRoot), PI_RUNTIME_INSTALL_GUARD_MS: "120", PI_RUNTIME_INSTALL_GUARD_CONFIRMATIONS: "2" };
  const live = await startRuntime(env);
  try {
    const booted = readInstallStamp(projectRoot);
    reinstallReceipt(projectRoot, booted.present ? "{\"lockfileVersion\":3}" : "{}");
    const after = readInstallStamp(projectRoot);
    assert.notEqual(after.ino, booted.ino, "npm's rewrite really did move the inode");
    assert.equal(after.hash, booted.hash, "and the content is the same");

    await new Promise((resolve) => setTimeout(resolve, 1_200));
    const health = await healthOf(live.endpoint);
    assert.equal(health.status, 200);
    assert.equal(health.body.installDrift, undefined, "an identical rewrite is not drift");
    assert.equal(live.child.exitCode, null, "and it is no reason to stop the daemon");
    assert.match(readFileSync(env.PI_RUNTIME_LOG, "utf8"), /install tree rewritten with identical content: staying/);
  } finally {
    await stopRuntime(live.child);
    for (const dir of [projectRoot, agentDir]) rmSync(dir, { recursive: true, force: true });
  }
});

test("ensureGateway controls only the gateway and never stops the adopted Pi SDK runtime", async () => {
  const projectRoot = checkoutRoot();
  const agentDir = mkdtempSync(join(tmpdir(), "pi-own-agent-gateway-option-"));
  const probe = createServer();
  await new Promise((resolve, reject) => { probe.once("error", reject); probe.listen(0, "127.0.0.1", resolve); });
  const gatewayPort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const env = { ...runtimeEnv(agentDir, projectRoot), PI_WEB_GATEWAY_PORT: String(gatewayPort), PI_WEB_DISABLE_TAILSCALE_SERVE: "1" };
  const before = await startRuntime(env);
  const isOpen = () => new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port: gatewayPort });
    socket.setTimeout(300);
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("error", () => resolve(false));
    socket.once("timeout", () => { socket.destroy(); resolve(false); });
  });
  try {
    const skipped = await ensureRuntime({ cwd: projectRoot, env, ensureGateway: false });
    assert.equal(skipped.record.pid, before.endpoint.pid, "the existing runtime is adopted");
    assert.equal(await isOpen(), false, "ensureGateway:false does not create a gateway");
    assert.equal(before.child.exitCode, null, "skipping the gateway leaves the runtime alive");
    const defaulted = await ensureRuntime({ cwd: projectRoot, env });
    assert.equal(defaulted.record.pid, before.endpoint.pid, "the default path still adopts the same runtime");
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && !(await isOpen())) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(await isOpen(), true, "the default ensureRuntime behavior starts the gateway");
    const stopped = await stopOwnedHostGateway({ cwd: projectRoot, env });
    assert.equal(stopped.stopped, true, "the owned gateway is stopped through its authenticated lifecycle route");
    assert.equal(before.child.exitCode, null, "stopping the gateway does not stop the Pi SDK runtime");
    assert.equal((await healthOf(before.endpoint)).status, 200, "the runtime still answers health after gateway shutdown");
  } finally {
    if (await isOpen()) await stopOwnedHostGateway({ cwd: projectRoot, env }).catch(() => {});
    await stopRuntime(before.child);
    for (const dir of [projectRoot, agentDir]) rmSync(dir, { recursive: true, force: true });
  }
});

test("the supervisor adopts a runtime whose tree moved, and says so - it never replaces a live runtime", async () => {
  // The user's scenario, end to end: `npm ci` while the server ran, then a web restart. The runtime
  // is adopted - it owns the agent sessions - and the launcher's line reports the tree moved under
  // it. Nothing here spawns a second runtime, stops the first, or takes its address.
  const projectRoot = checkoutRoot();
  const agentDir = mkdtempSync(join(tmpdir(), "pi-own-agent-adopt-"));
  // A guard that will not fire on its own: this test proves the *supervisor* reads the tree.
  const env = { ...runtimeEnv(agentDir, projectRoot), PI_RUNTIME_INSTALL_GUARD_MS: "600000", PI_RUNTIME_INSTALL_GUARD_CONFIRMATIONS: "2" };
  const before = await startRuntime(env);
  try {
    reinstallReceipt(projectRoot);

    const health = await healthOf(before.endpoint);
    assert.equal(health.status, 200, "the runtime with the moved tree answers /health: it is the user's daemon, not a corpse");
    assert.equal(health.body.installDrift, undefined, "with its guard asleep nothing marked it: the supervisor has to read the tree");

    const adopted = await ensureRuntime({ cwd: projectRoot, env, timeoutMs: 90_000 });
    assert.equal(adopted.adopted, true, "the live runtime is adopted");
    assert.equal(adopted.started, false, "no second runtime is started for one checkout");
    assert.equal(adopted.record.pid, before.endpoint.pid, "the same process the clients are connected to");
    assert.equal(adopted.record.runtimeId, before.endpoint.runtimeId, "the same runtime: a reconnect lands where it was");
    assert.ok(adopted.installDrift, "and the report says the tree moved: the supervisor does not stay quiet about it");
    assert.match(adopted.installDrift, /npm rewrote node_modules\/\.package-lock\.json/);

    // The launcher's line is where the user reads it.
    const line = runtimeLaunchLine(adopted, { cwd: projectRoot });
    assert.match(line, /adopted the runtime already running for this checkout/);
    assert.match(line, /an install changed this checkout's tree under the running runtime/);
    assert.match(line, /npm run runtime:stop/, "and it names the command that moves the daemon");
    assert.match(readFileSync(runtimeLogPath(projectRoot, env), "utf8"), /runtime adopted with a moved install tree/);

    // A restart of the web process keeps working against the same record.
    const info = await rawRequest(adopted.record, "/info", { "x-pi-runtime-token": adopted.record.token, "x-pi-protocol": String(RUNTIME_PROTOCOL_VERSION) });
    assert.equal(info.status, 200, "the record's token opens the runtime");
    assert.equal(JSON.parse(info.body).runtimeId, adopted.record.runtimeId);

    const stopped = await supervisorStop({ cwd: projectRoot, env, reason: "test cleanup" });
    assert.equal(stopped.stopped, true, "the user's stop is the thing that ends it");
  } finally {
    await stopRuntime(before.child);
    for (const dir of [projectRoot, agentDir]) rmSync(dir, { recursive: true, force: true });
  }
});
