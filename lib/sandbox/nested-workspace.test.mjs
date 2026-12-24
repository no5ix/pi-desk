// Nested-workspace integration proof for the per-session sandbox, and the runtime
// evidence for MCP capability-to-session binding.
//
// Topology under test (the shape the sibling-session tests do not cover):
//
//   Session A workspace
//   └── nested/
//       └── Session B workspace
//           └── test files
//
// Both directions must hold at once, and they are decided by DIFFERENT rules:
//   - A may read B (reads across workspaces are open by design) and may never
//     write it: B is a foreign root nested inside A's own subpath allowance, so
//     the foreign-workspace denial is emitted AFTER that allowance (last-match-wins).
//   - B must still write its own workspace even though its foreign root (A)
//     encloses it: an enclosing foreign root is denied BEFORE the own-root
//     allowance, so the allowance wins inside B and the rest of A stays denied.
//
// Everything here runs through the production lifecycle: the runtime-side
// SessionExecutorRegistry asks the trusted host child launcher (bin/child-launcher.mjs),
// which rebuilds the context host-side, writes the immutable profile, and spawns
// sandbox-exec. MCP stdio servers go through the real pi-web transport factory with
// the owning session's capability. No profile is hand-written and no capability is
// fabricated: the only inspection is a read-only check that the GENERATED profile
// carries the foreign-workspace denial.
//
// The OS-enforcement tests need a process that can apply a Seatbelt profile. Inside
// an already-sandboxed process macOS refuses nested sandbox-exec, so they skip with
// that reason; run them from an unsandboxed host terminal to enforce them.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

import { buildWorkerPlan, sandboxTaskChildSpawn } from "./launch.mjs";
import { SANDBOX_MODE_STRICT, canonicalPath, isPathInside } from "./core.mjs";
import { getSessionExecutorRegistry } from "./session-executor-registry.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../..");
const HOST = path.join(REPO, "bin/child-launcher.mjs");
const MCP_FIXTURE = path.join(REPO, "lib/__fixtures__/mcp-sandbox-server.mjs");
const DARWIN = process.platform === "darwin";

/** True when this process may apply a Seatbelt profile at all. */
function canApplySeatbeltProfile() {
  if (!DARWIN || !fs.existsSync("/usr/bin/sandbox-exec")) return false;
  const probe = spawnSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"], {
    encoding: "utf8", timeout: 10000,
  });
  return probe.status === 0;
}
const SEATBELT_APPLICABLE = canApplySeatbeltProfile();
const seatbeltSkip = SEATBELT_APPLICABLE
  ? false
  : "this process cannot apply a Seatbelt profile (already inside one on macOS); run from an unsandboxed host terminal";

function waitForSocket(socketPath, timeoutMs = 10000) {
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
      socket.setTimeout(300);
      socket.once("connect", () => finish(true));
      socket.once("error", () => finish(false));
      socket.once("timeout", () => finish(false));
    };
    attempt();
  });
}

/** Start the trusted host launcher for a fresh, disposable plan. */
function startHostLauncher(t, { project, agent, home, state, scratch }) {
  fs.mkdirSync("/tmp/pi", { recursive: true, mode: 0o700 });
  for (const dir of [project, agent, home, state, scratch, path.join(scratch, "tmp"),
    path.join(agent, "pi-web", "sandbox-broker"), path.join(scratch, "delegate-agent")]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const built = buildWorkerPlan({
    cwd: project,
    env: {
      ...process.env,
      HOME: home,
      PI_AGENT_HOME: home,
      PI_CODING_AGENT_DIR: agent,
      PI_DESK_SANDBOX: SANDBOX_MODE_STRICT,
      PI_DESK_SANDBOX_SCRATCH: scratch,
    },
    agentDir: agent,
    stateDir: state,
    baseArgs: [],
    baseStdio: ["ignore", "pipe", "pipe"],
  });
  assert.equal(built.ok, true, built.reason || "strict worker plan should be valid");
  const plan = built.plan;
  const daemon = spawn(process.execPath, [
    HOST, plan.childLaunchSocket, String(process.pid), JSON.stringify(plan.policy.projectRoots),
    plan.childProfileDir, plan.childProfilePath, plan.gitHookDir, plan.scratch,
  ], {
    cwd: REPO,
    env: { PATH: process.env.PATH, HOME: home, PI_DESK_SANDBOX_AGENT_DIR: agent },
    detached: true,
    stdio: ["ignore", "ignore", "ignore", "pipe"],
  });
  daemon.stdio[3].end(JSON.stringify({ token: plan.childLaunchToken }));
  daemon.unref();
  t.after(() => {
    try { daemon.kill("SIGTERM"); } catch {}
    fs.rmSync(plan.childProfileDir, { recursive: true, force: true });
    fs.rmSync(plan.gitHookDir, { recursive: true, force: true });
    fs.rmSync(scratch, { recursive: true, force: true });
  });
  return plan;
}

/** The registry's capability accessor reads the token from this env seam in tests. */
function withLauncherToken(plan, run) {
  const saved = process.env.PI_DESK_CHILD_LAUNCH_TOKEN;
  process.env.PI_DESK_CHILD_LAUNCH_TOKEN = plan.childLaunchToken;
  return Promise.resolve(run()).finally(() => {
    if (saved === undefined) delete process.env.PI_DESK_CHILD_LAUNCH_TOKEN;
    else process.env.PI_DESK_CHILD_LAUNCH_TOKEN = saved;
  });
}

/** Snapshot of a directory tree, for the host-side verification of denied writes. */
function snapshotTree(dir) {
  const out = new Map();
  const walk = (current, prefix) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(current, entry.name);
      const rel = prefix + entry.name;
      if (entry.isDirectory()) { out.set(rel + "/", "dir"); walk(full, rel + "/"); }
      else out.set(rel, fs.statSync(full).mode.toString(8) + ":" + fs.readFileSync(full).length);
    }
  };
  walk(dir, "");
  return out;
}

