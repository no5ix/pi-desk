import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  clearDevServerRecord,
  devServerRecordPath,
  readDevServerRecord,
  stopDevServer,
  writeDevServerRecord,
  gatewayShutdownToken,
} from "./runtime.mjs";

const POSIX = process.platform !== "win32";

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

async function waitFor(predicate, deadlineMs, label) {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
  assert.fail(`timed out waiting for ${label}`);
}

function stateDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "pi-desk-dev-stop-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function envFor(dir) {
  return { ...process.env, PI_RUNTIME_STATE_DIR: dir };
}

function spawnWaiter(t, args, options = {}) {
  const child = spawn(process.execPath, args, { stdio: "ignore", ...options });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
    }
  });
  return child;
}

test("gateway shutdown credentials are stable per checkout even without a Pi runtime", (t) => {
  const dir = stateDir(t);
  const cwd = join(dir, "checkout");
  const env = envFor(dir);
  const first = gatewayShutdownToken(cwd, env);
  const second = gatewayShutdownToken(cwd, env);
  assert.match(first, /^[a-f0-9]{64}$/);
  assert.equal(second, first);
});

test("the dev-server record round-trips and clears only for its own launcher", (t) => {
  const dir = stateDir(t);
  const env = envFor(dir);
  const cwd = join(dir, "checkout");
  assert.equal(readDevServerRecord(cwd, env), null);
  writeDevServerRecord(cwd, { launcherPid: 111, pid: 222, port: 30141, launcher: "dev-server.mjs", startedAt: 1 }, env);
  assert.equal(readDevServerRecord(cwd, env).pid, 222);
  assert.equal(clearDevServerRecord(cwd, env, 999), false, "another launcher's cleanup keeps the record");
  assert.ok(existsSync(devServerRecordPath(cwd, env)));
  assert.equal(clearDevServerRecord(cwd, env, 111), true);
  assert.equal(readDevServerRecord(cwd, env), null);
});

test("dev:stop stops a persistent LAN supervisor even when its Next.js child is asleep", async (t) => {
  const dir = stateDir(t);
  const env = envFor(dir);
  const cwd = join(dir, "checkout");
  const launcherScript = join(dir, "lan-server.mjs");
  writeFileSync(launcherScript, "setInterval(() => {}, 1000);\\n");
  const launcher = spawnWaiter(t, [launcherScript]);
  await waitFor(() => alive(launcher.pid), 2_000, "the LAN supervisor stand-in to start");
  writeDevServerRecord(cwd, {
    launcherPid: launcher.pid,
    pid: null,
    port: 30141,
    launcher: "lan-server.mjs",
    supervisorOnly: true,
  }, env);
  const result = await stopDevServer({ cwd, env, graceMs: 3_000 });
  assert.equal(result.stopped, true, JSON.stringify(result));
  assert.equal(alive(launcher.pid), false, "the persistent supervisor exited");
  assert.equal(readDevServerRecord(cwd, env), null, "the supervisor record was cleared");
});

test("stopDevServer with no record reports the absence instead of inventing a stop", async (t) => {
  const dir = stateDir(t);
  const result = await stopDevServer({ cwd: join(dir, "checkout"), env: envFor(dir) });
  assert.equal(result.stopped, false);
  assert.match(result.reason, /no dev-server record/);
});

test("a stale record (launcher and child both dead) is removed, not signalled", async (t) => {
  const dir = stateDir(t);
  const env = envFor(dir);
  const cwd = join(dir, "checkout");
  const dead = spawnWaiter(t, ["-e", "process.exit(0)"]);
  await waitFor(() => !alive(dead.pid), 2_000, "the throwaway process to exit");
  writeDevServerRecord(cwd, { launcherPid: dead.pid, pid: dead.pid, port: 30141, launcher: "dev-server.mjs" }, env);
  const result = await stopDevServer({ cwd, env });
  assert.equal(result.stopped, false);
  assert.match(result.reason, /already stopped/);
  assert.equal(readDevServerRecord(cwd, env), null);
});

