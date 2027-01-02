// The port the server actually starts on, measured end to end: a real `npm run dev` /
// `npm start` in a throwaway checkout whose `node_modules/next` is a stand-in that prints
// the argv it was given.
//
// Two promises:
//   1. The port spelling reaches Next exactly once. `npm run dev -p 30166`,
//      `npm run dev -port 30166`, `npm start -p 30166` - npm rewrites all of these
//      (the flag becomes a bare positional), so the launcher consumes the spellings and
//      passes `-p <port>` itself. A number left in the forwarded arguments would be Next's
//      project directory, and a second `-p` would win over the first.
//   2. Nothing named means the first free port from 30141, and a launcher's own problem is
//      one line that says the cause and the fix. A fresh worktree (no `npm ci` yet) used to
//      die on `Error: Cannot find module '…/node_modules/next/dist/bin/next'`, which named
//      neither.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { Server } from "node:net";
import path from "node:path";
import test from "node:test";
import { launcherImportClosure } from "./lib/launcher-import-closure.mjs";

const require = createRequire(import.meta.url);
const { DEFAULT_PORT } = require("../bin/worktree-port.js");
const repoRoot = new URL("../", import.meta.url);

const LAUNCHER_FILES = [
  "bin/pi-web-node-args.js",
  "bin/process-lifecycle.js",
  "bin/server-flags.js",
  "bin/worktree-port.js",
  "bin/next-launch.js",
  "bin/parent-death-watch.js",
  "bin/keep-alive.js",
  "bin/network-exposure-warning.js",
  // The launchers import the runtime supervisor at module scope, so the fixture must carry it and
  // the one library it reads (npm's install receipt). Leave them out and every launcher test dies in
  // Node's ESM resolver - `Cannot find module …/bin/runtime.mjs` - which is exactly the loader stack
  // the "no installed dependencies" test exists to catch, arriving for the wrong reason.
  "bin/runtime.mjs",
  "bin/runtime-log.js",
  // The runtime supervisor's sandbox import closure, walked by relative import:
  // leave one out and the fixture dies in the loader for the wrong reason.
  "lib/sandbox/launch.mjs",
  "lib/sandbox/core.mjs",
  "lib/sandbox/seatbelt.mjs",
  "lib/sandbox/child-launch-client.mjs",
  "lib/sandbox/session-executor-registry.mjs",
  "lib/sandbox/session-protocol.mjs",
  // Every launcher requires the Next-log helper at module scope (bin/server-log.js): the
  // child's stdio plan, the tee, the rotation. Same rule as bin/runtime.mjs above - leave it
  // out and every launcher test dies in the loader for the wrong reason.
  "bin/server-log.js",
  // dev-server.mjs and lan-server.mjs import the Tailscale hostname helper at module scope.
  "bin/tailscale-dev-origin.mjs",
  "lib/runtime-install-stamp.mjs",
  "lib/runtime-memory-settings.mjs",
  "scripts/dev-server.mjs",
  "scripts/start-server.mjs",
  "scripts/lan-server.mjs",
  "runtime/gateway.ts",
  "runtime/socket-guard.ts",
  "runtime/server-idle-policy.mjs",
];

/** Next's CLI stand-in: it reports the argv it received and exits. */
const FAKE_NEXT = `
const args = process.argv.slice(2);
process.stdout.write("NEXT_ARGV=" + JSON.stringify(args) + "\\n");
if (process.env.PI_TEST_NEXT_LISTEN === "1") {
  const { createServer } = await import("node:http");
  const port = Number(args[args.indexOf("-p") + 1]);
  const host = args[args.indexOf("-H") + 1];
  const server = createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("PI_DESK_INTEGRATION_MARKER");
  });
  server.listen(port, host, () => process.stdout.write("PI_TEST_NEXT_READY=" + host + ":" + port + "\\n"));
  process.on("SIGTERM", () => server.close(() => process.exit(0)));
} else {
  process.stdout.write("✓ Ready in 0.1s\\n");
}
`;

