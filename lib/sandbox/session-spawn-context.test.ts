import assert from "node:assert/strict";
import test from "node:test";
import {
  getTrustedSessionSpawnExecutionMode,
  getTrustedSessionSpawnSessionId,
  withTrustedSessionSpawnScope,
} from "./session-spawn-context.ts";

test("trusted session spawn scopes remain isolated across concurrent async work", async () => {
  const results = await Promise.all([
    withTrustedSessionSpawnScope("session-a", async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      assert.equal(getTrustedSessionSpawnExecutionMode(), "sandboxed");
      return getTrustedSessionSpawnSessionId();
    }),
    withTrustedSessionSpawnScope("session-b", async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return getTrustedSessionSpawnSessionId();
    }),
  ]);

  assert.deepEqual(results, ["session-a", "session-b"]);
  assert.equal(getTrustedSessionSpawnSessionId(), null);
  assert.equal(getTrustedSessionSpawnExecutionMode(), null);
});

test("trusted session spawn scope survives nested promises and restores its parent", async () => {
  const result = await withTrustedSessionSpawnScope("outer-session", async () => {
    const nested = await withTrustedSessionSpawnScope("inner-session", async () => {
      await Promise.resolve();
      return getTrustedSessionSpawnSessionId();
    });
    return {
      nested,
      outer: getTrustedSessionSpawnSessionId(),
    };
  });

  assert.deepEqual(result, {
    nested: "inner-session",
    outer: "outer-session",
  });
  assert.equal(getTrustedSessionSpawnSessionId(), null);
});

test("trusted session spawn scope rejects missing identities", () => {
  assert.throws(
    () => withTrustedSessionSpawnScope("", () => undefined),
    /valid trusted session identity/,
  );
});
