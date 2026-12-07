#!/usr/bin/env node
// `npm run runtime:service install|uninstall|status|print`
//
// Install (or remove) the login-time launcher that brings the Pi SDK runtime back after a reboot.
//
// The scheduled-task scheduler runs in the runtime process, so a cron task and a Send Later prompt
// fire with the Next server closed. This command covers the last gap: a reboot, where nothing
// starts the runtime until a person opens the app. It writes exactly one file for the current user
// - a LaunchAgent, a systemd user unit, or a Task Scheduler entry - and its uninstall removes
// exactly that file.
//
// What it will not do, by construction:
//   - start, stop, restart or signal a runtime. The runtime is the user's daemon (AGENTS §7): only
//     the user stops it, over its own socket, from its own checkout. The entry script adopts a live
//     runtime and exits.
//   - touch a socket, an endpoint record, or another checkout's service. Labels are per checkout
//     (the runtime's own instance key), so two checkouts get two units and neither uninstalls the
//     other.
//   - run a shell string. Every command is argv.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir, platform } from "node:os";

/** The OS name, called once: `os.platform` is a function, and passing it around is a unit written for Linux on a Mac. */
const hostPlatform = platform();

import { REPO_ROOT, runtimeKeyFor, runtimeLogPath } from "./runtime.mjs";
import {
  launchdPlist,
  launchdPlistPath,
  serviceEnv,
  serviceInstallCommands,
  serviceLabel,
  serviceStatusCommand,
  serviceUninstallCommands,
  systemdUnit,
  systemdUnitPath,
} from "../scripts/lib/runtime-service.mjs";

const ENTRY_PATH = join(REPO_ROOT, "scripts", "runtime-service-entry.mjs");
/** The line that marks a file as ours, so uninstall never deletes a unit it did not write. */
export const SERVICE_MARKER = "installed by pi-desk runtime:service install";

const HELP = `Pi Desk runtime service - start the Pi SDK runtime at login, so scheduled tasks and
Send Later prompts fire after a reboot with no Pi Desk window open.

  npm run runtime:service print      [--cwd <checkout>]        show what would be written
  npm run runtime:service install    [--cwd <checkout>] [--dry-run]
  npm run runtime:service uninstall  [--cwd <checkout>] [--dry-run]
  npm run runtime:service status     [--cwd <checkout>]

One unit per checkout, installed for the current user. Uninstall removes only the file this command
wrote. Nothing here starts, stops, restarts or signals a running runtime: the runtime is the user's
daemon and is stopped with \`npm run runtime:stop\`.`;

function parseArgs(argv) {
  const action = argv[0] && !argv[0].startsWith("-") ? argv[0] : "help";
  const options = { action, cwd: process.cwd(), dryRun: false };
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--cwd") options.cwd = argv[++i] ?? options.cwd;
    else if (arg.startsWith("--cwd=")) options.cwd = arg.slice("--cwd=".length);
    else if (arg === "--help" || arg === "-h") options.action = "help";
  }
  return options;
}

/** Everything the builders need, resolved from this machine. */
export function buildSpec(options = {}, platform = hostPlatform) {
  const cwd = realpathSync(options.cwd || process.cwd());
  const key = runtimeKeyFor(cwd);
  const label = serviceLabel(key, platform);
  const home = homedir();
  const nodePath = process.execPath;
  const logPath = runtimeLogPath(cwd, process.env);
  const spec = {
    platform,
    key,
    label,
    cwd,
    home,
    nodePath,
    entryPath: ENTRY_PATH,
    logPath,
    projectRoot: REPO_ROOT,
    env: { ...process.env },
  };
  spec.path = platform === "darwin" ? launchdPlistPath(spec) : platform === "win32" ? null : systemdUnitPath(spec);
  return spec;
}

/** The unit text for this platform. */
export function renderUnit(spec) {
  if (spec.platform === "darwin") {
    const plist = launchdPlist(spec);
    return plist.replace("<dict>\n  <key>Label</key>", `<!-- ${SERVICE_MARKER} -->\n<dict>\n  <key>Label</key>`);
  }
  if (spec.platform === "win32") {
    const env = serviceEnv(spec);
    const envLines = Object.entries(env).map(([name, value]) => `  ${name}=${value}`).join("\n");
    return [
      `# ${SERVICE_MARKER}`,
      "# Windows has no unit file: the task is created by the command below.",
      `schtasks /Create /TN "${spec.label}" /TR "\\"${spec.nodePath}\\" \\"${ENTRY_PATH}\\"" /SC ONLOGON /RL LIMITED /F`,
      "# The task's process environment:",
      envLines,
    ].join("\n") + "\n";
  }
  return systemdUnit(spec);
}