async function makeCheckout({ withNext = true } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-port-launch-"));
  for (const file of await launcherImportClosure(repoRoot, LAUNCHER_FILES)) {
    const target = path.join(dir, file);
    await mkdir(path.dirname(target), { recursive: true });
    await cp(new URL(file, repoRoot), target);
  }
  await writeFile(path.join(dir, "package.json"), JSON.stringify({
    name: "port-launch",
    version: "1.0.0",
    scripts: { dev: "node scripts/dev-server.mjs", start: "node scripts/start-server.mjs" },
  }));
  if (withNext) {
    await mkdir(path.join(dir, "node_modules/next/dist/bin"), { recursive: true });
    await writeFile(path.join(dir, "node_modules/next/package.json"), JSON.stringify({ name: "next", version: "0.0.0" }));
    await writeFile(path.join(dir, "node_modules/next/dist/bin/next.js"), FAKE_NEXT);
  }
  return dir;
}

function npm(dir, script, spelling) {
  const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.toLowerCase().startsWith("npm_config_")) delete env[key];
  }
  delete env.PI_WEB_PORT;
  delete env.PORT;
  // The launcher tees `next`'s stdout/stderr to a disk log (bin/server-log.js). Point it inside the
  // fixture: the test's stdout keeps every byte (that is what nextArgv reads), the file lands
  // where the fixture cleans it, and nothing is written to the developer's real state directory.
  env.PI_WEB_NEXT_LOG = path.join(dir, "next-server.log");
  return spawnSync(npmBin, ["run", script, ...(spelling.length ? spelling : [])], {
    cwd: dir,
    encoding: "utf8",
    timeout: 30_000,
    env,
    shell: process.platform === "win32",
  });
}

function nextArgv(result) {
  // The launcher prefixes Next's lines with a timestamp and an [INFO] tag, so
  // NEXT_ARGV= no longer opens its line.
  const line = result.stdout.split("\n").find((text) => text.includes("NEXT_ARGV="));
  return line ? JSON.parse(line.slice(line.indexOf("NEXT_ARGV=") + "NEXT_ARGV=".length)) : undefined;
}

function portFlags(argv) {
  return argv.reduce((count, arg) => (arg === "-p" || arg === "--port" ? count + 1 : count), 0);
}

async function occupy(port) {
  const server = new Server();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return server;
}


function waitForOutput(child, pattern, timeoutMs = 20_000) {
  if (!child.__piOutputBuffer) {
    child.__piOutputBuffer = "";
    child.stdout.on("data", (chunk) => {
      child.__piOutputBuffer += String(chunk);
      child.emit("pi-output");
    });
  }
  const output = () => child.__piOutputBuffer;
  return new Promise((resolve, reject) => {
    const check = () => {
      if (pattern.test(output())) {
        clearTimeout(timer);
        child.off("pi-output", check);
        child.off("exit", onExit);
        resolve(output());
      }
    };
    const onExit = (code, signal) => {
      clearTimeout(timer);
      child.off("pi-output", check);
      reject(new Error("launcher exited before readiness: " + code + "/" + signal + "\\n" + output()));
    };
    const timer = setTimeout(() => {
      child.off("pi-output", check);
      child.off("exit", onExit);
      reject(new Error("timed out waiting for " + pattern + ":\\n" + output()));
    }, timeoutMs);
    child.on("pi-output", check);
    child.once("exit", onExit);
    check();
  });
}

function getHttp(port) {
  return new Promise((resolve, reject) => {
    const request = require("node:http").get({ host: "127.0.0.1", port, timeout: 1500 }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
    });
    request.once("timeout", () => request.destroy(new Error("HTTP probe timed out")));
    request.once("error", reject);
  });
}

async function listenHttpSentinel(port, body) {
  const server = new Server();
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
  server.on("connection", (socket) => socket.once("data", () => {
    socket.end("HTTP/1.1 200 OK\r\nContent-Length: " + Buffer.byteLength(body) + "\r\nConnection: close\r\n\r\n" + body);
  }));
  return server;
}

async function stopChild(child) {
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  if (child.exitCode === null && child.signalCode === null) await new Promise((resolve) => child.once("exit", resolve));
}

