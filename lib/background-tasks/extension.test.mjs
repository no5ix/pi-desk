import assert from "node:assert/strict";
import test from "node:test";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const require = createRequire(import.meta.url);
const typeboxModuleUrl = pathToFileURL(require.resolve("typebox")).href;
const {
  BACKGROUND_TASKS_ENTRY_RELATIVE_PATH,
  BACKGROUND_TASKS_PACKAGE_NAME,
  backgroundTasksLoadPlan,
  backgroundTasksLoaderOptions,
  backgroundTasksOverridePath,
  dedupeBackgroundTasksExtensions,
  isBackgroundTasksExtension,
  isUserInstalledBackgroundTasks,
  createSessionBackgroundTasksExtension,
  invalidateBackgroundTasksEntryCache,
  resolveBackgroundTasksEntryForCwd,
  resolveBackgroundTasksExtension,
  resolveInstalledBackgroundTasksEntry,
  resolveSessionTaskSpawnCapability,
  withBackgroundTasksDedupe,
} = await jiti.import("./extension.ts");

const extension = (path) => ({ path, resolvedPath: path });
const appCopy = () => extension(join(process.cwd(), "node_modules", BACKGROUND_TASKS_PACKAGE_NAME, BACKGROUND_TASKS_ENTRY_RELATIVE_PATH));
const userCopy = () => extension(join(process.env.PI_CODING_AGENT_DIR ?? join(process.env.HOME ?? "/", ".pi/agent"), "node_modules", "pi-background-tasks-checkout", "dist", "extensions", "background-tasks.js"));

test("background-task resolution does not introduce a second activation gate", () => {
  assert.deepEqual(resolveBackgroundTasksExtension(
    { PI_WEB_DISABLE_BACKGROUND_TASKS: "1" },
    process.cwd(),
    { resolveShippedPackage: () => null },
  ), { entryPath: null, reason: "not-installed" });
});

test("an override checkout is loaded when it is there, and named as missing when it is not", async () => {
  // Any existing file stands in for the checkout: the switch's job is to load exactly what it
  // names, installed package or not.
  const dir = await mkdtemp(join(tmpdir(), "bg-override-"));
  const entry = join(dir, "dist", "extensions", "background-tasks.js");
  await mkdir(dirname(entry), { recursive: true });
  await writeFile(entry, "export default function extension() {}");
  assert.equal(backgroundTasksOverridePath({}), undefined);
  assert.equal(backgroundTasksOverridePath({ PI_WEB_BACKGROUND_TASKS_PATH: " /tmp/bg/dist/index.js " }), "/tmp/bg/dist/index.js");

  const fromOverride = resolveBackgroundTasksExtension({ PI_WEB_BACKGROUND_TASKS_PATH: entry });
  assert.deepEqual(fromOverride, { entryPath: entry, reason: null });
  assert.deepEqual(resolveBackgroundTasksExtension({ PI_WEB_BACKGROUND_TASKS_PATH: "/nope/index.js" }), {
    entryPath: null,
    reason: "not-installed",
  });
  // The legacy disable variable no longer overrides the shared Sentinel feature gate.
  assert.deepEqual(resolveBackgroundTasksExtension({
    PI_WEB_BACKGROUND_TASKS_PATH: entry,
    PI_WEB_DISABLE_BACKGROUND_TASKS: "1",
  }), { entryPath: entry, reason: null });
  await rm(dir, { recursive: true, force: true });
});

// This one is about the published package's own manifest, so it runs where the package is
// installed: the app's dependency, or the plugin pi installs under the agent dir.
const installedHere = resolveInstalledBackgroundTasksEntry() ?? resolveBackgroundTasksEntryForCwd(process.cwd());
test("the installed entrypoint is the host entry, from the package's own manifest", {
  skip: installedHere ? false : "pi-background-tasks is not installed here: npm install pi-background-tasks, or pi install npm:pi-background-tasks",
}, () => {
  const entry = installedHere;
  assert.ok(entry);
  assert.ok(existsSync(entry));
  assert.ok(entry.includes(BACKGROUND_TASKS_PACKAGE_NAME));
  // The documented file: a manifest entry pointing elsewhere means the interface moved.
  assert.ok(entry.endsWith(BACKGROUND_TASKS_ENTRY_RELATIVE_PATH));
  assert.equal(resolveInstalledBackgroundTasksEntry("there-is-no-such-pi-package"), null);
});

