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
// It is started with `node --experimental-transform-types runtime/start.mjs`: type stripping
// alone refuses the app's TypeScript (`constructor(public readonly inner: …)` is a parameter
// property, and `strip-only` mode does not transform it). `bin/runtime-launch.js` keeps the flag
// in one place for every launcher and test.
import { register } from "node:module";
import fs from "node:fs";

register(new URL("./resolve-hook.mjs", import.meta.url).href);

// Sandbox bootstrap (strict mode): read the brokered credential snapshot from the private fd,
// close the fd (no descendant may inherit it), verify the OS really enforces the profile, and
// record the verified status. Fail closed: a strict worker whose sandbox is not enforced exits
// before it initializes any extension, any agent session, or the scheduler.
{const sandboxCore = await import(new URL("../lib/sandbox/core.mjs", import.meta.url).href);
const sandboxLaunch = await import(new URL("../lib/sandbox/launch.mjs", import.meta.url).href);
const strict = process.env[sandboxCore.SANDBOX_ENV] === sandboxCore.SANDBOX_MODE_STRICT;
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
    if (strict) process.exit(5);
    globalThis.__piDeskBrokeredAgentFiles = {};
  } finally {
    try { fs.closeSync(brokerFd); } catch {}
    delete process.env.PI_DESK_BROKER_FD;
  }
} else if (strict) {
  process.stderr.write("pi-desk-runtime: strict sandbox requires a credential broker snapshot; refusing startup." + String.fromCharCode(10));
  process.exit(5);
}
// Host seam for the background-tasks extension (vendored): generic task children
// receive a sanitized environment and a stricter child profile that denies broker
// files. Explicitly enabled MCP servers are a separate trust decision and inherit
// the worker profile through the sanitized MCP transport. Nested Pi-agent launches
// remain refused until their credential access is isolated.
globalThis.__piDeskAgentChildEnv = (env) => sandboxLaunch.agentChildEnv(env, { includeChildLauncher: true });
globalThis.__piDeskAgentPiChildEnv = sandboxLaunch.agentPiChildEnv;
globalThis.__piDeskTaskChildSpawn = sandboxLaunch.sandboxTaskChildSpawn;
if (strict) {
  const agentDir = process.env.PI_DESK_SANDBOX_AGENT_DIR
    || sandboxCore.expandHome(process.env.PI_CODING_AGENT_DIR || "")
    || sandboxCore.defaultHome() + "/.pi/agent";
  // The gateway launches Next.js as a descendant of this worker, so Next.js
  // inherits the same Seatbelt profile. It needs the same brokered config files
  // for its /api/models handlers; otherwise ModelRuntime falls back to lstat'ing
  // the protected real auth.json. Materialize every broker entry before gateway
  // startup, including empty files for credentials/configs that do not exist.
  const agentFiles = await import(new URL("../lib/sandbox/agent-files.ts", import.meta.url).href);
  for (const key of ["auth_json", "models_json", "mcp_json", "mcp_auth_json"]) {
    agentFiles.materializeBrokeredFile(agentDir, key);
  }
  const verdict = sandboxLaunch.verifySandboxSelf(agentDir);
  const childLauncherReady = verdict.applied
    ? await sandboxLaunch.waitForChildLauncher(8000)
    : false;
  sandboxLaunch.recordWorkerSandboxStatus(process.env, {
    applied: verdict.applied,
    checks: verdict.checks,
    broker: brokerFd > 0 ? "fd" : "none",
    childLauncher: childLauncherReady ? "ready" : "unavailable",
    reason: !verdict.applied
      ? "worker probes failed"
      : childLauncherReady ? "seatbelt enforced; host child launcher ready" : "host child launcher did not become ready",
  });
  if (verdict.applied && childLauncherReady) {
    process.stdout.write("pi-desk-runtime: sandbox strict enforced (" + String(verdict.checks.length) + " probes passed, credentials brokered: " + (brokerFd > 0 ? "fd" : "none") + ", host child launcher ready)" + String.fromCharCode(10));
    // The trusted parent launched the child broker as a sibling, outside this
    // worker's Seatbelt profile. Bash and background tasks use its fixed child
    // profile; nested Pi-agent delegation remains refused.
  }
  if (!verdict.applied || !childLauncherReady) {
    const failed = verdict.checks.filter((c) => !c.enforced).map((c) => c.label).join(", ");
    const reason = !verdict.applied
      ? "enforcement probes failed (" + failed + ")"
      : "trusted host child launcher unavailable";
    process.stderr.write("pi-desk-runtime: strict sandbox refused startup: " + reason + "." + String.fromCharCode(10));
    process.exit(4);
  }
} else {
  sandboxLaunch.recordWorkerSandboxStatus(process.env, {
    applied: false,
    reason: process.env[sandboxCore.SANDBOX_ENV] ? "mode " + process.env[sandboxCore.SANDBOX_ENV] : "not requested",
  });
}
}

// The runtime is a service, not a script: `ps` and the supervisor's logs should say what it is.
process.title = "pi-desk-runtime";

const { main } = await import(new URL("./main.ts", import.meta.url).href);
await main();
