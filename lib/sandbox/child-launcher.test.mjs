// Integration proof for the trusted host child launcher. This test must run
// from an unsandboxed macOS test process: it proves the host can apply a new
// restrictive profile even when the runtime worker cannot invoke nested sandbox-exec.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { buildWorkerPlan, createSandboxedBashOperations, sandboxTaskChildSpawn } from "./launch.mjs";
import { CHILD_LAUNCH_CLIENT_SOURCE } from "./child-launch-client.mjs";
import { SANDBOX_MODE_STRICT } from "./core.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../..");
const HOST = path.join(REPO, "bin/child-launcher.mjs");

function waitForSocket(socketPath, timeoutMs = 5000) {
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
        else if (Date.now() >= deadline) reject(new Error("host child launcher did not become ready"));
        else setTimeout(attempt, 50);
      };
      socket.setTimeout(200);
      socket.once("connect", () => finish(true));
      socket.once("error", () => finish(false));
      socket.once("timeout", () => finish(false));
    };
    attempt();
  });
}

function runClient({ cwd, env, command, args, sessionCapability = "" }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", CHILD_LAUNCH_CLIENT_SOURCE, command, ...args], {
      cwd, env, stdio: ["ignore", "pipe", "pipe", "pipe"],
    });
    child.stdio[3].end(JSON.stringify({ token: env.PI_DESK_CHILD_LAUNCH_TOKEN, sessionCapability }));
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

function requestSessionCapability(socketPath, token, sessionId, workspace) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath });
    let buffer = "";
    socket.setEncoding("utf8");
    socket.once("connect", () => {
      socket.write(JSON.stringify({
        type: "executor",
        token,
        sessionId,
        context: { workspace, permissionSettings: { writableRoots: [], denyRead: [] }, foreignRoots: [] },
      }) + "\n");
    });
    socket.on("data", (chunk) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let frame;
        try { frame = JSON.parse(line); } catch { continue; }
        if (frame.type === "executor-launched") {
          resolve({ capability: frame.sessionCapability, lease: socket });
          return;
        }
        if (frame.type === "error") {
          socket.destroy();
          reject(new Error(frame.message || "session executor launch failed"));
          return;
        }
      }
    });
    socket.once("error", reject);
  });
}