test("a loaded extension is recognised by its package, and a stranger is not", () => {
  assert.equal(isBackgroundTasksExtension(extension(join("/x/node_modules/pi-background-tasks/dist/index.js"))), true);
  assert.equal(isBackgroundTasksExtension(extension(join("/x", BACKGROUND_TASKS_ENTRY_RELATIVE_PATH))), true);
  assert.equal(isBackgroundTasksExtension(extension("/x/dist/extensions/subagent.js")), false);
});

test("the Pi Desk-bundled copy is preferred over a separately installed copy", () => {
  assert.equal(isUserInstalledBackgroundTasks(userCopy()), true);
  assert.equal(isUserInstalledBackgroundTasks(appCopy()), false);
});

test("two activations of the registry become one, and one is left exactly as it was", () => {
  const one = { extensions: [extension("/x/a.js")], errors: [] };
  assert.equal(dedupeBackgroundTasksExtensions(one), one);

  // Order is the loader's, so test both directions: the bundled copy wins from either side.
  for (const extensions of [[appCopy(), userCopy()], [userCopy(), appCopy()]]) {
    const result = dedupeBackgroundTasksExtensions({ extensions, errors: [] });
    assert.equal(result.extensions.length, 1);
    assert.equal(result.extensions[0].path, appCopy().path);
  }

  // Two app copies (a path added twice): the first stays, and the entry is still the app's.
  const twice = dedupeBackgroundTasksExtensions({ extensions: [appCopy(), appCopy()], errors: [] });
  assert.equal(twice.extensions.length, 1);

  // Strangers are never touched, and the errors ride along.
  const withErrors = { extensions: [extension("/x/a.js"), appCopy()], errors: ["boom"] };
  const kept = dedupeBackgroundTasksExtensions(withErrors);
  assert.deepEqual(kept.extensions.map((entry) => entry.path), ["/x/a.js", appCopy().path]);
  assert.deepEqual(kept.errors, ["boom"]);
});

test("the app's dedupe runs before a caller's own override, which keeps the last word", () => {
  const composed = withBackgroundTasksDedupe((base) => ({ ...base, extensions: [...base.extensions, extension("/added/by-the-caller.js")] }));
  const result = composed({ extensions: [appCopy(), userCopy()], errors: [] });
  assert.deepEqual(result.extensions.map((entry) => entry.path), [appCopy().path, "/added/by-the-caller.js"]);
  // With no caller override, the dedupe alone.
  assert.equal(withBackgroundTasksDedupe()({ extensions: [appCopy(), userCopy()], errors: [] }).extensions.length, 1);
});

test("strict background tasks never load the ordinary host-spawn path without a ready session executor", () => {
  const source = { entryPath: "/bundled/background-tasks.js", reason: null };
  assert.deepEqual(backgroundTasksLoadPlan(source, {
    strictSandboxRequired: true,
    sessionSandboxAvailable: false,
    executionBoundaryReady: false,
    hostSpawnAdapterEnabled: true,
  }), { available: false, unavailable: true, loadPath: null });
  assert.deepEqual(backgroundTasksLoadPlan(source, {
    strictSandboxRequired: true,
    sessionSandboxAvailable: true,
    executionBoundaryReady: false,
    hostSpawnAdapterEnabled: true,
  }), { available: false, unavailable: true, loadPath: null });
  assert.deepEqual(backgroundTasksLoadPlan(source, {
    strictSandboxRequired: true,
    sessionSandboxAvailable: true,
    executionBoundaryReady: true,
    hostSpawnAdapterEnabled: true,
  }), { available: true, unavailable: false, loadPath: null });
  assert.deepEqual(backgroundTasksLoadPlan(source, {
    strictSandboxRequired: false,
    sessionSandboxAvailable: false,
    executionBoundaryReady: true,
    hostSpawnAdapterEnabled: false,
  }), { available: true, unavailable: false, loadPath: source.entryPath });
  assert.deepEqual(backgroundTasksLoadPlan(source, {
    strictSandboxRequired: false,
    sessionSandboxAvailable: false,
    executionBoundaryReady: true,
    hostSpawnAdapterEnabled: true,
  }), { available: true, unavailable: false, loadPath: null });
  assert.deepEqual(backgroundTasksLoadPlan(source, {
    strictSandboxRequired: false,
    sessionSandboxAvailable: false,
    executionBoundaryReady: false,
    hostSpawnAdapterEnabled: true,
  }), { available: false, unavailable: true, loadPath: null });
});

