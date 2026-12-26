import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { launcherImportClosure } from "./lib/launcher-import-closure.mjs";

const require = createRequire(import.meta.url);
const { isVerboseLogging } = require("../bin/pi-web-options.js");
const { attachReadyHandoff } = require("../lib/browser-open.cjs");

test("Next's native request logging is opt-in and excludes query values", async () => {
  const previous = process.env.PI_WEB_VERBOSE;
  try {
    for (const value of [undefined, "0", "false", "1", "TRUE", " on "]) {
      if (value === undefined) delete process.env.PI_WEB_VERBOSE;
      else process.env.PI_WEB_VERBOSE = value;
      const { default: config } = await import(`../next.config.ts?logging-test=${encodeURIComponent(String(value))}`);
      const verbose = isVerboseLogging();
      const incoming = config.logging.incomingRequests;
      if (!verbose) assert.equal(incoming, false);
      else {
        assert.equal(incoming.ignore.some(pattern => pattern.test("/api/models")), false);
        for (const url of ["/api/files/private?type=read", "/api/web-auth?password=secret", "/?token=secret"]) {
          assert.equal(incoming.ignore.some(pattern => pattern.test(url)), true);
        }
      }
      assert.equal(config.logging.browserToTerminal, "warn");
      assert.equal(config.logging.serverFunctions, false);
      assert.equal(config.logging.fetches, undefined);
    }
  } finally {
    if (previous === undefined) delete process.env.PI_WEB_VERBOSE;
    else process.env.PI_WEB_VERBOSE = previous;
  }
});

test("the existing handoff immediately preserves unknown, multiline and partial output", () => {
  const stdout = new PassThrough();
  let output = "";
  attachReadyHandoff(stdout, { port: "0", wantOpen: false, forward: text => { output += text; } });
  const chunks = ["Warning: diagnostic example\n", " GET /example 200 in 1ms\n    at example.js:1:1\n", "partial warning without a newline"];
  for (const chunk of chunks) {
    const before = output;
    stdout.write(chunk);
    assert.equal(output, before + chunk);
  }
  stdout.end();
});

// Real npm/production launchers and handoff, with a deterministic Next stand-in.
// This verifies wiring, not a real Next server or real file/tool response paths.
test("launchers propagate verbosity and retain startup, diagnostics and unknown stdout", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-web-logging-"));
  try {
    for (const directory of ["bin", "lib", "scripts", ".next", "node_modules/next/dist/bin"]) await mkdir(path.join(dir, directory), { recursive: true });
    // web-dev.mjs imports the runtime supervisor at module scope, so the fixture
    // must carry it and its sandbox/install-stamp closure, as server-port-launch does.
for (const file of await launcherImportClosure(new URL("../", import.meta.url), ["bin/pi-web-options.js", "bin/pi-web-node-args.js", "bin/process-lifecycle.js", "bin/pi-web.js", "bin/rotate-preview-secrets.js", "bin/node-version.js", "bin/network-exposure-warning.js", "bin/keep-alive.js", "bin/server-flags.js", "bin/worktree-port.js", "bin/next-launch.js", "bin/runtime.mjs", "bin/runtime-log.js", "bin/server-log.js", "lib/browser-open.cjs", "lib/sandbox/launch.mjs", "lib/sandbox/core.mjs", "lib/sandbox/seatbelt.mjs", "lib/sandbox/child-launch-client.mjs", "lib/sandbox/session-executor-registry.mjs", "lib/sandbox/session-protocol.mjs", "lib/runtime-install-stamp.mjs", "lib/runtime-memory-settings.mjs", "scripts/web-dev.mjs", "next.config.ts"])) {
      await cp(new URL(`../${file}`, import.meta.url), path.join(dir, file));
    }
    await writeFile(path.join(dir, "package.json"), JSON.stringify({ scripts: { web: "node scripts/web-dev.mjs" } }));
    await writeFile(path.join(dir, "node_modules/next/package.json"), JSON.stringify({ name: "next", version: "0.0.0" }));
    await writeFile(path.join(dir, "node_modules/next/dist/bin/next.js"), `
      (async () => {
        const { default: config } = await import(require("node:url").pathToFileURL(require("node:path").join(process.cwd(), "next.config.ts")));
        const incoming = config.logging.incomingRequests;
        console.log("✓ Ready in 1s");
        if (incoming && !incoming.ignore.some(pattern => pattern.test("/api/models"))) console.log(" GET /api/models 200 in 1ms");
        if (incoming && !incoming.ignore.some(pattern => pattern.test("/?token=fixture-secret"))) console.log(" GET /?token=fixture-secret 200 in 1ms");
        console.log("Warning: diagnostic example\\n GET /example 200 in 1ms\\n    at example.js:1:1");
        process.stdout.write("partial warning without a newline");
        console.warn("fixture warning"); console.error("fixture error");
        process.exitCode = 7;
      })().catch(error => { console.error(error); process.exitCode = 1; });
    `);
    for (const mode of ["quiet", "flag", "short", "env", "positional", "production-quiet", "production-verbose"]) {
      const verbose = !["quiet", "production-quiet", "positional"].includes(mode);
      const production = mode.startsWith("production");
      const flags = mode === "positional"
        // `npm run web -p 0` reaches the launcher as the bare number `0`: npm keeps its own
        // `--port`/`-p` flag. The launcher must read the port and not call it a stray argument.
        ? ["--no-open", "0"]
        : ["--no-open", "-p", "0", ...(["flag", "production-verbose"].includes(mode) ? ["--verbose"] : mode === "short" ? ["-v"] : [])];
      const command = production ? process.execPath : process.platform === "win32" ? "npm.cmd" : "npm";
      const args = production ? ["bin/pi-web.js", ...flags] : ["run", "web", "--", ...flags];
      const result = spawnSync(command, args, {
        cwd: dir, encoding: "utf8", timeout: 15000,
        env: { ...process.env, PI_WEB_VERBOSE: mode === "env" ? "true" : "0", PI_WEB_HOSTNAME: "127.0.0.1", PI_WEB_NO_OPEN: "1" },
        shell: !production && process.platform === "win32",
      });
      assert.equal(result.status, 7, result.stderr);
      assert.match(result.stdout, /Ready in 1s/);
      // The launcher prints the address it is serving. `-p 0` asks for an ephemeral port, so
      // the dev launcher resolves it to a real number before the handoff (bin/worktree-port.js).
      assert.match(result.stdout, /pi-web: http:\/\/127\.0\.0\.1:\d+/);
      assert.equal(result.stdout.includes("GET /api/models"), verbose);
      assert.match(result.stdout, /Warning: diagnostic example\n GET \/example 200 in 1ms\n    at example.js:1:1/);
      assert.match(result.stdout, /partial warning without a newline/);
      assert.match(result.stderr, /fixture warning/);
      assert.match(result.stderr, /fixture error/);
      assert.match(result.stderr, /exited unexpectedly \(code 7\)/);
      assert.doesNotMatch(result.stdout + result.stderr, /fixture-secret/);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
