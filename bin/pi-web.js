#!/usr/bin/env node
"use strict";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getUnsupportedNodeVersionMessage, isNodeVersionSupported } = require("./node-version");

if (!isNodeVersionSupported(process.versions.node)) {
  console.error(getUnsupportedNodeVersionMessage(process.versions.node));
  process.exit(1);
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { spawn } = require("child_process");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const path = require("path");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const fs = require("fs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getHelpText, parseLaunchOptions } = require("./pi-web-options");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getNextNodeArgs } = require("./pi-web-node-args");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { wireChildProcessLifecycle } = require("./process-lifecycle");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { checkNetworkExposure } = require("./network-exposure-warning");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { resolveServerPort } = require("./worktree-port");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { resolveNextBin } = require("./next-launch");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { attachReadyHandoff, shouldOpenBrowser } = require("../lib/browser-open.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { rotatePreviewSecrets, getRotationWarning } = require("./rotate-preview-secrets");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { keepAliveArgs } = require("./keep-alive");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { applyServerMemoryEnv } = require("./server-flags");

function writeStderr(message) {
  fs.writeSync(process.stderr.fd, `${message}\n`);
}

function writeStdout(message) {
  fs.writeSync(process.stdout.fd, `${message}\n`);
}

let launchOptions;
try {
  launchOptions = parseLaunchOptions();
} catch (error) {
  writeStderr(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

if (launchOptions.help) {
  writeStdout(getHelpText());
  process.exit(0);
}

const { hostname, openBrowser, portRequested } = launchOptions;
const wantOpen = openBrowser && shouldOpenBrowser(process.env);

const exposure = checkNetworkExposure(hostname);
if (exposure) console.warn(exposure.message);
if (exposure?.fatal) process.exit(1);

const pkgDir = path.join(__dirname, "..");
const nextDir = path.join(pkgDir, ".next");

// Resolve next's CLI entry directly to avoid relying on .bin symlinks (which
// may not exist when installed via npx). A checkout with no installed
// dependencies says so with the fix, not a loader stack. bin/next-launch.js.
let nextBin;
try {
  nextBin = resolveNextBin(pkgDir);
} catch (error) {
  writeStderr(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

if (!fs.existsSync(nextDir)) {
  writeStderr(`Build artifacts not found in ${nextDir}. Run \`npm run build\` in ${pkgDir}, then start the server again.`);
  process.exit(1);
}

// Replace the published preview-mode secrets with fresh random values so the
// previewModeId baked into the npm tarball cannot be used to skip the proxy
// (via the x-prerender-revalidate header). Must happen before `next start`.
const rotation = rotatePreviewSecrets(nextDir);
if (!rotation.ok) {
  console.warn(getRotationWarning(rotation.reason));
}

async function main() {
  // A port the user named is used as named, and an occupied one is an honest failure.
  // With nothing named, the server takes the first free port from 30141 — the rule every
  // other entry point follows (bin/worktree-port.js).
  let port;
  try {
    port = portRequested ? launchOptions.port : await resolveServerPort({ env: process.env, host: hostname });
  } catch (error) {
    writeStderr(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  console.log(`[pi-web] server port: ${port} · ${portRequested ? "as requested" : "first free port from 30141"}`);

  const nextArgs = ["start", "-p", port];
  nextArgs.push("-H", hostname);
  // The published app is served by this line, so the keep-alive window that keeps a
  // browser's reused socket from being refused (and the worker from calling that offline)
  // is set here too. See bin/keep-alive.js.
  nextArgs.push(...keepAliveArgs(process.env));

  // Always run next's JS entry with node directly — avoids .bin symlink issues
  // and path-with-spaces problems on Windows when shell: true is used.
  const child = spawn(process.execPath, getNextNodeArgs(nextBin, nextArgs), {
    cwd: pkgDir,
    stdio: ["inherit", "pipe", "inherit"],
    // The heap ceiling every entry point sets (bin/server-flags.js): the published
    // app runs every session in this one process, and a ceiling is what makes the
    // byte caps in lib/session-reader.ts and lib/idle-session-cap.ts mean
    // "collect at a budget" instead of "grow until the machine says stop".
    env: applyServerMemoryEnv(
      { ...process.env, PI_WEB_HOSTNAME: hostname, PI_WEB_VERBOSE: launchOptions.verbose ? "1" : "0" },
      "start",
    ),
  });
  attachReadyHandoff(child.stdout, { port, wantOpen });
  wireChildProcessLifecycle(child);
}

main().catch((error) => {
  writeStderr(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
