// The runtime's memory report, asked of a real runtime over its real socket.
//
// The report exists to answer one question in the field: a `pi-desk-runtime` process has been up
// for a long time, it is large, and the person diagnosing it needs to know which sessions are
// loaded, why each one is loaded, what the replay window is holding, what the idempotency cache is
// holding, and what the limits are. Everything in the answer is a counter the process already
// keeps, so the only way to know the report is cheap and honest is to ask a running process.
//
// The rules this file pins:
//   - `runtime.memory` is in the contract, is answered by the runtime, and is **authenticated**:
//     an untokened request is refused, because the report names session ids and cwd paths.
//   - the answer is bounded in size (session rows by `limit`), and never carries transcript,
//     prompt, tool output, credential or environment content.
//   - the limits in the answer are the limits the process applies, in the same numbers, so a report
//     and a configuration cannot drift apart.
//   - the trend comes from the sample ring, which is bounded in count.

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { createJiti } from "jiti";

import { RuntimeTransport } from "../lib/runtime-ipc.ts";
// host.ts reaches rpc-manager through extensionless imports, which only the
// runtime's resolve hook (or jiti) resolves: load it the way host-harness does.
const { RuntimeHost } = await createJiti(import.meta.url, { interopDefault: true }).import("./host.ts");
import { RUNTIME_METHODS, RUNTIME_PROTOCOL_VERSION } from "../lib/runtime-protocol.ts";
import { readRuntimeEndpoint, runtimeInstanceKey } from "../lib/runtime-endpoint.ts";
import {
  DEFAULT_MEMORY_MAX_SAMPLES,
  DEFAULT_MEMORY_SAMPLE_INTERVAL_MS,
  DEFAULT_REPLAY_MAX_FRAME_BYTES,
} from "../lib/runtime-memory-settings.mjs";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

function runtimeEnv(agentDir, projectRoot) {
  const env = { ...process.env };
  // The launcher's own coordinates name the checkout this shell was started from. Inherited, they
  // would point this runtime at another checkout's state, which is the opposite of a throwaway.
  for (const key of ["PI_RUNTIME_CWD", "PI_RUNTIME_PROJECT_ROOT", "PI_RUNTIME_LOG", "PI_RUNTIME_ENDPOINT_FILE",
    "PI_RUNTIME_STATE_DIR", "PI_RUNTIME_SOCKET_DIR", "PI_RUNTIME_INSTANCE_KEY"]) {
    delete env[key];
  }
  env.PI_CODING_AGENT_DIR = agentDir;
  env.PI_RUNTIME_CWD = projectRoot;
  env.PI_RUNTIME_PROJECT_ROOT = projectRoot;
  env.PI_RUNTIME_STATE_DIR = join(agentDir, "runtime-state");
  env.PI_RUNTIME_SOCKET_DIR = join(agentDir, "runtime-sockets");
  return env;
}

/**
 * A real runtime, in a throwaway agent dir, sampled on a fast beat.
 *
 * The sampling interval is driven down to a second so the test can prove the ring is being
 * filled by the process's own clock - a diagnostic that has to be asked to record anything is a
 * diagnostic that answers "no data" for the eight hours that matter.
 */
async function withRuntime(run) {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-runtime-memory-agent-"));
  const projectRoot = mkdtempSync(join(tmpdir(), "pi-runtime-memory-project-"));
  const env = runtimeEnv(agentDir, projectRoot);
  env.PI_RUNTIME_MEMORY_SAMPLE_MS = "1000";
  const child = spawn(process.execPath, [
    "--import", join(repoRoot, "runtime/register-hook.mjs"),
    join(repoRoot, "runtime/start.mjs"),
  ], {
    cwd: repoRoot,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const logs = [];
  child.stdout.on("data", (chunk) => logs.push(String(chunk)));
  child.stderr.on("data", (chunk) => logs.push(String(chunk)));

  const key = runtimeInstanceKey(projectRoot, env);
  const deadline = Date.now() + 90_000;
  let endpoint = null;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      assert.fail(`the runtime exited before it was ready (code ${String(child.exitCode)}):\n${logs.join("")}`);
    }
    endpoint = readRuntimeEndpoint(key, env);
    if (endpoint) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!endpoint) {
    child.kill("SIGKILL");
    assert.fail(`the runtime never wrote its endpoint record.\nlogs:\n${logs.join("")}`);
  }
  const transport = new RuntimeTransport(endpoint);
  try {
    await run({ endpoint, transport, logs, agentDir, projectRoot, env });
  } finally {
    transport.close();
    if (child.exitCode === null) child.kill("SIGTERM");
    const stopped = Date.now() + 20_000;
    while (child.exitCode === null && Date.now() < stopped) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (child.exitCode === null) child.kill("SIGKILL");
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(projectRoot, { recursive: true, force: true });
  }
}

