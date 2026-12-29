import assert from "node:assert/strict";
import test from "node:test";
import { sandboxTaskChildSpawn } from "./launch.mjs";
import {
  getTrustedSessionSpawnExecutionMode,
  getTrustedSessionSpawnSessionId,
  withTrustedSessionSpawnScope,
} from "./session-spawn-context.ts";

test("run_unsandboxed task children spawn directly from the trusted host runtime", async () => {
  const child = await withTrustedSessionSpawnScope("gateway-session", async () => {
    assert.equal(getTrustedSessionSpawnSessionId(), "gateway-session");
    assert.equal(getTrustedSessionSpawnExecutionMode(), "unsandboxed");
    return sandboxTaskChildSpawn(process.execPath, [
      "-e",
      "process.stdout.write(JSON.stringify({ runtimeToken: process.env.PI_RUNTIME_TOKEN ?? null, launcherSocket: process.env.PI_DESK_CHILD_LAUNCH_SOCKET ?? null, kept: process.env.PI_DESK_TEST_KEEP ?? null }))",
    ], {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        PI_RUNTIME_TOKEN: "must-not-leak",
        PI_DESK_CHILD_LAUNCH_SOCKET: "/private/test-launcher.sock",
        PI_DESK_TEST_KEEP: "preserved",
      },
    });
  }, "unsandboxed");

  const output = await new Promise((resolve, reject) => {
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code !== 0) reject(new Error(`child exited with code ${code} (${signal ?? "no signal"})`));
      else resolve(stdout);
    });
  });
  assert.deepEqual(JSON.parse(output), {
    runtimeToken: null,
    launcherSocket: null,
    kept: "preserved",
  });
});
