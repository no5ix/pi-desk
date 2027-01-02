import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const source = readFileSync(new URL("./lan-server.mjs", import.meta.url), "utf8");
const gatewaySource = readFileSync(new URL("../runtime/gateway.ts", import.meta.url), "utf8");

test("LAN entry point uses the shared persistent gateway supervisor", () => {
  assert.equal(pkg.scripts["dev:lan"], "node scripts/lan-server.mjs dev");
  assert.equal(pkg.scripts["start:lan"], "node scripts/lan-server.mjs start");
  assert.match(source, /HOSTNAME = "0\.0\.0\.0"/);
  assert.match(source, /startRemoteGateway\(/);
  assert.match(source, /host: HOSTNAME/);
  assert.match(source, /authorize: \(\) => true/);
  assert.match(source, /ensureRuntime\(\{ cwd: root, ensureGateway: false \}\)/);
  assert.match(source, /nextPort: Number\(nextPort\)/);
  assert.match(source, /nextArgs,/);
  assert.match(source, /stripHostArguments/);
  assert.match(source, /trackDevServerChild\(root, child/);
  assert.match(source, /runtimeStatus\(\{ cwd: root \}\)/);
  assert.match(source, /stopOwnedHostGateway\(\{ cwd: root \}\)/);
});

test("LAN public port and private Next port cannot be the same", () => {
  assert.match(source, /Number\\(nextPort\\) === Number\\(publicPort\\)/);
  assert.match(source, /startPort: Number\\(publicPort\\) \\+ 1/);
  assert.match(source, /host: "127\.0\.0\.1"/);
  assert.match(source, /host: HOSTNAME/);
});

test("LAN gateway delegates page authentication to Next but protects control endpoints", () => {
  assert.match(source, /checkNetworkExposure\(HOSTNAME\)/);
  assert.match(source, /authorize: \(\) => true/);
  assert.match(gatewaySource, /isLoopbackPeer\(request\)/);
  assert.match(gatewaySource, /Gateway status is available only to local clients/);
  assert.match(gatewaySource, /Stopping Next\.js is available only to local clients/);
  assert.match(gatewaySource, /Gateway shutdown requires an authenticated local request/);
});

test("LAN launcher refuses to listen beyond loopback without a password", () => {
  const env = { ...process.env };
  delete env.PI_WEB_PASSWORD;
  delete env.PI_WEB_ALLOW_UNAUTHENTICATED;
  const result = spawnSync(process.execPath, ["scripts/lan-server.mjs", "start"], { env, encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Refusing to listen/);
});

test("the launcher rejects an unknown mode", () => {
  const result = spawnSync(process.execPath, ["scripts/lan-server.mjs", "bogus"], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Usage/);
});
