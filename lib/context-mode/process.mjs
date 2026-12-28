import { closeSync, openSync, realpathSync, statSync, unlinkSync, writeSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { constants as BUFFER_LIMITS } from "node:buffer";
import path from "node:path";
import { authorizeSentinelCommand } from "../sandbox/sentinel-command-authorization.mjs";

const DEFAULT_MAX_BYTES = BUFFER_LIMITS.MAX_STRING_LENGTH;
const MAX_ARGV = 256;
const MAX_ARG_BYTES = 256 * 1024;
const MAX_ENV_KEYS = 1024;
const MAX_ENV_VALUE_BYTES = 32 * 1024;
const MAX_ENV_TOTAL_BYTES = 1024 * 1024;

function inside(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

function quotePosix(value) {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

function envRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Context Mode supplied an invalid process environment");
  }
  const entries = Object.entries(value);
  if (entries.length > MAX_ENV_KEYS) throw new Error("Context Mode process environment is too large");
  const result = {};
  let totalBytes = 0;
  for (const [key, raw] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof raw !== "string"
      || Buffer.byteLength(raw, "utf8") > MAX_ENV_VALUE_BYTES || raw.includes("\0")) continue;
    totalBytes += Buffer.byteLength(key, "utf8") + Buffer.byteLength(raw, "utf8");
    if (totalBytes > MAX_ENV_TOTAL_BYTES) throw new Error("Context Mode process environment is too large");
    result[key] = raw;
  }
  return result;
}

function operationComment(operation) {
  if (!operation || typeof operation !== "object" || operation.tool !== "ctx_execute"
    || typeof operation.code !== "string" || operation.code.length === 0) return "";
  const language = typeof operation.language === "string" ? operation.language : "unknown";
  return "\n# Context Mode " + language + " source follows:\n"
    + operation.code.split(/\r?\n/).map((line) => "# " + line).join("\n");
}

function writeAll(fd, buffer, length) {
  let offset = 0;
  while (offset < length) {
    const written = writeSync(fd, buffer, offset, length - offset);
    if (written <= 0) throw new Error("Context Mode output file write made no progress");
    offset += written;
  }
}

/**
 * Execute one Context Mode process through the owning session's established
 * executor. Sentinel-approved operations use the trusted launcher; all others
 * remain inside the session's Seatbelt boundary. Output is handed back through
 * the session-private temp directory to avoid oversized RPC frames.
 */
