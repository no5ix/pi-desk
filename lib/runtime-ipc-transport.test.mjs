// The transport, over a real socket. The wire is where the runtime's answers become the web
// process's errors, and every classification that protects a session - "a slow call is not an
// outage", "a 100 MB answer is refused, not buffered", "the caller stopped caring" - lives here.
// These tests drive the actual client against the actual server over a loopback TCP port.
import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";

import {
  RUNTIME_PROTOCOL_VERSION,
  RUNTIME_MAX_REQUEST_BYTES,
  RUNTIME_MAX_RESPONSE_BYTES,
} from "./runtime-protocol.ts";
import {
  RuntimeTransport,
  RuntimeTransportError,
  startRuntimeServer,
  newRuntimeRequestId,
} from "./runtime-ipc.ts";

const TOKEN = "test-token-transport";

async function withServer(handlers, run) {
  const server = await startRuntimeServer({
    token: TOKEN,
    transport: "tcp",
    host: "127.0.0.1",
    port: 0,
    sequence: () => 1,
    handlers: {
      log: () => {},
      onHealth: async () => ({ pid: process.pid, runtimeId: "rt-test", seq: 1 }),
      onInfo: async () => ({ runtimeId: "rt-test", protocol: RUNTIME_PROTOCOL_VERSION }),
      onShutdown: async () => ({ ok: true }),
      onStream: () => () => {},
      ...handlers,
    },
  });
  const transport = new RuntimeTransport({ transport: "tcp", host: "127.0.0.1", port: server.target.port, token: TOKEN });
  try {
    return await run({ server, transport });
  } finally {
    transport.close();
    await server.close();
  }
}

function rpc(method, params = {}) {
  return { id: newRuntimeRequestId(), method, params, protocol: RUNTIME_PROTOCOL_VERSION };
}

test("a slow call times out as `timeout` and leaves the shared transport standing", async () => {
  await withServer({
    onRpc: async (request) => {
      if (request.method === "session.command") {
        await new Promise((resolve) => setTimeout(resolve, 500));
        return "too late";
      }
      return "fast answer";
    },
  }, async ({ transport }) => {
    await assert.rejects(
      () => transport.rpc(rpc("session.command", { sessionId: "s", command: { type: "prompt", message: "x" } }), { timeoutMs: 50 }),
      (error) => {
        assert.ok(error instanceof RuntimeTransportError);
        // `runtime_unavailable` was the old classification: the client tore the SHARED transport
        // down over one slow lease tick, killing the event stream and every other in-flight call,
        // and a mutating call the runtime is still working on was re-sent on the next attempt.
        // A timeout is this request's problem; the connection is not proven dead.
        assert.equal(error.code, "timeout");
        return true;
      },
    );

    // Same transport, immediately usable: the healthy connection survived its late sibling.
    const answer = await transport.rpc(rpc("status"), { timeoutMs: 2_000 });
    assert.equal(answer, "fast answer");
  });
});

test("an abort is `cancelled`, not an outage - and never triggers a mutation replay", async () => {
  await withServer({
    onRpc: async () => {
      await new Promise((resolve) => setTimeout(resolve, 500));
      return "never";
    },
  }, async ({ transport }) => {
    const controller = new AbortController();
    const call = transport.rpc(rpc("session.command", { command: { type: "prompt" } }), { timeoutMs: 5_000, signal: controller.signal });
    setTimeout(() => controller.abort(), 30);
    await assert.rejects(() => call, (error) => {
      assert.ok(error instanceof RuntimeTransportError);
      assert.equal(error.code, "cancelled");
      return true;
    });
  });
});

