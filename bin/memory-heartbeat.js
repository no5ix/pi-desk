"use strict";
// The web server's last memory sample, on disk, for the process that supervises it.
//
// A process that dies of a heap OOM takes its numbers with it: there is no heap to
// inspect in the morning, and the debug route is answered by the process that died.
// So the meter writes one small JSON per sample (lib/server-memory.ts) at the path
// its launcher names, and the supervisor reads it back when the child exits — which
// is the only moment the number is worth anything:
//
//   [pi-web] the Next.js server exited unexpectedly (an abort — the shape of a V8 heap
//   OOM ...) — restarting the web server in 1 s ...
//   [pi-web] the server's last memory sample: web rss 3776 MB, heap 456/554 MB,
//   external 307 MB, arrayBuffers 184 MB, managed 745 MB (peak 795 MB, 35% of the
//   2240 MB ceiling); runtime rss 834 MB (3 sessions); trend rising 41 MB/min
//
// The launcher owns the path (it knows the port, and two checkouts run side by side),
// and the sampler only writes when the variable is set — a server started bare
// (`next dev`) writes nothing. The path lives beside the runtime's endpoint records,
// mirroring `lib/runtime-endpoint.ts`'s precedence: `PI_RUNTIME_STATE_DIR`, else
// `<agentDir>/pi-desk/runtime`, with `PI_CODING_AGENT_DIR` honoured. The two files
// are kept honest by `lib/memory-heartbeat.test.mjs`, which pins the precedence.
//
// The file is one line of a few hundred bytes, rewritten on the sampler's beat (30 s
// at rest, 5 s under pressure). It is not a log, not a history, and not a secret: it
// holds no paths, no session content, no names.

const { homedir } = require("node:os");
const { existsSync, readFileSync } = require("node:fs");
const { join, resolve } = require("node:path");

/** pi's agent directory, mirroring `agentDirFromEnv` in lib/runtime-endpoint.ts. */
function agentDirFromEnv(env = process.env) {
  const fromEnv = env.PI_CODING_AGENT_DIR;
  if (fromEnv) return fromEnv.startsWith("~") ? join(homedir(), fromEnv.slice(1)) : resolve(fromEnv);
  return join(homedir(), ".pi", "agent");
}

/** `<agentDir>/pi-desk/runtime`, or `PI_RUNTIME_STATE_DIR` — the runtime's own state folder. */
function runtimeStateDir(env = process.env) {
  return env.PI_RUNTIME_STATE_DIR ? resolve(env.PI_RUNTIME_STATE_DIR) : join(agentDirFromEnv(env), "pi-desk", "runtime");
}

/**
 * The heartbeat file for one web server. Keyed by port, because the launchers
 * allocate the port and several checkouts run at once; 0 or a non-number keeps the
 * name stable so a launcher without a port still has one file to read.
 */
function memoryHeartbeatPath(port, env = process.env) {
  const key = Number.isFinite(Number(port)) && Number(port) > 0 ? String(Number(port)) : "default";
  return join(runtimeStateDir(env), `web-memory-${key}.json`);
}

/** The last sample, or null when there is none (never started, deleted, half-written). */
function readMemoryHeartbeat(path, env = process.env) {
  if (!path) return null;
  // The directory is created by the runtime; a web server that starts before it has
  // none writes nothing, so a missing file is the normal case and not an error.
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

module.exports = {
  agentDirFromEnv,
  memoryHeartbeatPath,
  readMemoryHeartbeat,
  runtimeStateDir,
};
