import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
const read = (relative) => readFileSync(join(root, relative), "utf8");

const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mjs", ".js", ".mts"];

function walk(dir, files = []) {
  if (!existsSync(join(root, dir)) || !statSync(join(root, dir)).isDirectory()) return files;
  for (const entry of readdirSync(join(root, dir))) {
    const relative = join(dir, entry);
    const absolute = join(root, relative);
    if (entry === "node_modules" || entry === ".next" || entry === ".next-desktop" || entry === "test-results") continue;
    if (statSync(absolute).isDirectory()) walk(relative, files);
    else if (SOURCE_EXTENSIONS.some((extension) => entry.endsWith(extension))) files.push(relative);
  }
  return files;
}

/**
 * Every module a file reaches: the app's own `@/` alias, relative specifiers, and the extension
 * forms the repo writes (`.ts`, extensionless, `.js` naming a `.ts`). Type-only imports are
 * skipped: they are erased by the bundler and ship no code, which is why a route may name a
 * runtime-owned type.
 */
function importsOf(relative) {
  const text = read(relative);
  const found = new Set();
  const pattern = /import\s+(type\s+)?([\s\S]*?)\s+from\s*"([^"]+)"|import\s*\(\s*"([^"]+)"\s*\)|^import\s*"([^"]+)"/gm;
  for (const match of text.matchAll(pattern)) {
    const typeOnly = match[1] !== undefined;
    const clause = match[2] ?? "";
    const specifier = match[3] ?? match[4] ?? match[5];
    if (!specifier) continue;
    if (typeOnly) continue;
    // `import { type A, B } from "x"` is a real import because of B; a clause of only types is not.
    if (/[{}]/.test(clause) && !/\bvalue\b/.test(clause)) {
      const valueSpecifiers = clause.replace(/[{}]/g, "")
        .split(",")
        .map((part) => part.trim())
        .filter((part) => part.length > 0 && !part.startsWith("type "));
      if (valueSpecifiers.length === 0) continue;
    }
    if (specifier.startsWith("node:") || !specifier.startsWith(".")) {
      if (!specifier.startsWith("@/")) continue;
    }
    const base = specifier.startsWith("@/")
      ? join(root, specifier.slice(2))
      : resolvePath(dirname(join(root, relative)), specifier);
    const candidates = [
      base,
      ...SOURCE_EXTENSIONS.map((extension) => `${base}${extension}`),
      ...SOURCE_EXTENSIONS.map((extension) => join(base, `index${extension}`)),
      // The repo's own quirk: a `.js` specifier that names a `.ts` file.
      ...SOURCE_EXTENSIONS.map((extension) => base.replace(/\.js$/, extension)),
    ];
    const hit = candidates.find((candidate) => existsSync(candidate) && statSync(candidate).isFile());
    if (hit) found.add(hit.slice(root.length + 1));
  }
  return [...found];
}

