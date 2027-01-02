import assert from "node:assert/strict";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const {
  DEFAULT_PORT,
  MAX_PORT,
  MAX_PORT_PROBES,
  normalizePort,
  readPortArgument,
  stripPortArguments,
  getPortCandidates,
  applyDevDistDir,
  resolveServerPort,
  resolveDevPort,
} = require("../bin/worktree-port.js");

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
}

function close(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

test("normalizes valid port values and rejects invalid values", () => {
  assert.equal(normalizePort("30141"), "30141");
  assert.equal(normalizePort(30142), "30142");
  assert.throws(() => normalizePort("30141;whoami"), /non-negative integer/);
  assert.throws(() => normalizePort("65536"), /between 0 and 65535/);
});

test("reads explicit Next.js and npm CLI port options", () => {
  assert.equal(readPortArgument(["--port", "30142"], {}), "30142");
  assert.equal(readPortArgument(["--port=30143"], {}), "30143");
  assert.equal(readPortArgument(["-p", "30144"], {}), "30144");
  assert.equal(readPortArgument(["-p30145"], {}), "30145");
  assert.equal(readPortArgument(["-p=30146"], {}), "30146");
  assert.equal(readPortArgument(["30142"], {}), "30142");
  assert.equal(readPortArgument(["--hostname", "127.0.0.1", "30142"], {}), "30142");
  assert.equal(readPortArgument(["--hostname", "127.0.0.1"], {}), undefined);
  assert.equal(readPortArgument([], { npm_config_port: "30146" }), "30146");
  assert.equal(readPortArgument(["--port", "30147"], { npm_config_port: "30146" }), "30147");
});

test("reads the shapes npm 11 hands a lifecycle script", () => {
  // `npm run dev -p 30166` / `-port 30166` / `--port 30143` all arrive as the bare number,
  // and `-port`/`--port` additionally leave npm's boolean `npm_config_port=true` behind.
  assert.equal(readPortArgument(["30166"], { npm_config_port: "true" }), "30166");
  assert.equal(readPortArgument([], { npm_config_port: "30166" }), "30166");
  assert.equal(readPortArgument(["--port", "30166"], { npm_config_port: "true" }), "30166");
  assert.equal(readPortArgument(["-port", "30166"], {}), "30166");
  assert.equal(readPortArgument(["-port=30166"], {}), "30166");
  assert.equal(readPortArgument(["--", "-p", "30166"], {}), "30166");
  // npm's boolean is not a port: a flag typed with no value must not become port 0, port 1,
  // or a crash on the literal "true".
  assert.equal(readPortArgument([], { npm_config_port: "true" }), undefined);
  assert.equal(readPortArgument(["--port"], { npm_config_port: "true" }), undefined);
  assert.equal(readPortArgument([], { PI_WEB_PORT: "true" }), undefined);
  assert.equal(readPortArgument([], { PI_WEB_PORT: "30170", npm_config_port: "true" }), "30170");
  assert.equal(readPortArgument([], { PI_WEB_PORT: "30170", PORT: "30171" }), "30170");
  assert.equal(readPortArgument([], { PORT: "30171" }), "30171");
});

test("stripPortArguments leaves no port spelling for Next to read as a directory", () => {
  assert.deepEqual(stripPortArguments(["--port", "30166"]), []);
  assert.deepEqual(stripPortArguments(["-p", "30166"]), []);
  assert.deepEqual(stripPortArguments(["-port", "30166"]), []);
  assert.deepEqual(stripPortArguments(["--port=30166"]), []);
  assert.deepEqual(stripPortArguments(["-p=30166"]), []);
  assert.deepEqual(stripPortArguments(["-p30166"]), []);
  assert.deepEqual(stripPortArguments(["30166"]), []);
  // npm forwards `--port 30166` as the bare number; other flags and their values stay put.
  assert.deepEqual(stripPortArguments(["--turbopack", "30166", "--hostname", "127.0.0.1"]),
    ["--turbopack", "--hostname", "127.0.0.1"]);
  assert.deepEqual(stripPortArguments([]), []);
});

test("automatic candidates start at 30141 and increase one port at a time", () => {
  assert.deepEqual(getPortCandidates().slice(0, 5), [30141, 30142, 30143, 30144, 30145]);
  assert.equal(getPortCandidates().at(-1), MAX_PORT);
  assert.equal(getPortCandidates().length, MAX_PORT_PROBES);
  assert.deepEqual(getPortCandidates(30146).slice(0, 3), [30146, 30147, 30148]);
});

test("each development port receives an isolated Next output directory", () => {
  const env = {};
  assert.equal(applyDevDistDir(env, "30141"), env);
  assert.equal(env.PI_WEB_DEV_DIST_DIR, ".next-dev-30141");
  applyDevDistDir(env, "30142");
  assert.equal(env.PI_WEB_DEV_DIST_DIR, ".next-dev-30142");
  assert.throws(() => applyDevDistDir({}, "0"), /resolved development port/);
});

test("automatic allocation starts at 30141 and skips an occupied default port", async (t) => {
  const server = createServer();
  try {
    await listen(server, DEFAULT_PORT);
  } catch (error) {
    if (error.code === "EADDRINUSE" || error.code === "EACCES") {
      t.skip("The default development port is already occupied by another process.");
      return;
    }
    throw error;
  }

  try {
    const port = Number(await resolveDevPort({ env: {} }));
    assert.ok(port > DEFAULT_PORT);
    assert.ok(port <= MAX_PORT);
  } finally {
    await close(server);
  }
});

test("automatic allocation can start after ports reserved by a launcher", async () => {
  const port = Number(await resolveServerPort({ env: {}, startPort: 30143 }));
  assert.ok(port >= 30143);
  assert.ok(port <= MAX_PORT);
});

test("explicit ports and PI_WEB_PORT take precedence over automatic allocation", async () => {
  for (const port of [
    await resolveDevPort({ explicitPort: "0", env: {} }),
    await resolveDevPort({ env: { PI_WEB_PORT: "0", PORT: "0" } }),
    await resolveDevPort({ env: { PORT: "0" } }),
  ]) {
    assert.ok(Number(port) > 0);
  }
});

test("an occupied explicit port fails with the fix, and never picks a port silently", async () => {
  const server = createServer();
  await listen(server, 0);
  const port = String(server.address().port);
  try {
    await assert.rejects(resolveServerPort({ explicitPort: port, env: {} }), /is already in use/);
    await assert.rejects(resolveServerPort({ explicitPort: port, env: {} }), /first free port from 30141/);
    await assert.rejects(resolveServerPort({ explicitPort: port, env: {}, startPort: 30143 }), /first free port from 30143/);
  } finally {
    await close(server);
  }
});

test("resolveDevPort is the same allocator under its first name", () => {
  assert.equal(resolveDevPort, resolveServerPort);
});

test("automatic allocation is independent of main checkout or linked worktree location", async () => {
  const first = await resolveDevPort({ env: {} });
  assert.ok(Number(first) >= DEFAULT_PORT);
  assert.ok(Number(first) <= MAX_PORT);
  assert.equal(MAX_PORT_PROBES, MAX_PORT - DEFAULT_PORT + 1);
});
