// The transport under the runtime protocol: JSON requests, SSE events, over a local socket.
//
// One transport, chosen for three properties:
//
//   - **local by construction.** A Unix domain socket has no address to reach over a network
//     and its mode is a file permission (0600). Where a socket path cannot fit the operating
//     system's limit (the `sun_path` field is 104 bytes on macOS, and the packaged app's
//     `TMPDIR` is long) the runtime binds 127.0.0.1 with a token, and nothing binds a
//     routable address - ever.
//   - **streaming.** Agent events are an unbounded ordered stream, and SSE over plain HTTP is
//     what the app already speaks to the browser; the runtime's `/stream` is the same shape,
//     with a sequence number per frame.
//   - **no new dependency.** `node:http` and `node:net` are the whole implementation, so the
//     runtime process adds nothing to install, and the desktop payload stays as it is.
//
// Both sides are here: `createRuntimeServer()` runs in the runtime process, `RuntimeTransport`
// in the web process and in the supervisor's scripts. Keeping them together is what makes the
// framing impossible to drift.

import { randomUUID } from "node:crypto";
import { chmodSync } from "node:fs";
import {
  Agent,
  createServer,
  request as httpRequest,
  type ClientRequest,
  type ClientRequestArgs,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { Socket } from "node:net";

import {
  RUNTIME_MAX_REQUEST_BYTES,
  RUNTIME_MAX_RESPONSE_BYTES,
  RUNTIME_PROTOCOL_VERSION,
  RUNTIME_REQUEST_TIMEOUT_MS,
  RUNTIME_STREAM_HEARTBEAT_MS,
  RUNTIME_STREAM_MAX_PENDING_BYTES,
  isRuntimeMethod,
  runtimeError,
  type RuntimeEventFrame,
  type RuntimeErrorInfo,
  type RuntimeRequest,
  type RuntimeResponse,
  type RuntimeTransportKind,
} from "./runtime-protocol.ts";

export const RUNTIME_TOKEN_HEADER = "x-pi-runtime-token";
export const RUNTIME_PROTOCOL_HEADER = "x-pi-runtime-protocol";

export interface RuntimeEndpointTarget {
  transport: RuntimeTransportKind;
  socketPath?: string;
  host?: string;
  port?: number;
  token: string;
}

/** An error the web process can name: unavailable, incompatible, cancelled, not "socket hang up". */
export class RuntimeTransportError extends Error {
  // Declared fields, assigned in the constructor: a constructor parameter property is not
  // erasable syntax, and the app's test suite loads this module with
  // `node --experimental-strip-types`, which refuses it.
  readonly code: RuntimeErrorInfo["code"];
  readonly data?: Record<string, unknown>;

  constructor(message: string, code: RuntimeErrorInfo["code"] = "runtime_unavailable", data?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.data = data;
    this.name = "RuntimeTransportError";
  }
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

export interface RuntimeServerHandlers {
  /** A one-shot call. The signal fires when the client hung up or the request timed out. */
  onRpc(request: RuntimeRequest, context: { signal: AbortSignal; seq: number }): Promise<unknown>;
  /** Health: identity and counters only, so a monitor can poll it cheaply. */
  onHealth(): Promise<unknown>;
  /** Identity, protocol and version: the handshake a client verifies before it trusts a runtime. */
  onInfo(): Promise<unknown>;
  /** An operator (or the supervisor) asked the runtime to stop. */
  onShutdown(): Promise<unknown>;
  /** One live event stream. `send` pushes frames; `close` ends it. */
  onStream(options: {
    sessionIds: string[];
    since: number | null;
    lastEventId: number | null;
    signal: AbortSignal;
    send(frame: RuntimeEventFrame): void;
    close(reason?: string): void;
  }): () => void;
  log?(message: string): void;
}

export interface RunningRuntimeServer {
  readonly server: Server;
  /** Where it is reachable, for the endpoint record. */
  readonly target: RuntimeEndpointTarget;
  /** Open event streams, for a graceful shutdown. */
  readonly streams: Set<() => void>;
  connectionCount(): number;
  close(): Promise<void>;
}

export interface StartRuntimeServerOptions {
  token: string;
  handlers: RuntimeServerHandlers;
  transport: RuntimeTransportKind;
  socketPath?: string;
  host?: string;
  port?: number;
  /** The runtime's sequence position, stamped onto every response. */
  sequence(): number;
}

/** Start the runtime's listener. Resolves once the socket is bound and accepting. */
export async function startRuntimeServer(options: StartRuntimeServerOptions): Promise<RunningRuntimeServer> {
  const { token, transport } = options;
  const streams = new Set<() => void>();
  let connections = 0;
  let closing = false;

  const server = createServer((req, res) => {
    // The handler is async and reaches into user-controlled frames (`new URL(req.url)`, a
    // JSON.stringify of whatever a handler returned). An uncaught throw inside it used to answer
    // nothing at all: the client sat on the socket for its whole 120 s timeout, and the runtime
    // logged a rejection nobody could act on. The catch turns that into an instant 500.
    void handleServerRequest(req, res, options, streams).catch((error: unknown) => {
      options.handlers.log?.(`the runtime refused a request: ${error instanceof Error ? error.message : String(error)}`);
      if (res.headersSent) { try { res.destroy(); } catch { /* already gone */ } return; }
      try {
        writeJson(res, 500, {
          ok: false,
          error: runtimeError("internal", "the runtime failed to handle the request"),
          protocol: RUNTIME_PROTOCOL_VERSION,
          runtimeId: "",
          seq: 0,
        });
      } catch { /* the socket is gone; the client's own timeout answers */ }
    });
  });

  // A slow-client guard, the Node defaults being unbounded on a local socket: a peer that opens
  // a connection and trickles a body pins a 64 MB slot open. These clocks bound the request
  // receipt only; the event stream is a completed GET request and is not touched.
  server.requestTimeout = 130_000;
  server.headersTimeout = 15_000;

  server.on("connection", (socket: Socket) => {
    connections += 1;
    socket.on("close", () => { connections -= 1; });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => { server.removeListener("listening", onListening); reject(error); };
    const onListening = () => { server.removeListener("error", onError); resolve(); };
    server.once("error", onError);
    server.once("listening", onListening);
    if (transport === "unix") server.listen({ path: options.socketPath });
    else server.listen({ host: options.host ?? "127.0.0.1", port: options.port ?? 0 });
  });

  if (transport === "unix" && options.socketPath) {
    // The socket is a secret-bearing endpoint: only this user may connect to it.
    try {
      chmodSync(options.socketPath, 0o600);
    } catch {
      // A filesystem without permission bits: the token still guards it.
    }
  }

  const address = server.address();
  const target: RuntimeEndpointTarget = transport === "unix"
    ? { transport: "unix", socketPath: options.socketPath, token }
    : { transport: "tcp", host: "127.0.0.1", port: typeof address === "object" && address ? address.port : options.port, token };

  return {
    server,
    target,
    streams,
    connectionCount: () => connections,
    async close() {
      if (closing) return;
      closing = true;
      for (const close of [...streams]) {
        try { close(); } catch { /* the stream is already gone */ }
      }
      streams.clear();
      // End the listeners; sockets already open are closed, because a graceful runtime
      // shutdown means its clients must reconnect elsewhere, not be drained forever.
      await new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
        const guard = setTimeout(resolve, 3_000);
        guard.unref();
      });
    },
  };
}

