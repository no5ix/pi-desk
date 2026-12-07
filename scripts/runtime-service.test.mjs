import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
  launchdPlist,
  serviceEnv,
  serviceInstallCommands,
  serviceLabel,
  serviceStatusCommand,
  serviceUninstallCommands,
  systemdUnit,
  windowsTaskCommand,
  xmlEscape,
} from "./lib/runtime-service.mjs";
import { SERVICE_MARKER, buildSpec, renderUnit } from "../bin/runtime-service.mjs";

/**
 * The login-time service that brings the Pi SDK runtime (and with it the scheduled-task clock) back
 * after a reboot.
 *
 * What the schedule needs from this file is narrow and load-bearing: a unit that starts the entry
 * script for **this** checkout, an environment in which the runtime can find its own state, and an
 * uninstall that removes exactly the file that was written. What it must never do is wider than
 * that: the runtime is the user's daemon, so nothing here kills one, replaces one, unlinks a socket
 * or deletes an endpoint record (AGENTS §7).
 */

function spec(overrides = {}) {
  return {
    platform: "darwin",
    key: "502048e39f862bd0",
    label: serviceLabel("502048e39f862bd0", "darwin"),
    cwd: "/Users/dev/checkout",
    home: "/Users/dev",
    nodePath: "/Users/dev/.nvm/versions/node/v24.0.0/bin/node",
    entryPath: "/Users/dev/checkout/scripts/runtime-service-entry.mjs",
    logPath: "/Users/dev/.pi/agent/pi-desk/runtime.log",
    projectRoot: "/Users/dev/checkout",
    env: { USER: "dev", PATH: "/usr/bin:/bin" },
    ...overrides,
  };
}

test("the label is per checkout, so two checkouts get two units and neither uninstalls the other", () => {
  assert.equal(serviceLabel("502048e39f862bd0", "darwin"), "com.pi-desk.runtime.502048e39f862bd0");
  assert.equal(serviceLabel("502048e39f862bd0", "linux"), "pi-desk-runtime-502048e39f862bd0.service");
  assert.equal(serviceLabel("502048e39f862bd0", "win32"), "Pi Desk Runtime (502048e39f862bd0)");
  assert.equal(serviceLabel("../weird/key", "linux"), "pi-desk-runtime-..-weird-key.service");
});

test("the service's environment is the one the runtime needs, and nothing invented", () => {
  const env = serviceEnv(spec({ env: { USER: "dev", PATH: "/opt/bin", PI_CODING_AGENT_DIR: "/volumes/agent" } }));
  assert.ok(env.PATH.startsWith("/Users/dev/.nvm/versions/node/v24.0.0/bin"), "a login session has no nvm on PATH; the runtime is started by this node");
  assert.equal(env.PI_RUNTIME_CWD, "/Users/dev/checkout", "the runtime instance is keyed by this checkout");
  assert.equal(env.PI_CODING_AGENT_DIR, "/volumes/agent", "a state directory the user set travels, or the runtime keys itself somewhere the app never reads");
  assert.equal(env.PI_RUNTIME_LOG, "/Users/dev/.pi/agent/pi-desk/runtime.log");
  assert.equal("PI_RUNTIME_STATE_DIR" in env, false, "invented coordinates are how a socket gets keyed to a place nobody looks");
  assert.equal("PI_CODING_AGENT_DIR" in serviceEnv(spec()), false);
});

test("the LaunchAgent runs the entry at login and restarts only a failure", () => {
  const plist = launchdPlist(spec());
  assert.match(plist, /<key>ProgramArguments<\/key>[\s\S]*\/v24\.0\.0\/bin\/node[\s\S]*runtime-service-entry\.mjs/);
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
  // Exiting 0 after adopting a live runtime must not be restarted: a restart loop over a live
  // listener is the socket-stealing outage the runtime's own bind refuses.
  assert.match(plist, /<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>/);
  assert.match(plist, /<key>StandardOutPath<\/key>\s*<string>\/Users\/dev\/\.pi\/agent\/pi-desk\/runtime\.log<\/string>/);
});

test("a path with an ampersand does not corrupt the plist", () => {
  const plist = launchdPlist(spec({ cwd: "/Users/dev/a & b/checkout" }));
  assert.ok(plist.includes("/Users/dev/a &amp; b/checkout"));
  assert.equal(/<string>\/Users\/dev\/a & b/.test(plist), false);
  // Quotes are legal inside a plist string; `&`, `<` and `>` are not.
  assert.equal(xmlEscape('<a & "b">'), '&lt;a &amp; "b"&gt;');
});

