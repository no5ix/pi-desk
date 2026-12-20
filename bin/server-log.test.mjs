import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import test from "node:test";
import { mkdtempSync, readFileSync, appendFileSync, writeFileSync, existsSync } from "node:fs";
import { PassThrough } from "node:stream";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  nextServerLogPath,
  openNextServerLog,
  rotateLogFile,
  runtimeKeyFor,
  runtimeStateDir,
  LOG_MAX_BYTES,
  LOG_KEEP_BYTES,
} from "./runtime.mjs";
import {
  attachNextLogTee,
  createNextLogWriter,
  planNextServerStdio,
  serverLogLaunchLine,
} from "./server-log.js";

const rootDir = join(dirname(fileURLToPath(import.meta.url)), "..");

function tempStateDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("the server log is keyed by the checkout, beside the runtime's own log", () => {
  const stateDir = tempStateDir("pi-next-log-");
  const env = { PI_RUNTIME_STATE_DIR: stateDir };
  const path = nextServerLogPath(rootDir, env);
  assert.equal(path, join(stateDir, `next-${runtimeKeyFor(rootDir)}.log`));
  // The runtime's log is the same directory and a different name: two files, one per process,
  // and neither carries the other's lines.
  assert.notEqual(path, join(stateDir, `runtime-${runtimeKeyFor(rootDir)}.log`));
  assert.equal(dirname(path), runtimeStateDir(env));
});

test("PI_WEB_NEXT_LOG moves the file; =off declines it", () => {
  const stateDir = tempStateDir("pi-next-log-");
  const moved = join(stateDir, "custom", "next.log");
  assert.equal(nextServerLogPath(rootDir, { PI_RUNTIME_STATE_DIR: stateDir, PI_WEB_NEXT_LOG: moved }), moved);
  for (const off of ["off", "0"]) {
    assert.equal(nextServerLogPath(rootDir, { PI_RUNTIME_STATE_DIR: stateDir, PI_WEB_NEXT_LOG: off }), null);
    assert.equal(openNextServerLog(rootDir, { PI_RUNTIME_STATE_DIR: stateDir, PI_WEB_NEXT_LOG: off }), null);
  }
  const log = openNextServerLog(rootDir, { PI_RUNTIME_STATE_DIR: stateDir, PI_WEB_NEXT_LOG: moved });
  assert.equal(log.path, moved);
  assert.ok(existsSync(moved), "the parent directory is created, not assumed");
  assert.match(serverLogLaunchLine(log), new RegExp(moved));
  assert.match(serverLogLaunchLine(null), /off/);
});

test("opening the log appends, and the shared rotation keeps the tail", () => {
  const dir = tempStateDir("pi-next-log-");
  const env = { PI_RUNTIME_STATE_DIR: dir };
  const path = nextServerLogPath(rootDir, env);
  writeFileSync(path, "before the launcher existed\n");
  const log = openNextServerLog(rootDir, env);
  appendFileSync(log.fd, "a server line\n");
  assert.equal(readFileSync(path, "utf8"), "before the launcher existed\na server line\n");

  // The runtime's log and the server's log rotate on one rule, shared from bin/runtime.mjs.
  assert.ok(LOG_MAX_BYTES > LOG_KEEP_BYTES);
  const big = join(dir, "big.log");
  writeFileSync(big, "x".repeat(400));
  rotateLogFile(big, { maxBytes: 100, keepBytes: 50 });
  const rotated = readFileSync(big, "utf8");
  assert.ok(rotated.startsWith("… rotated …\n"), rotated.slice(0, 40));
  assert.equal(Buffer.byteLength(rotated), Buffer.byteLength("… rotated …\n") + 50);
});

test("the plan: a fd with no terminal, a tee with one, and inheritance only when declined", () => {
  const dir = tempStateDir("pi-next-log-");
  const log = openNextServerLog(rootDir, { PI_RUNTIME_STATE_DIR: dir });
  const declined = planNextServerStdio({ log: null, isTTY: true, env: { A: "1" } });
  assert.equal(declined.stdio, "inherit");
  assert.equal(declined.mode, "inherit");

  const detached = planNextServerStdio({ log, isTTY: false, env: { A: "1" } });
  assert.equal(detached.mode, "tee");
  assert.deepEqual(detached.stdio, ["inherit", "pipe", "pipe"],
    "a pipe, never the log's fd: the launcher's stdout is what a reader, a pipe and the launcher tests read");
  assert.equal(detached.env.PI_WEB_NEXT_LOG_PATH, log.path);
  assert.equal(detached.env.FORCE_COLOR, undefined, "a pipe target stays plain text");

  const attached = planNextServerStdio({ log, isTTY: true, env: { A: "1" } });
  assert.equal(attached.mode, "tee");
  assert.deepEqual(attached.stdio, ["inherit", "pipe", "pipe"]);
  assert.equal(attached.env.FORCE_COLOR, "1", "a pipe would otherwise strip the reader's colours");
  assert.equal(attached.env.A, "1", "the caller's env survives");

  for (const key of ["FORCE_COLOR", "NO_COLOR"]) {
    const own = planNextServerStdio({ log, isTTY: true, env: { [key]: "0" } });
    assert.equal(own.env[key], "0", `the caller's ${key} is its own choice`);
  }
});

