#!/usr/bin/env node
/**
 * Verifies that Code mode works in the *packaged* server that `npm run
 * desktop:prepare` stages, using the Node runtime bundled with it.
 *
 * Code mode's QuickJS sandbox loads `quickjs-wasi` through runtime
 * `import.meta.resolve`, which Next's file tracer cannot follow, so a packaged
 * install can lose the wasm file while every source-tree test still passes
 * (see the quickjs-wasi copy in prepare-desktop.mjs). The checks run against
 * the staged tree with the bundled Node: the codemode extension's lazy `execute`
 * half is imported, and `quickjs-wasi` is resolved from the staged
 * `pi-codemode` directory with its wasm file checked on disk — the paths a
 * session reaches at run time, which Next's file tracer can lose. Any
 * "Cannot find module" fails the run.
 *
 * It also imports pi-ai's Amazon Bedrock implementation from the staged tree
 * with the bundled Node. pi-ai reaches it through a variable specifier, so the
 * file tracer drops `@aws-sdk/client-bedrock-runtime` and a packaged
 * amazon-bedrock session would die with ERR_MODULE_NOT_FOUND at the first
 * stream (see stageResolvedClosure in prepare-desktop.mjs).
 *
 * When the payload carries its own `bin/runtime.mjs`, the app-level check runs
 * as well: it starts the staged server the way the desktop shell does, creates a
 * session and reads the sandbox verdict from `GET /api/mcp`. That check does not
 * run on this payload, because ADR 0008 moved sessions into the Pi SDK runtime
 * daemon and the desktop shell starts that daemon outside the staged tree.
 *
 * Not covered: jiti (user-extension loading). Its lib/jiti.cjs is only reached
 * on the lazy transform path, which a session start without a real extension
 * does not exercise.
 *
 *   npm run desktop:prepare && node scripts/verify-packaged-codemode.mjs
 *
 * Runs against a throwaway HOME / PI_CODING_AGENT_DIR, never the user's data.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
const resourcesDir = join(rootDir, "src-tauri", "resources");
const serverDir = join(resourcesDir, "server");

const NODE_CANDIDATES = [
  join(resourcesDir, "Pi Agent Server.app", "Contents", "MacOS", "node"),
  join(resourcesDir, "node", "node"),
  join(resourcesDir, "node", "node.exe"),
];

const STARTUP_TIMEOUT_MS = 60_000;
const REQUEST_TIMEOUT_MS = 60_000;

function fail(message) {
  console.error(`verify-packaged-codemode: ${message}`);
  process.exitCode = 1;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

/** The first object under `key` anywhere in a JSON value, depth first. */
export function findKey(value, key) {
  if (!value || typeof value !== "object") return undefined;
  if (Object.hasOwn(value, key)) return value[key];
  for (const child of Object.values(value)) {
    const found = findKey(child, key);
    if (found !== undefined) return found;
  }
  return undefined;
}

async function waitForServer(baseUrl, child) {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`the server exited early (code ${child.exitCode})`);
    try {
      const response = await fetch(`${baseUrl}/api/home`, { signal: AbortSignal.timeout(2_000) });
      if (response.ok) return;
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`the server did not answer within ${STARTUP_TIMEOUT_MS / 1000}s`);
}

const BEDROCK_ENTRY = join(
  serverDir,
  "node_modules",
  "@earendil-works",
  "pi-ai",
  "dist",
  "api",
  "bedrock-converse-stream.js",
);