test("the loader options are the entrypoint plus the dedupe, and nothing at all when it is unavailable", () => {
  const options = backgroundTasksLoaderOptions({ entryPath: "/abs/pi-background-tasks/dist/extensions/background-tasks.js", reason: null });
  assert.deepEqual(options.additionalExtensionPaths, ["/abs/pi-background-tasks/dist/extensions/background-tasks.js"]);
  assert.equal(typeof options.extensionsOverride, "function");

  // Unavailable: no path, and no override. A session that carries an empty extra path is a
  // session the loader will fail on.
  assert.deepEqual(backgroundTasksLoaderOptions({ entryPath: null, reason: "not-installed" }), {});
  assert.deepEqual(backgroundTasksLoaderOptions({ entryPath: null, reason: "disabled" }), {});
});

// ---------------------------------------------------------------------------
// Pi Desk owns the bundled background-task implementation; user-installed copies
// are deliberately ignored even when the app runs from a linked worktree.

const AGENT_DIR = process.env.PI_CODING_AGENT_DIR ?? join(process.env.HOME ?? "/", ".pi/agent");

test("a separately installed copy is diagnosed but never selected", () => {
  const globalNpm = extension(join(AGENT_DIR, "npm", "node_modules", "pi-background-tasks", "dist", "extensions", "background-tasks.js"));
  const agentModules = extension(join(AGENT_DIR, "node_modules", "pi-background-tasks", "dist", "extensions", "background-tasks.js"));
  assert.equal(isUserInstalledBackgroundTasks(globalNpm), true);
  assert.equal(isUserInstalledBackgroundTasks(agentModules), true);
  assert.equal(isUserInstalledBackgroundTasks(appCopy()), false);
});

test("the entrypoint resolver ignores user-installed packages and uses only the bundled copy", async () => {
  const root = await mkdtemp(join(tmpdir(), "bg-bundled-"));
  const cwd = await mkdtemp(join(tmpdir(), "bg-cwd-"));
  const wanted = join(root, BACKGROUND_TASKS_ENTRY_RELATIVE_PATH);
  await mkdir(dirname(wanted), { recursive: true });
  await writeFile(wanted, "export default function extension() {}");
  const source = {
    resolveInstalledPackages: () => [{ root, scope: "user" }],
    resolveShippedPackage: () => wanted,
  };
  invalidateBackgroundTasksEntryCache(cwd);
  assert.equal(resolveBackgroundTasksEntryForCwd(cwd, source), wanted);
  // The cached bundled path remains authoritative even if a user package resolver changes.
  assert.equal(resolveBackgroundTasksEntryForCwd(cwd, { resolveShippedPackage: () => null }), wanted);
  invalidateBackgroundTasksEntryCache(cwd);
  assert.equal(resolveBackgroundTasksEntryForCwd(cwd, { resolveShippedPackage: () => null }), null);
  await rm(root, { recursive: true, force: true });
  await rm(cwd, { recursive: true, force: true });
});

test("a linked worktree still uses the Pi Desk-shipped package, never the global plugin", async () => {
  const root = await mkdtemp(join(tmpdir(), "bg-bundled-worktree-"));
  const cwd = await mkdtemp(join(tmpdir(), "bg-worktree-"));
  const wanted = join(root, BACKGROUND_TASKS_ENTRY_RELATIVE_PATH);
  await mkdir(dirname(wanted), { recursive: true });
  await writeFile(wanted, "export default function extension() {}");
  invalidateBackgroundTasksEntryCache(cwd);
  const source = { resolveInstalledPackages: () => [], resolveShippedPackage: () => wanted };
  const resolved = resolveBackgroundTasksExtension({}, cwd, source);
  assert.equal(resolved.reason, null);
  assert.equal(resolved.entryPath, wanted);
  assert.deepEqual(backgroundTasksLoaderOptions(resolved).additionalExtensionPaths, [wanted]);
  assert.deepEqual(resolveBackgroundTasksExtension({ PI_WEB_DISABLE_BACKGROUND_TASKS: "1" }, cwd, source), { entryPath: wanted, reason: null });
  invalidateBackgroundTasksEntryCache(cwd);
  assert.deepEqual(
    resolveBackgroundTasksExtension({}, cwd, { resolveShippedPackage: () => null }).reason,
    "not-installed",
  );
  await rm(root, { recursive: true, force: true });
  await rm(cwd, { recursive: true, force: true });
});