async function handleServerRequest(
  req: IncomingMessage,
  res: ServerResponse,
  options: StartRuntimeServerOptions,
  streams: Set<() => void>,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const { handlers, token } = options;
  const seq = options.sequence();

  if (req.method === "GET" && url.pathname === "/health") {
    writeJson(res, 200, await handlers.onHealth().catch((error) => ({
      ok: false, message: error instanceof Error ? error.message : String(error),
    })));
    return;
  }

  // Everything that can act is authenticated: a socket in a directory the user owns, plus a
  // token in a 0600 file, plus a constant-time compare. A browser page cannot read either.
  if (!tokenMatches(req.headers[RUNTIME_TOKEN_HEADER], token)) {
    writeJson(res, 401, { ok: false, error: runtimeError("unauthorized", "the runtime token is missing or wrong"), protocol: RUNTIME_PROTOCOL_VERSION, runtimeId: "", seq }, RUNTIME_PROTOCOL_HEADER);
    return;
  }

  if (req.method === "GET" && url.pathname === "/info") {
    writeJson(res, 200, await handlers.onInfo().catch((error) => ({
      ok: false, error: runtimeError("internal", error instanceof Error ? error.message : String(error)),
    })), RUNTIME_PROTOCOL_HEADER);
    return;
  }

  if (req.method === "GET" && url.pathname === "/stream") {
    openEventStream(req, res, url, handlers, streams);
    return;
  }

  if (req.method === "POST" && url.pathname === "/shutdown") {
    const value = await handlers.onShutdown();
    writeJson(res, 200, { ok: true, value, protocol: RUNTIME_PROTOCOL_VERSION, runtimeId: "", seq });
    return;
  }

  if (req.method === "POST" && url.pathname === "/rpc") {
    // A declared oversize body is refused before a single byte is buffered - and the refusal is
    // *written* before the socket dies. Destroying the request first killed the pending 413 in
    // the socket buffer: the client saw ECONNRESET, classified it an outage, and (for a mutating
    // method) re-sent the same oversized body. That loop is how a big image paste became a
    // 503 "outage" that repeated the upload.
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > RUNTIME_MAX_REQUEST_BYTES) {
      refuseOversizeRequest(req, res, seq, `the request declares ${declared} bytes, over the runtime's ${RUNTIME_MAX_REQUEST_BYTES} byte limit`);
      return;
    }
    let body: string;
    try {
      body = await readBody(req, RUNTIME_MAX_REQUEST_BYTES);
    } catch (error) {
      const tooLarge = (error as { code?: string }).code === "payload_too_large";
      if (tooLarge) {
        refuseOversizeRequest(req, res, seq, `a request body over ${RUNTIME_MAX_REQUEST_BYTES} bytes is refused`);
        return;
      }
      writeJson(res, 400, {
        ok: false,
        error: runtimeError("bad_request", error instanceof Error ? error.message : String(error)),
        protocol: RUNTIME_PROTOCOL_VERSION,
        runtimeId: "",
        seq,
      });
      return;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("request timed out")), RUNTIME_REQUEST_TIMEOUT_MS);
    timer.unref?.();
    const hangUp = () => controller.abort(new Error("the client hung up"));
    req.on("aborted", hangUp);
    res.on("close", hangUp);

    let parsed: unknown;
    try {
      parsed = JSON.parse(body) as unknown;
    } catch {
      clearTimeout(timer);
      writeJson(res, 400, { ok: false, error: runtimeError("bad_request", "the request body is not JSON"), protocol: RUNTIME_PROTOCOL_VERSION, runtimeId: "", seq });
      return;
    }
    const request = parsed as Partial<RuntimeRequest>;
    let response: RuntimeResponse;
    if (!isRuntimeMethod(request.method)) {
      response = {
        ok: false,
        error: runtimeError("unknown_method", `the runtime does not answer ${String(request.method)}`),
        protocol: RUNTIME_PROTOCOL_VERSION,
        runtimeId: "",
        seq,
      };
    } else if (typeof request.protocol === "number" && request.protocol !== RUNTIME_PROTOCOL_VERSION) {
      response = {
        ok: false,
        error: runtimeError("protocol_mismatch", `the runtime speaks protocol ${RUNTIME_PROTOCOL_VERSION}, the client asked for ${request.protocol}`),
        protocol: RUNTIME_PROTOCOL_VERSION,
        runtimeId: "",
        seq,
      };
    } else {
      try {
        const value = await handlers.onRpc(
          { method: request.method, params: request.params, key: request.key, protocol: RUNTIME_PROTOCOL_VERSION },
          { signal: controller.signal, seq },
        );
        response = { ok: true, value, protocol: RUNTIME_PROTOCOL_VERSION, runtimeId: "", seq: options.sequence() };
      } catch (error) {
        response = {
          ok: false,
          error: toRuntimeError(error, controller.signal),
          protocol: RUNTIME_PROTOCOL_VERSION,
          runtimeId: "",
          seq: options.sequence(),
        };
      }
    }
    clearTimeout(timer);
    req.removeListener("aborted", hangUp);
    const json = JSON.stringify(response);
    if (Buffer.byteLength(json) > RUNTIME_MAX_RESPONSE_BYTES) {
      writeJson(res, 507, {
        ok: false,
        error: runtimeError("payload_too_large", `the answer is ${Buffer.byteLength(json)} bytes, over the runtime's ${RUNTIME_MAX_RESPONSE_BYTES} byte limit`),
        protocol: RUNTIME_PROTOCOL_VERSION,
        runtimeId: "",
        seq,
      });
      return;
    }
    writeJson(res, 200, response, RUNTIME_PROTOCOL_HEADER);
    return;
  }

  writeJson(res, 404, { ok: false, error: runtimeError("bad_request", `no runtime route ${req.method} ${url.pathname}`), protocol: RUNTIME_PROTOCOL_VERSION, runtimeId: "", seq });
}