/** Imports the staged Bedrock implementation with the bundled Node; resolves to an error message or null. */
function importStagedBedrock(nodePath) {
  return new Promise((resolve) => {
    const script = `import(${JSON.stringify(pathToFileURL(BEDROCK_ENTRY).href)}).then(() => process.exit(0), (error) => { console.error(error?.code ? error.code + ": " + error.message : String(error)); process.exit(1); });`;
    const probe = spawn(nodePath, ["--input-type=module", "-e", script], { cwd: serverDir, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    probe.stderr.on("data", (chunk) => (stderr += chunk.toString()));
    probe.once("error", (error) => resolve(error.message));
    probe.once("exit", (code) => resolve(code === 0 ? null : stderr.trim().split("\n")[0] || `exit code ${code}`));
  });
}

/**
 * The one line of a failed probe that names the fault. Node's CLI prints a code
 * line (`Error [ERR_MODULE_NOT_FOUND]: Cannot find module …`), then a stack, then
 * its version banner, and the tail of that is the least useful part of a report.
 */
function probeFailure(stderr, code) {
  const lines = stderr.split("\n").map((line) => line.trim()).filter(Boolean);
  const named = lines.find((line) => /Cannot find module/.test(line) || /^Error \[ERR_MODULE_NOT_FOUND\]/.test(line) || /^code: 'ERR_MODULE_NOT_FOUND'/.test(line));
  if (named) return named;
  const detail = lines.find((line) => !line.startsWith("Node.js v") && !line.startsWith("(") && !line.startsWith("throw ") && !line.startsWith("at ") && !/^[{}\[\]()]+$/.test(line) && !line.includes("trace-warnings"));
  return detail ?? `exit code ${code}`;
}

/**
 * Resolves the staged Code mode tree with the bundled Node, from inside the staged
 * tree: the package root, the codemode extension's lazy `execute` half (Next's
 * tracer drops a file a package reaches through a computed specifier), and
 * `quickjs-wasi` resolved from the staged `pi-codemode` directory — the sandbox
 * loads it at run time through `import.meta.resolve`, so its wasm file and
 * extension modules are a packaging hazard no source-tree test can see (see the
 * quickjs-wasi copy in `prepare-desktop.mjs`). Every binary asset the package
 * exports is checked on disk: a partial staged copy is the failure this check
 * has always been about, and the report names the file that is gone.
 *
 * It runs no script: the sandbox's own behaviour is what the source tree covers
 * (`lib/subagent-runtime.integration.test.mjs`, `lib/rpc-manager-tool-exposure.integration.test.mjs`),
 * and running it needs a session, which ADR 0008 put in the runtime daemon — not
 * in this payload (`src-tauri/resources/server/bin/` ships no `runtime.mjs`; the
 * desktop shell starts the runtime as a separate process).
 */
function probeStagedCodemode(nodePath) {
  const script = `
import { existsSync, readFileSync } from "node:fs";
const root = ${JSON.stringify(pathToFileURL(serverDir).href)} + "/";
const codemodeRoot = new URL("node_modules/@earendil-works/pi-coding-agent/dist/index.js", root);
const codemodeLazy = new URL("node_modules/@earendil-works/pi-coding-agent/dist/extensions/codemode/execute.lazy.js", root);
const sandboxEntry = new URL("node_modules/@earendil-works/pi-codemode/dist/index.js", root);
const pi = await import(codemodeRoot.href);
if (typeof pi.createCodemodeExtension !== "function") { console.error("the staged pi-coding-agent exports no createCodemodeExtension"); process.exit(1); }
await import(codemodeLazy.href);
const pkgUrl = new URL(import.meta.resolve("quickjs-wasi/package.json", sandboxEntry.href));
const pkg = JSON.parse(readFileSync(pkgUrl, "utf8"));
const assets = Object.values(pkg.exports ?? {})
  .map((spec) => (typeof spec === "string" ? spec : spec?.default))
  .filter((spec) => typeof spec === "string" && /\.(wasm|so|node)$/.test(spec));
if (assets.length === 0) { console.error("the staged quickjs-wasi exports no binary asset"); process.exit(1); }
for (const spec of assets) {
  const file = new URL(spec, new URL(".", pkgUrl));
  if (!existsSync(file)) { console.error("the staged tree has no " + decodeURI(file.pathname)); process.exit(1); }
}
process.exit(0);
`;
  return new Promise((resolve) => {
    const probe = spawn(nodePath, ["--input-type=module", "-e", script], { cwd: serverDir, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    probe.stderr.on("data", (chunk) => (stderr += chunk.toString()));
    probe.once("error", (error) => resolve(error.message));
    probe.once("exit", (code) => resolve(code === 0 ? null : probeFailure(stderr, code)));
  });
}

async function main() {
  const nodePath = NODE_CANDIDATES.find((candidate) => existsSync(candidate));
  if (!nodePath || !existsSync(join(serverDir, "server.js"))) {
    fail("no packaged server found; run `npm run desktop:prepare` first.");
    return;
  }

  const bedrockError = await importStagedBedrock(nodePath);
  if (bedrockError) {
    fail(`the staged Amazon Bedrock implementation cannot be imported: ${bedrockError}`);
    return;
  }
  console.log("bedrock: the staged Amazon Bedrock implementation imports.");

  const codemodeError = await probeStagedCodemode(nodePath);
  if (codemodeError) {
    fail(`the staged Code mode tree does not resolve: ${codemodeError}`);
    return;
  }
  console.log("codemode: the staged codemode extension, its lazy execute half and every quickjs-wasi binary asset resolve.");

  if (existsSync(join(serverDir, "bin", "runtime.mjs"))) {
    await runPackagedSessionCheck(nodePath);
  } else {
    console.log(
      "app: the payload ships no bin/runtime.mjs, so no session is created here; the desktop shell runs the Pi SDK runtime as a separate daemon (ADR 0008), and the probes above are what the staged tree can break.",
    );
  }
}

async function runPackagedSessionCheck(nodePath) {
  const scratch = await mkdtemp(join(tmpdir(), "pi-packaged-codemode-"));
  const agentDir = join(scratch, "agent");
  const workDir = join(scratch, "project");
  await mkdir(agentDir, { recursive: true });
  await mkdir(workDir, { recursive: true });

  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const logChunks = [];
  const child = spawn(nodePath, [join(serverDir, "server.js")], {
    cwd: serverDir,
    env: {
      ...process.env,
      HOME: scratch,
      USERPROFILE: scratch,
      PI_CODING_AGENT_DIR: agentDir,
      HOSTNAME: "127.0.0.1",
      PORT: String(port),
      NODE_ENV: "production",
      NEXT_TELEMETRY_DISABLED: "1",
      PI_WEB_PARENT_PID: String(process.pid),
      // This run listens on a free port: it must not rewrite the machine's
      // `tailscale serve` config onto it (lib/tailscale-serve.ts).
      PI_WEB_DISABLE_TAILSCALE_SERVE: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk) => logChunks.push(chunk.toString()));
  }
  const logTail = () => logChunks.join("").split("\n").slice(-25).join("\n");

  try {
    console.log(`runtime: ${nodePath}`);
    await waitForServer(baseUrl, child);

    const created = await fetch(`${baseUrl}/api/agent/new`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: workDir, type: "ensure_session" }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!created.ok) {
      fail(`creating a session failed (HTTP ${created.status}): ${await created.text()}`);
      return;
    }

    const overview = await fetch(`${baseUrl}/api/mcp`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!overview.ok) {
      fail(`GET /api/mcp failed (HTTP ${overview.status}): ${await overview.text()}`);
      return;
    }
    const sandbox = findKey(await overview.json(), "sandbox");
    console.log(`sandbox: ${JSON.stringify(sandbox)}`);

    const resolutionErrors = [...new Set(logChunks.join("").match(/(?:Cannot find module|ERR_MODULE_NOT_FOUND)[^\n]*/g) ?? [])];
    if (sandbox?.state === "available" && resolutionErrors.length === 0) {
      console.log("OK: the packaged Code mode sandbox ran its self-test; no module resolution errors in the server log.");
    } else if (sandbox?.state === "available") {
      fail(`the server log reports missing modules:\n  ${resolutionErrors.join("\n  ")}`);
      console.error(`--- server log (tail) ---\n${logTail()}`);
    } else {
      fail(`the packaged Code mode sandbox is not available: ${JSON.stringify(sandbox)}`);
      console.error(`--- server log (tail) ---\n${logTail()}`);
    }
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
    console.error(`--- server log (tail) ---\n${logTail()}`);
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolve) => {
      if (child.exitCode !== null) resolve();
      else child.once("exit", resolve);
      setTimeout(resolve, 3_000).unref();
    });
    await rm(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
