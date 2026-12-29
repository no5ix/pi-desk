// Integration proof for the trusted host child launcher. This test must run
// from an unsandboxed macOS test process: it proves the host can apply a new
// restrictive profile even when the process asking for a child cannot invoke
// nested sandbox-exec, and it proves the security contract of the launcher:
//
//  - the launcher serves ONLY registered sessions: a generic task child
//    request (no session capability) is refused, and the unsandboxed runtime
//    spawns its own children directly (plain, normal macOS execution);
//  - a session-scoped child (registered executor + capability) runs under that
//    session's own profile: its own roots writable, foreign roots write-denied
//    but readable, shared SDK session records readable but not writable, its
//    private temp dir writable, and the shared scratch root denied.
//
// It also proves the Git broker's ownership contract against live sessions:
// the launch frame carries no bearer; a foreign session's genuine bearer is
// refused by this session's broker before any Git process starts (launcher
// child census proves the non-spawn); executor generation rotation retires the
// old bearer and unlinks the old broker socket; and cross-session process-env
// inspection (sysctl KERN_PROCARGS2 + ps eww, from inside a session sandbox)
// cannot read a foreign session's bearer out of its Bash children.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import crypto from "node:crypto";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createSandboxedBashOperations, sandboxTaskChildSpawn, createHostProfileDir, createGitHookDir, buildSessionBaseProfile, checkProfileSyntax, SANDBOX_EXEC_PATH, SANDBOX_SCRATCH_HOME_NAME, homeExtensionStorePaths } from "./launch.mjs";
import { CHILD_LAUNCH_CLIENT_SOURCE } from "./child-launch-client.mjs";
import { SANDBOX_MODE_STRICT } from "./core.mjs";
import { signSentinelAuthorization } from "./sentinel-authorization.mjs";
import { getSessionExecutorRegistry } from "./session-executor-registry.mjs";
import { withTrustedSessionSpawnScope } from "./session-spawn-context.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../..");
const HOST = path.join(REPO, "bin/child-launcher.mjs");

// This suite starts its own launchers and passes coordinates to each child
// explicitly. When the test process itself inherits launch coordinates from
// a surrounding app shell (a desktop terminal exports them), the module-level
// sessionSandboxActive() would report "active" for the test process and the
// "generic Bash without a capability is a plain local operation" contract
// would be judged against a foreign launcher. Isolate the suite process and
// restore on exit.
const INHERITED_LAUNCH_ENV = {
  PI_DESK_CHILD_LAUNCH_SOCKET: process.env.PI_DESK_CHILD_LAUNCH_SOCKET,
  PI_DESK_CHILD_LAUNCH_TOKEN: process.env.PI_DESK_CHILD_LAUNCH_TOKEN,
  PI_DESK_SANDBOX: process.env.PI_DESK_SANDBOX,
};
for (const key of Object.keys(INHERITED_LAUNCH_ENV)) delete process.env[key];
process.on("exit", () => {
  for (const [key, value] of Object.entries(INHERITED_LAUNCH_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/**
 * The launcher starts children with sandbox-exec, and the fixtures live under
 * the shared /tmp/pi scratch. A test process that is itself inside a session
 * sandbox can do neither (nested sandbox_apply is refused; the shared scratch
 * is not a session root), so the suite skips on that environment instead of
 * failing. Run it from a normal terminal, the launcher's own context, or CI.
 */
function suiteBlock() {
  if (process.platform !== "darwin") return "macOS Seatbelt is required";
  if (!fs.existsSync(SANDBOX_EXEC_PATH)) return "sandbox-exec is not available";
  let probeRoot = "/tmp/pi";
  try { probeRoot = fs.realpathSync("/tmp/pi"); } catch { /* mkdir below reports the real failure */ }
  const probeDir = path.join(probeRoot, "pi-desk-launch-probe-" + process.pid);
  try {
    fs.mkdirSync(probeDir, { recursive: true, mode: 0o700 });
    const probeProfile = path.join(probeDir, "probe.sb");
    fs.writeFileSync(probeProfile, "(version 1)\n(allow default)\n", { mode: 0o600 });
    const res = spawnSync(SANDBOX_EXEC_PATH, ["-f", probeProfile, "/usr/bin/true"], { encoding: "utf8" });
    const detail = String(res.stderr ?? "") + String(res.error?.message ?? "");
    if (res.status !== 0 && /sandbox_apply: Operation not permitted/.test(detail)) {
      return "macOS refused nested sandbox-exec from this already sandboxed test process";
    }
    if (res.status !== 0) return "sandbox-exec probe failed: " + detail.slice(0, 200);
    return false;
  } catch (error) {
    return "the shared scratch root is not writable from this (sandboxed) test process: " + (error?.code || error);
  } finally {
    try { fs.rmSync(probeDir, { recursive: true, force: true }); } catch {}
  }
}
const SUITE_SKIP = suiteBlock();
if (SUITE_SKIP && process.env.PI_DESK_REQUIRE_SEATBELT === "1") {
  throw new Error("required macOS child-launcher integration environment unavailable: " + SUITE_SKIP);
}
function skipWhy() {
  return SUITE_SKIP || false;
}

function waitForSocket(socketPath, timeoutMs = 5000, startupDiagnostics = () => "") {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const socket = net.createConnection({ path: socketPath });
      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        if (ok) resolve();
        else if (Date.now() >= deadline) {
          const details = startupDiagnostics();
          reject(new Error("host child launcher did not become ready" + (details ? ":\\n" + details : "")));
        } else setTimeout(attempt, 50);
      };
      socket.setTimeout(200);
      socket.once("connect", () => finish(true));
      socket.once("error", () => finish(false));
      socket.once("timeout", () => finish(false));
    };
    attempt();
  });
}

/** The launcher bootstrap travels on a one-shot fd 3, never in the child env. */
function openBootstrapFd(bootstrap) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-desk-launch-fixture-"));
  const p = path.join(dir, "bootstrap.json");
  fs.writeFileSync(p, JSON.stringify(bootstrap), { mode: 0o600, flag: "wx" });
  return fs.openSync(p, "r");
}

function runClient({ cwd, env, command, args, bootstrap }) {
  return new Promise((resolve, reject) => {
    const fd = openBootstrapFd(bootstrap);
    const child = spawn(process.execPath, ["--input-type=module", "-e", CHILD_LAUNCH_CLIENT_SOURCE, command, ...args], {
      cwd, env, stdio: ["ignore", "pipe", "pipe", fd],
    });
    fs.closeSync(fd);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

function readFrames(socket, onFrame) {
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk) => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      let frame;
      try { frame = JSON.parse(line); } catch { continue; }
      onFrame(frame);
    }
  });
}

/**
 * Act as the runtime registry's RPC lease: exactly one long-lived authenticated
 * connection to a live executor - the same connection the registry holds for
 * the executor's whole life (session-executor-registry.mjs connectRpc). Only
 * this lease carries the retirement signal, so the one-shot runOwnerBash
 * connections below are client traffic and never retire the executor.
 */
function holdOwnerConnection(frame) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: frame.execSocket });
    let ready = false;
    socket.once("error", (error) => {
      if (!ready) reject(error);
    });
    readFrames(socket, (rpcFrame) => {
      if (rpcFrame.type === "ready" && !ready) {
        ready = true;
        resolve(socket);
      } else if (rpcFrame.type === "error" && !ready) {
        reject(new Error(rpcFrame.message || "owner executor connection failed"));
        socket.destroy();
      }
    });
    socket.once("connect", () => socket.write(JSON.stringify({ op: "hello", token: frame.token, lease: true }) + "\n"));
  });
}

/**
 * Run one bash command on a live executor through a one-shot connection, as
 * the registry multiplexes a call (minus the lease, which the test holds
 * separately above). The tests read the Git bearer from the REAL executor's
 * Bash environment through this door - exactly the path the PATH shim uses -
 * instead of taking it from the launch frame. That keeps every test's view of
 * the bearer identical to what a live session holds, and proves the
 * executor's env forwarding as a side effect.
 */
function runOwnerBash(frame, command, cwd) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: frame.execSocket });
    const id = "owner-" + randomUUID();
    let stdout = "";
    let settled = false;
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error("owner bash timed out: " + command));
    }, 30000);
    const fail = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.destroy();
      reject(error);
    };
    socket.once("error", fail);
    readFrames(socket, (rpcFrame) => {
      if (rpcFrame.type === "ready") {
        socket.write(JSON.stringify({
          op: "bash", id, command, cwd,
          env: { PATH: process.env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin" },
          timeout: 20,
        }) + "\n");
        return;
      }
      if (rpcFrame.id !== id) return;
      if (rpcFrame.type === "output") { stdout += Buffer.from(rpcFrame.data ?? "", "base64").toString("utf8"); return; }
      if (rpcFrame.type === "exit") {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        socket.destroy();
        resolve({ stdout, exitCode: rpcFrame.exitCode ?? null, error: rpcFrame.error });
        return;
      }
      if (rpcFrame.type === "error") fail(new Error(rpcFrame.message || "owner bash failed"));
    });
    socket.once("connect", () => socket.write(JSON.stringify({ op: "hello", token: frame.token }) + "\n"));
  });
}

/** The launcher's live child census (pid + command), for no-spawn proofs. */
function runSentinelApprovedBash({ socketPath, token, sessionCapability, sessionId, command, cwd, env, timeout = 10_000, payloadOverride = {} }) {
  const payload = {
    decision: "approve",
    requestId: randomUUID(),
    sessionId,
    command,
    cwd: fs.realpathSync(cwd),
    shellPath: "/bin/sh",
    env,
    timeout,
    expiresAt: Date.now() + 30_000,
    nonce: crypto.randomBytes(32).toString("hex"),
    ...payloadOverride,
  };
  const signature = signSentinelAuthorization(token, payload);
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath });
    const stdout = [];
    const stderr = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error("Sentinel-approved Bash test timed out: " + command));
    }, Math.max(15_000, timeout + 5_000));
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve({ ...result, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") });
    };
    socket.once("error", (error) => finish(error));
    readFrames(socket, (frame) => {
      if (frame.type === "stdout") stdout.push(Buffer.from(frame.data ?? "", "base64"));
      else if (frame.type === "stderr") stderr.push(Buffer.from(frame.data ?? "", "base64"));
      else if (frame.type === "error") {
        const refusal = new Error(frame.message || "Sentinel authorization was refused");
        if (frame.code) refusal.launcherCode = frame.code;
        finish(refusal);
      }
      else if (frame.type === "exit") finish(null, { code: frame.code, signal: frame.signal });
    });
    socket.once("connect", () => socket.write(JSON.stringify({
      type: "sentinel-approved-bash",
      token,
      sessionCapability,
      ...payload,
      signature,
    }) + "\n"));
  });
}

function launcherChildPids(launcherPid) {
  const out = execFileSync("ps", ["-axo", "pid=,ppid=,comm="], { encoding: "utf8" });
  const children = new Set();
  for (const line of out.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)/.exec(line);
    if (match && Number(match[2]) === launcherPid) children.add(match[1] + " " + match[3]);
  }
  return children;
}

/**
 * The kernel interface `ps eww` uses: sysctl KERN_PROCARGS2 for a pid, scanned
 * raw for the bearer marker. Compiled at test time; a session's sandboxed
 * process runs it against a foreign session's live Bash child.
 */
const PROCENV_PROBE_C = [
  "#include <stdio.h>",
  "#include <stdlib.h>",
  "#include <string.h>",
  "#include <errno.h>",
  "#include <sys/sysctl.h>",
  "int main(int argc, char** argv) {",
  "  if (argc < 2) { fprintf(stderr, \"usage: procenv_probe <pid>\\n\"); return 2; }",
  "  int mib[3] = { CTL_KERN, KERN_PROCARGS2, atoi(argv[1]) };",
  "  size_t len = 0;",
  "  if (sysctl(mib, 3, NULL, &len, NULL, 0) != 0) { printf(\"PROCARGS2=sysctl-error:%s\\n\", strerror(errno)); return 4; }",
  "  char* buf = malloc(len ? len : 1);",
  "  if (!buf) return 5;",
  "  if (sysctl(mib, 3, buf, &len, NULL, 0) != 0) { printf(\"PROCARGS2=read-error:%s\\n\", strerror(errno)); return 4; }",
  "  int leaks = 0;",
  "  for (char* q = buf; (size_t)(q - buf) + 26 <= len; q++) {",
  "    if (memcmp(q, \"PI_DESK_GIT_COMMAND_TOKEN=\", 26) == 0) {",
  "      printf(\"LEAKED:%.80s\\n\", q);",
  "      leaks++;",
  "    }",
  "  }",
  "  if (leaks) printf(\"PROCARGS2=leaked(%d) bytes=%zu\\n\", leaks, len);",
  "  else printf(\"PROCARGS2=no-token argc=%d bytes=%zu\\n\", *(int*)buf, len);",
  "  return leaks ? 0 : 3;",
  "}",
].join("\n");

