import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { getSessionExecutorRegistry } from "./session-executor-registry.mjs";

test("spawn policy distinguishes strict, aliased, unrestricted, unknown, and released sessions", () => {
  const registry = getSessionExecutorRegistry();
  const suffix = randomUUID().slice(0, 12);
  const rootSessionId = "spawn-policy-root-" + suffix;
  const subagentSessionId = "spawn-policy-sub-" + suffix;
  const offSessionId = "spawn-policy-off-" + suffix;
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pi-desk-spawn-policy-"));

  try {
    registry.registerSession(rootSessionId, {
      workspace,
      permissionSettings: { writableRoots: [] },
    });
    assert.deepEqual(registry.resolveSessionSpawnTarget(rootSessionId), {
      mode: "strict",
      executorSessionId: rootSessionId,
    });

    // The subagent also has its own executor for its plugin worker, but task
    // children must follow the root executor that owns its shell boundary.
    registry.registerSessionAlias(subagentSessionId, rootSessionId);
    registry.registerSession(subagentSessionId, {
      workspace,
      permissionSettings: { writableRoots: [] },
    });
    assert.deepEqual(registry.resolveSessionSpawnTarget(subagentSessionId), {
      mode: "strict",
      executorSessionId: rootSessionId,
    });

    registry.registerUnrestrictedSession(offSessionId);
    assert.deepEqual(registry.resolveSessionSpawnTarget(offSessionId), { mode: "off" });
    assert.deepEqual(registry.resolveSessionSpawnTarget("spawn-policy-unknown-" + suffix), { mode: "unknown" });

    registry.releaseSession(subagentSessionId);
    assert.deepEqual(registry.resolveSessionSpawnTarget(subagentSessionId), { mode: "released" });

    const staleSubagentId = "spawn-policy-stale-sub-" + suffix;
    registry.registerSessionAlias(staleSubagentId, rootSessionId);
    registry.registerSession(staleSubagentId, {
      workspace,
      permissionSettings: { writableRoots: [] },
    });
    registry.releaseSession(rootSessionId);
    assert.deepEqual(registry.resolveSessionSpawnTarget(staleSubagentId), { mode: "released" });
    // Reusing a root ID for a new session must not reactivate an old alias.
    registry.registerSession(rootSessionId, {
      workspace,
      permissionSettings: { writableRoots: [] },
    });
    assert.deepEqual(registry.resolveSessionSpawnTarget(staleSubagentId), { mode: "released" });
    registry.releaseSession(staleSubagentId);

    registry.releaseSession(offSessionId);
    assert.deepEqual(registry.resolveSessionSpawnTarget(offSessionId), { mode: "released" });
  } finally {
    registry.releaseSession(subagentSessionId);
    registry.releaseSession(offSessionId);
    registry.releaseSession(rootSessionId);
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});
