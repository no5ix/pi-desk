import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { isGatewayOwned, startParentDeathWatch } from "../bin/parent-death-watch.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const helperPath = join(repoRoot, "bin", "parent-death-watch.js");

// A launcher stand-in: arms the watch, says so, and survives 1.2s unless its
// piped stdin reaches EOF first (the owner's death closes the pipe's write end).
const CHILD_SCRIPT = `
const { startParentDeathWatch } = require(${JSON.stringify(helperPath)});
startParentDeathWatch({
  onDeath: () => {
    console.log("OWNER_GONE");
    process.exit(3);
  },
});
console.log("WATCHING");
setTimeout(() => console.log("STILL_ALIVE"), 1200);
`;

/**
 * Run one owner-death scenario: a parent spawns the launcher stand-in, then kills
 * itself with SIGKILL (the OOM-abort shape: no shutdown handler runs, the pipe's
 * write end simply closes). Resolves with everything the stand-in printed.
 */
async function runScenario({ owned, childStdin }) {
  const parentScript = `
const { spawn } = require("node:child_process");
spawn(process.execPath, ["-e", ${JSON.stringify(CHILD_SCRIPT)}], {
  stdio: [${childStdin}, "inherit", "inherit"],
  env: { ...process.env, ...(${owned} ? { PI_WEB_GATEWAY_OWNED: "1" } : {}) },
});
setTimeout(() => process.kill(process.pid, "SIGKILL"), 400);
`;
  const parent = spawn(process.execPath, ["-e", parentScript], { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  parent.stdout.on("data", (chunk) => {
    output += chunk;
  });
  parent.stderr.on("data", (chunk) => {
    output += chunk;
  });
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    if (output.includes("OWNER_GONE") || output.includes("STILL_ALIVE")) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  try {
    parent.kill("SIGKILL");
  } catch {
    // The parent killed itself already.
  }
  return output;
}

test("a gateway-owned launcher's server stops when the runtime dies", async () => {
  const output = await runScenario({ owned: true, childStdin: "'pipe'" });
  assert.match(output, /OWNER_GONE/, `the piped-stdin EOF must stop the server, got:\n${output}`);
});

test("a launcher without the gateway mark outlives its parent", async () => {
  const output = await runScenario({ owned: false, childStdin: "'pipe'" });
  assert.match(output, /STILL_ALIVE/, `npm-run-dev launchers are not gateway-owned, got:\n${output}`);
  assert.doesNotMatch(output, /OWNER_GONE/);
});

test("a gateway mark with a non-pipe stdin is not a death signal", async () => {
  // /dev/null reads as immediate EOF; arming on it would be a false death at boot.
  const output = await runScenario({ owned: true, childStdin: "'ignore'" });
  assert.match(output, /STILL_ALIVE/, `a character device says nothing about the parent, got:\n${output}`);
  assert.doesNotMatch(output, /OWNER_GONE/);
});

test("isGatewayOwned only answers for the exact gateway mark", () => {
  assert.equal(isGatewayOwned({}), false);
  assert.equal(isGatewayOwned({ PI_WEB_GATEWAY_OWNED: "" }), false);
  assert.equal(isGatewayOwned({ PI_WEB_GATEWAY_OWNED: "0" }), false);
  assert.equal(isGatewayOwned({ PI_WEB_GATEWAY_OWNED: "1" }), true);
});

test("startParentDeathWatch is a no-op when not gateway-owned", () => {
  let fired = false;
  const stop = startParentDeathWatch({ env: {}, onDeath: () => {
    fired = true;
  } });
  stop();
  assert.equal(fired, false);
});

test("the gateway spawns its launcher with a held-open piped stdin", () => {
  const gateway = readFileSync(join(repoRoot, "runtime", "gateway.ts"), "utf8");
  assert.match(gateway, /PI_WEB_GATEWAY_OWNED: "1"/);
  assert.match(gateway, /stdio: \["pipe", "inherit", "inherit"\]/);
});

test("both gateway launchers watch for their owner's death", () => {
  for (const file of ["scripts/dev-server.mjs", "scripts/start-server.mjs"]) {
    const source = readFileSync(join(repoRoot, file), "utf8");
    assert.match(source, /startParentDeathWatch\(/, `${file} must watch for the runtime's death`);
  }
});