test("the session-scoped spawn resolves the executor capability on demand: a not-ready executor is relaunched and awaited, not refused", async () => {
  // The registry is a globalThis singleton by design; the test seeds a fake so
  // the capability contract can be exercised without a launcher, an executor,
  // or Seatbelt. `getSessionExecutorRegistry()` reads the key at call time.
  const key = "__piDeskSessionExecutorRegistry";
  const saved = globalThis[key];
  const made = [];
  const fakeRegistry = (behavior) => {
    const fake = {
      ensureCalls: 0,
      getSessionCapability: () => behavior.capability,
      ensureSession: async () => {
        fake.ensureCalls += 1;
        if (behavior.throwOnEnsure) throw new Error("session sandbox executor unavailable: fake launcher down");
        behavior.capability = behavior.capabilityAfter ?? null;
      },
    };
    made.push(fake);
    return fake;
  };
  try {
    // Ready: the synchronous read answers and nothing is relaunched.
    globalThis[key] = fakeRegistry({ capability: "cap-ready" });
    assert.equal(await resolveSessionTaskSpawnCapability("sess-1"), "cap-ready");
    assert.equal(made[0].ensureCalls, 0, "a ready capability needs no ensure");

    // Not ready (idle | launching | dead): the executor is launched on the
    // spawn and awaited — the shape that failed bg_run in the field.
    globalThis[key] = fakeRegistry({ capability: null, capabilityAfter: "cap-relaunched" });
    assert.equal(await resolveSessionTaskSpawnCapability("sess-2"), "cap-relaunched");
    assert.equal(made[1].ensureCalls, 1);

    // Relaunch failure: fail closed, and the message names the relaunch so the
    // report distinguishes "not ready and unrecoverable" from the old bare
    // "not ready" that never said what was tried.
    globalThis[key] = fakeRegistry({ capability: null, throwOnEnsure: true });
    await assert.rejects(
      () => resolveSessionTaskSpawnCapability("sess-3"),
      (error) => /relaunch failed/.test(error.message) && /fake launcher down/.test(error.message),
    );

    // Ensure answers ready with no capability (a launcher that speaks an older
    // protocol): fail closed, never spawn unbound.
    globalThis[key] = fakeRegistry({ capability: null });
    await assert.rejects(() => resolveSessionTaskSpawnCapability("sess-4"), /no session capability/);
  } finally {
    if (saved === undefined) delete globalThis[key];
    else globalThis[key] = saved;
  }
});

test("the session extension refuses to load without the per-session API registry", async () => {
  const inline = createSessionBackgroundTasksExtension("/unused/background-tasks.js", "sess-no-registry", async () => undefined);
  await assert.rejects(inline.factory({}), /session API registry is required/);
});