test("an oversize request is refused by name, and the connection keeps serving", async () => {
  await withServer({
    onRpc: async () => "ok",
  }, async ({ transport, server }) => {
    const huge = "x".repeat(RUNTIME_MAX_REQUEST_BYTES + 1024);
    await assert.rejects(
      () => transport.rpc(rpc("session.command", { blob: huge })),
      (error) => {
        assert.ok(error instanceof RuntimeTransportError);
        assert.equal(error.code, "payload_too_large");
        assert.match(error.message, /over the runtime's .* byte limit/);
        return true;
      },
    );
    // Refusing the body, not the connection: the next call on the same transport answers normally.
    const answer = await transport.rpc(rpc("status"), { timeoutMs: 5_000 });
    assert.equal(answer, "ok");
    assert.ok(server.connectionCount() >= 0);
  });
});

test("every oversize refusal on fresh connections answers by name, never as an outage", async () => {
  // The race the server's drain-then-respond order pins: ending the 413 while the refused body
  // is still arriving lets Node's Connection: close teardown destroy the socket with unread
  // bytes queued - a RST mid-upload. The client's write meets EPIPE and, classified straight
  // as an outage, would tear down the shared transport and replay the mutating call. Measured
  // before the fix: ~35% of these refusals on loopback lost the 413; a run of twelve fresh
  // requests fails that with probability 1 - 0.65^12.
  await withServer({
    onRpc: async () => "ok",
  }, async ({ transport }) => {
    const huge = "x".repeat(RUNTIME_MAX_REQUEST_BYTES + 1024);
    for (let i = 0; i < 12; i += 1) {
      await assert.rejects(
        () => transport.rpc(rpc("session.command", { blob: huge })),
        (error) => {
          assert.ok(error instanceof RuntimeTransportError);
          assert.equal(error.code, "payload_too_large", `refusal ${i}: the answer must arrive even when the server closes mid-upload`);
          return true;
        },
      );
    }
  });
});

test("a peer streaming an unbounded answer is refused at the client's cap", async () => {
  // The server bounds its answers; this cap bounds what a *peer* can push into the web process.
  // A fake endpoint speaks the response shape with a body over the cap - the client must name it
  // `payload_too_large` while it streams, not `Buffer.concat` the whole thing into memory.
  const peer = net.createServer((socket) => {
    // The client destroys the socket the moment the cap is crossed; the peer's pump then meets
    // EPIPE. That is the test passing - the peer must not take the suite down with it.
    socket.on("error", () => { /* the client hung up, as designed */ });
    socket.once("data", () => {
      const declared = RUNTIME_MAX_RESPONSE_BYTES + 4 * 1024 * 1024;
      socket.write(
        "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n"
        + `content-length: ${declared}\r\nx-pi-runtime-seq: 1\r\nx-pi-runtime-protocol: ${RUNTIME_PROTOCOL_VERSION}\r\n\r\n`,
      );
      const chunk = Buffer.alloc(1024 * 1024, 0x61);
      let sent = 0;
      const pump = () => {
        while (sent < declared) {
          const n = Math.min(chunk.length, declared - sent);
          sent += n;
          if (!socket.write(chunk.subarray(0, n))) return void socket.once("drain", pump);
        }
      };
      pump();
    });
  });
  await new Promise((resolve) => peer.listen(0, "127.0.0.1", resolve));
  const port = peer.address().port;
  const transport = new RuntimeTransport({ transport: "tcp", host: "127.0.0.1", port, token: TOKEN });
  try {
    await assert.rejects(
      () => transport.rpc(rpc("status"), { timeoutMs: 10_000 }),
      (error) => {
        assert.ok(error instanceof RuntimeTransportError);
        assert.equal(error.code, "payload_too_large");
        return true;
      },
    );
  } finally {
    transport.close();
    await new Promise((resolve) => peer.close(resolve));
  }
});

test("a torn JSON answer is the runtime being gone, not an `internal` 500", async () => {
  // A runtime killed mid-answer: the client has headers, a content-length, and fewer bytes than
  // promised. Parsing what arrived made `JSON.parse` throw a bare `internal` string, and every
  // route answered `HTTP 500 Unexpected end of JSON input` over a runtime that had just died.
  // The truncation is a transport fact and answers `runtime_unavailable`.
  const peer = net.createServer((socket) => {
    socket.on("error", () => { /* the truncation is the point */ });
    socket.once("data", () => {
      socket.write(
        "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n"
        + `content-length: 500\r\nx-pi-runtime-protocol: ${RUNTIME_PROTOCOL_VERSION}\r\n\r\n`,
      );
      socket.write("{\"ok\":true,\"value\":");
      socket.destroy();
    });
  });
  await new Promise((resolve) => peer.listen(0, "127.0.0.1", resolve));
  const port = peer.address().port;
  const transport = new RuntimeTransport({ transport: "tcp", host: "127.0.0.1", port, token: TOKEN });
  try {
    await assert.rejects(
      () => transport.rpc(rpc("status"), { timeoutMs: 5_000 }),
      (error) => {
        assert.ok(error instanceof RuntimeTransportError);
        assert.equal(error.code, "runtime_unavailable");
        return true;
      },
    );
  } finally {
    transport.close();
    await new Promise((resolve) => peer.close(resolve));
  }
});
