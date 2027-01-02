// A gateway-owned launcher tree in three real processes, shaped exactly like production:
//
//   launcher  (mirrors scripts/dev-server.mjs: `spawnOwnedChildProcess` +
//              `wireChildProcessLifecycle(..., { killSignal: "SIGKILL" })` +
//              `startParentDeathWatch({ onDeath: ... politeStages: ["SIGKILL"] })`)
//     └─ stub-next   (mirrors `next dev`: leads a process group that holds the
//                     server and its loader pool; a graceful SIGTERM/SIGINT
//                     means an 8s cleanup - a running page compile)
//         └─ stub-loader (mirrors a Turbopack loader subprocess: it logs every
//                     polite signal it takes, so a loader-pool teardown storm
//                     is visible as LOADER_SIGTERM / LOADER_SIGINT lines, and
//                     silence means the tree was killed as a group)
//
// The report this measures: `npm run dev:lan` on the default port stopped the
// gateway's Next.js while a page compile was running. The polite ladder reached
// the dev server mid-compile, its loader-pool teardown SIGINT-ed the workers
// ("Node.js subprocess crashed while evaluating loaders ... exited with signal:
// 2 (SIGINT) ... reading packet length"), and the launcher's own
// `process.exit()` hung on the parent-death watch's never-completing
// `fs.read(0)`, so the gateway waited its full 10s SIGKILL ladder and
// `stopOwnedHostGateway` - which runs before the LAN server binds 30141 -
// stalled with it.
//
// Every line below is what the real processes print; the tests read this
// stream. There is no fake clock here.

/** The loader: logs any polite signal, never exits on its own. */
export function stubLoaderCode() {
  return [
    'process.on("SIGTERM", () => console.log("LOADER_SIGTERM"));',
    'process.on("SIGINT", () => console.log("LOADER_SIGINT"));',
    'setTimeout(() => process.exit(0), 300_000);',
  ].join("\n");
}

/** The dev server: owns a loader child, dies slowly to SIGTERM, reports every signal. */
export function stubNextCode() {
  return [
    'const { spawn } = require("node:child_process");',
    'const loader = spawn(process.execPath, ["-e", ' + JSON.stringify(stubLoaderCode()) + ', "stub-loader"], { stdio: "inherit" });',
    'const http = require("node:http");',
    'const server = http.createServer((request, response) => response.end("stub-next"));',
    'server.listen(Number(process.env.STUB_PORT), "127.0.0.1", () => console.log("STUB_NEXT_READY " + String(process.env.STUB_PORT) + " loader=" + String(loader.pid)));',
    // A graceful stop takes 8s: the loader pool is torn down and the workers
    // see it. A group SIGKILL never runs this - the point of the fix.
    'process.on("SIGTERM", () => { console.log("STUB_NEXT_SIGTERM"); setTimeout(() => process.exit(0), 8_000); });',
    'process.on("SIGINT", () => { console.log("STUB_NEXT_SIGINT"); process.exit(130); });',
    'setTimeout(() => process.exit(0), 300_000);',
  ].join("\n");
}

/**
 * The launcher, shaped like `scripts/dev-server.mjs`'s gateway-owned half: the
 * same modules from `bin/`, the same calls, the same signal relay.
 * `repoRoot` pins the absolute paths to this checkout's `bin/`.
 */
export function prodShapedLauncher(repoRoot) {
  return [
    'import { createRequire } from "node:module";',
    'const require = createRequire("file:///");',
    'const { wireChildProcessLifecycle, spawnOwnedChildProcess, shutdownChild } = require(' + JSON.stringify(repoRoot + "/bin/process-lifecycle.js") + ');',
    'const { startParentDeathWatch } = require(' + JSON.stringify(repoRoot + "/bin/parent-death-watch.js") + ');',
    'const idx = process.argv.indexOf("--port");',
    'const port = idx >= 0 ? Number(process.argv[idx + 1]) : Number(process.env.STUB_PORT || 0);',
    'const child = spawnOwnedChildProcess(process.execPath, ["-e", ' + JSON.stringify(stubNextCode()) + ', "stub-server"], { stdio: "inherit", env: { ...process.env, STUB_PORT: String(port) } });',
    'console.log("PIDS " + JSON.stringify({ launcher: process.pid, server: child.pid }));',
    'const lifecycle = wireChildProcessLifecycle(child, process, undefined, (m) => console.log("LIFECYCLE " + m), { killSignal: "SIGKILL" });',
    'startParentDeathWatch({',
    '  onDeath: () => {',
    '    console.log("PARENT_DEATH_SEEN");',
    '    try { process.kill(-process.pid, "SIGTERM"); } catch { /* not a group leader */ }',
    '    void shutdownChild(lifecycle.getChild(), 10_000, { firstSignal: "SIGKILL", politeStages: ["SIGKILL"] }).then(() => process.exit(0));',
    '  },',
    '});',
  ].join("\n");
}