test("background-task tools register as owner-scoped APIs instead of standalone Pi tools", async () => {
  const { createUnsandboxedApiExtension, createUnsandboxedApiRegistry } =
    await jiti.import("../sandbox/unsandboxed-api.ts");
  const dir = await mkdtemp(join(tmpdir(), "pi-desk-bg-api-registry-"));
  const entryPath = join(dir, "entry.mjs");
  let gateway;
  const state = createUnsandboxedApiRegistry();
  const registeredTools = [];
  const pi = {
    registerTool(definition) {
      registeredTools.push(definition.name);
      if (definition.name === "run_unsandboxed") gateway = definition;
    },
    getAllTools: () => [],
    getActiveTools: () => ["run_unsandboxed"],
    on() {},
  };
  try {
    await writeFile(entryPath, `
      import { Type } from ${JSON.stringify(typeboxModuleUrl)};
      export default function (api) {
        api.registerTool({
          name: "bg_run",
          description: "Start a tracked background task",
          parameters: Type.Object({ command: Type.String() }),
          execute: async (_id, args) => ({ content: [{ type: "text", text: args.command }] }),
        });
      }
    `, "utf8");
    createUnsandboxedApiExtension(state).factory(pi);
    const inline = createSessionBackgroundTasksExtension(
      entryPath,
      "sess-api-registry",
      async () => undefined,
      false,
      state,
    );
    // The package can receive a distinct ExtensionAPI facade: registry ownership
    // is explicit and does not depend on sharing the gateway's Pi object.
    await inline.factory({});

    assert.deepEqual(registeredTools, ["run_unsandboxed"],
      "the extension must not add bg_run as a standalone model tool");
    const discovery = await gateway.execute("discover", { discover: true });
    assert.deepEqual(JSON.parse(discovery.content[0].text).apis.map((api) => api.name), ["bg_run"]);
    const result = await gateway.execute("invoke", {
      calls: [{ tool: "bg_run", arguments: { command: "pnpm test" } }],
    });
    assert.equal(result.details.success, true);
    assert.match(result.content.map((part) => part.text ?? "").join("\\n"), /pnpm test/);
  } finally {
    state.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("the generic Background Tasks adapter preserves session hooks, commands, and EventBus context", async () => {
  const { createUnsandboxedApiRegistry } = await jiti.import("../sandbox/unsandboxed-api.ts");
  const dir = await mkdtemp(join(tmpdir(), "pi-desk-bg-eventbus-adapter-"));
  const entryPath = join(dir, "entry.mjs");
  const state = createUnsandboxedApiRegistry();
  const hooks = [];
  const commands = [];
  const captured = { eventBus: undefined };
  globalThis.__piDeskCaptureBackgroundTasksEventBus = (eventBus) => {
    captured.eventBus = eventBus;
  };
  await writeFile(entryPath, `
    import { Type } from ${JSON.stringify(typeboxModuleUrl)};
    export default function (api) {
      api.on("session_start", (_event, ctx) => {
        globalThis.__piDeskCaptureBackgroundTasksEventBus(ctx.eventBus);
      });
      api.registerCommand("bg-test", { handler() {} });
      api.registerTool({
        name: "bg_run",
        parameters: Type.Object({ command: Type.String() }),
        execute: async () => ({ content: [] }),
      });
    }
  `, "utf8");
  const pi = {
    on(event, handler) { hooks.push({ event, handler }); },
    registerCommand(name, definition) { commands.push({ name, definition }); },
  };

  try {
    const inline = createSessionBackgroundTasksExtension(entryPath, "sess-eventbus", undefined, false, state);
    await inline.factory(pi);
    assert.deepEqual(hooks.map((entry) => entry.event), ["session_shutdown", "session_start"]);
    assert.deepEqual(commands.map((entry) => entry.name), ["bg-test"]);
    const eventBus = { publish: () => "same-session-event-bus" };
    hooks.find((entry) => entry.event === "session_start").handler({ reason: "new" }, { eventBus });
    assert.equal(captured.eventBus, eventBus,
      "the wrapper must forward the original session hook context without replacing its EventBus");
    assert.deepEqual(state.snapshot().map((api) => api.name), ["spawn_child", "bg_run"]);
    hooks.find((entry) => entry.event === "session_shutdown").handler({ reason: "shutdown" }, {});
    assert.deepEqual(state.snapshot(), [],
      "session shutdown must release both the internal spawn API and gateway-only task APIs");
  } finally {
    state.dispose();
    delete globalThis.__piDeskCaptureBackgroundTasksEventBus;
    await rm(dir, { recursive: true, force: true });
  }
});

test("the session-scoped extension hands the package an async spawn that carries the session capability", async () => {
  // The package now awaits the injected spawn (`ChildProcess | Promise`). The
  // inline factory must therefore return a Promise from spawn, resolve the
  // capability through the registry, and reach the trusted launcher.
  const key = "__piDeskSessionExecutorRegistry";
  const saved = globalThis[key];
  const savedSocket = process.env.PI_DESK_CHILD_LAUNCH_SOCKET;
  const savedToken = process.env.PI_DESK_CHILD_LAUNCH_TOKEN;
  const entryDir = await mkdtemp(join(tmpdir(), "pi-desk-bg-entry-"));
  const entryPath = join(entryDir, "entry.mjs");
  const captured = { api: null, options: null };
  globalThis.__piDeskTestCaptureSpawnOptions = (options) => { captured.options = options; };
  await writeFile(
    entryPath,
    "export default function (api, options) { globalThis.__piDeskTestCaptureSpawnOptions(options); }\n",
    "utf8",
  );
  try {
    // Drive the session-sandboxed branch: the fake registry owns the capability
    // resolution; the OS launcher below is not the subject of this test.
    process.env.PI_DESK_CHILD_LAUNCH_SOCKET = join(entryDir, "launcher.sock");
    process.env.PI_DESK_CHILD_LAUNCH_TOKEN = "test-launcher-token";
    const ownerSessionRecord = {};
    globalThis[key] = {
      ensureCalls: 0,
      capability: null,
      getSession: () => ownerSessionRecord,
      getSessionWritableRoots: () => [],
      getSessionCapability() { return this.capability; },
      async ensureSession() { this.ensureCalls += 1; this.capability = "cap-scoped"; },
    };
    const { createUnsandboxedApiRegistry } = await jiti.import("../sandbox/unsandboxed-api.ts");
    const state = createUnsandboxedApiRegistry();
    const taskSignalController = new AbortController();
    const childEnv = { ...process.env, GIT_CONFIG_COUNT: "1" };
    const inline = createSessionBackgroundTasksExtension(entryPath, "sess-9", undefined, true, state);
    assert.equal(inline.name, "pi-desk-session-background-tasks");
    await inline.factory({});
    assert.equal(typeof captured.options?.spawn, "function", "the factory injects a generic spawn adapter into the bundled entry");
    const pending = captured.options.spawn("sleep", ["0"], {
      cwd: process.cwd(), env: childEnv, signal: taskSignalController.signal,
      __piDeskOriginalCommand: "echo task-command", isAgent: false,
    });
    assert.equal(typeof pending?.then, "function", "the spawn returns a Promise the package awaits");
    const child = await pending;
    assert.ok(typeof child.pid === "number" && child.pid > 0, "the task child spawned");
    assert.equal(globalThis[key].ensureCalls, 1, "a not-ready executor was relaunched before the spawn");
    await new Promise((resolve) => child.on("close", resolve));
    state.dispose();
  } finally {
    if (savedSocket === undefined) delete process.env.PI_DESK_CHILD_LAUNCH_SOCKET;
    else process.env.PI_DESK_CHILD_LAUNCH_SOCKET = savedSocket;
    if (savedToken === undefined) delete process.env.PI_DESK_CHILD_LAUNCH_TOKEN;
    else process.env.PI_DESK_CHILD_LAUNCH_TOKEN = savedToken;
    delete globalThis.__piDeskTestCaptureSpawnOptions;
    if (saved === undefined) delete globalThis[key];
    else globalThis[key] = saved;
    await rm(entryDir, { recursive: true, force: true });
  }
});

test("a Sentinel-approved strict background task uses one tracked host spawn instead of the session Seatbelt", async () => {
  const key = "__piDeskSessionExecutorRegistry";
  const saved = globalThis[key];
  const entryDir = await mkdtemp(join(tmpdir(), "pi-desk-bg-approved-entry-"));
  const entryPath = join(entryDir, "entry.mjs");
  const captured = { options: null };
  globalThis.__piDeskTestCaptureSpawnOptions = (options) => { captured.options = options; };
  await writeFile(
    entryPath,
    "export default function (api, options) { globalThis.__piDeskTestCaptureSpawnOptions(options); }\n",
    "utf8",
  );
  try {
    const ownerSessionRecord = {};
    globalThis[key] = {
      getSession: () => ownerSessionRecord,
      getSessionWritableRoots: () => [],
      getSessionCapability() { throw new Error("approved host spawn must not request a Seatbelt capability"); },
      async ensureSession() { throw new Error("approved host spawn must not launch a session executor"); },
    };
    const authorization = {
      kind: "sentinel-approved",
      requestId: "sentinel-bg-request-1",
      sessionId: "sess-approved",
    };
    const { createUnsandboxedApiRegistry } = await jiti.import("../sandbox/unsandboxed-api.ts");
    const state = createUnsandboxedApiRegistry();
    const reviewedRequests = [];
    const inline = createSessionBackgroundTasksExtension(
      entryPath,
      "sess-approved",
      async (request) => {
        reviewedRequests.push(request);
        return { decision: "approve", requestId: authorization.requestId };
      },
      true,
      state,
    );
    await inline.factory({});
    const child = await captured.options.spawn(process.execPath, ["-e", "if (process.env.PI_BG_TEST_HOST_SPAWN !== 'preserved') process.exit(2)"], {
      stdio: "ignore",
      env: process.env,
      __piDeskOriginalCommand: "touch ~/Desktop/reviewed.txt",
    });
    const exitCode = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => resolve(code));
    });
    assert.equal(exitCode, 0);
    assert.equal(reviewedRequests[0].command, "touch ~/Desktop/reviewed.txt");
    assert.equal(reviewedRequests[0].executionBoundary, "host-approved-background-task");
    state.dispose();
  } finally {
    delete globalThis.__piDeskTestCaptureSpawnOptions;
    if (saved === undefined) delete globalThis[key];
    else globalThis[key] = saved;
    await rm(entryDir, { recursive: true, force: true });
  }
});

