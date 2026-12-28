import test from "node:test";
import assert from "node:assert/strict";
import { createJiti } from "jiti";

const load = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });

test("Context Mode internal process API is source-scoped and not a public host tool", async () => {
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
      workerSourcePath: "/plugins/context-mode/index.js",
    });
    assert.equal(api.name, "ctx_execute_process");
    assert.equal(api.__piDeskInternalApi, true);
    assert.equal(api.__piDeskWorkerToolName, "ctx_execute");
    assert.equal(api.__piDeskAllowedWorkerSourcePath, "/plugins/context-mode/index.js");
    await assert.rejects(
      api.execute("direct-call", { argv: ["/usr/bin/true"], cwd: process.cwd() }),
      /Context Mode session executor is unavailable/,
      "the API handler itself is not an authentication boundary; the generic gateway enforces its worker source capability",
    );
  } finally {
    if (previousRegistry === undefined) delete globalThis[registryKey];
    else globalThis[registryKey] = previousRegistry;
  }
});

test("Context Mode process calls travel through the generic source-scoped worker gateway", async () => {
  const { createContextModeHostApiDefinition } = await load.import("./host-api.ts");
  const { createUnsandboxedApiExtension, createUnsandboxedApiRegistry } =
    await load.import("../sandbox/unsandboxed-api.ts");
  const registryKey = "__piDeskSessionExecutorRegistry";
  const previousRegistry = globalThis[registryKey];
  const bridgeToken = "worker-result-session-token";
  const internalApiToken = "context-mode-internal-token";
  const workerSourcePath = "/plugins/context-mode/index.js";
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
      workerSourcePath,
    })]);
    createUnsandboxedApiExtension(state).factory(pi);

    const untrustedDiscovery = await gateway.execute("untrusted-discovery", { discover: true });
    assert.deepEqual(JSON.parse(untrustedDiscovery.content[0].text).apis, [],
      "internal Context Mode APIs are hidden from model-originated discovery");

    const deniedWithResultCredentialOnly = await gateway.execute("untrusted-context-mode-call", {
      calls: [{
        tool: "ctx_execute",
        arguments: { argv: ["/usr/bin/true"], cwd: process.cwd() },
      }],
      bridgeToken,
      workerSourcePath,
      includeRawResults: true,
    });
    assert.equal(deniedWithResultCredentialOnly.details.success, false);
    assert.match(deniedWithResultCredentialOnly.details.results[0].error, /API is not registered/);

    const deniedWrongSource = await gateway.execute("wrong-source-context-mode-call", {
      calls: [{
        tool: "ctx_execute",
        arguments: { argv: ["/usr/bin/true"], cwd: process.cwd() },
      }],
      bridgeToken,
      workerSourcePath: "/plugins/another-plugin/index.js",
      internalApiToken,
      includeRawResults: true,
    });
    assert.equal(deniedWrongSource.details.success, false);
    assert.match(deniedWrongSource.details.results[0].error, /API is not registered/);

    const response = await gateway.execute("trusted-context-mode-call", {
      calls: [{
        tool: "ctx_execute",
        arguments: { argv: ["/usr/bin/true"], cwd: process.cwd() },
      }],
      bridgeToken,
      workerSourcePath,
      internalApiToken,
      includeRawResults: true,
    });
    assert.equal(response.details.success, false);
    assert.match(response.details.results[0].error, /Context Mode session executor is unavailable/,
      "the matching worker source passes generic authorization and reaches the owner-session check");
  } finally {
    state.dispose();
    if (previousRegistry === undefined) delete globalThis[registryKey];
    else globalThis[registryKey] = previousRegistry;
  }
});