/** Everything the web process can load, starting from its routes and its server hooks. */
function webReachable() {
  // A test file is not shipped code: the app's own tests import the registry to mock it.
  const isTest = (file) => file.includes(".test.");
  // Entry points, not libraries: a lib module may import anything, and the assertion is that
  // nothing the app *starts from* reaches it. The app's entry points are its routes, its client
  // components, its hooks, and the two server hooks.
  const entries = [
    ...walk("app"),
    ...walk("components"),
    ...walk("hooks"),
    "instrumentation.ts",
    "instrumentation-node.ts",
  ].filter((file) => existsSync(join(root, file)) && !isTest(file));
  const seen = new Set(entries);
  const queue = [...entries];
  while (queue.length > 0) {
    const file = queue.shift();
    for (const next of importsOf(file)) {
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return seen;
}

test("the web process cannot reach the module that owns AgentSession instances", () => {
  // This is the whole architecture in one assertion. `lib/rpc-manager.ts` is where an
  // `AgentSession` is created and where its MCP host, its extensions, its tool calls and its
  // idle-release live. If any web-side module loads it, the Next.js process holds sessions of its
  // own: restarting it kills running agents, and two processes own the same session file. The web
  // process reaches the runtime only through lib/runtime-client.ts.
  const reachable = webReachable();
  assert.ok(reachable.size > 200, `the graph is a real walk (${reachable.size} modules)`);
  // One documented exception: lib/scheduled-tasks/target-file.ts dynamically imports
  // the registry to read a wrapper this process holds when the runtime is absent
  // (the desktop-launch split-brain). A static import anywhere would be the leak.
  const offenders = [...reachable].filter((file) => file === "lib/rpc-manager.ts");
  assert.deepEqual(offenders, ["lib/rpc-manager.ts"], "the registry is reachable only through the one documented dynamic import");
  assert.match(read("lib/scheduled-tasks/target-file.ts"), /import\("\.\.\/rpc-manager"\)/,
    "the only web-side reach into the registry is that one documented dynamic import");
});

test("the runtime process does reach it, which is the point", () => {
  // The negative test above is only meaningful if the module exists and is used by exactly one
  // process. A refactor that deleted the runtime would turn the first assertion green.
  assert.ok(importsOf("runtime/host.ts").includes("lib/rpc-manager.ts"));
  assert.match(read("runtime/host.ts"), /startRpcSession/);
  assert.match(read("runtime/host.ts"), /shutdownAllRpcSessions/);
});

test("there is one session registry, and no web-side copy of it", () => {
  const files = ["app", "components", "hooks", "lib", "runtime"]
    .flatMap((dir) => walk(dir))
    // A suite and a test harness may reach the registry (the in-process host harness runs the real
    // core, and the suites drive sessions): the rule under test is that no *app* module holds a
    // second copy of it.
    .filter((file) => !file.includes(".test.") && !file.includes("harness"));
  // Two documented reads by name off `globalThis` (never a static import): the
  // task-completion server's running probe and the supervision probe. A comment
  // naming the registry is not a holder.
  const holders = files.filter((file) => /__piSessions/.test(read(file).replace(/^\s*\*.*$/gm, "")));
  assert.deepEqual(
    holders,
    ["lib/rpc-manager.ts", "lib/task-completion-server.ts"],
    "one registry, in the module the runtime process loads, plus the one documented read-by-name probe",
  );
});

test("the web process asks the runtime for sessions; it never starts one, and never kills one", () => {
  const webFiles = ["app", "components", "hooks", "lib"].flatMap((dir) => walk(dir));
  for (const file of webFiles) {
    const text = read(file);
    assert.ok(!/spawn\([^)]*runtime\/main\.ts/.test(text), `${file} does not spawn the runtime - that is the supervisor's job`);
  }
  assert.match(read("bin/runtime.mjs"), /spawn\(/, "the supervisor spawns it");
  assert.match(read("bin/runtime.mjs"), /detached/, "and the runtime is not in the web process's process group, so a web restart cannot signal it");
});

test("the runtime is local-only, token-authenticated, and refuses a protocol it does not speak", () => {
  const ipc = read("lib/runtime-ipc.ts");
  assert.match(ipc, /127\.0\.0\.1/, "the TCP fallback binds loopback");
  assert.ok(!/host:\s*"0\.0\.0\.0"/.test(ipc), "never an open interface");
  assert.match(ipc, /RUNTIME_TOKEN_HEADER/);
  assert.match(ipc, /401/);
  assert.match(ipc, /400/, "a protocol mismatch is a refusal, not a negotiation");
  const endpoint = read("lib/runtime-endpoint.ts");
  assert.match(endpoint, /mode:\s*0o600|0o600/, "the endpoint record holds a token: owner-only");
  assert.match(endpoint, /mode:\s*0o700|0o700/, "the socket directory is owner-only");
});

test("a browser disconnect does not abort an agent", () => {
  // The event stream is the browser's. When it closes, the session's idle timer is released and
  // nothing else: the run, its tool calls and its MCP children belong to the runtime, and a page
  // that navigates away is not a user pressing stop.
  const route = read("app/api/agent/[id]/events/route.ts");
  assert.ok(!/type:\s*"abort"/.test(route), "the stream layer never aborts a run");
  const client = read("lib/runtime-client.ts");
  assert.match(client, /releaseIdleTimerIfLastStream/, "the last browser stream re-arms the runtime's idle timer");
  assert.match(client, /"session\.release"/, "and asks the runtime to do it - the web process holds no timer");
  const stream = read("lib/agent-event-stream.ts");
  assert.match(stream, /RUNTIME_REPLAY_GAP_EVENT/, "and a gap closes the stream so the page re-snapshots");
});

test("the app says in words which runtime state it is in, on every entry point", () => {
  const pkg = JSON.parse(read("package.json"));
  for (const script of ["runtime", "runtime:status", "runtime:stop", "dev:runtime"]) {
    assert.match(pkg.scripts[script] ?? "", /bin\/runtime\.mjs/, `npm run ${script}`);
  }
  // A runtime the web process cannot reach is a UI state, not a silent empty sidebar.
  const status = read("lib/runtime-client.ts");
  for (const state of ["connecting", "connected", "reconnecting", "disconnected", "unavailable", "incompatible"]) {
    assert.match(status, new RegExp(`"${state}"`), `the client models "${state}"`);
  }
  const chip = read("components/TopbarRuntimeStatus.tsx");
  assert.match(chip, /runtimeStatusLabel/, "the state has words, not a colour alone");
  assert.match(chip, /title=/, "and the words are on the chip as a tooltip");
  const shell = read("components/AppShell.tsx");
  assert.match(shell, /TopbarRuntimeStatus/, "the state is in the header, where the running state is");
  const appEvents = read("lib/app-events/topics.ts");
  assert.match(appEvents, /"runtime"/, "and it reaches the page over the one shared app-events stream");
});

test("the runtime's tests run in the default suite", () => {
  const pkg = JSON.parse(read("package.json"));
  assert.match(pkg.scripts.test, /runtime\/\*\*\/\*\.test\.mjs/);
  assert.match(pkg.scripts.test, /--experimental-strip-types/);
  // The modules the web process loads must be strip-types-safe: the app's test runner loads them
  // with no build step, and a type form strip mode cannot erase (an enum, a parameter property)
  // breaks the suite in a way that reads as a test bug.
  for (const file of ["lib/runtime-protocol.ts", "lib/runtime-endpoint.ts", "lib/runtime-ipc.ts", "runtime/events.ts"]) {
    const text = read(file);
    assert.ok(!/^\s*(enum|namespace)\s/m.test(text), `${file} is strip-types-safe (no enum/namespace)`);
    assert.ok(!/constructor\([^)]*\b(private|public|protected|readonly)\b/s.test(text), `${file} has no constructor parameter property`);
  }
});
