import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const source = readFileSync(new URL("./lan-server.mjs", import.meta.url), "utf8");
const devServerSource = readFileSync(new URL("./dev-server.mjs", import.meta.url), "utf8");
const runtimeSource = readFileSync(new URL("../bin/runtime.mjs", import.meta.url), "utf8");
const gatewaySource = readFileSync(new URL("../runtime/gateway.ts", import.meta.url), "utf8");

test("the LAN scripts start Next through the launcher that marks the server as exposed", () => {
  assert.equal(pkg.scripts["dev:lan"], "node scripts/lan-server.mjs dev");
  assert.equal(pkg.scripts["start:lan"], "node scripts/lan-server.mjs start");
  assert.match(source, /PI_WEB_HOSTNAME: HOSTNAME/);
  assert.match(source, /HOSTNAME = "0\.0\.0\.0"/);
  assert.match(source, /ensureRuntime\(\{ cwd: root, ensureGateway: false \}\)/);
  assert.match(source, /nextArgsFromCli = scriptArgs\.filter\(\(arg\) => arg !== "--no-runtime"\)/);
  assert.match(source, /stripPortArguments\(nextArgsFromCli\)/);
  assert.match(source, /const lanStartPort = gatewayPort/);
  assert.match(source, /Tailscale Serve's stable HTTPS endpoint/);
  assert.match(source, /startPort: lanStartPort/);
  assert.match(source, /stopOwnedHostGateway\(\{ cwd: root \}\)/);
  assert.doesNotMatch(source, /portEnv\.PI_WEB_PORT = "30141"/);
  assert.ok(
    source.indexOf("await stopOwnedHostGateway({ cwd: root })") < source.indexOf("resolveServerPort("),
    "the owned gateway is stopped before the direct LAN port is allocated",
  );
});

test("LAN Next child uses the same owned process-group lifecycle as the normal dev launcher", () => {
  assert.ok(source.includes("spawnOwnedChildProcess"), "LAN launcher uses owned process-group spawning");
  assert.ok(source.includes("getNextNodeArgs"), "LAN launcher uses the shared Next Node arguments");
  assert.ok(source.includes("spawnOwnedChildProcess(process.execPath, getNextNodeArgs(nextBin,"));
  assert.ok(source.includes("wireChildProcessLifecycle(startNext(), process, undefined, console.error, { restart: startNext })"));
  assert.ok(devServerSource.includes("spawnOwnedChildProcess("));
  assert.ok(devServerSource.includes("getNextNodeArgs(nextBin, nextArgs)"));
});
test("ensureGateway false skips gateway startup without taking gateway lifecycle ownership", () => {
  const start = runtimeSource.indexOf("export async function ensureRuntime");
  const end = runtimeSource.indexOf("export function runtimeLaunchLine", start);
  assert.ok(start >= 0 && end > start, "ensureRuntime source boundaries are present");
  const ensureRuntimeSource = runtimeSource.slice(start, end);
  assert.match(ensureRuntimeSource, /options\.ensureGateway !== false/);
  assert.doesNotMatch(ensureRuntimeSource, /stopOwnedHostGateway/);
});

test("gateway shutdown requires a loopback peer and flushes its acknowledgement", () => {
  const start = gatewaySource.indexOf('request.url?.split("?")[0] === "/__gateway/shutdown"');
  const end = gatewaySource.indexOf('request.url?.split("?")[0] === "/__gateway/stop-next"', start);
  assert.ok(start >= 0 && end > start, "gateway shutdown route boundaries are present");
  const route = gatewaySource.slice(start, end);
  assert.match(route, /request\.socket\.remoteAddress/);
  assert.match(route, /isLocalRequest\(toWebRequest\(request\)\)/);
  assert.match(route, /response\.once\("finish"/);
  assert.match(route, /response\.once\("close"/);
});

test("dev:lan resolves the Tailscale MagicDNS hostname into allowedDevOrigins", () => {
  // next.config.ts only adds a *.ts.net origin from PI_WEB_TAILSCALE_HOSTNAME,
  // so the 0.0.0.0 launcher must resolve it before Next evaluates the config,
  // exactly as the loopback dev launcher does. Without it Next 16 blocks
  // /_next/hmr from the ts.net URL and the page cannot hydrate.
  assert.match(source, /import \{ applyTailscaleDevHostname \} from "\.\.\/bin\/tailscale-dev-origin\.mjs"/);
  assert.match(source, /if \(mode === "dev"\) \{[\s\S]*?await applyTailscaleDevHostname\(env\)/);
  assert.match(devServerSource, /await applyTailscaleDevHostname\(env\)/);
});

test("the launcher refuses to listen beyond loopback without a password", () => {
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

test("the LAN launcher uses the configured Tailscale Serve port as its automatic starting point without reserving fixed ports", () => {
  // Verify the default-port mapping without starting the real production server:
  // next start requires a built .next directory, which is not guaranteed in a
  // developer checkout running this focused test.
  assert.match(source, /const lanStartPort = gatewayPort/);
  assert.match(source, /startPort: lanStartPort/);

  const env = {
    ...process.env,
    PI_WEB_ALLOW_UNAUTHENTICATED: "1",
    PI_WEB_GATEWAY_PORT: "30141",
    PI_WEB_GATEWAY_NEXT_PORT: "30142",
  };
  const gatewayNextPort = spawnSync(process.execPath, ["scripts/lan-server.mjs", "start", "--port", "30142"], {
    env,
    encoding: "utf8",
  });
  assert.notEqual(gatewayNextPort.status, 1, "an explicit port is not rejected by a hardcoded gateway-port rule");
  assert.doesNotMatch(gatewayNextPort.stderr, /reserved for the host gateway/);
});