/**
 * Refuse a body the runtime will not read, and make the refusal *arrive*: the 413 is flushed and
 * the socket is closed cleanly (`Connection: close`, body drained), never destroyed. Destroying
 * from the flush callback sends a RST that discards the response sitting in the socket's own
 * buffer: measured, the client read an `ECONNRESET`, classified it an outage, and (for a mutating
 * method) re-sent the same oversized body. That loop is how a big image paste became a 503
 * "outage" that repeated the upload. `req.resume()` drains the body being refused, so the close
 * is a FIN and the client's own agent retires the connection after reading the answer.
 *
 * The order is load-bearing: headers first, `res.end()` only on the drained request's `"end"`.
 * Finishing the response while the body is still arriving triggers Node's own Connection: close
 * teardown, which destroys the socket with unread bytes queued - a RST mid-upload, ~35% of
 * refusals lost their answer on loopback, and the client's write met EPIPE. The client-side
 * transport likewise gives a mid-write EPIPE/ECONNRESET one close cycle to deliver a buffered
 * answer before classifying the refusal an outage.
 */
function refuseOversizeRequest(req: IncomingMessage, res: ServerResponse, seq: number, message: string): void {
  const json = JSON.stringify({
    ok: false,
    error: runtimeError("payload_too_large", message),
    protocol: RUNTIME_PROTOCOL_VERSION,
    runtimeId: "",
    seq,
  });
  res.writeHead(413, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(json),
    "Cache-Control": "no-store",
    "Connection": "close",
  });
  // Finish the response only after the refused body has fully drained. Ending the response
  // while the request is still arriving hands the socket to Node's own Connection: close
  // teardown, which destroys it with unread bytes in the queue: a RST lands mid-upload, the
  // client's write meets EPIPE, and the 413 sitting in the client's receive buffer is
  // discarded - measured ~35% on loopback, where the refused 1 MB image paste then became a
  // `runtime_unavailable` outage that replays the mutating call. Drained body, then flush:
  // Node closes cleanly (FIN) once the flushed answer has been delivered.
  req.resume();
  req.on("end", () => {
    try { res.end(json); } catch { /* already gone */ }
  });
  // A body that never finishes arriving must not hold the socket open forever.
  setTimeout(() => {
    try { res.destroy(); } catch { /* already gone */ }
  }, 15_000).unref?.();
}