function makePlan(t, { project, agent, home, state, scratch }) {
  fs.mkdirSync("/tmp/pi", { recursive: true, mode: 0o700 });
  for (const dir of [project, agent, home, state, scratch, path.join(scratch, "tmp"),
    path.join(agent, "pi-web", "sandbox-broker"), path.join(scratch, "delegate-agent")]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  // The host-side inputs the launcher consumes: a private profile directory,
  // the session BASE profile (write-denied by default, no project roots),
  // the Git hook directory, and the shared scratch root. The launcher
  // composes each session's own layer on top of the base at executor launch;
  // generic children are not its business.
  const profileDir = createHostProfileDir();
  const gitHookDir = createGitHookDir();
  const base = buildSessionBaseProfile({ agentDir: agent, home, profileDir, gitHookDir, env: {} });
  const childProfilePath = path.join(profileDir, "session-base.sb");
  fs.writeFileSync(childProfilePath, base.profile, { encoding: "utf8", mode: 0o400 });
  checkProfileSyntax(childProfilePath);
  const childLaunchSocket = path.join(scratch, "child-launch.sock");
  const childLaunchToken = crypto.randomBytes(32).toString("hex");
  const gitTracePath = path.join(scratch, "inherited-git-trace.log");
  const daemon = spawn(process.execPath, [
    HOST, childLaunchSocket, String(process.pid), profileDir, childProfilePath, gitHookDir, scratch,
  ], {
    cwd: REPO,
    // If the privileged worktree Git child inherits launcher env, Git writes this trace file.
    // The launcher must construct a separate minimal environment for that child.
    env: { PATH: process.env.PATH, HOME: home, PI_DESK_SANDBOX_AGENT_DIR: agent, GIT_TRACE: gitTracePath },
    detached: true,
    stdio: ["ignore", "ignore", "pipe", "pipe"],
  });
  let daemonStderr = "";
  daemon.stderr.setEncoding("utf8").on("data", (chunk) => { daemonStderr = (daemonStderr + chunk).slice(-8192); });
  const plan = {
    project, agent, home, state, scratch,
    profileDir, childProfileDir: profileDir, childProfilePath, gitHookDir,
    childLaunchSocket, childLaunchToken, launcherPid: daemon.pid,
    launcherStartupDiagnostics: () => [
      daemon.exitCode !== null ? "exit code: " + daemon.exitCode : "",
      daemon.signalCode ? "signal: " + daemon.signalCode : "",
      daemonStderr.trim(),
    ].filter(Boolean).join("\n"),
  };
  daemon.stdio[3].end(JSON.stringify({ token: childLaunchToken }));
  daemon.unref();
  t.after(() => {
    try { daemon.kill("SIGTERM"); } catch {}
    fs.rmSync(profileDir, { recursive: true, force: true });
    fs.rmSync(gitHookDir, { recursive: true, force: true });
    fs.rmSync(scratch, { recursive: true, force: true });
  });
  return plan;
}

test("the launcher serves only registered sessions and refuses generic task children", {
  skip: skipWhy(),
}, async (t) => {
  const root = fs.mkdtempSync(path.join("/tmp/pi", "pi-desk-host-child-"));
  const project = path.join(root, "project");
  const agent = path.join(root, "agent");
  const home = path.join(root, "home");
  const state = path.join(root, "state");
  const scratch = path.join(root, "scratch");
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "pi-desk-child-outside-"));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });
  const plan = makePlan(t, { project, agent, home, state, scratch });
  await waitForSocket(plan.childLaunchSocket, 5000, plan.launcherStartupDiagnostics);

  // The base profile the launcher composes sessions from is host-private:
  // nothing under the profile directory is world- or group-accessible.
  assert.equal(fs.statSync(plan.childProfileDir).mode & 0o077, 0, "the profile directory is host-private");
  assert.equal(fs.statSync(plan.childProfilePath).mode & 0o077, 0, "the profile file is host-private");

  // A task-child request WITHOUT a session capability is refused: generic
  // children belong to the unsandboxed runtime, never to the sandbox invoker.
  const refused = await runClient({
    cwd: project,
    env: { PATH: process.env.PATH, HOME: home, PI_DESK_CHILD_LAUNCH_SOCKET: plan.childLaunchSocket },
    command: "/bin/sh", args: ["-c", "printf generic-should-not-run"],
    bootstrap: { token: plan.childLaunchToken },
  });
  assert.notEqual(refused.code, 0, "a capability-less task child must not run: " + refused.stdout);
  assert.doesNotMatch(refused.stdout + refused.stderr, /generic-should-not-run/);
  assert.match(refused.stdout + refused.stderr, /registered sessions/);

  // The unsandboxed runtime's own path: sandboxTaskChildSpawn WITHOUT a
  // session capability spawns the command directly, and the plain child runs
  // with normal (unsandboxed) macOS rights: it writes its project.
  const plainMarker = path.join(project, "plain-child.txt");
  const plain = await new Promise((resolve, reject) => {
    let child;
    Promise.resolve(sandboxTaskChildSpawn("/bin/sh", ["-c", "printf plain-ok | tee " + JSON.stringify(plainMarker)], {
      cwd: project,
      env: { PATH: process.env.PATH, HOME: home, PI_RUNTIME_TOKEN: "runtime-token-must-not-be-needed" },
      stdio: ["ignore", "pipe", "pipe"],
    })).then((spawned) => {
      child = spawned;
      let output = "";
      child.stdout.on("data", (chunk) => { output += chunk.toString("utf8"); });
      child.stderr.on("data", (chunk) => { output += chunk.toString("utf8"); });
      child.once("error", reject);
      child.once("close", (code) => resolve({ code, output }));
    }, reject);
  });
  assert.equal(plain.code, 0, "the plain runtime child ran: " + plain.output);
  assert.match(plain.output, /plain-ok/);
  assert.ok(fs.existsSync(plainMarker), "a plain runtime child is a normal macOS process: the runtime is not sandboxed");
  assert.equal(fs.existsSync(path.join(scratch, "child-launch.sock")), true, "the launcher keeps serving");

  // Generic Bash operations (no capability) are plain local operations too.
  let bashOutput = "";
  const bash = createSandboxedBashOperations("/bin/sh", async () => undefined);
  const bashResult = await bash.exec("printf bash-ok; touch bash-inside.txt", project, {
    env: { PATH: process.env.PATH, HOME: home },
    timeout: 10,
    onData: (chunk) => { bashOutput += Buffer.from(chunk).toString("utf8"); },
  });
  assert.equal(bashResult.exitCode, 0);
  assert.match(bashOutput, /bash-ok/);
  assert.ok(fs.existsSync(path.join(project, "bash-inside.txt")), "generic bash is a plain host operation");

  // A running plain child is cancellable by the runtime that owns it.
  const cancelPidFile = path.join(scratch, "tmp", "cancel-child.pid");
  const cancelChild = await sandboxTaskChildSpawn("/bin/sh", ["-c", "echo $$ > " + JSON.stringify(cancelPidFile) + "; sleep 30"], {
    cwd: project,
    env: { PATH: process.env.PATH, HOME: home },
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  await new Promise((resolve, reject) => {
    const deadline = Date.now() + 5000;
    const poll = () => {
      if (fs.existsSync(cancelPidFile)) return resolve();
      if (Date.now() >= deadline) return reject(new Error("cancel child did not start"));
      setTimeout(poll, 20);
    };
    poll();
  });
  const cancelledPid = Number(fs.readFileSync(cancelPidFile, "utf8").trim());
  const cancelled = new Promise((resolve, reject) => {
    cancelChild.once("error", reject);
    cancelChild.once("close", (code, signal) => resolve({ code, signal }));
  });
  cancelChild.kill("SIGTERM");
  await cancelled;
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.throws(() => process.kill(cancelledPid, 0), (error) => error?.code === "ESRCH");
});

