// The login-time service that brings the Pi SDK runtime back after a reboot.
//
// Why this file exists at all: the scheduler now lives in the runtime process, so scheduled tasks
// and Send Later prompts fire with the web server closed. That covers a `Ctrl-C`, a web restart, a
// deploy and a sleeping laptop. It does not cover a reboot - nothing launches the runtime at login
// today, so after a restart the machine is up and the schedule is asleep until the user opens Pi
// Desk. This file builds the platform's own launcher for it.
//
// What it deliberately is not:
//
//   - **Not a supervisor that kills anything.** The runtime is the user's daemon (AGENTS §7): only
//     the user stops it, over its own socket, from its own checkout. A service that `pkill`s,
//     unlinks a socket, deletes an endpoint record, or starts a second runtime over a live listener
//     is an outage with a startup script attached. The entry script adopts a live runtime and exits.
//   - **Not a web server.** It starts the runtime only. The page, the relay and the push service
//     belong to the app the user opens.
//   - **Not global.** One label per checkout (the runtime's own instance key), installed for the
//     current user, and uninstall removes exactly the one file it wrote.
//
// Everything here is a pure builder: no files written, no processes spawned, no `launchctl`. That
// is what makes it testable (`scripts/runtime-service.test.mjs`) and what lets `--dry-run` show the
// user the exact unit, plist or `schtasks` command before anything touches their session.
import { join } from "node:path";
import { homedir, platform } from "node:os";

/** The OS name, called once: `os.platform` is a function, and a default parameter holding it is a Linux unit written on a Mac. */
const hostPlatform = platform();

/** The service's own identity, keyed by the runtime's instance key so two checkouts get two units. */
export function serviceLabel(key, platform = hostPlatform) {
  const safe = String(key || "default").replace(/[^A-Za-z0-9_.-]/g, "-");
  if (platform === "darwin") return `com.pi-desk.runtime.${safe}`;
  if (platform === "win32") return `Pi Desk Runtime (${safe})`;
  return `pi-desk-runtime-${safe}.service`;
}

/** The env the service starts with: a login shell has almost none of what the runtime needs. */
export function serviceEnv(spec) {
  const nodeDir = spec.nodePath.slice(0, spec.nodePath.lastIndexOf("/")) || "/usr/local/bin";
  const path = [
    nodeDir,
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
    spec.env.PATH,
  ].filter(Boolean).join(":");
  const env = {
    PATH: path,
    HOME: spec.home || homedir(),
    USER: spec.env.USER || "",
    PI_RUNTIME_CWD: spec.cwd,
    PI_RUNTIME_PROJECT_ROOT: spec.projectRoot,
    PI_RUNTIME_LOG: spec.logPath,
  };
  // Only what the user actually set travels. A state directory, a socket directory or an ownership
  // switch invented here would key the runtime to a place the app does not read, and the schedule
  // would live in a file no page looks at (the socket-keying trap `lib/runtime-endpoint.ts` documents).
  for (const name of [
    "PI_CODING_AGENT_DIR",
    "PI_RUNTIME_STATE_DIR",
    "PI_RUNTIME_SOCKET_DIR",
    "PI_RUNTIME_TRANSPORT",
    "PI_SCHEDULER_OWNER",
    "PI_WEB_DISABLE_SCHEDULER",
    "NODE_OPTIONS",
  ]) {
    const value = spec.env[name];
    if (typeof value === "string" && value !== "") env[name] = value;
  }
  for (const [name, value] of Object.entries(env)) {
    if (value === "") delete env[name];
  }
  return env;
}

