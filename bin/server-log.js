"use strict";
// The Next.js server's words, kept on disk.
//
// `npm run dev`, `npm run web`, `npm start` and `npm run dev:lan` all start `next` as a child.
// Until now every one of them handed the child their own stdio ("inherit"), which means:
// attached to a terminal, the server's errors live only in the terminal's scrollback; started
// by a detached runtime (`npm run runtime:dev -- --bg`, `runtime:prod -- --bg`, the login
// service), the server's errors land in the runtime's own log, beside memory lines, with nothing
// naming them. Both cases now reach a file - `next-<checkout key>.log`, beside the runtime's log
// (bin/runtime.mjs's `nextServerLogPath`) - and the launcher's stdout/stderr keep every byte.
//
// The shape is **tee**, and it is the only shape: pipes, a forward to the launcher's own
// stdout/stderr, and an append to the file. Handing the log's fd straight to the child is the
// tempting cheaper answer, and it is wrong - the launcher's stdout is what a reader, a pipe
// (`npm run dev | tee log`), the gateway's log and the launcher tests watch, and the fd shape
// takes Next's lines away from all of them (measured: the port-launch fixture's fake Next went
// silent and its `NEXT_ARGV` assertion failed). One shape, one code path, nothing to lose.
//
// Colours follow the reader: with a terminal attached, `FORCE_COLOR` is set for the child so the
// pipe does not strip what the reader used to see (picocolors and Next's logger honour it); with
// a pipe attached, nothing is forced and the file stays plain text.
//
// `PI_WEB_NEXT_LOG=<path>` moves the file, `PI_WEB_NEXT_LOG=off` declines it: `nextServerLogPath`
// answers null, the plan answers `stdio: "inherit"`, and the launcher behaves exactly as before.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const fs = require("node:fs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { StringDecoder } = require("node:string_decoder");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { createFileSink, formatLogLine } = require("./runtime-log.js");

// The ceiling on the streaming writer's rotation cadence: it checks every
// `max(keepBytes, min(this, maxBytes / 4))` appended bytes, so a 2 MB bound (the runtime log's
// `LOG_MAX_BYTES`, passed in by the launcher from bin/runtime.mjs) is checked every 256 KB and a
// small test bound is checked at all. The two logs rotate on one rule.
const ROTATE_CHECK_BYTES = 256 * 1024;

/**
 * The spawn plan for `next`: the stdio to hand the child, the mode, and the env to run under.
 *
 * stdin stays inherited: under the gateway it is the parent-death pipe the launcher holds open
 * (bin/parent-death-watch.js), and the child must not take it away from that watch.
 */
function planNextServerStdio({ log, isTTY, env }) {
  if (!log) {
    return { stdio: "inherit", mode: "inherit", env: { ...env } };
  }
  const childEnv = { ...env, PI_WEB_NEXT_LOG_PATH: log.path };
  if (isTTY && childEnv.FORCE_COLOR === undefined && childEnv.NO_COLOR === undefined) {
    childEnv.FORCE_COLOR = "1";
  }
  return { stdio: ["inherit", "pipe", "pipe"], mode: "tee", env: childEnv };
}

/**
 * An append stream over the log's fd, bounded on its own terms.
 *
 * The tee owns the fd - the child's bytes arrive as pipes and only this stream writes the file -
 * so it keeps the tail it has written in memory and rotates **through the fd** (truncate, marker,
 * tail). Checking the file's size on disk would be wrong here: the stream buffers, so the disk
 * lags the bytes. The bound and the kept tail are the runtime log's, passed in by the launcher,
 * and the check is amortised over `ROTATE_CHECK_BYTES`: a dev server that streams for a week is
 * bounded, never truncated into nothing.
 */
