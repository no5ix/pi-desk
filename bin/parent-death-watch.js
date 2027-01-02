"use strict";
// A gateway-owned Next.js server must not outlive the runtime that started it.
//
// The runtime's gateway (`runtime/gateway.ts`) spawns its launcher detached, in
// its own process group, with the launcher's stdin a pipe the gateway holds
// open and never writes to. A graceful runtime shutdown stops the server
// through the gateway, and a Ctrl-C reaches the launcher directly - but a death
// that skips every shutdown handler (the V8 heap-exhaustion abort, SIGKILL, an
// OOM killer) closes the pipe's write end with it, and a detached child would
// otherwise survive its parent by design. The measured orphan: a `next dev`
// still holding its port and 1.5 GB of heap long after the runtime that started
// it had died of heap exhaustion, with nothing left to stop it.
//
// So the launcher watches its own stdin: an EOF on a piped stdin that the
// environment marks as gateway-owned means the owner is gone, and the launcher
// stops the Next.js process it supervises with it.
//
// The watch arms only for a gateway-owned launcher whose stdin can carry the
// owner's death: a pipe or a socketpair (libuv hands a child's stdio "pipe" to a
// socketpair on some platforms - a socket on macOS - and to a real pipe on
// others). `npm run dev` from a terminal has a TTY or /dev/null there, and a
// character device or regular file says nothing about the parent - reading one
// to EOF would be an immediate false death signal.

// eslint-disable-next-line @typescript-eslint/no-require-imports
const fs = require("node:fs");

/** The env key the gateway sets on a launcher it owns. */
const GATEWAY_OWNED_ENV = "PI_WEB_GATEWAY_OWNED";

function isGatewayOwned(env = process.env) {
  return env[GATEWAY_OWNED_ENV] === "1";
}

function stdinIsPipeOrSocket(stdinFd = 0) {
  try {
    const stats = fs.fstatSync(stdinFd);
    return stats.isFIFO() || stats.isSocket();
  } catch {
    return false;
  }
}

/**
 * Watch stdin for the owner's death. `onDeath` runs once when a gateway-owned
 * launcher's piped stdin reaches EOF (or errors). Returns a stop function; a
 * launcher that was not started by a gateway, or whose stdin is not a pipe,
 * gets a no-op.
 *
 * The watch must not outlive the process that armed it, and it must not block
 * that process from leaving: `process.exit()` runs the event loop to completion
 * before `_exit`, and this watch's read of the owner's stdin is a request that
 * never completes while the owner (the gateway) is alive. The measured shape:
 * a gateway-owned launcher that takes the stop signal, cleans up, prints its
 * exit log - and then sits in state `S` forever, exit handler run, `_exit`
 * never reached, the parent's `exit` event never delivered, because the
 * pending `fs.read(0)` keeps the exit-time loop drain spinning. Everything
 * above it inherits the stall: the gateway's `stopNext` never sees the
 * launcher's `exit`, falls through its grace, and `npm run dev:lan` /
 * `npm run ns:stop` waits the full 10s SIGKILL ladder for a process that
 * already decided to die. So the watch closes its fd on the process's own
 * `exit` (and on stop): the drain's only pending request completes
 * immediately and `_exit` runs.
 */
function startParentDeathWatch({ onDeath, env = process.env, stdinFd = 0 } = {}) {
  if (!isGatewayOwned(env)) return () => {};
  if (!stdinIsPipeOrSocket(stdinFd)) return () => {};
  let stopped = false;
  let fired = false;
  const buffer = Buffer.alloc(1);
  const read = () => {
    if (stopped || fired) return;
    fs.read(stdinFd, buffer, 0, 1, null, (error, bytesRead) => {
      if (stopped || fired) return;
      if (error || bytesRead === 0) {
        fired = true;
        onDeath?.();
        return;
      }
      read();
    });
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    // Completes the pending read (EBADF) so an in-flight `process.exit()` loop
    // drain is not left spinning on it forever.
    try {
      fs.closeSync(stdinFd);
    } catch {
      // already closed
    }
  };
  read();
  process.on("exit", stop);
  return stop;
}

module.exports = { GATEWAY_OWNED_ENV, isGatewayOwned, startParentDeathWatch, stdinIsPipeOrSocket };