export async function runContextModeProcess({
  registry,
  sessionId,
  request,
  signal,
  workspaceRoot,
  workspaceRoots,
  requestSentinelApproval,
}) {
  const ownerSession = registry.getSession(sessionId);
  if (!ownerSession) {
    throw new Error("Context Mode session executor is unavailable");
  }
  const argv = request?.argv;
  if (!Array.isArray(argv) || argv.length === 0 || argv.length > MAX_ARGV
    || argv.some((arg) => typeof arg !== "string" || arg.includes("\0") || Buffer.byteLength(arg, "utf8") > MAX_ARG_BYTES)) {
    throw new Error("Context Mode supplied invalid process arguments");
  }
  if (!request || typeof request.cwd !== "string" || !path.isAbsolute(request.cwd)) {
    throw new Error("Context Mode supplied an invalid working directory");
  }
  const cwd = realpathSync(request.cwd);
  const resolveCurrentRoots = () => {
    const candidates = [
      ...(typeof workspaceRoot === "string" ? [workspaceRoot] : []),
      ...(Array.isArray(workspaceRoots) && typeof workspaceRoot !== "string" ? workspaceRoots : []),
      ...(registry.getSessionWritableRoots(sessionId) ?? []),
    ];
    const resolved = [];
    for (const root of candidates) {
      if (typeof root !== "string") continue;
      try {
        const canonical = realpathSync(root);
        if (!resolved.includes(canonical)) resolved.push(canonical);
      } catch { /* missing roots grant no access */ }
    }
    return resolved;
  };
  let roots = resolveCurrentRoots();
  const rootSnapshot = JSON.stringify([...roots].sort());
  if (!roots.some((root) => inside(root, cwd))) {
    throw new Error("Context Mode process working directory is outside this session's approved roots");
  }
  if (signal?.aborted) return { stdoutBase64: "", stderrBase64: "", exitCode: null, killed: "cancel" };

  const env = envRecord(request.env ?? {});
  const operation = request.operation && typeof request.operation === "object" ? request.operation : {};
  if (operation.tool !== "ctx_execute" && operation.tool !== "ctx_batch") {
    throw new Error("Context Mode host bridge accepts only ctx_execute and ctx_batch operations");
  }
  if (typeof operation.code === "string" && operation.code.includes("\0")) {
    throw new Error("Context Mode source contains an invalid null byte");
  }
  const sourceIsAlreadyInArgv = typeof operation.code === "string" && argv.includes(operation.code);
  const command = "exec " + argv.map(quotePosix).join(" ")
    + (sourceIsAlreadyInArgv ? "" : operationComment(operation));
  const analysisCommand = operation.tool === "ctx_batch" && typeof operation.command === "string"
    ? operation.command
    : operation.tool === "ctx_execute" && operation.language === "shell" && typeof operation.code === "string"
      ? operation.code
      : command;
  const review = await authorizeSentinelCommand({
    command,
    analysisCommand,
    cwd,
    env,
    signal,
    workspaceRoots: roots,
    requestSentinelApproval,
    executionBoundary: "host-approved-context-mode",
    requireApprovalWhenMissing: true,
  });
  if (review.cancelled) return { stdoutBase64: "", stderrBase64: "", exitCode: null, killed: "cancel" };
  const approval = review.approval;

  // Sentinel review is asynchronous. Never let an approval obtained for a
  // retired session or stale writable-root snapshot authorize a replacement.
  if (registry.getSession(sessionId) !== ownerSession) {
    throw new Error("the Context Mode owning session changed during Sentinel review; nothing was executed");
  }
  roots = resolveCurrentRoots();
  if (JSON.stringify([...roots].sort()) !== rootSnapshot) {
    throw new Error("Context Mode session writable roots changed during Sentinel review; nothing was executed");
  }
  if (!roots.some((root) => inside(root, cwd))) {
    throw new Error("Context Mode process working directory is no longer inside this session's approved roots");
  }
  if (typeof ownerSession.tempDir !== "string") {
    throw new Error("Context Mode session temporary directory is unavailable");
  }
  const tempDir = realpathSync(ownerSession.tempDir);
  const tempStat = statSync(tempDir);
  if (!tempStat.isDirectory() || (tempStat.mode & 0o077) !== 0) {
    throw new Error("Context Mode session temporary directory is not private");
  }
  const outputFile = path.join(tempDir, "ctx-mode-output-" + randomUUID() + ".bin");
  const outputFd = openSync(outputFile, "wx", 0o600);

  const timeoutMs = Number.isFinite(request.timeoutMs) && request.timeoutMs > 0
    ? Math.min(2_147_000_000, Math.floor(request.timeoutMs))
    : undefined;
  const timeout = timeoutMs === undefined ? undefined : Math.max(1, Math.ceil(timeoutMs / 1000));
  const maxBytes = Number.isSafeInteger(request.maxBytes) && request.maxBytes > 0
    ? Math.min(BUFFER_LIMITS.MAX_STRING_LENGTH, request.maxBytes)
    : DEFAULT_MAX_BYTES;
  let outputBytes = 0;
  let outputExceeded = false;
  let outputWriteError = "";
  let timedOut = false;
  let externallyCancelled = false;
  const controller = new AbortController();
  const onAbort = () => { externallyCancelled = true; controller.abort(); };
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();
  const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onData = (chunk) => {
    if (outputExceeded || outputWriteError) return;
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const remaining = Math.max(0, maxBytes - outputBytes);
    const accepted = Math.min(remaining, data.length);
    try {
      writeAll(outputFd, data, accepted);
    } catch (error) {
      outputWriteError = error instanceof Error ? error.message : String(error);
      controller.abort();
      return;
    }
    outputBytes += accepted;
    if (accepted < data.length) {
      outputExceeded = true;
      controller.abort();
    }
  };

  let result;
  let executionError;
  try {
    const options = {
      command,
      cwd,
      env,
      timeout,
      onData,
      signal: controller.signal,
      ...(approval ? { shellPath: "/bin/bash", requestId: approval.requestId } : {}),
    };
    result = approval
      ? await registry.runApprovedBash(options)
      : await registry.runBash(options);
  } catch (error) {
    if (!controller.signal.aborted) executionError = error;
    else result = { exitCode: null, cancelled: true };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    try { closeSync(outputFd); } catch {}
  }
  if (executionError) {
    try { unlinkSync(outputFile); } catch {}
    throw executionError;
  }

  const killed = outputExceeded ? "output" : timedOut ? "timeout"
    : externallyCancelled || (result?.cancelled && !outputWriteError) ? "cancel" : null;
  return {
    stdoutFile: outputFile,
    stderrBase64: outputWriteError ? Buffer.from(outputWriteError, "utf8").toString("base64") : "",
    exitCode: outputWriteError ? 1 : Number.isInteger(result?.exitCode) ? result.exitCode : null,
    killed,
    ...(typeof result?.signal === "string" ? { exitSignal: result.signal } : {}),
  };
}
