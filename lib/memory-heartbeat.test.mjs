import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { createRequire } from "node:module";
import { createJiti } from "jiti";

const require = createRequire(import.meta.url);
const { agentDirFromEnv, memoryHeartbeatPath, readMemoryHeartbeat, runtimeStateDir } = require("../bin/memory-heartbeat.js");
const { runtimePaths } = await createJiti(import.meta.url).import("./runtime-endpoint.ts");
const serverMemory = await createJiti(import.meta.url).import("./server-memory.ts");

// A process that dies of a heap OOM takes its numbers with it, and the debug route is
// answered by the process that died: in the morning there is no heap to inspect. The
// whole value of the crash line the launcher prints is that it reads the *last* sample
// off disk, so that is what is pinned here:
//  - the launcher and the sampler agree on the path, and the path is the runtime's own
//    state directory (the folder that already holds the endpoint records), not a folder
//    the meter invented, so one `ls` finds both;
//  - the payload names which of the two processes it describes and holds no paths;
//  - a file that is missing, empty, half-written, or unreadable answers `null` — the
//    reporter runs at the moment a child crashed, and a throw there hides the crash.

test("the heartbeat file lives where the runtime's endpoint records live", () => {
  const env = { PI_CODING_AGENT_DIR: join(tmpdir(), "pi-heartbeat-agent") };
  const dir = runtimeStateDir(env);
  assert.equal(dir, join(env.PI_CODING_AGENT_DIR, "pi-desk", "runtime"), "the runtime's own state folder");
  assert.equal(memoryHeartbeatPath(30141, env), join(dir, "web-memory-30141.json"), "keyed by port: several checkouts run side by side");

  // The mirroring is the part that rots. lib/runtime-endpoint.ts owns the precedence
  // (PI_RUNTIME_STATE_DIR, then PI_CODING_AGENT_DIR with `~` expanded), and a meter
  // that invents its own folder is a crash report nobody reads.
  const override = { PI_RUNTIME_STATE_DIR: join(tmpdir(), "pi-heartbeat-state") };
  assert.equal(runtimeStateDir(override), override.PI_RUNTIME_STATE_DIR, "PI_RUNTIME_STATE_DIR wins");
  assert.ok(memoryHeartbeatPath(30141, override).startsWith(override.PI_RUNTIME_STATE_DIR), "the file follows it");
  assert.equal(agentDirFromEnv({ PI_CODING_AGENT_DIR: "~/agent" }).includes("~"), false, "`~` expands");

  // The socket the runtime binds is in the same directory: the two records are found
  // together by whoever is debugging, and cannot drift apart.
  const paths = runtimePaths(env);
  const socket = typeof paths.socketPath === "string" ? paths.socketPath : typeof paths.socket === "string" ? paths.socket : null;
  if (socket) assert.equal(dirname(socket), dir, "one folder for the runtime's records");
});

test("a crash report survives a missing, empty, half-written or unnamed heartbeat file", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-heartbeat-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  assert.equal(readMemoryHeartbeat(join(dir, "nope.json")), null, "no file is the normal case (a server started bare writes nothing), not a crash in the reporter");
  const empty = join(dir, "empty.json");
  await writeFile(empty, "");
  assert.equal(readMemoryHeartbeat(empty), null, "empty file");
  const half = join(dir, "half.json");
  await writeFile(half, '{"rss":123,');
  assert.equal(readMemoryHeartbeat(half), null, "an interrupted write must not take the crash report down with it");
  const good = join(dir, "good.json");
  await writeFile(good, JSON.stringify({ role: "web", rss: 123 }));
  assert.equal(readMemoryHeartbeat(good).rss, 123, "a real sample is returned as written");
  assert.equal(readMemoryHeartbeat(undefined), null, "a launcher that names no path says nothing, and does not throw");
});

test("the sampler writes the file when its launcher names a path, and the payload is small, path-free and names its process", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-heartbeat-"));
  t.after(() => {
    serverMemory.setMemoryHeartbeatPath(null);
    return rm(dir, { recursive: true, force: true });
  });
  const path = join(dir, "web-memory-30143.json");

  // No path set (a server started with a bare `next dev`): the sampler writes nothing.
  serverMemory.setMemoryHeartbeatPath(null);
  serverMemory.sampleServerMemory();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(readMemoryHeartbeat(path), null, "no path, no file");

  serverMemory.setMemoryHeartbeatPath(path);
  const report = serverMemory.sampleServerMemory();
  await new Promise((resolve) => setTimeout(resolve, 60));
  const written = readMemoryHeartbeat(path);
  assert.ok(written, "the sample landed");
  assert.equal(written.role, "web", "the report says which of the two processes it is about (the runtime is the other one)");
  assert.ok(written.rss >= report.rss - 1024 * 1024, "the number in the file is the number in the report");
  assert.ok(written.heapLimit > 0, "the ceiling is in the line, or a report of 3.8 GB has no scale");
  assert.ok("runtime" in written && "pressureRatio" in written && "peaks" in written && "trend" in written,
    "the runtime's side, the heap ratio, the peak and the slope — the four numbers a morning report needs");

  const payload = JSON.stringify(serverMemory.memoryHeartbeatPayload(report));
  assert.ok(payload.length < 2048, `one small line (${payload.length} bytes), rewritten on the sampler's beat`);
  assert.ok(!payload.includes(process.cwd()), "no absolute paths: the file sits in a shared state directory");
  assert.ok(!/[A-Za-z0-9._-]+\.(jsonl|json|log)/.test(payload), "no session files, no log paths — no names, no content");

  // The newest sample wins, and the file is rewritten on the beat.
  serverMemory.sampleServerMemory();
  await new Promise((resolve) => setTimeout(resolve, 60));
  const second = JSON.parse(await readFile(path, "utf8"));
  assert.ok(second.at >= written.at, "monotonic beats");
});

test("every launcher restarts a crashed web server and names its heartbeat file to the child", async () => {
  for (const file of ["scripts/dev-server.mjs", "scripts/web-dev.mjs", "scripts/start-server.mjs", "scripts/lan-server.mjs"]) {
    const source = await readFile(join(process.cwd(), file), "utf8");
    assert.match(source, /crashRestart:\s*startNext/, `${file}: a crashed web server is restarted — the sessions, running generations, MCP children and background tasks live in the detached Pi SDK runtime, which a web restart leaves running`);
    assert.match(source, /readHeartbeat:/, `${file}: the crash report prints the child's last memory sample`);
    assert.match(source, /PI_WEB_MEMORY_HEARTBEAT/, `${file}: the child is told where to write that sample`);
  }
});
