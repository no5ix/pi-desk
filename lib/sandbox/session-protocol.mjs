// Wire protocol shared by the per-session sandbox executor, its runtime-side client,
// and the trusted child launcher's `executor` request type.
//
// Security invariants of this protocol:
//  - Requests are structured operations with fixed op names. The executor never
//    evaluates model-supplied code; the only executable string is the shell command
//    handed to `bash`, exactly as pi's own bash tool does, and it runs under the
//    session's OS profile, not in the shared runtime.
//  - Session identity never travels in an op frame. Routing is by connection: the
//    executor process exists for exactly one session, and its OS policy was fixed
//    when the trusted launcher spawned it.
//  - NDJSON framing (one JSON object per line), the same shape as the child
//    launcher's protocol, so every frame stays bounded and parseable.
//  - The retirement lease is explicit: a `hello` frame may declare
//    `lease: true`, and the first such connection becomes the executor's
//    single liveness lease (its `ready` frame answers `lease: true`). Closing
//    the lease retires the executor; closing any other authenticated
//    connection never does. A second lease claim over a live lease is refused.
export const SESSION_EXECUTOR_OPS = ['hello', 'tool', 'bash', 'bash.kill', 'bash.stdin', 'cancel', 'ping'];
export const SESSION_TOOLS = ['read', 'write', 'edit', 'grep', 'find', 'ls'];
export const SESSION_BASH_TOOL = 'bash';

/** Hard caps so a malformed or hostile client cannot make the executor allocate freely. */
export const MAX_FRAME_BYTES = 16 * 1024 * 1024;
export const MAX_RESULT_BYTES = 24 * 1024 * 1024;
export const MAX_ARGS_KEYS = 64;

/** A session id must be a compact safe token: it names the private temp dir and socket. */
export function isSafeSessionId(id) {
  return typeof id === 'string'
    && /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(id)
    && !id.includes('..');
}

/** One JSON object per line. Never throws; unserializable values become an error frame. */
export function encodeFrame(value) {
  return JSON.stringify(value) + '\n';
}

/**
 * Line-splitting reader for NDJSON sockets. Calls onData(line) per complete line and
 * enforces the per-frame cap (the executor's requests carry tool arguments; the
 * responses carry tool results, including base64 file content).
 */
export function createFrameReader(socket, onData, onOverflow) {
  let buffer = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk) => {
    buffer += chunk;
    if (buffer.length > MAX_FRAME_BYTES) {
      onOverflow?.();
      socket.destroy();
      buffer = '';
      return;
    }
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line) onData(line);
    }
  });
}

/** Validate one tool-op frame. Returns { ok, error }. */
export function validateToolRequest(message) {
  if (!message || typeof message !== 'object') return { ok: false, error: 'invalid request frame' };
  if (typeof message.id !== 'string' || !message.id || message.id.length > 128) return { ok: false, error: 'request id must be a short string' };
  if (message.op === 'tool') {
    if (!SESSION_TOOLS.includes(message.tool)) return { ok: false, error: 'unsupported session tool' };
    if (!message.args || typeof message.args !== 'object' || Array.isArray(message.args)) return { ok: false, error: 'tool args must be an object' };
    if (Object.keys(message.args).length > MAX_ARGS_KEYS) return { ok: false, error: 'too many tool args' };
    if (typeof message.cwd !== 'string' || !message.cwd.startsWith('/')) return { ok: false, error: 'tool cwd must be an absolute path' };
    if (message.cwd.includes('\0')) return { ok: false, error: 'tool cwd is invalid' };
    return { ok: true };
  }
  if (message.op === SESSION_BASH_TOOL) {
    if (typeof message.command !== 'string' || !message.command || message.command.length > 1_000_000) return { ok: false, error: 'invalid bash command' };
    if (message.command.includes('\0')) return { ok: false, error: 'invalid bash command' };
    if (typeof message.cwd !== 'string' || !message.cwd.startsWith('/')) return { ok: false, error: 'bash cwd must be an absolute path' };
    if (message.cwd.includes('\0')) return { ok: false, error: 'bash cwd is invalid' };
    if (message.timeout !== undefined && (!Number.isFinite(message.timeout) || message.timeout < 0)) return { ok: false, error: 'invalid bash timeout' };
    if (message.env !== undefined && (typeof message.env !== 'object' || message.env === null || Array.isArray(message.env))) return { ok: false, error: 'bash env must be an object' };
    return { ok: true };
  }
  if (message.op === 'bash.kill' || message.op === 'cancel') {
    if (typeof message.id !== 'string') return { ok: false, error: 'invalid cancel target' };
    return { ok: true };
  }
  if (message.op === 'bash.stdin') {
    if (typeof message.data !== 'string') return { ok: false, error: 'invalid stdin frame' };
    return { ok: true };
  }
  return { ok: false, error: 'unsupported session op' };
}
