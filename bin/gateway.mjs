#!/usr/bin/env node
// Host-side gateway. This process is deliberately started by bin/runtime.mjs,
// never by the sandboxed Pi worker. It owns the user-facing Next.js process tree.
import { startRemoteGateway } from "../runtime/gateway.ts";
import { combinedRuntimeLogPath, gatewayLogPath, readEndpointRecord, requestRuntime } from "./runtime.mjs";
import runtimeLog from "./runtime-log.js";

const { createRuntimeLogManager } = runtimeLog;

const cwd = process.env.PI_RUNTIME_CWD ?? process.cwd();
const logManager = createRuntimeLogManager({ combinedLogPath: process.env.PI_RUNTIME_COMBINED_LOG || combinedRuntimeLogPath(cwd), env: process.env });
const log = (message, level = "INFO") => logManager.write(
  "Gateway",
  "stdout",
  level === "INFO" ? message : `[${level}] ${message}`,
  process.env.PI_RUNTIME_GATEWAY_LOG || gatewayLogPath(cwd),
);
const pollMs = 1_000;
let currentHealth = null;
let gateway = null;
let closing = false;
let consecutiveFailures = 0;

async function refreshRuntime() {
  const record = readEndpointRecord(cwd);
  if (!record) throw new Error("runtime endpoint record is missing");
  const health = await requestRuntime(record, "GET", "/health", null, 2_000);
  if (!health || health.ok === false) throw new Error("runtime health check failed");
  currentHealth = health;
  consecutiveFailures = 0;
  return health;
}

async function close(reason) {
  if (closing) return;
  closing = true;
  log(reason);
  if (gateway) {
    await gateway.close().catch((error) => log("gateway close failed: " + String(error)));
    gateway = null;
  }
  logManager.close();
  process.exit(0);
}

await refreshRuntime();
gateway = await startRemoteGateway({
  cwd,
  runtimeStatus: () => currentHealth,
  log,
});

const monitor = setInterval(async () => {
  if (closing) return;
  try {
    await refreshRuntime();
  } catch (error) {
    consecutiveFailures += 1;
    log("runtime health probe failed (" + String(consecutiveFailures) + "/3): "
      + (error instanceof Error ? error.message : String(error)));
    if (consecutiveFailures >= 3) {
      clearInterval(monitor);
      await close("runtime is no longer available; stopping its host-side gateway");
    }
  }
}, pollMs);
monitor.unref?.();

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    clearInterval(monitor);
    void close("received " + signal);
  });
}
