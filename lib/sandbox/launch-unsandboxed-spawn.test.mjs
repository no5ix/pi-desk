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
    return sandboxTaskChildSpawn(process.execPath, ["-e", "process.exit(0)"], {
      stdio: "ignore",
    });
  }, "unsandboxed");

  const exit = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  assert.deepEqual(exit, { code: 0, signal: null });
});