function run(spec, [command, args], dryRun) {
  const line = `${command} ${args.join(" ")}`;
  if (dryRun) {
    console.log(`  (dry run) ${line}`);
    return { status: 0, line };
  }
  console.log(`  $ ${line}`);
  const result = spawnSync(command, args, { stdio: "inherit" });
  return { status: result.status ?? 1, line, error: result.error };
}

function install(spec, dryRun) {
  const text = renderUnit(spec);
  console.log(`Pi Desk runtime service · ${spec.platform} · ${spec.key}`);
  if (spec.path) {
    console.log(`unit: ${spec.path}`);
    if (!dryRun) {
      mkdirSync(dirname(spec.path), { recursive: true, mode: 0o755 });
      writeFileSync(spec.path, text, { mode: 0o644 });
    }
  }
  for (const command of serviceInstallCommands(spec.platform, spec)) run(spec, command, dryRun);
  if (spec.platform === "linux") {
    console.log("  note: on a machine without a login session, run `loginctl enable-linger $USER` so");
    console.log("        the user's systemd instances start at boot rather than at a graphical login.");
  }
  if (spec.platform === "darwin") {
    console.log("  note: a LaunchAgent starts when you log in to this Mac, not before the login window.");
  }
  console.log("");
  console.log("The Pi SDK runtime now starts at login, so scheduled tasks and Send Later prompts keep");
  console.log("firing with the web server closed and after a reboot. It adopts a runtime that is");
  console.log("already running and never restarts one: stop it yourself with `npm run runtime:stop`.");
  console.log(`Remove: npm run runtime:service uninstall`);
  return 0;
}

function uninstall(spec, dryRun) {
  console.log(`Pi Desk runtime service · uninstall · ${spec.platform} · ${spec.key}`);
  for (const command of serviceUninstallCommands(spec.platform, spec)) run(spec, command, dryRun);
  if (spec.path) {
    let owned = false;
    try {
      owned = readFileSync(spec.path, "utf8").includes(SERVICE_MARKER);
    } catch {
      owned = false;
    }
    if (owned) {
      console.log(`  removing ${spec.path}`);
      if (!dryRun) rmSync(spec.path, { force: true });
    } else if (spec.path && exists(spec.path)) {
      console.log(`  left in place: ${spec.path} is not a file this command wrote.`);
    }
  }
  return 0;
}

function exists(path) {
  try {
    readFileSync(path);
    return true;
  } catch {
    return false;
  }
}

function status(spec) {
  console.log(`Pi Desk runtime service · status · ${spec.platform} · ${spec.key}`);
  console.log(`label: ${spec.label}`);
  if (spec.path) console.log(`unit:  ${spec.path}${exists(spec.path) ? " (written)" : " (not installed)"}`);
  const [command, args] = serviceStatusCommand(spec.platform, spec);
  console.log("");
  const result = spawnSync(command, args, { encoding: "utf8" });
  const out = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  if (out) console.log(out);
  const installed = !spec.path || exists(spec.path);
  console.log("");
  console.log(installed
    ? "The unit is installed; the service manager's output above says whether the runtime is running."
    : "Not installed. \`npm run runtime:service install\` writes it for this checkout.");
  console.log("The runtime is the user's daemon: stop it with `npm run runtime:stop`, never with a signal.");
  return 0;
}

export function runtimeServiceMain(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.action === "help") {
    console.log(HELP);
    return 0;
  }
  const spec = buildSpec(options);
  if (options.action === "print") {
    console.log(`# ${spec.path ?? `${spec.label} (Windows task)`}`);
    console.log(renderUnit(spec));
    return 0;
  }
  if (options.action === "install") return install(spec, options.dryRun);
  if (options.action === "uninstall") return uninstall(spec, options.dryRun);
  if (options.action === "status") return status(spec);
  console.log(HELP);
  return 1;
}

// The entry. Imported by the test, run by npm.
if (process.argv[1] && pathToFileUrl(process.argv[1]) === import.meta.url) {
  process.exitCode = runtimeServiceMain();
}

function pathToFileUrl(path) {
  return new URL(`file://${realpathSync(path)}`).href;
}
