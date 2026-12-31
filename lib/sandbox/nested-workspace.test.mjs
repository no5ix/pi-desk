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

import { initializeSessionSandbox, sandboxTaskChildSpawn } from "./launch.mjs";
import { SANDBOX_MODE_STRICT, canonicalPath, isPathInside } from "./core.mjs";
import { getSessionExecutorRegistry } from "./session-executor-registry.mjs";
import { withTrustedSessionSpawnScope } from "./session-spawn-context.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../..");
const HOST = path.join(REPO, "bin/child-launcher.mjs");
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
  // The runtime worker plan is gone with the runtime sandbox; the per-session
  // launcher is initialized from the agent dir's (default-strict) permissions.
  const built = initializeSessionSandbox({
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
  });
  assert.equal(built.ok, true, built.reason || "strict session plan should be valid");
  assert.ok(built.plan, "strict mode must produce a launcher plan");
  const plan = {
    ...built.plan,
    childLaunchSocket: built.plan.socketPath,
    childLaunchToken: built.plan.token,
    childProfileDir: built.plan.profileDir,
    childProfilePath: built.plan.profilePath,
  };
  // The launcher reads its token from a file on fd 3, as bin/runtime.mjs does:
  // a pipe write races the child's synchronous read at startup.
  const bootstrapPath = path.join(plan.childProfileDir, "launcher-bootstrap.json");
  fs.writeFileSync(bootstrapPath, JSON.stringify({ token: plan.childLaunchToken }), { mode: 0o600, flag: "wx" });
  const bootstrapFd = fs.openSync(bootstrapPath, "r");
  fs.unlinkSync(bootstrapPath);
  const daemon = spawn(process.execPath, [
    HOST, plan.childLaunchSocket, String(process.pid),
    plan.childProfileDir, plan.childProfilePath, plan.gitHookDir, plan.scratch,
  ], {
    cwd: REPO,
    env: { PATH: process.env.PATH, HOME: home, PI_DESK_SANDBOX_AGENT_DIR: agent },
    detached: true,
    stdio: ["ignore", "ignore", "ignore", bootstrapFd],
  });
  fs.closeSync(bootstrapFd);
  daemon.unref();
  // The registry reads the launcher coordinates from process.env at launch.
  const previousSocket = process.env.PI_DESK_CHILD_LAUNCH_SOCKET;
  process.env.PI_DESK_CHILD_LAUNCH_SOCKET = plan.childLaunchSocket;
  t.after(() => {
    if (previousSocket === undefined) delete process.env.PI_DESK_CHILD_LAUNCH_SOCKET;
    else process.env.PI_DESK_CHILD_LAUNCH_SOCKET = previousSocket;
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

    // ---- Session A's task children, under A's capability. (MCP servers run
    //      unsandboxed on the runtime now, so the binding is proven on task
    //      children, the only session-scoped spawns left.)
    {
      // Reads of the nested foreign workspace are allowed.
      assert.deepEqual(await fsOp(plan, idA, fixture.workspaceA, "read", path.join(fixture.workspaceB, "b-secret.txt")),
        { value: "b-workspace-file" }, "reading a file in the nested foreign workspace is allowed");
      assert.deepEqual(await fsOp(plan, idA, fixture.workspaceA, "read", path.join(fixture.workspaceB, "sub", "b-nested.txt")),
        { value: "b-subdirectory-file" });

      // Writes of every shape are denied by the OS.
      const before = snapshotTree(fixture.workspaceB);
      const foreignFile = path.join(fixture.workspaceB, "b-secret.txt");
      const foreignRenamed = path.join(fixture.workspaceB, "b-renamed.txt");
      const foreignCreated = path.join(fixture.workspaceB, "b-created.txt");
      const operations = [
        ["write", foreignCreated, { content: "forbidden" }],
        ["append", foreignFile, { content: "-forbidden" }],
        ["rename", foreignFile, { destination: foreignRenamed }],
        ["delete", foreignFile, {}],
        ["write", path.join(fixture.workspaceB, "sub", "b-new.txt"), { content: "forbidden" }],
      ];
      for (const [op, filePath, extra] of operations) {
        const result = await fsOp(plan, idA, fixture.workspaceA, op, filePath, extra);
        assert.ok(["EPERM", "EACCES"].includes(result.error),
          "write into the nested foreign workspace must be refused by Seatbelt: " + JSON.stringify({ op, filePath, result }));
      }
      // Independent host-side verification: nothing changed.
      assert.deepEqual(snapshotTree(fixture.workspaceB), before, "denied operations left Session B's tree untouched");
      assert.equal(readFileSnapshot(foreignFile), "b-workspace-file");
      assert.equal(fs.existsSync(foreignCreated), false);
      assert.equal(fs.existsSync(foreignRenamed), false);

      // A's own workspace stays writable through the same capability.
      const ownFile = path.join(fixture.workspaceA, "a-write.txt");
      assert.deepEqual(await fsOp(plan, idA, fixture.workspaceA, "write", ownFile, { content: "a-own" }), { ok: true });
      assert.equal(fs.readFileSync(ownFile, "utf8"), "a-own");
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

    {
      const ownB = path.join(fixture.workspaceB, "b-write.txt");
      assert.deepEqual(await fsOp(plan, idB, fixture.workspaceB, "write", ownB, { content: "b-own" }), { ok: true });
      assert.equal(fs.readFileSync(ownB, "utf8"), "b-own");
      assert.deepEqual(await fsOp(plan, idB, fixture.workspaceB, "append", ownB, { content: "-more" }), { ok: true });
      assert.equal(fs.readFileSync(ownB, "utf8"), "b-own-more");
      // Session B's authorized extra root stays writable.
      const extraFile = path.join(fixture.extraB, "b-extra.txt");
      assert.deepEqual(await fsOp(plan, idB, fixture.workspaceB, "write", extraFile, { content: "extra" }), { ok: true });
      // And B still cannot write the workspace that encloses it.
      const intoA = path.join(fixture.workspaceA, "b-into-a.txt");
      const foreignFromB = await fsOp(plan, idB, fixture.workspaceB, "write", intoA, { content: "forbidden" });
      assert.ok(["EPERM", "EACCES"].includes(foreignFromB.error), JSON.stringify(foreignFromB));
      assert.equal(fs.existsSync(intoA), false);
    }

    // ---- Stale capability: retiring A's executor and launching a new generation.
    //      Design change (session-spawn-context.ts withTrustedSessionSpawnScope and
    //      launch.mjs:425-437): the invoking session identity comes from the
    //      AsyncLocalStorage scope, never from an option, and the caller-supplied
    //      `sessionCapability` is deleted by the guard - it is a bearer, not an identity.
    //      The scope chooses the executor and the registry's live capability for that
    //      session is what the launcher applies: a released generation is refused, and a
    //      retired-then-ensured session spawns on the CURRENT executor.
    const staleCapability = capabilityA;
    registry.releaseSession(idA);
    // A released executor is refused outright, with no bearer involved (launch.mjs:481).
    await assert.rejects(
      () => spawnSessionTask({
        plan, sessionId: idA, cwd: fixture.workspaceA,
        script: "process.stdout.write('released-ran');", args: [],
      }),
      /the invoking session's sandbox executor was released; refusing/,
    );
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

    // The OLD capability cannot be reused: as a bearer it is checked against the scoped
    // session's live capability and no longer matches it (launch.mjs:476-478), so the
    // spawn is refused before the launcher is ever asked to apply any profile.
    const staleFile = path.join(fixture.workspaceA, "stale-write.txt");
    await assert.rejects(
      () => spawnSessionTask({
        plan, sessionId: idA, capability: staleCapability, cwd: fixture.workspaceA,
        script: "require('node:fs').writeFileSync(process.argv[1], 'stale');",
        args: [staleFile],
      }),
      /background task capability does not belong to its trusted invoking session/,
    );
    assert.equal(fs.existsSync(staleFile), false, "the retired capability never launches a child");

    // A retired-then-ensured session spawns with the FRESH capability: the write lands
    // inside A's own workspace, which only the fresh profile allows - the retired
    // executor is gone, so the accepted spawn proves the current capability was used.
    const freshFile = path.join(fixture.workspaceA, "fresh-write.txt");
    const fresh = await spawnSessionTask({
      plan, sessionId: idA, capability: capabilityA2, cwd: fixture.workspaceA,
      script: "require('node:fs').writeFileSync(process.argv[1], 'fresh');",
      args: [freshFile],
    });
    assert.equal(fresh.code, 0, fresh.output);
    assert.equal(fs.readFileSync(freshFile, "utf8"), "fresh");
    // The scope alone is enough: with no bearer at all the same fresh profile applies.
    const scopedFile = path.join(fixture.workspaceA, "scoped-write.txt");
    const scoped = await spawnSessionTask({
      plan, sessionId: idA, cwd: fixture.workspaceA,
      script: "require('node:fs').writeFileSync(process.argv[1], 'scoped');",
      args: [scopedFile],
    });
    assert.equal(scoped.code, 0, scoped.output);
    assert.equal(fs.readFileSync(scopedFile, "utf8"), "scoped");

    // ---- A forged capability never selects an executor. Scoped to a session with no
    //      registered policy, the strict runtime refuses before the bearer is consulted
    //      (launch.mjs:486-488); scoped to an explicitly unrestricted session, offering any
    //      executor capability is itself the refusal (launch.mjs:483-485).
    const forgedCapability = "deadbeef".repeat(8);
    await assert.rejects(
      () => spawnSessionTask({
        plan, sessionId: "nested-os-unregistered-" + randomUUID().slice(0, 8),
        capability: forgedCapability, cwd: fixture.workspaceA,
        script: "process.stdout.write('ran');", args: [],
      }),
      /the invoking session has no registered sandbox policy; refusing/,
    );
    const offSession = "nested-os-off-" + randomUUID().slice(0, 8);
    registry.registerUnrestrictedSession(offSession);
    const forgedFile = path.join(fixture.workspaceA, "forged-write.txt");
    await assert.rejects(
      () => spawnSessionTask({
        plan, sessionId: offSession, capability: forgedCapability, cwd: fixture.workspaceA,
        script: "require('node:fs').writeFileSync(process.argv[1], 'forged');",
        args: [forgedFile],
      }),
      /an unrestricted session cannot use a sandbox executor capability/,
    );
    assert.equal(fs.existsSync(forgedFile), false, "a forged capability never reaches a child");

    // MCP servers run unsandboxed on the runtime now (no capability gate);
    // the fail-closed proof above is on task children, the session-scoped spawn.
  });
});