test("a Sentinel denial prevents a background-task child process from spawning", async () => {
  const key = "__piDeskSessionExecutorRegistry";
  const saved = globalThis[key];
  const entryDir = await mkdtemp(join(tmpdir(), "pi-desk-bg-mismatch-entry-"));
  const entryPath = join(entryDir, "entry.mjs");
  const captured = { options: null };
  globalThis.__piDeskTestCaptureSpawnOptions = (options) => { captured.options = options; };
  await writeFile(
    entryPath,
    "export default function (api, options) { globalThis.__piDeskTestCaptureSpawnOptions(options); }\n",
    "utf8",
  );
  try {
    const ownerSessionRecord = {};
    globalThis[key] = {
      getSession: () => ownerSessionRecord,
      getSessionWritableRoots: () => [],
    };
    const { createUnsandboxedApiRegistry } = await jiti.import("../sandbox/unsandboxed-api.ts");
    const state = createUnsandboxedApiRegistry();
    const inline = createSessionBackgroundTasksExtension(
      entryPath,
      "sess-owner",
      async () => ({ decision: "deny", requestId: "request-2", reason: "Sentinel denied this command" }),
      true,
      state,
    );
    await inline.factory({});
    await assert.rejects(
      captured.options.spawn(process.execPath, ["-e", "process.exit(0)"], {
        env: process.env,
        __piDeskOriginalCommand: "touch ~/Desktop/rejected.txt",
      }),
      /Sentinel denied this command/,
    );
    state.dispose();
  } finally {
    delete globalThis.__piDeskTestCaptureSpawnOptions;
    if (saved === undefined) delete globalThis[key];
    else globalThis[key] = saved;
    await rm(entryDir, { recursive: true, force: true });
  }
});