async function memoryReport(transport, params = {}) {
  return transport.rpc({ method: "runtime.memory", params, protocol: RUNTIME_PROTOCOL_VERSION });
}

test("RuntimeHost applies the configured replay frame ceiling to live retention", () => {
  const previous = process.env.PI_RUNTIME_REPLAY_MAX_FRAME_MB;
  process.env.PI_RUNTIME_REPLAY_MAX_FRAME_MB = "0.5";
  try {
    const host = new RuntimeHost({
      runtimeId: "memory-test",
      cwd: tmpdir(),
      agentDir: tmpdir(),
      appVersion: "test",
      startedAt: Date.now(),
      log: () => {},
      stateDir: tmpdir(),
      key: "memory-test",
    });
    const live = [];
    host.events.subscribe((frame) => live.push(frame));
    host.events.publish("session-a", "session_event", { text: "x".repeat(300_000) });
    assert.equal(host.events.window.events, 0,
      "the configured 0.5 MB ceiling rejects a frame whose estimated retained size is larger");
    assert.equal(host.events.counters.unretained, 1);
    assert.equal(live.length, 1, "oversized events are still delivered to connected subscribers");
  } finally {
    if (previous === undefined) delete process.env.PI_RUNTIME_REPLAY_MAX_FRAME_MB;
    else process.env.PI_RUNTIME_REPLAY_MAX_FRAME_MB = previous;
  }
});

test("repeated runtime events and samples stay inside their configured retention bounds", () => {
  const previousSamples = process.env.PI_RUNTIME_MEMORY_SAMPLES;
  process.env.PI_RUNTIME_MEMORY_SAMPLES = "16";
  try {
    const host = new RuntimeHost({
      runtimeId: "bounded-workload",
      cwd: tmpdir(),
      agentDir: tmpdir(),
      appVersion: "test",
      startedAt: Date.now(),
      log: () => {},
      stateDir: tmpdir(),
      key: "bounded-workload",
    });
    for (let i = 0; i < 8_000; i += 1) {
      host.events.publish("session-a", "session_event", { text: "x".repeat(2_048), index: i });
      host.noteMemorySample(i + 1);
    }
    assert.ok(host.events.window.events <= 4_000, "the replay count remains bounded");
    assert.ok(host.events.window.bytes <= 24 * 1024 * 1024, "the replay byte budget remains bounded");
    assert.equal(host.memorySampleSeries().length, 16, "the diagnostic history remains count-bounded");
    assert.equal(host.memorySampleSeries()[0].at, 7_985, "the oldest retained sample advances with the ring");
  } finally {
    if (previousSamples === undefined) delete process.env.PI_RUNTIME_MEMORY_SAMPLES;
    else process.env.PI_RUNTIME_MEMORY_SAMPLES = previousSamples;
  }
});