test("the tee puts the child's stdout and stderr in the file and on the terminal", async () => {
  const dir = tempStateDir("pi-next-log-");
  const env = { PI_RUNTIME_STATE_DIR: dir };
  const log = openNextServerLog(rootDir, env);
  const child = spawn(process.execPath, ["-e", "console.log('out-line'); console.error('err-line');"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const seen = { stdout: "", stderr: "" };
  const out = new PassThrough();
  const err = new PassThrough();
  out.on("data", (chunk) => { seen.stdout += chunk; });
  err.on("data", (chunk) => { seen.stderr += chunk; });
  const writer = createNextLogWriter(log, { maxBytes: LOG_MAX_BYTES, keepBytes: LOG_KEEP_BYTES });
  attachNextLogTee(child, writer, { stdout: out, stderr: err });
  await new Promise((resolve) => child.on("close", resolve));
  const written = readFileSync(log.path, "utf8");
  assert.match(written, /out-line/);
  assert.match(written, /err-line/);
  assert.match(written, /\[Next\.js\]/);
  assert.match(written, /\d{4}-\d{2}-\d{2}T.*[+-]\d{2}:\d{2}/);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const combined = readFileSync(log.combinedPath, "utf8");
  assert.match(combined, /\[Next\.js\]/);
  assert.doesNotMatch(combined, /\u001b\[/);
  assert.match(seen.stdout, /out-line/, "the terminal keeps every byte it gets today");
  assert.match(seen.stderr, /err-line/);
});

test("the tee rotates a stream that runs past the bound", async () => {
  const dir = tempStateDir("pi-next-log-");
  const log = openNextServerLog(rootDir, { PI_RUNTIME_STATE_DIR: dir });
  const writer = createNextLogWriter(log, { maxBytes: 64, keepBytes: 2000 });
  const child = spawn(process.execPath, ["-e", "for (let i = 0; i < 400; i++) console.log('line ' + i + ' padded padded padded');"], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  const sink = new PassThrough();
  attachNextLogTee(child, writer, { stdout: sink, stderr: sink });
  await new Promise((resolve) => child.on("close", resolve));
  const text = readFileSync(log.path, "utf8");
  assert.ok(text.includes("… rotated …"), "the file stays bounded by the runtime log's rule");
  assert.ok(text.length < 8192, `rotated to the tail, was ${text.length}`);
  assert.match(text, /line 399/, "the newest lines survive the rotation");
});

test("the tee keeps writing after it rotates, through the same fd", async () => {
  const dir = tempStateDir("pi-next-log-");
  const log = openNextServerLog(rootDir, { PI_RUNTIME_STATE_DIR: dir });
  const writer = createNextLogWriter(log, { maxBytes: 64, keepBytes: 2000 });
  const child = spawn(process.execPath, ["-e", "for (let i = 0; i < 200; i++) console.log('early ' + i + ' padded padded'); console.log('LAST-MARKER');"], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  const sink = new PassThrough();
  attachNextLogTee(child, writer, { stdout: sink, stderr: sink });
  await new Promise((resolve) => child.on("close", resolve));
  const text = readFileSync(log.path, "utf8");
  assert.ok(text.includes("… rotated …"), text.slice(0, 30));
  assert.ok(text.endsWith("LAST-MARKER\n"), "the rotation is through the fd, and the stream survives it");
});

test("npm run runtime:status names both logs", () => {
  const dir = tempStateDir("pi-status-log-");
  const result = spawnSync(process.execPath, [join(rootDir, "bin", "runtime.mjs"), "status", "--json"], {
    encoding: "utf8",
    env: { ...process.env, PI_RUNTIME_STATE_DIR: dir },
  });
  assert.equal(result.status, 0, result.stderr);
  const value = JSON.parse(result.stdout);
  assert.equal(value.nextLogPath, join(dir, `next-${runtimeKeyFor(rootDir)}.log`));
  assert.equal(value.logPath, join(dir, `runtime-${runtimeKeyFor(rootDir)}.log`));

  const human = spawnSync(process.execPath, [join(rootDir, "bin", "runtime.mjs"), "status"], {
    encoding: "utf8",
    env: { ...process.env, PI_RUNTIME_STATE_DIR: dir },
  });
  assert.match(human.stdout, /next log: .*next-/);
});

test("a declined log leaves the status line saying so", () => {
  const dir = tempStateDir("pi-status-log-");
  const result = spawnSync(process.execPath, [join(rootDir, "bin", "runtime.mjs"), "status"], {
    encoding: "utf8",
    env: { ...process.env, PI_RUNTIME_STATE_DIR: dir, PI_WEB_NEXT_LOG: "off" },
  });
  assert.match(result.stdout, /next log: off/);
});

test("the launcher sources all carry the disk log", () => {
  // The spawn shape is a source contract: a launcher that goes back to a bare
  // `stdio: "inherit"` loses the file again, and no runtime test would notice.
  for (const file of ["scripts/dev-server.mjs", "scripts/start-server.mjs", "scripts/web-dev.mjs", "scripts/lan-server.mjs"]) {
    const source = readFileSync(join(rootDir, file), "utf8");
    assert.match(source, /openNextServerLog\(/, `${file} opens the log`);
    assert.match(source, /planNextServerStdio\(/, `${file} plans the child's stdio`);
    assert.match(source, /attachNextLogTee\(/, `${file} tees the server's output to the file`);
    assert.ok(!/stdio: "inherit",/.test(source), `${file} no longer hands Next a bare inherited stdio`);
  }
});