/** XML text escaping for a plist: a path with `&` is legal, an unescaped `&` is a broken file. */
export function xmlEscape(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function launchdPlistPath(spec) {
  return join(spec.home || homedir(), "Library", "LaunchAgents", `${spec.label}.plist`);
}

/**
 * The LaunchAgent.
 *
 * `KeepAlive.SuccessfulExit=false` is the whole restart policy: the entry exits 0 when it adopted a
 * runtime that is already running, and a service that restarted on a clean exit would spawn a
 * runtime loop every `ThrottleInterval` seconds.
 */
export function launchdPlist(spec) {
  const envEntries = Object.entries(serviceEnv(spec))
    .map(([name, value]) => `    <key>${xmlEscape(name)}</key>\n    <string>${xmlEscape(value)}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(spec.label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(spec.nodePath)}</string>
    <string>${xmlEscape(spec.entryPath)}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(spec.cwd)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>StandardOutPath</key>
  <string>${xmlEscape(spec.logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(spec.logPath)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${envEntries}
  </dict>
</dict>
</plist>
`;
}

export function systemdUnitPath(spec) {
  return join(spec.home || homedir(), ".config", "systemd", "user", spec.label);
}

/** The systemd user unit. `Restart=on-failure` matches launchd's "not a clean exit" rule. */
export function systemdUnit(spec) {
  const envLines = Object.entries(serviceEnv(spec))
    .map(([name, value]) => `Environment=${name}="${String(value).replace(/"/g, '\\"')}"`)
    .join("\n");
  return `# Pi Desk: keep the Pi SDK runtime (and its scheduled tasks) alive after a login.
# installed by pi-desk runtime:service install; remove it with npm run runtime:service uninstall.
[Unit]
Description=Pi Desk Pi SDK runtime (${spec.key})
Documentation=file://${spec.projectRoot}/docs/agents/scheduled-tasks.md

[Service]
Type=simple
WorkingDirectory=${spec.cwd}
ExecStart=${spec.nodePath} ${spec.entryPath}
Restart=on-failure
RestartSec=15
TimeoutStopSec=30
# The runtime is the user's daemon: it is stopped over its own socket, never by a signal storm.
KillMode=mixed
KillSignal=SIGTERM
${envLines}

[Install]
WantedBy=default.target
`;
}

/**
 * The Windows task.
 *
 * `schtasks` quoting is the sharp edge: `/TR` takes one string, and a path with a space inside it
 * must keep its own quotes. Everything is quoted here, and the task runs at logon for the current
 * user only.
 */
export function windowsTaskCommand(spec, action = "install") {
  const tr = `"${spec.nodePath}" "${spec.entryPath}"`;
  if (action === "uninstall") {
    return ["schtasks", "/Delete", "/TN", spec.label, "/F"];
  }
  return [
    "schtasks", "/Create",
    "/TN", spec.label,
    "/TR", tr,
    "/SC", "ONLOGON",
    "/RL", "LIMITED",
    "/F",
  ];
}

/** The platform's own status probe, as argv (no shell string, no injection). */
export function serviceStatusCommand(platform, spec) {
  if (platform === "darwin") {
    const uid = process.getuid?.() ?? 501;
    return { command: "launchctl", args: ["print", `gui/${String(uid)}/${spec.label}`] };
  }
  if (platform === "win32") {
    return { command: "schtasks", args: ["/Query", "/TN", spec.label] };
  }
  return { command: "systemctl", args: ["--user", "status", spec.label] };
}

/** The commands that enable a freshly written unit, in order. One list per platform, so a service
 *  is never half-installed by a launcher that forgot one step. */
export function serviceInstallCommands(platform, spec) {
  if (platform === "darwin") {
    const uid = process.getuid?.() ?? 501;
    return [{ command: "launchctl", args: ["bootstrap", `gui/${String(uid)}`, spec.path] }];
  }
  if (platform === "win32") {
    return [windowsTaskCommand(spec, "install")];
  }
  return [
    { command: "systemctl", args: ["--user", "daemon-reload"] },
    { command: "systemctl", args: ["--user", "enable", "--now", spec.label] },
  ];
}

export function serviceUninstallCommands(platform, spec) {
  if (platform === "darwin") {
    const uid = process.getuid?.() ?? 501;
    return [{ command: "launchctl", args: ["bootout", `gui/${String(uid)}/${spec.label}`] }];
  }
  if (platform === "win32") return [windowsTaskCommand(spec, "uninstall")];
  return [
    { command: "systemctl", args: ["--user", "disable", "--now", spec.label] },
    { command: "systemctl", args: ["--user", "daemon-reload"] },
  ];
}