function openEventStream(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  handlers: RuntimeServerHandlers,
  streams: Set<() => void>,
): void {
  const sessionIds = (url.searchParams.get("session") ?? "").split(",").map((id) => id.trim()).filter(Boolean);
  const sinceRaw = url.searchParams.get("since");
  const since = sinceRaw === null ? null : Number(sinceRaw);
  const lastEventIdRaw = req.headers["last-event-id"];
  const lastEventId = typeof lastEventIdRaw === "string" && lastEventIdRaw.trim() ? Number(lastEventIdRaw) : null;

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  // Force the headers out: the client is waiting for the first frame.
  res.write(":\n\n");

  const controller = new AbortController();
  const abort = () => controller.abort(new Error("the client disconnected"));
  req.on("aborted", abort);
  req.on("close", abort);
  res.on("close", abort);

  let closed = false;
  // The replay window is up to RUNTIME_REPLAY_MAX_BYTES of frames written in one synchronous
  // burst, and a backgrounded phone stops draining its socket for minutes. `res.write` without a
  // drain check is Node's unbounded write queue: the retained bytes are the runtime's, and the
  // runtime is the long-lived process that owns every agent. So the text goes through a bounded
  // queue: a consumer that cannot keep up is closed, and closing is the repair - the client's
  // reconnect asks `?since=` and replays from the window, exactly as after any disconnect. The
  // SSE text of a frame is built once per stream, not once per listener.
  const queue: string[] = [];
  let queuedBytes = 0;
  let draining = false;
  const drain = () => {
    if (draining || closed) return;
    draining = true;
    while (queue.length > 0) {
      const text = queue.shift()!;
      queuedBytes -= text.length;
      if (!res.write(text)) break;
    }
    draining = false;
  };
  const send = (frame: RuntimeEventFrame) => {
    if (closed) return;
    const text = `id: ${frame.seq}\ndata: ${JSON.stringify(frame)}\n\n`;
    if (queuedBytes + text.length > RUNTIME_STREAM_MAX_PENDING_BYTES) {
      close("the event consumer is too slow");
      return;
    }
    queue.push(text);
    queuedBytes += text.length;
    drain();
  };
  const close = (reason?: string) => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    req.removeListener("aborted", abort);
    req.removeListener("close", abort);
    res.removeListener("drain", drain);
    streams.delete(release);
    try { unsubscribe(); } catch { /* already released */ }
    try {
      // The last words of a stream, written past the `closed` guard of `send` (this runs after
      // `closed = true`): a client that reads a named `runtime_shutdown` knows the stream ended
      // because the runtime ended, not because the socket rotted. It is flushed to the kernel
      // socket before `res.end()` because the runtime's graceful stop publishes the shutdown
      // event first and the queue drains it; this direct write covers the close-first paths.
      if (reason) res.write(`id: -1\ndata: ${JSON.stringify({ seq: -1, runtimeId: "", sessionId: "*", type: "runtime_shutdown", at: Date.now(), payload: { reason } })}\n\n`);
    } catch {
      // The socket is gone; the client will notice.
    }
    res.end();
  };
  let unsubscribe = () => {};
  const release = () => {
    try { unsubscribe(); } catch { /* already released */ }
    close("the runtime closed the stream");
  };
  streams.add(release);

  unsubscribe = handlers.onStream({
    sessionIds,
    since: Number.isFinite(since as number) ? since : null,
    lastEventId: Number.isFinite(lastEventId as number) ? lastEventId : null,
    signal: controller.signal,
    send,
    close,
  });

  const heartbeat = setInterval(() => {
    if (closed) return;
    try {
      // A heartbeat is a liveness comment, not data: it joins the queue when the queue is live
      // (order preserved) and is written straight through when the queue is empty.
      if (queue.length > 0) return;
      res.write(":\n\n");
    } catch {
      close("socket write failed");
    }
  }, RUNTIME_STREAM_HEARTBEAT_MS);
  heartbeat.unref?.();

  res.on("drain", drain);

  // A client that goes away releases its subscription; the runtime keeps running, and keeps
  // the events, so the same client's next `/stream?since=` catches up.
  controller.signal.addEventListener("abort", () => {
    try { unsubscribe(); } catch { /* already released */ }
  }, { once: true });
}