function createNextLogWriter(log, { maxBytes = 2 * 1024 * 1024, keepBytes = 1024 * 1024 } = {}) {
  // Do not mix createWriteStream's queued writes with synchronous ftruncate/write calls.
  // Rotation and appends must be serialized against the same fd, otherwise an already-queued
  // append can land after the truncate and grow the file beyond its bound. Next's output is
  // already line-buffered here, so synchronous writes keep this small log path deterministic.
  const combined = log.combinedPath && log.combinedPath !== log.path
    ? createFileSink(log.combinedPath)
    : null;
  const marker = Buffer.from("… rotated …\n", "utf8");
  const checkEvery = Math.max(keepBytes, Math.min(ROTATE_CHECK_BYTES, Math.max(64, Math.floor(maxBytes / 4))));
  let written = 0;
  let nextCheck = maxBytes;
  let combinedWarningShown = false;
  let failed = false;
  let ended = false;
  let tail = [];
  let tailBytes = 0;

  const writeAll = (buffer) => {
    let offset = 0;
    while (offset < buffer.length) {
      const count = fs.writeSync(log.fd, buffer, offset, buffer.length - offset, null);
      if (count <= 0) throw new Error("Next log write made no progress");
      offset += count;
    }
  };
  const pushTail = (buffer) => {
    if (keepBytes <= 0 || buffer.length === 0) return;
    const cap = keepBytes * 2;
    if (buffer.length >= cap) {
      tail = [buffer.subarray(buffer.length - cap)];
      tailBytes = cap;
      return;
    }
    tail.push(buffer);
    tailBytes += buffer.length;
    while (tailBytes > cap && tail.length > 1) tailBytes -= tail.shift().length;
  };
  const rotateInPlace = () => {
    const kept = Buffer.concat(tail);
    // The tail can start inside a multi-byte character; dropping that fragment keeps the first
    // line of a rotated log readable.
    const start = kept.length > 0 && (kept[0] & 0xc0) === 0x80 ? 1 : 0;
    fs.ftruncateSync(log.fd, 0);
    writeAll(marker);
    if (kept.length > start) writeAll(kept.subarray(start));
    written = marker.length + Math.max(0, kept.length - start);
    nextCheck = written + checkEvery;
    tail = [];
    tailBytes = 0;
  };

  const writer = {
    destroyed: false,
    write(value) {
      if (failed || ended) return false;
      const buffer = Buffer.isBuffer(value) ? value : Buffer.from(String(value));
      try {
        written += buffer.length;
        pushTail(buffer);
        if (maxBytes && written >= nextCheck && written >= maxBytes) {
          rotateInPlace();
        } else {
          writeAll(buffer);
          if (written >= nextCheck) nextCheck = written + checkEvery;
        }
      } catch (error) {
        failed = true;
        writer.destroyed = true;
        try { fs.closeSync(log.fd); } catch {}
        try {
          process.stderr.write(formatLogLine({
            source: "Logging",
            stream: "stderr",
            message: "Next log write failed: " + (error?.message || String(error)),
            env: process.env,
            terminalStream: process.stderr,
          }).terminal);
        } catch {}
        try { combined?.end(); } catch {}
        return false;
      }
      if (combined && !combined.write(buffer) && !combinedWarningShown) {
        combinedWarningShown = true;
        const warning = formatLogLine({
          source: "Logging",
          stream: "stderr",
          message: "combined log writer is saturated or unavailable; Next.js output remains on the terminal and in its individual log",
          env: process.env,
          terminalStream: process.stderr,
        });
        try { process.stderr.write(warning.terminal); } catch {}
      }
      return true;
    },
    end() {
      if (ended) return;
      ended = true;
      writer.destroyed = true;
      try { combined?.end(); } catch {}
      if (!failed) {
        try { fs.closeSync(log.fd); } catch {}
      }
    },
  };
  return writer;
}

/**
 * Forward the child's stdout and stderr to the launcher's own streams *and* to `writer`.
 *
 * The launcher's streams can go away under it: a `--bg` runtime's stdio is a log file that a
 * `runtime:stop` leaves, a terminal that a window closes is an EPIPE. The server's output is not
 * worth a crash, and a dead terminal must not stop the file from being written.
 */
function attachNextLogTee(child, writer, targets = {}) {
  const out = targets.stdout ?? process.stdout;
  const err = targets.stderr ?? process.stderr;
  const ignoreEpipe = (stream) => {
    stream.on("error", (error) => {
      if (error && (error.code === "EPIPE" || error.code === "ERR_STREAM_DESTROYED")) return;
      if (targets.onError) targets.onError(error);
    });
  };
  ignoreEpipe(out);
  ignoreEpipe(err);
  const forward = (from, to, stream) => {
    if (!from) return;
    ignoreEpipe(from);
    let pending = "";
    const decoder = new StringDecoder("utf8");
    const emit = (line) => {
      const record = formatLogLine({ source: "Next.js", stream, message: line, env: process.env, terminalStream: to });
      to.write(record.terminal);
      if (writer && !writer.destroyed) writer.write(record.plain);
    };
    from.on("data", (chunk) => {
      const lines = (pending + decoder.write(chunk)).split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) emit(line.replace(/\r$/, ""));
    });
    from.on("end", () => {
      pending += decoder.end();
      if (pending) emit(pending);
      pending = "";
    });
  };
  forward(child.stdout, out, "stdout");
  forward(child.stderr, err, "stderr");
  if (writer) child.on("close", () => writer.end());
}

/** The launcher's one line naming the log, so the path is on screen at the moment it matters. */
function serverLogLaunchLine(log) {
  if (!log) return "Next log: off (PI_WEB_NEXT_LOG=off)";
  return `Next log: ${log.path}`;
}

module.exports = {
  ROTATE_CHECK_BYTES,
  attachNextLogTee,
  createNextLogWriter,
  planNextServerStdio,
  serverLogLaunchLine,
};
