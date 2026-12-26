"use strict";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const fs = require("node:fs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const path = require("node:path");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { StringDecoder } = require("node:string_decoder");

const COLORS = { DEBUG: "\u001b[90m", INFO: "\u001b[37m", WARN: "\u001b[33m", ERROR: "\u001b[31m", FATAL: "\u001b[91m" };
const RESET = "\u001b[0m";
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]/g;
const FORMATTED = /^\[[0-9]{4}-[0-9]{2}-[0-9]{2}T[^\]]+\]\s+\[(DEBUG|INFO|WARN|ERROR|FATAL)\]\s+\[[^\]]+\]\s/;
const MAX_BYTES = 2 * 1024 * 1024;
const KEEP_BYTES = 1024 * 1024;
const MAX_PENDING = 1024 * 1024;

function stripAnsi(value) { return String(value).replace(ANSI, ""); }

function formatTimestamp(date = new Date()) {
  const pad = (value, width = 2) => String(value).padStart(width, "0");
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  const absolute = Math.abs(offset);
  return date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate())
    + "T" + pad(date.getHours()) + ":" + pad(date.getMinutes()) + ":" + pad(date.getSeconds())
    + "." + pad(date.getMilliseconds(), 3) + sign + pad(Math.floor(absolute / 60)) + ":" + pad(absolute % 60);
}

function shouldColor(stream, env = process.env) {
  if (Object.prototype.hasOwnProperty.call(env, "NO_COLOR") || env.FORCE_COLOR === "0") return false;
  return Boolean(stream?.isTTY) || Boolean(env.FORCE_COLOR && env.FORCE_COLOR !== "0");
}

function formatLogLine({ source, stream = "stdout", message, timestamp = formatTimestamp(), env = process.env, terminalStream }) {
  const raw = String(message).replace(/\r$/, "");
  if (FORMATTED.test(raw)) return { plain: stripAnsi(raw) + "\n", terminal: raw + "\n", level: raw.match(FORMATTED)[1] };
  let level = stream === "stderr" ? "ERROR" : "INFO";
  let body = raw;
  const explicit = raw.match(/^\[(DEBUG|INFO|WARN|WARNING|ERROR|FATAL)\]\s*(.*)$/i);
  if (explicit) { level = explicit[1].toUpperCase() === "WARNING" ? "WARN" : explicit[1].toUpperCase(); body = explicit[2]; }
  const label = "[" + level + "]";
  const target = terminalStream ?? (stream === "stderr" ? process.stderr : process.stdout);
  const rendered = shouldColor(target, env) ? COLORS[level] + label + RESET : label;
  return {
    plain: "[" + timestamp + "] " + label + " [" + source + "] " + stripAnsi(body) + "\n",
    terminal: "[" + timestamp + "] " + rendered + " [" + source + "] " + body + "\n",
    level,
  };
}

function rotateExisting(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (stat.size <= MAX_BYTES) return stat.size;
    const content = fs.readFileSync(filePath);
    const tail = content.subarray(Math.max(0, content.length - KEEP_BYTES));
    fs.writeFileSync(filePath, Buffer.concat([Buffer.from("… rotated …\n"), tail]));
    return tail.length + Buffer.byteLength("… rotated …\n");
  } catch { return 0; }
}

function createFileSink(filePath) {
  if (!filePath) return null;
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  let bytes = rotateExisting(filePath);
  const stream = fs.createWriteStream(filePath, { flags: "a" });
  let failed = false;
  stream.on("error", () => { failed = true; });
  return {
    write(value) {
      if (failed || stream.destroyed || stream.writableLength > MAX_PENDING) return false;
      const text = String(value);
      stream.write(text, (error) => {
        if (error) { failed = true; return; }
        bytes += Buffer.byteLength(text);
        if (bytes >= MAX_BYTES && Number.isInteger(stream.fd)) {
          try {
            const marker = Buffer.from("… rotated …\n");
            fs.ftruncateSync(stream.fd, 0);
            fs.writeSync(stream.fd, marker);
            bytes = marker.length;
          } catch { failed = true; }
        }
      });
      return true;
    },
    end() { if (!stream.destroyed) stream.end(); },
  };
}

function createRuntimeLogManager({ combinedLogPath, env = process.env } = {}) {
  const sinks = new Map();
  let persistenceWarningShown = false;
  for (const stream of [process.stdout, process.stderr]) {
    if (stream.__piDeskLogEpipeHandler) continue;
    Object.defineProperty(stream, "__piDeskLogEpipeHandler", { value: true, configurable: true });
    stream.on("error", (error) => {
      if (error?.code !== "EPIPE" && error?.code !== "ERR_STREAM_DESTROYED") process.emitWarning(error);
    });
  }
  const sinkFor = (filePath) => {
    if (!filePath) return null;
    if (!sinks.has(filePath)) sinks.set(filePath, createFileSink(filePath));
    return sinks.get(filePath);
  };
  const write = (source, stream, message, logPath) => {
    const target = stream === "stderr" ? process.stderr : process.stdout;
    const record = formatLogLine({ source, stream, message, env, terminalStream: target });
    const ownSink = sinkFor(logPath);
    const combinedSink = combinedLogPath && combinedLogPath !== logPath ? sinkFor(combinedLogPath) : null;
    const ownOk = !ownSink || ownSink.write(record.plain);
    const combinedOk = !combinedSink || combinedSink.write(record.plain);
    try { target.write(record.terminal); } catch {}
    if ((!ownOk || !combinedOk) && !persistenceWarningShown) {
      persistenceWarningShown = true;
      const warning = formatLogLine({ source: "Logging", stream: "stderr", message: "log persistence is saturated or unavailable; terminal output continues, but some file records may be missing", env, terminalStream: process.stderr });
      try { process.stderr.write(warning.terminal); } catch {}
    }
    return record;
  };
  const attach = (child, { source, logPath } = {}) => {
    const buffers = { stdout: "", stderr: "" };
    const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
    const emit = (stream, line) => write(source || "Child", stream, line, logPath);
    const consume = (stream, chunk) => {
      const lines = (buffers[stream] + decoders[stream].write(chunk)).split("\n");
      buffers[stream] = lines.pop() ?? "";
      for (const line of lines) emit(stream, line.replace(/\r$/, ""));
    };
    for (const stream of ["stdout", "stderr"]) {
      const readable = child?.[stream];
      if (!readable) continue;
      readable.on("data", (chunk) => consume(stream, chunk));
      readable.on("end", () => {
        buffers[stream] += decoders[stream].end();
        if (buffers[stream]) emit(stream, buffers[stream]);
        buffers[stream] = "";
      });
      readable.on("error", (error) => {
        if (error?.code !== "EPIPE" && error?.code !== "ERR_STREAM_DESTROYED") emit("stderr", "output stream error: " + (error?.message || String(error)));
      });
    }
    child?.once("close", () => {
      for (const stream of ["stdout", "stderr"]) {
        buffers[stream] += decoders[stream].end();
        if (buffers[stream]) emit(stream, buffers[stream]);
        buffers[stream] = "";
      }
    });
  };
  const close = () => { for (const sink of sinks.values()) sink?.end(); sinks.clear(); };
  return { attach, write, close };
}

module.exports = { createFileSink, createRuntimeLogManager, formatLogLine, formatTimestamp, stripAnsi };