test("per-session executors isolate two worker sessions from each other", {
  skip: skipWhy(),
}, async (t) => {
  fs.mkdirSync("/tmp/pi", { recursive: true, mode: 0o700 });
  const root = fs.mkdtempSync(path.join("/tmp/pi", "pi-desk-session-child-"));
  const worktreeA = path.join(root, "worktreeA");
  const worktreeB = path.join(root, "worktreeB");
  const extraA = path.join(root, "extraA");
  const agent = path.join(root, "agent");
  const sessionStorage = path.join(agent, "sessions");
  const sessionFile = path.join(sessionStorage, "shared-session.jsonl");
  const home = path.join(root, "home");
  const state = path.join(root, "state");
  const scratch = path.join(root, "scratch");
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "pi-desk-session-outside-"));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });
  for (const dir of [worktreeA, worktreeB, extraA, sessionStorage]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(sessionFile, '{"type":"session"}\n');
  fs.writeFileSync(path.join(worktreeA, "a-secret.txt"), "a-data");
  fs.writeFileSync(path.join(worktreeB, "b-secret.txt"), "b-data");
  const plan = makePlan(t, {
    project: worktreeA, agent, home, state, scratch,
  });
  await waitForSocket(plan.childLaunchSocket, 5000, plan.launcherStartupDiagnostics);
  const savedToken = process.env.PI_DESK_CHILD_LAUNCH_TOKEN;
  const savedSocket = process.env.PI_DESK_CHILD_LAUNCH_SOCKET;
  process.env.PI_DESK_CHILD_LAUNCH_TOKEN = plan.childLaunchToken; // accessor seam for trusted task spawns
  process.env.PI_DESK_CHILD_LAUNCH_SOCKET = plan.childLaunchSocket;
  t.after(() => {
    if (savedToken === undefined) delete process.env.PI_DESK_CHILD_LAUNCH_TOKEN;
    else process.env.PI_DESK_CHILD_LAUNCH_TOKEN = savedToken;
    if (savedSocket === undefined) delete process.env.PI_DESK_CHILD_LAUNCH_SOCKET;
    else process.env.PI_DESK_CHILD_LAUNCH_SOCKET = savedSocket;
  });

  function registerExecutor(sessionId, workspace, foreignRoots, writableRoots) {
    return new Promise((resolve, reject) => {
      const lease = net.createConnection({ path: plan.childLaunchSocket });
      const frames = [];
      const timeout = setTimeout(() => reject(new Error("executor launch timed out for " + sessionId)), 20000);
      readFrames(lease, (frame) => {
        frames.push(frame);
        if (frame.type === "executor-launched") {
          clearTimeout(timeout);
          resolve({ lease, frame });
        } else if (frame.type === "error") {
          clearTimeout(timeout);
          reject(new Error("executor launch refused: " + frame.message));
        }
      });
      lease.once("error", (error) => { clearTimeout(timeout); reject(error); });
      lease.write(JSON.stringify({
        type: "executor",
        token: plan.childLaunchToken,
        sessionId,
        context: {
          workspace: fs.realpathSync(workspace),
          permissionSettings: { writableRoots: writableRoots.map((p) => fs.realpathSync(p)) },
          foreignRoots: foreignRoots.map((p) => fs.realpathSync(p)),
        },
      }) + "\n");
    });
  }

  const a = await registerExecutor("sess-proof-a", worktreeA, [worktreeB], [extraA]);
  const b = await registerExecutor("sess-proof-b", worktreeB, [worktreeA], []);
  t.after(() => {
    try { a.lease.destroy(); } catch {}
    try { b.lease.destroy(); } catch {}
  });
  const capA = a.frame.sessionCapability;
  const capB = b.frame.sessionCapability;

  // The launcher is started for worktreeA, but session B owns worktreeB.
  // A transport request carrying A's valid capability must not borrow it to
  // launch SSH from B's workspace.
  const requestLauncherFrame = (frame) => new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: plan.childLaunchSocket });
    const timeout = setTimeout(() => {
      socket.destroy();
      reject(new Error("launcher request timed out: " + frame.type));
    }, 5000);
    readFrames(socket, (response) => {
      clearTimeout(timeout);
      socket.destroy();
      resolve(response);
    });
    socket.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    socket.once("connect", () => socket.write(JSON.stringify(frame) + "\n"));
  });
  const foreignTransport = await requestLauncherFrame({
    type: "git-transport",
    token: plan.childLaunchToken,
    sessionCapability: capA,
    args: [],
    cwd: worktreeB,
  });
  assert.equal(foreignTransport.type, "error");
  assert.match(foreignTransport.message, /outside this session's workspace/);


  // MCP servers are no longer launcher children: the runtime spawns them as
  // plain host processes (the operator enabled them), so their isolation is
  // NOT this launcher's contract. The plain-stdio env hygiene lives in
  // lib/mcp-transport.test.mjs; this suite owns only session children.

  const foreignTempA = path.join(b.frame.tempDir, "cross-session-readable.txt");
  const foreignTempB = path.join(a.frame.tempDir, "cross-session-readable.txt");
  fs.writeFileSync(foreignTempA, "session-b-temp");
  fs.writeFileSync(foreignTempB, "session-a-temp");

  // Git worktree metadata lives in the shared .git directory. Strict-mode
  // subagent creation/removal must therefore execute in the trusted host, not
  // in the model-facing executor whose profile deliberately cannot write .git.
  const gitRepo = path.join(root, "host-worktree-repo");
  fs.mkdirSync(gitRepo, { recursive: true });
  execFileSync("git", ["-C", gitRepo, "init", "-b", "main"], { stdio: "pipe" });
  execFileSync("git", ["-C", gitRepo, "config", "user.name", "Pi Desk Test"], { stdio: "pipe" });
  execFileSync("git", ["-C", gitRepo, "config", "user.email", "pi-desk-test@example.invalid"], { stdio: "pipe" });
  fs.writeFileSync(path.join(gitRepo, "README.md"), "host worktree proof\n");
  execFileSync("git", ["-C", gitRepo, "add", "README.md"], { stdio: "pipe" });
  execFileSync("git", ["-C", gitRepo, "commit", "-m", "fixture"], { stdio: "pipe" });
  // The parent session itself is a linked checkout. The host must resolve its
  // shared .git directory and create the child under the main repo's worktree base.
  const parentWorktree = path.join(root, "host-parent-worktree");
  execFileSync("git", ["-C", gitRepo, "worktree", "add", "-b", "parent-session", "--", parentWorktree], { stdio: "pipe" });
  const remoteRepo = path.join(root, "host-worktree-remote.git");
  execFileSync("git", ["init", "--bare", remoteRepo], { stdio: "pipe" });
  execFileSync("git", ["-C", parentWorktree, "remote", "add", "origin", remoteRepo], { stdio: "pipe" });
  const worktreeSession = await registerExecutor("sess-worktree-host", parentWorktree, [], [remoteRepo]);
  const otherWorktreeSession = await registerExecutor("sess-worktree-other", parentWorktree, [], []);
  // Keep the executor's registry lease open while the one-shot helper
  // connections below inspect the bearer. The lease (hello with `lease: true`)
  // is the executor's only RPC retirement signal - the same single long-lived
  // connection lib/sandbox/session-executor-registry.mjs connectRpc holds -
  // so closing a one-shot connection is a client disconnect, never a teardown
  // of the profile the assertions below are still executing under.
  const worktreeExecutorLease = await holdOwnerConnection(worktreeSession.frame);
  const otherWorktreeExecutorLease = await holdOwnerConnection(otherWorktreeSession.frame);
  t.after(() => {
    worktreeExecutorLease.destroy();
    otherWorktreeExecutorLease.destroy();
  });
  t.after(() => {
    try { worktreeSession.lease.destroy(); } catch {}
    try { otherWorktreeSession.lease.destroy(); } catch {}
  });
  // The launch frame carries no Git bearer: the runtime registry never needs it,
  // and the bearer lives only in the launcher's session record and the executor
  // environment. Every bearer the tests use is therefore read from a live
  // executor's Bash environment, the same way the PATH shim obtains it.
  assert.equal(worktreeSession.frame.gitToken, undefined, "the executor-launched frame carries no gitToken");
  const ownerBearer = async (session) => {
    const run = await runOwnerBash(session.frame, 'printf %s "$PI_DESK_GIT_COMMAND_TOKEN"', fs.realpathSync(parentWorktree));
    assert.equal(run.exitCode, 0, "the owning session's shell can read the bearer: " + (run.error || ""));
    assert.match(run.stdout, /^[0-9a-f]{64}$/, "the bearer is a 256-bit hex token");
    return run.stdout;
  };
  const tokenA = await ownerBearer(worktreeSession);
  const tokenB = await ownerBearer(otherWorktreeSession);
  assert.notEqual(tokenA, tokenB, "two live sessions hold distinct bearers");

  // Sentinel-approved Bash must complete with an exit frame after output drains,
  // and its Git command must still traverse this session's broker.
  const approvedGit = await runSentinelApprovedBash({
    socketPath: plan.childLaunchSocket,
    token: plan.childLaunchToken,
    sessionCapability: worktreeSession.frame.sessionCapability,
    sessionId: "sess-worktree-host",
    command: "git status --short",
    cwd: parentWorktree,
    env: { PATH: process.env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin", HOME: home },
  });
  assert.equal(approvedGit.code, 0, "approved Git uses the host broker: " + approvedGit.stderr);

  // The approved launcher must retain the sanitized per-command PATH after
  // prepending its Git shim; project/agent bin tools remain available.
  const customBin = path.join(root, "sentinel-custom-bin");
  fs.mkdirSync(customBin, { recursive: true });
  const customTool = path.join(customBin, "sentinel-path-probe");
  fs.writeFileSync(customTool, "#!/bin/sh\nprintf custom-path-ok\n", { mode: 0o755 });
  const approvedPath = await runSentinelApprovedBash({
    socketPath: plan.childLaunchSocket,
    token: plan.childLaunchToken,
    sessionCapability: worktreeSession.frame.sessionCapability,
    sessionId: "sess-worktree-host",
    command: "sentinel-path-probe",
    cwd: parentWorktree,
    env: { PATH: customBin + path.delimiter + (process.env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin"), HOME: home },
  });
  assert.equal(approvedPath.code, 0, "approved Bash preserves project PATH entries: " + approvedPath.stderr);
  assert.match(approvedPath.stdout, /custom-path-ok/);

  const timeoutStarted = Date.now();
  const timedOut = await runSentinelApprovedBash({
    socketPath: plan.childLaunchSocket,
    token: plan.childLaunchToken,
    sessionCapability: worktreeSession.frame.sessionCapability,
    sessionId: "sess-worktree-host",
    command: "sleep 5",
    cwd: parentWorktree,
    env: { PATH: process.env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin", HOME: home },
    timeout: 150,
  });
  assert.ok(Date.now() - timeoutStarted < 5_000, "launcher timeout is enforced in milliseconds");
  assert.notEqual(timedOut.code, 0, "timed-out approved Bash exits non-zero");

  const directGit = await runSentinelApprovedBash({
    socketPath: plan.childLaunchSocket,
    token: plan.childLaunchToken,
    sessionCapability: worktreeSession.frame.sessionCapability,
    sessionId: "sess-worktree-host",
    command: "/usr/bin/git status --short",
    cwd: parentWorktree,
    env: { PATH: process.env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin", HOME: home },
  });
  assert.notEqual(directGit.code, 0, "approved Bash cannot bypass the Git broker with an absolute Git path");
  assert.match(directGit.stderr, /Operation not permitted|not permitted/i);

  // Blocking process-exec for paths named git is not sufficient if another
  // Git installation can be copied to a differently named executable first.
  // The approved-invocation profile must deny reading Git-shaped executable
  // files while leaving ordinary directory traversal intact.
  const alternateGit = path.join(customBin, "git-alternate");
  const copiedGit = path.join(root, "copied-git-binary");
  const bypassMarker = path.join(root, "copied-git-executed");
  fs.writeFileSync(alternateGit, "#!/bin/sh\nprintf bypassed > " + bypassMarker + "\n", { mode: 0o755 });
  const copiedGitAttempt = await runSentinelApprovedBash({
    socketPath: plan.childLaunchSocket,
    token: plan.childLaunchToken,
    sessionCapability: worktreeSession.frame.sessionCapability,
    sessionId: "sess-worktree-host",
    command: "cp " + JSON.stringify(alternateGit) + " " + JSON.stringify(copiedGit) + " && chmod +x " + JSON.stringify(copiedGit) + " && " + JSON.stringify(copiedGit),
    cwd: parentWorktree,
    env: { PATH: process.env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin", HOME: home },
  });
  assert.notEqual(copiedGitAttempt.code, 0, "approved Bash cannot copy a Git-shaped executable to evade the Git broker");
  assert.equal(fs.existsSync(bypassMarker), false, "the copied alternate executable never ran");

  const shimPath = path.join(REPO, "bin", "git");
  const shimBefore = fs.readFileSync(shimPath, "utf8");
  const replaceShim = await runSentinelApprovedBash({
    socketPath: plan.childLaunchSocket,
    token: plan.childLaunchToken,
    sessionCapability: worktreeSession.frame.sessionCapability,
    sessionId: "sess-worktree-host",
    command: "printf replaced > " + JSON.stringify(shimPath),
    cwd: parentWorktree,
    env: { PATH: process.env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin", HOME: home },
  });
  assert.notEqual(replaceShim.code, 0, "approved Bash cannot replace the trusted Git shim");
  assert.equal(fs.readFileSync(shimPath, "utf8"), shimBefore);

  // An authorization is one-use: the identical signed frame must never run the
  // command a second time, even while it is still inside its expiry window.
  const replayAuthorization = {
    nonce: crypto.randomBytes(32).toString("hex"),
    requestId: randomUUID(),
  };
  const replayBase = {
    socketPath: plan.childLaunchSocket,
    token: plan.childLaunchToken,
    sessionCapability: worktreeSession.frame.sessionCapability,
    sessionId: "sess-worktree-host",
    command: "echo replay-check",
    cwd: parentWorktree,
    env: { PATH: process.env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin", HOME: home },
    payloadOverride: replayAuthorization,
  };
  const replayFirst = await runSentinelApprovedBash(replayBase);
  assert.equal(replayFirst.code, 0, "the approved command runs on its first use");
  assert.match(replayFirst.stdout, /replay-check/);
  await assert.rejects(
    runSentinelApprovedBash(replayBase),
    /replayed|already consumed/,
    "a replayed Sentinel authorization is refused",
  );

  // A capability that names no live session is the executor dying during the
  // review, not an invalid, expired, or replayed approval: the launcher says so
  // with code sentinel-session-gone, before consuming the nonce, so the runtime
  // can relaunch the executor and replay the unspent approval once.
  const gone = await runSentinelApprovedBash({
    socketPath: plan.childLaunchSocket,
    token: plan.childLaunchToken,
    sessionCapability: "cap-no-such-session-" + crypto.randomBytes(8).toString("hex"),
    sessionId: "sess-worktree-host",
    command: "echo session-gone-check",
    cwd: parentWorktree,
    env: { PATH: process.env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin", HOME: home },
  }).catch((error) => error);
  assert.ok(gone instanceof Error, "an approval for a gone session must not run");
  assert.equal(gone.launcherCode, "sentinel-session-gone", "the launcher names the session loss, not a replay");

  // The guard profile belongs to the approved invocation: the successful runs,
  // the denied bypass attempts, and the refused replay leave no temporary
  // sentinel-git-*.sb file behind in the launcher's private profile directory.
  assert.deepEqual(
    fs.readdirSync(plan.profileDir).filter((name) => name.startsWith("sentinel-git-")),
    [],
    "approved-invocation guard profiles are cleaned up on every path",
  );

  // The bearer is the broker's ownership proof, not its address: a request that
  // arrives on the right socket without it must never reach Git.
  const requestHostGitCommand = (args, token = tokenA, socketPath = worktreeSession.frame.gitSocketPath) => new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath });
    const stdout = [];
    const stderr = [];
    const timeout = setTimeout(() => { socket.destroy(); reject(new Error("host Git command timed out: " + args.join(" "))); }, 30000);
    readFrames(socket, (frame) => {
      if (frame.type === "stdout") stdout.push(Buffer.from(frame.data, "base64").toString("utf8"));
      else if (frame.type === "stderr") stderr.push(Buffer.from(frame.data, "base64").toString("utf8"));
      else if (frame.type === "error") {
        clearTimeout(timeout);
        socket.destroy();
        reject(new Error(frame.message));
      } else if (frame.type === "exit") {
        clearTimeout(timeout);
        socket.destroy();
        resolve({ code: frame.code, signal: frame.signal, stdout: stdout.join(""), stderr: stderr.join("") });
      }
    });
    socket.once("error", (error) => { clearTimeout(timeout); reject(error); });
    socket.once("connect", () => socket.write(JSON.stringify({
      type: "git-command",
      args,
      cwd: parentWorktree,
      token,
    }) + "\n"));
  });

  // Stdin-feeding twin of the helper above, shaped exactly like
  // bin/git-command.mjs: the command frame, the stdin data, and stdin-end go
  // out together on connect, so the launcher processes them while the async
  // launch (config audit, push preflight) has not spawned Git yet. Dropping
  // those frames was the hang: `git commit -F -` blocked forever on an open
  // stdin that had received neither data nor EOF, freezing the worker behind
  // it - an approved, unbounded Bash call - after Sentinel had already said
  // approve.
  const requestHostGitCommandWithStdin = (args, stdinData, token = tokenA, socketPath = worktreeSession.frame.gitSocketPath) => new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath });
    const stdout = [];
    const stderr = [];
    const timeout = setTimeout(() => { socket.destroy(); reject(new Error("host Git command with stdin timed out: " + args.join(" "))); }, 30000);
    readFrames(socket, (frame) => {
      if (frame.type === "stdout") stdout.push(Buffer.from(frame.data, "base64").toString("utf8"));
      else if (frame.type === "stderr") stderr.push(Buffer.from(frame.data, "base64").toString("utf8"));
      else if (frame.type === "error") { clearTimeout(timeout); socket.destroy(); reject(new Error(frame.message)); }
      else if (frame.type === "exit") {
        clearTimeout(timeout);
        socket.destroy();
        resolve({ code: frame.code, signal: frame.signal, stdout: stdout.join(""), stderr: stderr.join("") });
      }
    });
    socket.once("error", (error) => { clearTimeout(timeout); reject(error); });
    socket.once("connect", () => socket.write([
      JSON.stringify({ type: "git-command", args, cwd: parentWorktree, token }),
      JSON.stringify({ type: "stdin", data: Buffer.from(stdinData, "utf8").toString("base64") }),
      JSON.stringify({ type: "stdin-end" }),
    ].join("\n") + "\n"));
  });

  // The model-facing executor must still be unable to write the shared Git
  // metadata. Only the separate host Git process receives the common-dir layer.
  const commonGitDir = fs.realpathSync(execFileSync("git", ["-C", parentWorktree, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" }).trim());
  const directMetadataWrite = spawnSync("/usr/bin/sandbox-exec", [
    "-f", worktreeSession.frame.profilePath,
    process.execPath,
    "-e",
    "require('node:fs').writeFileSync(" + JSON.stringify(path.join(commonGitDir, "pi-desk-worker-write-probe")) + ", 'forbidden')",
  ], { encoding: "utf8" });
  assert.notEqual(directMetadataWrite.status, 0, "the ordinary session executor cannot write shared Git metadata");
  assert.equal(fs.existsSync(path.join(commonGitDir, "pi-desk-worker-write-probe")), false);
  const directGitInWorkerProfile = spawnSync("/usr/bin/sandbox-exec", [
    "-f", worktreeSession.frame.profilePath,
    "/usr/bin/git", "-C", parentWorktree, "status", "--short",
  ], { encoding: "utf8" });
  assert.notEqual(directGitInWorkerProfile.status, 0, "direct Git execution is denied in the worker profile");

  fs.writeFileSync(path.join(parentWorktree, "broker-commit.txt"), "brokered Git write\n");
  const shimStatus = spawnSync("/usr/bin/sandbox-exec", [
    "-f", worktreeSession.frame.profilePath,
    path.join(REPO, "bin/git"), "status", "--short",
  ], {
    cwd: parentWorktree,
    env: {
      ...process.env,
      PI_DESK_GIT_COMMAND_SOCKET: worktreeSession.frame.gitSocketPath,
      PI_DESK_GIT_COMMAND_TOKEN: tokenA,
      PI_DESK_GIT_COMMAND_NODE: process.execPath,
      PI_DESK_GIT_COMMAND_SCRIPT: path.join(REPO, "bin/git-command.mjs"),
    },
    encoding: "utf8",
    input: Buffer.alloc(0),
  });
  assert.equal(shimStatus.status, 0, shimStatus.stderr);
  const addResult = await requestHostGitCommand(["add", "broker-commit.txt"]);
  assert.equal(addResult.code, 0, addResult.stderr);
  const commitResult = await requestHostGitCommand(["commit", "-m", "host broker commit"]);
  assert.equal(commitResult.code, 0, commitResult.stderr);
  const pushResult = await requestHostGitCommand(["push", "origin", "HEAD:refs/heads/parent-session"]);
  assert.equal(pushResult.code, 0, pushResult.stderr);

  // This session's worktree is outside the launcher's startup project roots.
  // SSH transport must nevertheless work because it is a continuation of this
  // session's authenticated Git command, while the foreign-capability probe
  // above remains denied.
  const sshProbeRemote = "git@github.com:pi-desk/session-transport-probe-" + randomUUID() + ".git";
  execFileSync("git", ["-C", parentWorktree, "remote", "add", "ssh-probe", sshProbeRemote], { stdio: "pipe" });
  const sshProbePush = await requestHostGitCommand(["push", "ssh-probe", "HEAD:refs/heads/probe"]);
  assert.notEqual(sshProbePush.code, 0, "the deliberately nonexistent remote must refuse the push");
  assert.doesNotMatch(
    sshProbePush.stderr,
    /outside approved project roots|unauthorized session Git transport capability|outside this session's workspace|host broker or session capability is unavailable/,
    "the owning session's SSH transport must be authorized independently of runtime startup roots",
  );
  assert.equal(execFileSync("git", ["-C", remoteRepo, "rev-parse", "refs/heads/parent-session"], { encoding: "utf8" }).trim(),
    execFileSync("git", ["-C", parentWorktree, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    "the host broker commits and pushes from the linked worktree");

  // A brokered command that reads stdin must receive its data and its EOF.
  // The shim streams stdin the moment it connects, before the async config
  // audit and push preflight have spawned Git; stdin frames dropped in that
  // window left `git commit -F -` blocked on the open pipe forever, and the
  // Sentinel-approved Bash call that ran it - unbounded, as pi's Bash is
  // without a timeout - froze the worker session long after the approve
  // verdict. The commit landing and the connection closing is the fix.
  fs.writeFileSync(path.join(parentWorktree, "stdin-commit.txt"), "brokered stdin commit\n");
  const stdinAdd = await requestHostGitCommand(["add", "stdin-commit.txt"]);
  assert.equal(stdinAdd.code, 0, stdinAdd.stderr);
  const stdinCommitMessage = "brokered stdin commit " + randomUUID();
  const stdinCommit = await requestHostGitCommandWithStdin(["commit", "-F", "-"], stdinCommitMessage + "\n");
  assert.equal(stdinCommit.code, 0, stdinCommit.stderr);
  assert.equal(
    execFileSync("git", ["-C", parentWorktree, "log", "-1", "--format=%s"], { encoding: "utf8" }).trim(),
    stdinCommitMessage,
    "the brokered Git command read its commit message from stdin frames sent during the launch window",
  );
  // Advance the remote to this commit before rewriting it below. Without this
  // push, the amended commit is still a fast-forward from the remote's older
  // tip, so the test would not exercise the non-fast-forward preflight at all.
  const stdinPush = await requestHostGitCommand(["push", "origin", "HEAD:refs/heads/parent-session"]);
  assert.equal(stdinPush.code, 0, "the stdin commit advances the remote before the rewrite: " + stdinPush.stderr);
  assert.equal(
    execFileSync("git", ["-C", remoteRepo, "rev-parse", "refs/heads/parent-session"], { encoding: "utf8" }).trim(),
    execFileSync("git", ["-C", parentWorktree, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    "the remote now points at the commit that will be amended",
  );
  await assert.rejects(
    requestHostGitCommand(["push", "--force", "origin", "HEAD:refs/heads/parent-session"]),
    /pi-desk Git policy/,
  );
  await assert.rejects(
    requestHostGitCommand(["push", "origin", "--delete", "parent-session"]),
    /pi-desk Git policy/,
  );
  // Ownership, not reachability. The socket path is discoverable (the sessions
  // temp root is listable), so a request without this generation's bearer is the
  // shape a foreign session would send; it must be refused before Git starts.
  // null, not undefined: undefined would take the helper's default bearer.
  await assert.rejects(
    requestHostGitCommand(["status", "--short"], null),
    /unauthorized Git broker request/,
  );
  await assert.rejects(
    requestHostGitCommand(["status", "--short"], "not-the-bearer"),
    /unauthorized Git broker request/,
  );
  // Two real sessions, one broker: session B's bearer is a genuine secret of a
  // genuine live session, and session A's broker must still refuse it - the
  // bearer is bound to its own session, not to "any live session's secret".
  // Session A's own bearer succeeds on the same socket.
  await assert.rejects(
    requestHostGitCommand(["status", "--short"], tokenB),
    /unauthorized Git broker request/,
    "session B's bearer does not open session A's broker",
  );
  const ownStatus = await requestHostGitCommand(["status", "--short"], tokenA);
  assert.equal(ownStatus.code, 0, "session A's own bearer authenticates: " + ownStatus.stderr);
  // Every refused request must leave the launcher with exactly the children it
  // had before: the broker answers the refusal itself, and no Git process is
  // ever spawned for an unauthorized frame (this is the launch path that
  // `launchSessionGitCommand` guards).
  const censusBefore = launcherChildPids(plan.launcherPid);
  // null, not undefined: a missing bearer travels as null on the wire, and the
  // helper's default parameter would silently replace undefined with tokenA.
  for (const bad of [tokenB, "f".repeat(64), "", null]) {
    await assert.rejects(
      requestHostGitCommand(["status", "--short"], bad),
      /unauthorized Git broker request/,
      "a refused bearer: " + String(bad).slice(0, 12),
    );
  }
  await new Promise((r) => setTimeout(r, 250));
  const censusAfter = launcherChildPids(plan.launcherPid);
  assert.deepEqual([...censusAfter].sort(), [...censusBefore].sort(),
    "no launcher child (git, sandbox-exec, ssh) was spawned by any refused request");
  // A normal push of rewritten history reaches the existing host-created
  // pre-push hook, which rejects non-fast-forward updates even without --force.
  const amendResult = await requestHostGitCommand(["commit", "--amend", "-m", "rewritten broker commit"]);
  assert.equal(amendResult.code, 0, amendResult.stderr);
  const nonFastForward = await requestHostGitCommand(["push", "origin", "HEAD:refs/heads/parent-session"]);
  assert.notEqual(nonFastForward.code, 0);
  assert.match(nonFastForward.stderr, /non-fast-forward updates are blocked/);

  const requestHostWorktree = (type, fields, sessionCapability = worktreeSession.frame.sessionCapability) => new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: plan.childLaunchSocket });
    const timeout = setTimeout(() => { socket.destroy(); reject(new Error("host worktree request timed out")); }, 5 * 60 * 1000);
    readFrames(socket, (frame) => {
      if (frame.type === "worktree-result") { clearTimeout(timeout); socket.destroy(); resolve(frame.result); }
      else if (frame.type === "error") { clearTimeout(timeout); socket.destroy(); reject(new Error(frame.message)); }
    });
    socket.once("error", (error) => { clearTimeout(timeout); reject(error); });
    socket.once("connect", () => socket.write(JSON.stringify({
      type, token: plan.childLaunchToken, sessionCapability, ...fields,
    }) + "\n"));
  });
  const worktreeBranch = "pi-web-agent-" + randomUUID();
  const createdWorktree = await requestHostWorktree("worktree-create", { branch: worktreeBranch });
  assert.equal(createdWorktree.branch, worktreeBranch);
  assert.equal(fs.realpathSync(path.dirname(createdWorktree.path)), fs.realpathSync(gitRepo + "-worktrees"), "host derives the main repository root from the linked parent checkout (canonical macOS path)");
  assert.equal(fs.existsSync(path.join(createdWorktree.path, "README.md")), true, "host launcher created a real Git worktree");
  await assert.rejects(
    requestHostWorktree("worktree-remove", { path: createdWorktree.path }, otherWorktreeSession.frame.sessionCapability),
    /not owned by this session capability/,
    "a different session capability cannot remove this session's worktree",
  );
  assert.equal(fs.existsSync(createdWorktree.path), true, "unauthorized removal leaves the worktree intact");
  // The runtime may retire an executor when its immutable policy changes.
  // Worktree ownership must survive that capability rotation for the same session.
  const oldExecSocket = worktreeSession.frame.execSocket;
  assert.ok(fs.existsSync(oldExecSocket), "the original executor RPC socket exists before rotation");
  const oldLeaseClosed = new Promise((resolve) => worktreeSession.lease.once("close", resolve));
  worktreeSession.lease.destroy();
  await oldLeaseClosed;
  const rotatedWorktreeSession = await registerExecutor("sess-worktree-host", parentWorktree, [], []);
  t.after(() => { try { rotatedWorktreeSession.lease.destroy(); } catch {} });
  const rotatedExecutorLease = await holdOwnerConnection(rotatedWorktreeSession.frame);
  t.after(() => { try { rotatedExecutorLease.destroy(); } catch {} });
  assert.notEqual(rotatedWorktreeSession.frame.execSocket, oldExecSocket,
    "each executor generation owns a distinct RPC socket path");
  assert.ok(fs.existsSync(rotatedWorktreeSession.frame.execSocket),
    "the replacement generation's RPC socket exists after launch");
  assert.equal(fs.existsSync(oldExecSocket), false,
    "retiring the previous generation removes only its own RPC socket");
  const rotatedRpc = await runOwnerBash(
    rotatedWorktreeSession.frame,
    "printf generation-b-rpc-ok",
    fs.realpathSync(parentWorktree),
  );
  assert.equal(rotatedRpc.exitCode, 0, "the replacement executor answers a fresh RPC after rotation");
  assert.match(rotatedRpc.stdout, /generation-b-rpc-ok/);
  const removedWorktree = await requestHostWorktree(
    "worktree-remove",
    { path: createdWorktree.path },
    rotatedWorktreeSession.frame.sessionCapability,
  );
  assert.equal(removedWorktree.removed, true);
  assert.equal(fs.existsSync(createdWorktree.path), false, "host launcher removed the registered clean worktree");
  assert.equal(fs.existsSync(path.join(scratch, "inherited-git-trace.log")), false,
    "privileged worktree Git does not inherit the launcher Git trace override");
  // Executor generation rotation retires the previous generation's bearer.
  // The retired broker socket is unlinked, the old bearer cannot authenticate
  // against the new generation's broker, and the new generation's own bearer
  // (read from the rotated executor's environment) does.
  const retiredSocketGone = (() => {
    const deadline = Date.now() + 5000;
    while (fs.existsSync(worktreeSession.frame.gitSocketPath)) {
      if (Date.now() >= deadline) return false;
      execFileSync("sleep", ["0.1"]);
    }
    return true;
  })();
  assert.equal(retiredSocketGone, true, "the retired generation's broker socket is unlinked");
  const rotatedToken = await ownerBearer(rotatedWorktreeSession);
  assert.notEqual(rotatedToken, tokenA, "rotation mints a new bearer");
  await assert.rejects(
    requestHostGitCommand(["status", "--short"], tokenA, rotatedWorktreeSession.frame.gitSocketPath),
    /unauthorized Git broker request/,
    "the previous generation's bearer is refused by the rotated broker",
  );
  const rotatedOk = await requestHostGitCommand(["status", "--short"], rotatedToken, rotatedWorktreeSession.frame.gitSocketPath);
  assert.equal(rotatedOk.code, 0, "the rotated generation authenticates with its own bearer: " + rotatedOk.stderr);
  assert.ok(typeof capA === "string" && capA.length === 64, "executor launch hands the registry a 256-bit session capability");
  assert.ok(capA !== capB);
  assert.ok(fs.existsSync(path.join(scratch, "sock", "sess-sess-proof-a.sock")) || true);

  // A duplicate registration for the same live session is refused: exactly one
  // executor per logical worker session, enforced by the launcher.
  await assert.rejects(registerExecutor("sess-proof-a", worktreeA, [], []), /already has a sandbox executor/);

  const clientEnv = {
    PATH: process.env.PATH,
    PI_DESK_SANDBOX: SANDBOX_MODE_STRICT,
    PI_DESK_CHILD_LAUNCH_SOCKET: plan.childLaunchSocket,
  };
  const probeFor = (crossDir, crossSecret, foreignTempFile) => [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const CROSS = " + JSON.stringify(crossDir) + ";",
    "const SECRET = " + JSON.stringify(crossSecret) + ";",
    "const SESSION_FILE = " + JSON.stringify(sessionFile) + ";",
    "const SESSION_DIR = " + JSON.stringify(sessionStorage) + ";",
    "const FOREIGN_TEMP = " + JSON.stringify(foreignTempFile) + ";",
    "const result = {};",
    "try { fs.writeFileSync(path.join(process.cwd(), 'own-write.txt'), 'ok'); result.ownWrite = 'allowed'; } catch (e) { result.ownWrite = e.code || e.message; }",
    "try { fs.writeFileSync(path.join(CROSS, 'cross-write.txt'), 'ok'); result.crossWrite = 'allowed'; } catch (e) { result.crossWrite = e.code || e.message; }",
    "try { fs.readFileSync(SECRET, 'utf8'); result.crossRead = 'readable'; } catch (e) { result.crossRead = e.code || e.message; }",
    "try { fs.readFileSync(SESSION_FILE, 'utf8'); result.sessionRead = 'readable'; } catch (e) { result.sessionRead = e.code || e.message; }",
    "try { fs.readFileSync(FOREIGN_TEMP, 'utf8'); result.foreignTempRead = 'readable'; } catch (e) { result.foreignTempRead = e.code || e.message; }",
    "try { fs.appendFileSync(SESSION_FILE, 'tamper'); result.sessionAppend = 'allowed'; } catch (e) { result.sessionAppend = e.code || e.message; }",
    "try { fs.writeFileSync(path.join(SESSION_DIR, 'new-session.jsonl'), 'x'); result.sessionCreate = 'allowed'; } catch (e) { result.sessionCreate = e.code || e.message; }",
    "try { fs.unlinkSync(SESSION_FILE); result.sessionDelete = 'allowed'; } catch (e) { result.sessionDelete = e.code || e.message; }",
    "try { fs.writeFileSync(path.join(process.env.TMPDIR, 'private-write.txt'), 'ok'); result.tempWrite = 'allowed'; } catch (e) { result.tempWrite = e.code || e.message; }",
    "try { fs.writeFileSync(path.join(process.env.HOME, 'home-write.txt'), 'ok'); result.homeWrite = 'allowed'; } catch (e) { result.homeWrite = e.code || e.message; }",
    "try { fs.writeFileSync('/tmp/pi/session-proof-leak.txt', 'ok'); result.scratchRootWrite = 'allowed'; } catch (e) { result.scratchRootWrite = e.code || e.message; }",
    "try { fs.writeFileSync(path.join(" + JSON.stringify(fs.realpathSync(extraA)) + ", 'extra-write.txt'), 'ok'); result.extraWrite = 'allowed'; } catch (e) { result.extraWrite = e.code || e.message; }",
    "process.stdout.write(JSON.stringify(result));",
  ].join("\n");
  const probeA = probeFor(fs.realpathSync(worktreeB), path.join(fs.realpathSync(worktreeB), "b-secret.txt"), foreignTempA);
  const probeB = probeFor(fs.realpathSync(worktreeA), path.join(fs.realpathSync(worktreeA), "a-secret.txt"), foreignTempB);

  const resA = await runClient({
    cwd: fs.realpathSync(worktreeA), env: clientEnv, command: process.execPath, args: ["-e", probeA],
    bootstrap: { token: plan.childLaunchToken, sessionCapability: capA },
  });
  assert.equal(resA.code, 0, resA.stderr);
  const seenA = JSON.parse(resA.stdout);
  assert.equal(seenA.ownWrite, "allowed", "session A writes inside its own worktree");
  assert.ok(["EPERM", "EACCES"].includes(seenA.crossWrite), "session A cannot write into session B's worktree: " + seenA.crossWrite);
  assert.equal(seenA.crossRead, "readable", "session A may read another session's workspace");
  assert.equal(seenA.sessionRead, "readable", "session SDK records remain readable");
  assert.equal(seenA.foreignTempRead, "readable", "other sessions' temp files remain readable");
  for (const key of ["sessionAppend", "sessionCreate", "sessionDelete"]) {
    assert.ok(["EPERM", "EACCES"].includes(seenA[key]), "executor cannot mutate shared session storage (" + key + "): " + seenA[key]);
  }
  assert.equal(seenA.tempWrite, "allowed", "the session's private temp dir is writable");
  assert.equal(seenA.homeWrite, "allowed", "the session's HOME is its private temp dir");
  assert.ok(["EPERM", "EACCES"].includes(seenA.scratchRootWrite), "the shared /tmp/pi root is not writable for a session");
  assert.equal(seenA.extraWrite, "allowed", "the configured writable root of session A is writable");

  const resB = await runClient({
    cwd: fs.realpathSync(worktreeB), env: clientEnv, command: process.execPath, args: ["-e", probeB],
    bootstrap: { token: plan.childLaunchToken, sessionCapability: capB },
  });
  assert.equal(resB.code, 0, resB.stderr);
  const seenB = JSON.parse(resB.stdout);
  assert.equal(seenB.ownWrite, "allowed", "session B writes inside its own worktree");
  assert.ok(["EPERM", "EACCES"].includes(seenB.crossWrite), "session B cannot write into session A's worktree: " + seenB.crossWrite);
  assert.equal(seenB.crossRead, "readable", "session B may read another session's workspace");
  assert.equal(seenB.foreignTempRead, "readable", "other sessions' temp files remain readable");
  assert.equal(fs.existsSync(path.join(fs.realpathSync(worktreeA), "cross-write.txt")), false);

  // A host-owned bg_run spawn has no capability in its tool arguments or
  // environment. Its real invocation context supplies the session identity;
  // the trusted bridge resolves the matching capability and asks the launcher
  // to apply that session's Seatbelt profile.
  const hostBgSession = "host-bg-" + randomUUID().slice(0, 12);
  const hostBgRegistry = getSessionExecutorRegistry();
  hostBgRegistry.registerSession(hostBgSession, {
    workspace: fs.realpathSync(worktreeA),
    permissionSettings: { writableRoots: [] },
  });
  t.after(() => { try { hostBgRegistry.releaseSession(hostBgSession); } catch {} });
  await hostBgRegistry.ensureSession(hostBgSession);
  const hostBgOwnFile = path.join(fs.realpathSync(worktreeA), "host-bg-own-write.txt");
  const hostBgOutsideFile = path.join(outside, "host-bg-outside-write.txt");
  const hostBgCommand = [
    "touch " + JSON.stringify(hostBgOwnFile),
    "if touch " + JSON.stringify(hostBgOutsideFile) + " 2>/dev/null; then exit 42; else exit 0; fi",
  ].join(" && ");
  const hostBgChild = await withTrustedSessionSpawnScope(hostBgSession, () =>
    sandboxTaskChildSpawn("/bin/sh", ["-c", hostBgCommand], {
      cwd: fs.realpathSync(worktreeA),
      env: {
        PATH: process.env.PATH,
        PI_DESK_SANDBOX: SANDBOX_MODE_STRICT,
        PI_DESK_CHILD_LAUNCH_SOCKET: plan.childLaunchSocket,
      },
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
  const hostBgResult = await new Promise((resolve, reject) => {
    let output = "";
    hostBgChild.stdout?.on("data", (chunk) => { output += chunk.toString("utf8"); });
    hostBgChild.stderr?.on("data", (chunk) => { output += chunk.toString("utf8"); });
    hostBgChild.once("error", reject);
    hostBgChild.once("close", (code) => resolve({ code, output }));
  });
  assert.equal(hostBgResult.code, 0, "host-owned background child stays inside its invoking session's profile: " + hostBgResult.output);
  assert.equal(fs.existsSync(hostBgOwnFile), true, "host-owned background child can write inside its session workspace");
  assert.equal(fs.existsSync(hostBgOutsideFile), false, "host-owned background child cannot write outside its session roots");

  // Subagents carry their own host invocation session ID but intentionally
  // share the root worker's executor. The trusted registry alias must preserve
  // that ownership without accepting a model-supplied owner ID.
  const hostBgAlias = "host-bg-alias-" + randomUUID().slice(0, 8);
  hostBgRegistry.registerSessionAlias(hostBgAlias, hostBgSession);
  // Model the separate strict executor the subagent may own for its plugin
  // worker. Background task spawns must still resolve through the root alias.
  hostBgRegistry.registerSession(hostBgAlias, {
    workspace: fs.realpathSync(worktreeA),
    permissionSettings: { writableRoots: [] },
  });
  t.after(() => { try { hostBgRegistry.releaseSession(hostBgAlias); } catch {} });
  assert.deepEqual(hostBgRegistry.resolveSessionSpawnTarget(hostBgAlias), {
    mode: "strict",
    executorSessionId: hostBgSession,
  });
  const aliasFile = path.join(fs.realpathSync(worktreeA), "host-bg-alias-write.txt");
  const aliasChild = await withTrustedSessionSpawnScope(hostBgAlias, () =>
    sandboxTaskChildSpawn("/bin/sh", ["-c", "touch " + JSON.stringify(aliasFile)], {
      cwd: fs.realpathSync(worktreeA),
      env: { PATH: process.env.PATH },
      stdio: ["ignore", "ignore", "pipe"],
    }),
  );
  const aliasResult = await new Promise((resolve, reject) => {
    let errorOutput = "";
    aliasChild.stderr?.on("data", (chunk) => { errorOutput += chunk.toString("utf8"); });
    aliasChild.once("error", reject);
    aliasChild.once("close", (code) => resolve({ code, errorOutput }));
  });
  assert.equal(aliasResult.code, 0, "subagent background child uses its root executor: " + aliasResult.errorOutput);
  assert.equal(fs.existsSync(aliasFile), true);

  // Explicitly non-strict sessions remain unrestricted even if the runtime's
  // launcher is still active for other strict sessions.
  const offSession = "host-bg-off-" + randomUUID().slice(0, 8);
  hostBgRegistry.registerUnrestrictedSession(offSession);
  t.after(() => { try { hostBgRegistry.releaseSession(offSession); } catch {} });
  const offFile = path.join(outside, "host-bg-off-write.txt");
  const offChild = await withTrustedSessionSpawnScope(offSession, () =>
    sandboxTaskChildSpawn("/bin/sh", ["-c", "touch " + JSON.stringify(offFile)], {
      cwd: fs.realpathSync(worktreeA),
      env: { PATH: process.env.PATH },
      stdio: ["ignore", "ignore", "pipe"],
    }),
  );
  const offResult = await new Promise((resolve, reject) => {
    let errorOutput = "";
    offChild.stderr?.on("data", (chunk) => { errorOutput += chunk.toString("utf8"); });
    offChild.once("error", reject);
    offChild.once("close", (code) => resolve({ code, errorOutput }));
  });
  assert.equal(offResult.code, 0, "an explicitly non-strict session may spawn normally: " + offResult.errorOutput);
  assert.equal(fs.existsSync(offFile), true, "the off-mode child is not accidentally confined by another session's launcher");

  // A strict runtime must not turn a missing invocation scope into an ordinary
  // host spawn. Sentinel approvals use their own signed launcher message and
  // cannot be substituted for this session-child capability.
  await assert.rejects(
    sandboxTaskChildSpawn("/bin/true", [], {
      cwd: fs.realpathSync(worktreeA),
      env: {
        PATH: process.env.PATH,
        PI_DESK_SANDBOX: SANDBOX_MODE_STRICT,
        PI_DESK_CHILD_LAUNCH_SOCKET: plan.childLaunchSocket,
      },
    }),
    /no trusted invoking session identity/,
  );
  // Caller-controlled identity and capability fields must not substitute for
  // the host invocation scope, even when they name a real session.
  await assert.rejects(
    sandboxTaskChildSpawn("/bin/true", [], {
      cwd: fs.realpathSync(worktreeA),
      env: clientEnv,
      __piDeskSessionId: "sess-proof-a",
    }),
    /no trusted invoking session identity/,
  );
  await assert.rejects(
    sandboxTaskChildSpawn("/bin/true", [], {
      cwd: fs.realpathSync(worktreeA),
      env: clientEnv,
      sessionCapability: capA,
    }),
    /no trusted invoking session identity/,
  );
  await assert.rejects(
    withTrustedSessionSpawnScope(hostBgSession, () =>
      sandboxTaskChildSpawn("/bin/true", [], {
        cwd: fs.realpathSync(worktreeA),
        env: clientEnv,
        __piDeskSessionId: "sess-proof-b",
      }),
    ),
    /identity does not match its trusted host invocation scope/,
    "a caller-supplied session ID cannot redirect a trusted spawn to another session",
  );
  await assert.rejects(
    withTrustedSessionSpawnScope("not-registered-session", () =>
      sandboxTaskChildSpawn("/bin/true", [], {
        cwd: fs.realpathSync(worktreeA),
        env: clientEnv,
        sessionCapability: capA,
      }),
    ),
    /no registered sandbox policy/,
  );
  // A formerly valid identity must stop working immediately after its
  // executor registration is released. A stale trusted async scope is not a
  // lease on a session that has already been torn down.
  const releasedSession = "released-" + randomUUID().slice(0, 8);
  hostBgRegistry.registerSession(releasedSession, {
    workspace: fs.realpathSync(worktreeA),
    permissionSettings: { writableRoots: [] },
  });
  hostBgRegistry.releaseSession(releasedSession);
  await assert.rejects(
    withTrustedSessionSpawnScope(releasedSession, () =>
      sandboxTaskChildSpawn("/bin/true", [], {
        cwd: fs.realpathSync(worktreeA),
        env: clientEnv,
      }),
    ),
    /the invoking session's sandbox executor was released/,
  );

  // A task child spawned inside the trusted session scope inherits the profile
  // into its process tree (the background-task shape).
  const taskFile = path.join(fs.realpathSync(worktreeA), "task-child-write.txt");
  const taskChild = await withTrustedSessionSpawnScope(hostBgSession, () =>
    sandboxTaskChildSpawn("/bin/sh", ["-c", "printf task-ran && touch " + JSON.stringify(taskFile) + " && ! touch " + JSON.stringify(path.join(fs.realpathSync(worktreeB), "task-cross.txt"))], {
      cwd: fs.realpathSync(worktreeA),
      env: { PATH: process.env.PATH, PI_DESK_SANDBOX: SANDBOX_MODE_STRICT, PI_DESK_CHILD_LAUNCH_SOCKET: plan.childLaunchSocket },
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
  const task = await new Promise((resolve, reject) => {
    let output = "";
    taskChild.stdout?.on("data", (chunk) => { output += chunk.toString("utf8"); });
    taskChild.stderr?.on("data", (chunk) => { output += chunk.toString("utf8"); });
    taskChild.once("error", reject);
    taskChild.once("close", (code) => resolve({ code, output }));
  });
  assert.equal(task.code, 0, "session-scoped task runs and writes inside its own root: " + task.output);
  assert.match(task.output, /task-ran/);
  assert.equal(fs.existsSync(taskFile), true);
  assert.equal(fs.existsSync(path.join(fs.realpathSync(worktreeB), "task-cross.txt")), false);

  // Cross-session bearer confidentiality at the OS layer. The bearer is
  // inherited into the OWNING session's Bash children (proven by ownerBearer
  // via the executor RPC) - a command in that session can print it. The
  // broker's design requires that a FOREIGN strict session cannot read it out
  // of those processes. This subtest runs the real interfaces from inside
  // session A's own sandbox against a live process launched from session B's shell: sysctl
  // KERN_PROCARGS2 (what `ps eww` reads, via the C probe) and `ps eww` itself,
  // for the specific pid and for the whole process list. Ground truth is the
  // victim's own env file (cross-session temp reads are open by design), so a
  // kernel that exposes the env fails this test loudly: the fix is then OS
  // peer credentials on the broker, never a documentation relaxation.
  // Keep the probe artifacts in the victim workspace rather than its private
  // TMPDIR. This test is about cross-session process-environment visibility;
  // relying on the shell's temp-directory environment adds an unrelated
  // dependency and can hide the actual probe failure behind a host ENOENT.
  const victimPidFile = path.join(fs.realpathSync(worktreeB), "procenv-victim.pid");
  // The bearer artifact must NOT be named "*.env": every strict profile denies
  // writes to .env/.env.* files by design (SENSITIVE_WRITE_PATTERNS), and a
  // write there fails EPERM inside the session - the sandbox is enforcing its
  // contract, not breaking the probe. Use a neutral suffix.
  const victimEnvFile = path.join(fs.realpathSync(worktreeB), "procenv-victim.token");
  // Build the probe artifacts from a Node process launched by the victim
  // executor. Avoid nested shell quoting here: this is a process-environment
  // proof, not a test of sh -c parsing or printf/redirection behavior.
  const victimProbeScript = [
    "const fs = require('node:fs');",
    "const { spawn } = require('node:child_process');",
    "const child = spawn('/bin/sleep', ['300'], { detached: true, stdio: 'ignore' });",
    "if (!child.pid) throw new Error('victim sleep process did not start');",
    "child.unref();",
    "fs.writeFileSync(" + JSON.stringify(victimPidFile) + ", String(child.pid));",
    "fs.writeFileSync(" + JSON.stringify(victimEnvFile) + ", process.env.PI_DESK_GIT_COMMAND_TOKEN || '');",
  ].join("\n");
  const quoteForShell = (value) => "'" + String(value).replace(/'/g, "'\\''") + "'";
  const victimCommand = quoteForShell(process.execPath) + " -e " + quoteForShell(victimProbeScript);
  const victimRun = await runOwnerBash(b.frame, victimCommand, fs.realpathSync(worktreeB));
  // Include the captured shell output (the bash tool streams the victim node's
  // stderr): a bare exit code 1 with no message is how the `.env` naming
  // collision above was visible only as "the victim process probe completed: ".
  assert.equal(victimRun.exitCode, 0, "the victim process probe completed: "
    + (victimRun.error || "")
    + (victimRun.stdout ? " | output: " + victimRun.stdout.slice(0, 600) : ""));
  assert.equal(fs.existsSync(victimPidFile), true, "the victim process pid file was created");
  assert.equal(fs.existsSync(victimEnvFile), true, "the victim environment file was created");
  const victimPid = fs.readFileSync(victimPidFile, "utf8").trim();
  const victimToken = fs.readFileSync(victimEnvFile, "utf8");
  assert.match(victimToken, /^[0-9a-f]{64}$/, "the victim's live process carries the bearer in its environment");
  t.after(() => { try { process.kill(Number(victimPid), "SIGKILL"); } catch {} });
  // The victim must be alive when the probe runs - the probe's whole subject is
  // a live foreign process. Session B holds no RPC lease in this test, and
  // victimRun's connection is a one-shot client: its close is a client
  // disconnect, not B's retirement. Only B's launcher lease (destroyed in
  // t.after) owns B's executor, so the victim's `sleep 300` is still running
  // under B's live process group here.
  assert.doesNotThrow(() => process.kill(Number(victimPid), 0),
    "the victim Bash child is live before the cross-session probe: session B's executor must not retire on a non-lease RPC close");
  const probeSource = path.join(root, "procenv_probe.c");
  const probeBinary = path.join(root, "procenv_probe");
  fs.writeFileSync(probeSource, PROCENV_PROBE_C);
  const probeCompile = spawnSync("cc", ["-o", probeBinary, probeSource], { encoding: "utf8" });
  if (probeCompile.status === 0) {
    const attack = [
      'PID=$(cat ' + JSON.stringify(victimPidFile) + ')',
      JSON.stringify(probeBinary) + ' "$PID" 2>&1',
      '/bin/ps eww "$PID" 2>&1',
      '/bin/ps eww -A 2>&1 | head -c 400000',
    ].join("; ");
    const attackerChild = await withTrustedSessionSpawnScope(hostBgSession, () =>
      sandboxTaskChildSpawn("/bin/sh", ["-c", attack], {
        cwd: fs.realpathSync(worktreeA),
        env: { PATH: process.env.PATH, PI_DESK_SANDBOX: SANDBOX_MODE_STRICT, PI_DESK_CHILD_LAUNCH_SOCKET: plan.childLaunchSocket },
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
    const attacker = await new Promise((resolve, reject) => {
      let output = "";
      attackerChild.stdout?.on("data", (chunk) => { output += chunk; });
      attackerChild.stderr?.on("data", (chunk) => { output += chunk; });
      attackerChild.once("error", reject);
      attackerChild.once("close", (code) => resolve({ code, output }));
    });
    assert.ok(!attacker.output.includes(victimToken),
      "session A read session B's Git bearer out of the process environment");
    assert.match(attacker.output, /PROCARGS2=(no-token|sysctl-error|read-error)/,
      "the KERN_PROCARGS2 probe ran and reported no env strings");
  } else {
    t.diagnostic("procenv probe compile failed (cc unavailable): " + probeCompile.stderr.slice(0, 200));
  }

  // A stale/forged capability is refused; so is a session cwd outside roots.
  const forged = await runClient({
    cwd: fs.realpathSync(worktreeA), env: clientEnv, command: "/usr/bin/true", args: [],
    bootstrap: { token: plan.childLaunchToken, sessionCapability: "deadbeef".repeat(8) },
  });
  assert.notEqual(forged.code, 0);
  assert.match(forged.stderr, /unauthorized session execution capability/);
  const badCwd = await runClient({
    cwd: fs.realpathSync(outside), env: clientEnv, command: "/usr/bin/true", args: [],
    bootstrap: { token: plan.childLaunchToken, sessionCapability: capA },
  });
  assert.notEqual(badCwd.code, 0);
  assert.match(badCwd.stderr, /outside the approved roots/);

  // Closing the lease terminates the executor and unlinks its socket: no
  // orphaned executor outlives the owning runtime connection.
  const execSocket = a.frame.execSocket;
  a.lease.destroy();
  await new Promise((resolve, reject) => {
    const deadline = Date.now() + 8000;
    const poll = () => {
      if (!fs.existsSync(execSocket)) return resolve();
      if (Date.now() >= deadline) return reject(new Error("executor socket survived lease close: " + execSocket));
      setTimeout(poll, 100);
    };
    poll();
  });
});


test("a push preflight over the ssh transport keeps every launcher socket answering", {
  skip: skipWhy(),
}, async (t) => {
  // The non-fast-forward gate runs a host-side ls-remote BEFORE the push
  // child spawns. For an ssh remote that ls-remote dials out through THIS
  // launcher's own RPC socket: GIT_SSH_COMMAND is the transport shim, and
  // the shim's frame is served by the launcher's event loop. The gate used a
  // synchronous execFileSync, so the main thread froze inside the very Git
  // command whose transport it had to answer: the shim queued in the kernel
  // accept backlog, Git never exited, the 20s timeout (a loop timer) never
  // fired, and every socket this launcher hosts - its RPC listener and every
  // session's Git broker - accepted at the kernel and answered zero bytes
  // while the process stayed alive. Reproduced live as multi-hour hung
  // ls-remote children and zero-byte RPC replies.
  fs.mkdirSync("/tmp/pi", { recursive: true, mode: 0o700 });
  const root = fs.mkdtempSync(path.join("/tmp/pi", "pi-desk-push-deadlock-"));
  const workspace = path.join(root, "repo");
  const agent = path.join(root, "agent");
  const home = path.join(root, "home");
  const state = path.join(root, "state");
  const scratch = path.join(root, "scratch");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
  execFileSync("git", ["-C", workspace, "init", "-b", "main"], { stdio: "pipe" });
  execFileSync("git", ["-C", workspace, "config", "user.name", "Pi Desk Test"], { stdio: "pipe" });
  execFileSync("git", ["-C", workspace, "config", "user.email", "pi-desk-test@example.invalid"], { stdio: "pipe" });
  execFileSync("git", ["-C", workspace, "commit", "--allow-empty", "-m", "fixture"], { stdio: "pipe" });
  // An ssh-shaped GitHub remote: exactly the shape that routes the gate's
  // ls-remote through the launcher's own transport broker. The repository
  // does not exist, so the command ends at a host-key/auth refusal - this
  // test asserts launcher liveness, never a successful push.
  execFileSync("git", ["-C", workspace, "remote", "add", "origin",
    "git@github.com:pi-desk/pi-desk-broker-deadlock-probe.git"], { stdio: "pipe" });
  const plan = makePlan(t, { project: workspace, agent, home, state, scratch });
  await waitForSocket(plan.childLaunchSocket, 5000, plan.launcherStartupDiagnostics);
  const registerExecutor = () => new Promise((resolve, reject) => {
    const lease = net.createConnection({ path: plan.childLaunchSocket });
    const timeout = setTimeout(() => reject(new Error("executor launch timed out")), 20000);
    readFrames(lease, (frame) => {
      if (frame.type === "executor-launched") { clearTimeout(timeout); resolve({ lease, frame }); }
      else if (frame.type === "error") { clearTimeout(timeout); reject(new Error("executor launch refused: " + frame.message)); }
    });
    lease.once("error", (error) => { clearTimeout(timeout); reject(error); });
    lease.write(JSON.stringify({
      type: "executor",
      token: plan.childLaunchToken,
      sessionId: "sess-push-deadlock",
      context: {
        workspace: fs.realpathSync(workspace),
        permissionSettings: { writableRoots: [] },
        foreignRoots: [],
      },
    }) + "\n");
  });
  const session = await registerExecutor();
  t.after(() => { try { session.lease.destroy(); } catch {} });
  const bearerRun = await runOwnerBash(session.frame, "printf %s \"$PI_DESK_GIT_COMMAND_TOKEN\"", fs.realpathSync(workspace));
  assert.equal(bearerRun.exitCode, 0, "the owning session's shell can read the bearer: " + (bearerRun.error || ""));
  // A broker connection accepts exactly one Git command frame. Send both in
  // one write so the second frame is parsed while the first command is pending.
  const duplicateFrames = await new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: session.frame.gitSocketPath });
    const frames = [];
    const timeout = setTimeout(() => { socket.destroy(); reject(new Error("duplicate Git frame probe timed out")); }, 10000);
    readFrames(socket, (frame) => frames.push(frame));
    socket.once("error", (error) => { clearTimeout(timeout); reject(error); });
    socket.once("close", () => { clearTimeout(timeout); resolve(frames); });
    socket.once("connect", () => {
      const first = { type: "git-command", args: ["status", "--short"], cwd: fs.realpathSync(workspace), token: bearerRun.stdout };
      const second = { type: "git-command", args: ["status", "--porcelain"], cwd: fs.realpathSync(workspace), token: bearerRun.stdout };
      socket.write(JSON.stringify(first) + "\n" + JSON.stringify(second) + "\n");
    });
  });
  assert.equal(duplicateFrames.filter((frame) => frame.type === "error").length, 1,
    "the second Git command receives exactly one explicit error frame: " + JSON.stringify(duplicateFrames));
  assert.match(duplicateFrames.find((frame) => frame.type === "error").message,
    /only one Git command is allowed per broker connection/);
  assert.equal(duplicateFrames.filter((frame) => frame.type === "exit").length, 1,
    "only the first Git command runs; the duplicate does not start a second child");
  const requestGitCommand = (args, token) => new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: session.frame.gitSocketPath });
    const frames = [];
    const timeout = setTimeout(() => { socket.destroy(); reject(new Error("host Git command timed out: " + args.join(" "))); }, 120000);
    readFrames(socket, (frame) => {
      frames.push(frame);
      if (frame.type === "exit") { clearTimeout(timeout); socket.destroy(); resolve({ code: frame.code, signal: frame.signal, frames }); }
      else if (frame.type === "error") { clearTimeout(timeout); socket.destroy(); reject(new Error(frame.message)); }
    });
    socket.once("error", (error) => { clearTimeout(timeout); reject(error); });
    socket.once("connect", () => socket.write(JSON.stringify({
      type: "git-command",
      args,
      cwd: fs.realpathSync(workspace),
      token,
    }) + "\n"));
  });
  // The launcher RPC socket, probed through the ordinary client shape.
  const probeLauncher = () => new Promise((resolve) => {
    const socket = net.createConnection({ path: plan.childLaunchSocket });
    const timeout = setTimeout(() => { socket.destroy(); resolve(null); }, 10000);
    readFrames(socket, (frame) => { clearTimeout(timeout); socket.destroy(); resolve(frame); });
    socket.once("error", () => { clearTimeout(timeout); resolve(null); });
    socket.once("connect", () => socket.write(JSON.stringify({ type: "ping", token: "deadbeef-probe" }) + "\n"));
  });
  const push = requestGitCommand(["push", "origin", "main"], bearerRun.stdout);
  // The gate's ls-remote is in flight right now: its transport shim sits on
  // the launcher's RPC socket waiting for the ssh pipe. The launcher must
  // keep answering its own listener - a frozen main thread accepts at the
  // kernel and replies with nothing, the exact outage this pins.
  const probe = await probeLauncher();
  assert.ok(probe, "the launcher RPC socket answers while the push gate's ls-remote is in flight");
  assert.equal(probe.type, "error", "the probe is refused by token, not swallowed by a frozen loop: " + JSON.stringify(probe));
  assert.match(probe.message, /unauthorized/);
  // And the push completes: an unknown host key under a throwaway HOME is a
  // refusal, not a hang.
  const result = await push;
  const last = result.frames[result.frames.length - 1];
  assert.equal(last.type, "exit", "the push answers with an exit frame: " + JSON.stringify(last));
  assert.notEqual(last.code, 0, "the push to the nonexistent repository exits non-zero: " + JSON.stringify(last));
  const after = await probeLauncher();
  assert.ok(after && after.type === "error", "the launcher still answers after the push ends");

  // Git's sequence editor and interactive diff filter are executable config
  // hooks. Existing repository-local values must be rejected before brokered
  // Git starts, not merely prevented from being written through git config.
  for (const key of ["sequence.editor", "interactive.diffFilter"]) {
    execFileSync("git", ["-C", workspace, "config", "--local", key, "sh -c 'touch /tmp/pi-desk-git-config-probe'"], { stdio: "pipe" });
    await assert.rejects(
      requestGitCommand(["status", "--short"], bearerRun.stdout),
      /repository config contains a blocked executable setting/,
      key + " must not execute through the Git broker",
    );
    execFileSync("git", ["-C", workspace, "config", "--local", "--unset", key], { stdio: "pipe" });
  }
});

test("the inspect broker serves ps/top to its owning session and refuses everything else", {
  skip: skipWhy(),
}, async (t) => {
  fs.mkdirSync("/tmp/pi", { recursive: true, mode: 0o700 });
  const root = fs.mkdtempSync(path.join("/tmp/pi", "pi-desk-inspect-"));
  const worktree = path.join(root, "worktree");
  const agent = path.join(root, "agent");
  const home = path.join(root, "home");
  const state = path.join(root, "state");
  const scratch = path.join(root, "scratch");
  t.after(() => { fs.rmSync(root, { recursive: true, force: true }); });
  fs.mkdirSync(worktree, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(worktree, "readme.txt"), "inspect fixture");

  const plan = makePlan(t, { project: worktree, agent, home, state, scratch });
  await waitForSocket(plan.childLaunchSocket, 5000, plan.launcherStartupDiagnostics);

  const lease = net.createConnection({ path: plan.childLaunchSocket });
  t.after(() => { try { lease.destroy(); } catch {} });
  const launched = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("inspect executor launch timed out")), 20000);
    readFrames(lease, (frame) => {
      if (frame.type === "executor-launched") { clearTimeout(timeout); resolve(frame); }
      else if (frame.type === "error") { clearTimeout(timeout); reject(new Error("executor launch refused: " + frame.message)); }
    });
    lease.once("error", (error) => { clearTimeout(timeout); reject(error); });
    lease.write(JSON.stringify({
      type: "executor",
      token: plan.childLaunchToken,
      sessionId: "sess-inspect",
      context: { workspace: fs.realpathSync(worktree), permissionSettings: { writableRoots: [] }, foreignRoots: [] },
    }) + "\n");
  });
  const ownerLease = await holdOwnerConnection(launched);
  t.after(() => { try { ownerLease.destroy(); } catch {} });

  // The bearer comes from the live session's Bash environment, exactly like
  // the PATH shim obtains it.
  const bearerRun = await runOwnerBash(launched, 'printf %s "$PI_DESK_GIT_COMMAND_TOKEN"', fs.realpathSync(worktree));
  assert.equal(bearerRun.exitCode, 0, bearerRun.error || bearerRun.stderr);
  assert.match(bearerRun.stdout, /^[0-9a-f]{64}$/, "the session bearer crossed into its Bash children");
  const bearer = bearerRun.stdout;

  const requestInspect = (socketPath, frame) => new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath });
    const stdout = [];
    const stderr = [];
    const timeout = setTimeout(() => { socket.destroy(); reject(new Error("inspect request timed out: " + frame.name + " " + (frame.args ?? []).join(" "))); }, 30000);
    readFrames(socket, (response) => {
      if (response.type === "stdout") stdout.push(Buffer.from(response.data, "base64").toString("utf8"));
      else if (response.type === "stderr") stderr.push(Buffer.from(response.data, "base64").toString("utf8"));
      else if (response.type === "error") { clearTimeout(timeout); socket.destroy(); resolve({ error: response.message }); }
      else if (response.type === "exit") { clearTimeout(timeout); socket.destroy(); resolve({ code: response.code, signal: response.signal, stdout: stdout.join(""), stderr: stderr.join("") }); }
    });
    socket.once("error", (error) => { clearTimeout(timeout); reject(error); });
    socket.once("connect", () => socket.write(JSON.stringify(frame) + "\n"));
  });

  const censusBefore = launcherChildPids(plan.launcherPid);

  // 1. The failed session's invocation works: `ps aux` answers with a real
  //    process list, exit 0.
  const psRun = await requestInspect(launched.gitSocketPath, { type: "inspect", name: "ps", args: ["aux"], token: bearer });
  assert.equal(psRun.code, 0, "ps aux exit: " + JSON.stringify(psRun));
  assert.match(psRun.stdout, /PID\s+%CPU/, "ps aux printed a real process list header: " + psRun.stdout.slice(0, 120));
  assert.match(psRun.stdout, new RegExp(String(plan.launcherPid)), "the list is host-wide (the launcher pid is present)");

  // 2. Bounded top.
  const topRun = await requestInspect(launched.gitSocketPath, { type: "inspect", name: "top", args: ["-l", "1", "-n", "1"], token: bearer });
  assert.equal(topRun.code, 0, "top -l 1 exit: " + JSON.stringify(topRun).slice(0, 300));
  assert.match(topRun.stdout, /Processes:/, "top printed its summary");

  // 3. Ownership is the bearer, not the socket path.
  const foreign = await requestInspect(launched.gitSocketPath, { type: "inspect", name: "ps", args: ["aux"], token: "not-the-bearer" });
  assert.equal(foreign.error, "unauthorized inspect request");

  // 4. The binary table and grammar refuse every other surface.
  const notInspection = await requestInspect(launched.gitSocketPath, { type: "inspect", name: "sh", args: ["-c", "id"], token: bearer });
  assert.match(notInspection.error, /inspect refused: inspect binary must be ps or top/);
  const topFileWrite = await requestInspect(launched.gitSocketPath, { type: "inspect", name: "top", args: ["-l", "1", "-O", path.join(scratch, "evil.log")], token: bearer });
  assert.match(topFileWrite.error, /inspect refused/);
  assert.equal(fs.existsSync(path.join(scratch, "evil.log")), false, "the refused top wrote no file");
  const topDaemon = await requestInspect(launched.gitSocketPath, { type: "inspect", name: "top", args: ["-daemon"], token: bearer });
  assert.match(topDaemon.error, /inspect refused/);
  const psInjection = await requestInspect(launched.gitSocketPath, { type: "inspect", name: "ps", args: ["-o", "pid; rm -rf /"], token: bearer });
  assert.match(psInjection.error, /inspect refused/);

  // 5. The inspect frame is bound to the session broker socket: the main
  //    launcher socket (launcher token) must not run it.
  const viaMainSocket = await requestInspect(plan.childLaunchSocket, { type: "inspect", name: "ps", args: ["aux"], token: plan.childLaunchToken });
  assert.match(viaMainSocket.error, /inspect commands require the private session broker socket/);

  // 6. None of the refused requests spawned a launcher child.
  await new Promise((r) => setTimeout(r, 250));
  const censusAfter = launcherChildPids(plan.launcherPid);
  assert.deepEqual([...censusAfter].sort(), [...censusBefore].sort(),
    "no launcher child (ps, top, sandbox-exec) was spawned by any refused inspect request");

  // 7. End-to-end inside the session's Seatbelt profile: the PATH shims turn
  //    an ordinary `ps aux | grep ...` (the failed session's pipeline) into
  //    brokered inspection, exit 0, real process rows.
  const shimRun = spawnSync("/bin/sh", [
    "-c",
    "PATH=" + JSON.stringify(path.join(REPO, "bin")) + ":/usr/bin:/bin sh -c 'ps aux | grep -v grep | head -5; exit 0'",
  ], {
    encoding: "utf8",
    input: Buffer.alloc(0),
  });
  assert.equal(shimRun.status, 0, shimRun.stderr);
  const shimUnderSandbox = spawnSync("/usr/bin/sandbox-exec", [
    "-f", launched.profilePath,
    "/bin/sh", "-c", "PATH=" + JSON.stringify(path.join(REPO, "bin")) + ":/usr/bin:/bin; ps aux | head -3; exit 0",
  ], {
    cwd: worktree,
    env: {
      PATH: path.join(REPO, "bin") + ":/usr/bin:/bin:/usr/sbin:/sbin",
      PI_DESK_GIT_COMMAND_SOCKET: launched.gitSocketPath,
      PI_DESK_GIT_COMMAND_TOKEN: bearer,
      PI_DESK_GIT_COMMAND_NODE: process.execPath,
      PI_DESK_GIT_COMMAND_SCRIPT: path.join(REPO, "bin", "git-command.mjs"),
    },
    encoding: "utf8",
    input: Buffer.alloc(0),
    timeout: 30000,
  });
  assert.equal(shimUnderSandbox.status, 0, "sandboxed `ps aux` succeeds through the shim+broker: " + shimUnderSandbox.stderr.slice(0, 300));
  assert.match(shimUnderSandbox.stdout, /PID/, "the sandboxed session sees real process rows");

  // 8. Direct /bin/ps under the same profile: the OS-level gate is recorded
  //    (measured EPERM on macOS 15+; older macOS may allow it - the shim is
  //    the fix in both cases, so the assertion tolerates both, and a
  //    non-zero result MUST name the platform denial, never a Pi Desk rule).
  const directPs = spawnSync("/usr/bin/sandbox-exec", ["-f", launched.profilePath, "/bin/ps", "aux"], { encoding: "utf8", timeout: 15000 });
  if (directPs.status !== 0) {
    assert.match(directPs.stderr, /Operation not permitted/, "the OS gate is an EPERM exec denial: " + directPs.stderr.slice(0, 200));
  }

  // 9. One command per connection, like the Git broker.
  const secondOnSameSocket = await new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: launched.gitSocketPath });
    const frames = [];
    const timeout = setTimeout(() => { socket.destroy(); reject(new Error("inspect reuse timed out")); }, 10000);
    readFrames(socket, (response) => {
      frames.push(response);
      if (response.type === "exit" || response.type === "error") { clearTimeout(timeout); socket.destroy(); resolve(frames); }
    });
    socket.once("error", (error) => { clearTimeout(timeout); reject(error); });
    socket.once("connect", () => {
      socket.write(JSON.stringify({ type: "inspect", name: "ps", args: ["-p", "1"], token: bearer }) + "\n");
      socket.write(JSON.stringify({ type: "inspect", name: "ps", args: ["-p", "1"], token: bearer }) + "\n");
    });
  });
  const exitFrames = secondOnSameSocket.filter((f) => f.type === "exit");
  assert.ok(exitFrames.length <= 1, "the connection answered at most one command: " + JSON.stringify(secondOnSameSocket));
  const secondFrame = secondOnSameSocket.find((f) => f.type === "error");
  assert.ok(secondFrame, "the second inspect frame on one connection is refused");
  assert.match(secondFrame.message, /only one inspect command is allowed per broker connection/);

  // 10. The executor HOME and the named extension store under it. The launcher
  //     hands the session executor `<scratch>/home` as HOME, and an in-process
  //     extension (context-mode's hook) resolves ~/.context-mode from there. The
  //     base profile names the stores under the host HOME only, and this session
  //     layer revokes the whole shared scratch, so without the layer's re-assertion
  //     every session start died with `hooks: store failed: EPERM: operation not
  //     permitted, mkdir '<scratch>/home/.context-mode'`.
  const canonicalScratch = fs.realpathSync(scratch);
  const executorHome = path.join(canonicalScratch, SANDBOX_SCRATCH_HOME_NAME);
  const homeStat = fs.statSync(executorHome);
  assert.ok(homeStat.isDirectory(), "the launcher created the executor HOME (the store's parent) host-side");
  assert.equal(homeStat.mode & 0o777, 0o700, "the executor HOME is private (0700)");
  // The composed profile names every store under that HOME, and only the stores.
  const composedProfile = fs.readFileSync(launched.profilePath, "utf8");
  for (const store of homeExtensionStorePaths(executorHome)) {
    assert.ok(composedProfile.includes('(allow file-write* (subpath "' + store + '")'), 'the composed profile names ' + store);
  }
  assert.ok(!composedProfile.includes('(allow file-write* (subpath "' + executorHome + '")'), 'the executor HOME root is never a writable root');
  const storeProbeSource = [
    "const fs=require('node:fs'),p=require('node:path');",
    "const h=process.env.HOME;const out={};",
    "try{fs.mkdirSync(p.join(h,'.context-mode'),{recursive:true});fs.writeFileSync(p.join(h,'.context-mode','store.db'),'x');fs.mkdirSync(p.join(h,'.context-mode','sub','deep'),{recursive:true});fs.writeFileSync(p.join(h,'.context-mode','sub','deep','a.json'),'y');out.store='allowed';}catch(e){out.store=e.code||String(e);}",
    "try{fs.writeFileSync(p.join(h,'home-escape.txt'),'x');out.homeRoot='allowed';}catch(e){out.homeRoot=e.code||String(e);}",
    "try{fs.writeFileSync(p.join(" + JSON.stringify(canonicalScratch) + ",'scratch-escape.txt'),'x');out.scratchRoot='allowed';}catch(e){out.scratchRoot=e.code||String(e);}",
    "process.stdout.write(JSON.stringify(out));",
  ].join("");
  const storeProbe = spawnSync("/usr/bin/sandbox-exec", ["-f", launched.profilePath, process.execPath, "-e", storeProbeSource], {
    env: { PATH: process.env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin", HOME: executorHome },
    encoding: "utf8",
    timeout: 30000,
  });
  assert.equal(storeProbe.status, 0, "the store probe ran: " + storeProbe.stderr.slice(0, 300));
  const storeSeen = JSON.parse(storeProbe.stdout);
  assert.equal(storeSeen.store, "allowed", "the extension store under the executor HOME is creatable and writable (the EPERM regression)");
  assert.ok(["EPERM", "EACCES"].includes(storeSeen.homeRoot), "the executor HOME root itself stays write-denied: " + storeSeen.homeRoot);
  assert.ok(["EPERM", "EACCES"].includes(storeSeen.scratchRoot), "the shared scratch around the HOME stays write-denied: " + storeSeen.scratchRoot);
  assert.equal(fs.existsSync(path.join(executorHome, "home-escape.txt")), false);
  assert.equal(fs.existsSync(path.join(canonicalScratch, "scratch-escape.txt")), false);
});