test("runtime.memory is in the contract, and the runtime answers it", async () => {
  assert.ok(RUNTIME_METHODS.includes("runtime.memory"), "the method is part of the wire contract");
  await withRuntime(async ({ transport, endpoint }) => {
    const report = await memoryReport(transport, { limit: 5 });
    assert.ok(report && report.runtimeId, `the report answers: ${JSON.stringify(report).slice(0, 400)}`);
    assert.equal(report.runtimeId, endpoint.runtimeId);
    assert.ok(report.pid > 0 && report.pid !== process.pid, "the numbers describe the runtime process, not the caller");
    assert.ok(report.uptimeMs >= 0);
    assert.match(report.nodeVersion, /^v\d+/, "the report names the runtime's node, which is the process being diagnosed");

    // The process block: the axes a person reads first, and the one that tells them which axis is
    // the real one.
    assert.ok(report.process.rss > 0, "RSS is reported");
    assert.ok(report.process.heapUsed > 0 && report.process.heapTotal >= report.process.heapUsed, "the heap is reported");
    assert.ok(report.process.heapUtilization >= 0 && report.process.heapUtilization <= 100, "the heap ratio is a percentage");
    assert.equal(typeof report.process.arrayBuffers, "number");
    assert.ok(report.process.external >= report.process.arrayBuffers,
      "Node's arrayBuffers counter is included in external memory and must not be added to it");
    assert.equal(report.process.gcAvailable, false, "the runtime is not started with --expose-gc");

    // Sessions, resources, replay, idempotency, valve: every block answers, with counters.
    for (const key of ["sessions", "retention", "resources", "replay", "idempotency", "idleValve", "limits", "samples", "largest"]) {
      assert.ok(report[key], `the report carries ${key}`);
    }
    assert.ok(Array.isArray(report.retention.sessions));
    assert.equal(report.retention.limit, 5);
    assert.ok(report.retention.covered >= report.retention.sessions.length);
    assert.ok(report.sessions.total >= report.sessions.running);
    assert.ok(report.idempotency.bytes >= 0 && report.idempotency.entries >= 0);
    assert.ok(report.resources.mcpProcesses >= 0);

    // The largest-categories list is sorted, so the first line is the answer.
    const sizes = report.largest.map((entry) => entry.bytes);
    assert.deepEqual(sizes, [...sizes].sort((a, b) => b - a), "the categories are ranked");
    assert.ok(report.largest.every((entry) => typeof entry.note === "string" && entry.note.length > 0));
    const external = report.largest.find((entry) => entry.category === "external memory");
    const arrayBuffers = report.largest.find((entry) => entry.category === "array buffers (included in external)");
    assert.equal(external?.bytes, report.process.external);
    assert.equal(arrayBuffers?.bytes, report.process.arrayBuffers);
    assert.match(external?.note ?? "", /includes the arrayBuffers counter/i);
    assert.match(arrayBuffers?.note ?? "", /subset of external/i);
  });
});

test("the report's limits are the limits the process applies, and the trend is being recorded", async () => {
  await withRuntime(async ({ transport }) => {
    const report = await memoryReport(transport, { limit: 3 });

    assert.equal(report.replay.maxFrameBytes, DEFAULT_REPLAY_MAX_FRAME_BYTES,
      "the per-event ceiling in the report is the ceiling the window enforces");
    assert.ok(report.replay.maxBytes > report.replay.maxFrameBytes, "one event's ceiling is below the window's budget");
    assert.ok(report.idempotency.maxBytes > 0 && report.idempotency.maxValueBytes > 0, "the cache is bounded in bytes, in the report's own words");
    assert.ok(report.idempotency.maxKeys > 0);
    assert.ok(report.idleValve.capBytes > 0 && report.idleValve.idleTimeoutMs > 0);
    assert.equal(report.idleValve.pressureEnabled, false, "the heap-pressure policy is off unless it is asked for");
    assert.ok(report.limits.env.PI_RUNTIME_REPLAY_MAX_FRAME_MB.includes("MB"));

    // The sampler runs on the process's own clock: with the beat driven to a second, a report asked
    // a few seconds after boot carries samples, and the trend's shape is checkable.
    assert.equal(report.samples.intervalMs, 1000, "the beat the environment asked for is the beat in the report");
    assert.equal(report.samples.maxSamples, DEFAULT_MEMORY_MAX_SAMPLES);
    assert.equal(DEFAULT_MEMORY_MAX_SAMPLES, 2_880, "the default ring retains 48 hours at one-minute sampling");
    assert.equal(report.samples.count, report.samples.series.length);
    assert.ok(report.samples.count >= 1, `the sampler recorded at least one sample: ${String(report.samples.count)}`);
    const sample = report.samples.series[report.samples.series.length - 1];
    for (const field of ["at", "rss", "heapUsed", "heapTotal", "external", "arrayBuffers", "sessions",
      "running", "listeners", "streams", "pendingRpc", "replayEvents", "replayBytes",
      "idempotencyEntries", "idempotencyBytes"]) {
      assert.equal(typeof sample[field], "number", `a sample carries ${field} as a number`);
    }
    // A sample is a handful of numbers. That is what makes an eight-hour trend affordable.
    const serialized = JSON.stringify(report.samples.series[0]);
    assert.ok(serialized.length < 1_000, `one sample is small: ${serialized}`);
    assert.ok(!serialized.includes("prompt"), "the trend carries no conversation content");

    // The whole report is a report, not a transcript: bounded, and free of conversation content.
    const whole = JSON.stringify(report);
    assert.ok(whole.length < 250_000, `a report with no sessions is small: ${String(whole.length)} bytes`);
    // The privacy rule, stated as keys: the report describes sessions by id, cwd, counters and one
    // `stat`. A conversation's fields must not appear in it at all - the notes are allowed to use
    // the *word* "transcript" to explain a byte total, and that is not a transcript. `entries` is
    // the one conversation-adjacent key the row carries, and it is always null: an entry count means
    // walking the transcript, and the assertion below is what keeps it that way.
    for (const forbidden of ['"messages"', '"prompt"', '"content"', '"summary"', '"arguments"', '"text"',
      '"thinking"', '"toolCallId"', "api_key", "apiKey", "Bearer ", "sk-ant-",
      "ANTHROPIC_API_KEY", "PI_CODING_AGENT_DIR"]) {
      assert.ok(!whole.includes(forbidden), `the report must not carry ${forbidden}`);
    }
    // The rows name a session and its folder, and nothing else about the conversation.
    if (report.retention.sessions.length > 0) {
      const row = report.retention.sessions[0];
      assert.equal(row.entries, null, "an entry count means walking the transcript, and the report is not allowed to");
      assert.deepEqual(Object.keys(row).sort(), [
        "activeCustomUis", "bytes", "cwd", "eligibleForIdleEviction", "entries", "hasActiveTools",
        "idleForMs", "internalListeners", "lastActivityMsAgo", "lastViewerMsAgo", "listeners",
        "loadedForMs", "pendingExtensionRequests", "queuedComposer", "retentionReason", "sessionLabel",
        "sessionId", "state", "viewer",
      ].sort(), "a session row is counters, a label, and the reason");
    }
  });
});

