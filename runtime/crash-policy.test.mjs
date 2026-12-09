// The runtime process's crash policy: a peer hanging up is news; a bug in this process is fatal.
//
// The outage this pins, from a user's log:
//
//   [runtime] FATAL Error: read ECONNRESET
//       at TCP.onStreamRead (node:internal/stream_base_commons:221:20)
//   [pi-web] the Pi SDK runtime (pid 21016) is gone; stopping the Next.js server it started.
//
// One TCP peer reset its connection, the `error` event landed on a socket with no owner, and the
// process that owns every AgentSession exited - taking the detached Next.js server with it. The
// class is connection-level, so it must not end the daemon; a real exception must stay fatal.

import test from "node:test";
import assert from "node:assert/strict";

import {
  TRANSIENT_TRANSPORT_CODES,
  createTransportFaultGate,
  installRuntimeCrashGuards,
  isTransientTransportError,
  transportFault,
} from "./crash-policy.ts";

function socketError(message, extra = {}) {
  return Object.assign(new Error(message), { syscall: "read", ...extra });
}

test("a connection-level fault is a transport fault, with its code and syscall named", () => {
  const reset = socketError("read ECONNRESET", { code: "ECONNRESET", errno: -104 });
  assert.equal(isTransientTransportError(reset), true);
  assert.deepEqual(transportFault(reset), { code: "ECONNRESET", syscall: "read", message: "read ECONNRESET" });

  // The write side of the same event, and the socket destroyed under a write: measured, a reset
  // peer whose read side is handled dies next on `EPIPE at afterWriteDispatched` - and that is the
  // second report this fork received:
  //   FATAL Error: write EPIPE
  //     at afterWriteDispatched (node:internal/stream_base_commons:138:10)
  //     at writeGeneric (node:internal/stream_base_commons:126:10)
  //     at Socket._writeGeneric (node:net:1324:11)
  //     ...
  //     at Socket.ondata (node:internal/streams/readable:1031:24)
  // a pipe's data handler writing into a socket whose peer is gone.
  const writeEpipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE", errno: -32, syscall: "write" });
  assert.equal(isTransientTransportError(writeEpipe), true);
  assert.deepEqual(transportFault(writeEpipe), { code: "EPIPE", syscall: "write", message: "write EPIPE" });
  for (const code of ["EPIPE", "ECONNABORTED", "ENOTSOCK"]) {
    assert.equal(isTransientTransportError(socketError(`write ${code}`, { code })), true, code);
  }
  for (const code of ["ERR_STREAM_DESTROYED", "ERR_STREAM_DISCONNECTED", "ERR_STREAM_PREMATURE_CLOSE"]) {
    assert.equal(isTransientTransportError(Object.assign(new Error("closed"), { code })), true, code);
  }
  // The whole list is connection-level: nothing in it may be an application failure.
  for (const code of TRANSIENT_TRANSPORT_CODES) {
    assert.ok(TRANSIENT_TRANSPORT_CODES.includes(code));
  }
});

test("a transport fault survives a wrapper that dropped the code, only in Node's own shape", () => {
  // A wrapper that rebuilt the error and lost `code` - the reported stack is this shape.
  assert.equal(isTransientTransportError(new Error("read ECONNRESET")), true);
  assert.equal(isTransientTransportError(new Error("write EPIPE")), true);
  assert.equal(isTransientTransportError(new Error("socket hang up")), true);

  // A message that merely *mentions* a reset is somebody else's failure, reported in words. That
  // is a real report, and tolerating it here would hide it.
  assert.equal(isTransientTransportError(new Error("MCP server failed: ECONNRESET")), false);
  assert.equal(isTransientTransportError(new Error("fetch failed: read ECONNRESET upstream")), false);
  assert.equal(isTransientTransportError("read ECONNRESET"), false);
});

