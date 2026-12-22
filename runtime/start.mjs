// The Pi SDK runtime's entry: register the resolver, then start the runtime.
//
// Two lines, and both are load-bearing:
//
//   - `register()` installs `resolve-hook.mjs`, which teaches Node the app's own module
//     resolution (extensionless relative specifiers, the `@/*` alias, a `".js"` that names a
//     `".ts"`, a JSON import with no attribute). The runtime loads the app's TypeScript -
//     `lib/rpc-manager.ts` and everything it reaches - with Node's type transform, so the
//     runtime process runs the *same* code the web process used to run in-process. There is no
//     second copy of the session layer to keep in sync.
//   - It is an `.mjs` file that dynamic-imports `main.ts`: a hook has to be registered before
//     the first import that needs it, and a `main.ts` cannot register the resolver that
//     resolves its own imports.
//
// It is the entry every launcher and the supervisor spawn, and it calls `main()` itself:
// importing a module that only defines a function starts nothing, which is how a runtime can
// exit cleanly in half a second and leave no endpoint record behind.
//
// It is started with plain `node runtime/start.mjs`: the app's own TypeScript is now strip-only
// compatible (no parameter properties, enums, namespaces, or decorators - pinned by
// `runtime/type-stripping.test.mjs`), so Node's built-in, stable, warning-free type stripping runs
// it with no flags. `RUNTIME_START_ARGS` in `bin/runtime.mjs` keeps the argv in one place for every
// launcher, the supervisor, the login-time service, and the tests.
import { register } from "node:module";
import fs from "node:fs";

register(new URL("./resolve-hook.mjs", import.meta.url).href);

// Host bootstrap: read the brokered credential snapshot from its private fd, close it
// before any child can inherit it, and wait for the sibling session launcher. Runtime execution
// is unrestricted; per-session executors are the only processes launched under Seatbelt.
const sandboxLaunch = await import(new URL("../lib/sandbox/launch.mjs", import.meta.url).href);
const brokerRequired = process.env.PI_DESK_BROKER_REQUIRED === "1";
const brokerFdRaw = process.env.PI_DESK_BROKER_FD;
const brokerFd = brokerFdRaw ? Number(brokerFdRaw) : 0;
if (Number.isInteger(brokerFd) && brokerFd > 0) {
  try {
    // Read to EOF rather than truncating at a fixed buffer size. The launcher applies
    // an explicit 8 MiB cap and treats malformed credential files as a startup error.
    const text = fs.readFileSync(brokerFd, { encoding: "utf8" });
    globalThis.__piDeskBrokeredAgentFiles = text.length > 0 ? JSON.parse(text) : {};
  } catch (error) {
    process.stderr.write("pi-desk-runtime: credential snapshot read failed: " + String(error && error.message) + String.fromCharCode(10));
    if (brokerRequired) process.exit(5);
    globalThis.__piDeskBrokeredAgentFiles = {};
  } finally {
    try { fs.closeSync(brokerFd); } catch {}
    delete process.env.PI_DESK_BROKER_FD;
    delete process.env.PI_DESK_BROKER_REQUIRED;
  }
} else if (brokerRequired) {
  process.stderr.write("pi-desk-runtime: credential broker snapshot is required; refusing startup." + String.fromCharCode(10));
  process.exit(5);
}
// Host seam for the background-tasks extension (vendored): generic integration
// children receive the normal host environment. Session-owned shell operations use
// a separate capability-bearing path and fail closed if their executor is unavailable.
globalThis.__piDeskAgentChildEnv = (env) => sandboxLaunch.runtimeIntegrationEnv(env);
globalThis.__piDeskAgentPiChildEnv = sandboxLaunch.agentPiChildEnv;
const sessionExecutorRegistry = await import(new URL("../lib/sandbox/session-executor-registry.mjs", import.meta.url).href);
globalThis.__piDeskTaskChildSpawn = async (command, args, options = {}) => {
  const baseEnv = { ...process.env, ...(options.env && typeof options.env === 'object' ? options.env : {}) };
  if (process.platform !== 'darwin') {
    const spawnOptions = { ...options, env: sandboxLaunch.runtimeIntegrationEnv(baseEnv) };
    delete spawnOptions.sessionId;
    return sandboxLaunch.sandboxTaskChildSpawn(command, args, spawnOptions);
  }
  const sessionId = options.sessionId;
  if (typeof sessionId !== "string" || !sessionId) {
    throw new Error("background task has no owning Pi session id; refusing an unrestricted child");
  }
  const registry = sessionExecutorRegistry.getSessionExecutorRegistry();
  if (!registry.getSession(sessionId)) {
    throw new Error("background task session is not registered with the per-session sandbox");
  }
  await registry.ensureSession(sessionId);
  const sessionCapability = registry.getSessionCapability(sessionId);
  if (!sessionCapability) {
    throw new Error("background task session executor is unavailable; refusing an unrestricted child");
  }
  // Reintroduce only the host's current environment as input to agentChildEnv's
  // strict allowlist. The extension's own env is layered on top; API secrets and
  // unrelated host credentials never pass through the session-child allowlist.
  const spawnOptions = { ...options, env: baseEnv, sessionCapability };
  delete spawnOptions.sessionId;
  return sandboxLaunch.sandboxTaskChildSpawn(command, args, spawnOptions);
};
const childLauncherReady = process.platform === "darwin"
  ? await sandboxLaunch.waitForChildLauncher(8000)
  : false;
if (childLauncherReady) process.env.PI_DESK_SESSION_SANDBOX_ACTIVE = "1";
else delete process.env.PI_DESK_SESSION_SANDBOX_ACTIVE;
sandboxLaunch.recordWorkerSandboxStatus(process.env, {
  applied: false,
  sessionSandbox: childLauncherReady ? "host-launcher-ready" : "unavailable",
  reason: process.platform !== "darwin"
    ? "per-session Seatbelt is available only on macOS"
    : childLauncherReady
      ? "runtime is unsandboxed; per-session executors use host-launched Seatbelt profiles"
      : "trusted host child launcher did not become ready",
});
if (process.platform === "darwin" && !childLauncherReady) {
  process.stderr.write("pi-desk-runtime: trusted session launcher unavailable; refusing to start without per-session isolation." + String.fromCharCode(10));
  process.exit(4);
}

// The runtime is a service, not a script: `ps` and the supervisor's logs should say what it is.
process.title = "pi-desk-runtime";

const { main } = await import(new URL("./main.ts", import.meta.url).href);
await main();
