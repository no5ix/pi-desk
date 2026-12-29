import { join } from "node:path";

/** Isolate the app server's filesystem defaults, not the Playwright installation. */
export function createE2EServerEnv(parentEnv, agentDir, mode) {
  const home = join(agentDir, "home");
  const env = {
    ...parentEnv,
    HOME: home,
    USERPROFILE: home,
    PI_AGENT_HOME: home,
    PI_CODING_AGENT_DIR: agentDir,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    XDG_DOWNLOAD_DIR: join(home, "Downloads"),
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    NODE_ENV: mode === "dev" ? "development" : "production",
    PI_WEB_PASSWORD: "",
    // A real tailnet listener must not be added by a test server (lib/tailscale-serve.ts).
    PI_WEB_DISABLE_TAILSCALE_SERVE: "1",
    NEXT_TELEMETRY_DISABLED: "1",
  };
  // Desktop shells export their serialized config; Next must read this checkout's
  // next.config.ts instead. An inherited offline flag also changes app behavior.
  delete env.__NEXT_PRIVATE_ORIGIN;
  delete env.__NEXT_PRIVATE_STANDALONE_CONFIG;
  delete env.PI_OFFLINE;
  // The desktop shell also exports the runtime's coordinates for **its own** checkout
  // (PI_RUNTIME_ENDPOINT_FILE names the endpoint file directly). A harness server whose
  // PI_CODING_AGENT_DIR is an isolated temp dir must reach the runtime started for that
  // dir, never the user's daemon — one inherited variable is a test suite driving live
  // sessions in the developer's real agent state.
  delete env.PI_RUNTIME_CWD;
  delete env.PI_RUNTIME_PROJECT_ROOT;
  delete env.PI_RUNTIME_LOG;
  delete env.PI_RUNTIME_COMBINED_LOG;
  delete env.PI_RUNTIME_GATEWAY_LOG;
  delete env.PI_RUNTIME_ENDPOINT_FILE;
  // The runtime must use the fixture's isolated PI_CODING_AGENT_DIR. Inherited
  // overrides can make both the runtime and Next adopt a developer's existing
  // daemon, whose registry and session environment do not contain these fixtures.
  delete env.PI_RUNTIME_INSTANCE_KEY;
  delete env.PI_RUNTIME_STATE_DIR;
  delete env.PI_RUNTIME_SOCKET_DIR;
  delete env.PI_RUNTIME_TRANSPORT;
  return env;
}
