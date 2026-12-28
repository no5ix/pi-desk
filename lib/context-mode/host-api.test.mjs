import test from "node:test";
import assert from "node:assert/strict";
import { createJiti } from "jiti";

const load = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });

test("Context Mode host API requires the session-private runtime bridge token", async () => {
  const { createContextModeHostApiDefinition } = await load.import("./host-api.ts");
  const registryKey = "__piDeskSessionExecutorRegistry";
  const previousRegistry = globalThis[registryKey];
  globalThis[registryKey] = {
    getSession: () => undefined,
    getSessionWritableRoots: () => [],
  };

  try {
    const api = createContextModeHostApiDefinition({
      ownerSessionId: "context-mode-owner",
      cwd: process.cwd(),
      bridgeToken: "session-private-token",
    });
    const request = {
      argv: ["/usr/bin/true"],
      cwd: process.cwd(),
    };

    await assert.rejects(
      api.execute("missing-token", request),
      /direct invocation is not permitted/,
    );
    await assert.rejects(
      api.execute("wrong-token", { ...request, bridgeToken: "attacker-token" }),
      /direct invocation is not permitted/,
    );
    await assert.rejects(
      api.execute("trusted-worker", { ...request, bridgeToken: "session-private-token" }),
      /Context Mode session executor is unavailable/,
      "the trusted token passes authentication and proceeds to the owner-session check",
    );
  } finally {
    if (previousRegistry === undefined) delete globalThis[registryKey];
    else globalThis[registryKey] = previousRegistry;
  }
});
