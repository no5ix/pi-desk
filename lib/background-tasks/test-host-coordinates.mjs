/**
 * The Pi desktop app's shell exports the runtime's coordinates (the list pi-web
 * strips from host children in packages/pi-background-tasks/src/core/host-env.ts).
 * An in-process extension that sees `PI_DESK_CHILD_LAUNCH_SOCKET` believes a trusted
 * launcher is its host: every `bg_run` is then routed to that socket, and a launcher
 * that never scoped this test's session refuses the spawn (lib/sandbox/launch.mjs,
 * "no trusted invoking session identity"). These files own their spawn path and
 * assume no host launcher: clear the coordinates for the file's lifetime and restore
 * them on exit, the same pattern the provider-credential tests use.
 */
const PI_DESK_RUNTIME_KEYS = [
  "PI_RUNTIME_TOKEN", "PI_RUNTIME_ENDPOINT_FILE", "PI_RUNTIME_ENDPOINT_HOST",
  "PI_RUNTIME_ENDPOINT_PORT", "PI_RUNTIME_CWD", "PI_RUNTIME_PROJECT_ROOT",
  "PI_RUNTIME_LOG", "PI_DESK_CHILD_LAUNCH_SOCKET", "PI_DESK_SANDBOX",
  "PI_DESK_SANDBOX_PROJECTS", "PI_DESK_SANDBOX_SCRATCH", "PI_DESK_SANDBOX_AGENT_DIR",
  "PI_DESK_DELEGATE_AGENT_DIR", "PI_DESK_BROKER_FD", "PI_DESK_BROKER_ROOTS_FILE",
  "PI_DESK_BROKER_AGENT_DIR", "PI_DESK_GIT_COMMAND_SOCKET", "PI_DESK_GIT_COMMAND_TOKEN",
  "PI_DESK_GIT_COMMAND_SCRIPT", "PI_DESK_GIT_COMMAND_NODE",
];

export function withoutHostLaunchCoordinates() {
  const saved = new Map();
  for (const key of PI_DESK_RUNTIME_KEYS) {
    if (key in process.env) {
      saved.set(key, process.env[key]);
      delete process.env[key];
    }
  }
  process.on("exit", () => {
    for (const [key, value] of saved) process.env[key] = value;
  });
}