test("dev:lan keeps its public port alive and proxies to an on-demand loopback Next.js", async (t) => {
  const dir = await makeCheckout();
  t.after(() => rm(dir, { recursive: true, force: true }));
  let first, second;
  try { first = await listenHttpSentinel(30141, "foreign-gateway"); second = await listenHttpSentinel(30142, "foreign-next"); }
  catch (error) {
    if (first) await new Promise((resolve) => first.close(resolve));
    if (second) await new Promise((resolve) => second.close(resolve));
    t.skip("ports 30141 or 30142 are already occupied"); return;
  }
  t.after(async () => { await new Promise((resolve) => first.close(resolve)); await new Promise((resolve) => second.close(resolve)); });
  const env = { ...process.env, PI_WEB_ALLOW_UNAUTHENTICATED: "1", PI_WEB_GATEWAY_PORT: "30143", PI_TEST_NEXT_LISTEN: "1", PI_WEB_DISABLE_TAILSCALE_SERVE: "1", PI_RUNTIME_STATE_DIR: path.join(dir, "runtime-state"), PI_WEB_NEXT_LOG: path.join(dir, "next-server.log") };
  const child = spawn(process.execPath, ["scripts/lan-server.mjs", "dev", "--port", "30168", "--no-runtime"], { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => stopChild(child));
  const started = await waitForOutput(child, /LAN dev supervisor listening on 0\.0\.0\.0:30168/);
  assert.match(started, /private Next\.js port 30143/);
  const app = await getHttp(30168);
  const output = await waitForOutput(child, /PI_TEST_NEXT_READY=127\.0\.0\.1:30143/);
  assert.match(output, /NEXT_ARGV=/);
  assert.equal(app.status, 200);
  assert.equal(app.body, "PI_DESK_INTEGRATION_MARKER");
  assert.equal((await getHttp(30141)).body, "foreign-gateway");
  assert.equal((await getHttp(30142)).body, "foreign-next");
});

test("dev:lan retires this checkout's previous gateway before starting the LAN supervisor", async (t) => {
  const dir = await makeCheckout();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const gateway = createHttpServer((request, response) => {
    const isStatus = request.method === "GET" && request.url === "/__gateway/status";
    const isShutdown = request.method === "POST" && request.url === "/__gateway/shutdown";
    const token = request.headers["x-pi-gateway-shutdown-token"];
    const allowed = isStatus || (isShutdown && token === "lan-integration-token");
    const body = isStatus ? JSON.stringify({ gateway: "running", cwd: dir }) : JSON.stringify({ stopping: allowed && isShutdown });
    response.writeHead(allowed ? 200 : 403, { "content-type": "application/json", "content-length": Buffer.byteLength(body), connection: "close" });
    response.end(body);
    if (isShutdown && token === "lan-integration-token") response.once("finish", () => gateway.close());
  });
  await new Promise((resolve, reject) => { gateway.once("error", reject); gateway.listen(30143, "127.0.0.1", resolve); });
  t.after(async () => { if (gateway.listening) await new Promise((resolve) => gateway.close(resolve)); });
  const env = { ...process.env, PI_WEB_ALLOW_UNAUTHENTICATED: "1", PI_WEB_GATEWAY_PORT: "30143", PI_WEB_GATEWAY_SHUTDOWN_TOKEN: "lan-integration-token", PI_TEST_NEXT_LISTEN: "1", PI_WEB_DISABLE_TAILSCALE_SERVE: "1", PI_RUNTIME_STATE_DIR: path.join(dir, "runtime-state"), PI_WEB_NEXT_LOG: path.join(dir, "next-server.log") };
  const child = spawn(process.execPath, ["scripts/lan-server.mjs", "dev", "--port", "30168", "--no-runtime"], { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => stopChild(child));
  const started = await waitForOutput(child, /LAN dev supervisor listening on 0\.0\.0\.0:30168/);
  assert.match(started, /stopped this checkout's previous gateway on port 30143/);
  const app = await getHttp(30168);
  const output = await waitForOutput(child, /PI_TEST_NEXT_READY=127\.0\.0\.1:30142/);
  assert.match(output, /NEXT_ARGV=/);
  assert.equal(app.body, "PI_DESK_INTEGRATION_MARKER");
  assert.equal(gateway.listening, false, "the previous owned gateway was stopped");
});
test("npm run dev -p / -port / --port reaches next as one -p", async (t) => {
  const dir = await makeCheckout();
  t.after(() => rm(dir, { recursive: true, force: true }));

  for (const spelling of [["-p", "30166"], ["-port", "30166"], ["--port", "30166"], ["--port=30166"], ["--", "-p", "30166"]]) {
    const result = npm(dir, "dev", spelling);
    const label = `npm run dev ${spelling.join(" ")}`;
    assert.equal(result.status, 0, `${label}: ${result.stderr}`);
    const argv = nextArgv(result);
    assert.ok(argv, `${label} printed no NEXT_ARGV: ${result.stdout}${result.stderr}`);
    assert.equal(argv[0], "dev", label);
    assert.equal(portFlags(argv), 1, `${label} -> ${JSON.stringify(argv)}`);
    assert.equal(argv[argv.indexOf("-p") + 1], "30166", `${label} -> ${JSON.stringify(argv)}`);
    assert.deepEqual(argv.filter((arg) => /^\d+$/.test(arg) && arg !== "30166"), [],
      `${label} leaves a bare number for next to read as a project directory`);
    assert.match(result.stdout, /dev server port: 30166 · as requested/);
    assert.match(result.stdout, /Next log: .*next-server\.log/, `${label}: the banner names the file it writes`);
  }
  // The tee's other half, end to end: the bytes the launcher printed for Next are in the file
  // the launcher named on its own banner. bin/server-log.js.
  const logged = await readFile(path.join(dir, "next-server.log"), "utf8");
  assert.match(logged, /NEXT_ARGV=/, "the disk log carries the server's own lines");
});

test("npm start -p / -port reaches the production server with the keep-alive window", async (t) => {
  const dir = await makeCheckout();
  t.after(() => rm(dir, { recursive: true, force: true }));

  for (const spelling of [["-p", "30167"], ["-port", "30167"]]) {
    const result = npm(dir, "start", spelling);
    const label = `npm start ${spelling.join(" ")}`;
    assert.equal(result.status, 0, `${label}: ${result.stderr}`);
    const argv = nextArgv(result);
    assert.ok(argv, `${label} printed no NEXT_ARGV: ${result.stdout}${result.stderr}`);
    assert.equal(argv[0], "start", label);
    assert.equal(argv[argv.indexOf("-p") + 1], "30167", `${label} -> ${JSON.stringify(argv)}`);
    assert.ok(argv.includes("--keepAliveTimeout"), `${label} drops the keep-alive window`);
  }
});

test("npm run dev with no port takes the first free port from 30141", async (t) => {
  const dir = await makeCheckout();
  t.after(() => rm(dir, { recursive: true, force: true }));

  const result = npm(dir, "dev", []);
  assert.equal(result.status, 0, result.stderr);
  const argv = nextArgv(result);
  const port = Number(argv[argv.indexOf("-p") + 1]);
  assert.ok(port >= DEFAULT_PORT, `${port} is below the ${DEFAULT_PORT} floor`);
  assert.match(result.stdout, new RegExp(`dev server port: ${port} · first free port from ${DEFAULT_PORT}`));
});

test("an occupied 30141 moves the next checkout up, not to a failure", async (t) => {
  let taken;
  try {
    taken = await occupy(DEFAULT_PORT);
  } catch (error) {
    if (error.code === "EADDRINUSE") {
      t.skip(`port ${DEFAULT_PORT} is held by another process on this machine`);
      return;
    }
    throw error;
  }
  const dir = await makeCheckout();
  t.after(async () => {
    await new Promise((resolve) => taken.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });

  const result = npm(dir, "dev", []);
  assert.equal(result.status, 0, result.stderr);
  const argv = nextArgv(result);
  const port = Number(argv[argv.indexOf("-p") + 1]);
  assert.ok(port > DEFAULT_PORT, `the default was taken, next got ${port}`);
});

test("an occupied requested port fails with the fix, not a stack", async (t) => {
  const dir = await makeCheckout();
  const taken = await occupy(0);
  const occupied = String(taken.address().port);
  t.after(async () => {
    await new Promise((resolve) => taken.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });

  const result = npm(dir, "dev", ["-p", occupied]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, new RegExp(`Port ${occupied} is already in use`));
  assert.match(result.stderr, /first free port from 30141/);
  assert.equal(result.stderr.includes("Cannot find module"), false);
});

test("LAN dev and start preserve the public port while Next runs privately on loopback", async (t) => {
  const dir = await makeCheckout();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = {
    ...process.env,
    PI_WEB_ALLOW_UNAUTHENTICATED: "1",
    PI_TEST_NEXT_LISTEN: "1",
    PI_WEB_DISABLE_TAILSCALE_SERVE: "1",
    PI_RUNTIME_STATE_DIR: path.join(dir, "runtime-state"),
    PI_WEB_NEXT_LOG: path.join(dir, "next-server.log"),
  };

  for (const [mode, publicPort] of [["dev", "30169"], ["start", "30170"]]) {
    const child = spawn(process.execPath, ["scripts/lan-server.mjs", mode, "-p", publicPort, "--no-runtime"], {
      cwd: dir, env, stdio: ["ignore", "pipe", "pipe"],
    });
    t.after(() => stopChild(child));
    await waitForOutput(child, new RegExp(`LAN ${mode} supervisor listening on 0\\.0\\.0\\.0:${publicPort}`));
    const app = await getHttp(Number(publicPort));
    const output = await waitForOutput(child, /NEXT_ARGV=/);
    const argv = nextArgv({ stdout: output });
    assert.ok(argv, `LAN ${mode} printed no NEXT_ARGV: ${output}`);
    assert.equal(argv[0], mode);
    assert.equal(portFlags(argv), 1, JSON.stringify(argv));
    assert.notEqual(argv[argv.indexOf("-p") + 1], publicPort, "Next must use its private port, not the public listener port");
    assert.equal(argv.includes("--no-runtime"), false, "LAN-only flags are not forwarded to Next");
    assert.equal(app.body, "PI_DESK_INTEGRATION_MARKER");
    if (mode === "start") assert.ok(argv.includes("--keepAliveTimeout"), `lan start drops the keep-alive window: ${JSON.stringify(argv)}`);
    await stopChild(child);
  }
});

test("LAN mode keeps the default Tailscale-facing port while Next runs on a private port", async (t) => {
  const dir = await makeCheckout();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = {
    ...process.env,
    PI_WEB_ALLOW_UNAUTHENTICATED: "1",
    PI_WEB_GATEWAY_PORT: "30141",
    PI_TEST_NEXT_LISTEN: "1",
    PI_WEB_DISABLE_TAILSCALE_SERVE: "1",
    PI_RUNTIME_STATE_DIR: path.join(dir, "runtime-state"),
  };
  for (const key of Object.keys(env)) {
    if (key.toLowerCase().startsWith("npm_config_")) delete env[key];
  }
  delete env.PI_WEB_PORT;
  delete env.PORT;
  const child = spawn(process.execPath, ["scripts/lan-server.mjs", "dev", "--no-runtime"], {
    cwd: dir, stdio: ["ignore", "pipe", "pipe"], env,
  });
  t.after(() => stopChild(child));
  const started = await waitForOutput(child, /LAN dev supervisor listening on 0\.0\.0\.0:30141/);
  assert.match(started, /private Next\.js port 30142/);
  const app = await getHttp(30141);
  const output = await waitForOutput(child, /PI_TEST_NEXT_READY=127\.0\.0\.1:30142/);
  const argv = nextArgv({ stdout: output });
  assert.ok(argv, `LAN dev printed no NEXT_ARGV: ${output}`);
  assert.equal(argv[argv.indexOf("-p") + 1], "30142", "Next listens privately; Tailscale Serve still targets public port 30141");
  assert.equal(app.body, "PI_DESK_INTEGRATION_MARKER");
});

test("a checkout with no installed dependencies says npm ci, not Cannot find module", async (t) => {
  const dir = await makeCheckout({ withNext: false });
  t.after(() => rm(dir, { recursive: true, force: true }));

  for (const script of ["dev", "start"]) {
    const result = npm(dir, script, ["-p", "30168"]);
    assert.equal(result.status, 1, `npm run ${script} succeeded without next`);
    assert.match(result.stderr, /Next\.js CLI is not installed/);
    assert.match(result.stderr, /npm ci/);
    assert.equal(result.stderr.includes("Cannot find module"), false, `npm run ${script} printed a loader stack`);
  }
});