/** One fs operation inside a session's Seatbelt profile, reporting {value}/{ok}/{error}. */
async function fsOp(plan, sessionId, cwd, op, filePath, { destination, content } = {}) {
  const script = "const fs=require('node:fs'); const [op,p,dest,content]=process.argv.slice(1); try { if(op==='read') console.log(JSON.stringify({value:fs.readFileSync(p,'utf8')})); else if(op==='write') {fs.writeFileSync(p,content); console.log(JSON.stringify({ok:true}));} else if(op==='append') {fs.appendFileSync(p,content); console.log(JSON.stringify({ok:true}));} else if(op==='rename') {fs.renameSync(p,dest); console.log(JSON.stringify({ok:true}));} else if(op==='delete') {fs.unlinkSync(p); console.log(JSON.stringify({ok:true}));} } catch(e) { console.log(JSON.stringify({error:e.code})); process.exitCode=1; }";
  const { output } = await spawnSessionTask({ plan, sessionId, cwd, script, args: [op, filePath, destination ?? "", content ?? ""] });
  const line = output.trim().split("\n").at(-1);
  return JSON.parse(line);
}

/**
 * A task child through the production spawn path, scoped to the invoking session.
 *
 * Design change (lib/sandbox/session-spawn-context.ts, launch.mjs:425-437): the invoking
 * session identity comes ONLY from the AsyncLocalStorage scope a trusted tool boundary
 * establishes, and sandboxTaskChildSpawn is ASYNC. The caller-supplied `sessionCapability`
 * option is deleted by the guard and is not an identity: the scope picks the executor, and
 * the registry's live capability for that session is the bearer. So every spawn runs inside
 * `withTrustedSessionSpawnScope(sessionId, ...)` and the child is awaited before its
 * streams are wired. The `capability` argument here exists only for the probes that hand
 * the guard a bearer it must refuse; ordinary spawns omit it and use the current capability.
 */
async function spawnSessionTask({ plan, sessionId, cwd, script, args, capability }) {
  const child = await withTrustedSessionSpawnScope(sessionId, () =>
    sandboxTaskChildSpawn(process.execPath, ["-e", script, ...args], {
      cwd,
      env: {
        PATH: process.env.PATH,
        PI_DESK_SANDBOX: SANDBOX_MODE_STRICT,
        PI_DESK_CHILD_LAUNCH_SOCKET: plan.childLaunchSocket,
      },
      ...(capability ? { sessionCapability: capability } : {}),
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
  return new Promise((resolve, reject) => {
    let output = "";
    child.stdout?.on("data", (chunk) => { output += chunk.toString("utf8"); });
    child.stderr?.on("data", (chunk) => { output += chunk.toString("utf8"); });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, output }));
  });
}