test("host child launcher applies broker-denying Seatbelt profile without nested sandbox-exec", {
  skip: process.platform !== "darwin" ? "macOS Seatbelt is required" : false,
}, async (t) => {
  fs.mkdirSync("/tmp/pi", { recursive: true, mode: 0o700 });
  const root = fs.mkdtempSync(path.join("/tmp/pi", "pi-desk-host-child-"));
  const project = path.join(root, "project");
  const agent = path.join(root, "agent");
  const home = path.join(root, "home");
  const state = path.join(root, "state");
  const scratch = path.join(root, "scratch");
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "pi-desk-child-outside-"));
  const broker = path.join(agent, "pi-web", "sandbox-broker");
  const delegateAgent = path.join(scratch, "delegate-agent");
  for (const dir of [project, agent, home, state, scratch, path.join(scratch, "tmp"), broker, delegateAgent]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  fs.writeFileSync(path.join(broker, "secret.txt"), "broker-secret");
  fs.writeFileSync(path.join(delegateAgent, "auth.json"), '{"secret":"delegated-credential"}');
  fs.writeFileSync(path.join(agent, "auth.json"), JSON.stringify({ secret: "real-credential" }));
  const env = {
    ...process.env,
    HOME: home,
    PI_AGENT_HOME: home,
    PI_CODING_AGENT_DIR: agent,
    PI_DESK_SANDBOX: SANDBOX_MODE_STRICT,
    PI_DESK_SANDBOX_SCRATCH: scratch,
    PI_DESK_SANDBOX_SCRATCH: scratch,
  };
  const plan = buildWorkerPlan({
    cwd: project, env, agentDir: agent, stateDir: state,
    baseArgs: [], baseStdio: ["ignore", "pipe", "pipe"],
  });
  assert.equal(plan.ok, true, plan.reason || "strict worker plan should be valid");
  assert.ok(plan.plan?.childProfilePath);
  assert.equal(path.relative(scratch, plan.plan.childProfilePath).startsWith(".."), true, "the worker cannot write the host-owned profile from its scratch root");
  assert.equal(fs.statSync(plan.plan.childProfileDir).mode & 0o077, 0, "the profile directory is host-private");
  assert.equal(fs.statSync(plan.plan.childProfilePath).mode & 0o077, 0, "the child profile is host-private");
  assert.equal(fs.statSync(plan.plan.childProfileDir).mode & 0o077, 0, "the profile directory is host-private");
  const daemon = spawn(process.execPath, [
    HOST, plan.plan.childLaunchSocket,
    String(process.pid), JSON.stringify(plan.plan.policy.projectRoots), plan.plan.childProfileDir, plan.plan.childProfilePath,
    plan.plan.gitHookDir,
    JSON.stringify(plan.plan.policy.extraWritablePaths ?? []),
    plan.plan.scratch,
  ], {
    cwd: REPO,
    env: { PATH: process.env.PATH, HOME: home },
    detached: true,
    stdio: ["ignore", "ignore", "ignore", "pipe"],
  });
  daemon.stdio[3].end(JSON.stringify({ token: plan.plan.childLaunchToken }));
  daemon.unref();
  t.after(() => {
    try { daemon.kill("SIGTERM"); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
    fs.rmSync(plan.plan.childProfileDir, { recursive: true, force: true });
  });
  await waitForSocket(plan.plan.childLaunchSocket);

  const clientEnv = {
    PATH: process.env.PATH,
    HOME: path.join(scratch, "home"),
    TMPDIR: path.join(scratch, "tmp"),
    PI_DESK_SANDBOX: SANDBOX_MODE_STRICT,
    PI_DESK_CHILD_LAUNCH_SOCKET: plan.plan.childLaunchSocket,
    PI_DESK_CHILD_LAUNCH_TOKEN: plan.plan.childLaunchToken,
  };
  fs.mkdirSync(clientEnv.HOME, { recursive: true, mode: 0o700 });
  const source = `
    const fs = require("node:fs");
    const path = require("node:path");
    const result = {};
    try { fs.writeFileSync(path.join(process.cwd(), "inside.txt"), "allowed"); result.inside = "allowed"; }
    catch (error) { result.inside = error.code || error.message; }
    try { fs.writeFileSync(${JSON.stringify(path.join(outside, "outside.txt"))}, "denied"); result.outside = "allowed"; }
    catch (error) { result.outside = error.code || error.message; }
    try { fs.readFileSync(${JSON.stringify(path.join(broker, "secret.txt"))}, "utf8"); result.broker = "readable"; }
    catch (error) { result.broker = error.code || error.message; }
    try { fs.writeFileSync(${JSON.stringify(plan.plan.childProfilePath)}, "weakened"); result.profile = "writable"; }
    catch (error) { result.profile = error.code || error.message; }
    try { fs.readdirSync(${JSON.stringify(plan.plan.childProfileDir)}); result.profileDir = "readable"; }
    catch (error) { result.profileDir = error.code || error.message; }
    try { fs.readFileSync(${JSON.stringify(path.join(delegateAgent, "auth.json"))}, "utf8"); result.delegate = "readable"; }
    catch (error) { result.delegate = error.code || error.message; }
    process.stdout.write(JSON.stringify(result));
  `;
  const result = await runClient({ cwd: project, env: clientEnv, command: process.execPath, args: ["-e", source] });
  assert.equal(result.code, 0, result.stderr);
  const observed = JSON.parse(result.stdout);
  assert.ok(["EPERM", "EACCES"].includes(observed.inside), "generic children cannot write project roots");
  assert.ok(["EPERM", "EACCES"].includes(observed.outside));
  assert.ok(["EPERM", "EACCES"].includes(observed.broker));
  assert.ok(["EPERM", "EACCES", "ENOENT"].includes(observed.profile));
  assert.ok(["EPERM", "EACCES"].includes(observed.profileDir));
  assert.ok(["EPERM", "EACCES"].includes(observed.delegate), "generic child cannot read delegated credential copies");
  assert.equal(fs.existsSync(path.join(outside, "outside.txt")), false);

  let bashOutput = "";
  const bash = createSandboxedBashOperations("/bin/sh");
  const bashResult = await bash.exec(
    "printf bash-ok; touch bash-inside.txt; touch " + JSON.stringify(path.join(outside, "bash-outside.txt")) + " 2>/dev/null || true",
    project,
    {
      env: clientEnv,
      timeout: 10,
      onData: (chunk) => { bashOutput += Buffer.from(chunk).toString("utf8"); },
    },
  );
  assert.equal(bashResult.exitCode, 0);
  assert.match(bashOutput, /bash-ok/);
  assert.equal(fs.existsSync(path.join(project, "bash-inside.txt")), false, "generic Bash children cannot write project roots");
  assert.equal(fs.existsSync(path.join(outside, "bash-outside.txt")), false);

  const runTask = (label, sessionCapability = "", script = "printf " + label) => new Promise((resolve, reject) => {
    const task = sandboxTaskChildSpawn("/bin/sh", ["-c", script], {
      cwd: project,
      env: clientEnv,
      sessionCapability,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    task.stdout.on("data", (chunk) => { output += chunk.toString("utf8"); });
    task.stderr.on("data", (chunk) => { output += chunk.toString("utf8"); });
    task.once("error", reject);
    task.once("close", (code, signal) => resolve({ code, signal, output }));
  });
  const [taskA, taskB] = await Promise.all([runTask("task-a"), runTask("task-b")]);
  assert.equal(taskA.code, 0, taskA.output);
  assert.equal(taskB.code, 0, taskB.output);
  assert.match(taskA.output, /task-a/);
  assert.match(taskB.output, /task-b/);

  // A child carrying a host-issued session capability uses the owning session
  // profile: it can write its project, but not an unrelated directory.
  const sessionId = randomUUID();
  const session = await requestSessionCapability(plan.plan.childLaunchSocket, plan.plan.childLaunchToken, sessionId, project);
  t.after(() => session.lease.destroy());
  const sessionWrite = await runClient({
    cwd: project,
    env: clientEnv,
    sessionCapability: session.capability,
    command: process.execPath,
    args: ["-e", `const fs=require("node:fs"); fs.writeFileSync("session-child.txt","ok"); try { fs.writeFileSync(${JSON.stringify(path.join(outside, "session-outside.txt"))},"bad"); process.exitCode=2; } catch (e) { if (!["EPERM","EACCES"].includes(e.code)) throw e; }`],
  });
  assert.equal(sessionWrite.code, 0, sessionWrite.stderr);
  assert.equal(fs.readFileSync(path.join(project, "session-child.txt"), "utf8"), "ok");
  assert.equal(fs.existsSync(path.join(outside, "session-outside.txt")), false);

  const sessionTask = await runTask(
    "session-task",
    session.capability,
    "printf session-task; printf ok > session-task.txt; if printf bad > " + JSON.stringify(path.join(outside, "task-outside.txt")) + " 2>/dev/null; then exit 2; fi",
  );
  assert.equal(sessionTask.code, 0, sessionTask.output);
  assert.match(sessionTask.output, /session-task/);
  assert.equal(fs.readFileSync(path.join(project, "session-task.txt"), "utf8"), "ok");
  assert.equal(fs.existsSync(path.join(outside, "task-outside.txt")), false);

  const cancelPidFile = path.join(project, "cancel-child.pid");
  const cancelChild = sandboxTaskChildSpawn("/bin/sh", ["-c", "echo $$ > " + JSON.stringify(cancelPidFile) + "; sleep 30"], {
    cwd: project,
    env: clientEnv,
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