function toRuntimeError(error: unknown, signal: AbortSignal): RuntimeErrorInfo {
  if (signal.aborted) return runtimeError("cancelled", signal.reason instanceof Error ? signal.reason.message : "cancelled");
  if (error instanceof RuntimeTransportError) return runtimeError(error.code, error.message, error.data);
  // The runtime's own refusals carry their code (`session_not_found`, `bad_request`,
  // `runtime_shutting_down`), so a web route can answer with the shape it always used. Duck-typed
  // on purpose: the transport must not import the runtime's manager.
  const info = (error as { info?: RuntimeErrorInfo } | null)?.info;
  if (info && typeof info.code === "string" && typeof info.message === "string") {
    return runtimeError(info.code, info.message, info.data);
  }
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: string } | null)?.code;
  if (code === "session_not_found") return runtimeError("session_not_found", message, (error as { data?: Record<string, unknown> }).data);
  return runtimeError("internal", message, (error as { data?: Record<string, unknown> }).data);
}

function tokenMatches(header: string | string[] | undefined, token: string): boolean {
  const value = Array.isArray(header) ? header[0] : header;
  if (typeof value !== "string" || value.length !== token.length) return false;
  // A constant-time compare: a local socket is not a public one, and a token guessed one
  // character at a time is the shape this guards against.
  let diff = 0;
  for (let i = 0; i < value.length; i += 1) diff |= value.charCodeAt(i) ^ token.charCodeAt(i);
  return diff === 0;
}