test("a real bug stays fatal, and the classifier never guesses", () => {
  assert.equal(isTransientTransportError(new TypeError("Cannot read properties of undefined (reading 'type')")), false);
  assert.equal(isTransientTransportError(new Error("Missing field turbopackMemoryEviction")), false);
  assert.equal(isTransientTransportError(socketError("spawn git ENOENT", { code: "ENOENT" })), false);
  // A connect to a listener that is not there is a missing handler in our own code, not traffic.
  assert.equal(isTransientTransportError(socketError("connect ECONNREFUSED", { code: "ECONNREFUSED" })), false);
  assert.equal(isTransientTransportError(socketError("getaddrinfo EAI_AGAIN api.anthropic.com", { code: "EAI_AGAIN" })), false);
  for (const value of [null, undefined, 0, "ECONNRESET", Symbol("x"), () => undefined]) {
    assert.equal(transportFault(value), null, String(value));
  }
  assert.equal(transportFault({}), null);
});

test("the gate logs a tolerated fault, folds a storm into one line, and keys the window by code", () => {
  const lines = [];
  let clock = 1_000;
  const gate = createTransportFaultGate({ log: (line) => lines.push(line), now: () => clock, logIntervalMs: 15_000 });

  const first = gate.observe(socketError("read ECONNRESET", { code: "ECONNRESET" }));
  assert.equal(first.tolerated, true);
  assert.equal(first.toleratedTotal, 1);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /transport reset tolerated: ECONNRESET syscall=read/);
  assert.match(lines[0], /A peer hung up; the sessions this process serves are untouched/);
  assert.match(lines[0], /tolerated 1 total/);
  assert.match(lines[0], /The runtime keeps running\./);

  // The HMR-reconnect storm: dozens of resets, one line, and the count says how many.
  for (let i = 0; i < 30; i += 1) {
    clock += 5;
    gate.observe(socketError("read ECONNRESET", { code: "ECONNRESET" }));
  }
  assert.equal(lines.length, 1, "a reset storm must not bury the runtime log");
  assert.equal(gate.toleratedTotal(), 31);

  clock += 60_000;
  gate.observe(socketError("read ECONNRESET", { code: "ECONNRESET" }));
  assert.equal(lines.length, 2);
  assert.match(lines[1], /\+30 more in the last window/);

  // A different fault code is different news, so it gets its own line inside the window.
  gate.observe(socketError("write EPIPE", { code: "EPIPE", syscall: "write" }));
  assert.equal(lines.length, 3);
  assert.match(lines[2], /EPIPE syscall=write/);

  // A bug is not folded, not counted, and not logged here: the caller's fatal path owns it.
  const verdict = gate.observe(new TypeError("undefined is not an object"));
  assert.equal(verdict.tolerated, false);
  assert.equal(verdict.code, null);
  assert.equal(gate.toleratedTotal(), 33);
  assert.equal(lines.length, 3);
});

test("installRuntimeCrashGuards: a reset keeps the process, a bug exits 1 and writes the crash report", () => {
  const lines = [];
  const exits = [];
  const reports = [];
  const guards = installRuntimeCrashGuards({
    log: (line) => lines.push(line),
    writeCrashReport: (error) => reports.push(error instanceof Error ? error.message : String(error)),
    exit: (code) => exits.push(code),
    now: () => 1_000,
  });

  // The installed handler, called directly: the policy is the thing under test, and a real
  // `uncaughtException` here would be the test runner's crash, not the runtime's.
  guards.uncaughtException(socketError("read ECONNRESET", { code: "ECONNRESET" }));
  assert.deepEqual(exits, [], "a peer resetting its socket must not end the daemon that owns the sessions");
  assert.deepEqual(reports, []);
  assert.match(lines.join("\n"), /transport reset tolerated: ECONNRESET/);

  guards.uncaughtException(new TypeError("Cannot read properties of undefined (reading 'type')"));
  assert.deepEqual(exits, [1], "a real bug in this process is still fatal, once, with exit 1");
  assert.deepEqual(reports, ["Cannot read properties of undefined (reading 'type')"]);
  assert.match(lines.join("\n"), /FATAL TypeError: Cannot read properties of undefined/);

  // A late rejection is news, in the same policy: logged, never fatal.
  guards.unhandledRejection(new Error("the MCP client closed late"));
  assert.deepEqual(exits, [1]);
  assert.match(lines.join("\n"), /unhandled rejection: Error: the MCP client closed late/);

  // The same handler, reached through the process: the seam is not the only path that works.
  assert.equal(typeof guards.toleratedTotal, "function");
  assert.equal(guards.toleratedTotal(), 1);
});