test("stopDevServer signals the launcher and then the orphaned Next child group", { skip: !POSIX }, async (t) => {
  const dir = stateDir(t);
  const env = envFor(dir);
  const cwd = join(dir, "checkout");
  // A stand-in launcher: a node process whose command line names dev-server.mjs, as the
  // real launcher's does. It exits on SIGTERM like the real one; its detached child does not.
  const launcherScript = join(dir, "dev-server.mjs");
  writeFileSync(launcherScript, "setInterval(() => {}, 1000);\n");
  const launcher = spawnWaiter(t, [launcherScript]);
  const child = spawnWaiter(t, ["-e", "setInterval(() => {}, 1000)"], { detached: true });
  child.unref();
  await waitFor(() => alive(launcher.pid) && alive(child.pid), 2_000, "both stand-ins to start");
  writeDevServerRecord(cwd, { launcherPid: launcher.pid, pid: child.pid, port: 30141, launcher: "dev-server.mjs" }, env);
  const result = await stopDevServer({ cwd, env, graceMs: 3_000 });
  assert.equal(result.stopped, true, JSON.stringify(result));
  assert.equal(alive(launcher.pid), false, "the launcher died");
  assert.equal(alive(child.pid), false, "the Next child group died with it");
  assert.equal(readDevServerRecord(cwd, env), null, "the record is gone");
});

test("stopDevServer kills an orphaned child directly when the launcher is already gone", { skip: !POSIX }, async (t) => {
  const dir = stateDir(t);
  const env = envFor(dir);
  const cwd = join(dir, "checkout");
  const dead = spawnWaiter(t, ["-e", "process.exit(0)"]);
  await waitFor(() => !alive(dead.pid), 2_000, "the throwaway launcher to exit");
  const child = spawnWaiter(t, ["-e", "setInterval(() => {}, 1000)"], { detached: true });
  child.unref();
  await waitFor(() => alive(child.pid), 2_000, "the orphan to start");
  writeDevServerRecord(cwd, { launcherPid: dead.pid, pid: child.pid, port: 30141, launcher: "dev-server.mjs" }, env);
  const result = await stopDevServer({ cwd, env, graceMs: 3_000 });
  assert.equal(result.stopped, true, JSON.stringify(result));
  assert.equal(alive(child.pid), false);
});

test("a record naming a pid that is not a launcher is refused, never signalled", { skip: !POSIX }, async (t) => {
  const dir = stateDir(t);
  const env = envFor(dir);
  const cwd = join(dir, "checkout");
  const stranger = spawnWaiter(t, ["-e", "setInterval(() => {}, 1000)"]);
  await waitFor(() => alive(stranger.pid), 2_000, "the stranger to start");
  writeDevServerRecord(cwd, { launcherPid: stranger.pid, pid: stranger.pid, port: 30141, launcher: "dev-server.mjs" }, env);
  const result = await stopDevServer({ cwd, env, graceMs: 1_000 });
  assert.equal(result.stopped, false);
  assert.equal(result.refused, true);
  assert.equal(alive(stranger.pid), true, "a reused pid is left alone");
  assert.ok(readDevServerRecord(cwd, env), "the record survives a refusal");
});

test("the dev-stop command stops the dev server and the runtime, reporting both", async (t) => {
  const dir = stateDir(t);
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.scripts["dev:stop"], "node bin/runtime.mjs dev-stop");
  const output = await new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, ["bin/runtime.mjs", "dev-stop", "--cwd", join(dir, "checkout"), "--json"], {
      cwd: new URL("..", import.meta.url).pathname,
      env: envFor(dir),
      encoding: "utf8",
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolvePromise({ code, stdout, stderr }));
  });
  assert.equal(output.code, 0, output.stderr);
  const report = JSON.parse(output.stdout);
  assert.equal(report.devServer.stopped, false);
  assert.match(report.devServer.reason, /no dev-server record/);
  assert.equal(report.runtime.stopped, false);
  assert.match(report.runtime.reason, /no runtime endpoint record/);
});