test("the systemd unit restarts on failure and stops on a signal the runtime answers", () => {
  const unit = systemdUnit(spec({ platform: "linux" }));
  assert.match(unit, /ExecStart=\/Users\/dev\/\.nvm\/versions\/node\/v24\.0\.0\/bin\/node \/Users\/dev\/checkout\/scripts\/runtime-service-entry\.mjs/);
  assert.match(unit, /Restart=on-failure/);
  assert.match(unit, /KillSignal=SIGTERM/);
  assert.match(unit, /Environment=PI_RUNTIME_CWD="\/Users\/dev\/checkout"/);
  assert.match(unit, /WantedBy=default.target/);
});

test("the Windows task quotes both paths inside /TR", () => {
  const args = windowsTaskCommand(spec({ platform: "win32" }), "install");
  const tr = args[args.indexOf("/TR") + 1];
  assert.equal(tr, `"/Users/dev/.nvm/versions/node/v24.0.0/bin/node" "/Users/dev/checkout/scripts/runtime-service-entry.mjs"`);
  assert.ok(args.includes("/SC") && args.includes("ONLOGON"));
  const uninstall = windowsTaskCommand(spec({ platform: "win32" }), "uninstall");
  assert.deepEqual(uninstall.slice(0, 2), ["schtasks", "/Delete"]);
});

test("install and uninstall name the unit, and never a socket, a record, or a process", () => {
  const darwin = serviceInstallCommands("darwin", { ...spec(), path: "/Users/dev/Library/LaunchAgents/x.plist" });
  assert.deepEqual(darwin[0].args, ["bootstrap", "gui/501", "/Users/dev/Library/LaunchAgents/x.plist"]);
  const linux = serviceInstallCommands("linux", spec({ platform: "linux" }));
  assert.deepEqual(linux.map((entry) => entry.args), [["--user", "daemon-reload"], ["--user", "enable", "--now", "com.pi-desk.runtime.502048e39f862bd0"]]);
  const off = serviceUninstallCommands("darwin", spec());
  assert.deepEqual(off[0].args, ["bootout", "gui/501/com.pi-desk.runtime.502048e39f862bd0"]);
  const all = JSON.stringify([darwin, linux, off, serviceStatusCommand("linux", spec({ platform: "linux" }))]);
  for (const banned of [".sock", "endpoint", "kill", "SIGKILL"]) {
    assert.equal(all.includes(banned), false, `the service never touches ${banned}: only the user stops a runtime`);
  }
});

test("every unit carries the marker uninstall checks for, so it never deletes a file it did not write", () => {
  for (const platform of ["darwin", "linux", "win32"]) {
    assert.ok(renderUnit(spec({ platform })).includes(SERVICE_MARKER), platform);
  }
});

test("the service scripts never kill, unlink, or shut a runtime down over anyone's head", () => {
  const sources = [
    readFileSync(join(import.meta.dirname, "runtime-service-entry.mjs"), "utf8"),
    readFileSync(join(import.meta.dirname, "..", "bin", "runtime-service.mjs"), "utf8"),
    readFileSync(join(import.meta.dirname, "lib", "runtime-service.mjs"), "utf8"),
  ].join("\n");
  // The scan is for code, not for prose: these files explain at length what they refuse to do, and a
  // rule that banned the words would ban the explanation.
  for (const banned of ['"pkill"', '"killall"', '"SIGKILL"', '"runtime.shutdown"', "unlinkSync(", "rmSync(socket"]) {
    assert.equal(sources.includes(banned), false, `${banned} would stop the user's daemon outside their own command`);
  }
  // The entry adopts a live runtime and exits, and it forwards a stop signal it was given - the two
  // ways a service is allowed to relate to a process it did not start.
  assert.match(sources, /probe\.live/);
  assert.match(sources, /child\.kill\(signal\)/);
});

test("the entry script exists, and the spec for this checkout names it", () => {
  const built = buildSpec({ cwd: process.cwd() });
  // `os.platform` is a function. A spec whose platform is that function compares unequal to every
  // platform name, so a Mac gets a systemd unit under ~/.config and launchd never sees a file.
  assert.equal(typeof built.platform, "string", "os.platform() is called, not passed around as a function");
  assert.ok(built.label.includes(built.key), "the unit is named for the runtime instance of this checkout");
  if (built.platform === "darwin") {
    assert.match(built.path, /\/Library\/LaunchAgents\/.+\.plist$/);
    assert.match(renderUnit(built), /<key>Label<\/key>/);
  }
  assert.ok(existsSync(built.entryPath), built.entryPath);
  assert.ok(built.logPath.length > 0);
});