function readFileSnapshot(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
}

/**
 * The nested-topology fixture: one tree, two sessions, B nested inside A.
 * Everything is disposable and uniquely named.
 */
function makeNestedTopology(t) {
  const root = fs.mkdtempSync(path.join("/tmp/pi", "pi-desk-nested-"));
  const workspaceA = path.join(root, "session-a-workspace");
  const nestedDir = path.join(workspaceA, "nested");
  const workspaceB = path.join(nestedDir, "session-b-workspace");
  const extraB = path.join(root, "session-b-extra-root");
  const agent = path.join(root, "agent");
  const home = path.join(root, "home");
  const state = path.join(root, "state");
  const scratch = path.join(root, "scratch");
  for (const dir of [workspaceA, nestedDir, workspaceB, extraB, agent, home, state, scratch]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  fs.writeFileSync(path.join(workspaceA, "a-owned.txt"), "a-workspace-file");
  fs.writeFileSync(path.join(workspaceB, "b-secret.txt"), "b-workspace-file");
  fs.mkdirSync(path.join(workspaceB, "sub"), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(workspaceB, "sub", "b-nested.txt"), "b-subdirectory-file");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const canon = (p) => canonicalPath(fs.realpathSync(p));
  assert.ok(isPathInside(canon(workspaceA), canon(workspaceB)), "Session B's workspace is nested inside Session A's");
  return {
    root, workspaceA: canon(workspaceA), workspaceB: canon(workspaceB), extraB: canon(extraB),
    agent: canon(agent), home: canon(home), state: canon(state), scratch: canon(scratch),
  };
}

/** One MCP stdio connection for a session, through the production transport factory. */
async function makeMcpConnection(internals, { plan, capability, cwd, allowedRoots }) {
  const createTransport = createPiWebMcpTransportFactory(internals, {
    baseEnvironment: {
      PATH: process.env.PATH,
      PI_DESK_SANDBOX: SANDBOX_MODE_STRICT,
      PI_DESK_SANDBOX_SCRATCH: plan.scratch,
      PI_DESK_CHILD_LAUNCH_SOCKET: plan.childLaunchSocket,
    },
    platform: "darwin",
    sessionCapabilityProvider: async () => capability,
  });
  return new internals.McpServerConnection({
    entry: {
      name: "nested-proof",
      source: "test",
      config: {
        command: process.execPath,
        args: [MCP_FIXTURE],
        // The fixture's own allow-list deliberately includes BOTH sessions and an
        // unrelated directory: any denial below is Seatbelt's, not the app's.
        env: { MCP_TEST_ALLOWED_ROOTS: JSON.stringify(allowedRoots.map((p) => path.resolve(p))) },
      },
    },
    cwd,
    createTransport,
    credentials: new internals.McpOAuthCredentialStore(),
    onTools: () => {},
  });
}

const jiti = createJiti(import.meta.url);
const [{ loadPiSdkInternals }, { createPiWebMcpTransportFactory }] = await Promise.all([
  jiti.import("../pi-sdk-internals.ts"),
  jiti.import("../mcp-transport.ts"),
]);

// --------------------------------------------------------------------------------
// Registry-level ordering (runs anywhere): B registered first, A's launch carries B.
// --------------------------------------------------------------------------------

test("registering the nested session first makes it a foreign root of the outer session's executor", {
  skip: DARWIN ? false : "macOS Seatbelt is required",
}, async () => {
  const registry = getSessionExecutorRegistry();
  const workspaceA = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-desk-nested-reg-a-")));
  const workspaceB = fs.realpathSync(fs.mkdirSync(path.join(workspaceA, "nested", "b"), { recursive: true, mode: 0o700 }));
  const idB = "nested-reg-b-" + randomUUID().slice(0, 8);
  const idA = "nested-reg-a-" + randomUUID().slice(0, 8);
  try {
    // B is registered BEFORE any executor is launched, which is the ordering the
    // task requires: the outer session's immutable profile is built with B known.
    assert.ok(registry.registerSession(idB, { workspace: workspaceB, permissionSettings: {} }));
    assert.ok(registry.registerSession(idA, { workspace: workspaceA, permissionSettings: {} }));
    const foreignForA = registry.foreignRootsFor(idA);
    assert.ok(foreignForA.includes(workspaceB), "the nested session's workspace is a foreign root of the outer session");
    assert.ok(registry.foreignRootsFor(idB).includes(workspaceA), "and the enclosing workspace is a foreign root of the inner session");
    // No executor yet: the capability accessor fails closed, never hands out a token.
    assert.equal(registry.getSessionCapability(idA), null);
    assert.equal(registry.getSessionCapability(idB), null);
  } finally {
    registry.releaseAll();
    fs.rmSync(workspaceA, { recursive: true, force: true });
  }
});

// --------------------------------------------------------------------------------
// OS enforcement: reads allowed, writes denied, in both directions.
// --------------------------------------------------------------------------------

test("nested foreign workspace: reads allowed, writes denied, and each session keeps its own", {
  skip: seatbeltSkip,
}, async (t) => {
  const fixture = makeNestedTopology(t);
  const plan = startHostLauncher(t, { ...fixture, project: fixture.workspaceA });
  await waitForSocket(plan.childLaunchSocket);

  const idA = "nested-os-a-" + randomUUID().slice(0, 8);
  const idB = "nested-os-b-" + randomUUID().slice(0, 8);
  const registry = getSessionExecutorRegistry();

  await withLauncherToken(plan, async () => {
    // ---- Registration order: B first, then A, before A's executor is launched.
    registry.registerSession(idB, { workspace: fixture.workspaceB, permissionSettings: { writableRoots: [fixture.extraB] } });
    registry.registerSession(idA, { workspace: fixture.workspaceA, permissionSettings: {} });
    t.after(() => registry.releaseAll());

    // ---- Launch A's executor through the production lifecycle.
    await registry.ensureSession(idA);
    const capabilityA = registry.getSessionCapability(idA);
    assert.equal(typeof capabilityA, "string");
    assert.equal(capabilityA.length, 64, "the launcher hands the registry a 256-bit session capability");

    // ---- The GENERATED profile carries the foreign-workspace write denial,
    //      emitted after A's own subpath allowance (read-only inspection).
    const generated = fs.readdirSync(plan.childProfileDir)
      .filter((name) => name.startsWith("session-" + idA + "-") && name.endsWith(".sb"))
      .map((name) => path.join(plan.childProfileDir, name));
    assert.equal(generated.length, 1, "exactly one generated profile for this executor generation");
    const profile = fs.readFileSync(generated[0], "utf8");
    const allowA = profile.indexOf('(allow file-write* (subpath "' + fixture.workspaceA + '"))');
    const denyB = profile.indexOf('(deny file-write* (subpath "' + fixture.workspaceB + '"))');
    assert.ok(allowA >= 0, "the generated profile allows the owning session's workspace");
    assert.ok(denyB > allowA, "the foreign nested workspace is write-denied after that allowance (last-match-wins)");
    assert.ok(!profile.includes('(deny file-read* (subpath "' + fixture.workspaceB + '"))'),
      "cross-session reads are allowed by design");

    // ---- Session A through the real MCP transport, under A's capability.
    const internals = await loadPiSdkInternals();
    assert.equal(internals.ok, true, internals.reason);
    const connectionA = await makeMcpConnection(internals, {
      plan,
      capability: capabilityA,
      cwd: fixture.workspaceA,
      allowedRoots: [fixture.workspaceA, fixture.workspaceB, fixture.extraB],
    });
    try {
      await connectionA.getClient();
      const callA = async (args) => {
        const result = await connectionA.callTool("fs_op", args, {});
        return result.structuredContent ?? JSON.parse(result.content?.[0]?.text ?? "{}");
      };
      // Capability-to-session binding, observed from inside the child: the host
      // gives a session-scoped task the OWNING session's private temp dir as HOME.
      assert.deepEqual(await connectionA.callTool("env_get", { name: "HOME" }, {}),
        { value: registrySessionTempDir(idA) },
        "the MCP child runs under session A's own registered context");

      // Reads of the nested foreign workspace are allowed.
      const listForeign = await callA({ op: "read", path: path.join(fixture.workspaceB, "b-secret.txt") });
      assert.deepEqual(listForeign, { value: "b-workspace-file" }, "reading a file in the nested foreign workspace is allowed");
      const readSub = await callA({ op: "read", path: path.join(fixture.workspaceB, "sub", "b-nested.txt") });
      assert.deepEqual(readSub, { value: "b-subdirectory-file" });

      // Writes of every shape are denied by the OS.
      const before = snapshotTree(fixture.workspaceB);
      const foreignFile = path.join(fixture.workspaceB, "b-secret.txt");
      const foreignRenamed = path.join(fixture.workspaceB, "b-renamed.txt");
      const foreignCreated = path.join(fixture.workspaceB, "b-created.txt");
      const operations = [
        { op: "write", path: foreignCreated, content: "forbidden" },
        { op: "append", path: foreignFile, content: "-forbidden" },
        { op: "rename", path: foreignFile, destination: foreignRenamed },
        { op: "delete", path: foreignFile },
        { op: "write", path: path.join(fixture.workspaceB, "sub", "b-new.txt"), content: "forbidden" },
      ];
      for (const operation of operations) {
        const result = await callA(operation);
        assert.ok(["EPERM", "EACCES"].includes(result.error),
          "write into the nested foreign workspace must be refused by Seatbelt: " + JSON.stringify({ operation, result }));
      }
      // Independent host-side verification: nothing changed.
      assert.deepEqual(snapshotTree(fixture.workspaceB), before, "denied operations left Session B's tree untouched");
      assert.equal(readFileSnapshot(foreignFile), "b-workspace-file");
      assert.equal(fs.existsSync(foreignCreated), false);
      assert.equal(fs.existsSync(foreignRenamed), false);

      // A's own workspace stays writable through the same capability.
      const ownFile = path.join(fixture.workspaceA, "mcp-a-write.txt");
      assert.deepEqual(await callA({ op: "write", path: ownFile, content: "a-own" }), { ok: true });
      assert.equal(fs.readFileSync(ownFile, "utf8"), "a-own");
    } finally {
      await connectionA.close();
    }

    // ---- Session B keeps its own workspace, even though its foreign root (A) encloses it.
    await registry.ensureSession(idB);
    const capabilityB = registry.getSessionCapability(idB);
    assert.ok(capabilityB && capabilityB !== capabilityA, "each session has its own capability");
    const generatedB = fs.readdirSync(plan.childProfileDir)
      .filter((name) => name.startsWith("session-" + idB + "-") && name.endsWith(".sb"))
      .map((name) => path.join(plan.childProfileDir, name));
    assert.equal(generatedB.length, 1);
    const profileB = fs.readFileSync(generatedB[0], "utf8");
    const denyA = profileB.indexOf('(deny file-write* (subpath "' + fixture.workspaceA + '"))');
    const allowB = profileB.indexOf('(allow file-write* (subpath "' + fixture.workspaceB + '"))');
    assert.ok(denyA >= 0 && allowB > denyA,
      "the enclosing foreign workspace is denied BEFORE the inner session's own allowance, so B keeps its workspace");

    const connectionB = await makeMcpConnection(internals, {
      plan,
      capability: capabilityB,
      cwd: fixture.workspaceB,
      allowedRoots: [fixture.workspaceA, fixture.workspaceB, fixture.extraB],
    });
    try {
      await connectionB.getClient();
      const callB = async (args) => {
        const result = await connectionB.callTool("fs_op", args, {});
        return result.structuredContent ?? JSON.parse(result.content?.[0]?.text ?? "{}");
      };
      assert.deepEqual(await connectionB.callTool("env_get", { name: "HOME" }, {}),
        { value: registrySessionTempDir(idB) },
        "the MCP child runs under session B's own registered context");
      const ownB = path.join(fixture.workspaceB, "mcp-b-write.txt");
      assert.deepEqual(await callB({ op: "write", path: ownB, content: "b-own" }), { ok: true });
      assert.equal(fs.readFileSync(ownB, "utf8"), "b-own");
      assert.deepEqual(await callB({ op: "append", path: ownB, content: "-more" }), { ok: true });
      assert.equal(fs.readFileSync(ownB, "utf8"), "b-own-more");
      // Session B's authorized extra root stays writable.
      const extraFile = path.join(fixture.extraB, "mcp-b-extra.txt");
      assert.deepEqual(await callB({ op: "write", path: extraFile, content: "extra" }), { ok: true });
      // And B still cannot write the workspace that encloses it.
      const intoA = path.join(fixture.workspaceA, "mcp-b-into-a.txt");
      const foreignFromB = await callB({ op: "write", path: intoA, content: "forbidden" });
      assert.ok(["EPERM", "EACCES"].includes(foreignFromB.error), JSON.stringify(foreignFromB));
      assert.equal(fs.existsSync(intoA), false);
    } finally {
      await connectionB.close();
    }

    // ---- Stale capability: retiring A's executor and launching a new generation
    //      must leave the OLD capability unable to launch anything.
    const staleCapability = capabilityA;
    registry.releaseSession(idA);
    registry.registerSession(idA, { workspace: fixture.workspaceA, permissionSettings: {} });
    // The launcher retires the old generation when the lease closes; poll until the
    // new generation is accepted instead of sleeping a fixed amount.
    let capabilityA2 = null;
    for (let attempt = 0; attempt < 40 && !capabilityA2; attempt += 1) {
      try {
        await registry.ensureSession(idA);
        capabilityA2 = registry.getSessionCapability(idA);
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
    }
    assert.ok(capabilityA2, "the retired generation was replaced by a new executor");
    assert.ok(capabilityA2 && capabilityA2 !== staleCapability, "a new executor generation gets a new capability");
    const stale = await spawnSessionTask({
      plan, capability: staleCapability, cwd: fixture.workspaceA,
      script: "require('node:fs').writeFileSync(process.argv[1], 'stale');",
      args: [path.join(fixture.workspaceA, "stale-write.txt")],
    });
    assert.notEqual(stale.code, 0, "a stale capability must not launch a child");
    assert.match(stale.output, /unauthorized session execution capability/);
    assert.equal(fs.existsSync(path.join(fixture.workspaceA, "stale-write.txt")), false);
    const fresh = await spawnSessionTask({
      plan, capability: capabilityA2, cwd: fixture.workspaceA,
      script: "require('node:fs').writeFileSync(process.argv[1], 'fresh');",
      args: [path.join(fixture.workspaceA, "fresh-write.txt")],
    });
    assert.equal(fresh.code, 0, fresh.output);
    assert.equal(fs.readFileSync(path.join(fixture.workspaceA, "fresh-write.txt"), "utf8"), "fresh");

    // ---- Invalid capability fails closed; a missing one is refused before spawn.
    const forged = await spawnSessionTask({
      plan, capability: "deadbeef".repeat(8), cwd: fixture.workspaceA,
      script: "process.stdout.write('ran');", args: [],
    });
    assert.notEqual(forged.code, 0);
    assert.match(forged.output, /unauthorized session execution capability/);
    assert.equal(forged.output.includes("ran"), false, "an invalid capability never reaches a child");

    // The MCP transport itself refuses to start without an owning-session capability.
    const noProvider = createPiWebMcpTransportFactory(internals, {
      baseEnvironment: {
        PATH: process.env.PATH,
        PI_DESK_SANDBOX: SANDBOX_MODE_STRICT,
        PI_DESK_SANDBOX_SCRATCH: plan.scratch,
        PI_DESK_CHILD_LAUNCH_SOCKET: plan.childLaunchSocket,
      },
      platform: "darwin",
    });
    assert.throws(() => noProvider(
      { name: "no-capability", source: "test", config: { command: process.execPath, args: [MCP_FIXTURE] } },
      fixture.workspaceA, undefined,
    ), /requires the owning session sandbox capability/);
  });
});

/** The session's private temp dir, the marker that identifies which context ran. */
function registrySessionTempDir(sessionId) {
  return canonicalPath(path.join("/tmp/pi", "sessions", sessionId));
}

/** A task child through the production spawn path, under one session capability. */
function spawnSessionTask({ plan, capability, cwd, script, args }) {
  return new Promise((resolve, reject) => {
    const child = sandboxTaskChildSpawn(process.execPath, ["-e", script, ...args], {
      cwd,
      env: {
        PATH: process.env.PATH,
        PI_DESK_SANDBOX: SANDBOX_MODE_STRICT,
        PI_DESK_CHILD_LAUNCH_SOCKET: plan.childLaunchSocket,
      },
      sessionCapability: capability,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk) => { output += chunk.toString("utf8"); });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, output }));
  });
}