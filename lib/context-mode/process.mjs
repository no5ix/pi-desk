import { realpathSync } from "node:fs";
import path from "node:path";
import { analyzeBashCommand } from "../sandbox/sentinel-command-analysis.mjs";

const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
const MAX_ARGV = 256;
const MAX_ENV_KEYS = 1024;
const MAX_ENV_VALUE_BYTES = 32 * 1024;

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
  for (const [key, raw] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof raw !== "string"
      || Buffer.byteLength(raw, "utf8") > MAX_ENV_VALUE_BYTES || raw.includes("\0")) continue;
    result[key] = raw;
  }
  return result;
}

function operationComment(operation) {
  if (!operation || typeof operation !== "object" || operation.tool !== "ctx_execute"
    || typeof operation.code !== "string" || operation.code.length === 0) return "";
  const source = operation.code;
  const language = typeof operation.language === "string" ? operation.language : "unknown";
  return "\n# Context Mode " + language + " source follows:\n"
    + source.split(/\r?\n/).map((line) => "# " + line).join("\n");
}

/**
 * Execute one Context Mode process through the owning session's established
 * executor. Sentinel-approved operations use the trusted launcher; all others
 * remain inside the session's Seatbelt boundary.
 */
export async function runContextModeProcess({
  registry,
  sessionId,
  request,
  signal,
  workspaceRoots,
  requestSentinelApproval,
}) {
  const argv = request?.argv;
  if (!Array.isArray(argv) || argv.length === 0 || argv.length > MAX_ARGV
    || argv.some((arg) => typeof arg !== "string" || arg.includes("\0") || Buffer.byteLength(arg, "utf8") > 256 * 1024)) {
    throw new Error("Context Mode supplied invalid process arguments");
  }
  if (!request || typeof request.cwd !== "string" || !path.isAbsolute(request.cwd)) {
    throw new Error("Context Mode supplied an invalid working directory");
  }
  const cwd = realpathSync(request.cwd);
  const roots = (Array.isArray(workspaceRoots) ? workspaceRoots : [])
    .filter((root) => typeof root === "string")
    .map((root) => realpathSync(root));
  if (!roots.some((root) => inside(root, cwd))) {
    throw new Error("Context Mode process working directory is outside this session's approved roots");
  }
  if (signal?.aborted) return { stdoutBase64: "", stderrBase64: "", exitCode: null, killed: "cancel" };

  const env = envRecord(request.env ?? {});
  const operation = request.operation && typeof request.operation === "object" ? request.operation : {};
  const sourceIsAlreadyInArgv = typeof operation.code === "string" && argv.includes(operation.code);
  const command = "exec " + argv.map(quotePosix).join(" ")
    + (sourceIsAlreadyInArgv ? "" : operationComment(operation));
  const analysisCommand = operation.tool === "ctx_batch" && typeof operation.command === "string"
    ? operation.command
    : operation.tool === "ctx_execute" && operation.language === "shell" && typeof operation.code === "string"
      ? operation.code
      : command;
  const analysis = analyzeBashCommand({ command: analysisCommand, cwd, workspaceRoots: roots });
  const requiresSentinel = analysis.requiresSentinel === true || operation.tool === "ctx_execute";
  const reviewedAnalysis = requiresSentinel && analysis.requiresSentinel !== true
    ? { ...analysis, requiresSentinel: true, reasons: [...analysis.reasons, "Context Mode code execution requires Sentinel review"] }
    : analysis;

  let approval;
  if (requiresSentinel) {
    if (typeof requestSentinelApproval !== "function") throw new Error("Sentinel approval is unavailable; Context Mode execution was refused");
    const verdict = await requestSentinelApproval({
      command,
      cwd,
      env,
      analysis: reviewedAnalysis,
      signal,
      executionBoundary: "host-approved-context-mode",
    });
    if (verdict?.decision !== "approve" || typeof verdict.requestId !== "string") {
      throw new Error(verdict?.reason || "Sentinel denied this Context Mode operation; nothing was executed.");
    }
    approval = verdict;
  }

  const timeoutMs = Number.isFinite(request.timeoutMs) && request.timeoutMs > 0
    ? Math.min(2_147_000_000, Math.floor(request.timeoutMs))
    : undefined;
  const timeout = timeoutMs === undefined ? undefined : Math.max(1, Math.ceil(timeoutMs / 1000));
  const maxBytes = Number.isSafeInteger(request.maxBytes) && request.maxBytes > 0
    ? Math.min(64 * 1024 * 1024, request.maxBytes)
    : DEFAULT_MAX_BYTES;
  const output = [];
  let outputBytes = 0;
  let outputExceeded = false;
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
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    outputBytes += data.length;
    if (outputBytes > maxBytes) {
      outputExceeded = true;
      controller.abort();
      return;
    }
    output.push(data);
  };
  let result;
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
    if (!controller.signal.aborted) throw error;
    result = { exitCode: null, cancelled: true };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }

  const killed = outputExceeded ? "output" : timedOut ? "timeout"
    : externallyCancelled || result?.cancelled || controller.signal.aborted ? "cancel" : null;
  const bytes = killed === "output" ? Buffer.alloc(0) : Buffer.concat(output);
  return {
    stdoutBase64: bytes.toString("base64"),
    stderrBase64: "",
    exitCode: Number.isInteger(result?.exitCode) ? result.exitCode : null,
    killed,
    ...(typeof result?.signal === "string" ? { exitSignal: result.signal } : {}),
  };
}