function writeJson(res: ServerResponse, status: number, body: unknown, extraHeader?: string): void {
  const json = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(json),
    "Cache-Control": "no-store",
    ...(extraHeader ? { [extraHeader]: String(RUNTIME_PROTOCOL_VERSION) } : {}),
  });
  res.end(json);
}

function readBody(req: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    req.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > limit) {
        // Reject and *stop reading*; do not destroy. The caller writes the 413 and destroys the
        // socket once the refusal is flushed, so the refusal reaches the client (a destroyed
        // request killed the response in the socket buffer, and the client saw an outage).
        reject(Object.assign(new Error("request body too large"), { code: "payload_too_large" }));
        req.pause();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", (error) => reject(error));
  });
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

/** One connection to a runtime: requests and event streams over the same endpoint. */
export class RuntimeTransport {
  private agent: Agent;
  private closed = false;

  // A declared field, not a constructor parameter property: `node --experimental-strip-types`
  // refuses parameter properties, and the app's test suite loads this module that way.
  private readonly target: RuntimeEndpointTarget;

  constructor(target: RuntimeEndpointTarget) {
    this.target = target;
    this.agent = new Agent({ keepAlive: true, keepAliveMsecs: 5_000, maxSockets: 16 });
  }

  get endpoint(): RuntimeEndpointTarget {
    return this.target;
  }

  health(timeoutMs = 3_000): Promise<unknown> {
    // `/health` is a GET on the runtime's own surface (the supervisor's probe asks it that way),
    // and it needs no token: the answer is only that a runtime is there.
    return this.getRaw("/health", timeoutMs);
  }

  info(timeoutMs = 5_000): Promise<unknown> {
    return this.getRaw("/info", timeoutMs);
  }