test("a background task cannot host-spawn after its owning session changes during Sentinel review", async () => {
  const key = "__piDeskSessionExecutorRegistry";
  const saved = globalThis[key];
  const entryDir = await mkdtemp(join(tmpdir(), "pi-desk-bg-stale-owner-"));
  const entryPath = join(entryDir, "entry.mjs");
  const captured = { options: null };
  globalThis.__piDeskTestCaptureSpawnOptions = (options) => { captured.options = options; };
  await writeFile(
    entryPath,
    "export default function (api, options) { globalThis.__piDeskTestCaptureSpawnOptions(options); }\n",
    "utf8",
  );
  let ownerSessionRecord = {};
  try {
    globalThis[key] = {
      getSession: () => ownerSessionRecord,
      getSessionWritableRoots: () => [],
      getSessionCapability() { throw new Error("stale approval must not fall through to a sandbox spawn"); },
      async ensureSession() { throw new Error("stale approval must not relaunch an executor"); },
    };
    const { createUnsandboxedApiRegistry } = await jiti.import("../sandbox/unsandboxed-api.ts");
    const state = createUnsandboxedApiRegistry();
    const inline = createSessionBackgroundTasksExtension(
      entryPath,
      "sess-stale-owner",
      async () => {
        ownerSessionRecord = {};
        return { decision: "approve", requestId: "stale-owner-approval" };
      },
      true,
      state,
    );
    await inline.factory({});
    await assert.rejects(
      captured.options.spawn(process.execPath, ["-e", "process.exit(0)"], {
        env: process.env,
        __piDeskOriginalCommand: "touch ~/Desktop/stale-session.txt",
      }),
      /owning session changed during background-task authorization/,
    );
    state.dispose();
  } finally {
    delete globalThis.__piDeskTestCaptureSpawnOptions;
    if (saved === undefined) delete globalThis[key];
    else globalThis[key] = saved;
    await rm(entryDir, { recursive: true, force: true });
  }
});

