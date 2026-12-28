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
      internalApiToken: "session-private-token",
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

test("Context Mode process calls travel through the generic session gateway", async () => {
  const { createContextModeHostApiDefinition } = await load.import("./host-api.ts");
  const { createUnsandboxedApiExtension, createUnsandboxedApiRegistry } =
    await load.import("../sandbox/unsandboxed-api.ts");
  const registryKey = "__piDeskSessionExecutorRegistry";
  const previousRegistry = globalThis[registryKey];
  const bridgeToken = "worker-result-session-token";
  const internalApiToken = "context-mode-internal-token";
  globalThis[registryKey] = {
    getSession: () => undefined,
    getSessionWritableRoots: () => [],
  };
  const state = createUnsandboxedApiRegistry(bridgeToken, internalApiToken);
  let gateway;
  const pi = {
    registerTool(tool) { if (tool.name === "run_unsandboxed") gateway = tool; },
    getAllTools: () => [],
    getActiveTools: () => ["run_unsandboxed", "ctx_execute"],
    on() {},
  };

  try {
    state.registerOwner("pi-desk-context-mode", [createContextModeHostApiDefinition({
      ownerSessionId: "context-mode-owner",
      cwd: process.cwd(),
      bridgeToken: internalApiToken,
    })]);
    createUnsandboxedApiExtension(state).factory(pi);

    const untrustedDiscovery = await gateway.execute("untrusted-discovery", { discover: true });
    assert.deepEqual(JSON.parse(untrustedDiscovery.content[0].text).apis, [],
      "internal Context Mode APIs are hidden without the bridge credential");

    const deniedWithResultCredentialOnly = await gateway.execute("untrusted-context-mode-call", {
      calls: [{
        tool: "ctx_execute",
        arguments: { bridgeToken: internalApiToken, argv: ["/usr/bin/true"], cwd: process.cwd() },
      }],
      bridgeToken,
      includeRawResults: true,
    });
    assert.equal(deniedWithResultCredentialOnly.details.success, false);
    assert.match(deniedWithResultCredentialOnly.details.results[0].error, /API is not registered/);

    const response = await gateway.execute("trusted-context-mode-call", {
      calls: [{
        tool: "ctx_execute",
        arguments: { bridgeToken: internalApiToken, argv: ["/usr/bin/true"], cwd: process.cwd() },
      }],
      bridgeToken,
      internalApiToken,
      includeRawResults: true,
    });
    assert.equal(response.details.success, false);
    assert.match(response.details.results[0].error, /Context Mode session executor is unavailable/,
      "the request passes the generic gateway and API token checks before owner-session validation");
  } finally {
    state.dispose();
    if (previousRegistry === undefined) delete globalThis[registryKey];
    else globalThis[registryKey] = previousRegistry;
  }
});
