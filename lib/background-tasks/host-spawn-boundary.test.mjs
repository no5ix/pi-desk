import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Type from "typebox";
import { BackgroundTaskRegistry } from "../../packages/pi-background-tasks/dist/src/core/registry.js";
import { createUnsandboxedApiRegistry } from "../sandbox/unsandboxed-api.ts";
import { getTrustedSessionSpawnSessionId } from "../sandbox/session-spawn-context.ts";

// This is an in-process unit test of the host-owned API/spawn seam. The real
// macOS Seatbelt boundary is covered by the runtime probe, not simulated here.
test("default task spawning fails closed when the runtime launcher exists but its bridge is missing", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-bg-no-bridge-"));
  const previousBridge = globalThis.__piDeskTaskChildSpawn;
  const previousSocket = process.env.PI_DESK_CHILD_LAUNCH_SOCKET;
  try {
    delete globalThis.__piDeskTaskChildSpawn;
    process.env.PI_DESK_CHILD_LAUNCH_SOCKET = join(root, "launcher.sock");
    const registry = new BackgroundTaskRegistry({
      runtimeDirRoot: root,
      sendCompletionNotification() {},
    });
    await assert.rejects(
      registry.startTask({
        cwd: root,
        sessionId: "missing-bridge",
        modelRegistry: { getAll: () => [] },
      }, "printf must-not-run", { name: "missing bridge", isAgent: false }),
      /trusted Pi Desk background-task spawn bridge is unavailable/,
    );
  } finally {
    if (previousBridge === undefined) delete globalThis.__piDeskTaskChildSpawn;
    else globalThis.__piDeskTaskChildSpawn = previousBridge;
    if (previousSocket === undefined) delete process.env.PI_DESK_CHILD_LAUNCH_SOCKET;
    else process.env.PI_DESK_CHILD_LAUNCH_SOCKET = previousSocket;
    await rm(root, { recursive: true, force: true });
  }
});

test("host-owned bg_run invocation reaches the registry spawn adapter", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-bg-host-boundary-"));
  const api = createUnsandboxedApiRegistry();
  const spawnCalls = [];
  const registry = new BackgroundTaskRegistry({
    runtimeDirRoot: root,
    sendCompletionNotification() {},
    spawn: async (command, args, options) => {
      spawnCalls.push({ command, args, options, scopedSessionId: getTrustedSessionSpawnSessionId() });
      throw new Error("stop after observing host spawn");
    },
  });
  api.registerOwner("host", [{
    name: "bg_run",
    parameters: Type.Object({ command: Type.String() }),
    execute: async (_toolCallId, args) => registry.startTask({
      cwd: root,
      sessionId: "host-boundary",
      modelRegistry: { getAll: () => [] },
    }, args.command, { name: "host boundary", isAgent: false }),
  }]);
  try {
    await assert.rejects(
      api.invokePublicOwned("host", "bg_run", { command: "printf boundary" }, undefined, {
        sessionManager: { getSessionId: () => "host-boundary" },
      }, undefined, undefined),
      /stop after observing host spawn/,
    );
    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0].options.cwd, root);
    assert.equal(spawnCalls[0].options.__piDeskOriginalCommand, "printf boundary");
    assert.equal(spawnCalls[0].options.__piDeskSessionId, "host-boundary");
    assert.equal(spawnCalls[0].scopedSessionId, "host-boundary");
  } finally {
    api.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
