#!/usr/bin/env node
// The process a login-time service runs, so the Pi SDK runtime exists after a reboot.
//
// The scheduled-task scheduler lives in the runtime, so a task is due whenever that process is
// alive: a web restart, a Ctrl-C and a deploy all keep the schedule. A reboot does not - nothing
// starts the runtime at login, so the machine comes back and the schedule stays asleep until a
// human opens Pi Desk. This file is the thing the service runs, and it has exactly two jobs:
//
//   - **A runtime is already running?** Say so and exit 0. It is the user's daemon: adopted, never
//     restarted, never signalled, never replaced. Exiting cleanly is also what stops launchd's
//     `KeepAlive` from restarting the job forever, and a second runtime over a live listener is the
//     socket-stealing outage `lib/runtime-endpoint.ts` refuses to allow.
//   - **Nothing is running?** Start one as a child of this process and stay attached to it. The
//     service manager then sees a running service, and its restart policy applies to the runtime
//     through this process: if the runtime crashes, this process exits with it and launchd /
//     systemd starts a new pair.
//
// It never kills, never unlinks a socket, never deletes an endpoint record, and never starts a web
// server. Those are the user's commands (`npm run runtime:stop`) and the app's process.
import { spawn } from "node:child_process";
import {
  REPO_ROOT,
  RUNTIME_START_ARGS,
  spawnRuntimeWorker,
  probeEndpoint,
  readEndpointRecord,
  runtimeLogPath,
  ensureHostGateway,
} from "../bin/runtime.mjs";

function log(line) {
  const stamp = new Date().toISOString();
  // stdout goes where the service manager collects it (launchd's StandardOutPath, systemd's journal).
  console.log(`[pi-desk-runtime-service] ${stamp} ${line}`);
}

const cwd = process.env.PI_RUNTIME_CWD || process.cwd();
const env = process.env;
const logPath = env.PI_RUNTIME_LOG || runtimeLogPath(cwd, env);

const record = readEndpointRecord(cwd, env);
const probe = await probeEndpoint(record);
if (probe.live) {
  log(`a runtime for ${cwd} is already running${record?.pid ? ` (pid ${record.pid})` : ""}: adopted, nothing to supervise.`);
  try {
    await ensureHostGateway({ cwd, env, logPath });
    log("host-side gateway is ready; Next.js remains on-demand.");
  } catch (error) {
    log("host-side gateway could not start: " + (error instanceof Error ? error.message : String(error)));
  }
  process.exit(0);
}

log(`no runtime answers for ${cwd} (${probe.reason}); starting one as this process's child. Log: ${logPath}`);
// The shared sandbox plan: in strict mode the worker starts under /usr/bin/sandbox-exec
// (fail closed); otherwise this is the plain spawn it has always been.
const started = spawnRuntimeWorker({ cwd, env, logPath, stdio: "inherit" });
if (!started.ok) {
  log("strict sandbox refused the runtime start: " + started.reason);
  process.exit(4);
}
const child = started.child;

child.on("error", (error) => {
  log(`the runtime could not start: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});

child.on("exit", (code, signal) => {
  // 3 is `EXIT_ALREADY_RUNNING`: this process lost the address race to a runtime that is running
  // and healthy. There is nothing for the service to supervise, and a restart loop is not an answer.
  if (code === 3) {
    log("the runtime reported a live runtime already owning its address: nothing to supervise. Exiting cleanly.");
    process.exit(0);
  }
  log(`the runtime exited (code ${String(code)}${signal ? `, signal ${signal}` : ""}); the service manager decides what happens next.`);
  process.exit(signal ? 1 : (typeof code === "number" ? code : 1));
});

// The service owns the worker, while the gateway is a detached host-side sibling.
// Wait for the worker's authenticated endpoint before bringing up Tailscale Serve.
const readyDeadline = Date.now() + 45_000;
let runtimeReady = false;
while (Date.now() < readyDeadline) {
  if (child.exitCode !== null || child.signalCode !== null) break;
  const readyRecord = readEndpointRecord(cwd, env);
  if (readyRecord) {
    const ready = await probeEndpoint(readyRecord, 1_500);
    if (ready.live) { runtimeReady = true; break; }
  }
  await new Promise((resolve) => setTimeout(resolve, 150));
}
if (runtimeReady) {
  try {
    await ensureHostGateway({ cwd, env, logPath });
    log("host-side gateway is ready; Next.js remains on-demand.");
  } catch (error) {
    log("host-side gateway could not start: " + (error instanceof Error ? error.message : String(error)));
  }
} else {
  log("runtime did not become ready in time; the host-side gateway was not started.");
}



for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    // Pass the signal to the runtime, which stops its own way (flush sessions, stop MCP children,
    // release the scheduler lease). This process then exits with the child.
    log(`received ${signal}; forwarding it to the runtime (pid ${String(child.pid)}).`);
    child.kill(signal);
  });
}