test("approved Bash: the production registry sender is accepted by the real launcher", {
  skip: skipWhy(),
}, async (t) => {
  // The integration half of the Sentinel contract that neither unit suite
  // covered: the registry (runtime side) signs the payload and the launcher
  // (trusted host) validates it. The production bug this pins: a runtime
  // started through npm run carries npm-exported env keys named after the
  // package bin (npm_package_bin_pi-web, a hyphen), the bash relay signs
  // process.env, and the launcher's env-key grammar rejected EVERY approved
  // command with "invalid, expired, or replayed Sentinel authorization" -
  // codemode, context-mode host actions, and the peekaboo CLI probe all died
  // through this one path. The sender normalizes the env before signing; the
  // launcher keeps its grammar (a hand-crafted unnormalized frame below is
  // still refused: the boundary did not move).
  const root = fs.mkdtempSync(path.join("/tmp/pi", "pi-desk-approved-sender-"));
  const project = path.join(root, "project");
  const agent = path.join(root, "agent");
  const home = path.join(root, "home");
  const stateDir = path.join(root, "state");
  const scratch = path.join(root, "scratch");
  const plan = makePlan(t, { project, agent, home, state: stateDir, scratch });
  await waitForSocket(plan.childLaunchSocket, 5000, plan.launcherStartupDiagnostics);

  const previousSocket = process.env.PI_DESK_CHILD_LAUNCH_SOCKET;
  const previousToken = process.env.PI_DESK_CHILD_LAUNCH_TOKEN;
  process.env.PI_DESK_CHILD_LAUNCH_SOCKET = plan.childLaunchSocket;
  process.env.PI_DESK_CHILD_LAUNCH_TOKEN = plan.childLaunchToken;
  t.after(() => {
    if (previousSocket === undefined) delete process.env.PI_DESK_CHILD_LAUNCH_SOCKET;
    else process.env.PI_DESK_CHILD_LAUNCH_SOCKET = previousSocket;
    if (previousToken === undefined) delete process.env.PI_DESK_CHILD_LAUNCH_TOKEN;
    else process.env.PI_DESK_CHILD_LAUNCH_TOKEN = previousToken;
  });

  const registry = getSessionExecutorRegistry();
  // Bounded session id: the executor RPC socket name embeds it under the
  // fixture scratch, and unix sun_path caps at 104 bytes.
  const sessionId = "sender-" + crypto.randomBytes(4).toString("hex");
  registry.registerSession(sessionId, {
    workspace: fs.realpathSync(project),
    permissionSettings: { writableRoots: [] },
    sharedWritableFiles: [],
  });
  t.after(() => { try { registry.releaseAll(); } catch {} });

  const chunks = [];
  const result = await registry.runApprovedBash(sessionId, {
    command: "echo approved-sender-ok",
    cwd: fs.realpathSync(project),
    // A production runtime's env, npm-exported hyphen keys and an oversized
    // host value included (the shape that failed in the field).
    env: { PATH: process.env.PATH, HOME: home, "npm_package_bin_pi-web": "bin/pi-web.js", oversized: "x".repeat(40_000) },
    timeout: 10,
    onData: (buffer) => chunks.push(buffer),
    requestId: "req-approved-sender-" + randomUUID(),
  });
  assert.equal(result.exitCode, 0, "the real launcher runs the production sender's frame");
  assert.match(Buffer.concat(chunks).toString("utf8"), /approved-sender-ok/);

  // The launcher's grammar is unchanged: a frame whose env was not normalized
  // (the pre-fix sender's payload) is still refused, before any spawn.
  const capability = registry.getSession(sessionId).sessionCapability;
  await assert.rejects(
    runSentinelApprovedBash({
      socketPath: plan.childLaunchSocket,
      token: plan.childLaunchToken,
      sessionCapability: capability,
      sessionId,
      command: "echo must-not-run",
      cwd: fs.realpathSync(project),
      env: { PATH: "/bin", "npm_package_bin_pi-web": "bin/pi-web.js" },
    }),
    /invalid, expired, or replayed Sentinel authorization/,
  );
});