  async rpc<T>(request: RuntimeRequest, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<T> {
    const timeoutMs = options.timeoutMs ?? RUNTIME_REQUEST_TIMEOUT_MS;
    const json = await this.postRaw("/rpc", JSON.stringify(request), timeoutMs, true, options.signal);
    let response: RuntimeResponse<T>;
    try {
      response = JSON.parse(json) as RuntimeResponse<T>;
    } catch {
      // A torn body (the server killed after the headers, a proxy half-writing) is a transport
      // fact, not an application bug: naming it `internal` made a runtime that died mid-answer
      // answer every route with a 500 "Unexpected end of JSON input".
      throw new RuntimeTransportError("the runtime's answer was not JSON", "runtime_unavailable");
    }
    if (response.protocol !== RUNTIME_PROTOCOL_VERSION) {
      throw new RuntimeTransportError(
        `the runtime speaks protocol ${String(response.protocol)}, this app speaks ${RUNTIME_PROTOCOL_VERSION}`,
        "protocol_mismatch",
      );
    }
    if (!response.ok) {
      const error = response.error ?? runtimeError("internal", "the runtime answered without an error");
      throw new RuntimeTransportError(error.message, error.code, error.data);
    }
    return response.value as T;
  }

  shutdown(timeoutMs = 10_000): Promise<void> {
    return this.postRaw("/shutdown", "", timeoutMs, true).then(() => undefined);
  }

  /**
   * Open `/stream`. Frames arrive in order; the caller keeps the last sequence and passes
   * `since` on the next open. `onFrame` returning `false` closes the stream.
   */
  stream(options: {
    since?: number | null;
    session?: string | null;
    signal?: AbortSignal;
    onFrame(frame: RuntimeEventFrame): boolean | void;
    onOpen?(): void;
    onEnd(error: RuntimeTransportError | null): void;
  }): () => void {
    const query = new URLSearchParams();
    if (typeof options.since === "number") query.set("since", String(options.since));
    if (options.session) query.set("session", options.session);
    const req = this.request(`/stream${query.size ? `?${query}` : ""}`, { method: "GET" });
    let closed = false;
    let buffer = "";
    const finish = (error: RuntimeTransportError | null) => {
      if (closed) return;
      closed = true;
      options.signal?.removeEventListener("abort", abort);
      options.onEnd(error);
    };
    const abort = () => { req.destroy(new Error("the caller cancelled the stream")); };
    options.signal?.addEventListener("abort", abort, { once: true });
    req.on("response", (res) => {
      options.onOpen?.();
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        buffer += chunk;
        // A frame is bounded by the whole-stream budget: a peer that streams bytes and never
        // ends a frame must not grow this string without limit in the web process.
        if (buffer.length > RUNTIME_MAX_RESPONSE_BYTES) {
          req.destroy();
          finish(new RuntimeTransportError("the runtime sent an unbounded event frame", "payload_too_large"));
          return;
        }
        for (;;) {
          const boundary = buffer.indexOf("\n\n");
          if (boundary < 0) break;
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          for (const line of frame.split("\n")) {
            if (!line.startsWith("data: ")) continue;
            const payload = line.slice(6).trim();
            if (!payload) continue;
            let parsed: RuntimeEventFrame | null = null;
            try {
              parsed = JSON.parse(payload) as RuntimeEventFrame;
            } catch {
              continue;
            }
            if (typeof parsed?.seq !== "number" || typeof parsed?.type !== "string") continue;
            if (options.onFrame(parsed) === false) {
              req.destroy();
              finish(null);
              return;
            }
          }
        }
      });
      res.on("end", () => finish(null));
      res.on("error", (error) => finish(toTransportError(error)));
    });
    req.on("error", (error) => finish(toTransportError(error)));
    req.end();
    return () => {
      if (closed) return;
      closed = true;
      options.signal?.removeEventListener("abort", abort);
      req.destroy();
    };
  }

  close(): void {
    this.closed = true;
    this.agent.destroy();
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private getRaw(path: string, timeoutMs: number): Promise<unknown> {
    // A request is not sent until it is ended, and a GET has no body to end it.
    const req = this.request(path, { method: "GET" });
    req.end();
    return this.readResponse(req, timeoutMs).then((text) => JSON.parse(text));
  }

  private postRaw(path: string, body: string, timeoutMs: number, authorized: boolean, signal?: AbortSignal): Promise<string> {
    const req = this.request(path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": String(Buffer.byteLength(body)),
        ...(authorized ? { [RUNTIME_TOKEN_HEADER]: this.target.token } : {}),
      },
    });
    if (signal) {
      const onAbort = () => {
        req.destroy(Object.assign(new Error("cancelled"), { code: "AbortError" }));
      };
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
        // The caller's signal outlives this request (a page's signal is one per agent, not one per
        // RPC): a listener never removed is one retained closure per call, forever.
        req.on("close", () => signal.removeEventListener("abort", onAbort));
      }
    }
    // The request is not sent until it is ended. A POST that sets Content-Length and never ends is
    // a request the server sits waiting for, and the client's own timeout is what answers: every
    // RPC would time out at the runtime that is running perfectly well.
    req.end(body);
    return this.readResponse(req, timeoutMs).then((text) => {
      if (!text) throw new RuntimeTransportError("the runtime answered with an empty body");
      return text;
    });
  }

  private request(path: string, init: { method: string; headers?: Record<string, string> }): ClientRequest {
    const args: ClientRequestArgs = this.target.transport === "unix"
      ? { socketPath: this.target.socketPath, path, method: init.method, agent: this.agent, headers: { ...init.headers, [RUNTIME_TOKEN_HEADER]: this.target.token } }
      : { host: this.target.host ?? "127.0.0.1", port: this.target.port, path, method: init.method, agent: this.agent, headers: { ...init.headers, [RUNTIME_TOKEN_HEADER]: this.target.token } };
    const req = httpRequest(args);
    // A one-shot request is bounded by the request timeout. An event stream is not: it is open for
    // as long as the page is, and liveness there is the server's heartbeat, not a socket idle
    // timer. Applying the timeout to a stream is how a working connection is killed mid-conversation.
    if (!path.startsWith("/stream")) {
      req.setTimeout(RUNTIME_REQUEST_TIMEOUT_MS, () => req.destroy(new Error("the runtime request timed out")));
    }
    return req;
  }

  private readResponse(req: ClientRequest, timeoutMs: number): Promise<string> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        // A code, not a bare Error: an un-coded destroy becomes `runtime_unavailable` below, and
        // `runtime_unavailable` is the client's signal to tear down the SHARED transport and
        // retry a mutating call. A single slow call (a 5 s lease tick, a cold MCP connect) then
        // killed the event stream and every other in-flight RPC, and a prompt the runtime was
        // still working on was re-sent. A timeout is this request's problem, and never a
        // reason to replay a mutation.
        req.destroy(Object.assign(new Error(`the runtime did not answer within ${timeoutMs} ms`), { code: "timeout" }));
      }, timeoutMs);
      timer.unref?.();
      const chunks: Buffer[] = [];
      let bytes = 0;
      let settled = false;
      let responseArrived = false;
      const settleOk = (value: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const settleErr = (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      };
      req.on("response", (res) => {
        responseArrived = true;
        res.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > RUNTIME_MAX_RESPONSE_BYTES) {
            // The server bounds its answers, and the docs said the transport bounds this side
            // "better"; it bounded only one direction. A peer that speaks our protocol with a
            // bug (or a TCP port stolen by a hostile local process holding the token) can stream
            // unbounded bytes into `Buffer.concat` and OOM the web process - which takes every
            // browser stream and every page down with it.
            req.destroy(new RuntimeTransportError(
              `the runtime sent over ${RUNTIME_MAX_RESPONSE_BYTES} bytes`,
              "payload_too_large",
            ));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          if (res.statusCode && res.statusCode >= 400) {
            let message = `the runtime answered ${res.statusCode}`;
            let code: RuntimeErrorInfo["code"] = "runtime_unavailable";
            let data: Record<string, unknown> | undefined;
            try {
              const parsed = JSON.parse(text) as RuntimeResponse;
              if (parsed.error) {
                message = parsed.error.message;
                code = parsed.error.code;
                data = parsed.error.data;
              }
            } catch {
              // The message stays the status line.
            }
            settleErr(new RuntimeTransportError(message, code, data));
            return;
          }
          settleOk(text);
        });
        res.on("error", (error) => { settleErr(toTransportError(error)); });
      });
      req.on("error", (error) => {
        // A write that fails mid-upload is not by itself an outage: the runtime answers an
        // oversize body with 413 payload_too_large and closes only once the refusal is flushed,
        // so the answer can already be in this socket's receive buffer when the write meets
        // EPIPE/ECONNRESET. Classifying the write error immediately discarded that answer -
        // measured: a refused 1 MB image paste became `runtime_unavailable`, the signal to tear
        // down the SHARED transport and replay the mutating call. Give the socket one close
        // cycle to deliver the buffered answer; only then is it an outage.
        const writeCode = (error as { code?: string })?.code;
        if (!responseArrived && (writeCode === "EPIPE" || writeCode === "ECONNRESET")) {
          req.once("close", () => settleErr(toTransportError(error)));
          return;
        }
        settleErr(toTransportError(error));
      });
    });
  }
}

function toTransportError(error: unknown): RuntimeTransportError {
  if (error instanceof RuntimeTransportError) return error;
  const code = (error as { code?: string })?.code;
  if (code === "timeout") {
    return new RuntimeTransportError(error instanceof Error ? error.message : String(error), "timeout");
  }
  if (code === "AbortError") {
    return new RuntimeTransportError(error instanceof Error ? error.message : String(error), "cancelled");
  }
  if (code === "payload_too_large") {
    return new RuntimeTransportError(error instanceof Error ? error.message : String(error), "payload_too_large");
  }
  if (code === "ENOENT" || code === "ECONNREFUSED" || code === "ECONNRESET") {
    return new RuntimeTransportError(
      error instanceof Error ? error.message : String(error),
      "runtime_unavailable",
    );
  }
  return new RuntimeTransportError(error instanceof Error ? error.message : String(error));
}

export const RUNTIME_REQUEST_ID_PREFIX = "req";

export function newRuntimeRequestId(): string {
  return `${RUNTIME_REQUEST_ID_PREFIX}-${randomUUID()}`;
}
