// The runtime's host, in the test process, wired to the web process's client as the answer.
//
// The split makes the runtime a separate process, and a suite that drives sessions in process
// cannot have one per test file at a sane cost. The seam that matters is the one the split
// introduced: the web process reaches the core only through `requestRuntime`. So a suite installs
// a handler that hands those calls to a real `RuntimeHost` running in the same process. The host is
// not a mock: it is the runtime's own dispatch, with the real session registry, the real
// serialization, and the real contract. A test that passes here exercises the path the product
// takes, one process shorter.
//
// `setRuntimeRequestHandlerForTests` is production-inert: nothing in the app sets it.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";
// The same jiti settings the app's own suites use: interop for the SDK's default exports.
const jiti = createJiti(import.meta.url, { interopDefault: true });

let counter = 0;

/**
 * Start the runtime's host in this process and answer the web client's requests with it.
 *
 * @param {{ agentDir?: string, cwd?: string, runtimeId?: string, log?: (line: string) => void }} options
 * @returns {Promise<{ host: unknown, call: (method: string, params?: Record<string, unknown>) => Promise<unknown>, stop: () => Promise<void> }>}
 */
export async function startRuntimeHost(options = {}) {
  const { RuntimeHost } = await jiti.import("./host.ts");
  const { setRuntimeRequestHandlerForTests } = await jiti.import("../lib/runtime-client.ts");
  const { SESSION_IDLE_TIMEOUT_MS, IDLE_SESSION_CAP_BYTES, listRpcSessionWrappers } = await jiti.import("../lib/rpc-manager.ts");

  const ownsAgentDir = options.agentDir === undefined;
  const agentDir = options.agentDir ?? mkdtempSync(join(tmpdir(), "pi-runtime-host-agent-"));
  // The harness runs a full RuntimeHost inside the test process, where the trusted child
  // launcher can never be active (it belongs to a live app runtime), so the per-session OS
  // sandbox is defaulted off here — the same convention the suites' agent-dir fixtures use —
  // to keep the tests portable and let them reach their assertions. A test that wants the
  // sandbox's real behavior writes its own pi-desk-permissions.json (before this start, or
  // as a fixture that rewrites the file), which overrides this default.
  const permissionsFile = join(agentDir, "pi-desk-permissions.json");
  if (!existsSync(permissionsFile)) {
    writeFileSync(permissionsFile, JSON.stringify({ mode: "off", writableRoots: [], denyRead: [] }) + "\n");
  }
  const stateDir = join(agentDir, "runtime");
  const logs = [];
  const host = new RuntimeHost({
    runtimeId: options.runtimeId ?? `rt-test-${(counter += 1)}-${Date.now().toString(36)}`,
    cwd: options.cwd ?? process.cwd(),
    agentDir,
    appVersion: "test",
    startedAt: Date.now(),
    stateDir,
    // The install fingerprint the entry point reads before anything runs. A test that wants the
    // drift path passes one and then calls `host.setInstallDrift(...)`, exactly as the guard does.
    ...(options.installStamp ? { installStamp: options.installStamp } : {}),
    log: (line) => {
      logs.push(line);
      if (options.log) options.log(line);
    },
  });
  host.boot();
  setRuntimeRequestHandlerForTests((method, params) => host.call(method, params, {}));

  let stopped = false;
  return {
    host,
    runtimeId: host.options?.runtimeId ?? options.runtimeId,
    agentDir,
    logs,
    limits: { sessionIdleTimeoutMs: SESSION_IDLE_TIMEOUT_MS, idleCapBytes: IDLE_SESSION_CAP_BYTES },
    call: (method, params = {}) => host.call(method, params, {}),
    async stop() {
      if (stopped) return;
      stopped = true;
      // Tear down the host itself, not just its sessions. enforceIdleCap released wrappers
      // but left the sampler and process-wide watcher subscriptions installed, so a second
      // host in the same test worker inherited callbacks from the first one. Keep the test
      // RPC seam installed through extension shutdown so cleanup cannot attach to a real runtime.
      try {
        await host.shutdown("test", 1_000);
      } finally {
        // A wrapper whose extension binding never settled can outlive the host's graceful
        // shutdown deadline. Force the remaining wrappers through their bounded destroy path
        // so their liveness timers, MCP hosts, and per-session executors cannot leak into the
        // next test in this worker.
        for (const wrapper of listRpcSessionWrappers()) {
          try { wrapper.destroy(); } catch { /* continue tearing down the remaining wrappers */ }
        }
        setRuntimeRequestHandlerForTests(null);
        if (ownsAgentDir) rmSync(agentDir, { recursive: true, force: true });
      }
    },
  };
}

/**
 * `startRuntimeHost` with the teardown registered on the test context, so a suite that forgets to
 * clean up after itself does not leave the next file talking to a host from a previous one.
 */
export async function withRuntimeHost(t, options = {}) {
  const runtime = await startRuntimeHost(options);
  t.after(async () => {
    await runtime.stop();
  });
  return runtime;
}