test("the report is authenticated, and the sampling default is the documented minute", async () => {
  await withRuntime(async ({ transport, endpoint, env }) => {
    assert.equal(env.PI_RUNTIME_MEMORY_SAMPLE_MS, "1000", "this test drives the beat; the default is the next assertion");
    assert.equal(DEFAULT_MEMORY_SAMPLE_INTERVAL_MS, 60_000, "the default beat is one minute, and the report's own env says so");

    // The report is served over the runtime's socket, so it inherits the socket's rule: a request
    // without the token gets nothing. It names session ids, cwds and counts, and remote access
    // reaches the web process, never this socket.
    const unauthenticated = await fetch(`http://127.0.0.1:${endpoint.port ?? 0}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-pi-protocol": String(RUNTIME_PROTOCOL_VERSION) },
      body: JSON.stringify({ method: "runtime.memory", params: {}, protocol: RUNTIME_PROTOCOL_VERSION }),
    }).catch((error) => ({ status: 0, text: String(error) }));
    if (endpoint.transport === "tcp") {
      assert.equal(unauthenticated.status, 401, "the socket refuses an untokened report");
    }
    // And the method is answered only through the contract: a name the contract does not carry is
    // refused, so a report cannot become an arbitrary method probe.
    const unknown = await transport.rpc({ method: "runtime.doesNotExist", params: {}, protocol: RUNTIME_PROTOCOL_VERSION })
      .catch((error) => error);
    assert.match(String(unknown), /does not answer|Unknown runtime method|not in the contract|not supported/i, String(unknown));
  });
});

test("the idle valve answers when asked, and says what it released", async () => {
  await withRuntime(async ({ transport }) => {
    const answer = await transport.rpc({ method: "sessions.enforceIdleCap", params: {}, protocol: RUNTIME_PROTOCOL_VERSION });
    assert.ok(Array.isArray(answer.released), "the sweep answers with the sessions it released");
    assert.ok(typeof answer.idleTimeoutMs === "number" && typeof answer.capBytes === "number");

    // A sweep is recorded, and the report reads it back: a valve that runs in silence is a valve
    // nobody can trust.
    const report = await memoryReport(transport, { limit: 1 });
    assert.equal(report.idleValve.sweepIntervalMs > 0, true, "the runtime sweeps on its own clock by default");
    assert.ok(report.idleValve.totalReleased >= 0);
  });
});