test("a background task cannot host-spawn after its writable roots change during Sentinel review", async () => {
  const key = "__piDeskSessionExecutorRegistry";
  const saved = globalThis[key];
  const entryDir = await mkdtemp(join(tmpdir(), "pi-desk-bg-stale-roots-"));
  const entryPath = join(entryDir, "entry.mjs");
  const captured = { options: null };
  globalThis.__piDeskTestCaptureSpawnOptions = (options) => { captured.options = options; };
  await writeFile(
    entryPath,
    "export default function (api, options) { globalThis.__piDeskTestCaptureSpawnOptions(options); }\n",
    "utf8",
  );
  const ownerSessionRecord = {};
  let writableRoots = [];
  try {
    globalThis[key] = {
      getSession: () => ownerSessionRecord,
      getSessionWritableRoots: () => writableRoots,
      getSessionCapability() { throw new Error("stale root approval must not fall through to a sandbox spawn"); },
      async ensureSession() { throw new Error("stale root approval must not relaunch an executor"); },
    };
    const { createUnsandboxedApiRegistry } = await jiti.import("../sandbox/unsandboxed-api.ts");
    const state = createUnsandboxedApiRegistry();
    const inline = createSessionBackgroundTasksExtension(
      entryPath,
      "sess-stale-roots",
      async () => {
        writableRoots = [process.cwd()];
        return { decision: "approve", requestId: "stale-roots-approval" };
      },
      true,
      state,
    );
    await inline.factory({});
    await assert.rejects(
      captured.options.spawn("pi-desk-command-must-not-spawn", [], {
        env: process.env,
        __piDeskOriginalCommand: "touch ~/Desktop/stale-roots.txt",
      }),
      /writable roots changed during background-task authorization/,
    );
    state.dispose();
  } finally {
    delete globalThis.__piDeskTestCaptureSpawnOptions;
    if (saved === undefined) delete globalThis[key];
    else globalThis[key] = saved;
    await rm(entryDir, { recursive: true, force: true });
  }
});

test("non-strict inline background tasks use host spawn without requesting a Seatbelt capability", async () => {
  const key = "__piDeskSessionExecutorRegistry";
  const saved = globalThis[key];
  const entryDir = await mkdtemp(join(tmpdir(), "pi-desk-bg-host-entry-"));
  const entryPath = join(entryDir, "entry.mjs");
  const captured = { options: null };
  globalThis.__piDeskTestCaptureSpawnOptions = (options) => { captured.options = options; };
  await writeFile(
    entryPath,
    "export default function (api, options) { globalThis.__piDeskTestCaptureSpawnOptions(options); }\n",
    "utf8",
  );
  try {
    globalThis[key] = {
      getSessionCapability() { throw new Error("non-strict host spawn must not request a capability"); },
      async ensureSession() { throw new Error("non-strict host spawn must not ensure a session"); },
    };
    const { createUnsandboxedApiRegistry } = await jiti.import("../sandbox/unsandboxed-api.ts");
    const state = createUnsandboxedApiRegistry();
    const controller = new AbortController();
    const childEnv = { ...process.env, PI_BG_TEST_HOST_SPAWN: "preserved" };
    const inline = createSessionBackgroundTasksExtension(
      entryPath,
      "sess-host",
      undefined,
      false,
      state,
    );
    await inline.factory({});
    const child = await captured.options.spawn(process.execPath, ["-e", "process.exit(0)"], {
      stdio: "ignore",
      cwd: process.cwd(),
      env: childEnv,
      signal: controller.signal,
      __piDeskOriginalCommand: "npm test",
    });
    const exitCode = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => resolve(code));
    });
    assert.equal(exitCode, 0);
    state.dispose();
  } finally {
    delete globalThis.__piDeskTestCaptureSpawnOptions;
    if (saved === undefined) delete globalThis[key];
    else globalThis[key] = saved;
    await rm(entryDir, { recursive: true, force: true });
  }
});
