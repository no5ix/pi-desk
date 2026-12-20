import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";

import { guardSocket } from "./socket-guard.ts";

function guardedError(code, message = code) {
  const socket = new EventEmitter();
  let destroyed = false;
  socket.destroy = () => { destroyed = true; };
  const records = [];
  guardSocket(socket, "client", (text, level) => records.push({ text, level }));
  const error = Object.assign(new Error(message), { code });
  socket.emit("error", error);
  return { records, destroyed };
}

test("expected gateway peer disconnects are debug events", () => {
  // The codes are the crash policy's own "a peer hung up" list: a browser refresh and an HMR
  // reconnect reset (ECONNRESET/EPIPE), a Windows peer abort (ECONNABORTED), a socket destroyed
  // under a write (ENOTSOCK). One classification, shared with runtime/crash-policy.ts.
  for (const code of ["ECONNRESET", "EPIPE", "ECONNABORTED", "ENOTSOCK"]) {
    const { records, destroyed } = guardedError(code, "read " + code);
    assert.equal(records.length, 1);
    assert.equal(records[0].level, "DEBUG");
    assert.match(records[0].text, new RegExp(code));
    assert.equal(destroyed, true);
  }
});

test("unexpected gateway socket errors remain warnings", () => {
  const { records, destroyed } = guardedError("ECONNREFUSED", "connect ECONNREFUSED");
  assert.equal(records.length, 1);
  assert.equal(records[0].level, "WARN");
  assert.match(records[0].text, /ECONNREFUSED/);
  assert.equal(destroyed, true);
});
